import { sourceId } from "../domain";
import type { DataStore } from "../lib/store";
import { defineTool } from "./define";
import type { ToolContext } from "./define";

export type LookupProductCtx = ToolContext & { store: Pick<DataStore, "getProduct"> };

export const lookupProduct = defineTool<"lookup_product", LookupProductCtx>("lookup_product", async ({ sku }, ctx) => {
  const product = await ctx.store.getProduct(sku);
  if (!product) return { data: { found: false, sku }, sourceIds: [] };
  return { data: { found: true, product }, sourceIds: [sourceId.product(sku)] };
});
