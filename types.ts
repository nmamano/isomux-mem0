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
  ) =>
    | Promise<PluginBeforeTurnResult | void>
    | PluginBeforeTurnResult
    | void;
  afterTurn?: (
    ctx: PluginTurnContext,
    input: PluginAfterTurnInput,
  ) => Promise<void> | void;
}
