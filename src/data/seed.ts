import type { FitmentRecord, InventoryRecord, Product } from "../domain";

/** Fictional store: Larkspur Auto Supply. Fictional makes and models throughout. */
export const STORES = [
  { storeId: "store-riverside", name: "Riverside" },
  { storeId: "store-hilltop", name: "Hilltop" },
  { storeId: "store-lakeview", name: "Lakeview" },
] as const;

export const PRODUCTS: Product[] = [
  {
    sku: "BP-2201",
    name: "Ceramic Brake Pad Set, Front",
    brand: "Larkspur Pro",
    category: "brakes",
    priceCents: 5499,
    description: "Low-dust ceramic front brake pads with chamfered edges and hardware kit.",
  },
  {
    sku: "WB-1180",
    name: "All-Season Wiper Blade, 22 in",
    brand: "Larkspur Basic",
    category: "wipers",
    priceCents: 1299,
    description: "Beam-style 22 inch blade with a graphite-coated rubber edge.",
  },
  {
    sku: "OF-3307",
    name: "Spin-On Oil Filter",
    brand: "Larkspur Pro",
    category: "filters",
    priceCents: 899,
    description: "Spin-on oil filter with anti-drainback valve for 4-cylinder engines.",
  },
  {
    sku: "BT-5124",
    name: "AGM Battery, Group 48",
    brand: "Larkspur Power",
    category: "batteries",
    priceCents: 18999,
    description: "Sealed AGM battery, 760 cold-cranking amps, 36 month replacement warranty.",
  },
];

export const INVENTORY: InventoryRecord[] = [
  { sku: "BP-2201", storeId: "store-riverside", storeName: "Riverside", quantity: 6 },
  { sku: "BP-2201", storeId: "store-hilltop", storeName: "Hilltop", quantity: 0 },
  { sku: "BP-2201", storeId: "store-lakeview", storeName: "Lakeview", quantity: 3 },
  { sku: "WB-1180", storeId: "store-riverside", storeName: "Riverside", quantity: 24 },
  { sku: "WB-1180", storeId: "store-hilltop", storeName: "Hilltop", quantity: 11 },
  { sku: "OF-3307", storeId: "store-lakeview", storeName: "Lakeview", quantity: 40 },
  { sku: "BT-5124", storeId: "store-riverside", storeName: "Riverside", quantity: 2 },
  { sku: "BT-5124", storeId: "store-hilltop", storeName: "Hilltop", quantity: 5 },
];

export const FITMENT: FitmentRecord[] = [
  { sku: "BP-2201", vehicleKey: "2021-kestrel-arrow", fits: true, note: "Front axle, all trims." },
  { sku: "BP-2201", vehicleKey: "2019-marlow-drift", fits: false, note: "Drift uses a larger caliper; use BP-2230." },
  { sku: "WB-1180", vehicleKey: "2021-kestrel-arrow", fits: true, note: "Passenger side." },
  { sku: "OF-3307", vehicleKey: "2022-tern-voyager", fits: true, note: "2.0L engine only." },
  { sku: "BT-5124", vehicleKey: "2022-tern-voyager", fits: true },
  { sku: "BT-5124", vehicleKey: "2021-kestrel-arrow", fits: false, note: "Arrow needs Group 35." },
];
