import { DynamoStore } from "../lib/store";
import { checkCompatibility } from "../tools/checkCompatibility";
import { toolHandler } from "./toolHandler";

export const handler = toolHandler(checkCompatibility, () => ({ store: new DynamoStore() }));
