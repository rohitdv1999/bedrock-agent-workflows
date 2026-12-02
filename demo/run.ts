/**
 * Local demo: the same agent loop, tools and grounding rules as the deployed
 * workflow, run in-process with a scripted stand-in for Bedrock.
 * No AWS account, no network.   npm run demo
 */
import { resumeAgent, runAgent } from "../src/agent/loop";
import type { ApprovalDecision, LoopEvent, RunOutcome } from "../src/agent/loop";
import type { AgentResult } from "../src/agent/types";
import { createLogger, setLogSink } from "../src/lib/logger";
import { FlakyModel } from "../src/local/flakyModel";
import { ScriptedModel } from "../src/local/fakeBedrock";
import { createLocalDeps } from "../src/local/localDeps";
import type { ModelClient } from "../src/agent/types";

if (!process.env.DEMO_LOGS) setLogSink(() => undefined); // JSON logs and EMF lines: set DEMO_LOGS=1 to see them

const log = createLogger("demo");
const line = (text = "") => console.log(text);
const clip = (value: unknown, n = 150) => {
  const s = JSON.stringify(value);
  return s.length > n ? `${s.slice(0, n)}...` : s;
};

function narrate(event: LoopEvent): void {
  switch (event.type) {
    case "model_turn":
      line(
        `  model turn ${event.iteration}: ${event.stopReason}${event.toolCalls.length ? ` -> ${event.toolCalls.join(", ")}` : ""}`,
      );
      break;
    case "retry":
      line(`  ${event.error}: backing off ${event.delayMs} ms (attempt ${event.attempt}), then retrying`);
      break;
    case "tool_result":
      line(
        event.outcome.status === "success"
          ? `    ${event.outcome.name} ok   sources=${event.outcome.sourceIds.join(",") || "none"}`
          : `    ${event.outcome.name} ERROR ${event.outcome.error.type}: ${event.outcome.error.message}`,
      );
      break;
    case "approval_requested":
      line(`  PAUSED: ${event.toolUse.name} needs human approval ${clip(event.toolUse.input)}`);
      break;
    case "approval_decision":
      line(`  RESUMED: reviewer ${event.decision.reviewer} ${event.decision.approved ? "approved" : "declined"}`);
      break;
  }
}

function show(result: AgentResult): void {
  line(`  => ${result.status.toUpperCase()}${result.reason ? ` (${result.reason})` : ""}`);
  line(`     ${result.answer}`);
  line(`     cited sources: ${result.sources.join(", ") || "none"} | model calls: ${result.iterations} | tokens in/out: ${result.usage.inputTokens}/${result.usage.outputTokens}`);
}

async function scenario(
  title: string,
  question: string,
  options: { client?: ModelClient; decision?: ApprovalDecision; correlationId: string },
): Promise<void> {
  line(`\n=== ${title}`);
  line(`Q: ${question}`);
  const deps = createLocalDeps(options.client ?? new ScriptedModel(), log, {
    onEvent: narrate,
    // Tiny delays so the demo is instant; the real defaults are 0.5s base, 8s cap.
    retry: { baseDelayMs: 20, maxDelayMs: 100, sleep: async () => undefined },
  });
  let outcome: RunOutcome = await runAgent(question, options.correlationId, deps);
  if (outcome.status === "awaiting_approval") {
    line(`  (execution is parked on task token ${outcome.approvalId}; nothing runs while it waits)`);
    outcome = await resumeAgent(outcome.checkpoint, options.decision ?? { approved: true, reviewer: "demo-reviewer" }, deps);
    line(`  holds written to the store: ${[...deps.store.holds.keys()].join(", ") || "none"}`);
  }
  if (outcome.status === "completed") show(outcome.result);
}

await scenario(
  "1. Grounded answer: lookup -> inventory -> compatibility",
  "Is brake pad set BP-2201 in stock at the Riverside store, and does it fit my 2021 Kestrel Arrow?",
  { correlationId: "demo-0001" },
);
await scenario(
  "2. Write tool: pause for approval, then resume",
  "Please hold one BP-2201 at the Riverside store for me. Customer ref cust-4821.",
  { correlationId: "demo-0002" },
);
await scenario(
  "3. Same request, reviewer declines: the model is told, nothing is written",
  "Please hold one BP-2201 at the Riverside store for me. Customer ref cust-4821.",
  { correlationId: "demo-0003", decision: { approved: false, reviewer: "demo-reviewer" } },
);
await scenario(
  "4. Throttled model: exponential backoff with jitter",
  "What is your return policy for batteries?",
  { correlationId: "demo-0004", client: new FlakyModel(new ScriptedModel(), 2) },
);
await scenario(
  "5. No supporting source: refuse instead of guessing",
  "What is the torque spec for a transmission rebuild?",
  { correlationId: "demo-0005" },
);
line();
