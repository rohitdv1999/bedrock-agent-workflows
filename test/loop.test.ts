import { beforeEach, describe, expect, it } from "vitest";
import { resumeAgent, runAgent } from "../src/agent/loop";
import type { LoopEvent, RunOutcome } from "../src/agent/loop";
import type { AgentResult } from "../src/agent/types";
import { setLogSink } from "../src/lib/logger";
import { FlakyModel } from "../src/local/flakyModel";
import { ScriptedModel } from "../src/local/fakeBedrock";
import { localDeps, noSleep, QueueModel, textTurn, toolTurn } from "./helpers";

beforeEach(() => setLogSink(() => undefined));

function completed(outcome: RunOutcome): AgentResult {
  if (outcome.status !== "completed") throw new Error(`expected completion, got ${outcome.status}`);
  return outcome.result;
}

const EXTRACTED_SKU_QUESTION = "Is BP-2201 in stock at the Riverside store, and does it fit a 2021 Kestrel Arrow?";

describe("tool routing and grounding", () => {
  it("routes tool_use blocks to the right tool, appends results, then answers with sources", async () => {
    const model = new QueueModel([
      toolTurn("lookup_product", { sku: "BP-2201" }, "a"),
      toolTurn("check_inventory", { sku: "BP-2201", storeId: "store-riverside" }, "b"),
      textTurn("It is in stock [src:product:BP-2201] [src:inventory:BP-2201@store-riverside]."),
    ]);
    const events: LoopEvent[] = [];
    const result = completed(await runAgent("stock check for BP-2201", "c-1", localDeps(model, { onEvent: (e) => events.push(e) })));

    expect(result.status).toBe("answered");
    expect(result.sources).toEqual(["product:BP-2201", "inventory:BP-2201@store-riverside"]);
    expect(result.iterations).toBe(3);
    expect(events.filter((e) => e.type === "tool_result").map((e) => (e as { outcome: { name: string } }).outcome.name)).toEqual([
      "lookup_product",
      "check_inventory",
    ]);

    // Turn 2 must carry the assistant toolUse followed by a user toolResult with the same id.
    const second = model.requests[1]?.messages ?? [];
    expect(second.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    const toolResult = second[2]?.content?.[0];
    expect(toolResult && "toolResult" in toolResult && toolResult.toolResult?.toolUseId).toBe("a");
    expect(model.requests[0]?.toolConfig?.tools).toHaveLength(5);
    expect(model.requests[0]?.inferenceConfig?.temperature).toBe(0);
  });

  it("runs the full scripted conversation: lookup -> inventory -> compatibility -> answer", async () => {
    const result = completed(await runAgent(EXTRACTED_SKU_QUESTION, "c-2", localDeps(new ScriptedModel())));
    expect(result.status).toBe("answered");
    expect(result.sources).toEqual([
      "product:BP-2201",
      "inventory:BP-2201@store-riverside",
      "fitment:BP-2201@2021-kestrel-arrow",
    ]);
    expect(result.iterations).toBe(4);
  });

  it("runs parallel tool calls from a single assistant turn in order", async () => {
    const both = {
      output: {
        message: {
          role: "assistant" as const,
          content: [
            { toolUse: { toolUseId: "x", name: "lookup_product", input: { sku: "BP-2201" } } },
            { toolUse: { toolUseId: "y", name: "check_inventory", input: { sku: "BP-2201" } } },
          ],
        },
      },
      stopReason: "tool_use",
    };
    const model = new QueueModel([both, textTurn("Done [src:product:BP-2201].")]);
    completed(await runAgent("q about BP-2201", "c-3", localDeps(model)));
    const results = model.requests[1]?.messages?.[2]?.content ?? [];
    expect(results.map((b) => ("toolResult" in b ? b.toolResult?.toolUseId : undefined))).toEqual(["x", "y"]);
  });
});

describe("loop guard", () => {
  it("stops at maxIterations instead of running tools forever", async () => {
    const model = new QueueModel([toolTurn("lookup_product", { sku: "BP-2201" })], true);
    const deps = localDeps(model);
    deps.config = { ...deps.config, maxIterations: 3 };
    const events: LoopEvent[] = [];
    deps.onEvent = (e) => events.push(e);

    const result = completed(await runAgent("keep looking up things", "c-4", deps));

    expect(result.status).toBe("refused");
    expect(result.reason).toBe("max_iterations");
    expect(model.requests).toHaveLength(3);
    // The third tool_use is not executed: only iterations 1 and 2 ran tools.
    expect(events.filter((e) => e.type === "tool_result")).toHaveLength(2);
  });
});

describe("tool errors go back to the model", () => {
  it("returns validation errors as tool results and lets the model recover", async () => {
    const model = new QueueModel([
      toolTurn("lookup_product", { sku: "not a sku" }, "bad"),
      toolTurn("lookup_product", { sku: "BP-2201" }, "good"),
      textTurn("Found it [src:product:BP-2201]."),
    ]);
    const result = completed(await runAgent("find the brake pads", "c-5", localDeps(model)));
    const fed = model.requests[1]?.messages?.[2]?.content?.[0];
    const payload = fed && "toolResult" in fed ? fed.toolResult?.content?.[0] : undefined;
    expect(payload && "json" in payload && JSON.stringify(payload.json)).toContain("ToolInputError");
    expect(result.status).toBe("answered");
  });

  it("reports an unknown tool name as an error result", async () => {
    const model = new QueueModel([toolTurn("delete_everything", {}, "u"), textTurn("I could not do that.")]);
    const events: LoopEvent[] = [];
    completed(await runAgent("do something odd", "c-6", localDeps(model, { onEvent: (e) => events.push(e) })));
    const outcome = events.find((e) => e.type === "tool_result") as Extract<LoopEvent, { type: "tool_result" }>;
    expect(outcome.outcome).toMatchObject({ status: "error", error: { type: "UnknownTool" } });
  });
});

describe("throttling", () => {
  it("retries with exponential backoff and full jitter, then succeeds", async () => {
    const sleeps: number[] = [];
    const model = new FlakyModel(new QueueModel([textTurn("Returns last 90 days [src:kb:returns-policy#1].")]), 2);
    const deps = localDeps(new ScriptedModel());
    deps.client = model;
    deps.retry = { baseDelayMs: 500, maxDelayMs: 8000, random: () => 0.5, sleep: async (ms) => void sleeps.push(ms) };
    // A text-only turn has no sources, so it is refused; this test is about the retries.
    const result = completed(await runAgent("what is the return window", "c-7", deps));
    expect(model.calls).toBe(3);
    expect(sleeps).toEqual([250, 500]); // 0.5 * min(8000, 500 * 2^(attempt-1))
    expect(result.status).toBe("refused");
  });

  it("gives up after maxAttempts and surfaces the throttling error", async () => {
    const model = new FlakyModel(new QueueModel([textTurn("x")]), 99);
    const deps = localDeps(model);
    deps.retry = { maxAttempts: 3, ...noSleep };
    await expect(runAgent("anything at all", "c-8", deps)).rejects.toMatchObject({ name: "ThrottlingException" });
    expect(model.calls).toBe(3);
  });

  it("does not retry errors that are not throttling", async () => {
    let calls = 0;
    const deps = localDeps({
      converse: async () => {
        calls += 1;
        throw Object.assign(new Error("bad request"), { name: "ValidationException" });
      },
    });
    deps.retry = noSleep;
    await expect(runAgent("anything at all", "c-9", deps)).rejects.toMatchObject({ name: "ValidationException" });
    expect(calls).toBe(1);
  });
});

describe("human approval for write tools", () => {
  const HOLD_QUESTION = "Please hold one BP-2201 at the Riverside store. Customer ref cust-4821.";

  it("pauses before create_hold and writes nothing until a human approves", async () => {
    const deps = localDeps(new ScriptedModel());
    const paused = await runAgent(HOLD_QUESTION, "c-10", deps);
    if (paused.status !== "awaiting_approval") throw new Error("expected a pause");
    expect(paused.toolUse.name).toBe("create_hold");
    expect(paused.approvalId).toBe(`c-10__${paused.toolUse.toolUseId}`);
    expect(deps.store.holds.size).toBe(0);

    // The checkpoint is plain JSON: it can be stored and resumed later, like a task token.
    const restored = JSON.parse(JSON.stringify(paused.checkpoint)) as typeof paused.checkpoint;
    const result = completed(await resumeAgent(restored, { approved: true, reviewer: "reviewer-1" }, deps));

    expect(deps.store.holds.size).toBe(1);
    expect(result.status).toBe("answered");
    expect(result.sources.some((s) => s.startsWith("hold:"))).toBe(true);
  });

  it("tells the model when the reviewer declines and writes nothing", async () => {
    const deps = localDeps(new ScriptedModel());
    const events: LoopEvent[] = [];
    deps.onEvent = (e) => events.push(e);
    const paused = await runAgent(HOLD_QUESTION, "c-11", deps);
    if (paused.status !== "awaiting_approval") throw new Error("expected a pause");
    const result = completed(await resumeAgent(paused.checkpoint, { approved: false, reviewer: "reviewer-1" }, deps));

    expect(deps.store.holds.size).toBe(0);
    expect(result.answer).toContain("ApprovalDenied");
    const denied = events.filter((e) => e.type === "tool_result").at(-1) as Extract<LoopEvent, { type: "tool_result" }>;
    expect(denied.outcome).toMatchObject({ status: "error", error: { type: "ApprovalDenied" } });
  });
});

describe("refusal without supporting sources", () => {
  it("refuses when retrieval finds nothing, even though the model answered confidently", async () => {
    const result = completed(
      await runAgent("What is the torque spec for a transmission rebuild?", "c-12", localDeps(new ScriptedModel())),
    );
    expect(result).toMatchObject({ status: "refused", reason: "no_sources", sources: [] });
    expect(result.answer).not.toContain("85 ft-lb");
  });

  it("refuses an answer that cites nothing even though sources were retrieved", async () => {
    const model = new QueueModel([toolTurn("lookup_product", { sku: "BP-2201" }), textTurn("It costs $54.99.")]);
    const result = completed(await runAgent("price of BP-2201", "c-13", localDeps(model)));
    expect(result).toMatchObject({ status: "refused", reason: "no_valid_citation" });
  });

  it("refuses an answer that cites a source no tool returned", async () => {
    const model = new QueueModel([
      toolTurn("lookup_product", { sku: "BP-2201" }),
      textTurn("It costs $54.99 [src:product:BP-2201] and ships free [src:kb:shipping#9]."),
    ]);
    const result = completed(await runAgent("price of BP-2201", "c-14", localDeps(model)));
    expect(result).toMatchObject({ status: "refused", reason: "unknown_source_cited" });
  });

  it("surfaces a guardrail intervention as a refusal with the guardrail's message", async () => {
    const model = new QueueModel([textTurn("Sorry, I can only help with Larkspur products.", "guardrail_intervened")]);
    const result = completed(await runAgent("should I sue my mechanic", "c-15", localDeps(model)));
    expect(result).toMatchObject({ status: "refused", reason: "guardrail" });
    expect(result.answer).toContain("Larkspur");
  });
});
