// Thin wrapper around the mem0ai JS SDK (v3 cloud client).
//
// Translates isomux's hierarchical identity (agentId / sessionId / roomId /
// cwd / boss username) into mem0's flat tags (user_id / agent_id / run_id +
// metadata). v0 mode: cloud (`api.mem0.ai`) via the `MEM0_API_KEY` env var.
// Mem0 OSS support is future work — see internal-docs/isomux-plugin-system.md.
//
// Identity mapping:
//   user_id   ← ctx.userId (stable hex id) — falls back to ctx.username,
//               then to "__unassigned__". Stable id is preferred so a boss
//               rename doesn't orphan their memories; username is a display
//               snapshot that can change/collide. The spec's design table
//               originally said `ctx.username`; using the stable id here is
//               a deliberate departure on data-boundary grounds.
//   agent_id  ← ctx.agentId
//   run_id    ← ctx.sessionId (fallback: "__pending__" on first turn)
//   metadata  ← { room: ctx.roomName, cwd: ctx.cwd, username: ctx.username }
//
// Note on SDK shape (mem0ai v3): `add()` accepts top-level entity params
// (userId/agentId/runId) and runs them through camelToSnakeKeys internally.
// `search()` does NOT — it explicitly rejects top-level entity params and
// requires them under `filters: { user_id, agent_id }`. The wrapper papers
// over that asymmetry so the plugin code stays clean.

import MemoryClient, { type Memory } from "mem0ai";
import type { PluginTurnContext } from "./types.ts";

const UNASSIGNED_USER_ID = "__unassigned__";
const PENDING_RUN_ID = "__pending__";

let client: MemoryClient | null = null;

function getClient(): MemoryClient {
  if (client) return client;
  const apiKey = process.env.MEM0_API_KEY;
  if (!apiKey) {
    throw new Error(
      "MEM0_API_KEY env var not set; mem0 plugin cannot reach api.mem0.ai. " +
        "Set it in the operator's env (or the isomux office env file) and restart.",
    );
  }
  client = new MemoryClient({ apiKey });
  return client;
}

export interface IsomuxIdentity {
  userId: string;
  agentId: string;
  runId: string;
  metadata: { room: string; cwd: string; username: string | null };
}

export function identityFromContext(ctx: PluginTurnContext): IsomuxIdentity {
  return {
    // Stable id first; fall back to display name for legacy unowned agents
    // that have a username snapshot but no userId set. Only "__unassigned__"
    // when both are null (pre-user/device-split data).
    userId: ctx.userId ?? ctx.username ?? UNASSIGNED_USER_ID,
    agentId: ctx.agentId,
    runId: ctx.sessionId ?? PENDING_RUN_ID,
    // username persists in metadata for human-readability of records in the
    // mem0 dashboard — useful since the user_id is now a stable hex string,
    // not a display name.
    metadata: { room: ctx.roomName, cwd: ctx.cwd, username: ctx.username },
  };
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
 *  Mem0 cloud handles extraction, dedup, and storage server-side. */
export async function addExchange(
  userText: string,
  assistantText: string,
  ctx: PluginTurnContext,
): Promise<void> {
  const c = getClient();
  const id = identityFromContext(ctx);
  await c.add(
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
}

/** Format mem0 search results as a `beforeTurn` prefix block. Returns empty
 *  string when nothing came back so the hook bus drops it without wrapping
 *  empty delimiters around it. */
export function formatRetrievedMemories(results: Memory[]): string {
  if (results.length === 0) return "";
  const lines = ["Relevant facts retrieved from memory:"];
  for (const r of results) {
    const text = (r.memory ?? "").trim();
    if (text) lines.push(`- ${text}`);
  }
  // If every record was empty (rare), drop the whole block.
  if (lines.length === 1) return "";
  return lines.join("\n");
}
