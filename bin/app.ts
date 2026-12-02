#!/usr/bin/env node
import { App } from "aws-cdk-lib";
import { AgentStack } from "../lib/agent-stack";

const app = new App();

// Model id comes from context (-c modelId=...), then BEDROCK_MODEL_ID, then cdk.json.
// Example: amazon.nova-pro-v1:0. Make sure the model is enabled for your account and region.
const modelId = app.node.tryGetContext("modelId") ?? process.env.BEDROCK_MODEL_ID;
if (typeof modelId !== "string" || modelId.length === 0) {
  throw new Error("Set the Bedrock model id: cdk synth -c modelId=amazon.nova-pro-v1:0");
}
const maxIterations = Number(app.node.tryGetContext("maxIterations") ?? process.env.MAX_ITERATIONS ?? 8);
const knowledgeBaseId = app.node.tryGetContext("knowledgeBaseId") ?? process.env.KNOWLEDGE_BASE_ID;

new AgentStack(app, "BedrockAgentWorkflows", {
  modelId,
  maxIterations,
  knowledgeBaseId: typeof knowledgeBaseId === "string" && knowledgeBaseId ? knowledgeBaseId : undefined,
  tags: { project: "bedrock-agent-workflows" },
});
