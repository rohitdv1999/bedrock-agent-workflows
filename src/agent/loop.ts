import type { AgentConfig } from "../config";
import { isRetryableModelError } from "../lib/errors";
import type { Logger } from "../lib/logger";
import type { Tool, ToolContext } from "../tools/define";
import { isToolName } from "../tools/specs";
import { approvalIdFor } from "./approval";
import { finalizeResult } from "./finalize";
import { modelTurn } from "./modelTurn";
import { withRetry } from "./retry";
import type { RetryOptions } from "./retry";
import { createInitialState } from "./types";
import type { AgentResult, AgentState, ModelClient, ToolOutcome, ToolUse } from "./types";

/**
 * The in-process twin of the Step Functions workflow. It calls the same
 * `modelTurn`, the same tools and the same `finalizeResult`; only the
 * orchestration differs. Approval pauses return a serializable checkpoint,
 * which plays the role of the task token.
 */

export type LoopTool = Tool<ToolContext & Record<string, unknown>>;

export interface LoopDeps {
  client: ModelClient;
  config: AgentConfig;
  log: Logger;
  tools: LoopTool[];
  /** Extra context handed to every tool (store, knowledge source). */
  toolDeps: Record<string, unknown>;
  retry?: Partial<Pick<RetryOptions, "maxAttempts" | "baseDelayMs" | "maxDelayMs" | "sleep" | "random">>;
  now?: () => Date;
  onEvent?: (event: LoopEvent) => void;
}

export type LoopEvent =
  | { type: "model_turn"; iteration: number; stopReason?: string; toolCalls: string[] }
  | { type: "retry"; attempt: number; delayMs: number; error: string }
  | { type: "tool_result"; outcome: ToolOutcome }
  | { type: "approval_requested"; toolUse: ToolUse }
  | { type: "approval_decision"; toolUse: ToolUse; decision: ApprovalDecision };

export interface ApprovalDecision {
  approved: boolean;
  reviewer: string;
}

export interface Checkpoint {
  state: AgentState;
  /** Outcomes for state.toolUses[0 .. n-1]; the approval is for toolUses[n]. */
  outcomes: ToolOutcome[];
}

export type RunOutcome =
  | { status: "completed"; result: AgentResult }
  | { status: "awaiting_approval"; approvalId: string; toolUse: ToolUse; checkpoint: Checkpoint };

export async function runAgent(question: string, correlationId: string, deps: LoopDeps): Promise<RunOutcome> {
  return advance(createInitialState(question, correlationId, deps.config.maxIterations), deps);
}

export async function resumeAgent(
  checkpoint: Checkpoint,
  decision: ApprovalDecision,
  deps: LoopDeps,
): Promise<RunOutcome> {
  const { state } = checkpoint;
  const toolUse = state.toolUses[checkpoint.outcomes.length];
  if (!toolUse) throw new Error("Checkpoint has no pending tool call.");
  deps.onEvent?.({ type: "approval_decision", toolUse, decision });
  const outcome: ToolOutcome = decision.approved
    ? await executeTool(toolUse, state, deps)
    : {
        toolUseId: toolUse.toolUseId,
        name: toolUse.name,
        status: "error",
        error: { type: "ApprovalDenied", message: "A human reviewer declined this action." },
      };
  deps.onEvent?.({ type: "tool_result", outcome });
  return runTools(state, [...checkpoint.outcomes, outcome], deps);
}

function shouldRunTools(state: AgentState): boolean {
  // Same predicate as the Choice state: tool_use AND iterations remaining.
  return state.stopReason === "tool_use" && state.toolUses.length > 0 && state.iteration < state.maxIterations;
}

async function advance(current: AgentState, deps: LoopDeps): Promise<RunOutcome> {
  const state = await withRetry(() => modelTurn(current, { client: deps.client, config: deps.config, log: deps.log }), {
    maxAttempts: 5,
    baseDelayMs: 500,
    maxDelayMs: 8000,
    ...deps.retry,
    isRetryable: isRetryableModelError,
    onRetry: ({ attempt, delayMs, error }) => {
      deps.log.warn("model call throttled, backing off", { attempt, delayMs });
      deps.onEvent?.({ type: "retry", attempt, delayMs, error: error instanceof Error ? error.name : "unknown" });
    },
  });
  deps.onEvent?.({
    type: "model_turn",
    iteration: state.iteration,
    stopReason: state.stopReason,
    toolCalls: state.toolUses.map((t) => t.name),
  });
  if (!shouldRunTools(state)) return { status: "completed", result: finalizeResult(state) };
  // runTools hands its results straight back to advance(): a recursion of at
  // most maxIterations (<= 25) frames, bounded by the iteration guard above.
  return runTools(state, [], deps);
}

async function runTools(state: AgentState, done: ToolOutcome[], deps: LoopDeps): Promise<RunOutcome> {
  const outcomes = [...done];
  for (let i = outcomes.length; i < state.toolUses.length; i++) {
    const toolUse = state.toolUses[i] as ToolUse;
    const tool = deps.tools.find((t) => t.name === toolUse.name);
    if (tool?.requiresApproval) {
      deps.onEvent?.({ type: "approval_requested", toolUse });
      return {
        status: "awaiting_approval",
        approvalId: approvalIdFor(state.correlationId, toolUse.toolUseId),
        toolUse,
        checkpoint: { state, outcomes },
      };
    }
    const outcome = await executeTool(toolUse, state, deps);
    deps.onEvent?.({ type: "tool_result", outcome });
    outcomes.push(outcome);
  }
  return advance({ ...state, toolResults: outcomes }, deps);
}

/** Run one tool and turn any failure into an outcome the model can read. */
export async function executeTool(toolUse: ToolUse, state: AgentState, deps: LoopDeps): Promise<ToolOutcome> {
  const tool = isToolName(toolUse.name) ? deps.tools.find((t) => t.name === toolUse.name) : undefined;
  if (!tool) {
    return {
      toolUseId: toolUse.toolUseId,
      name: toolUse.name,
      status: "error",
      error: { type: "UnknownTool", message: `No tool named ${toolUse.name}.` },
    };
  }
  const ctx = {
    correlationId: state.correlationId,
    toolUseId: toolUse.toolUseId,
    log: deps.log,
    now: deps.now ?? (() => new Date()),
    ...deps.toolDeps,
  } as ToolContext & Record<string, unknown>;
  try {
    const out = await tool.execute(toolUse.input, ctx);
    return { toolUseId: toolUse.toolUseId, name: toolUse.name, status: "success", data: out.data, sourceIds: out.sourceIds };
  } catch (err) {
    return {
      toolUseId: toolUse.toolUseId,
      name: toolUse.name,
      status: "error",
      error: {
        type: err instanceof Error ? err.name : "Error",
        message: err instanceof Error ? err.message : String(err),
      },
    };
  }
}
