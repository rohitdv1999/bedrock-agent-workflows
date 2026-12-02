import type { ContentBlock, Message, ToolResultContentBlock } from "@aws-sdk/client-bedrock-runtime";
import type { ToolOutcome, ToolUse } from "./types";

const jsonBlock = (value: unknown) => ({ json: value }) as unknown as ToolResultContentBlock;

export function extractToolUses(message: Message | undefined): ToolUse[] {
  const uses: ToolUse[] = [];
  for (const block of message?.content ?? []) {
    if ("toolUse" in block && block.toolUse?.toolUseId && block.toolUse.name) {
      uses.push({ toolUseId: block.toolUse.toolUseId, name: block.toolUse.name, input: block.toolUse.input });
    }
  }
  return uses;
}

export function extractText(message: Message | undefined): string {
  return (message?.content ?? [])
    .map((b) => ("text" in b && typeof b.text === "string" ? b.text : ""))
    .join("")
    .trim();
}

/**
 * Lambda failures reach the state machine as `{Error, Cause}` where Cause is a
 * JSON string that includes a stack trace. The model only needs the message.
 */
export function sanitizeErrorMessage(raw: string, depth = 0): string {
  let message = raw;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object") {
      const fields = parsed as Record<string, unknown>;
      if (typeof fields.errorMessage === "string") {
        message = fields.errorMessage;
      } else if (typeof fields.Cause === "string" && depth < 2) {
        // Step Functions wraps the Lambda failure: {"Error": "...", "Cause": "<json string>"}.
        message = sanitizeErrorMessage(fields.Cause, depth + 1);
      } else if (typeof fields.Error === "string") {
        message = fields.Error;
      }
    }
  } catch {
    // Not JSON: use it as is.
  }
  return message.replace(/\s+/g, " ").trim().slice(0, 400);
}

export function outcomeToBlock(outcome: ToolOutcome): ContentBlock {
  if (outcome.status === "success") {
    return {
      toolResult: {
        toolUseId: outcome.toolUseId,
        content: [jsonBlock({ data: outcome.data, sourceIds: outcome.sourceIds })],
      },
    };
  }
  // Errors travel in the payload instead of the optional `status` field, which not
  // every model family accepts, so the same transcript works across models.
  return {
    toolResult: {
      toolUseId: outcome.toolUseId,
      content: [
        jsonBlock({ error: { type: outcome.error.type, message: sanitizeErrorMessage(outcome.error.message) } }),
      ],
    },
  };
}

/**
 * Append the user turn that answers the latest assistant tool calls. Every
 * toolUse id must get exactly one toolResult, in order, or Converse rejects the
 * request; a call that produced no outcome is reported as an error.
 */
export function foldToolResults(messages: Message[], outcomes: ToolOutcome[]): Message[] {
  const last = messages[messages.length - 1];
  const expected = last?.role === "assistant" ? extractToolUses(last) : [];
  if (expected.length === 0) return messages;
  const content = expected.map((use) => {
    const outcome =
      outcomes.find((o) => o.toolUseId === use.toolUseId) ??
      ({
        toolUseId: use.toolUseId,
        name: use.name,
        status: "error",
        error: { type: "ToolNotExecuted", message: "The tool call did not run." },
      } satisfies ToolOutcome);
    return outcomeToBlock(outcome);
  });
  return [...messages, { role: "user", content }];
}

/** Every source id returned by a successful tool call anywhere in the conversation. */
export function collectSources(messages: Message[]): string[] {
  const ids = new Set<string>();
  for (const message of messages) {
    if (message.role !== "user") continue;
    for (const block of message.content ?? []) {
      if (!("toolResult" in block) || !block.toolResult) continue;
      for (const c of block.toolResult.content ?? []) {
        const json = "json" in c ? (c.json as { sourceIds?: unknown } | undefined) : undefined;
        if (Array.isArray(json?.sourceIds)) {
          for (const id of json.sourceIds) if (typeof id === "string") ids.add(id);
        }
      }
    }
  }
  return [...ids];
}
