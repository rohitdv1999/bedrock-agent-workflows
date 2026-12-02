/**
 * Runtime configuration, read from the environment. Nothing is hard-coded to a
 * model: set BEDROCK_MODEL_ID to any Bedrock model that supports tool use in the
 * Converse API, for example `amazon.nova-pro-v1:0`.
 */
export interface AgentConfig {
  modelId: string;
  maxIterations: number;
  maxTokens: number;
  guardrail?: { id: string; version: string };
}

export function requireEnv(name: string, env: NodeJS.ProcessEnv = process.env): string {
  const value = env[name];
  if (!value) {
    throw new Error(`Missing required environment variable ${name}`);
  }
  return value;
}

function intFromEnv(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw === "") return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`Expected an integer between ${min} and ${max}, got "${raw}"`);
  }
  return n;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AgentConfig {
  const guardrailId = env.GUARDRAIL_ID;
  return {
    modelId: requireEnv("BEDROCK_MODEL_ID", env),
    maxIterations: intFromEnv(env.MAX_ITERATIONS, 8, 1, 25),
    maxTokens: intFromEnv(env.MAX_TOKENS, 1024, 64, 8192),
    guardrail: guardrailId ? { id: guardrailId, version: env.GUARDRAIL_VERSION ?? "DRAFT" } : undefined,
  };
}
