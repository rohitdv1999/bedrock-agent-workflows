import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { CfnOutput, Duration, RemovalPolicy, Stack } from "aws-cdk-lib";
import type { StackProps } from "aws-cdk-lib";
import * as apigw from "aws-cdk-lib/aws-apigateway";
import * as bedrock from "aws-cdk-lib/aws-bedrock";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as iam from "aws-cdk-lib/aws-iam";
import * as kms from "aws-cdk-lib/aws-kms";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as nodejs from "aws-cdk-lib/aws-lambda-nodejs";
import * as logs from "aws-cdk-lib/aws-logs";
import * as sfn from "aws-cdk-lib/aws-stepfunctions";
import type { Construct } from "constructs";
import type { ToolName } from "../src/tools/specs";
import { buildAgentDefinition } from "./agent-workflow";

export interface AgentStackProps extends StackProps {
  /** Bedrock model id, for example `amazon.nova-pro-v1:0`. */
  modelId: string;
  /** Upper bound on model calls per execution. */
  maxIterations: number;
  /** Optional Bedrock Knowledge Base id. Without it the search tool uses the bundled corpus. */
  knowledgeBaseId?: string;
}

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

export class AgentStack extends Stack {
  readonly dataKey: kms.Key;
  readonly products: dynamodb.Table;
  readonly inventory: dynamodb.Table;
  readonly fitment: dynamodb.Table;
  readonly holds: dynamodb.Table;
  readonly approvals: dynamodb.Table;
  readonly guardrail: bedrock.CfnGuardrail;
  readonly functions: Record<string, nodejs.NodejsFunction> = {};
  readonly stateMachine: sfn.StateMachine;
  readonly api: apigw.RestApi;

  constructor(scope: Construct, id: string, props: AgentStackProps) {
    super(scope, id, props);

    // ---------- data: every table encrypted with one customer-managed, rotating key
    this.dataKey = new kms.Key(this, "DataKey", {
      description: "Encrypts the agent's DynamoDB tables",
      enableKeyRotation: true,
      removalPolicy: RemovalPolicy.DESTROY, // sample stack: tear-down should leave nothing behind
    });

    const table = (
      logicalId: string,
      partitionKey: string,
      sortKey?: string,
      ttlAttribute?: string,
    ): dynamodb.Table =>
      new dynamodb.Table(this, logicalId, {
        partitionKey: { name: partitionKey, type: dynamodb.AttributeType.STRING },
        sortKey: sortKey ? { name: sortKey, type: dynamodb.AttributeType.STRING } : undefined,
        billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
        encryption: dynamodb.TableEncryption.CUSTOMER_MANAGED,
        encryptionKey: this.dataKey,
        pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
        timeToLiveAttribute: ttlAttribute,
        removalPolicy: RemovalPolicy.DESTROY,
      });

    this.products = table("ProductsTable", "sku");
    this.inventory = table("InventoryTable", "sku", "storeId");
    this.fitment = table("FitmentTable", "sku", "vehicleKey");
    this.holds = table("HoldsTable", "holdId", undefined, "expiresAtEpoch");
    this.approvals = table("ApprovalsTable", "approvalId", undefined, "expiresAtEpoch");

    // ---------- guardrail: topic denial, PII masking, prompt-attack filter
    this.guardrail = new bedrock.CfnGuardrail(this, "Guardrail", {
      name: "larkspur-product-assistant",
      description: "Keeps the product assistant on topic and masks personal data.",
      blockedInputMessaging: "Sorry, I can only help with Larkspur products, stock and store policies.",
      blockedOutputsMessaging: "Sorry, I can't share that. A team member in store can help.",
      topicPolicyConfig: {
        topicsConfig: [
          {
            name: "medical-legal-financial-advice",
            type: "DENY",
            definition: "Requests for medical, legal, tax or investment advice that has nothing to do with buying auto parts.",
            examples: ["Should I sue my mechanic?", "Which stocks should I buy?", "Is this rash from the brake dust serious?"],
          },
          {
            name: "unsafe-vehicle-modification",
            type: "DENY",
            definition: "Guidance on disabling or bypassing safety systems such as brakes, airbags or emissions controls.",
            examples: ["How do I disable the airbag light?", "How can I bypass the brake sensor?"],
          },
          {
            name: "competitor-pricing",
            type: "DENY",
            definition: "Comparing or matching prices with other retailers, or commenting on other retailers.",
            examples: ["Will you match the price at the shop down the road?"],
          },
        ],
      },
      sensitiveInformationPolicyConfig: {
        piiEntitiesConfig: [
          { type: "EMAIL", action: "ANONYMIZE" },
          { type: "PHONE", action: "ANONYMIZE" },
          { type: "NAME", action: "ANONYMIZE" },
          { type: "ADDRESS", action: "ANONYMIZE" },
          { type: "CREDIT_DEBIT_CARD_NUMBER", action: "BLOCK" },
          { type: "US_SOCIAL_SECURITY_NUMBER", action: "BLOCK" },
        ],
      },
      contentPolicyConfig: {
        filtersConfig: [
          { type: "PROMPT_ATTACK", inputStrength: "HIGH", outputStrength: "NONE" },
          { type: "HATE", inputStrength: "MEDIUM", outputStrength: "MEDIUM" },
          { type: "INSULTS", inputStrength: "MEDIUM", outputStrength: "MEDIUM" },
        ],
      },
    });
    const guardrailVersion = new bedrock.CfnGuardrailVersion(this, "GuardrailVersion", {
      guardrailIdentifier: this.guardrail.attrGuardrailId,
    });

    // ---------- Lambdas
    const fn = (
      id: string,
      handlerFile: string,
      options: { timeout?: Duration; memory?: number; env?: Record<string, string>; bundleKb?: boolean } = {},
    ): nodejs.NodejsFunction => {
      const f = new nodejs.NodejsFunction(this, id, {
        entry: path.join(ROOT, "src", "handlers", `${handlerFile}.ts`),
        handler: "handler",
        runtime: lambda.Runtime.NODEJS_22_X,
        architecture: lambda.Architecture.ARM_64,
        memorySize: options.memory ?? 256,
        timeout: options.timeout ?? Duration.seconds(15),
        tracing: lambda.Tracing.ACTIVE,
        logGroup: new logs.LogGroup(this, `${id}Logs`, {
          retention: logs.RetentionDays.ONE_MONTH,
          removalPolicy: RemovalPolicy.DESTROY,
        }),
        environment: { NODE_OPTIONS: "--enable-source-maps", ...options.env },
        bundling: {
          format: nodejs.OutputFormat.ESM,
          target: "node22",
          sourceMap: true,
          mainFields: ["module", "main"],
          banner: "import { createRequire as __cr } from 'module'; const require = __cr(import.meta.url);",
          commandHooks: {
            beforeBundling: () => [],
            beforeInstall: () => [],
            afterBundling: (inputDir: string, outputDir: string) =>
              options.bundleKb ? [`cp -R "${inputDir}/kb" "${outputDir}/kb"`] : [],
          },
        },
      });
      this.functions[id] = f;
      return f;
    };

    const tableEnv = (name: string, t: dynamodb.Table) => ({ [name]: t.tableName });

    const converse = fn("ConverseFn", "converse", {
      timeout: Duration.seconds(60),
      memory: 512,
      env: {
        BEDROCK_MODEL_ID: props.modelId,
        MAX_ITERATIONS: String(props.maxIterations),
        GUARDRAIL_ID: this.guardrail.attrGuardrailId,
        GUARDRAIL_VERSION: guardrailVersion.attrVersion,
      },
    });
    const finalize = fn("FinalizeFn", "finalize");
    const requestApproval = fn("RequestApprovalFn", "requestApproval", {
      env: tableEnv("APPROVALS_TABLE", this.approvals),
    });
    const approvalDecision = fn("ApprovalDecisionFn", "approvalDecision", {
      env: tableEnv("APPROVALS_TABLE", this.approvals),
    });
    const toolFns: Record<ToolName, nodejs.NodejsFunction> = {
      lookup_product: fn("LookupProductFn", "lookupProduct", { env: tableEnv("PRODUCTS_TABLE", this.products) }),
      check_inventory: fn("CheckInventoryFn", "checkInventory", { env: tableEnv("INVENTORY_TABLE", this.inventory) }),
      check_compatibility: fn("CheckCompatibilityFn", "checkCompatibility", {
        env: tableEnv("FITMENT_TABLE", this.fitment),
      }),
      search_knowledge_base: fn("SearchKnowledgeBaseFn", "searchKnowledgeBase", {
        bundleKb: true,
        env: props.knowledgeBaseId ? { KNOWLEDGE_BASE_ID: props.knowledgeBaseId } : {},
      }),
      create_hold: fn("CreateHoldFn", "createHold", {
        env: { ...tableEnv("INVENTORY_TABLE", this.inventory), ...tableEnv("HOLDS_TABLE", this.holds) },
      }),
    };

    // ---------- least-privilege IAM: explicit actions, named resources, one role per function
    const allow = (f: lambda.IFunction, actions: string[], resources: string[]) =>
      f.addToRolePolicy(new iam.PolicyStatement({ actions, resources }));
    const readKey = (f: lambda.IFunction) => this.dataKey.grant(f, "kms:Decrypt", "kms:DescribeKey");
    const writeKey = (f: lambda.IFunction) =>
      this.dataKey.grant(f, "kms:Decrypt", "kms:GenerateDataKey", "kms:DescribeKey");

    allow(converse, ["bedrock:InvokeModel"], this.modelArns(props.modelId));
    allow(converse, ["bedrock:ApplyGuardrail"], [this.guardrail.attrGuardrailArn]);

    allow(toolFns.lookup_product, ["dynamodb:GetItem"], [this.products.tableArn]);
    readKey(toolFns.lookup_product);

    allow(toolFns.check_inventory, ["dynamodb:GetItem", "dynamodb:Query"], [this.inventory.tableArn]);
    readKey(toolFns.check_inventory);

    allow(toolFns.check_compatibility, ["dynamodb:GetItem"], [this.fitment.tableArn]);
    readKey(toolFns.check_compatibility);

    if (props.knowledgeBaseId) {
      allow(
        toolFns.search_knowledge_base,
        ["bedrock:Retrieve"],
        [this.formatArn({ service: "bedrock", resource: "knowledge-base", resourceName: props.knowledgeBaseId })],
      );
    }

    allow(toolFns.create_hold, ["dynamodb:GetItem"], [this.inventory.tableArn, this.holds.tableArn]);
    allow(toolFns.create_hold, ["dynamodb:PutItem"], [this.holds.tableArn]);
    writeKey(toolFns.create_hold);

    allow(requestApproval, ["dynamodb:PutItem"], [this.approvals.tableArn]);
    writeKey(requestApproval);

    allow(approvalDecision, ["dynamodb:GetItem", "dynamodb:UpdateItem"], [this.approvals.tableArn]);
    // SendTaskSuccess authorizes by task token and does not support resource-level permissions.
    allow(approvalDecision, ["states:SendTaskSuccess"], ["*"]);
    writeKey(approvalDecision);

    // ---------- the workflow
    const stateMachineLogs = new logs.LogGroup(this, "StateMachineLogs", {
      logGroupName: `/aws/vendedlogs/states/${id}-agent`,
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const definition = buildAgentDefinition(
      this,
      { converse, finalize, requestApproval, tools: toolFns },
      { maxIterations: props.maxIterations, approvalTimeout: Duration.hours(1) },
    );
    this.stateMachine = new sfn.StateMachine(this, "AgentStateMachine", {
      definitionBody: sfn.DefinitionBody.fromChainable(definition),
      stateMachineType: sfn.StateMachineType.STANDARD, // approval waits need a standard workflow
      timeout: Duration.hours(2),
      tracingEnabled: true,
      logs: {
        destination: stateMachineLogs,
        level: sfn.LogLevel.ERROR,
        includeExecutionData: false, // conversations can contain personal data
      },
    });

    // ---------- API: POST /ask starts an execution, /approvals/{id} lets a reviewer decide
    this.api = new apigw.RestApi(this, "Api", {
      restApiName: "bedrock-agent-workflows",
      cloudWatchRole: false,
      deployOptions: {
        stageName: "prod",
        tracingEnabled: true,
        throttlingRateLimit: 10,
        throttlingBurstLimit: 20,
      },
      defaultMethodOptions: { authorizationType: apigw.AuthorizationType.IAM },
    });
    const askModel = this.api.addModel("AskModel", {
      contentType: "application/json",
      schema: {
        schema: apigw.JsonSchemaVersion.DRAFT4,
        type: apigw.JsonSchemaType.OBJECT,
        required: ["question"],
        additionalProperties: false,
        properties: {
          question: { type: apigw.JsonSchemaType.STRING, minLength: 3, maxLength: 1000 },
        },
      },
    });
    // Standard workflows are async (the run can wait on a human), so this is a plain
    // StartExecution call; the optimized express-only integration does not apply.
    const startRole = new iam.Role(this, "StartExecutionRole", {
      assumedBy: new iam.ServicePrincipal("apigateway.amazonaws.com"),
    });
    this.stateMachine.grantStartExecution(startRole);
    const startExecution = new apigw.AwsIntegration({
      service: "states",
      action: "StartExecution",
      integrationHttpMethod: "POST",
      options: {
        credentialsRole: startRole,
        requestTemplates: {
          "application/json": String.raw`#set($body = $input.json('$'))
{"input": "$util.escapeJavaScript($body).replaceAll("\'","'")", "stateMachineArn": "${this.stateMachine.stateMachineArn}"}`,
        },
        integrationResponses: [{ statusCode: "200" }],
      },
    });
    this.api.root.addResource("ask").addMethod("POST", startExecution, {
      requestValidator: this.api.addRequestValidator("BodyValidator", { validateRequestBody: true }),
      requestModels: { "application/json": askModel },
      methodResponses: [{ statusCode: "200" }],
    });
    const approval = this.api.root.addResource("approvals").addResource("{approvalId}");
    const decisionIntegration = new apigw.LambdaIntegration(approvalDecision);
    approval.addMethod("GET", decisionIntegration);
    approval.addMethod("POST", decisionIntegration);

    // ---------- outputs
    new CfnOutput(this, "ApiUrl", { value: this.api.url });
    new CfnOutput(this, "StateMachineArn", { value: this.stateMachine.stateMachineArn });
    new CfnOutput(this, "GuardrailId", { value: this.guardrail.attrGuardrailId });
    new CfnOutput(this, "ProductsTableName", { value: this.products.tableName });
    new CfnOutput(this, "InventoryTableName", { value: this.inventory.tableName });
    new CfnOutput(this, "FitmentTableName", { value: this.fitment.tableName });
  }

  /** The only model resources the Converse function may invoke. */
  private modelArns(modelId: string): string[] {
    const profilePrefix = /^(us|eu|apac|us-gov|global)\./.exec(modelId);
    if (!profilePrefix) {
      return [this.formatArn({ service: "bedrock", account: "", resource: "foundation-model", resourceName: modelId })];
    }
    // Cross-region inference profile: the profile itself plus the underlying model in its regions.
    return [
      this.formatArn({ service: "bedrock", resource: "inference-profile", resourceName: modelId }),
      this.formatArn({
        service: "bedrock",
        region: "*",
        account: "",
        resource: "foundation-model",
        resourceName: modelId.slice(profilePrefix[0].length),
      }),
    ];
  }
}
