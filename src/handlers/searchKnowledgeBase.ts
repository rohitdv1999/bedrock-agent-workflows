import { knowledgeSourceFromEnv } from "../lib/kb";
import { searchKnowledgeBase } from "../tools/searchKnowledgeBase";
import { toolHandler } from "./toolHandler";

export const handler = toolHandler(searchKnowledgeBase, (log) => ({ kb: knowledgeSourceFromEnv(log) }));
