import { sourceId } from "../domain";
import type { DataStore } from "../lib/store";
import { defineTool } from "./define";
import type { ToolContext } from "./define";

export type CheckInventoryCtx = ToolContext & { store: Pick<DataStore, "getInventory"> };

export const checkInventory = defineTool<"check_inventory", CheckInventoryCtx>(
  "check_inventory",
  async ({ sku, storeId }, ctx) => {
    const records = await ctx.store.getInventory(sku, storeId);
    const stores = records.map((r) => ({
      storeId: r.storeId,
      storeName: r.storeName,
      quantity: r.quantity,
      inStock: r.quantity > 0,
    }));
    return {
      data: { sku, stores },
      sourceIds: records.map((r) => sourceId.inventory(r.sku, r.storeId)),
    };
  },
);
