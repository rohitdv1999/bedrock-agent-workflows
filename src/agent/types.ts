import type { ConverseCommandInput, Message } from "@aws-sdk/client-bedrock-runtime";
import { z } from "zod";

export type { Message };

export interface ToolUse {
  toolUseId: string;
  name: string;
  input: unknown;
}

export type ToolOutcome =
  | { toolUseId: string; name: string; status: "success"; data: unknown; sourceIds: string[] }
  | { toolUseId: string; name: string; status: "error"; error: { type: string; message: string } };

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  modelLatencyMs: number;
}

/**
 * The whole conversation state. It is the Step Functions state document: each
 * Lambda in the loop takes it and returns the next version, so a run can be
 * paused (waitForTaskToken) and resumed without any in-memory context.
 */
export interface AgentState {
  correlationId: string;
  question: string;
  messages: Message[];
  /** Model calls made so far. */
  iteration: number;
  maxIterations: number;
  usage: Usage;
  /** Tool calls requested by the latest assistant message. */
  toolUses: ToolUse[];
  /** Results to fold into the conversation before the next model call. */
  toolResults: ToolOutcome[];
  stopReason?: string;
}

export const AgentStateSchema = z.object({
  correlationId: z.string().min(1).max(128),
  question: z.string().min(3, "question is too short").max(1000, "question is too long"),
  messages: z.custom<Message[]>((v) => Array.isArray(v), "messages must be an array"),
  iteration: z.number().int().min(0),
  maxIterations: z.number().int().min(1).max(25),
  usage: z.object({
    inputTokens: z.number(),
    outputTokens: z.number(),
    modelLatencyMs: z.number(),
  }),
  toolUses: z.custom<ToolUse[]>((v) => Array.isArray(v)),
  toolResults: z.custom<ToolOutcome[]>((v) => Array.isArray(v)),
  stopReason: z.string().optional(),
});

export type RefusalReason =
  | "no_sources"
  | "no_valid_citation"
  | "unknown_source_cited"
  | "max_iterations"
  | "guardrail"
  | "truncated"
  | "empty_answer";

export interface AgentResult {
  status: "answered" | "refused";
  answer: string;
  /** Source ids the answer cites (all of them were returned by a tool). */
  sources: string[];
  reason?: RefusalReason;
  iterations: number;
  usage: Usage;
  correlationId: string;
}

export interface ConverseResult {
  output?: { message?: Message };
  stopReason?: string;
  usage?: { inputTokens?: number; outputTokens?: number };
}

/** The slice of Bedrock the loop needs. Real implementation: src/lib/bedrock.ts. */
export interface ModelClient {
  converse(input: ConverseCommandInput): Promise<ConverseResult>;
}

export function createInitialState(
  question: string,
  correlationId: string,
  maxIterations: number,
): AgentState {
  return {
    correlationId,
    question,
    messages: [{ role: "user", content: [{ text: question }] }],
    iteration: 0,
    maxIterations,
    usage: { inputTokens: 0, outputTokens: 0, modelLatencyMs: 0 },
    toolUses: [],
    toolResults: [],
  };
}
