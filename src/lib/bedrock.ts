import { ConverseCommand } from "@aws-sdk/client-bedrock-runtime";
import type { ModelClient } from "../agent/types";
import { getBedrockClient } from "./clients";

/** Production model client: the Bedrock Converse API. */
export function createBedrockModelClient(): ModelClient {
  return {
    async converse(input) {
      const out = await getBedrockClient().send(new ConverseCommand(input));
      return {
        output: out.output && "message" in out.output && out.output.message ? { message: out.output.message } : undefined,
        stopReason: out.stopReason,
        usage: out.usage,
      };
    },
  };
}
