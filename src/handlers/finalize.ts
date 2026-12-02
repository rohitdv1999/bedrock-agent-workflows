import { finalizeResult } from "../agent/finalize";
import { AgentStateSchema } from "../agent/types";
import type { AgentResult, AgentState } from "../agent/types";
import { NamedError } from "../lib/errors";
import { createLogger } from "../lib/logger";
import { emitMetrics } from "../lib/metrics";

/** Step Functions task: enforce grounding and shape the final response. */
export async function handler(event: unknown): Promise<AgentResult> {
  const parsed = AgentStateSchema.safeParse(event);
  if (!parsed.success) throw new NamedError("InvalidInput", "Final state failed validation.");
  const state = parsed.data as AgentState;
  const log = createLogger("agent.finalize", { correlationId: state.correlationId });
  const result = finalizeResult(state);
  log.info("agent result", {
    status: result.status,
    reason: result.reason,
    iterations: result.iterations,
    sources: result.sources.length,
    inputTokens: result.usage.inputTokens,
    outputTokens: result.usage.outputTokens,
  });
  emitMetrics(
    { Service: "agent" },
    {
      Answered: { value: result.status === "answered" ? 1 : 0, unit: "Count" },
      Refused: { value: result.status === "refused" ? 1 : 0, unit: "Count" },
      Iterations: { value: result.iterations, unit: "Count" },
    },
  );
  return result;
}
