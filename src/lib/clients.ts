import { BedrockAgentRuntimeClient } from "@aws-sdk/client-bedrock-agent-runtime";
import { BedrockRuntimeClient } from "@aws-sdk/client-bedrock-runtime";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { SFNClient } from "@aws-sdk/client-sfn";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";

let doc: DynamoDBDocumentClient | undefined;
let sfn: SFNClient | undefined;
let bedrock: BedrockRuntimeClient | undefined;
let agentRuntime: BedrockAgentRuntimeClient | undefined;

export function getDocClient(): DynamoDBDocumentClient {
  doc ??= DynamoDBDocumentClient.from(new DynamoDBClient({}), {
    marshallOptions: { removeUndefinedValues: true },
  });
  return doc;
}

export function getSfnClient(): SFNClient {
  sfn ??= new SFNClient({});
  return sfn;
}

/**
 * Retries are owned by the state machine (backoff + jitter, visible in the
 * execution history), so the SDK itself makes exactly one attempt. Stacking
 * both would multiply the load on a throttled model.
 */
export function getBedrockClient(): BedrockRuntimeClient {
  bedrock ??= new BedrockRuntimeClient({ maxAttempts: 1 });
  return bedrock;
}

export function getAgentRuntimeClient(): BedrockAgentRuntimeClient {
  agentRuntime ??= new BedrockAgentRuntimeClient({});
  return agentRuntime;
}
