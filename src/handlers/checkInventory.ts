import { DynamoStore } from "../lib/store";
import { checkInventory } from "../tools/checkInventory";
import { toolHandler } from "./toolHandler";

export const handler = toolHandler(checkInventory, () => ({ store: new DynamoStore() }));
