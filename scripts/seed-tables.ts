/**
 * Load the sample catalog into the deployed DynamoDB tables.
 *   PRODUCTS_TABLE=... INVENTORY_TABLE=... FITMENT_TABLE=... npm run seed
 * Table names are printed as stack outputs after `cdk deploy`. Uses your
 * default AWS credentials; run it only against a stack you own.
 */
import { BatchWriteCommand } from "@aws-sdk/lib-dynamodb";
import { requireEnv } from "../src/config";
import { FITMENT, INVENTORY, PRODUCTS } from "../src/data/seed";
import { getDocClient } from "../src/lib/clients";

async function load(table: string, items: object[]): Promise<void> {
  for (let i = 0; i < items.length; i += 25) {
    const batch = items.slice(i, i + 25).map((Item) => ({ PutRequest: { Item } }));
    await getDocClient().send(new BatchWriteCommand({ RequestItems: { [table]: batch } }));
  }
  console.log(`${table}: wrote ${items.length} items`);
}

await load(requireEnv("PRODUCTS_TABLE"), PRODUCTS);
await load(requireEnv("INVENTORY_TABLE"), INVENTORY);
await load(requireEnv("FITMENT_TABLE"), FITMENT);
