// MCP 控制桥交错回归：controlRevision CAS、默认关闭、口令按需读取与清缓存、
// 未知开关不重发、迟到回包与协议失配封闭。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
    MCP_CHANNEL,
    type McpCommand,
    type McpConnection,
    type McpReply,
    type McpState,
} from "../src/workbench/mcp-protocol";

vi.mock("../src/workbench/desktop-glue", () => ({
    getDesktopController: () => ({ getStatus: () => ({ session: "sess-mcp" }), subscribe: () => () => {} }),
}));

const { McpBridgeController, setupMcpBridge, getMcpController } = await import("../src/workbench/mcp-bridge");

const SESSION = "sess-mcp";
const CONTEXT = { projectId: "wp-1", openGeneration: 1, graphVersion: 3 };
const ORIGIN = "http://localhost";

function state(overrides: Partial<McpState> = {}): McpState {
    return {
        revision: 1, controlRevision: 1, documentRevision: 2, documentSession: SESSION, context: CONTEXT,
        enabled: false, serverId: null, endpoint: null, clientConnected: false, activeResources: 0, exitBlocked: false,
        ...overrides,
    };
}
function connection(overrides: Partial<McpConnection> = {}): McpConnection {
    return { serverId: "srv-1", endpoint: "127.0.0.1:39201", token: "a".repeat(64), protocolVersion: "2025-03-26", ...overrides };
}
const enabledState = (controlRevision = 2) => state({ revision: 2, controlRevision, enabled: true, serverId: "srv-1", endpoint: "127.0.0.1:39201" });
const disabledState = (controlRevision = 3) => state({ revision: 3, controlRevision });

function ok(reply: McpReply) { return { ok: true, reply }; }

describe("mcp bridge controller", () => {
    let currentSession: string | null;
    let host: McpState;
    let sent: Array<{ id: number; command: McpCommand }>;
    let controller: InstanceType<typeof McpBridgeController>;
    let commandScript: (command: McpCommand) => unknown | undefined;

    function sendReply(id: number, result: unknown, session = currentSession) {
        controller.handleMessage({ channel: MCP_CHANNEL, type: "reply", session, id, result });
    }
    function pushState(next: McpState, session = currentSession) {
        controller.handleMessage({ channel: MCP_CHANNEL, type: "state", session, state: next });
    }
    function commands(type: McpCommand["type"]) { return sent.filter((entry) => entry.command.type === type); }
    function lastCommand(type: McpCommand["type"]) {
        return commands(type).at(-1)?.command as Extract<McpCommand, { type: typeof type }>;
    }

    beforeEach(() => {
        currentSession = SESSION;
        host = state();
        sent = [];
        commandScript = (command) => command.type === "state" ? ok({ state: host, receipt: null, connection: null }) : undefined;
        const parent = {
            postMessage: (message: { id: number; command: McpCommand }) => {
                sent.push({ id: message.id, command: message.command });
                const scripted = commandScript(message.command);
                if (scripted !== undefined) queueMicrotask(() => sendReply(message.id, scripted));
            },
        } as unknown as Window;
        controller = new McpBridgeController(parent, ORIGIN, { currentSession: () => currentSession }, { timeoutMs: 1000 });
    });
    afterEach(() => { controller.dispose(); });

    it("rejects foreign sessions, document mismatches and same-revision conflicts", async () => {
        pushState(state({ revision: 2 }));
        expect(controller.getStatus().connected).toBe(true);
        pushState(state({ revision: 3 }), "sess-other");
        pushState(state({ revision: 2, clientConnected: true }));
        expect(controller.getStatus().connected).toBe(false);
        expect(controller.getStatus().state).toBeNull();
    });

    it("starts with the current context and control CAS, then hides the token until details open", async () => {
        commandScript = (command) => {
            if (command.type === "state") return ok({ state: host, receipt: null, connection: null });
            if (command.type !== "start") return undefined;
            host = enabledState();
            return ok({ state: host, receipt: { operation: "start", serverId: "srv-1" }, connection: connection() });
        };
        await controller.refreshState();
        expect(await controller.startServer()).toBe(true);
        const start = lastCommand("start");
        expect(start.context).toEqual(CONTEXT);
        expect(start.expectedControlRevision).toBe(1);
        expect(controller.getStatus().state?.enabled).toBe(true);
        // 状态与常驻状态均不显示口令。
        expect(controller.getStatus().connection).toBeNull();
        expect(controller.getStatus().detailsOpen).toBe(false);
        expect(JSON.stringify(controller.getStatus().state)).not.toContain("aaaa");
    });

    it("reads connection details only on demand and clears them when hidden", async () => {
        commandScript = (command) => {
            if (command.type === "state") return ok({ state: host, receipt: null, connection: null });
            if (command.type === "start") { host = enabledState(); return ok({ state: host, receipt: { operation: "start", serverId: "srv-1" }, connection: connection() }); }
            if (command.type === "connection") return ok({ state: host, receipt: null, connection: connection() });
            return undefined;
        };
        await controller.refreshState();
        await controller.startServer();
        expect(await controller.openDetails()).toBe(true);
        expect(controller.getStatus().detailsOpen).toBe(true);
        expect(controller.getStatus().connection?.token).toBe("a".repeat(64));
        controller.hideDetails();
        expect(controller.getStatus().connection).toBeNull();
        controller.dispose();
    });

    it("clears the cached token on stop and on state pushes that disable the service", async () => {
        commandScript = (command) => {
            if (command.type === "state") return ok({ state: host, receipt: null, connection: null });
            if (command.type === "start") { host = enabledState(); return ok({ state: host, receipt: { operation: "start", serverId: "srv-1" }, connection: connection() }); }
            if (command.type === "connection") return ok({ state: host, receipt: null, connection: connection() });
            if (command.type === "stop") { host = disabledState(); return ok({ state: host, receipt: { operation: "stop", serverId: "srv-1" }, connection: null }); }
            return undefined;
        };
        await controller.refreshState();
        await controller.startServer();
        await controller.openDetails();
        expect(controller.getStatus().connection).not.toBeNull();
        expect(await controller.stopServer()).toBe(true);
        expect(controller.getStatus().connection).toBeNull();
        expect(controller.getStatus().state?.enabled).toBe(false);

        // 重新开启并打开详情后，状态推送变为关闭即清空口令。
        host = { ...enabledState(4), revision: 4 };
        pushState(host);
        expect(await controller.openDetails()).toBe(true);
        expect(controller.getStatus().connection).not.toBeNull();
        host = { ...disabledState(5), revision: 5 };
        pushState(host);
        expect(controller.getStatus().connection).toBeNull();
        expect(controller.getStatus().detailsOpen).toBe(false);
    });

    it("keeps an unknown start pending, never auto-resends, and clears it only on a fresh state read", async () => {
        commandScript = (command) => {
            if (command.type === "state") return ok({ state: host, receipt: null, connection: null });
            if (command.type === "start") return { ok: false, code: "unknown_result" };
            return undefined;
        };
        await controller.refreshState();
        expect(await controller.startServer()).toBe(false);
        expect(commands("start")).toHaveLength(1);
        expect(controller.getStatus().controlUnknown?.operation).toBe("start");
        // 未知期间再次开关被阻止，不自动重发。
        expect(await controller.startServer()).toBe(false);
        expect(commands("start")).toHaveLength(1);
        // 读取状态后解除未知，允许用户明确重试。
        host = enabledState();
        await controller.refreshState();
        expect(controller.getStatus().controlUnknown).toBeNull();
        expect(controller.getStatus().state?.enabled).toBe(true);
    });

    it("requires a context and a disabled service; other exit-blocking work does not prevent start", async () => {
        host = state({ context: null });
        await controller.refreshState();
        expect(await controller.startServer()).toBe(false);
        commandScript = (command) => {
            if (command.type === "state") return ok({ state: host, receipt: null, connection: null });
            if (command.type !== "start") return undefined;
            host = { ...enabledState(), revision: 3 };
            return ok({ state: host, receipt: { operation: "start", serverId: "srv-1" }, connection: connection() });
        };
        host = state({ revision: 2, exitBlocked: true, context: CONTEXT });
        pushState(host);
        expect(await controller.startServer()).toBe(true);
        expect(lastCommand("start").context).toEqual(CONTEXT);
        expect(controller.getStatus().state?.enabled).toBe(true);
        expect(await controller.startServer()).toBe(false);
        expect(commands("start")).toHaveLength(1);
    });

    it("fails closed when the start receipt or connection does not match the state", async () => {
        commandScript = (command) => {
            if (command.type === "state") return ok({ state: host, receipt: null, connection: null });
            if (command.type !== "start") return undefined;
            host = enabledState(1);
            return ok({ state: host, receipt: { operation: "start", serverId: "srv-1" }, connection: connection() });
        };
        await controller.refreshState();
        expect(await controller.startServer()).toBe(false);
        expect(controller.getStatus().connected).toBe(false);

        // 连接读取返回的口令必须与当前服务一致。
        host = { ...enabledState(2), revision: 2 };
        pushState(host);
        commandScript = (command) => command.type === "state"
            ? ok({ state: host, receipt: null, connection: null })
            : ok({ state: host, receipt: null, connection: connection({ serverId: "srv-other" }) });
        expect(await controller.openDetails()).toBe(false);
        expect(controller.getStatus().detailsOpen).toBe(false);
        expect(controller.getStatus().connection).toBeNull();
    });

    it("ignores late replies after the document session changed and drops the token", async () => {
        commandScript = (command) => {
            if (command.type === "state") return ok({ state: host, receipt: null, connection: null });
            if (command.type === "start") return undefined;
            return undefined;
        };
        await controller.refreshState();
        const pending = controller.startServer();
        const startId = commands("start")[0].id;
        currentSession = "sess-new-page";
        sendReply(startId, ok({ state: enabledState(), receipt: { operation: "start", serverId: "srv-1" }, connection: connection() }), "sess-new-page");
        expect(await pending).toBe(false);
        expect(controller.getStatus().connected).toBe(false);
        expect(controller.getStatus().state).toBeNull();
        expect(controller.getStatus().connection).toBeNull();
    });

    it("installs only a real parent, same-origin listener and ignores forged sources", async () => {
        const handlers = new Map<string, (event: Record<string, unknown>) => void>();
        const parent = {
            postMessage: (message: { id: number; command: McpCommand }) => {
                sent.push({ id: message.id, command: message.command });
                queueMicrotask(() => handlers.get("message")?.({
                    source: parent, origin: ORIGIN,
                    data: { channel: MCP_CHANNEL, type: "state", session: SESSION, state: state({ revision: 2 }) },
                }));
            },
        };
        vi.stubGlobal("window", {
            parent,
            location: { origin: ORIGIN },
            addEventListener: (name: string, listener: (event: Record<string, unknown>) => void) => handlers.set(name, listener),
            removeEventListener: (name: string) => handlers.delete(name),
        });
        try {
            setupMcpBridge();
            await new Promise((resolve) => setTimeout(resolve, 0));
            const live = getMcpController();
            expect(live).not.toBeNull();
            expect(live?.getStatus().state?.revision).toBe(2);
            const forged = { channel: MCP_CHANNEL, type: "state", session: SESSION, state: state({ revision: 5 }) };
            handlers.get("message")?.({ source: parent, origin: "http://evil.test", data: forged });
            expect(live?.getStatus().state?.revision).toBe(2);
            handlers.get("message")?.({ source: {}, origin: ORIGIN, data: forged });
            expect(live?.getStatus().state?.revision).toBe(2);
            handlers.get("message")?.({
                source: parent, origin: ORIGIN,
                data: { channel: MCP_CHANNEL, type: "state", session: SESSION, state: state({ revision: 5 }) },
            });
            expect(live?.getStatus().state?.revision).toBe(5);
        } finally {
            handlers.get("pagehide")?.({});
            vi.unstubAllGlobals();
        }
        expect(getMcpController()).toBeNull();
    });

    it("keeps an unknown stop pending until a state read proves the current state", async () => {
        commandScript = (command) => {
            if (command.type === "state") return ok({ state: host, receipt: null, connection: null });
            if (command.type === "start") { host = enabledState(); return ok({ state: host, receipt: { operation: "start", serverId: "srv-1" }, connection: connection() }); }
            if (command.type === "stop") return { ok: false, code: "request_timeout" };
            return undefined;
        };
        await controller.refreshState();
        await controller.startServer();
        expect(await controller.stopServer()).toBe(false);
        expect(controller.getStatus().controlUnknown?.operation).toBe("stop");
        expect(await controller.stopServer()).toBe(false);
        expect(commands("stop")).toHaveLength(1);
        host = disabledState();
        await controller.refreshState();
        expect(controller.getStatus().controlUnknown).toBeNull();
        expect(controller.getStatus().state?.enabled).toBe(false);
    });
});
