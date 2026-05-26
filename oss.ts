// OSS backend — talks to a self-hosted mem0 stack:
//   - Vector store: Qdrant (default localhost:6333)
//   - Embedder:     OpenAI text-embedding-3-small (uses MEM0_OSS_EMBEDDER_API_KEY)
//   - Extractor LLM: Anthropic Claude Haiku (uses MEM0_OSS_LLM_API_KEY)
//
// Why plugin-namespaced env vars instead of the SDKs' canonical
// OPENAI_API_KEY / ANTHROPIC_API_KEY: the Claude Agent SDK, when spawned as
// a subprocess by isomux, treats `ANTHROPIC_API_KEY` in its env as "use API
// billing" and silently overrides the user's OAuth subscription. Same
// process tree → same env → silent billing flip. Namespacing the plugin's
// credentials prevents the collision; the SDK never sees a key it could
// hijack.
//
// Same export surface as `./cloud.ts` so `index.ts` can dispatch transparently.
// Identity translation lives in `./identity.ts`; result formatting in
// `./format.ts`. Both are shared with the cloud backend.
//
// Privacy: OSS mode self-hosts *storage* (Qdrant on your box) but does NOT
// give you full local-only operation by default — message content is still
// embedded via OpenAI and extracted via Anthropic. For full-local, swap to
// Ollama via MEM0_OSS_EMBEDDER_PROVIDER + MEM0_OSS_LLM_PROVIDER. See README.
//
// Latency: typical end-to-end addExchange is embedder + extractor + Qdrant
// write ≈ 1.5–3.5s with the defaults. The isomux afterTurn timeout is 10s,
// so this fits comfortably. If a stronger extractor pushes past that budget,
// the fix is plugin-side (queue/batch writes); do NOT loosen the host-side
// timeout. See ~/nil/isomux/internal-docs/isomux-plugin-system.md.

import { Memory, type MemoryConfig } from "mem0ai/oss";
import type { MemoryBackend, PluginTurnContext } from "./types.ts";
import { identityFromContext } from "./identity.ts";
import type { RetrievedMemory } from "./format.ts";

// Defaults — all env-overridable. Dimension defaults to 1536 (OpenAI
// text-embedding-3-small) but is configurable, because the embedder is
// swappable and different embedders produce different-dim vectors. The
// same value is fed to both the embedder config and the Qdrant collection
// config — they must match or Qdrant rejects writes/searches.
const DEFAULT_QDRANT_URL = "http://localhost:6333";
const DEFAULT_COLLECTION = "isomux_mem0";
const DEFAULT_DIMENSION = 1536;
const DEFAULT_EMBEDDER_PROVIDER = "openai";
const DEFAULT_EMBEDDER_MODEL = "text-embedding-3-small";
const DEFAULT_LLM_PROVIDER = "anthropic";
// claude-haiku-4-5 is the Anthropic API alias as of the current release.
// The bundled @anthropic-ai/sdk peer dep is ^0.40.1 whose `Model` type
// union pre-dates this alias; TS still accepts via the `(string & {})`
// escape hatch in the type, and the API resolves the alias server-side.
// Operators override via MEM0_OSS_LLM_MODEL if Anthropic rotates aliases.
const DEFAULT_LLM_MODEL = "claude-haiku-4-5";
// History is disabled. mem0-oss's only `getLastMessages`-implementing
// history store is SQLiteManager, which depends on the `better-sqlite3`
// native addon. That addon is not yet supported under Bun (see bun#4290,
// "'better-sqlite3' is not yet supported in Bun"). Without SQLite, the
// other available providers — MemoryHistoryManager and (per design)
// DummyHistoryManager — both lack `getLastMessages` entirely, so the
// extractor cannot read the last-K messages for cross-turn context
// regardless of which we pick. We choose DummyHistoryManager (via
// `disableHistory: true`) since the in-memory variant would leak a Map
// of unread update-log entries with no consumer.
//
// Known limitation: this means each turn's extractor call sees only that
// turn's user+assistant exchange — no recent-message context — so facts
// that resolve references to prior messages may extract less accurately.
// The fix-up requires either a fork of mem0-oss to use `bun:sqlite`, or
// a Bun-compatible custom history store with `getLastMessages`. Tracked
// in the README under "Known limitations."

/** Parse MEM0_OSS_INFER strictly: only literal `"false"` disables inference.
 *  Unset/empty/`"true"` → true. Anything else throws so a typo doesn't
 *  silently flip behavior. */
function getInfer(): boolean {
  const raw = process.env.MEM0_OSS_INFER;
  if (raw === undefined || raw === "" || raw === "true") return true;
  if (raw === "false") return false;
  throw new Error(
    `MEM0_OSS_INFER has invalid value ${JSON.stringify(raw)}; expected "true" or "false".`,
  );
}

/** Parse MEM0_OSS_EMBEDDING_DIMENSION strictly: positive integer or throw.
 *  Critical that this be exact — a typo here would either break Qdrant
 *  collection creation or, worse, silently create a mismatched collection
 *  that rejects every subsequent write. Used for both the embedder config
 *  and the Qdrant collection dimension. */
function getEmbeddingDimension(): number {
  const raw = process.env.MEM0_OSS_EMBEDDING_DIMENSION;
  if (raw === undefined || raw === "") return DEFAULT_DIMENSION;
  // Reject hex/octal/whitespace/sign-prefixed forms; require a plain
  // unsigned decimal integer.
  if (!/^[1-9][0-9]*$/.test(raw)) {
    throw new Error(
      `MEM0_OSS_EMBEDDING_DIMENSION has invalid value ${JSON.stringify(raw)}; ` +
        "expected a positive decimal integer (e.g. 1536, 768).",
    );
  }
  return Number(raw);
}

let memory: Memory | null = null;

function getMemory(): Memory {
  if (memory) return memory;

  const qdrantUrl = process.env.MEM0_OSS_QDRANT_URL || DEFAULT_QDRANT_URL;
  const collection = process.env.MEM0_OSS_COLLECTION || DEFAULT_COLLECTION;
  const embedderProvider =
    process.env.MEM0_OSS_EMBEDDER_PROVIDER || DEFAULT_EMBEDDER_PROVIDER;
  const embedderModel =
    process.env.MEM0_OSS_EMBEDDER_MODEL || DEFAULT_EMBEDDER_MODEL;
  const llmProvider = process.env.MEM0_OSS_LLM_PROVIDER || DEFAULT_LLM_PROVIDER;
  const llmModel = process.env.MEM0_OSS_LLM_MODEL || DEFAULT_LLM_MODEL;
  const dimension = getEmbeddingDimension();

  // Strict env checks for the default-provider path. We don't validate
  // alternative-provider env (e.g. ollama needs no key) — let mem0-oss
  // surface its own errors on those routes.
  if (embedderProvider === "openai" && !process.env.MEM0_OSS_EMBEDDER_API_KEY) {
    throw new Error(
      "MEM0_OSS_EMBEDDER_API_KEY env var not set; the default OSS embedder " +
        "(OpenAI text-embedding-3-small) requires it. Set the env, switch " +
        "MEM0_OSS_EMBEDDER_PROVIDER (e.g. ollama), or set MEM0_MODE=cloud.",
    );
  }
  if (llmProvider === "anthropic" && !process.env.MEM0_OSS_LLM_API_KEY) {
    throw new Error(
      "MEM0_OSS_LLM_API_KEY env var not set; the default OSS extractor " +
        "(Anthropic Claude) requires it. Set the env, switch " +
        "MEM0_OSS_LLM_PROVIDER (e.g. ollama), or set MEM0_MODE=cloud.",
    );
  }

  // Only the OpenAI-family embedders and the Anthropic LLM actually consume
  // `apiKey`. Local providers (ollama, lmstudio) ignore the field, but
  // passing it unconditionally implies a coupling that doesn't exist —
  // branch so the config shape matches what the provider needs.
  const embedderConfig: Record<string, unknown> = {
    model: embedderModel,
    embeddingDims: dimension,
  };
  if (embedderProvider === "openai") {
    embedderConfig.apiKey = process.env.MEM0_OSS_EMBEDDER_API_KEY;
  }
  const llmConfig: Record<string, unknown> = { model: llmModel };
  if (llmProvider === "anthropic") {
    llmConfig.apiKey = process.env.MEM0_OSS_LLM_API_KEY;
  }

  const config: MemoryConfig = {
    embedder: {
      provider: embedderProvider,
      config: embedderConfig,
    },
    vectorStore: {
      provider: "qdrant",
      config: {
        collectionName: collection,
        dimension,
        url: qdrantUrl,
      },
    },
    llm: {
      provider: llmProvider,
      config: llmConfig,
    },
    // See top-of-file comment block for why this is `true` (Bun
    // incompatibility with better-sqlite3 forces the choice). Extraction
    // proceeds without the cross-turn "last K messages" context that the
    // SQLite history store would otherwise provide.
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
        infer: getInfer(),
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
