import type { AgentConfig } from "../config";
import { NamedError } from "../lib/errors";
import type { Logger } from "../lib/logger";
import { emitMetrics } from "../lib/metrics";
import { bedrockToolConfig } from "../tools/specs";
import { extractToolUses, foldToolResults } from "./messages";
import { SYSTEM_PROMPT } from "./prompt";
import type { AgentState, ModelClient } from "./types";

export interface ModelTurnDeps {
  client: ModelClient;
  config: AgentConfig;
  log: Logger;
  now?: () => number;
}

/**
 * One model call. Folds any pending tool results into the conversation, calls
 * Converse with the tool definitions, appends the assistant message and returns
 * the next state. Retries are deliberately not handled here: the state machine
 * (or `withRetry` in local mode) owns them.
 */
export async function modelTurn(state: AgentState, deps: ModelTurnDeps): Promise<AgentState> {
  const { client, config, log } = deps;
  const now = deps.now ?? Date.now;
  const messages = state.toolResults.length > 0 ? foldToolResults(state.messages, state.toolResults) : state.messages;

  const started = now();
  const response = await client.converse({
    modelId: config.modelId,
    system: [{ text: SYSTEM_PROMPT }],
    messages,
    toolConfig: bedrockToolConfig(),
    inferenceConfig: { maxTokens: config.maxTokens, temperature: 0 },
    ...(config.guardrail
      ? {
          guardrailConfig: {
            guardrailIdentifier: config.guardrail.id,
            guardrailVersion: config.guardrail.version,
          },
        }
      : {}),
  });
  const latency = now() - started;

  const assistant = response.output?.message;
  if (!assistant) throw new NamedError("EmptyModelResponse", "Bedrock returned no message.");

  const toolUses = extractToolUses(assistant);
  // Only trust stopReason=tool_use when there is something to run.
  const stopReason = response.stopReason === "tool_use" && toolUses.length === 0 ? "end_turn" : response.stopReason;

  const inputTokens = response.usage?.inputTokens ?? 0;
  const outputTokens = response.usage?.outputTokens ?? 0;
  log.info("model turn", {
    iteration: state.iteration + 1,
    stopReason,
    toolCalls: toolUses.map((t) => t.name),
    inputTokens,
    outputTokens,
    latencyMs: latency,
  });
  emitMetrics(
    { Service: "agent" },
    {
      ModelLatencyMs: { value: latency, unit: "Milliseconds" },
      InputTokens: { value: inputTokens, unit: "Count" },
      OutputTokens: { value: outputTokens, unit: "Count" },
    },
  );

  return {
    ...state,
    messages: [...messages, assistant],
    iteration: state.iteration + 1,
    toolUses: stopReason === "tool_use" ? toolUses : [],
    toolResults: [],
    stopReason,
    usage: {
      inputTokens: state.usage.inputTokens + inputTokens,
      outputTokens: state.usage.outputTokens + outputTokens,
      modelLatencyMs: state.usage.modelLatencyMs + latency,
    },
  };
}
