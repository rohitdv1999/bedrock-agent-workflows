# bedrock-agent-workflows

A reference implementation of a retail product-assistant agent on AWS. Amazon Bedrock (Converse API with tool use) does the reasoning, AWS Step Functions runs the agent loop, Lambda functions are the tools, and AWS CDK (TypeScript) defines everything.

The store (Larkspur Auto Supply), the catalog and the vehicles are fictional.

## What and why

Most agent demos are a `while` loop inside one process. That works until you need to answer questions like: what happens when the model is throttled, when a tool throws, when a write needs a human to sign off, or when the model answers with nothing to back it up?

This project puts those concerns in the infrastructure instead of the prompt:

- **The loop is a state machine.** Every model call and tool call is a visible, retried, timed-out step in the execution history.
- **Tools are small Lambdas** with one IAM role each, validated inputs, and a narrow data slice.
- **Writes need a person.** `create_hold` stops at a `waitForTaskToken` state until a reviewer approves it. No compute runs while it waits.
- **Answers must be grounded.** Every tool returns source ids. The final answer has to cite them as `[src:<id>]`, and cite only ids a tool actually returned. If nothing supports the answer, the agent refuses.
- **It runs without AWS.** `npm run demo` drives the same loop, tools and grounding rules in-process against a scripted stand-in for Bedrock.

## Architecture

```mermaid
flowchart LR
  client([Client]) -->|"POST /ask (IAM auth)"| apigw[API Gateway]
  apigw -->|StartExecution| loop

  subgraph loop["Step Functions: agent loop"]
    init[Init] --> call[CallModel]
    call --> choice{"tool_use and<br/>under iteration cap?"}
    choice -->|yes| tools["RunTools (Map)"]
    tools --> call
    choice -->|no| fin["Finalize<br/>grounding check"]
  end

  call <-->|Converse| bedrock["Amazon Bedrock<br/>+ Guardrail"]
  tools --> toolfns["Tool Lambdas<br/>lookup, inventory,<br/>compatibility, search"]
  toolfns --> ddb[("DynamoDB<br/>KMS encrypted")]
  toolfns --> kb["Knowledge Base<br/>or local Markdown"]
  tools -->|"create_hold: waitForTaskToken"| req[RequestApproval Lambda]
  req --> ddb
  reviewer([Reviewer]) -->|"POST /approvals/id"| apigw
  apigw --> decide[ApprovalDecision Lambda]
  decide -->|SendTaskSuccess| loop
```

## How the loop works

The state machine definition is built in [`lib/agent-workflow.ts`](lib/agent-workflow.ts). The conversation (`AgentState`) is the state document, so any step can be retried, paused or inspected without hidden memory.

| State | What it does |
| --- | --- |
| `Init` | Builds the first state from `{ "question": "..." }`. The execution name becomes the correlation id. |
| `CallModel` | One Bedrock Converse call (Lambda `converse`). Folds pending tool results into the transcript first. Retries `ThrottlingException` and friends with exponential backoff and full jitter (2s base, x2, 30s cap, 6 attempts). |
| `UseTools` | The loop guard. Continues only if `stopReason == tool_use` **and** `iteration < maxIterations`. |
| `RunTools` | A `Map` over the tool calls in the model's turn. Each tool Lambda failure is caught and becomes an error tool result, so the model can recover or explain. |
| `RequestApproval_create_hold` | `lambda:invoke.waitForTaskToken`. Parks the task token in DynamoDB and returns. The run sleeps for up to an hour. |
| `Finalize` | Applies the grounding rules and shapes the response. |

Approval: a reviewer calls `POST /approvals/{approvalId}` with `{"approved": true|false}`. The decision Lambda records it with a conditional write (so only one decision wins) and calls `SendTaskSuccess`. Approved: the tool runs. Declined or timed out: the model receives an `ApprovalDenied` or `ApprovalTimeout` tool result and the hold is never written. `create_hold` is also idempotent: its id is derived from the execution and tool call, so a retried task cannot double-book.

### Grounding rules

`finalizeResult` refuses (and says why) when:

- no tool returned any source (`no_sources`),
- the answer cites nothing (`no_valid_citation`),
- the answer cites an id no tool returned (`unknown_source_cited`),
- the iteration cap was hit with a tool call pending (`max_iterations`),
- the guardrail intervened (`guardrail`) or the output was cut off (`truncated`).

### Guardrails and untrusted text

- A Bedrock Guardrail (in CDK) denies three off-topic subjects, anonymizes email, phone, name and address, blocks card and SSN numbers, and applies the prompt-attack filter on input.
- Retrieved knowledge-base text is treated as data. [`src/lib/injection.ts`](src/lib/injection.ts) quarantines passages that try to instruct the model (instruction overrides, fake role markers, approval-bypass requests, hidden zero-width text) before the model ever sees them. It is a cheap first filter, not a complete defence; the system prompt, the guardrail, the approval gate and the grounding check are the other layers.

### Observability

- Structured JSON logs with a `correlationId` on every line (the execution name), so one Logs Insights filter follows a request across all functions.
- CloudWatch metrics through the Embedded Metric Format, no `PutMetricData` permission needed: `ModelLatencyMs`, `InputTokens`, `OutputTokens`, `ToolLatencyMs`, `ToolErrors`, `InjectionQuarantined`, `Answered`, `Refused`, `Iterations`.
- X-Ray active tracing on every Lambda, the state machine and the API stage.

### Security

- One IAM role per function. The Converse function can invoke exactly one model ARN (plus its inference profile if you use one) and apply one guardrail. Each tool function can touch only its own table(s), with the specific actions it uses.
- No wildcard actions anywhere. Wildcard resources appear only where AWS offers no resource-level scoping (X-Ray, Step Functions log delivery, `SendTaskSuccess`). Tests assert both.
- All five DynamoDB tables use one customer-managed KMS key with rotation, plus point-in-time recovery. Holds and approvals expire by TTL.
- The API requires IAM (SigV4) and validates the request body at the gateway. The reviewer identity recorded on a decision comes from the IAM caller, not the request body.
- State machine logging is `ERROR` only, with execution data off, because conversations can contain personal data.

## Local demo

No AWS account, no network.

```bash
npm ci
npm run demo
```

It runs five scenarios through the real loop: a grounded answer (lookup, inventory, compatibility), a hold that pauses for approval and resumes, the same hold declined, a throttled model backing off, and a question nothing can answer, which is refused.

```text
=== 2. Write tool: pause for approval, then resume
  model turn 3: tool_use -> create_hold
  PAUSED: create_hold needs human approval {"sku":"BP-2201","storeId":"store-riverside","quantity":1,...}
  RESUMED: reviewer demo-reviewer approved
    create_hold ok   sources=hold:H-9512b57b7e9b
  => ANSWERED
     ... Your hold H-9512b57b7e9b is confirmed until ... [src:hold:H-9512b57b7e9b].

=== 5. No supporting source: refuse instead of guessing
  model turn 2: end_turn
  => REFUSED (no_sources)
```

The "model" is [`ScriptedModel`](src/local/fakeBedrock.ts): deterministic, no randomness. In scenario 5 it deliberately answers from memory with no source, to show the grounding check catching it. Set `DEMO_LOGS=1` to also print the JSON logs and EMF metric lines.

## Deploy

Prerequisites: an AWS account you control, Node 20+, and model access: enable your chosen Bedrock model in the target region from the Bedrock console (model access) before the first run. Use any model that supports tool use in Converse. Deploying creates billable resources.

```bash
npm ci
npx cdk bootstrap                       # once per account and region
npx cdk deploy -c modelId=amazon.nova-pro-v1:0
```

The model id comes from `-c modelId=...`, then the `BEDROCK_MODEL_ID` environment variable, then `cdk.json`. `amazon.nova-pro-v1:0` is only an example. For a cross-region inference profile id such as `us.amazon.nova-pro-v1:0`, the stack grants the profile and the underlying model.

Optional: `-c knowledgeBaseId=<id>` points the search tool at an existing Bedrock Knowledge Base (it falls back to the bundled Markdown corpus if retrieval fails). The stack does not create the vector store.

Load the sample catalog, using the table names from the stack outputs:

```bash
PRODUCTS_TABLE=... INVENTORY_TABLE=... FITMENT_TABLE=... npm run seed
```

Try it with any SigV4 client, for example [`awscurl`](https://github.com/okigan/awscurl):

```bash
awscurl --service execute-api -X POST -d '{"question":"Does BP-2201 fit my 2021 Kestrel Arrow?"}' "$API_URL/ask"
aws stepfunctions describe-execution --execution-arn <executionArn from the response>

# a write request pauses; approve it with the id from the "approval requested" log line
awscurl --service execute-api -X POST -d '{"approved":true}' "$API_URL/approvals/<executionName>__<toolUseId>"
```

Clean up with `npx cdk destroy`. Tables, key and log groups use `DESTROY` removal policies because this is a sample stack. Change them before using this for anything real.

## Cost and safety notes

- Bedrock tokens are the main variable cost. The loop guard (`maxIterations`, default 8) and `maxTokens` bound the spend of a single request. The API stage is throttled to a low rate by default.
- Standard Step Functions workflows bill per state transition, and every model turn and tool call adds several. Check current pricing for your region.
- The whole transcript travels in the state document, which Step Functions caps at 256 KB. Fine for short product conversations; see limitations.
- The write path is the risk surface: an approval is required, input is validated with zod (`customerRef` is an opaque id, never a name or contact detail), stock is checked, and the write is conditional.

## Testing

```bash
npm run lint     # eslint + tsc --noEmit
npm test         # vitest, no network, about two seconds
npm run synth    # cdk synth (bundles every Lambda with esbuild)
```

What the tests cover:

- **Tool handlers** with `aws-sdk-client-mock`: lookup, inventory (one store and all stores), compatibility (unknown is not "does not fit"), knowledge base (local corpus, managed retrieve, fallback, injection quarantine), and the idempotent hold write.
- **Agent loop**: tool routing, parallel tool calls, the max-iterations stop, errors returned to the model, unknown tools, throttling retries (exact backoff values with injected jitter), approval pause and resume (the checkpoint round-trips through JSON), decline, and every refusal path.
- **Lambda handlers**: Converse request shape, EMF metrics, `ThrottlingException` propagation for the state machine to retry, and the whole approval API (409 on a second decision, 410 on an expired task, the token never returned).
- **Infrastructure** with `aws-cdk-lib/assertions`: the state machine's loop guard, retry and jitter settings, catches on every tool state, the one `waitForTaskToken` state; tracing on every function; no wildcard IAM actions; wildcard resources only for an allow-list; per-function table scoping; encrypted tables; the guardrail; IAM auth on the API.

## Project layout

```text
bin/app.ts                 CDK entry point
lib/agent-stack.ts         tables, key, guardrail, Lambdas, IAM, state machine, API
lib/agent-workflow.ts      the Step Functions definition
src/agent/                 loop, model turn, grounding, finalize, retry (shared by Lambda and local mode)
src/tools/                 tool contract (zod specs) and the five tool implementations
src/handlers/              Lambda entry points
src/lib/                   logger, EMF metrics, DynamoDB store, knowledge sources, injection check
src/local/                 scripted model and in-memory wiring for the demo
kb/                        small Markdown corpus for the local knowledge source
demo/run.ts                npm run demo
test/                      vitest suites
```

## Limitations and next steps

- **State size.** Messages live in the state document (256 KB cap). Long conversations should keep the transcript in DynamoDB or S3 and pass a pointer.
- **Approvals have no notification.** The request is logged and stored; wire an SNS topic or EventBridge rule to page a reviewer. There is also no end-user auth beyond IAM (Cognito or an authorizer would be next).
- **Holds do not reserve stock.** They are checked against inventory when created, but quantities are not decremented.
- **Fitment is an exact-match table** keyed by year, make and model. A real system needs trims, engines and ranges.
- **Injection filtering is pattern-based.** It will miss novel phrasings; treat it as one layer.
- **No streaming.** The loop is request and response through Lambda.
- **Not included:** an evaluation harness against a fixed question set with a real model, per-tenant rate limits, and a Knowledge Base provisioned by the stack.

## License

MIT. See [LICENSE](LICENSE).
