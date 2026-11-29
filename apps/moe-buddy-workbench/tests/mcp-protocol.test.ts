// MCP 控制协议回归：11 字段状态、口令不进入状态、按命令语义核对回执与会话 envelope。
import { describe, expect, it } from "vitest";

import {
    MCP_CHANNEL,
    isMcpCommand,
    makeMcpRequest,
    parseMcpIncoming,
    parseMcpResult,
    parseMcpState,
    type McpConnection,
    type McpState,
} from "../src/workbench/mcp-protocol";

const CONTEXT = { projectId: "wp-1", openGeneration: 1, graphVersion: 3 } as const;
const SESSION = "sess-mcp";

export function mcpState(overrides: Partial<McpState> = {}): McpState {
    return {
        revision: 1,
        controlRevision: 1,
        documentRevision: 2,
        documentSession: SESSION,
        context: CONTEXT,
        enabled: false,
        serverId: null,
        endpoint: null,
        clientConnected: false,
        activeResources: 0,
        exitBlocked: false,
        ...overrides,
    };
}
export function mcpConnection(overrides: Partial<McpConnection> = {}): McpConnection {
    return {
        serverId: "srv-1", endpoint: "127.0.0.1:39201", token: "a".repeat(64),
        protocolVersion: "2025-03-26", ...overrides,
    };
}

describe("mcp state parsing", () => {
    it("accepts exactly the eleven projected fields", () => {
        expect(parseMcpState(mcpState())?.context).toEqual(CONTEXT);
        expect(parseMcpState(mcpState({ enabled: true, serverId: "srv-1", endpoint: "127.0.0.1:1" }))?.enabled).toBe(true);
    });

    it("rejects token-bearing or unknown state fields and bad bounds", () => {
        expect(parseMcpState({ ...mcpState(), token: "secret" })).toBeNull();
        expect(parseMcpState({ ...mcpState(), activeResources: 5 })).toBeNull();
        expect(parseMcpState(mcpState({ controlRevision: 0 }))).toBeNull();
        expect(parseMcpState(mcpState({ documentSession: undefined as never }))).toBeNull();
        expect(parseMcpState(mcpState({ endpoint: " " }))).toBeNull();
    });
});

describe("mcp reply semantics", () => {
    it("requires receipt null for state and connection reads", () => {
        const stateReply = { ok: true, reply: { state: mcpState(), receipt: null, connection: null } };
        expect(parseMcpResult(stateReply, { type: "state" })?.ok).toBe(true);
        expect(parseMcpResult({ ok: true, reply: { ...stateReply.reply, receipt: { operation: "start", serverId: "srv-1" } } }, { type: "state" })).toBeNull();
        expect(parseMcpResult({ ok: true, reply: { ...stateReply.reply, connection: mcpConnection() } }, { type: "state" })).toBeNull();
        const enabled = mcpState({ enabled: true, serverId: "srv-1", endpoint: "127.0.0.1:39201" });
        expect(parseMcpResult({ ok: true, reply: { state: enabled, receipt: null, connection: mcpConnection() } }, { type: "connection" })?.ok).toBe(true);
    });

    it("matches start/stop receipts to the command and server", () => {
        const started = mcpState({ enabled: true, serverId: "srv-1", endpoint: "127.0.0.1:39201", controlRevision: 2, revision: 2 });
        const startReply = { ok: true, reply: { state: started, receipt: { operation: "start", serverId: "srv-1" }, connection: mcpConnection() } };
        expect(parseMcpResult(startReply, { type: "start", context: CONTEXT, expectedControlRevision: 1 })?.ok).toBe(true);
        expect(parseMcpResult({ ok: true, reply: { ...startReply.reply, receipt: { operation: "stop", serverId: "srv-1" } } }, { type: "start", context: CONTEXT, expectedControlRevision: 1 })).toBeNull();
        expect(parseMcpResult({ ok: true, reply: { ...startReply.reply, receipt: { operation: "start", serverId: null } } }, { type: "start", context: CONTEXT, expectedControlRevision: 1 })).toBeNull();
        expect(parseMcpResult({ ok: true, reply: { ...startReply.reply, receipt: { operation: "start", serverId: "srv-2" } } }, { type: "start", context: CONTEXT, expectedControlRevision: 1 })).toBeNull();

        const stopped = mcpState({ enabled: false, serverId: null, endpoint: null, controlRevision: 3, revision: 3 });
        const stopReply = { ok: true, reply: { state: stopped, receipt: { operation: "stop", serverId: "srv-1" }, connection: null } };
        expect(parseMcpResult(stopReply, { type: "stop", expectedControlRevision: 2 })?.ok).toBe(true);
        expect(parseMcpResult({ ok: true, reply: { ...stopReply.reply, connection: mcpConnection() } }, { type: "stop", expectedControlRevision: 2 })).toBeNull();
        expect(parseMcpResult({ ok: true, reply: { ...stopReply.reply, receipt: { operation: "start", serverId: "srv-1" } } }, { type: "stop", expectedControlRevision: 2 })).toBeNull();
    });

    it("only accepts frozen error codes and exact envelopes", () => {
        expect(parseMcpResult({ ok: false, code: "stale_control" }, { type: "state" })).toEqual({ ok: false, code: "stale_control" });
        expect(parseMcpResult({ ok: false, code: "raw_tcp_error" }, { type: "state" })).toBeNull();
        expect(parseMcpResult({ ok: false, code: "start_failed", extra: true }, { type: "state" })).toBeNull();

        const stateMessage = { channel: MCP_CHANNEL, type: "state", session: SESSION, state: mcpState() };
        expect(parseMcpIncoming(stateMessage)?.type).toBe("state");
        expect(parseMcpIncoming({ ...stateMessage, session: "" })).toBeNull();
        expect(parseMcpIncoming({ ...stateMessage, state: { ...mcpState(), token: "x" } })).toBeNull();
        expect(parseMcpIncoming({ channel: MCP_CHANNEL, type: "reply", session: SESSION, id: 1, result: { ok: true, reply: { state: mcpState(), receipt: null, connection: null } } })?.type).toBe("reply");
        expect(parseMcpIncoming({ channel: MCP_CHANNEL, type: "reply", session: SESSION, id: 1, result: { ok: true, reply: { state: mcpState(), receipt: null } } })).toBeNull();
    });
});

describe("mcp commands", () => {
    it("requires CAS revision and a context for start", () => {
        expect(isMcpCommand({ type: "state" })).toBe(true);
        expect(isMcpCommand({ type: "connection" })).toBe(true);
        expect(isMcpCommand({ type: "start", context: CONTEXT, expectedControlRevision: 1 })).toBe(true);
        expect(isMcpCommand({ type: "start", context: CONTEXT })).toBe(false);
        expect(isMcpCommand({ type: "stop", expectedControlRevision: 1 })).toBe(true);
        expect(isMcpCommand({ type: "stop", expectedControlRevision: 0 })).toBe(false);
        expect(isMcpCommand({ type: "start", context: CONTEXT, expectedControlRevision: 1, token: "x" })).toBe(false);
        expect(makeMcpRequest(SESSION, 3, { type: "connection" })).toEqual({
            channel: MCP_CHANNEL, type: "request", session: SESSION, id: 3, command: { type: "connection" },
        });
    });
});
