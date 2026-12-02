import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import { SendTaskSuccessCommand } from "@aws-sdk/client-sfn";
import { GetCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from "aws-lambda";
import { z } from "zod";
import { APPROVAL_ID_PATTERN } from "../agent/approval";
import { requireEnv } from "../config";
import { getDocClient, getSfnClient } from "../lib/clients";
import { createLogger } from "../lib/logger";

const BodySchema = z.object({ approved: z.boolean() }).strict();

const json = (statusCode: number, body: unknown): APIGatewayProxyResult => ({
  statusCode,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

/**
 * API Gateway handler for human review.
 *   GET  /approvals/{approvalId}  what is being asked (the task token is never returned)
 *   POST /approvals/{approvalId}  {"approved": true|false}
 * The reviewer identity comes from the IAM caller, not from the request body.
 */
export async function handler(event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> {
  const approvalId = event.pathParameters?.approvalId ?? "";
  if (!APPROVAL_ID_PATTERN.test(approvalId)) return json(400, { error: "invalid approval id" });

  const log = createLogger("agent.approval_decision", { approvalId });
  const TableName = requireEnv("APPROVALS_TABLE");
  const doc = getDocClient();

  const existing = await doc.send(new GetCommand({ TableName, Key: { approvalId } }));
  const item = existing.Item as
    | { status: string; taskToken: string; toolName: string; toolInput: unknown; correlationId: string }
    | undefined;
  if (!item) return json(404, { error: "no such approval" });

  if (event.httpMethod === "GET") {
    return json(200, { approvalId, status: item.status, tool: item.toolName, input: item.toolInput });
  }
  if (event.httpMethod !== "POST") return json(405, { error: "method not allowed" });

  let body: z.infer<typeof BodySchema>;
  try {
    body = BodySchema.parse(JSON.parse(event.body ?? "{}"));
  } catch {
    return json(400, { error: 'body must be {"approved": true|false}' });
  }

  const reviewer = event.requestContext?.identity?.user ?? event.requestContext?.identity?.userArn ?? "unknown";
  const decidedAt = new Date().toISOString();
  try {
    // Only one decision can win; a second click gets a 409.
    await doc.send(
      new UpdateCommand({
        TableName,
        Key: { approvalId },
        UpdateExpression: "SET #s = :next, decidedAt = :at",
        ConditionExpression: "#s = :pending",
        ExpressionAttributeNames: { "#s": "status" },
        ExpressionAttributeValues: { ":next": body.approved ? "approved" : "denied", ":pending": "pending", ":at": decidedAt },
      }),
    );
  } catch (err) {
    if (err instanceof ConditionalCheckFailedException) return json(409, { error: "already decided", status: item.status });
    throw err;
  }

  try {
    await getSfnClient().send(
      new SendTaskSuccessCommand({
        taskToken: item.taskToken,
        output: JSON.stringify({ approved: body.approved, reviewer, decidedAt }),
      }),
    );
  } catch (err) {
    if (err instanceof Error && (err.name === "TaskTimedOut" || err.name === "TaskDoesNotExist")) {
      log.warn("approval arrived after the task ended", { error: err.name });
      return json(410, { error: "the request expired before it was decided" });
    }
    throw err;
  }
  log.info("approval decided", { approved: body.approved, correlationId: item.correlationId });
  return json(200, { approvalId, status: body.approved ? "approved" : "denied" });
}
