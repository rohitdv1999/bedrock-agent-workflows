import { scanForInjection } from "../lib/injection";
import type { KnowledgeSource } from "../lib/kb";
import { emitMetrics } from "../lib/metrics";
import { defineTool } from "./define";
import type { ToolContext } from "./define";

export type SearchKnowledgeBaseCtx = ToolContext & { kb: KnowledgeSource };

export const searchKnowledgeBase = defineTool<"search_knowledge_base", SearchKnowledgeBaseCtx>(
  "search_knowledge_base",
  async ({ query, maxResults }, ctx) => {
    const found = await ctx.kb.search(query, maxResults);

    // Retrieved text is untrusted. Anything that tries to instruct the model is
    // withheld, and only a count is returned.
    const passages = [];
    let quarantined = 0;
    for (const p of found) {
      const scan = scanForInjection(`${p.title}\n${p.text}`);
      if (scan.flagged) {
        quarantined += 1;
        ctx.log.warn("retrieved passage quarantined", { sourceId: p.sourceId, matches: scan.matches });
        continue;
      }
      passages.push({ sourceId: p.sourceId, title: p.title, text: p.text });
    }
    if (quarantined > 0) {
      emitMetrics({ Tool: "search_knowledge_base" }, { InjectionQuarantined: { value: quarantined, unit: "Count" } });
    }
    return {
      data: { passages, quarantined },
      sourceIds: passages.map((p) => p.sourceId),
    };
  },
);
