export type LogLevel = "debug" | "info" | "warn" | "error";
export type LogSink = (line: string) => void;

const defaultSink: LogSink = (line) => {
  process.stdout.write(`${line}\n`);
};

let sink: LogSink = defaultSink;

/** Redirect log output (tests capture it, the demo silences it). */
export function setLogSink(next: LogSink): void {
  sink = next;
}

export function resetLogSink(): void {
  sink = defaultSink;
}

export function writeLine(line: string): void {
  sink(line);
}

export interface Logger {
  readonly correlationId: string | undefined;
  child(fields: Record<string, unknown>): Logger;
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
}

export function serializeError(err: unknown): Record<string, unknown> {
  if (err instanceof Error) {
    return { name: err.name, message: err.message };
  }
  return { message: String(err) };
}

/**
 * Structured JSON logger. Every line carries the service name and, once known,
 * the correlation id (the Step Functions execution name), so one request can be
 * followed across every Lambda with a single Logs Insights filter.
 */
export function createLogger(service: string, base: Record<string, unknown> = {}): Logger {
  const emit = (level: LogLevel, msg: string, fields?: Record<string, unknown>) => {
    sink(
      JSON.stringify({
        level,
        msg,
        ts: new Date().toISOString(),
        service,
        ...base,
        ...fields,
      }),
    );
  };
  return {
    correlationId: typeof base.correlationId === "string" ? base.correlationId : undefined,
    child: (fields) => createLogger(service, { ...base, ...fields }),
    debug: (msg, fields) => emit("debug", msg, fields),
    info: (msg, fields) => emit("info", msg, fields),
    warn: (msg, fields) => emit("warn", msg, fields),
    error: (msg, fields) => emit("error", msg, fields),
  };
}
