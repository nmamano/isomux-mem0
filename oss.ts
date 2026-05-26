// OSS backend — talks to a self-hosted mem0 stack:
//   - Vector store: Qdrant (default localhost:6333)
//   - Embedder:     OpenAI text-embedding-3-small (uses MEM0_OSS_EMBEDDER_API_KEY)
//   - Extractor LLM: Anthropic Claude Haiku (uses MEM0_OSS_LLM_API_KEY)
//
// All non-secret config (URL, collection name, providers, models,
// dimension, infer flag) is sourced from `./config.ts` — which merges
// the optional `~/.isomux/plugins/mem0/config.json` file with env-var
// overrides and hard-coded defaults. API keys remain env-only (they're
// secrets; the file is intended to be inspectable / version-controllable
// per-operator).
//
// Why plugin-namespaced env vars (MEM0_OSS_*_API_KEY) instead of the SDKs'
// canonical OPENAI_API_KEY / ANTHROPIC_API_KEY: the Claude Agent SDK, when
// spawned as a subprocess by isomux, treats `ANTHROPIC_API_KEY` in its env
// as "use API billing" and silently overrides the user's OAuth subscription.
// Same process tree → same env → silent billing flip. Namespacing the
// plugin's credentials prevents the collision; the SDK never sees a key it
// could hijack.
//
// Same export surface as `./cloud.ts` so `index.ts` can dispatch
// transparently. Identity translation lives in `./identity.ts`; result
// formatting in `./format.ts`. Both are shared with the cloud backend.
//
// Privacy: OSS mode self-hosts *storage* (Qdrant on your box) but does NOT
// give you full local-only operation by default — message content is still
// embedded via OpenAI and extracted via Anthropic. For full-local, switch
// the embedderProvider + llmProvider to `ollama` in the config file (or
// via env). See README.
//
// Latency: typical end-to-end addExchange is embedder + extractor + Qdrant
// write ≈ 1.5–3.5s with the defaults. The isomux afterTurn timeout is 10s,
// so this fits comfortably. If a stronger extractor pushes past that budget,
// the fix is plugin-side (queue/batch writes); do NOT loosen the host-side
// timeout. See ~/nil/isomux/internal-docs/isomux-plugin-system.md.
//
// History note: we run with `disableHistory: true` because mem0-oss's only
// `getLastMessages`-implementing history store is SQLiteManager, which
// depends on the `better-sqlite3` native addon. That addon is not yet
// supported under Bun (see bun#4290). MemoryHistoryManager / DummyHistory
// Manager both lack `getLastMessages` entirely, so the extractor cannot
// read the last-K messages for cross-turn context regardless of which we
// pick. Documented in README's "Known limitations." Each extractor call
// sees only the current turn's exchange.

import { Memory, type MemoryConfig } from "mem0ai/oss";
import type { MemoryBackend, PluginTurnContext } from "./types.ts";
import { identityFromContext } from "./identity.ts";
import type { RetrievedMemory } from "./format.ts";
import { getConfig } from "./config.ts";

let memory: Memory | null = null;

function getMemory(): Memory {
  if (memory) return memory;

  const { oss } = getConfig();

  // Strict env checks for the default-provider path. We don't validate
  // alternative-provider env (e.g. ollama needs no key) — let mem0-oss
  // surface its own errors on those routes. API keys live in env, not
  // in the config file, so they're read directly here.
  if (
    oss.embedderProvider === "openai" &&
    !process.env.MEM0_OSS_EMBEDDER_API_KEY
  ) {
    throw new Error(
      "MEM0_OSS_EMBEDDER_API_KEY env var not set; the default OSS embedder " +
        "(OpenAI text-embedding-3-small) requires it. Set the env, switch " +
        "the embedderProvider in config (e.g. ollama), or set mode=cloud.",
    );
  }
  if (oss.llmProvider === "anthropic" && !process.env.MEM0_OSS_LLM_API_KEY) {
    throw new Error(
      "MEM0_OSS_LLM_API_KEY env var not set; the default OSS extractor " +
        "(Anthropic Claude) requires it. Set the env, switch the llmProvider " +
        "in config (e.g. ollama), or set mode=cloud.",
    );
  }

  // Only the OpenAI-family embedders and the Anthropic LLM actually consume
  // `apiKey`. Local providers (ollama, lmstudio) ignore the field, but
  // passing it unconditionally implies a coupling that doesn't exist —
  // branch so the config shape matches what the provider needs.
  const embedderConfig: Record<string, unknown> = {
    model: oss.embedderModel,
    embeddingDims: oss.embeddingDimension,
  };
  if (oss.embedderProvider === "openai") {
    embedderConfig.apiKey = process.env.MEM0_OSS_EMBEDDER_API_KEY;
  }
  const llmConfig: Record<string, unknown> = { model: oss.llmModel };
  if (oss.llmProvider === "anthropic") {
    llmConfig.apiKey = process.env.MEM0_OSS_LLM_API_KEY;
  }

  const config: MemoryConfig = {
    embedder: {
      provider: oss.embedderProvider,
      config: embedderConfig,
    },
    vectorStore: {
      provider: "qdrant",
      config: {
        collectionName: oss.collection,
        dimension: oss.embeddingDimension,
        url: oss.qdrantUrl,
      },
    },
    llm: {
      provider: oss.llmProvider,
      config: llmConfig,
    },
    // See top-of-file comment block for why this is `true` (Bun
    // incompatibility with better-sqlite3 forces the choice).
    disableHistory: true,
  };

  memory = new Memory(config);
  return memory;
}

/** Wrap a backend call with a stage-prefixed error so plugins.jsonl surfaces
 *  which public API path failed. Doesn't try to classify by underlying cause
 *  (Qdrant vs OpenAI vs Anthropic) — that requires inspecting the SDK's
 *  thrown shape, which is fragile across versions. The original message is
 *  preserved in the wrapped error's message; the cause chain is also set
 *  for callers that walk it. */
function wrap(stage: "search" | "add", err: unknown): Error {
  const msg = err instanceof Error ? err.message : String(err);
  return new Error(`[mem0/oss ${stage}] ${msg}`, { cause: err });
}

export async function searchMemories(
  query: string,
  ctx: PluginTurnContext,
  limit = 5,
): Promise<ReadonlyArray<RetrievedMemory>> {
  const id = identityFromContext(ctx);
  try {
    const resp = await getMemory().search(query, {
      // Mirror the cloud backend: scope by user_id + agent_id (NOT run_id),
      // so retrieval crosses sessions for the same agent+user.
      filters: { user_id: id.userId, agent_id: id.agentId },
      topK: limit,
    });
    return Array.isArray(resp?.results) ? resp.results : [];
  } catch (err) {
    throw wrap("search", err);
  }
}

export async function addExchange(
  userText: string,
  assistantText: string,
  ctx: PluginTurnContext,
): Promise<ReadonlyArray<RetrievedMemory>> {
  const id = identityFromContext(ctx);
  try {
    // SDK behavior: top-level userId/agentId/runId overwrite the matching
    // entries in `filters` unconditionally (see Memory.add → "if (userId)
    // filters.user_id = metadata.user_id = userId" pattern). Passing both
    // would be redundant; we pass top-level entity fields only and let the
    // SDK propagate them into filters + metadata.
    const resp = await getMemory().add(
      [
        { role: "user", content: userText },
        { role: "assistant", content: assistantText },
      ],
      {
        userId: id.userId,
        agentId: id.agentId,
        runId: id.runId,
        metadata: id.metadata,
        infer: getConfig().oss.infer,
      },
    );
    return Array.isArray(resp?.results) ? resp.results : [];
  } catch (err) {
    throw wrap("add", err);
  }
}

// Adapter satisfying MemoryBackend. The named export gives index.ts a
// typed handle to import without an `as MemoryBackend` cast, so a future
// signature drift between these functions and the interface would surface
// at compile time instead of at runtime.
export const backend: MemoryBackend = {
  searchMemories,
  addExchange,
};
