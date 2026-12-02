import { writeLine } from "./logger";

export const METRICS_NAMESPACE = "BedrockAgentWorkflows";

export type MetricUnit = "Milliseconds" | "Count" | "None";

export interface MetricValue {
  value: number;
  unit: MetricUnit;
}

/**
 * Emit CloudWatch metrics through the Embedded Metric Format: one JSON line on
 * stdout, no PutMetricData call, no extra IAM permission. CloudWatch extracts
 * the metrics from the log line asynchronously.
 */
export function emitMetrics(
  dimensions: Record<string, string>,
  metrics: Record<string, MetricValue>,
  properties: Record<string, unknown> = {},
  now: () => number = Date.now,
): void {
  const record = {
    _aws: {
      Timestamp: now(),
      CloudWatchMetrics: [
        {
          Namespace: METRICS_NAMESPACE,
          Dimensions: [Object.keys(dimensions)],
          Metrics: Object.entries(metrics).map(([Name, m]) => ({ Name, Unit: m.unit })),
        },
      ],
    },
    ...dimensions,
    ...Object.fromEntries(Object.entries(metrics).map(([name, m]) => [name, m.value])),
    ...properties,
  };
  writeLine(JSON.stringify(record));
}
