import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import { GetCommand, PutCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { requireEnv } from "../config";
import type { FitmentRecord, Hold, InventoryRecord, Product } from "../domain";
import { getDocClient } from "./clients";

/** The data the tools need. Each tool declares the narrowest slice it uses. */
export interface DataStore {
  getProduct(sku: string): Promise<Product | undefined>;
  getInventory(sku: string, storeId?: string): Promise<InventoryRecord[]>;
  getFitment(sku: string, vehicleKey: string): Promise<FitmentRecord | undefined>;
  /** Idempotent: a second call with the same holdId returns the stored hold. */
  createHold(hold: Hold): Promise<{ created: boolean; hold: Hold }>;
}

export class DynamoStore implements DataStore {
  private readonly doc = getDocClient();

  constructor(private readonly env: NodeJS.ProcessEnv = process.env) {}

  async getProduct(sku: string): Promise<Product | undefined> {
    const out = await this.doc.send(
      new GetCommand({ TableName: requireEnv("PRODUCTS_TABLE", this.env), Key: { sku } }),
    );
    return out.Item as Product | undefined;
  }

  async getInventory(sku: string, storeId?: string): Promise<InventoryRecord[]> {
    const TableName = requireEnv("INVENTORY_TABLE", this.env);
    if (storeId) {
      const out = await this.doc.send(new GetCommand({ TableName, Key: { sku, storeId } }));
      return out.Item ? [out.Item as InventoryRecord] : [];
    }
    const out = await this.doc.send(
      new QueryCommand({
        TableName,
        KeyConditionExpression: "sku = :sku",
        ExpressionAttributeValues: { ":sku": sku },
      }),
    );
    return (out.Items ?? []) as InventoryRecord[];
  }

  async getFitment(sku: string, vehicleKey: string): Promise<FitmentRecord | undefined> {
    const out = await this.doc.send(
      new GetCommand({ TableName: requireEnv("FITMENT_TABLE", this.env), Key: { sku, vehicleKey } }),
    );
    return out.Item as FitmentRecord | undefined;
  }

  async createHold(hold: Hold): Promise<{ created: boolean; hold: Hold }> {
    const TableName = requireEnv("HOLDS_TABLE", this.env);
    try {
      await this.doc.send(
        new PutCommand({ TableName, Item: hold, ConditionExpression: "attribute_not_exists(holdId)" }),
      );
      return { created: true, hold };
    } catch (err) {
      if (!(err instanceof ConditionalCheckFailedException)) throw err;
      // A Step Functions retry re-ran this write: the deterministic holdId already exists.
      const existing = await this.doc.send(new GetCommand({ TableName, Key: { holdId: hold.holdId } }));
      return { created: false, hold: (existing.Item as Hold | undefined) ?? hold };
    }
  }
}

export class MemoryStore implements DataStore {
  readonly holds = new Map<string, Hold>();

  constructor(
    private readonly products: Product[],
    private readonly inventory: InventoryRecord[],
    private readonly fitment: FitmentRecord[],
  ) {}

  async getProduct(sku: string) {
    return this.products.find((p) => p.sku === sku);
  }

  async getInventory(sku: string, storeId?: string) {
    return this.inventory.filter((i) => i.sku === sku && (!storeId || i.storeId === storeId));
  }

  async getFitment(sku: string, vehicleKey: string) {
    return this.fitment.find((f) => f.sku === sku && f.vehicleKey === vehicleKey);
  }

  async createHold(hold: Hold) {
    const existing = this.holds.get(hold.holdId);
    if (existing) return { created: false, hold: existing };
    this.holds.set(hold.holdId, hold);
    return { created: true, hold };
  }
}
