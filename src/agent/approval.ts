/** Stable id for one approval request: execution name (correlation id) + tool call id. */
export function approvalIdFor(correlationId: string, toolUseId: string): string {
  return `${correlationId}__${toolUseId}`;
}

export const APPROVAL_ID_PATTERN = /^[A-Za-z0-9_.-]{1,200}$/;
export const APPROVAL_TTL_SECONDS = 60 * 60;
