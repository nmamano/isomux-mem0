// Mem0 reference plugin for isomux.
//
// beforeTurn — retrieves up to 5 relevant memories scoped to the boss
//   (user_id) and the agent (agent_id), prepends them as a prompt prefix.
// afterTurn  — for completed turns only, sends the user+assistant exchange
//   to mem0 cloud for server-side extraction/dedup/storage.
//
// All errors are caught and logged to plugins.jsonl via the host's hook
// failure mechanism — a network blip or missing API key never blocks the
// turn. See `~/nil/isomux/internal-docs/isomux-plugin-system.md` for the
// full plugin contract.

import type { IsomuxPlugin } from "./types.ts";
import {
  searchMemories,
  addExchange,
  formatRetrievedMemories,
} from "./client.ts";

const RETRIEVAL_LIMIT = 5;

const mem0Plugin: IsomuxPlugin = {
  id: "mem0",

  async beforeTurn(ctx) {
    // Query mem0 with the user's semantic intent — `ctx.originalText` has
    // the isomux sender prefix stripped (the `[Nil (Phone)]` routing tag
    // is noise for semantic retrieval). Errors (missing key, network,
    // etc.) bubble up to the host hook bus where they're logged and the
    // turn proceeds with no prefix.
    const results = await searchMemories(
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
    await addExchange(ctx.originalText, input.assistantText, ctx);
  },
};

export default mem0Plugin;
export const id = mem0Plugin.id;
export const beforeTurn = mem0Plugin.beforeTurn;
export const afterTurn = mem0Plugin.afterTurn;
