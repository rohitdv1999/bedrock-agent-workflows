import { z } from "zod";
import { createLogger } from "../lib/logger";
import type { Tool, ToolContext, ToolSuccess } from "../tools/define";

export const ToolInvocationSchema = z.object({
  correlationId: z.string().min(1),
  toolUse: z.object({
    toolUseId: z.string().min(1),
    name: z.string(),
    input: z.unknown(),
  }),
});
export type ToolInvocation = z.infer<typeof ToolInvocationSchema>;

/**
 * Wrap a tool as a Lambda handler. `deps` supplies the collaborators the tool
 * declared in its context type (for example the DynamoDB-backed store). Errors
 * propagate with their original name so the state machine can catch them and
 * hand them back to the model as a tool result.
 */
export function toolHandler<C extends ToolContext>(
  tool: Tool<C>,
  deps: (log: ReturnType<typeof createLogger>) => Omit<C, keyof ToolContext>,
): (event: ToolInvocation) => Promise<ToolSuccess> {
  return async (event) => {
    const { correlationId, toolUse } = ToolInvocationSchema.parse(event);
    const log = createLogger(`tool.${tool.name}`, { correlationId });
    const ctx = {
      correlationId,
      toolUseId: toolUse.toolUseId,
      log,
      now: () => new Date(),
      ...deps(log),
    } as C;
    return tool.execute(toolUse.input, ctx);
  };
}
