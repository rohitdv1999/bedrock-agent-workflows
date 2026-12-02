import { evaluateGrounding } from "./grounding";
import { collectSources, extractText } from "./messages";
import type { AgentResult, AgentState, RefusalReason } from "./types";

export const REFUSAL_MESSAGE =
  "I can't answer that from the Larkspur catalog or knowledge base, so I won't guess. A team member in store can help.";

function refuse(state: AgentState, reason: RefusalReason, answer = REFUSAL_MESSAGE): AgentResult {
  return {
    status: "refused",
    answer,
    sources: [],
    reason,
    iterations: state.iteration,
    usage: state.usage,
    correlationId: state.correlationId,
  };
}

/** Turn the final conversation state into the response returned to the caller. */
export function finalizeResult(state: AgentState): AgentResult {
  const last = state.messages[state.messages.length - 1];
  const text = last?.role === "assistant" ? extractText(last) : "";

  if (state.stopReason === "guardrail_intervened") {
    return refuse(state, "guardrail", text || REFUSAL_MESSAGE);
  }
  if (state.stopReason === "tool_use") {
    return refuse(
      state,
      "max_iterations",
      `I couldn't finish within ${state.maxIterations} steps, so I'm stopping rather than guessing.`,
    );
  }
  if (state.stopReason === "max_tokens") return refuse(state, "truncated");
  if (!text) return refuse(state, "empty_answer");

  const grounding = evaluateGrounding(text, collectSources(state.messages));
  if (!grounding.grounded) return refuse(state, grounding.reason);

  return {
    status: "answered",
    answer: text,
    sources: grounding.sources,
    iterations: state.iteration,
    usage: state.usage,
    correlationId: state.correlationId,
  };
}
