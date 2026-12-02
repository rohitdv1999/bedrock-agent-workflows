import { loadConfig } from "../config";
import type { AgentConfig } from "../config";
import { modelTurn } from "../agent/modelTurn";
import { AgentStateSchema } from "../agent/types";
import type { AgentState, ModelClient } from "../agent/types";
import { createBedrockModelClient } from "../lib/bedrock";
import { NamedError } from "../lib/errors";
import { createLogger } from "../lib/logger";

let config: AgentConfig | undefined;
let client: ModelClient | undefined;

/**
 * Step Functions task: one Bedrock Converse call. Throttling surfaces as an
 * error named `ThrottlingException`, which the state machine retries with
 * exponential backoff and jitter.
 */
export async function handler(event: unknown, deps: { client?: ModelClient } = {}): Promise<AgentState> {
  const parsed = AgentStateSchema.safeParse(event);
  if (!parsed.success) {
    throw new NamedError("InvalidInput", parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  }
  const state = parsed.data as AgentState;
  config ??= loadConfig();
  client ??= createBedrockModelClient();
  const log = createLogger("agent.converse", { correlationId: state.correlationId });
  return modelTurn(state, { client: deps.client ?? client, config, log });
}
