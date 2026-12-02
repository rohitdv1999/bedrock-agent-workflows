import { BedrockRuntimeClient, ConverseCommand } from "@aws-sdk/client-bedrock-runtime";
import { SFNClient, SendTaskSuccessCommand } from "@aws-sdk/client-sfn";
import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import type { APIGatewayProxyEvent } from "aws-lambda";
import { mockClient } from "aws-sdk-client-mock";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createInitialState } from "../src/agent/types";
import { handler as approvalDecision } from "../src/handlers/approvalDecision";
import { handler as converse } from "../src/handlers/converse";
import { handler as finalize } from "../src/handlers/finalize";
import { handler as requestApproval } from "../src/handlers/requestApproval";
import { resetLogSink, setLogSink } from "../src/lib/logger";
import { captureLogs } from "./helpers";

const bedrock = mockClient(BedrockRuntimeClient);
const ddb = mockClient(DynamoDBDocumentClient);
const sfn = mockClient(SFNClient);

beforeAll(() => {
  process.env.BEDROCK_MODEL_ID = "amazon.nova-pro-v1:0";
  process.env.GUARDRAIL_ID = "gr-123";
  process.env.GUARDRAIL_VERSION = "1";
  process.env.APPROVALS_TABLE = "approvals";
});
beforeEach(() => {
  bedrock.reset();
  ddb.reset();
  sfn.reset();
  setLogSink(() => undefined);
});
afterEach(() => resetLogSink());

describe("converse handler (Bedrock Converse)", () => {
  it("calls Converse with the model id, tool config and guardrail, and emits EMF metrics", async () => {
    const logs = captureLogs();
    bedrock.on(ConverseCommand).resolves({
      output: {
        message: {
          role: "assistant",
          content: [{ toolUse: { toolUseId: "t1", name: "lookup_product", input: { sku: "BP-2201" } } }],
        },
      },
      stopReason: "tool_use",
      usage: { inputTokens: 210, outputTokens: 33, totalTokens: 243 },
      metrics: { latencyMs: 400 },
      $metadata: {},
    });

    const next = await converse(createInitialState("is BP-2201 in stock?", "corr-1", 8));

    const sent = bedrock.commandCalls(ConverseCommand)[0]?.args[0].input;
    expect(sent?.modelId).toBe("amazon.nova-pro-v1:0");
    expect(sent?.toolConfig?.tools?.map((t) => t.toolSpec?.name)).toEqual([
      "lookup_product",
      "check_inventory",
      "check_compatibility",
      "search_knowledge_base",
      "create_hold",
    ]);
    expect(sent?.guardrailConfig).toMatchObject({ guardrailIdentifier: "gr-123", guardrailVersion: "1" });

    expect(next.iteration).toBe(1);
    expect(next.stopReason).toBe("tool_use");
    expect(next.toolUses).toEqual([{ toolUseId: "t1", name: "lookup_product", input: { sku: "BP-2201" } }]);
    expect(next.usage).toMatchObject({ inputTokens: 210, outputTokens: 33 });

    const records = logs.json();
    expect(records.filter((r) => r.correlationId === "corr-1").length).toBeGreaterThan(0);
    const emf = records.find((r) => "_aws" in r) as { _aws: { CloudWatchMetrics: Array<{ Namespace: string; Metrics: Array<{ Name: string }> }> } } & Record<string, number>;
    expect(emf._aws.CloudWatchMetrics[0]?.Namespace).toBe("BedrockAgentWorkflows");
    expect(emf._aws.CloudWatchMetrics[0]?.Metrics.map((m) => m.Name)).toEqual(["ModelLatencyMs", "InputTokens", "OutputTokens"]);
    expect(emf.InputTokens).toBe(210);
  });

  it("lets ThrottlingException escape unchanged so Step Functions can retry it", async () => {
    bedrock.on(ConverseCommand).rejects(Object.assign(new Error("slow down"), { name: "ThrottlingException" }));
    await expect(converse(createInitialState("is BP-2201 in stock?", "corr-2", 8))).rejects.toMatchObject({
      name: "ThrottlingException",
    });
    expect(bedrock.commandCalls(ConverseCommand)).toHaveLength(1);
  });

  it("rejects malformed state before spending tokens", async () => {
    await expect(converse({ question: "hi" })).rejects.toMatchObject({ name: "InvalidInput" });
    expect(bedrock.calls()).toHaveLength(0);
  });

  it("folds pending tool results into the next request", async () => {
    bedrock.on(ConverseCommand).resolves({
      output: { message: { role: "assistant", content: [{ text: "ok" }] } },
      stopReason: "end_turn",
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      metrics: { latencyMs: 1 },
      $metadata: {},
    });
    const state = {
      ...createInitialState("lookup BP-2201", "corr-3", 8),
      iteration: 1,
      stopReason: "tool_use",
      messages: [
        { role: "user" as const, content: [{ text: "lookup BP-2201" }] },
        { role: "assistant" as const, content: [{ toolUse: { toolUseId: "t1", name: "lookup_product", input: { sku: "BP-2201" } } }] },
      ],
      toolResults: [
        { toolUseId: "t1", name: "lookup_product", status: "success" as const, data: { found: true }, sourceIds: ["product:BP-2201"] },
      ],
    };
    await converse(state);
    const sent = bedrock.commandCalls(ConverseCommand)[0]?.args[0].input.messages ?? [];
    expect(sent.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
  });
});

describe("finalize handler", () => {
  it("enforces grounding on the final state", async () => {
    const state = createInitialState("price of BP-2201", "corr-4", 8);
    state.messages.push({ role: "assistant", content: [{ text: "It is $54.99." }] });
    state.stopReason = "end_turn";
    const result = await finalize(state);
    expect(result).toMatchObject({ status: "refused", reason: "no_sources" });
  });
});

describe("approval flow (waitForTaskToken)", () => {
  const apiEvent = (method: string, body?: unknown, id = "corr-1__tu-1"): APIGatewayProxyEvent =>
    ({
      httpMethod: method,
      pathParameters: { approvalId: id },
      body: body === undefined ? null : JSON.stringify(body),
      requestContext: { identity: { user: "reviewer-7" } },
    }) as unknown as APIGatewayProxyEvent;

  it("request_approval parks the task token and returns immediately", async () => {
    ddb.on(PutCommand).resolves({});
    const out = await requestApproval({
      token: "TOKEN-ABC",
      correlationId: "corr-1",
      toolUse: { toolUseId: "tu-1", name: "create_hold", input: { sku: "BP-2201" } },
    });
    expect(out).toEqual({ approvalId: "corr-1__tu-1" });
    const item = ddb.commandCalls(PutCommand)[0]?.args[0].input.Item;
    expect(item).toMatchObject({ approvalId: "corr-1__tu-1", status: "pending", taskToken: "TOKEN-ABC", toolName: "create_hold" });
  });

  it("a reviewer approving resumes the execution with SendTaskSuccess", async () => {
    ddb.on(GetCommand).resolves({ Item: { status: "pending", taskToken: "TOKEN-ABC", toolName: "create_hold", toolInput: {}, correlationId: "corr-1" } });
    ddb.on(UpdateCommand).resolves({});
    sfn.on(SendTaskSuccessCommand).resolves({});

    const res = await approvalDecision(apiEvent("POST", { approved: true }));

    expect(res.statusCode).toBe(200);
    const sent = sfn.commandCalls(SendTaskSuccessCommand)[0]?.args[0].input;
    expect(sent?.taskToken).toBe("TOKEN-ABC");
    expect(JSON.parse(sent?.output ?? "{}")).toMatchObject({ approved: true, reviewer: "reviewer-7" });
  });

  it("a second decision gets 409 and never reaches Step Functions", async () => {
    ddb.on(GetCommand).resolves({ Item: { status: "approved", taskToken: "TOKEN-ABC" } });
    ddb.on(UpdateCommand).rejects(new ConditionalCheckFailedException({ message: "x", $metadata: {} }));
    const res = await approvalDecision(apiEvent("POST", { approved: false }));
    expect(res.statusCode).toBe(409);
    expect(sfn.calls()).toHaveLength(0);
  });

  it("an expired task answers 410", async () => {
    ddb.on(GetCommand).resolves({ Item: { status: "pending", taskToken: "TOKEN-OLD" } });
    ddb.on(UpdateCommand).resolves({});
    sfn.on(SendTaskSuccessCommand).rejects(Object.assign(new Error("gone"), { name: "TaskTimedOut" }));
    const res = await approvalDecision(apiEvent("POST", { approved: true }));
    expect(res.statusCode).toBe(410);
  });

  it("GET never returns the task token", async () => {
    ddb.on(GetCommand).resolves({ Item: { status: "pending", taskToken: "SECRET", toolName: "create_hold", toolInput: { sku: "BP-2201" } } });
    const res = await approvalDecision(apiEvent("GET"));
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain("SECRET");
  });

  it("validates the id and the body", async () => {
    expect((await approvalDecision(apiEvent("POST", { approved: true }, "bad id!"))).statusCode).toBe(400);
    ddb.on(GetCommand).resolves({ Item: { status: "pending", taskToken: "T" } });
    expect((await approvalDecision(apiEvent("POST", { approved: "yes" }))).statusCode).toBe(400);
  });
});
