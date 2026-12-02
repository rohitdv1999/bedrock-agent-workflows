import { sourceId, vehicleKey } from "../domain";
import type { DataStore } from "../lib/store";
import { defineTool } from "./define";
import type { ToolContext } from "./define";

export type CheckCompatibilityCtx = ToolContext & { store: Pick<DataStore, "getFitment"> };

export const checkCompatibility = defineTool<"check_compatibility", CheckCompatibilityCtx>(
  "check_compatibility",
  async ({ sku, vehicle }, ctx) => {
    const key = vehicleKey(vehicle);
    const record = await ctx.store.getFitment(sku, key);
    if (!record) {
      // Absence from the table is "unknown", never "does not fit".
      return { data: { sku, vehicle: key, status: "unknown" }, sourceIds: [] };
    }
    return {
      data: { sku, vehicle: key, status: record.fits ? "fits" : "does_not_fit", note: record.note },
      sourceIds: [sourceId.fitment(sku, key)],
    };
  },
);
