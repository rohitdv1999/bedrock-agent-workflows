import type { RefusalReason } from "./types";

const CITATION = /\[src:([^\]\s]+)\]/g;

export function extractCitations(text: string): string[] {
  return [...new Set([...text.matchAll(CITATION)].map((m) => m[1] as string))];
}

export type Grounding = { grounded: true; sources: string[] } | { grounded: false; reason: RefusalReason };

/**
 * An answer is grounded only if it cites at least one source and every cited
 * id was actually returned by a tool in this run. A made-up citation is as bad
 * as no citation, so it is refused rather than trimmed.
 */
export function evaluateGrounding(answer: string, knownSources: string[]): Grounding {
  if (knownSources.length === 0) return { grounded: false, reason: "no_sources" };
  const cited = extractCitations(answer);
  if (cited.length === 0) return { grounded: false, reason: "no_valid_citation" };
  const known = new Set(knownSources);
  if (cited.some((id) => !known.has(id))) return { grounded: false, reason: "unknown_source_cited" };
  return { grounded: true, sources: cited };
}
