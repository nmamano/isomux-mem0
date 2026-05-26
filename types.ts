// Isomux plugin contract — re-declared locally because the contract isn't
// yet stable enough to ship as a package. Keep these in sync with
// `shared/plugin-types.ts` in the isomux repo (~/nil/isomux/).

export interface PluginTurnContext {
  agentId: string;
  agentName: string;
  roomId: string;
  roomName: string;
  sessionId: string | null;
  cwd: string;
  username: string | null;
  userId: string | null;
  visibleText: string;
  /** Semantic user input WITHOUT isomux sender prefix or plugin prefix
   *  blocks. This is what mem0 stores as "the user message" and queries
   *  against — the sender prefix (`[Nil (Phone)]`) is routing noise. */
  originalText: string;
  /** Exact pre-plugin SDK prompt: sender prefix applied, plugin prefixes
   *  not yet added. Kept for audit/debug plugins. */
  sdkText: string;
}

export interface PluginBeforeTurnResult {
  promptPrefix?: string;
}

// LogEntry from isomux. Re-declared loosely so this file doesn't reach into
// the isomux repo. Only the fields we read are typed; the rest is opaque.
export interface PluginLogEntry {
  id: string;
  agentId: string;
  timestamp: number;
  kind: string;
  content: string;
  metadata?: Record<string, unknown>;
}

export interface PluginAfterTurnInput {
  status: "completed" | "failed" | "interrupted";
  userTextSent: string;
  assistantText: string;
  newLogEntries: PluginLogEntry[];
}

export interface IsomuxPlugin {
  id: string;
  beforeTurn?: (
    ctx: PluginTurnContext,
  ) => Promise<PluginBeforeTurnResult | void> | PluginBeforeTurnResult | void;
  afterTurn?: (
    ctx: PluginTurnContext,
    input: PluginAfterTurnInput,
  ) => Promise<void> | void;
}

// ---------------------------------------------------------------------------
// Internal backend interface (cloud.ts / oss.ts). NOT part of the isomux
// plugin contract — purely an implementation seam inside this repo so
// `index.ts` can dispatch between the two backends without caring which is
// in use. `formatRetrievedMemories` is NOT on this interface because it's
// pure formatting over a structural result type and lives in `./format.ts`;
// index.ts imports it directly rather than going through the backend.
//
// `addExchange` returns the extracted-memories list so callers (the smoke
// test in particular) can distinguish "add succeeded, extractor returned no
// facts" from "add failed." The plugin's afterTurn discards the return.
// ---------------------------------------------------------------------------

import type { RetrievedMemory } from "./format.ts";

export interface MemoryBackend {
  searchMemories(
    query: string,
    ctx: PluginTurnContext,
    limit?: number,
  ): Promise<ReadonlyArray<RetrievedMemory>>;
  addExchange(
    userText: string,
    assistantText: string,
    ctx: PluginTurnContext,
  ): Promise<ReadonlyArray<RetrievedMemory>>;
}
