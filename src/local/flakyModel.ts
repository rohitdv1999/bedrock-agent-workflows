import type { ConverseCommandInput } from "@aws-sdk/client-bedrock-runtime";
import type { ConverseResult, ModelClient } from "../agent/types";
import { NamedError } from "../lib/errors";

/** Wraps a model and throws ThrottlingException on the first `failures` calls. */
export class FlakyModel implements ModelClient {
  calls = 0;

  constructor(
    private readonly inner: ModelClient,
    private readonly failures: number,
  ) {}

  async converse(input: ConverseCommandInput): Promise<ConverseResult> {
    this.calls += 1;
    if (this.calls <= this.failures) {
      throw new NamedError("ThrottlingException", "Too many requests, please wait before trying again.");
    }
    return this.inner.converse(input);
  }
}
