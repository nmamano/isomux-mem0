# isomux-mem0

A [mem0](https://mem0.ai) memory layer for [isomux](https://github.com/nmamano/isomux) agents. Extracts facts from each user/assistant turn and surfaces relevant ones to the agent on subsequent turns, so the boss doesn't keep re-stating context the agent should already know.

The plugin lives outside the isomux git history to keep `mem0ai`'s wide transitive dep tree (Anthropic, OpenAI, Qdrant client, Ollama, multiple vector-store adapters) isolated from the host. Operators enable it by referencing this directory's absolute path from `office-config.json`'s `enabledPlugins` — no symlink, no copy. See setup below.

## Choose a backend

Two backends ship in this repo, dispatched at runtime by the resolved `mode`:

| Mode                | Storage                               | Extractor                       | Required credentials                                 |
| ------------------- | ------------------------------------- | ------------------------------- | ---------------------------------------------------- |
| **cloud** (default) | mem0's hosted service (`api.mem0.ai`) | mem0 server-side                | `MEM0_API_KEY`                                       |
| **oss**             | Self-hosted Qdrant                    | Anthropic Claude (configurable) | `MEM0_OSS_EMBEDDER_API_KEY` + `MEM0_OSS_LLM_API_KEY` |

### Configuration surface

Non-secret config (mode, Qdrant URL, collection name, providers, models, dimension, infer flag) lives in a JSON file at `<plugin-dir>/config.json` — i.e. next to this README, in whichever directory you cloned the plugin into. Override the path with `MEM0_CONFIG_FILE` if you want central or shared config across multiple plugin checkouts. API keys remain in env — they're secrets and shouldn't sit in an inspectable file. Three sources are merged with this precedence (highest first):

1. **Per-setting env vars** (`MEM0_MODE`, `MEM0_OSS_QDRANT_URL`, `MEM0_OSS_COLLECTION`, …) — overrides for ad-hoc cases (CI, smoke test, one-off experiments).
2. **Config file** — the operator-friendly surface for everything else.
3. **Hard-coded defaults** baked into the plugin.

Copy `config.example.json` from this repo to `config.json` (same directory) as a starting point. `config.json` is `.gitignore`d — it's intentionally local operator state, not meant to be committed with the plugin. Every field is optional; omit any field to inherit the default. Schema is validated at parse time — a malformed value throws once with a clear message rather than failing deep inside mem0.

```json
{
  "mode": "oss",
  "oss": {
    "qdrantUrl": "http://localhost:6333",
    "collection": "isomux_mem0",
    "embedderProvider": "openai",
    "embedderModel": "text-embedding-3-small",
    "embeddingDimension": 1536,
    "llmProvider": "anthropic",
    "llmModel": "claude-haiku-4-5",
    "infer": true
  }
}
```

`mode` is parsed strictly. `cloud` / `oss` are accepted; anything else throws. Default is `cloud`.

> ⚠ **Config resolution is sticky.** The plugin resolves config once at first hook call and caches the result — including rejections. If you set a bad value (typo'd mode, malformed JSON, missing required key for the active provider), the failure repeats on every subsequent turn until you **restart isomux** with the corrected config. Editing the file or re-exporting an env var does not retroactively fix the running process; the cached rejected promise outlives the change.

## Common setup (both modes)

**Requires [Bun](https://bun.sh/).** This plugin relies on Bun's `bun install` to resolve `mem0ai`'s many peer dependencies (`@anthropic-ai/sdk`, `@qdrant/js-client-rest`, `openai`, `ollama`, …). `npm install` and `pnpm install` do NOT pull peer deps eagerly and will leave the plugin with a half-installed dependency tree that fails on first turn. The isomux server itself also runs on Bun, so this matches the host runtime.

```bash
# 1. clone (or copy) this dir to wherever you want — e.g. ~/nil/isomux-mem0
cd ~/nil/isomux-mem0
bun install

# 2. enable in ~/.isomux/office-config.json (edit by hand; no UI in v0).
#    Add an enabledPlugins array with an {id, path} entry pointing at
#    this directory's absolute (or ~/) path:
# {
#   ...
#   "enabledPlugins": [
#     { "id": "mem0", "path": "/home/nil/nil/isomux-mem0" }
#   ]
# }

# 3. recommended: disable Claude's parallel auto-memory so the two don't
#    fight over the same facts. Edit ~/.claude/settings.json:
# { "autoMemoryEnabled": false, ... }
```

No symlink needed — the plugin loader reads the explicit `path` field from `office-config.json` directly. The path can point anywhere on disk.

To disable: remove the `"mem0"` entry from `enabledPlugins` (or delete the whole array) and restart. The plugin dir can stay in place.

## Cloud mode (default)

```bash
# Make MEM0_API_KEY available to the isomux server process by adding an
# Environment= line under [Service] in the unit file, same pattern as
# OSS mode (below). Edit ~/.config/systemd/user/isomux.service:
#
#   [Service]
#   Environment=MEM0_API_KEY=m0-...
#
# Then:
systemctl --user daemon-reload
systemctl --user restart isomux
```

> **Don't use `systemctl --user set-environment` for plugin secrets** —
> not just OSS keys but any of them, `MEM0_API_KEY` included. That command
> writes to the per-user systemd manager's persistent env, which is then
> inherited by _every_ user service (not just isomux) and is invisible to
> anyone reading the unit file later. Unit-file `Environment=` keeps the
> credential scoped to isomux and grep-discoverable. The acute risk
> (canonical names like `ANTHROPIC_API_KEY` hijacking the Claude Agent SDK's
> subscription auth) is OSS-specific, but the hygiene applies to cloud too.

## OSS mode (self-hosted)

OSS mode self-hosts the **storage** (Qdrant on your box) but does NOT give you full local-only operation by default — message content is still embedded via OpenAI and extracted via Anthropic. For full local, see "Going fully local" below.

```bash
# 1. start Qdrant via the bundled docker-compose
cd ~/nil/isomux-mem0
docker compose up -d
# verify: curl -s localhost:6333/healthz   # should return "healthz check passed"

# 2. create the config file. The plugin reads ./config.json (next to its own
#    source) by default. config.example.json in this repo is a ready-to-copy
#    starting point with the OpenAI/Anthropic defaults populated. Note that
#    config.json is .gitignore'd — operator settings stay local to your
#    checkout, not committed alongside the plugin code.
cp config.example.json config.json
# Edit config.json to swap providers, change the Qdrant collection, point
# at a remote Qdrant, etc. See the field table below.

# 3. put the API keys in the isomux systemd unit file as `Environment=` lines.
#    Keys are the ONLY config that stays in env — they're secrets, the file is
#    for the rest. DO NOT use `systemctl --user set-environment` for keys —
#    that writes to the per-user systemd manager's persistent env, inherited
#    by every user service and invisible to unit-file readers. Unit-file
#    `Environment=` keeps the credential scoped to isomux and grep-discoverable.
#
#   [Service]
#   Environment=MEM0_OSS_EMBEDDER_API_KEY=sk-...        # OpenAI
#   Environment=MEM0_OSS_LLM_API_KEY=sk-ant-...         # Anthropic
#
# IMPORTANT — do not use the canonical OPENAI_API_KEY / ANTHROPIC_API_KEY
# names. isomux spawns the Claude Agent SDK as a subprocess; the SDK treats
# ANTHROPIC_API_KEY in its env as "use API billing", silently overriding the
# user's subscription OAuth. The plugin-namespaced names above keep mem0's
# credentials scoped to mem0.

# 4. (optional) verify the OSS path before flipping isomux to it.
#
# Keys live in the unit file, NOT your shell. Bridge them in for one run:
MEM0_OSS_SMOKE_LIVE=1 \
  MEM0_OSS_EMBEDDER_API_KEY="sk-..." \
  MEM0_OSS_LLM_API_KEY="sk-ant-..." \
  bun run scripts/smoke-test.ts
# This writes a memory under a synthetic agent A and confirms agent B
# cannot retrieve it. Uses a per-run collection name; safe to run
# alongside production data.

# 5. restart isomux
systemctl --user daemon-reload
systemctl --user restart isomux
```

### Config-file fields

The config file (`<plugin-dir>/config.json` by default, or wherever `MEM0_CONFIG_FILE` points) holds the non-secret OSS config. All fields are optional; omit any to inherit its default. Each field also has an env-var override (highest priority).

| Field (config file)      | Env override                   | Default                  | Notes                                                                                                                                                                                                                                                                                                             |
| ------------------------ | ------------------------------ | ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mode` (top-level)       | `MEM0_MODE`                    | `cloud`                  | `"cloud"` or `"oss"`. Anything else throws.                                                                                                                                                                                                                                                                       |
| `oss.qdrantUrl`          | `MEM0_OSS_QDRANT_URL`          | `http://localhost:6333`  | Qdrant REST endpoint. For Qdrant Cloud, append the explicit port (e.g. `https://xxx.qdrant.io:6333`) — `mem0ai/oss`'s URL parser falls back to 6333 when the port is absent, which mismatches Qdrant Cloud's `:6333` requirement for REST.                                                                        |
| `oss.collection`         | `MEM0_OSS_COLLECTION`          | `isomux_mem0`            | Qdrant collection name. **Change this whenever you switch embedders** — vector dimensions must match the collection.                                                                                                                                                                                              |
| `oss.embedderProvider`   | `MEM0_OSS_EMBEDDER_PROVIDER`   | `openai`                 | Plugin only wires `apiKey` for `openai` (via `MEM0_OSS_EMBEDDER_API_KEY`) and assumes `ollama` needs no key. Other providers mem0-oss accepts (`lmstudio`, `google`, `azure_openai`, `langchain`) are selectable but require code changes here to plumb their credentials.                                        |
| `oss.embedderModel`      | `MEM0_OSS_EMBEDDER_MODEL`      | `text-embedding-3-small` | If you change this, also change `embeddingDimension` to match the new model's output dimension and `collection` to a fresh name (Qdrant locks dimension at collection-create time).                                                                                                                               |
| `oss.embeddingDimension` | `MEM0_OSS_EMBEDDING_DIMENSION` | `1536`                   | Positive integer. Must match the embedder's output dimension. Used for both the embedder config and the Qdrant collection dimension. Any non-positive-integer value throws.                                                                                                                                       |
| `oss.llmProvider`        | `MEM0_OSS_LLM_PROVIDER`        | `anthropic`              | Plugin only wires `apiKey` for `anthropic` (via `MEM0_OSS_LLM_API_KEY`) and assumes `ollama` needs no key. Other providers mem0-oss accepts (`openai`, `groq`, `lmstudio`, `google`, `azure_openai`, `mistral`, `deepseek`, `langchain`) are selectable but require code changes here to plumb their credentials. |
| `oss.llmModel`           | `MEM0_OSS_LLM_MODEL`           | `claude-haiku-4-5`       | Extractor model. Haiku is cheap+fast; bump to Sonnet/Opus if extraction quality looks weak.                                                                                                                                                                                                                       |
| `oss.infer`              | `MEM0_OSS_INFER`               | `true`                   | Set to `false` to skip the extractor LLM entirely and store raw text. The embedder is still called on every add(), so this is a degraded mode only when _the extractor_ is the failing dep — not the embedder.                                                                                                    |

Env vars NOT in the config file (secrets — stay in env):

| Env var                     | Required when                        | Notes                                                                                                                                                                                      |
| --------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `MEM0_API_KEY`              | mode=cloud                           | mem0 cloud API key.                                                                                                                                                                        |
| `MEM0_OSS_EMBEDDER_API_KEY` | mode=oss + `embedderProvider=openai` | Plugin-namespaced — intentionally _not_ `OPENAI_API_KEY`, to keep this credential from leaking into the Claude Agent SDK subprocesses isomux spawns. Unused when the embedder is `ollama`. |
| `MEM0_OSS_LLM_API_KEY`      | mode=oss + `llmProvider=anthropic`   | Plugin-namespaced — intentionally _not_ `ANTHROPIC_API_KEY`, for the same Claude-SDK-billing-leak reason. Unused when the extractor is `ollama`.                                           |
| `MEM0_CONFIG_FILE`          | (optional)                           | Path to a non-default config file location.                                                                                                                                                |

### Going fully local

For zero outbound API calls in OSS mode, switch the embedder and extractor to Ollama. Ollama must be installed and running on the box (the plugin uses Ollama's default `http://localhost:11434`).

```bash
ollama pull nomic-embed-text          # or any local embedding model
ollama pull llama3.1:8b               # or any local instruct model
```

Edit `<plugin-dir>/config.json`:

```json
{
  "mode": "oss",
  "oss": {
    "embedderProvider": "ollama",
    "embedderModel": "nomic-embed-text",
    "embeddingDimension": 768,
    "llmProvider": "ollama",
    "llmModel": "llama3.1:8b",
    "collection": "isomux_mem0_local"
  }
}
```

Then `systemctl --user restart isomux`. (Ollama needs no API keys, so the unit file's `Environment=` lines for `MEM0_OSS_EMBEDDER_API_KEY` / `MEM0_OSS_LLM_API_KEY` can be removed too, though leaving them in does no harm.)

`nomic-embed-text` returns 768-dim vectors (vs OpenAI's 1536). Three things must change together when swapping embedders: the embedder provider/model, `embeddingDimension` to match the new model's output, and `collection` to a fresh name (Qdrant locks dimension at collection-create time and won't accept a different vector size into an existing collection).

### Latency budget

The isomux host enforces a 10s timeout on `afterTurn` plugins. The OSS extractor path (embedder + Anthropic Claude Haiku + Qdrant write) typically lands in 1.5–3.5s. If you switch to a stronger extractor (e.g. Sonnet) and bump past 10s, the fix is plugin-side (batch/queue writes asynchronously) — **not** loosening the host-side timeout. See `~/nil/isomux/internal-docs/isomux-plugin-system.md`.

### Known limitation: no cross-turn extraction context

Under OSS mode, the extractor LLM call sees only **this turn's** user+assistant exchange — not the recent message history that mem0-oss otherwise pipes in as `lastKMessages`. The reason: mem0-oss's only `getLastMessages`-implementing history store is `SQLiteManager`, which depends on the `better-sqlite3` native addon. That addon does not run under Bun ([bun#4290](https://github.com/oven-sh/bun/issues/4290)), so we run with `disableHistory: true`.

The practical impact: facts whose meaning depends on resolving references to prior messages (e.g. "I changed my mind about that", "the same one I mentioned earlier") may extract less accurately or be missed. Facts that stand on their own within a single exchange are unaffected. Cloud mode is not affected by this limitation — mem0 cloud manages its own history server-side.

To restore cross-turn context, either (a) wait for Bun to ship better-sqlite3 support, or (b) implement a Bun-compatible history store and patch mem0-oss to accept a custom history-manager instance (the SDK currently hard-codes its three providers).

## How it works

Two hooks fire from isomux core for every agent turn:

- **`beforeTurn`** — searches mem0 for up to 5 memories relevant to the user's incoming text, scoped by `user_id` (the boss who manages the agent) and `agent_id`. Matches are formatted as a bulleted list and prepended to the outgoing prompt, wrapped in `--- begin plugin: mem0 ---` / `--- end plugin: mem0 ---` delimiters.

- **`afterTurn`** — on completed turns with non-empty assistant text, ships `[user_message, assistant_message]` to the active backend's `add()` API. In cloud mode mem0 handles extraction, dedup, and storage server-side; in OSS mode a local Anthropic call (default) does the extraction and writes the resulting fact(s) to Qdrant. Failed and interrupted turns are skipped in v0 — partial assistant text tends to extract noise.

## Identity mapping

| mem0 field          | isomux source                            | Fallback                                              |
| ------------------- | ---------------------------------------- | ----------------------------------------------------- |
| `user_id`           | `ctx.userId` (stable hex id of the boss) | `ctx.username`, then `"__unassigned__"`               |
| `agent_id`          | `ctx.agentId`                            | —                                                     |
| `run_id`            | `ctx.sessionId`                          | `"__pending__"` (rare; first turn before system_init) |
| `metadata.room`     | `ctx.roomName`                           | —                                                     |
| `metadata.cwd`      | `ctx.cwd`                                | —                                                     |
| `metadata.username` | `ctx.username`                           | `null`                                                |

`user_id` deliberately uses the stable hex id rather than the display name — a boss rename mustn't orphan their memories. The display name still goes into `metadata.username` for human-readability of records in the mem0 dashboard.

Every fact is stored under the boss's `user_id` and the writing agent's `agent_id`. Cross-boss isolation falls out of `user_id` partitioning. Cross-agent sharing within one boss (so a preference stated to one agent surfaces for the others) is a planned extension via a scope classifier at extraction time — see the Phase 3 design notes.

## Failure handling

Plugin throws and timeouts are caught by isomux's hook bus and logged to `~/.isomux/logs/plugins.jsonl`. A missing API key, network blip, or mem0 outage never blocks the turn. Operator monitors that log for trouble.

## Tradeoffs

- **Per-agent scope, not per-boss.** Each fact is stored under the writing agent's `agent_id` within the boss's `user_id` partition. Cross-boss leakage is impossible; the trade is that a fact a boss states to one agent isn't visible to their other agents. A scope classifier to widen sharing per fact is on the roadmap.
- **Skips failed/interrupted turns.** Partial assistant text tends to extract noise, so the writer stays out of those turns. Storing them behind a flag is a future option.
- **Stores original user text, not the full prefixed payload.** `afterTurn` uses `ctx.originalText` (sender-prefix-free, plugin-prefix-free user input) rather than `input.userTextSent` (which includes other plugins' prefix blocks plus mem0's own retrieved-memories block). Otherwise the extractor would learn from its own output.
- **OSS mode self-hosts storage, not inference.** Qdrant runs locally; the embedder (OpenAI) and extractor (Anthropic) still call out by default. For zero outbound traffic, switch both to Ollama via `oss.embedderProvider` and `oss.llmProvider` in the config file — see "Going fully local" above.

## Why a separate repo

Two reasons. First, `mem0ai` pulls in a wide transitive dep tree — Anthropic, OpenAI, Qdrant client, Ollama, and multiple vector-store adapters — that has no business in the host's `bun.lock`. Keeping it out shortens boot time and shrinks the audit surface for isomux itself. Second, this is one of several plausible plugins (audit, redaction, observability) that should evolve and version on their own cadence. The `{id, path}` enablement shape in `office-config.json` is designed exactly for plugins that live on their own.
