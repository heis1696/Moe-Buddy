import { exact, parseProjectContext, type ProjectContext } from './workbenchToolsShape';
import { TOOLS_ERROR_CODES, type ToolsErrorCode } from './workbenchToolsIpc';

export const ASSISTANT_IPC = 'prototype_workbench_assistant';
export const ASSISTANT_CHANNEL = 'moe-workbench-assistant-v1';
export const ASSISTANT_STATE_EVENT = 'prototype://workbench-assistant';
export type AssistantError = ToolsErrorCode | 'stale_catalog' | 'stale_binding' | 'unsupported_preset' | 'credential_unavailable' | 'transmission_denied' | 'run_unavailable' | 'resource_busy';
export type AssistantRunCode = 'provider_rejected' | 'transport_unknown' | 'source_changed' | 'cancelled_locally' | 'invalid_tool' | 'limit_reached' | 'start_failed' | 'editor_unavailable';
export type AssistantPreset = { id: string; label: string; protocol: string; endpoint: string; defaultModel: string; credentialAvailable: boolean; supported: boolean };
export type AssistantBinding = { context: ProjectContext; presetId: string; model: string; endpoint: string; catalogRevision: number; transmissionAllowed: boolean };
export type AssistantRun = { id: string; requestId: string; revision: number; source: ProjectContext | null; presetId: string; model: string; status: 'queued' | 'running' | 'waiting_tools' | 'succeeded' | 'failed' | 'cancelled' | 'unknown'; delivery: 'not_sent' | 'unconfirmed' | 'response_received'; resourceBusy: boolean; acknowledged: boolean; message: string | null; code: AssistantRunCode | null };
export type AssistantState = { revision: number; documentRevision: number; documentSession: string | null; context: ProjectContext | null; catalogRevision: number; presets: AssistantPreset[]; bindingRevision: number; binding: AssistantBinding | null; runs: AssistantRun[]; activeResources: number; exitBlocked: boolean };
export type AssistantCommand = { type: 'state' } | { type: 'authorize'; context: ProjectContext; catalogRevision: number; expectedBindingRevision: number; presetId: string; model: string } | { type: 'revoke'; context: ProjectContext; expectedBindingRevision: number } | { type: 'submit'; context: ProjectContext; catalogRevision: number; bindingRevision: number; requestId: string; prompt: string } | { type: 'cancel' | 'acknowledge'; runId: string; expectedRunRevision: number };
export type AssistantReply = { state: AssistantState; receipt: { operation: Exclude<AssistantCommand['type'], 'state'>; requestId: string | null; runId: string | null } | null };
export type AssistantResult = { ok: true; reply: AssistantReply } | { ok: false; code: AssistantError };
export interface AssistantIpcRequest { documentRevision: number | null; command: AssistantCommand }

const errors: readonly string[] = [...TOOLS_ERROR_CODES, 'stale_catalog', 'stale_binding', 'unsupported_preset', 'credential_unavailable', 'transmission_denied', 'run_unavailable', 'resource_busy'];
const runCodes: readonly string[] = ['provider_rejected', 'transport_unknown', 'source_changed', 'cancelled_locally', 'invalid_tool', 'limit_reached', 'start_failed', 'editor_unavailable'];
const id = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9:_-]{0,127}$/.test(value);
const pos = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const text = (value: unknown, max: number, multiline = false): value is string => typeof value === 'string' && [...value].length <= max && value.trim().length > 0 && !(multiline ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/ : /[\u0000-\u001f\u007f-\u009f]/).test(value);
const context = (value: unknown): boolean => parseProjectContext(value) !== null;
const nullableContext = (value: unknown): boolean => value === null || context(value);
const bool = (value: unknown): value is boolean => typeof value === 'boolean';

export function parseAssistantCommand(value: unknown): AssistantCommand | null {
  if (exact(value, ['type']) && value.type === 'state') return { type: 'state' };
  if (exact(value, ['type', 'context', 'catalogRevision', 'expectedBindingRevision', 'presetId', 'model']) && value.type === 'authorize' && pos(value.catalogRevision) && pos(value.expectedBindingRevision) && id(value.presetId) && text(value.model, 256)) {
    const parsed = parseProjectContext(value.context);
    return parsed && { type: 'authorize', context: parsed, catalogRevision: value.catalogRevision, expectedBindingRevision: value.expectedBindingRevision, presetId: value.presetId, model: value.model };
  }
  if (exact(value, ['type', 'context', 'expectedBindingRevision']) && value.type === 'revoke' && pos(value.expectedBindingRevision)) {
    const parsed = parseProjectContext(value.context);
    return parsed && { type: 'revoke', context: parsed, expectedBindingRevision: value.expectedBindingRevision };
  }
  if (exact(value, ['type', 'context', 'catalogRevision', 'bindingRevision', 'requestId', 'prompt']) && value.type === 'submit' && pos(value.catalogRevision) && pos(value.bindingRevision) && id(value.requestId) && text(value.prompt, 4096, true)) {
    const parsed = parseProjectContext(value.context);
    return parsed && { type: 'submit', context: parsed, catalogRevision: value.catalogRevision, bindingRevision: value.bindingRevision, requestId: value.requestId, prompt: value.prompt };
  }
  if (exact(value, ['type', 'runId', 'expectedRunRevision']) && (value.type === 'cancel' || value.type === 'acknowledge') && id(value.runId) && pos(value.expectedRunRevision)) return { type: value.type, runId: value.runId, expectedRunRevision: value.expectedRunRevision };
  return null;
}

/** Exact Tauri invoke envelope: the parent injects the W2b document revision. */
export function parseAssistantIpcRequest(value: unknown): AssistantIpcRequest | null {
  if (!exact(value, ['documentRevision', 'command']) || !(value.documentRevision === null || pos(value.documentRevision))) return null;
  const command = parseAssistantCommand(value.command);
  if (command === null || (command.type !== 'state' && value.documentRevision === null)) return null;
  return { documentRevision: value.documentRevision, command };
}

function isPreset(value: unknown): value is AssistantPreset {
  return exact(value, ['id', 'label', 'protocol', 'endpoint', 'defaultModel', 'credentialAvailable', 'supported']) && id(value.id) && text(value.label, 256) && text(value.protocol, 64) && text(value.endpoint, 2048) && text(value.defaultModel, 256) && bool(value.credentialAvailable) && bool(value.supported);
}
function isBinding(value: unknown): value is AssistantBinding {
  return exact(value, ['context', 'presetId', 'model', 'endpoint', 'catalogRevision', 'transmissionAllowed']) && context(value.context) && id(value.presetId) && text(value.model, 256) && text(value.endpoint, 2048) && pos(value.catalogRevision) && bool(value.transmissionAllowed);
}
function isRun(value: unknown): value is AssistantRun {
  return exact(value, ['id', 'requestId', 'revision', 'source', 'presetId', 'model', 'status', 'delivery', 'resourceBusy', 'acknowledged', 'message', 'code']) && id(value.id) && id(value.requestId) && pos(value.revision) && nullableContext(value.source) && id(value.presetId) && text(value.model, 256) && typeof value.status === 'string' && ['queued', 'running', 'waiting_tools', 'succeeded', 'failed', 'cancelled', 'unknown'].includes(value.status) && typeof value.delivery === 'string' && ['not_sent', 'unconfirmed', 'response_received'].includes(value.delivery) && bool(value.resourceBusy) && bool(value.acknowledged) && (value.message === null || text(value.message, 8000, true)) && (value.code === null || (typeof value.code === 'string' && runCodes.includes(value.code)));
}
export function parseAssistantState(value: unknown): AssistantState | null {
  if (!exact(value, ['revision', 'documentRevision', 'documentSession', 'context', 'catalogRevision', 'presets', 'bindingRevision', 'binding', 'runs', 'activeResources', 'exitBlocked']) || !pos(value.revision) || !pos(value.documentRevision) || !(value.documentSession === null || text(value.documentSession, 256)) || !nullableContext(value.context) || !pos(value.catalogRevision) || !pos(value.bindingRevision) || !(value.binding === null || isBinding(value.binding)) || !Array.isArray(value.presets) || value.presets.length > 32 || !value.presets.every(isPreset) || !Array.isArray(value.runs) || value.runs.length > 64 || !value.runs.every(isRun) || typeof value.activeResources !== 'number' || !Number.isSafeInteger(value.activeResources) || value.activeResources < 0 || value.activeResources > 4 || !bool(value.exitBlocked)) return null;
  return { revision: value.revision, documentRevision: value.documentRevision, documentSession: value.documentSession, context: value.context === null ? null : parseProjectContext(value.context), catalogRevision: value.catalogRevision, presets: value.presets, bindingRevision: value.bindingRevision, binding: value.binding, runs: value.runs, activeResources: value.activeResources, exitBlocked: value.exitBlocked };
}
export function parseAssistantResult(value: unknown, command: AssistantCommand): AssistantResult | null {
  if (exact(value, ['ok', 'code']) && value.ok === false && typeof value.code === 'string' && errors.includes(value.code)) return { ok: false, code: value.code as AssistantError };
  if (!exact(value, ['ok', 'reply']) || value.ok !== true || !exact(value.reply, ['state', 'receipt'])) return null;
  const state = parseAssistantState(value.reply.state);
  if (!state) return null;
  const receipt = value.reply.receipt;
  if (command.type === 'state') return receipt === null ? { ok: true, reply: { state, receipt: null } } : null;
  if (!exact(receipt, ['operation', 'requestId', 'runId']) || receipt.operation !== command.type) return null;
  if (command.type === 'authorize' || command.type === 'revoke') {
    if (receipt.requestId !== null || receipt.runId !== null) return null;
    return { ok: true, reply: { state, receipt: { operation: command.type, requestId: null, runId: null } } };
  }
  if (command.type === 'submit') {
    if (receipt.requestId !== command.requestId || !id(receipt.runId) || !state.runs.some(run => run.id === receipt.runId && run.requestId === command.requestId)) return null;
    return { ok: true, reply: { state, receipt: { operation: 'submit', requestId: command.requestId, runId: receipt.runId } } };
  }
  if (receipt.requestId !== null || receipt.runId !== command.runId || !state.runs.some(run => run.id === command.runId)) return null;
  return { ok: true, reply: { state, receipt: { operation: command.type, requestId: null, runId: command.runId } } };
}
