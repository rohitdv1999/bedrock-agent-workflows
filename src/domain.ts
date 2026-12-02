export interface Product {
  sku: string;
  name: string;
  brand: string;
  category: string;
  priceCents: number;
  description: string;
}

export interface InventoryRecord {
  sku: string;
  storeId: string;
  storeName: string;
  quantity: number;
}

export interface FitmentRecord {
  sku: string;
  vehicleKey: string;
  fits: boolean;
  note?: string;
}

export interface Hold {
  holdId: string;
  sku: string;
  storeId: string;
  quantity: number;
  customerRef: string;
  correlationId: string;
  createdAt: string;
  /** Epoch seconds, used as the DynamoDB TTL attribute. */
  expiresAtEpoch: number;
}

export interface Vehicle {
  year: number;
  make: string;
  model: string;
}

/** Canonical fitment key: `2021-kestrel-arrow`. */
export function vehicleKey(v: Vehicle): string {
  const slug = (s: string) => s.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  return `${v.year}-${slug(v.make)}-${slug(v.model)}`;
}

/** Source ids are what grounded answers cite, as `[src:<id>]`. */
export const sourceId = {
  product: (sku: string) => `product:${sku}`,
  inventory: (sku: string, storeId: string) => `inventory:${sku}@${storeId}`,
  fitment: (sku: string, key: string) => `fitment:${sku}@${key}`,
  hold: (holdId: string) => `hold:${holdId}`,
};
