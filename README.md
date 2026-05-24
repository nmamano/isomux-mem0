# isomux-mem0

A reference [mem0](https://mem0.ai) plugin for [isomux](https://github.com/nmamano/isomux). Demonstrates isomux's first-party plugin contract end-to-end.

This repo is **not** part of isomux. It's a throwaway proof of the plugin contract that lives outside the isomux git history. Symlink it into isomux's user plugin directory and the loader picks it up at boot.

## Setup

```bash
# 1. clone (or copy) this dir to wherever you want — e.g. ~/nil/isomux-mem0
cd ~/nil/isomux-mem0
bun install

# 2. make MEM0_API_KEY available to the isomux server process. The
#    plugin runs in-process, so it reads process.env at the moment of
#    each beforeTurn call. The simplest non-persistent way:
systemctl --user set-environment MEM0_API_KEY="m0-..."
#    For persistence across logout, instead edit
#    ~/.config/systemd/user/isomux.service and add:
#        Environment="MEM0_API_KEY=m0-..."
#    then systemctl --user daemon-reload.

# 3. enable in ~/.isomux/office-config.json (edit by hand; no UI in v0).
#    Add an enabledPlugins array with an {id, path} entry pointing at
#    this directory's absolute (or ~/) path:
# {
#   ...
#   "enabledPlugins": [
#     { "id": "mem0", "path": "/home/nil/nil/isomux-mem0" }
#   ]
# }

# 4. recommended: disable Claude's parallel auto-memory so the two don't
#    fight over the same facts. Edit ~/.claude/settings.json:
# { "autoMemoryEnabled": false, ... }

# 5. restart isomux
systemctl --user restart isomux
```

To disable: remove the `"mem0"` entry from `enabledPlugins` (or delete the whole array) and restart. The plugin dir can stay in place.

No symlink needed — the plugin loader reads the explicit `path` field from `office-config.json` directly. The path can point anywhere on disk.

## How it works

Two hooks fire from isomux core for every agent turn:

- **`beforeTurn`** — searches mem0 for up to 5 memories relevant to the user's incoming text, scoped by `user_id` (the boss who manages the agent) and `agent_id`. Matches are formatted as a bulleted list and prepended to the outgoing prompt, wrapped in `--- begin plugin: mem0 ---` / `--- end plugin: mem0 ---` delimiters.

- **`afterTurn`** — on completed turns with non-empty assistant text, ships `[user_message, assistant_message]` to mem0 cloud's `add()` endpoint. Mem0 handles extraction, dedup, and storage server-side. Failed and interrupted turns are skipped in v0 — partial assistant text tends to extract noise.

## Identity mapping

| mem0 field | isomux source | Fallback |
|---|---|---|
| `user_id` | `ctx.userId` (stable hex id of the boss) | `ctx.username`, then `"__unassigned__"` |
| `agent_id` | `ctx.agentId` | — |
| `run_id` | `ctx.sessionId` | `"__pending__"` (rare; first turn before system_init) |
| `metadata.room` | `ctx.roomName` | — |
| `metadata.cwd` | `ctx.cwd` | — |
| `metadata.username` | `ctx.username` | `null` |

`user_id` deliberately uses the stable hex id rather than the display name — a boss rename mustn't orphan their memories. The display name still goes into `metadata.username` for human-readability of records in the mem0 dashboard.

Every fact is stored under the boss's `user_id` in v0 — no scope classifier yet, so "office-wide" facts get duplicated per boss. Adding a classifier later requires mem0's `custom_fact_extraction_prompt` plus an extra LLM call; out of v0 scope.

## Failure handling

Plugin throws and timeouts are caught by isomux's hook bus and logged to `~/.isomux/logs/plugins.jsonl`. A missing API key, network blip, or mem0 outage never blocks the turn. Operator monitors that log for trouble.

## Tradeoffs

- **Cloud only.** Mem0 OSS (Qdrant + embedder + extractor LLM swap) is a later iteration. Cloud mode is enough to prove the integration.
- **No scope classifier.** Every fact goes under the boss's `user_id`. Cross-boss leakage is impossible (mem0 partitions on `user_id`); the cost is that office-tier facts get duplicated per boss.
- **Skips failed/interrupted turns.** A later iteration may store the partial exchange behind a flag.
- **Original user text, not full prefixed payload.** `afterTurn` stores `ctx.sdkText` (sender-prefixed user input) rather than `input.userTextSent` (which includes other plugins' prefix blocks plus mem0's own retrieved-memories block). Otherwise the extractor would learn from its own output.

## Why a separate repo

The plugin system is the long-lived investment for isomux. Mem0 is one of several plausible integrations (audit, redaction, observability) and may be discarded after the interview-substance value is served. Keeping it outside isomux's git history makes that disposal painless and keeps `isomux/bun.lock` free of `mem0ai`'s transitive deps.
