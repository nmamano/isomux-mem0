// Live smoke test for the OSS backend. Verifies the filter-isolation story
// end-to-end: a memory stored under agent A is retrievable by agent A but
// NOT by agent B (same boss/user). Catches mis-wired filter keys, identity
// drift, and dimension mismatches.
//
// LIVE BY DESIGN — this script hits Qdrant + OpenAI (embeddings) + Anthropic
// (extraction). Cost per run: ~$0.01. Requires:
//   - Qdrant reachable at MEM0_OSS_QDRANT_URL (default localhost:6333)
//   - MEM0_OSS_EMBEDDER_API_KEY  in env (OpenAI key for embeddings)
//   - MEM0_OSS_LLM_API_KEY       in env (Anthropic key for extraction)
//
// Opt-in is mandatory:
//   MEM0_OSS_SMOKE_LIVE=1 bun run scripts/smoke-test.ts
//
// The script uses a per-run unique Qdrant collection (`isomux_mem0_smoke_<ts>`)
// so it never touches the production `isomux_mem0` collection. The collection
// is left in place after the run — drop it with the Qdrant API or
// `docker compose down -v` if you want a clean slate.
//
// Note on outcomes: the smoke test treats three cases distinctly so the
// failure diagnostic actually fingers the right thing:
//   (a) add() returned zero extracted memories → not a wiring bug; the
//       extractor LLM judged the input fact-free. Surface and abort.
//   (b) agent A search misses after add() returned >0 → identity drift or
//       filter mis-wiring between add() and search() paths.
//   (c) agent B search hits → user/agent scoping is leaking; the filter
//       set on search() is too narrow or missing.

import type { PluginTurnContext } from "../types.ts";

if (process.env.MEM0_OSS_SMOKE_LIVE !== "1") {
  console.error(
    "This smoke test makes live API calls (Qdrant + OpenAI + Anthropic).\n" +
      "Set MEM0_OSS_SMOKE_LIVE=1 to opt in:\n\n" +
      "  MEM0_OSS_SMOKE_LIVE=1 bun run scripts/smoke-test.ts\n",
  );
  process.exit(1);
}

// Force a per-run collection so the test never touches production data.
// We import `oss.ts` directly (not via `index.ts`) so the dispatch logic
// stays out of this test's surface — we're verifying the OSS code path,
// not the env-driven mode selection.
const COLLECTION = `isomux_mem0_smoke_${Date.now()}`;
process.env.MEM0_OSS_COLLECTION = COLLECTION;

const { searchMemories, addExchange } = await import("../oss.ts");

function ctx(agentId: string, userId: string): PluginTurnContext {
  return {
    agentId,
    agentName: agentId,
    roomId: "smoke-room",
    roomName: "Smoke Room",
    sessionId: "smoke-session",
    cwd: "/tmp/smoke",
    username: "smoke-boss",
    userId,
    visibleText: "",
    originalText: "",
    sdkText: "",
  };
}

const USER = "smoke-user-001";
const AGENT_A = "smoke-agent-A";
const AGENT_B = "smoke-agent-B";
// Phrase the assistant input as a clear factual statement about a named
// preference — Claude's extractor pulls strongest signal from first-person
// preference phrasing. Avoid "password" framings; the extractor sometimes
// declines to memorize material that looks like a credential.
const STATEMENT =
  "My favorite color is purple and I always wear purple socks on Thursdays.";

console.log(`[smoke] using Qdrant collection: ${COLLECTION}`);
console.log(`[smoke] step 1/3 — writing memory under agent A`);
const extracted = await addExchange(
  STATEMENT,
  "Got it — I'll remember the purple-Thursdays preference.",
  ctx(AGENT_A, USER),
);
console.log(`[smoke]   extracted ${extracted.length} memory record(s):`);
for (const m of extracted)
  console.log(`[smoke]     - ${m.memory ?? "<empty>"}`);
if (extracted.length === 0) {
  console.error(
    "[smoke] STOP: add() returned zero extracted memories. The extractor LLM " +
      "judged this exchange fact-free; the search assertions below would " +
      "trivially fail and mis-attribute the cause. Re-run with a different " +
      "STATEMENT, or check that MEM0_OSS_LLM_API_KEY + MEM0_OSS_LLM_MODEL are " +
      "valid and the LLM is reachable. NOT necessarily a wiring bug.",
  );
  process.exit(1);
}

console.log(`[smoke] step 2/3 — searching from agent A (expect hit)`);
const hitsA = await searchMemories("color preferences", ctx(AGENT_A, USER));
console.log(`[smoke]   agent A hits: ${hitsA.length}`);
for (const h of hitsA) console.log(`[smoke]     - ${h.memory ?? "<empty>"}`);
if (hitsA.length === 0) {
  console.error(
    "[smoke] FAIL: add() returned >0 memories but agent A's search returned 0. " +
      "Likely cause: identity drift between addExchange() and searchMemories() " +
      "(user_id / agent_id mismatch).",
  );
  process.exit(1);
}

console.log(`[smoke] step 3/3 — searching from agent B (expect miss)`);
const hitsB = await searchMemories("color preferences", ctx(AGENT_B, USER));
console.log(`[smoke]   agent B hits: ${hitsB.length}`);
for (const h of hitsB) console.log(`[smoke]     - ${h.memory ?? "<empty>"}`);
if (hitsB.length > 0) {
  console.error(
    `[smoke] FAIL: agent B retrieved ${hitsB.length} hit(s) from agent A's memories. ` +
      "Likely cause: searchMemories() filter is missing agent_id, so the scope " +
      "leaks across agents under the same user.",
  );
  process.exit(1);
}

console.log(`[smoke] OK — extraction wrote, filter isolation verified.`);
console.log(`[smoke] leftover collection in Qdrant: ${COLLECTION}`);
