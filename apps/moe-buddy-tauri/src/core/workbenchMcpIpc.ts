import { exact, parseProjectContext, type ProjectContext } from './workbenchToolsShape';
import { TOOLS_ERROR_CODES, type ToolsErrorCode } from './workbenchToolsIpc';

export const MCP_IPC = 'prototype_workbench_mcp';
export const MCP_CHANNEL = 'moe-workbench-mcp-v1';
export const MCP_STATE_EVENT = 'prototype://workbench-mcp';
export type McpError = ToolsErrorCode | 'stale_control' | 'server_unavailable' | 'resource_busy' | 'start_failed';
export type McpState = { revision: number; controlRevision: number; documentRevision: number; documentSession: string | null; context: ProjectContext | null; enabled: boolean; serverId: string | null; endpoint: string | null; clientConnected: boolean; activeResources: number; exitBlocked: boolean };
export type McpCommand = { type: 'state' } | { type: 'start'; context: ProjectContext; expectedControlRevision: number } | { type: 'stop'; expectedControlRevision: number } | { type: 'connection' };
export type McpConnection = { serverId: string; endpoint: string; token: string; protocolVersion: '2025-03-26' };
export type McpReply = { state: McpState; receipt: { operation: 'start' | 'stop'; serverId: string | null } | null; connection: McpConnection | null };
export type McpResult = { ok: true; reply: McpReply } | { ok: false; code: McpError };
export interface McpIpcRequest { documentRevision: number | null; command: McpCommand }

const errors: readonly string[] = [...TOOLS_ERROR_CODES, 'stale_control', 'server_unavailable', 'resource_busy', 'start_failed'];
const id = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9:_-]{0,127}$/.test(value);
const pos = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const text = (value: unknown, max: number): value is string => typeof value === 'string' && [...value].length <= max && value.trim().length > 0 && !/[\u0000-\u001f\u007f-\u009f]/.test(value);
const bool = (value: unknown): value is boolean => typeof value === 'boolean';

export function parseMcpCommand(value: unknown): McpCommand | null {
  if (exact(value, ['type']) && (value.type === 'state' || value.type === 'connection')) return { type: value.type };
  if (exact(value, ['type', 'expectedControlRevision']) && value.type === 'stop' && pos(value.expectedControlRevision)) return { type: 'stop', expectedControlRevision: value.expectedControlRevision };
  if (exact(value, ['type', 'context', 'expectedControlRevision']) && value.type === 'start' && pos(value.expectedControlRevision)) {
    const context = parseProjectContext(value.context);
    return context && { type: 'start', context, expectedControlRevision: value.expectedControlRevision };
  }
  return null;
}

/** Exact Tauri invoke envelope: the parent injects the W2b document revision. */
export function parseMcpIpcRequest(value: unknown): McpIpcRequest | null {
  if (!exact(value, ['documentRevision', 'command']) || !(value.documentRevision === null || pos(value.documentRevision))) return null;
  const command = parseMcpCommand(value.command);
  if (command === null || (command.type !== 'state' && value.documentRevision === null)) return null;
  return { documentRevision: value.documentRevision, command };
}
export function parseMcpState(value: unknown): McpState | null {
  if (!exact(value, ['revision', 'controlRevision', 'documentRevision', 'documentSession', 'context', 'enabled', 'serverId', 'endpoint', 'clientConnected', 'activeResources', 'exitBlocked']) || !pos(value.revision) || !pos(value.controlRevision) || !pos(value.documentRevision) || !(value.documentSession === null || text(value.documentSession, 256)) || !(value.context === null || parseProjectContext(value.context)) || !bool(value.enabled) || !(value.serverId === null || id(value.serverId)) || !(value.endpoint === null || text(value.endpoint, 2048)) || !bool(value.clientConnected) || typeof value.activeResources !== 'number' || !Number.isSafeInteger(value.activeResources) || value.activeResources < 0 || value.activeResources > 4 || !bool(value.exitBlocked)) return null;
  return { revision: value.revision, controlRevision: value.controlRevision, documentRevision: value.documentRevision, documentSession: value.documentSession, context: value.context === null ? null : parseProjectContext(value.context), enabled: value.enabled, serverId: value.serverId, endpoint: value.endpoint, clientConnected: value.clientConnected, activeResources: value.activeResources, exitBlocked: value.exitBlocked };
}
function parseConnection(value: unknown): McpConnection | null {
  if (!exact(value, ['serverId', 'endpoint', 'token', 'protocolVersion']) || !id(value.serverId) || !text(value.endpoint, 2048) || !text(value.token, 512) || value.protocolVersion !== '2025-03-26') return null;
  return { serverId: value.serverId, endpoint: value.endpoint, token: value.token, protocolVersion: value.protocolVersion };
}
export function parseMcpResult(value: unknown, command: McpCommand): McpResult | null {
  if (exact(value, ['ok', 'code']) && value.ok === false && typeof value.code === 'string' && errors.includes(value.code)) return { ok: false, code: value.code as McpError };
  if (!exact(value, ['ok', 'reply']) || value.ok !== true || !exact(value.reply, ['state', 'receipt', 'connection'])) return null;
  const state = parseMcpState(value.reply.state);
  if (!state) return null;
  const receipt = value.reply.receipt;
  const rawConnection = value.reply.connection;
  const connection = rawConnection === null ? null : parseConnection(rawConnection);
  if (rawConnection !== null && !connection) return null;
  if (connection && (connection.serverId !== state.serverId || connection.endpoint !== state.endpoint)) return null;
  if (command.type === 'state' || command.type === 'connection') {
    if (receipt !== null || (command.type === 'state' && connection !== null)) return null;
    return { ok: true, reply: { state, receipt: null, connection } };
  }
  if (!exact(receipt, ['operation', 'serverId']) || receipt.operation !== command.type || !(receipt.serverId === null || id(receipt.serverId))) return null;
  if (command.type === 'stop') {
    if (connection !== null) return null;
    return { ok: true, reply: { state, receipt: { operation: 'stop', serverId: receipt.serverId }, connection: null } };
  }
  if (receipt.serverId === null || receipt.serverId !== state.serverId || (connection && connection.serverId !== receipt.serverId)) return null;
  return { ok: true, reply: { state, receipt: { operation: 'start', serverId: receipt.serverId }, connection } };
}
