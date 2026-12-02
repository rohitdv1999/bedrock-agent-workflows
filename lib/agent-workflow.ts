import { Duration } from "aws-cdk-lib";
import type { aws_lambda as lambda } from "aws-cdk-lib";
import * as sfn from "aws-cdk-lib/aws-stepfunctions";
import * as tasks from "aws-cdk-lib/aws-stepfunctions-tasks";
import type { Construct } from "constructs";
import { RETRYABLE_MODEL_ERRORS } from "../src/lib/errors";
import { TOOL_NAMES, TOOL_SPECS } from "../src/tools/specs";
import type { ToolName } from "../src/tools/specs";

export interface WorkflowFunctions {
  converse: lambda.IFunction;
  finalize: lambda.IFunction;
  requestApproval: lambda.IFunction;
  tools: Record<ToolName, lambda.IFunction>;
}

export interface WorkflowOptions {
  maxIterations: number;
  approvalTimeout: Duration;
}

const LAMBDA_SERVICE_ERRORS = [
  "Lambda.ServiceException",
  "Lambda.AWSLambdaException",
  "Lambda.SdkClientException",
  "Lambda.TooManyRequestsException",
];

/**
 * The agent loop as a state machine:
 *
 *   Init -> CallModel -> UseTools? --yes--> RunTools (Map) --> CallModel ...
 *                           \--no--> Finalize
 *
 * The loop guard is the UseTools choice: it only continues while
 * `iteration < maxIterations`. When the cap is hit with a tool call still
 * pending, Finalize reports max_iterations instead of running more tools.
 */
export function buildAgentDefinition(scope: Construct, fns: WorkflowFunctions, opts: WorkflowOptions): sfn.IChainable {
  // --- tool outcomes (the Map iterator's output shape: see ToolOutcome in src/agent/types.ts)
  const outcomeSuccess = new sfn.Pass(scope, "OutcomeSuccess", {
    parameters: {
      "toolUseId.$": "$.toolUse.toolUseId",
      "name.$": "$.toolUse.name",
      status: "success",
      "data.$": "$.result.data",
      "sourceIds.$": "$.result.sourceIds",
    },
  });
  // A failed tool is not a failed run: the error goes back to the model as a tool result.
  const outcomeError = new sfn.Pass(scope, "OutcomeError", {
    parameters: {
      "toolUseId.$": "$.toolUse.toolUseId",
      "name.$": "$.toolUse.name",
      status: "error",
      error: { "type.$": "$.error.Error", "message.$": "States.JsonToString($.error)" },
    },
  });
  const staticError = (id: string, type: string, message: string) =>
    new sfn.Pass(scope, id, {
      parameters: {
        "toolUseId.$": "$.toolUse.toolUseId",
        "name.$": "$.toolUse.name",
        status: "error",
        error: { type, message },
      },
    });

  const toolPayload = sfn.TaskInput.fromObject({
    correlationId: sfn.JsonPath.stringAt("$.correlationId"),
    toolUse: sfn.JsonPath.objectAt("$.toolUse"),
  });

  const invokeTool = (name: ToolName) => {
    const task = new tasks.LambdaInvoke(scope, `Tool_${name}`, {
      lambdaFunction: fns.tools[name],
      payload: toolPayload,
      payloadResponseOnly: true,
      resultPath: "$.result",
      retryOnServiceExceptions: false,
    });
    task.addRetry({
      errors: LAMBDA_SERVICE_ERRORS,
      interval: Duration.seconds(1),
      maxAttempts: 3,
      backoffRate: 2,
      jitterStrategy: sfn.JitterType.FULL,
    });
    task.addCatch(outcomeError, { errors: ["States.ALL"], resultPath: "$.error" });
    task.next(outcomeSuccess);
    return task;
  };

  // --- human approval for write tools (waitForTaskToken)
  const approvalFor = (name: ToolName) => {
    const request = new tasks.LambdaInvoke(scope, `RequestApproval_${name}`, {
      lambdaFunction: fns.requestApproval,
      integrationPattern: sfn.IntegrationPattern.WAIT_FOR_TASK_TOKEN,
      payload: sfn.TaskInput.fromObject({
        token: sfn.JsonPath.taskToken,
        correlationId: sfn.JsonPath.stringAt("$.correlationId"),
        toolUse: sfn.JsonPath.objectAt("$.toolUse"),
      }),
      resultPath: "$.approval",
      taskTimeout: sfn.Timeout.duration(opts.approvalTimeout),
      retryOnServiceExceptions: false,
    });
    const denied = staticError(`ApprovalDenied_${name}`, "ApprovalDenied", "A human reviewer declined this action.");
    const expired = staticError(
      `ApprovalExpired_${name}`,
      "ApprovalTimeout",
      "No reviewer decided in time, so the action was not performed.",
    );
    request.addCatch(expired, { errors: ["States.Timeout"], resultPath: "$.error" });
    request.addCatch(outcomeError, { errors: ["States.ALL"], resultPath: "$.error" });
    request.next(
      new sfn.Choice(scope, `Approved_${name}`)
        .when(sfn.Condition.booleanEquals("$.approval.approved", true), invokeTool(name))
        .otherwise(denied),
    );
    return request;
  };

  const route = new sfn.Choice(scope, "RouteTool");
  for (const name of TOOL_NAMES) {
    route.when(
      sfn.Condition.stringEquals("$.toolUse.name", name),
      TOOL_SPECS[name].requiresApproval ? approvalFor(name) : invokeTool(name),
    );
  }
  route.otherwise(staticError("UnknownTool", "UnknownTool", "No tool with that name exists."));

  const runTools = new sfn.Map(scope, "RunTools", {
    itemsPath: "$.toolUses",
    itemSelector: {
      "toolUse.$": "$$.Map.Item.Value",
      "correlationId.$": "$.correlationId",
    },
    resultPath: "$.toolResults",
    maxConcurrency: 4,
  }).itemProcessor(route);

  // --- the loop
  const init = new sfn.Pass(scope, "Init", {
    parameters: {
      "correlationId.$": "$$.Execution.Name",
      "question.$": "$.question",
      messages: [{ role: "user", content: [{ "text.$": "$.question" }] }],
      iteration: 0,
      maxIterations: opts.maxIterations,
      usage: { inputTokens: 0, outputTokens: 0, modelLatencyMs: 0 },
      toolUses: [],
      toolResults: [],
    },
  });

  const callModel = new tasks.LambdaInvoke(scope, "CallModel", {
    lambdaFunction: fns.converse,
    payloadResponseOnly: true,
    resultPath: "$",
    retryOnServiceExceptions: false,
  });
  // Throttling: exponential backoff (2s, 4s, 8s ...) with full jitter, capped at 30s.
  callModel.addRetry({
    errors: [...RETRYABLE_MODEL_ERRORS],
    interval: Duration.seconds(2),
    maxAttempts: 6,
    backoffRate: 2,
    maxDelay: Duration.seconds(30),
    jitterStrategy: sfn.JitterType.FULL,
  });
  callModel.addRetry({
    errors: LAMBDA_SERVICE_ERRORS,
    interval: Duration.seconds(1),
    maxAttempts: 3,
    backoffRate: 2,
    jitterStrategy: sfn.JitterType.FULL,
  });
  callModel.addCatch(
    new sfn.Fail(scope, "ModelCallFailed", { error: "ModelCallFailed", cause: "Bedrock Converse failed after retries." }),
    { errors: ["States.ALL"], resultPath: "$.error" },
  );

  const finalize = new tasks.LambdaInvoke(scope, "Finalize", {
    lambdaFunction: fns.finalize,
    payloadResponseOnly: true,
    resultPath: "$",
  });

  const useTools = new sfn.Choice(scope, "UseTools")
    .when(
      sfn.Condition.and(
        sfn.Condition.stringEquals("$.stopReason", "tool_use"),
        sfn.Condition.numberLessThanJsonPath("$.iteration", "$.maxIterations"),
      ),
      runTools.next(callModel),
    )
    .otherwise(finalize);

  return init.next(callModel).next(useTools);
}
