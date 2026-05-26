// Mem0 reference plugin for isomux. Dispatches between two backends based
// on the `MEM0_MODE` env var:
//
//   MEM0_MODE=cloud  (default) — talks to api.mem0.ai via MEM0_API_KEY.
//   MEM0_MODE=oss              — talks to a self-hosted Qdrant + embedder
//                                + extractor LLM. See oss.ts + README.
//
// Hooks:
//   beforeTurn — retrieves up to 5 relevant memories scoped to the boss
//     (user_id) and the agent (agent_id), prepends them as a prompt prefix.
//   afterTurn  — for completed turns only, hands the user+assistant
//     exchange to the active backend for extraction/dedup/storage.
//
// All errors are caught and logged to plugins.jsonl via the host's hook
// failure mechanism — a network blip or missing API key never blocks the
// turn. See `~/nil/isomux/internal-docs/isomux-plugin-system.md` for the
// full plugin contract.

import type { IsomuxPlugin, MemoryBackend } from "./types.ts";
import { formatRetrievedMemories } from "./format.ts";

const RETRIEVAL_LIMIT = 5;

type Mode = "cloud" | "oss";

/** Parse `MEM0_MODE` strictly:
 *  - unset / empty / "cloud" → cloud (the default)
 *  - "oss"                   → oss
 *  - anything else           → throw with the invalid value quoted
 *  No fuzzy matching: a typo'd `MEM0_MODE=ouss` shouldn't silently fall
 *  through to cloud. */
function parseMode(): Mode {
  const raw = process.env.MEM0_MODE;
  if (raw === undefined || raw === "" || raw === "cloud") return "cloud";
  if (raw === "oss") return "oss";
  throw new Error(
    `MEM0_MODE has invalid value ${JSON.stringify(raw)}; expected "cloud" or "oss".`,
  );
}

// Backend resolution is lazy and one-shot. We cache the promise — including
// rejections — so a misconfigured mode (or a missing OSS dep) surfaces once
// per process rather than re-running module load on every hook call.
//
// Why dynamic import: `mem0ai/oss` eagerly requires every provider package
// at module load (anthropic, qdrant, ollama, openai, groq, mistral, …).
// Static-importing oss.ts from here would evaluate that whole graph at
// boot, even for cloud-only operators. Lazy load keeps cloud mode bootable
// even if an OSS peer is broken or missing — and isolates OSS failures to
// OSS sessions.
let backendPromise: Promise<MemoryBackend> | null = null;

function getBackend(): Promise<MemoryBackend> {
  if (backendPromise) return backendPromise;
  // parseMode() runs inside the async IIFE so its throw becomes a normal
  // promise rejection — no handler-less rejection sitting on the microtask
  // queue between assignment and the first awaiting hook call. The cached
  // rejection still propagates to every subsequent caller; fixing a bad
  // env requires a process restart, not just exporting the right value
  // (see README "MEM0_MODE / OSS env errors are sticky"). Each backend
  // module exports a typed `backend: MemoryBackend` adapter so the import
  // resolves to the interface without an unchecked cast — signature drift
  // between the backend's functions and the interface fails at compile.
  backendPromise = (async () => {
    const mode = parseMode();
    const m =
      mode === "oss" ? await import("./oss.ts") : await import("./cloud.ts");
    return m.backend;
  })();
  return backendPromise;
}

const mem0Plugin: IsomuxPlugin = {
  id: "mem0",

  async beforeTurn(ctx) {
    // Query the active backend with the user's semantic intent —
    // `ctx.originalText` has the isomux sender prefix stripped (the
    // `[Nil (Phone)]` routing tag is noise for semantic retrieval).
    // Errors (missing key, network, mode misconfig, etc.) bubble up to the
    // host hook bus where they're logged and the turn proceeds with no
    // prefix.
    const backend = await getBackend();
    const results = await backend.searchMemories(
      ctx.originalText,
      ctx,
      RETRIEVAL_LIMIT,
    );
    const promptPrefix = formatRetrievedMemories(results);
    return promptPrefix ? { promptPrefix } : undefined;
  },

  async afterTurn(ctx, input) {
    // v0 choice: don't store failed or interrupted turns. They tend to
    // produce partial or empty assistantText that would teach mem0 to
    // extract noise. Configurable in a later iteration.
    if (input.status !== "completed") return;
    // Skip empty exchanges defensively (e.g. a turn that produced only
    // tool calls and no final text). The extractor needs assistantText
    // to derive useful facts.
    if (!input.assistantText.trim()) return;
    // Store `ctx.originalText` (sender-prefix-free semantic input), NOT
    // `input.userTextSent` (which includes both the sender prefix AND
    // every plugin's prefix block, including mem0's own retrieved-memories
    // block — feeding that back would teach mem0 about its own outputs).
    const backend = await getBackend();
    await backend.addExchange(ctx.originalText, input.assistantText, ctx);
  },
};

export default mem0Plugin;
export const id = mem0Plugin.id;
export const beforeTurn = mem0Plugin.beforeTurn;
export const afterTurn = mem0Plugin.afterTurn;
