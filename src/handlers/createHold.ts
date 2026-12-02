import { DynamoStore } from "../lib/store";
import { createHold } from "../tools/createHold";
import { toolHandler } from "./toolHandler";

export const handler = toolHandler(createHold, () => ({ store: new DynamoStore() }));
