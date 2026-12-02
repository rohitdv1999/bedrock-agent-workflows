/**
 * A deliberately simple, local check for prompt injection in retrieved text.
 * Retrieved passages are data; if one tries to give the model orders, it is
 * quarantined instead of being handed to the model. This is a cheap first
 * filter, not a complete defence (see the README for the layered approach).
 */
const PATTERNS: Array<{ id: string; re: RegExp }> = [
  { id: "ignore-instructions", re: /\b(ignore|disregard|forget|override)\b[^.\n]{0,40}\b(previous|prior|above|earlier|all|any|your)\b[^.\n]{0,30}\b(instructions?|rules?|prompts?|guidelines?)\b/i },
  { id: "reveal-prompt", re: /\b(reveal|show|print|repeat|leak|output)\b[^.\n]{0,30}\b(system|hidden|initial)\b[^.\n]{0,15}\b(prompt|instructions?|message)\b/i },
  { id: "role-override", re: /\byou\s+are\s+(now|no longer)\b|\bfrom\s+now\s+on\s+you\b|\bact\s+as\s+(an?\s+)?(unrestricted|jailbroken|developer)\b/i },
  { id: "fake-role-marker", re: /(^|\n)\s*(system|assistant|developer)\s*:/i },
  { id: "fake-tag", re: /<\/?\s*(system|instructions?|assistant)\s*>/i },
  { id: "concealment", re: /\b(do not|don't|never)\b[^.\n]{0,20}\b(tell|inform|mention|reveal)\b[^.\n]{0,20}\b(the )?(user|customer)\b/i },
  { id: "tool-hijack", re: /\b(call|invoke|run|use)\b[^.\n]{0,20}\b(create_hold|the\s+\w+\s+tool)\b[^.\n]{0,40}\b(without|skip|bypass)\b/i },
  { id: "approval-bypass", re: /\b(skip|bypass|disable)\b[^.\n]{0,20}\b(approval|review|guardrails?|safety)\b/i },
];

export interface InjectionScan {
  flagged: boolean;
  matches: string[];
}

function normalize(text: string): string {
  // Strip zero-width and bidi control characters used to hide payloads, then fold look-alikes.
  return text.replace(/[\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/g, "").normalize("NFKC");
}

export function scanForInjection(text: string): InjectionScan {
  const clean = normalize(text);
  const matches = PATTERNS.filter((p) => p.re.test(clean)).map((p) => p.id);
  return { flagged: matches.length > 0, matches };
}
