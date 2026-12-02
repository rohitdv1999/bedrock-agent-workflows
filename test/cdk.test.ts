import { App } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import type { aws_dynamodb as ddb, aws_lambda as lambda } from "aws-cdk-lib";
import { describe, expect, it } from "vitest";
import { AgentStack } from "../lib/agent-stack";

const MODEL_ID = "amazon.nova-pro-v1:0";

function build(props: { knowledgeBaseId?: string; modelId?: string } = {}) {
  // Skip esbuild: these tests only look at the synthesized template.
  const app = new App({ context: { "aws:cdk:bundling-stacks": [] } });
  const stack = new AgentStack(app, "Test", { modelId: props.modelId ?? MODEL_ID, maxIterations: 8, knowledgeBaseId: props.knowledgeBaseId });
  return { stack, template: Template.fromStack(stack) };
}

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** The state machine's ASL with intrinsic tokens replaced by "<ref>". */
function asl(template: Template): Json {
  const sm = Object.values(template.findResources("AWS::StepFunctions::StateMachine"))[0] as Json;
  const parts: unknown[] = sm.Properties.DefinitionString["Fn::Join"][1];
  return JSON.parse(parts.map((p) => (typeof p === "string" ? p : "<ref>")).join(""));
}

const logicalId = (stack: AgentStack, construct: lambda.Function | ddb.Table) =>
  stack.getLogicalId(construct.node.defaultChild as never);

/** Every IAM statement attached to the role of one Lambda function. */
function statementsFor(stack: AgentStack, template: Template, fnId: string): Json[] {
  const fn = stack.functions[fnId];
  if (!fn) throw new Error(`no function ${fnId}`);
  const fnResource = template.findResources("AWS::Lambda::Function")[logicalId(stack, fn)] as Json;
  const roleId: string = fnResource.Properties.Role["Fn::GetAtt"][0];
  return Object.values(template.findResources("AWS::IAM::Policy") as Record<string, Json>)
    .filter((p) => p.Properties.Roles.some((r: Json) => r.Ref === roleId))
    .flatMap((p) => p.Properties.PolicyDocument.Statement as Json[]);
}

const asArray = <T>(v: T | T[]): T[] => (Array.isArray(v) ? v : [v]);
const actionsOf = (st: Json[]) => st.flatMap((s) => asArray<string>(s.Action));

describe("state machine", () => {
  const { template } = build();
  const def = asl(template);
  const loopStates = def.States;

  it("exists as a traced standard workflow with ERROR-level logging", () => {
    template.resourceCountIs("AWS::StepFunctions::StateMachine", 1);
    template.hasResourceProperties("AWS::StepFunctions::StateMachine", {
      StateMachineType: "STANDARD",
      TracingConfiguration: { Enabled: true },
      LoggingConfiguration: { Level: "ERROR", IncludeExecutionData: false },
    });
    expect(def.StartAt).toBe("Init");
  });

  it("guards the loop with an iteration cap and a tool_use check", () => {
    const choice = loopStates.UseTools;
    expect(choice.Type).toBe("Choice");
    const rule = choice.Choices[0];
    expect(JSON.stringify(rule.And)).toContain('"StringEquals":"tool_use"');
    expect(JSON.stringify(rule.And)).toContain('"NumericLessThanPath":"$.maxIterations"');
    expect(choice.Default).toBe("Finalize");
    expect(loopStates.RunTools.Next).toBe("CallModel");
  });

  it("retries Bedrock throttling with exponential backoff and full jitter", () => {
    const retry = loopStates.CallModel.Retry.find((r: Json) => r.ErrorEquals.includes("ThrottlingException"));
    expect(retry).toMatchObject({ BackoffRate: 2, JitterStrategy: "FULL", MaxAttempts: 6 });
    expect(loopStates.CallModel.Catch[0].ErrorEquals).toEqual(["States.ALL"]);
  });

  it("catches every tool failure and hands it back as a tool outcome", () => {
    const iterator: Json = loopStates.RunTools.ItemProcessor.States;
    const toolTasks = Object.entries(iterator).filter(([name]) => name.startsWith("Tool_"));
    expect(toolTasks).toHaveLength(5);
    for (const [name, state] of toolTasks as Array<[string, Json]>) {
      expect(state.Catch, name).toBeDefined();
      expect(state.Catch[0]).toMatchObject({ ErrorEquals: ["States.ALL"], Next: "OutcomeError" });
    }
    expect(iterator.OutcomeError.Parameters.status).toBe("error");
  });

  it("pauses on a task token before the write tool, and only the write tool", () => {
    const iterator: Json = loopStates.RunTools.ItemProcessor.States;
    const waiting = Object.entries(iterator).filter(([, s]) => String((s as Json).Resource).endsWith(".waitForTaskToken"));
    expect(waiting.map(([name]) => name)).toEqual(["RequestApproval_create_hold"]);
    const request = iterator.RequestApproval_create_hold;
    expect(request.Parameters.Payload["token.$"]).toBe("$$.Task.Token");
    expect(request.TimeoutSeconds).toBe(3600);
    // Approved -> run the tool. Anything else -> an error outcome, never the tool.
    const gate = iterator.Approved_create_hold;
    expect(gate.Choices[0]).toMatchObject({ Variable: "$.approval.approved", BooleanEquals: true, Next: "Tool_create_hold" });
    expect(gate.Default).toBe("ApprovalDenied_create_hold");
    expect(request.Next).toBe("Approved_create_hold");
  });
});

describe("lambda configuration", () => {
  const { template } = build();
  it("turns X-Ray active tracing on for every function", () => {
    const fns = Object.values(template.findResources("AWS::Lambda::Function"));
    expect(fns).toHaveLength(9);
    for (const f of fns as Json[]) expect(f.Properties.TracingConfig).toEqual({ Mode: "Active" });
  });

  it("passes the model id from configuration, not code", () => {
    template.hasResourceProperties("AWS::Lambda::Function", {
      Environment: { Variables: { BEDROCK_MODEL_ID: MODEL_ID } },
    });
  });

  it("uses explicit log groups with retention instead of a retention custom resource", () => {
    expect(Object.keys(template.findResources("Custom::LogRetention"))).toHaveLength(0);
  });
});

describe("IAM is least privilege", () => {
  const { stack, template } = build();
  const allStatements = Object.values(template.findResources("AWS::IAM::Policy") as Record<string, Json>).flatMap(
    (p) => p.Properties.PolicyDocument.Statement as Json[],
  );

  it("never grants a wildcard action", () => {
    const actions = actionsOf(allStatements);
    expect(actions.length).toBeGreaterThan(20);
    expect(actions.filter((a) => a.includes("*"))).toEqual([]);
    // Managed policies and inline role policies too.
    const managed = Object.values(template.findResources("AWS::IAM::ManagedPolicy") as Record<string, Json>);
    expect(managed).toHaveLength(0);
    for (const role of Object.values(template.findResources("AWS::IAM::Role") as Record<string, Json>)) {
      for (const p of role.Properties.Policies ?? []) {
        expect(actionsOf(p.PolicyDocument.Statement).filter((a) => a.includes("*"))).toEqual([]);
      }
    }
  });

  it("only allows wildcard resources for actions that cannot be scoped", () => {
    const allowed = /^(xray:|logs:(CreateLogDelivery|GetLogDelivery|UpdateLogDelivery|DeleteLogDelivery|ListLogDeliveries|PutResourcePolicy|DescribeResourcePolicies|DescribeLogGroups)$|states:SendTaskSuccess$)/;
    const wildcard = allStatements.filter((s) => asArray(s.Resource).includes("*"));
    expect(wildcard.length).toBeGreaterThan(0);
    for (const s of wildcard) for (const a of asArray<string>(s.Action)) expect(a, a).toMatch(allowed);
  });

  it("scopes the Converse function to the one model and one guardrail", () => {
    const statements = statementsFor(stack, template, "ConverseFn");
    const invoke = statements.find((s) => asArray(s.Action).includes("bedrock:InvokeModel"));
    expect(asArray(invoke?.Resource)).toHaveLength(1);
    expect(JSON.stringify(invoke?.Resource)).toContain(`:foundation-model/${MODEL_ID}`);
    expect(JSON.stringify(invoke?.Resource)).not.toContain('"*"');
    const guard = statements.find((s) => asArray(s.Action).includes("bedrock:ApplyGuardrail"));
    expect(JSON.stringify(guard?.Resource)).toContain("Guardrail");
    expect(actionsOf(statements).filter((a) => a.startsWith("dynamodb:"))).toEqual([]);
  });

  it("scopes cross-region inference profiles to the profile and its underlying model", () => {
    const profile = build({ modelId: "us.amazon.nova-pro-v1:0" });
    const invoke = statementsFor(profile.stack, profile.template, "ConverseFn").find((s) =>
      asArray(s.Action).includes("bedrock:InvokeModel"),
    );
    const text = JSON.stringify(invoke?.Resource);
    expect(text).toContain("inference-profile/us.amazon.nova-pro-v1:0");
    expect(text).toContain("foundation-model/amazon.nova-pro-v1:0");
  });

  it("gives each tool function only its own table and no Bedrock access", () => {
    const tableId = (t: ddb.Table) => logicalId(stack, t);
    const cases: Array<[string, ddb.Table[], string[]]> = [
      ["LookupProductFn", [stack.products], ["dynamodb:GetItem"]],
      ["CheckInventoryFn", [stack.inventory], ["dynamodb:GetItem", "dynamodb:Query"]],
      ["CheckCompatibilityFn", [stack.fitment], ["dynamodb:GetItem"]],
      ["CreateHoldFn", [stack.inventory, stack.holds], ["dynamodb:GetItem", "dynamodb:PutItem"]],
      ["RequestApprovalFn", [stack.approvals], ["dynamodb:PutItem"]],
      ["ApprovalDecisionFn", [stack.approvals], ["dynamodb:GetItem", "dynamodb:UpdateItem"]],
    ];
    const all = [stack.products, stack.inventory, stack.fitment, stack.holds, stack.approvals];
    for (const [fnId, tables, actions] of cases) {
      const statements = statementsFor(stack, template, fnId);
      const dynamo = statements.filter((s) => asArray<string>(s.Action).some((a) => a.startsWith("dynamodb:")));
      const text = JSON.stringify(dynamo);
      for (const t of tables) expect(text, `${fnId} -> ${tableId(t)}`).toContain(tableId(t));
      for (const t of all.filter((x) => !tables.includes(x))) expect(text, `${fnId} must not see ${tableId(t)}`).not.toContain(tableId(t));
      expect([...new Set(dynamo.flatMap((s) => asArray<string>(s.Action)))].sort()).toEqual([...actions].sort());
      expect(actionsOf(statements).filter((a) => a.startsWith("bedrock:"))).toEqual([]);
    }
  });

  it("gives the search tool no data access unless a Knowledge Base is configured", () => {
    const none = actionsOf(statementsFor(stack, template, "SearchKnowledgeBaseFn"));
    expect(none.filter((a) => !a.startsWith("xray:"))).toEqual([]);

    const withKb = build({ knowledgeBaseId: "KB12345678" });
    const statements = statementsFor(withKb.stack, withKb.template, "SearchKnowledgeBaseFn");
    const retrieve = statements.find((s) => asArray(s.Action).includes("bedrock:Retrieve"));
    expect(JSON.stringify(retrieve?.Resource)).toContain("knowledge-base/KB12345678");
  });

  it("lets the state machine invoke only the stack's own functions", () => {
    const policies = template.findResources("AWS::IAM::Policy") as Record<string, Json>;
    const smPolicy = Object.entries(policies).find(([id]) => id.startsWith("AgentStateMachineRole"))?.[1];
    const invokes = (smPolicy?.Properties.PolicyDocument.Statement as Json[]).filter((s) =>
      asArray(s.Action).includes("lambda:InvokeFunction"),
    );
    const resources = JSON.stringify(invokes.map((s) => s.Resource));
    expect(resources).not.toContain('"*"');
    for (const id of ["ConverseFn", "FinalizeFn", "RequestApprovalFn", "LookupProductFn", "CheckInventoryFn", "CheckCompatibilityFn", "SearchKnowledgeBaseFn", "CreateHoldFn"]) {
      expect(resources, id).toContain(id);
    }
    expect(resources).not.toContain("ApprovalDecisionFn");
  });
});

describe("data protection", () => {
  const { template } = build();

  it("encrypts every table with the customer-managed key and enables point-in-time recovery", () => {
    const tables = Object.values(template.findResources("AWS::DynamoDB::Table")) as Json[];
    expect(tables).toHaveLength(5);
    for (const t of tables) {
      expect(t.Properties.SSESpecification).toMatchObject({ SSEEnabled: true, SSEType: "KMS" });
      expect(t.Properties.SSESpecification.KMSMasterKeyId).toBeDefined();
      expect(t.Properties.PointInTimeRecoverySpecification).toEqual({ PointInTimeRecoveryEnabled: true });
    }
  });

  it("rotates the key and expires holds and approvals with TTL", () => {
    template.hasResourceProperties("AWS::KMS::Key", { EnableKeyRotation: true });
    template.hasResourceProperties("AWS::DynamoDB::Table", {
      TimeToLiveSpecification: { AttributeName: "expiresAtEpoch", Enabled: true },
    });
  });
});

describe("guardrail", () => {
  const { template } = build();

  it("denies off-topic subjects and masks personal data", () => {
    template.resourceCountIs("AWS::Bedrock::Guardrail", 1);
    template.hasResourceProperties("AWS::Bedrock::Guardrail", {
      TopicPolicyConfig: { TopicsConfig: [Match.objectLike({ Type: "DENY" }), Match.objectLike({ Type: "DENY" }), Match.objectLike({ Type: "DENY" })] },
      SensitiveInformationPolicyConfig: {
        PiiEntitiesConfig: Match.arrayWith([{ Type: "EMAIL", Action: "ANONYMIZE" }, { Type: "CREDIT_DEBIT_CARD_NUMBER", Action: "BLOCK" }]),
      },
    });
    template.hasResourceProperties("AWS::Bedrock::Guardrail", {
      ContentPolicyConfig: { FiltersConfig: Match.arrayWith([Match.objectLike({ Type: "PROMPT_ATTACK", InputStrength: "HIGH" })]) },
    });
    template.resourceCountIs("AWS::Bedrock::GuardrailVersion", 1);
  });
});

describe("api", () => {
  const { template } = build();

  it("requires IAM authorization on every method and validates the request body", () => {
    const methods = Object.values(template.findResources("AWS::ApiGateway::Method")) as Json[];
    expect(methods).toHaveLength(3);
    for (const m of methods) expect(m.Properties.AuthorizationType).toBe("AWS_IAM");
    template.hasResourceProperties("AWS::ApiGateway::Stage", { TracingEnabled: true });
    template.hasResourceProperties("AWS::ApiGateway::RequestValidator", { ValidateRequestBody: true });
  });
});
