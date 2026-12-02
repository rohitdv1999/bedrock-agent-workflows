import { DynamoStore } from "../lib/store";
import { lookupProduct } from "../tools/lookupProduct";
import { toolHandler } from "./toolHandler";

export const handler = toolHandler(lookupProduct, () => ({ store: new DynamoStore() }));
