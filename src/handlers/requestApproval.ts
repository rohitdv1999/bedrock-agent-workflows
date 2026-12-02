import { PutCommand } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import { APPROVAL_TTL_SECONDS, approvalIdFor } from "../agent/approval";
import { requireEnv } from "../config";
import { getDocClient } from "../lib/clients";
import { createLogger } from "../lib/logger";

const EventSchema = z.object({
  token: z.string().min(1),
  correlationId: z.string().min(1),
  toolUse: z.object({ toolUseId: z.string().min(1), name: z.string(), input: z.unknown() }),
});

/**
 * Step Functions task using .waitForTaskToken. It parks the task token next to
 * the proposed action and returns; the execution stays paused (no compute, no
 * polling) until the decision endpoint calls SendTaskSuccess with that token.
 */
export async function handler(event: unknown): Promise<{ approvalId: string }> {
  const { token, correlationId, toolUse } = EventSchema.parse(event);
  const log = createLogger("agent.request_approval", { correlationId });
  const approvalId = approvalIdFor(correlationId, toolUse.toolUseId);
  await getDocClient().send(
    new PutCommand({
      TableName: requireEnv("APPROVALS_TABLE"),
      Item: {
        approvalId,
        status: "pending",
        taskToken: token,
        toolName: toolUse.name,
        toolInput: toolUse.input,
        correlationId,
        createdAt: new Date().toISOString(),
        expiresAtEpoch: Math.floor(Date.now() / 1000) + APPROVAL_TTL_SECONDS + 300,
      },
      ConditionExpression: "attribute_not_exists(approvalId)",
    }),
  );
  log.info("approval requested", { approvalId, tool: toolUse.name });
  return { approvalId };
}
