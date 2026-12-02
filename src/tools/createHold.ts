import { createHash } from "node:crypto";
import { sourceId } from "../domain";
import type { Hold } from "../domain";
import { InsufficientStockError } from "../lib/errors";
import type { DataStore } from "../lib/store";
import { defineTool } from "./define";
import type { ToolContext } from "./define";

const HOLD_TTL_SECONDS = 24 * 60 * 60;

export type CreateHoldCtx = ToolContext & { store: Pick<DataStore, "getInventory" | "createHold"> };

/** Deterministic, so a retried Step Functions task cannot create a second hold. */
export function holdIdFor(correlationId: string, toolUseId: string): string {
  return `H-${createHash("sha256").update(`${correlationId}|${toolUseId}`).digest("hex").slice(0, 12)}`;
}

/** Write tool. In the deployed workflow this only runs after a human approves it. */
export const createHold = defineTool<"create_hold", CreateHoldCtx>("create_hold", async (input, ctx) => {
  const [stock] = await ctx.store.getInventory(input.sku, input.storeId);
  const available = stock?.quantity ?? 0;
  if (input.quantity > available) {
    throw new InsufficientStockError(
      `Only ${available} unit(s) of ${input.sku} at ${input.storeId}; cannot hold ${input.quantity}.`,
    );
  }
  const now = ctx.now();
  const hold: Hold = {
    holdId: holdIdFor(ctx.correlationId, ctx.toolUseId),
    sku: input.sku,
    storeId: input.storeId,
    quantity: input.quantity,
    customerRef: input.customerRef,
    correlationId: ctx.correlationId,
    createdAt: now.toISOString(),
    expiresAtEpoch: Math.floor(now.getTime() / 1000) + HOLD_TTL_SECONDS,
  };
  const { created, hold: stored } = await ctx.store.createHold(hold);
  return {
    data: {
      holdId: stored.holdId,
      status: "held",
      alreadyExisted: !created,
      sku: stored.sku,
      storeId: stored.storeId,
      quantity: stored.quantity,
      expiresAt: new Date(stored.expiresAtEpoch * 1000).toISOString(),
    },
    sourceIds: [sourceId.hold(stored.holdId)],
  };
});
