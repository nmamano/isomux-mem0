// Shared identity mapping between cloud and OSS backends.
//
// mem0's flat `user_id` / `agent_id` / `run_id` tags map to isomux's
// hierarchical identity (agentId / sessionId / roomId / cwd / boss username).
// Both backends consume this identity verbatim — the field names are the
// same on `mem0ai` (cloud) and `mem0ai/oss` (the `Entity` type on
// `AddMemoryOptions`). Keeping the mapping in one file avoids backend drift.
//
// Identity mapping:
//   user_id   ← ctx.userId (stable hex id) — falls back to ctx.username,
//               then to "__unassigned__". Stable id is preferred so a boss
//               rename doesn't orphan their memories; username is a display
//               snapshot that can change/collide.
//   agent_id  ← ctx.agentId
//   run_id    ← ctx.sessionId (fallback: "__pending__" on first turn)
//   metadata  ← { room: ctx.roomName, cwd: ctx.cwd, username: ctx.username }

import type { PluginTurnContext } from "./types.ts";

export const UNASSIGNED_USER_ID = "__unassigned__";
export const PENDING_RUN_ID = "__pending__";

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
    // mem0 dashboard / Qdrant payloads — useful since user_id is a stable
    // hex string, not a display name.
    metadata: { room: ctx.roomName, cwd: ctx.cwd, username: ctx.username },
  };
}
