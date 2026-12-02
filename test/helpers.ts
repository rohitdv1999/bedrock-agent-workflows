import type { ConverseCommandInput } from "@aws-sdk/client-bedrock-runtime";
import { createLogger, setLogSink } from "../src/lib/logger";
import type { ConverseResult, ModelClient } from "../src/agent/types";
import type { LoopDeps } from "../src/agent/loop";
import { createLocalDeps } from "../src/local/localDeps";

export const toolTurn = (name: string, input: unknown, id = `tu-${name}`): ConverseResult => ({
  output: { message: { role: "assistant", content: [{ toolUse: { toolUseId: id, name, input: input as never } }] } },
  stopReason: "tool_use",
  usage: { inputTokens: 100, outputTokens: 20 },
});

export const textTurn = (text: string, stopReason = "end_turn"): ConverseResult => ({
  output: { message: { role: "assistant", content: [{ text }] } },
  stopReason,
  usage: { inputTokens: 120, outputTokens: 30 },
});

/** A model that replays a fixed script and records every request it receives. */
export class QueueModel implements ModelClient {
  readonly requests: ConverseCommandInput[] = [];
  private i = 0;

  constructor(
    private readonly script: Array<ConverseResult | ((req: ConverseCommandInput) => ConverseResult)>,
    private readonly repeatLast = false,
  ) {}

  async converse(input: ConverseCommandInput): Promise<ConverseResult> {
    this.requests.push(structuredClone(input));
    const idx = this.repeatLast ? Math.min(this.i, this.script.length - 1) : this.i;
    const step = this.script[idx];
    this.i += 1;
    if (!step) throw new Error("QueueModel script exhausted");
    return typeof step === "function" ? step(input) : step;
  }
}

export function captureLogs(): { lines: string[]; json: () => Array<Record<string, unknown>> } {
  const lines: string[] = [];
  setLogSink((l) => lines.push(l));
  return { lines, json: () => lines.map((l) => JSON.parse(l) as Record<string, unknown>) };
}

export function localDeps(client: ModelClient, overrides: Partial<LoopDeps> = {}) {
  return createLocalDeps(client, createLogger("test"), { sleep: undefined, ...overrides } as Partial<LoopDeps>);
}

export const noSleep = { sleep: async () => undefined, random: () => 0.5 };
