import type { AgentConfig } from "../config";
import type { LoopDeps, LoopTool } from "../agent/loop";
import type { ModelClient } from "../agent/types";
import { FITMENT, INVENTORY, PRODUCTS } from "../data/seed";
import { LocalMarkdownKb } from "../lib/kb";
import type { Logger } from "../lib/logger";
import { MemoryStore } from "../lib/store";
import { checkCompatibility } from "../tools/checkCompatibility";
import { checkInventory } from "../tools/checkInventory";
import { createHold } from "../tools/createHold";
import { lookupProduct } from "../tools/lookupProduct";
import { searchKnowledgeBase } from "../tools/searchKnowledgeBase";

export const ALL_TOOLS = [
  lookupProduct,
  checkInventory,
  checkCompatibility,
  searchKnowledgeBase,
  createHold,
] as unknown as LoopTool[];

export function createMemoryStore(): MemoryStore {
  return new MemoryStore(structuredClone(PRODUCTS), structuredClone(INVENTORY), structuredClone(FITMENT));
}

/** Wire the loop to in-memory data and the bundled Markdown corpus. */
export function createLocalDeps(
  client: ModelClient,
  log: Logger,
  overrides: Partial<LoopDeps> = {},
  config: Partial<AgentConfig> = {},
): LoopDeps & { store: MemoryStore } {
  const store = createMemoryStore();
  return {
    client,
    config: { modelId: "local-scripted-model", maxIterations: 8, maxTokens: 1024, ...config },
    log,
    tools: ALL_TOOLS,
    toolDeps: { store, kb: new LocalMarkdownKb() },
    store,
    ...overrides,
  };
}
