import { ToolInputError } from "../lib/errors";
import type { Logger } from "../lib/logger";
import { emitMetrics } from "../lib/metrics";
import { TOOL_SPECS } from "./specs";
import type { ToolInput, ToolName } from "./specs";

export interface ToolContext {
  correlationId: string;
  toolUseId: string;
  log: Logger;
  now: () => Date;
}

/** What a tool returns. `sourceIds` are the ids the final answer is allowed to cite. */
export interface ToolSuccess {
  ok: true;
  data: unknown;
  sourceIds: string[];
}

export interface Tool<C extends ToolContext = ToolContext> {
  readonly name: ToolName;
  readonly requiresApproval: boolean;
  execute(rawInput: unknown, ctx: C): Promise<ToolSuccess>;
}

export function defineTool<N extends ToolName, C extends ToolContext>(
  name: N,
  run: (input: ToolInput<N>, ctx: C) => Promise<{ data: unknown; sourceIds: string[] }>,
): Tool<C> {
  const spec = TOOL_SPECS[name];
  return {
    name,
    requiresApproval: spec.requiresApproval,
    async execute(rawInput, ctx) {
      const log = ctx.log.child({ tool: name, toolUseId: ctx.toolUseId });
      const started = Date.now();
      const parsed = spec.inputSchema.safeParse(rawInput);
      if (!parsed.success) {
        emitMetrics({ Tool: name }, { ToolErrors: { value: 1, unit: "Count" } });
        const detail = parsed.error.issues
          .map((i) => `${i.path.join(".") || "input"}: ${i.message}`)
          .join("; ");
        log.warn("tool input rejected", { detail });
        throw new ToolInputError(`Invalid input for ${name}: ${detail}`);
      }
      try {
        const result = await run(parsed.data as ToolInput<N>, ctx);
        const latency = Date.now() - started;
        log.info("tool ok", { latencyMs: latency, sources: result.sourceIds.length });
        emitMetrics(
          { Tool: name },
          {
            ToolLatencyMs: { value: latency, unit: "Milliseconds" },
            ToolErrors: { value: 0, unit: "Count" },
          },
        );
        return { ok: true, data: result.data, sourceIds: result.sourceIds };
      } catch (err) {
        emitMetrics({ Tool: name }, { ToolErrors: { value: 1, unit: "Count" } });
        log.error("tool failed", { errorName: err instanceof Error ? err.name : "unknown" });
        throw err;
      }
    },
  };
}
