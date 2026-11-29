// 画布装配：复用上游 InfiniteCanvas / ConnectionPath / CanvasNode，接上选择框、拖动、连线与右键操作。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FileText, Image as ImageIcon, Trash2, Copy, Link2Off, Video, Workflow } from "lucide-react";

import { InfiniteCanvas } from "@/components/canvas/infinite-canvas";
import { ActiveConnectionPath, ConnectionPath } from "@/components/canvas/canvas-connections";
import { CanvasNode } from "@/components/canvas/canvas-node";
import { getConnectionTargetAnchor } from "@/lib/canvas/canvas-node-geometry";
import { canvasThemes } from "@/lib/canvas-theme";
import { CanvasNodeType, type CanvasNodeData, type ConnectionHandle, type Position, type SelectionBox } from "@/types/canvas";
import { useThemeStore } from "@/stores/use-theme-store";
import { buildMediaNode } from "./node-actions";
import { IMAGE_ACCEPT, VIDEO_ACCEPT, importLocalMedia, WorkbenchMediaError } from "./media";
import { RULE_NODE_TYPE } from "./rule-node";
import { RuleNodeCard } from "./rule-node-view";
import { useWorkbenchStore } from "./workbench-store";
import { ContextMenu, type MenuItem } from "./context-menu";

const CONNECTION_HIT_PADDING = 28;
const CONNECTION_HANDLE_RADIUS = 26;

function renderWorkbenchNodeContent(node: CanvasNodeData) {
    return node.type === RULE_NODE_TYPE ? <RuleNodeCard node={node} /> : null;
}

type CanvasContextMenu =
    | { kind: "background"; x: number; y: number; world: Position }
    | { kind: "node"; x: number; y: number; nodeId: string }
    | { kind: "connection"; x: number; y: number; connectionId: string };

type DragState = {
    isDragging: boolean;
    hasMoved: boolean;
    startX: number;
    startY: number;
    originPositions: Map<string, Position>;
};

export function WorkbenchCanvas({ hostRef }: { hostRef: React.RefObject<HTMLDivElement | null> }) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const nodes = useWorkbenchStore((state) => state.nodes);
    const connections = useWorkbenchStore((state) => state.connections);
    const viewport = useWorkbenchStore((state) => state.viewport);
    const backgroundMode = useWorkbenchStore((state) => state.backgroundMode);
    const selectedNodeIds = useWorkbenchStore((state) => state.selectedNodeIds);
    const selectedConnectionId = useWorkbenchStore((state) => state.selectedConnectionId);
    const setViewport = useWorkbenchStore((state) => state.setViewport);
    const [selectionBox, setSelectionBox] = useState<SelectionBox | null>(null);
    const [connecting, setConnecting] = useState<ConnectionHandle | null>(null);
    const [connectionTargetNodeId, setConnectionTargetNodeId] = useState<string | null>(null);
    const [mouseWorld, setMouseWorld] = useState<Position>({ x: 0, y: 0 });
    const [menu, setMenu] = useState<CanvasContextMenu | null>(null);
    const imageInputRef = useRef<HTMLInputElement>(null);
    const videoInputRef = useRef<HTMLInputElement>(null);
    const pendingMediaWorld = useRef<Position>({ x: 0, y: 0 });
    const selectionBoxRef = useRef<SelectionBox | null>(null);
    const connectingRef = useRef<ConnectionHandle | null>(null);
    const dragRef = useRef<DragState>({ isDragging: false, hasMoved: false, startX: 0, startY: 0, originPositions: new Map() });
    const rafRef = useRef<number | null>(null);

    const screenToCanvas = useCallback((clientX: number, clientY: number): Position => {
        const rect = hostRef.current?.getBoundingClientRect();
        const current = useWorkbenchStore.getState().viewport;
        return {
            x: (clientX - (rect?.left || 0) - current.x) / current.k,
            y: (clientY - (rect?.top || 0) - current.y) / current.k,
        };
    }, [hostRef]);

    const nodeById = useMemo(() => new Map(nodes.map((node) => [node.id, node])), [nodes]);

    // ---- 选择框 ----
    const handleCanvasMouseDown = useCallback(
        (event: React.PointerEvent<HTMLDivElement>) => {
            setMenu(null);
            if (event.button !== 0) return;
            const world = screenToCanvas(event.clientX, event.clientY);
            const additive = event.shiftKey;
            const next: SelectionBox = {
                startWorldX: world.x,
                startWorldY: world.y,
                currentWorldX: world.x,
                currentWorldY: world.y,
                additive,
                initialSelectedNodeIds: additive ? [...useWorkbenchStore.getState().selectedNodeIds] : [],
            };
            selectionBoxRef.current = next;
            setSelectionBox(next);
            if (!additive) useWorkbenchStore.getState().clearSelection();
        },
        [screenToCanvas],
    );

    // ---- 连线起点 ----
    const handleConnectStart = useCallback((event: React.MouseEvent, nodeId: string, handleType: "source" | "target") => {
        event.stopPropagation();
        event.preventDefault();
        const handle: ConnectionHandle = { nodeId, handleType };
        connectingRef.current = handle;
        setConnecting(handle);
    }, []);

    const getConnectionDropTarget = useCallback(
        (clientX: number, clientY: number, current: ConnectionHandle): { nodeId: string | null } => {
            const world = screenToCanvas(clientX, clientY);
            const state = useWorkbenchStore.getState();
            const scale = Math.max(state.viewport.k, 0.05);
            const padding = CONNECTION_HIT_PADDING / scale;
            const handleRadius = CONNECTION_HANDLE_RADIUS / scale;
            let bestNodeId: string | null = null;
            let bestPriority = Number.POSITIVE_INFINITY;

            [...state.nodes].reverse().forEach((node) => {
                if (node.type === CanvasNodeType.Group) return;
                const anchor = getConnectionTargetAnchor(node, current);
                const dx = world.x - anchor.x;
                const dy = world.y - anchor.y;
                const hitsHandle = dx * dx + dy * dy <= handleRadius * handleRadius;
                const hitsInside = world.x >= node.position.x && world.x <= node.position.x + node.width && world.y >= node.position.y && world.y <= node.position.y + node.height;
                const hitsExpanded = world.x >= node.position.x - padding && world.x <= node.position.x + node.width + padding && world.y >= node.position.y - padding && world.y <= node.position.y + node.height + padding;
                if (!hitsHandle && !hitsInside && !hitsExpanded) return;
                if (node.id === current.nodeId) return;
                const priority = hitsInside ? 0 : hitsHandle ? 1 : 2;
                if (priority < bestPriority) {
                    bestNodeId = node.id;
                    bestPriority = priority;
                }
            });

            return { nodeId: bestNodeId };
        },
        [screenToCanvas],
    );

    // ---- 节点选择与拖动 ----
    const selectNodeByEvent = useCallback((event: { shiftKey: boolean; ctrlKey: boolean; metaKey: boolean }, nodeId: string) => {
        const state = useWorkbenchStore.getState();
        const next = new Set(state.selectedNodeIds);
        if (event.shiftKey || event.ctrlKey || event.metaKey) {
            if (next.has(nodeId)) next.delete(nodeId);
            else next.add(nodeId);
        } else if (!next.has(nodeId)) {
            next.clear();
            next.add(nodeId);
        }
        state.selectNodes(next);
        return next;
    }, []);

    const handleNodeSelectCapture = useCallback(
        (event: React.MouseEvent, nodeId: string) => {
            if (event.button !== 0) return;
            setMenu(null);
            useWorkbenchStore.getState().selectConnection(null);
            selectNodeByEvent(event, nodeId);
        },
        [selectNodeByEvent],
    );

    const handleNodeMouseDown = useCallback(
        (event: React.MouseEvent, nodeId: string) => {
            if (event.button !== 0) return;
            event.stopPropagation();
            const state = useWorkbenchStore.getState();
            const selected = state.selectedNodeIds.has(nodeId) ? new Set(state.selectedNodeIds) : selectNodeByEvent(event, nodeId);
            const originPositions = new Map<string, Position>();
            state.nodes.forEach((node) => {
                if (selected.has(node.id)) originPositions.set(node.id, { x: node.position.x, y: node.position.y });
            });
            dragRef.current = {
                isDragging: true,
                hasMoved: false,
                startX: event.clientX,
                startY: event.clientY,
                originPositions,
            };
            state.beginGesture();
        },
        [selectNodeByEvent],
    );

    const finishNodeDrag = useCallback(
        (clientX?: number, clientY?: number) => {
            if (rafRef.current) {
                cancelAnimationFrame(rafRef.current);
                rafRef.current = null;
            }
            const drag = dragRef.current;
            if (!drag.isDragging) return;
            const state = useWorkbenchStore.getState();
            if (drag.hasMoved && clientX != null && clientY != null) {
                const k = state.viewport.k;
                const dx = (clientX - drag.startX) / k;
                const dy = (clientY - drag.startY) / k;
                state.moveNodesBy(drag.originPositions, dx, dy);
            }
            dragRef.current = { isDragging: false, hasMoved: false, startX: 0, startY: 0, originPositions: new Map() };
            state.endGesture();
        },
        [],
    );

    // ---- 全局指针处理 ----
    useEffect(() => {
        const handleGlobalMouseMove = (event: MouseEvent) => {
            const drag = dragRef.current;
            const state = useWorkbenchStore.getState();
            if (drag.isDragging) {
                if (Math.abs(event.clientX - drag.startX) > 3 || Math.abs(event.clientY - drag.startY) > 3) drag.hasMoved = true;
                const k = state.viewport.k;
                const dx = (event.clientX - drag.startX) / k;
                const dy = (event.clientY - drag.startY) / k;
                if (rafRef.current) cancelAnimationFrame(rafRef.current);
                rafRef.current = requestAnimationFrame(() => {
                    state.moveNodesBy(drag.originPositions, dx, dy);
                    rafRef.current = null;
                });
                return;
            }
            if (connectingRef.current) {
                const drop = getConnectionDropTarget(event.clientX, event.clientY, connectingRef.current);
                setConnectionTargetNodeId(drop.nodeId);
                setMouseWorld(screenToCanvas(event.clientX, event.clientY));
            }
        };

        const handleGlobalPointerMove = (event: PointerEvent) => {
            const current = selectionBoxRef.current;
            if (!current) return;
            if (event.buttons === 0) {
                selectionBoxRef.current = null;
                setSelectionBox(null);
                return;
            }
            const world = screenToCanvas(event.clientX, event.clientY);
            const rectX = Math.min(current.startWorldX, world.x);
            const rectY = Math.min(current.startWorldY, world.y);
            const rectW = Math.abs(world.x - current.startWorldX);
            const rectH = Math.abs(world.y - current.startWorldY);
            const nextSelected = new Set<string>(current.additive ? current.initialSelectedNodeIds : []);
            useWorkbenchStore.getState().nodes.forEach((node) => {
                const intersects = rectX < node.position.x + node.width && rectX + rectW > node.position.x && rectY < node.position.y + node.height && rectY + rectH > node.position.y;
                if (intersects) nextSelected.add(node.id);
            });
            const next = { ...current, currentWorldX: world.x, currentWorldY: world.y };
            selectionBoxRef.current = next;
            setSelectionBox(next);
            useWorkbenchStore.getState().selectNodes(nextSelected);
        };

        const handleGlobalMouseUp = (event: MouseEvent) => {
            finishNodeDrag(event.clientX, event.clientY);
            selectionBoxRef.current = null;
            setSelectionBox(null);

            const current = connectingRef.current;
            if (current) {
                const drop = getConnectionDropTarget(event.clientX, event.clientY, current);
                if (drop.nodeId) useWorkbenchStore.getState().connectNodes(current, drop.nodeId);
                connectingRef.current = null;
                setConnecting(null);
                setConnectionTargetNodeId(null);
            }
        };

        const cancelDrag = () => finishNodeDrag();

        window.addEventListener("mousemove", handleGlobalMouseMove);
        window.addEventListener("mouseup", handleGlobalMouseUp);
        window.addEventListener("pointerup", handleGlobalMouseUp);
        window.addEventListener("pointermove", handleGlobalPointerMove);
        window.addEventListener("pointercancel", cancelDrag);
        window.addEventListener("blur", cancelDrag);
        return () => {
            window.removeEventListener("mousemove", handleGlobalMouseMove);
            window.removeEventListener("mouseup", handleGlobalMouseUp);
            window.removeEventListener("pointerup", handleGlobalMouseUp);
            window.removeEventListener("pointermove", handleGlobalPointerMove);
            window.removeEventListener("pointercancel", cancelDrag);
            window.removeEventListener("blur", cancelDrag);
        };
    }, [finishNodeDrag, getConnectionDropTarget, screenToCanvas]);

    // ---- 键盘 ----
    useEffect(() => {
        const handleKeyDown = (event: KeyboardEvent) => {
            const target = event.target instanceof Element ? event.target : null;
            if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLSelectElement || target?.closest("[contenteditable='true']")) return;
            const state = useWorkbenchStore.getState();
            if (state.generationEditLocked || state.toolsEditLocked) return;
            const mod = event.ctrlKey || event.metaKey;
            if (mod && event.key.toLowerCase() === "z") {
                event.preventDefault();
                if (event.shiftKey) state.redo();
                else state.undo();
                return;
            }
            if (mod && event.key.toLowerCase() === "y") {
                event.preventDefault();
                state.redo();
                return;
            }
            if (event.key === "Delete" || event.key === "Backspace") {
                event.preventDefault();
                state.deleteSelection();
                return;
            }
            if (event.key === "Escape") {
                setMenu(null);
                state.clearSelection();
            }
        };
        window.addEventListener("keydown", handleKeyDown);
        return () => window.removeEventListener("keydown", handleKeyDown);
    }, []);

    // ---- 右键菜单 ----
    const handleCanvasContextMenu = useCallback(
        (event: React.MouseEvent) => {
            event.preventDefault();
            const target = event.target instanceof Element ? event.target : null;
            if (target?.closest("[data-node-id],[data-connection-id]")) return;
            setMenu({ kind: "background", x: event.clientX, y: event.clientY, world: screenToCanvas(event.clientX, event.clientY) });
        },
        [screenToCanvas],
    );

    const handleNodeContextMenu = useCallback((event: React.MouseEvent, nodeId: string) => {
        event.preventDefault();
        event.stopPropagation();
        const state = useWorkbenchStore.getState();
        if (!state.selectedNodeIds.has(nodeId)) state.selectNodes(new Set([nodeId]));
        setMenu({ kind: "node", x: event.clientX, y: event.clientY, nodeId });
    }, []);

    const handleConnectionSelect = useCallback((connectionId: string) => {
        useWorkbenchStore.getState().selectConnection(connectionId);
        setMenu(null);
    }, []);

    const openImagePicker = useCallback((world: Position) => {
        pendingMediaWorld.current = world;
        imageInputRef.current?.click();
    }, []);

    const openVideoPicker = useCallback((world: Position) => {
        pendingMediaWorld.current = world;
        videoInputRef.current?.click();
    }, []);

    const handleMediaPicked = useCallback(
        async (kind: "image" | "video", file: File | undefined) => {
            if (!file) return;
            const store = useWorkbenchStore.getState();
            // 异步解码候选绑定项目与编辑双重代际：解码期间的任何真实编辑都会使旧导入失效。
            const epoch = store.projectEpoch;
            const loadToken = store.loadToken;
            const editEpoch = store.editEpoch;
            const world = pendingMediaWorld.current;
            try {
                const media = await importLocalMedia(file, kind);
                const node = buildMediaNode(kind, media, world, file.name);
                const added = useWorkbenchStore.getState().addMediaNodeIfCurrent(epoch, loadToken, editEpoch, node);
                const current = useWorkbenchStore.getState();
                if (!added && (current.projectEpoch !== epoch || current.loadToken !== loadToken || current.editEpoch !== editEpoch)) {
                    current.notify("warn", "画布已变化，旧素材没有加入当前项目。");
                }
            } catch (error) {
                useWorkbenchStore.getState().notify("error", error instanceof WorkbenchMediaError ? error.message : "无法读取本地素材。");
            }
        },
        [],
    );

    const menuItems = useMemo<MenuItem[] | null>(() => {
        if (!menu) return null;
        if (menu.kind === "background") {
            return [
                { key: "image", label: "添加图片", icon: <ImageIcon className="size-4" />, onSelect: () => openImagePicker(menu.world) },
                { key: "video", label: "添加视频", icon: <Video className="size-4" />, onSelect: () => openVideoPicker(menu.world) },
                { key: "rule", label: "添加角色动作规则", icon: <Workflow className="size-4" />, onSelect: () => useWorkbenchStore.getState().addRuleNodeAt(menu.world) },
                { key: "text", label: "添加文本", icon: <FileText className="size-4" />, onSelect: () => useWorkbenchStore.getState().addNodeAt(CanvasNodeType.Text, menu.world) },
            ];
        }
        if (menu.kind === "node") {
            return [
                { key: "duplicate", label: "复制节点", icon: <Copy className="size-4" />, onSelect: () => useWorkbenchStore.getState().duplicateSelection() },
                { key: "delete", label: "删除节点", icon: <Trash2 className="size-4" />, danger: true, onSelect: () => useWorkbenchStore.getState().deleteSelection() },
            ];
        }
        return [{ key: "delete-connection", label: "删除连线", icon: <Link2Off className="size-4" />, danger: true, onSelect: () => useWorkbenchStore.getState().deleteConnection(menu.connectionId) }];
    }, [menu, openImagePicker, openVideoPicker]);

    const visibleConnections = useMemo(
        () =>
            connections
                .map((connection) => {
                    const from = nodeById.get(connection.fromNodeId);
                    const to = nodeById.get(connection.toNodeId);
                    return from && to ? { connection, from, to } : null;
                })
                .filter((item): item is { connection: (typeof connections)[number]; from: CanvasNodeData; to: CanvasNodeData } => item !== null),
        [connections, nodeById],
    );

    return (
        <div className="relative h-full w-full">
            <InfiniteCanvas
                containerRef={hostRef}
                viewport={viewport}
                tool="select"
                backgroundMode={backgroundMode}
                onViewportChange={(next) => {
                    setViewport(next);
                    setMenu(null);
                }}
                onCanvasMouseDown={handleCanvasMouseDown}
                onCanvasDeselect={() => {
                    setMenu(null);
                    useWorkbenchStore.getState().clearSelection();
                }}
                onContextMenu={handleCanvasContextMenu}
            >
                <svg className="absolute left-0 top-0 h-[10000px] w-[10000px] overflow-visible" style={{ pointerEvents: "none", transform: "translateZ(0)", zIndex: 0 }}>
                    {visibleConnections.map(({ connection, from, to }) => (
                        <ConnectionPath
                            key={connection.id}
                            connection={connection}
                            from={from}
                            to={to}
                            active={selectedConnectionId === connection.id}
                            onSelect={() => handleConnectionSelect(connection.id)}
                            onContextMenu={(event) => {
                                useWorkbenchStore.getState().selectConnection(connection.id);
                                setMenu({ kind: "connection", x: event.clientX, y: event.clientY, connectionId: connection.id });
                            }}
                        />
                    ))}
                    {connecting ? <ActiveConnectionPath node={nodeById.get(connecting.nodeId)} handle={connecting} mouseWorld={mouseWorld} target={connectionTargetNodeId ? nodeById.get(connectionTargetNodeId) : undefined} /> : null}
                </svg>

                {nodes.map((node) => (
                    <CanvasNode
                        key={node.id}
                        data={node}
                        scale={viewport.k}
                        isSelected={selectedNodeIds.has(node.id)}
                        isRelated={false}
                        isFocusRelated={false}
                        isConnectionTarget={connectionTargetNodeId === node.id}
                        isConnecting={Boolean(connecting)}
                        showImageInfo
                        onMouseDown={handleNodeMouseDown}
                        onSelectCapture={handleNodeSelectCapture}
                        onHoverStart={() => {}}
                        onHoverEnd={() => {}}
                        onConnectStart={handleConnectStart}
                        onResizeStart={() => useWorkbenchStore.getState().beginGesture()}
                        onResize={(id, width, height, position) => useWorkbenchStore.getState().updateNodeRect(id, width, height, position)}
                        onResizeEnd={() => useWorkbenchStore.getState().endGesture()}
                        onContentChange={(id, content) => useWorkbenchStore.getState().updateNodeContent(id, content)}
                        onTitleChange={(id, title) => useWorkbenchStore.getState().renameNode(id, title)}
                        onContextMenu={handleNodeContextMenu}
                        renderContent={renderWorkbenchNodeContent}
                    />
                ))}

                {selectionBox ? (
                    <svg
                        className="pointer-events-none absolute z-[100] overflow-visible"
                        style={{
                            left: Math.min(selectionBox.startWorldX, selectionBox.currentWorldX),
                            top: Math.min(selectionBox.startWorldY, selectionBox.currentWorldY),
                            width: Math.abs(selectionBox.currentWorldX - selectionBox.startWorldX),
                            height: Math.abs(selectionBox.currentWorldY - selectionBox.startWorldY),
                        }}
                    >
                        <rect width="100%" height="100%" fill={theme.canvas.selectionFill} stroke={theme.canvas.selectionStroke} strokeOpacity={0.55} strokeWidth={1 / viewport.k} strokeDasharray={`${6 / viewport.k} ${4 / viewport.k}`} />
                    </svg>
                ) : null}
            </InfiniteCanvas>

            {menu && menuItems ? <ContextMenu x={menu.x} y={menu.y} items={menuItems} onClose={() => setMenu(null)} /> : null}

            <input
                ref={imageInputRef}
                type="file"
                accept={IMAGE_ACCEPT}
                className="hidden"
                onChange={(event) => {
                    void handleMediaPicked("image", event.target.files?.[0]);
                    event.target.value = "";
                }}
            />
            <input
                ref={videoInputRef}
                type="file"
                accept={VIDEO_ACCEPT}
                className="hidden"
                onChange={(event) => {
                    void handleMediaPicked("video", event.target.files?.[0]);
                    event.target.value = "";
                }}
            />
        </div>
    );
}
