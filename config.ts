// Plugin configuration resolution.
//
// Three sources merged with this precedence (highest wins):
//
//   1. Per-setting env vars (`MEM0_MODE`, `MEM0_OSS_QDRANT_URL`, …) —
//      kept as overrides for ad-hoc cases (CI, smoke test, one-off
//      experiments). The smoke test relies on this to force a per-run
//      Qdrant collection without editing any file.
//   2. Operator config file at `<plugin-dir>/config.json` — next to
//      this module, intentionally `.gitignore`d as local operator state
//      (or `$MEM0_CONFIG_FILE` for non-default locations).
//   3. Hard-coded defaults below.
//
// Secrets (API keys) are NEVER read from the config file — they stay in
// env regardless of which mode is active. The file holds only `mode`
// and non-secret OSS provider config. Three keys remain env-only:
//   - MEM0_API_KEY              (cloud mode)
//   - MEM0_OSS_EMBEDDER_API_KEY (OSS embedder, when provider=openai)
//   - MEM0_OSS_LLM_API_KEY      (OSS extractor, when provider=anthropic)
//
// Resolution is lazy and one-shot. We cache the resolved config —
// including any throw — so a malformed file or env value surfaces once
// per process rather than re-running parse on every hook call. Fixing
// a bad config requires a process restart (same sticky-rejection
// contract as the backend dispatch; see README).

import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export type Mode = "cloud" | "oss";

export interface OssConfig {
  qdrantUrl: string;
  collection: string;
  embedderProvider: string;
  embedderModel: string;
  embeddingDimension: number;
  llmProvider: string;
  llmModel: string;
  infer: boolean;
}

export interface ResolvedConfig {
  mode: Mode;
  oss: OssConfig;
}

// File path resolution: env override > default. The default sits next
// to this module via `import.meta.dir` — the config describes this
// plugin checkout's behavior, not global isomux state, so it belongs
// with the code. The `config.json` file is intentionally `.gitignore`d
// so operator edits don't accidentally land in the plugin's git history;
// `config.example.json` is tracked as the starting template. Operators
// who want a non-default location (shared config across checkouts,
// system-wide install, etc.) set `MEM0_CONFIG_FILE`.
const DEFAULT_CONFIG_PATH = join(import.meta.dir, "config.json");

const DEFAULTS: ResolvedConfig = {
  mode: "cloud",
  oss: {
    qdrantUrl: "http://localhost:6333",
    collection: "isomux_mem0",
    embedderProvider: "openai",
    embedderModel: "text-embedding-3-small",
    embeddingDimension: 1536,
    llmProvider: "anthropic",
    llmModel: "claude-haiku-4-5",
    infer: true,
  },
};

// Shape of the JSON file — every field optional, defaulted at resolve
// time. Validated at parse time so a malformed value throws once with
// a useful message instead of triggering a confused failure deep in
// mem0's Memory() constructor.
interface FileConfig {
  mode?: string;
  oss?: {
    qdrantUrl?: string;
    collection?: string;
    embedderProvider?: string;
    embedderModel?: string;
    embeddingDimension?: number;
    llmProvider?: string;
    llmModel?: string;
    infer?: boolean;
  };
}

// Sticky cache: stores either the resolved config or the error that
// resolution threw. Subsequent calls return the cached outcome verbatim.
// Without this, a thrown resolve() would leave cached === null, and the
// next call would re-run parse — re-throwing on every hook call instead of
// once per process. Operators see one clean error per restart cycle.
type Outcome =
  | { ok: true; value: ResolvedConfig }
  | { ok: false; error: unknown };
let outcome: Outcome | null = null;

/** Resolve and cache the plugin config. Called lazily from the first
 *  hook to fire so module load remains cheap. Throws are cached too —
 *  fixing a bad file or env requires a process restart, matching the
 *  cached-rejection contract on the backend dispatch. */
export function getConfig(): ResolvedConfig {
  if (outcome === null) {
    try {
      outcome = { ok: true, value: resolve() };
    } catch (error) {
      outcome = { ok: false, error };
    }
  }
  if (outcome.ok) return outcome.value;
  throw outcome.error;
}

/** Test-only — reset the cache so a test can re-parse with a different
 *  env. NOT exported from index.ts; only the smoke test and any future
 *  unit tests should call this. */
export function _resetConfigCacheForTests(): void {
  outcome = null;
}

function resolve(): ResolvedConfig {
  const fileConfig = readFileIfPresent();
  return {
    mode: resolveMode(fileConfig),
    oss: resolveOss(fileConfig),
  };
}

function readFileIfPresent(): FileConfig {
  const path = process.env.MEM0_CONFIG_FILE || DEFAULT_CONFIG_PATH;
  // statSync throws ENOENT if absent; cheaper than existsSync + read
  // for the happy-path "file isn't there" case.
  try {
    statSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(
      `mem0 config file at ${JSON.stringify(path)} could not be stat'd: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  }
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    throw new Error(
      `mem0 config file at ${JSON.stringify(path)} could not be read: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `mem0 config file at ${JSON.stringify(path)} is not valid JSON: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(
      `mem0 config file at ${JSON.stringify(path)} must be a JSON object; got ${
        Array.isArray(parsed) ? "array" : typeof parsed
      }`,
    );
  }
  return validateShape(parsed as Record<string, unknown>, path);
}

// Strict shape validation. We deliberately do NOT use zod here even
// though mem0ai pulls it in transitively — the surface is small, the
// error messages we want are specific, and hand-rolling keeps the
// validator dependency-free for any future split into its own package.
//
// Strictness rules:
// - Unknown top-level keys reject (a typo like `osss` would otherwise be
//   silently ignored, and the operator would wonder why their setting
//   doesn't take effect).
// - Unknown `oss.*` keys reject for the same reason (`embedderModle`).
// - Empty strings reject — in env-var land empty means "unset" by
//   convention, but a present-in-file empty string is almost certainly
//   a mistake (and would otherwise short-circuit through the `||`
//   fallback chain and silently become the default).
const ALLOWED_TOP_KEYS = new Set(["mode", "oss"]);
const ALLOWED_OSS_KEYS = new Set([
  "qdrantUrl",
  "collection",
  "embedderProvider",
  "embedderModel",
  "embeddingDimension",
  "llmProvider",
  "llmModel",
  "infer",
]);
const OSS_STRING_FIELDS = [
  "qdrantUrl",
  "collection",
  "embedderProvider",
  "embedderModel",
  "llmProvider",
  "llmModel",
] as const;

function validateShape(o: Record<string, unknown>, path: string): FileConfig {
  // Reject unknown top-level keys before reading any.
  for (const k of Object.keys(o)) {
    if (!ALLOWED_TOP_KEYS.has(k)) {
      throw new Error(
        `mem0 config ${JSON.stringify(path)}: unknown top-level key ${JSON.stringify(k)}; ` +
          `expected one of: ${[...ALLOWED_TOP_KEYS].join(", ")}.`,
      );
    }
  }

  const out: FileConfig = {};
  if ("mode" in o && o.mode !== undefined) {
    if (typeof o.mode !== "string") {
      throw new Error(
        `mem0 config ${JSON.stringify(path)}: 'mode' must be a string; got ${typeof o.mode}`,
      );
    }
    if (o.mode === "") {
      throw new Error(
        `mem0 config ${JSON.stringify(path)}: 'mode' is an empty string; ` +
          `remove the key to inherit the default ("cloud"), or set "cloud" / "oss".`,
      );
    }
    out.mode = o.mode;
  }

  if ("oss" in o && o.oss !== undefined) {
    if (typeof o.oss !== "object" || o.oss === null || Array.isArray(o.oss)) {
      throw new Error(
        `mem0 config ${JSON.stringify(path)}: 'oss' must be an object`,
      );
    }
    const oss = o.oss as Record<string, unknown>;

    // Reject unknown oss keys.
    for (const k of Object.keys(oss)) {
      if (!ALLOWED_OSS_KEYS.has(k)) {
        throw new Error(
          `mem0 config ${JSON.stringify(path)}: unknown key ${JSON.stringify("oss." + k)}; ` +
            `expected one of: ${[...ALLOWED_OSS_KEYS].map((s) => "oss." + s).join(", ")}.`,
        );
      }
    }

    const ossOut: FileConfig["oss"] = {};
    for (const k of OSS_STRING_FIELDS) {
      if (k in oss && oss[k] !== undefined) {
        if (typeof oss[k] !== "string") {
          throw new Error(
            `mem0 config ${JSON.stringify(path)}: 'oss.${k}' must be a string; got ${typeof oss[k]}`,
          );
        }
        if (oss[k] === "") {
          throw new Error(
            `mem0 config ${JSON.stringify(path)}: 'oss.${k}' is an empty string; ` +
              `remove the key to inherit the default.`,
          );
        }
        ossOut[k] = oss[k] as string;
      }
    }
    if ("embeddingDimension" in oss && oss.embeddingDimension !== undefined) {
      const d = oss.embeddingDimension;
      if (typeof d !== "number" || !Number.isInteger(d) || d < 1) {
        throw new Error(
          `mem0 config ${JSON.stringify(path)}: 'oss.embeddingDimension' must be a positive integer; got ${JSON.stringify(d)}`,
        );
      }
      ossOut.embeddingDimension = d;
    }
    if ("infer" in oss && oss.infer !== undefined) {
      if (typeof oss.infer !== "boolean") {
        throw new Error(
          `mem0 config ${JSON.stringify(path)}: 'oss.infer' must be a boolean; got ${typeof oss.infer}`,
        );
      }
      ossOut.infer = oss.infer;
    }
    out.oss = ossOut;
  }
  return out;
}

function resolveMode(fc: FileConfig): Mode {
  const envRaw = process.env.MEM0_MODE;
  if (envRaw !== undefined && envRaw !== "") {
    return parseMode(envRaw, "MEM0_MODE env var");
  }
  if (fc.mode !== undefined && fc.mode !== "") {
    return parseMode(fc.mode, "config file 'mode'");
  }
  return DEFAULTS.mode;
}

function parseMode(raw: string, source: string): Mode {
  if (raw === "cloud") return "cloud";
  if (raw === "oss") return "oss";
  throw new Error(
    `${source} has invalid value ${JSON.stringify(raw)}; expected "cloud" or "oss".`,
  );
}

function resolveOss(fc: FileConfig): OssConfig {
  const f = fc.oss ?? {};
  return {
    qdrantUrl:
      process.env.MEM0_OSS_QDRANT_URL || f.qdrantUrl || DEFAULTS.oss.qdrantUrl,
    collection:
      process.env.MEM0_OSS_COLLECTION ||
      f.collection ||
      DEFAULTS.oss.collection,
    embedderProvider:
      process.env.MEM0_OSS_EMBEDDER_PROVIDER ||
      f.embedderProvider ||
      DEFAULTS.oss.embedderProvider,
    embedderModel:
      process.env.MEM0_OSS_EMBEDDER_MODEL ||
      f.embedderModel ||
      DEFAULTS.oss.embedderModel,
    embeddingDimension: resolveDimension(f.embeddingDimension),
    llmProvider:
      process.env.MEM0_OSS_LLM_PROVIDER ||
      f.llmProvider ||
      DEFAULTS.oss.llmProvider,
    llmModel:
      process.env.MEM0_OSS_LLM_MODEL || f.llmModel || DEFAULTS.oss.llmModel,
    infer: resolveInfer(f.infer),
  };
}

function resolveDimension(fileVal: number | undefined): number {
  const envRaw = process.env.MEM0_OSS_EMBEDDING_DIMENSION;
  if (envRaw !== undefined && envRaw !== "") {
    if (!/^[1-9][0-9]*$/.test(envRaw)) {
      throw new Error(
        `MEM0_OSS_EMBEDDING_DIMENSION has invalid value ${JSON.stringify(envRaw)}; ` +
          "expected a positive decimal integer (e.g. 1536, 768).",
      );
    }
    return Number(envRaw);
  }
  if (fileVal !== undefined) return fileVal;
  return DEFAULTS.oss.embeddingDimension;
}

function resolveInfer(fileVal: boolean | undefined): boolean {
  const envRaw = process.env.MEM0_OSS_INFER;
  if (envRaw !== undefined && envRaw !== "") {
    if (envRaw === "true") return true;
    if (envRaw === "false") return false;
    throw new Error(
      `MEM0_OSS_INFER has invalid value ${JSON.stringify(envRaw)}; expected "true" or "false".`,
    );
  }
  if (fileVal !== undefined) return fileVal;
  return DEFAULTS.oss.infer;
}
