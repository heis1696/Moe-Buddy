export const WORKBENCH_TOOLS_EVENT = 'prototype://workbench-tools';

export function parseToolsInvalidation(value: unknown): { revision: number } | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).length !== 1 || !Object.prototype.hasOwnProperty.call(record, 'revision')) return null;
  if (typeof record.revision !== 'number' || !Number.isSafeInteger(record.revision) || record.revision < 1) return null;
  return { revision: record.revision };
}
