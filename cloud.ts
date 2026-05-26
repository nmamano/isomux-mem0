// Cloud backend — thin wrapper around the mem0ai JS SDK (v3 cloud client).
//
// Talks to `api.mem0.ai` via the `MEM0_API_KEY` env var. Mem0 cloud handles
// extraction, dedup, and storage server-side; we just pass through the
// user+assistant exchange and let it do its thing.
//
// Identity translation lives in `./identity.ts`; result formatting in
// `./format.ts`. Both are shared with the OSS backend.
//
// Note on SDK shape (mem0ai v3): `add()` accepts top-level entity params
// (userId/agentId/runId) and runs them through camelToSnakeKeys internally.
// `search()` does NOT — it explicitly rejects top-level entity params and
// requires them under `filters: { user_id, agent_id }`. The wrapper papers
// over that asymmetry so the plugin code stays clean.

import MemoryClient, { type Memory } from "mem0ai";
import type { MemoryBackend, PluginTurnContext } from "./types.ts";
import { identityFromContext } from "./identity.ts";

let client: MemoryClient | null = null;

function getClient(): MemoryClient {
  if (client) return client;
  const apiKey = process.env.MEM0_API_KEY;
  if (!apiKey) {
    throw new Error(
      "MEM0_API_KEY env var not set; mem0 cloud backend cannot reach api.mem0.ai. " +
        "Set it in the operator's env (or the isomux office env file) and restart. " +
        'Alternatively, set "mode": "oss" in ~/.isomux/plugins/mem0/config.json ' +
        "(or MEM0_MODE=oss as an env-var override) to use the self-hosted backend.",
    );
  }
  client = new MemoryClient({ apiKey });
  return client;
}

/** Search memories relevant to the user's incoming text. Returns the array
 *  of mem0 records (unwrapped from the `{ results }` envelope the v3 SDK
 *  wraps them in). */
export async function searchMemories(
  query: string,
  ctx: PluginTurnContext,
  limit = 5,
): Promise<Memory[]> {
  const c = getClient();
  const id = identityFromContext(ctx);
  // v3 search rejects userId/agentId as top-level params — they must go
  // under filters. snake_case here matches the wire format directly and
  // sidesteps SDK-internal camelToSnakeKeys quirks for nested fields.
  const resp = await c.search(query, {
    filters: { user_id: id.userId, agent_id: id.agentId },
    topK: limit,
  });
  return Array.isArray(resp?.results) ? resp.results : [];
}

/** Store the turn's user+assistant exchange as a new memory candidate.
 *  Mem0 cloud handles extraction, dedup, and storage server-side. Return
 *  shape is the array of records mem0 extracted from this exchange —
 *  kept symmetric with `oss.ts`'s `addExchange` to satisfy the shared
 *  `MemoryBackend` interface. The plugin's afterTurn discards the return;
 *  cloud has no current consumer for it. */
export async function addExchange(
  userText: string,
  assistantText: string,
  ctx: PluginTurnContext,
): Promise<readonly Memory[]> {
  const c = getClient();
  const id = identityFromContext(ctx);
  const resp = await c.add(
    [
      { role: "user", content: userText },
      { role: "assistant", content: assistantText },
    ],
    {
      userId: id.userId,
      agentId: id.agentId,
      runId: id.runId,
      metadata: id.metadata,
    },
  );
  return Array.isArray(resp) ? resp : [];
}

// Adapter satisfying MemoryBackend. The named export gives index.ts a
// typed handle to import without an `as MemoryBackend` cast, so a future
// signature drift between these functions and the interface would surface
// at compile time instead of at runtime.
export const backend: MemoryBackend = {
  searchMemories,
  addExchange,
};
