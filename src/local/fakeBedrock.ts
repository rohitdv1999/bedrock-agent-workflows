import type { ContentBlock, ConverseCommandInput, Message } from "@aws-sdk/client-bedrock-runtime";
import { extractText } from "../agent/messages";
import type { ConverseResult, ModelClient } from "../agent/types";
import { STORES } from "../data/seed";

interface PastCall {
  name: string;
  input: Record<string, unknown>;
  result: { data?: Record<string, unknown>; sourceIds?: string[]; error?: { type: string; message: string } };
}

/** Pair every toolUse in the transcript with the toolResult that answered it. */
function pastCalls(messages: Message[]): PastCall[] {
  const uses = new Map<string, { name: string; input: Record<string, unknown> }>();
  const calls: PastCall[] = [];
  for (const m of messages) {
    for (const block of m.content ?? []) {
      if ("toolUse" in block && block.toolUse?.toolUseId) {
        uses.set(block.toolUse.toolUseId, {
          name: block.toolUse.name ?? "",
          input: (block.toolUse.input ?? {}) as Record<string, unknown>,
        });
      }
      if ("toolResult" in block && block.toolResult?.toolUseId) {
        const use = uses.get(block.toolResult.toolUseId);
        const json = block.toolResult.content?.find((c) => "json" in c);
        if (use && json && "json" in json) {
          calls.push({ ...use, result: json.json as PastCall["result"] });
        }
      }
    }
  }
  return calls;
}

const cite = (ids: string[] | undefined) => (ids ?? []).map((id) => `[src:${id}]`).join("");
const usd = (cents: number) => `$${(cents / 100).toFixed(2)}`;

/**
 * A deterministic stand-in for Bedrock. It reads the question, plans the same
 * tool sequence a model would (lookup, inventory, compatibility, knowledge
 * base, hold), emits one `toolUse` per turn, and writes the final answer from
 * whatever the tools returned. No randomness, no network.
 *
 * When the tools return nothing useful it answers confidently anyway, which
 * mimics a model answering from memory. The grounding check must catch that.
 */
export class ScriptedModel implements ModelClient {
  private n = 0;

  async converse(input: ConverseCommandInput): Promise<ConverseResult> {
    const messages = input.messages ?? [];
    const question = extractText(messages.find((m) => m.role === "user"));
    const calls = pastCalls(messages);
    const next = this.nextTool(question, calls);
    this.n += 1;

    const message: Message = next
      ? {
          role: "assistant",
          content: [
            { toolUse: { toolUseId: `tooluse-${this.n}`, name: next.name, input: next.input as never } } as ContentBlock,
          ],
        }
      : { role: "assistant", content: [{ text: this.compose(calls) }] };

    const size = JSON.stringify(messages).length;
    return {
      output: { message },
      stopReason: next ? "tool_use" : "end_turn",
      usage: { inputTokens: Math.ceil(size / 4), outputTokens: next ? 40 : 90 },
    };
  }

  private nextTool(question: string, calls: PastCall[]): { name: string; input: Record<string, unknown> } | undefined {
    const has = (name: string) => calls.some((c) => c.name === name);
    const sku = /\b[A-Z]{2,4}-\d{3,5}\b/.exec(question)?.[0];
    const store = STORES.find((s) => question.toLowerCase().includes(s.name.toLowerCase()));
    const vehicleMatch = /\b((?:19|20)\d{2})\s+([A-Za-z]+)\s+([A-Za-z]+)\b/.exec(question);
    const wantsHold = /\b(hold|reserve|set aside)\b/i.test(question);
    const customerRef = /\bcustomer ref(?:erence)?\s+([A-Za-z0-9_-]{3,40})/i.exec(question)?.[1];

    if (sku && !has("lookup_product")) return { name: "lookup_product", input: { sku } };
    if (sku && !has("check_inventory")) {
      return { name: "check_inventory", input: store ? { sku, storeId: store.storeId } : { sku } };
    }
    if (sku && vehicleMatch && !has("check_compatibility")) {
      const [, year, make, model] = vehicleMatch;
      return { name: "check_compatibility", input: { sku, vehicle: { year: Number(year), make, model } } };
    }
    if (!sku && !has("search_knowledge_base")) {
      return { name: "search_knowledge_base", input: { query: question, maxResults: 3 } };
    }
    if (sku && wantsHold && store && customerRef && !has("create_hold")) {
      return { name: "create_hold", input: { sku, storeId: store.storeId, quantity: 1, customerRef } };
    }
    return undefined;
  }

  private compose(calls: PastCall[]): string {
    const lines: string[] = [];
    for (const c of calls) {
      const data = c.result.data ?? {};
      const ids = c.result.sourceIds;
      if (c.result.error) {
        lines.push(`The ${c.name} step failed (${c.result.error.type}).`);
        continue;
      }
      if (c.name === "lookup_product" && data.found) {
        const p = data.product as { sku: string; name: string; priceCents: number };
        lines.push(`${p.sku} is the ${p.name} at ${usd(p.priceCents)} ${cite(ids)}.`);
      } else if (c.name === "lookup_product") {
        lines.push("I could not find that SKU in the catalog.");
      } else if (c.name === "check_inventory") {
        const stores = (data.stores ?? []) as Array<{ storeName: string; quantity: number }>;
        lines.push(
          stores.length
            ? `Stock: ${stores.map((s) => `${s.storeName} has ${s.quantity}`).join(", ")} ${cite(ids)}.`
            : "No stock record exists for that store.",
        );
      } else if (c.name === "check_compatibility") {
        const status = String(data.status);
        lines.push(
          status === "unknown"
            ? "I have no fitment record for that vehicle, so I can't confirm it fits."
            : `Fitment: it ${status === "fits" ? "fits" : "does not fit"} that vehicle${data.note ? ` (${String(data.note)})` : ""} ${cite(ids)}.`,
        );
      } else if (c.name === "search_knowledge_base") {
        const passages = (data.passages ?? []) as Array<{ text: string }>;
        const top = passages[0];
        if (top) {
          lines.push(`${top.text.split("\n").slice(1).join(" ").trim()} ${cite(ids?.slice(0, 1))}`);
        }
      } else if (c.name === "create_hold") {
        lines.push(`Your hold ${String(data.holdId)} is confirmed until ${String(data.expiresAt)} ${cite(ids)}.`);
      }
    }
    if (lines.length === 0) {
      // Simulated failure mode: an answer from memory with no supporting source.
      return "The torque spec for that job is 85 ft-lb in a star pattern.";
    }
    return lines.join(" ");
  }
}
