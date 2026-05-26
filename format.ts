// Shared formatter for `beforeTurn` prefix blocks. Backend-agnostic: both
// cloud `Memory` and OSS `MemoryItem` carry a `memory: string` field, so
// the structural type below covers both.

export interface RetrievedMemory {
  memory?: string;
}

/** Format mem0 search results as a `beforeTurn` prefix block. Returns empty
 *  string when nothing came back (or all records were empty) so the hook bus
 *  drops it without wrapping empty delimiters around it. */
export function formatRetrievedMemories(
  results: ReadonlyArray<RetrievedMemory>,
): string {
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
