# 创作工作台（W0–W3，0.2.0）

Moe Buddy 的独立 React + Vite 创作工作台，版本 `0.2.0`。复用 [basketikun/infinite-canvas](https://github.com/basketikun/infinite-canvas) 固定提交 `9f2bd9f1b27c45fd1b8f5323072b07243f9e0fac` 的画布、连线与节点实现。W0–W3 已合入当前主目录；本目录承载画布、桌面桥、生成、共用图工具与助手/MCP 的 React 侧，Vue 父页和 Rust 宿主见 `apps/moe-buddy-tauri`。

当前已交付：

- **画布操作**：平移缩放、右键添加图片/视频/文本/角色动作规则节点、选择与拖动、端口连线、删除、容量有界的撤销重做。
- **本地素材**：只从本机文件导入 PNG/JPEG/WebP/GIF/AVIF 图片和 MP4/WebM/Ogg 视频；读取文件签名、校验 MIME 与容量后解码真实尺寸，节点与属性区使用真实预览。
- **本地项目**：保存/打开 `.moe-workbench.json` 项目文件；项目格式校验与浏览器文件操作分离；打开前复验节点、连线、引用、字段、有限数值、容量和媒体可解码性，失败保留当前画布。
- **角色动作生成规则节点**：锚点、背景、网格与相位、尺寸留白、质检（QC）参数的本地配置和摘要展示；只保存配置，不执行生成，不解析脚本。
- **W2a 桌面桥子页**：`?desktop=1` 时经 `moe-workbench-desktop-v1` 消息通道接入 Vue 外壳与 Tauri 宿主（契约见 `docs/GATEWAY.md`「W2a 桌面桥接施工契约」）：首次实际修改前 `begin_edit` 握手取得编辑租约，保存/清空/导入以宿主匹配回执为准，主题跟随父页，恢复锁需显式 `continue_editing`/清空/确认替换解除。父页（Vue 外壳、Rust 命令与原生另存为）不在本目录实现。
- **W2b 生成面板**：`generation-bridge.ts` 通过 Vue 父桥消费 attach 后及后续状态推送；项目同步、逐用途授权、图片/视频提交、取消请求、刷新、结果预览与显式放弃/采用均走 `moe-workbench-generation-v1`。结果未知保留 requestId 供读取任务状态核对，采用未知需显式读取并确认恢复。这里不连接网络或读取凭据。
- **W2c 共用图工具**：`tools-bridge.ts`/`tools-protocol.ts` 经 `moe-workbench-tools-v1` 提供图读取、节点能力、补丁校验与整批编辑；默认只生成预览，用户批准或显式开启协作后才提交，整批可一次撤销。媒体内容/路径/凭据不能经工具注入；未知交付保留恢复锁，禁止重发或用旧图覆盖。
- **内置助手**：`assistant-bridge.ts`/`assistant.tsx` 使用独立发送许可、所选预设与进程 Key owner，只发送本次指令、获准图摘要、节点目录与本轮工具结果，不读伙伴聊天或私密记忆。运行/取消/未知/清除关注分别呈现，旧画布回答只做标识、不自动写入新图。
- **本机 MCP**：`mcp-bridge.ts`/`mcp-panel.tsx` 默认关闭；开启后绑定 `127.0.0.1` 随机端口与进程 Bearer token，仅开放同一四工具，连接信息按需显示，停用、换项目或 reload 失效旧口令与能力。只支持 2025-03-26 Streamable HTTP JSON 响应子集，不宣称外部客户端兼容。

质检执行、旧动画图发布/导出仍未交付。图片/视频传输由 Rust 宿主和共享适配处理，已接本目录的生成界面与受控桥；真实供应商与外部 MCP 客户端验收尚未完成。本目录不直接调用模型或读取凭据，不新增 Tauri、网络或文件依赖（桌面桥只使用 `postMessage`）。

## 上游固定归档

`src/upstream/` 内的代码源自上游 `web/src`，已裁剪后落盘，本应用构建不依赖上游仓库。需要比对或补齐裁剪时，取固定归档到忽略的 `target/`（`target/` 不随工作树复制，缺失时重新获取即可）：

```bash
mkdir -p target/upstream
curl -L -o target/upstream/infinite-canvas-9f2bd9f1.tar.gz \
  https://codeload.github.com/basketikun/infinite-canvas/tar.gz/9f2bd9f1b27c45fd1b8f5323072b07243f9e0fac
tar -xzf target/upstream/infinite-canvas-9f2bd9f1.tar.gz -C target/upstream
```

## 复用模块清单

上游路径均相对其 `web/src/`；本仓库路径均相对 `apps/moe-buddy-workbench/src/upstream/`。别名 `@/` 指向 `src/upstream/`，上游文件内部的 `@/...` 导入保持原样。

| 上游路径 | 本仓库路径 | 状态 |
| --- | --- | --- |
| `types/canvas.ts` | `types/canvas.ts` | 增加 `metadata.rule` 扩展位，供本地规则节点使用；其余原样 |
| `lib/canvas-theme.ts` | `lib/canvas-theme.ts` | 仅新增 `canvas.selection` 令牌（原先是 canvas-node 内写死的 `#2f80ff`，并入主题） |
| `lib/canvas/canvas-node-geometry.ts` | `lib/canvas/canvas-node-geometry.ts` | 原样复制（当前使用 `normalizeConnection`、`getConnectionTargetAnchor`） |
| `lib/canvas/canvas-node-size.ts` | `lib/canvas/canvas-node-size.ts` | 原样复制（`fitNodeSize`） |
| `components/canvas/infinite-canvas.tsx` | `components/canvas/infinite-canvas.tsx` | 裁剪：滚轮豁免选择器移除 antd 浮层类（本应用无 antd） |
| `components/canvas/canvas-connections.tsx` | `components/canvas/canvas-connections.tsx` | 原样复制（`ConnectionPath`、`ActiveConnectionPath`） |
| `components/canvas/canvas-node.tsx` | `components/canvas/canvas-node.tsx` | 裁剪（见下）；新增可选 `renderContent`，只用于工作台规则节点摘要 |
| `lib/canvas/canvas-node-factory.ts` | `lib/canvas/canvas-node-factory.ts` | 裁剪：保留 `createCanvasNode` 与媒体元数据构造；移除 AI 生成参数/引用/配置补丁入口，媒体参数改为本地的 `ImportedMedia` |
| `lib/canvas/node-registry.ts` | `lib/canvas/node-registry.ts` | 裁剪：移除 i18n、插件注册/注销与 zustand 版本号，保留定义表与 `getNodeDefinition`/`getNodeSpec` |
| `constant/canvas.ts` | `constant/canvas.ts` | 裁剪：标题改中文字面量，移除插件类型解析 |
| `stores/use-theme-store.ts` | `stores/use-theme-store.ts` | 裁剪：持久化键改为 `moe-workbench:theme`，缺省跟随系统深浅色 |
| `components/canvas/nodes/builtin-nodes.tsx` | `components/canvas/nodes/builtin-nodes.tsx` | 裁剪：移除 i18n，改为中文字面量 |
| `types/canvas-plugin.ts` | `types/canvas-plugin.ts` | 裁剪：仅保留内建节点注册所需字段 |

`canvas-node.tsx` 裁剪明细（保留：节点框与选中/关联视觉、双击重命名、双击编辑文本、四角等比/自由缩放、左右连线手柄、组节点渲染、空/加载/错误状态）：

- 移除插件宿主与 `CanvasNodeContext`、@提及输入（`CanvasResourceMentionTextarea` 改为普通 `textarea`）；
- 移除批量图片/文本（`images`/`texts` 数组、BatchFrame、展开卡片、主项切换）；
- 移除图片预览存储服务（`previewUrlFor`/`subscribeImagePreviews`/`pickImageSource`），图片与视频直接使用 `metadata.content` URL；
- 移除引用选择态（reference picker）与查看大图入口；
- 移除 i18n，文案为中文字面量；选中强调色改用 `theme.canvas.selection`；
- 新增可选 `renderContent`，让工作台为 `rule:character-action` 节点渲染本地摘要，不改变上游内建节点渲染；
- 文本节点编辑态改为本地草稿缓冲（`TextContent`）：store 提交被桌面门控延迟时连续输入不丢字，浏览器模式行为不变。

## 工作台自有代码（`src/workbench/`）

| 文件 | 职责 |
| --- | --- |
| `workbench-store.ts` | 节点/连线/视口/选择/项目状态与全部操作；连续输入、手势、离散操作、删除、撤销重做和项目切换统一结算；撤销日志有界（50 条）；`editEpoch` 随每次实际图修改推进；桌面模式经 `WorkbenchEditGate` 门控全部图变更入口，无实际改动的操作不握手不标脏 |
| `desktop-protocol.ts` | W2a 冻结消息形状（ready/init/request/reply/state/theme）与逐字段严格校验；不接触 DOM |
| `desktop-bridge.ts` | 桥控制器：ready 重试、session/init 生命周期、revision 单调状态、请求回执匹配、保存/清空/导入/继续编辑命令流、编辑租约与在途锁；transport/delegate/scheduler 可注入，纯 Node 可测 |
| `desktop-store.ts` | 桥状态的 React UI 镜像与 `?desktop=1` 检测、顶栏状态文案 |
| `desktop-glue.ts` | window 接线：`event.source` 与本地同源 origin 校验、精确 origin 发送、pagehide 清理、主题跟随应用（mode + hue/chroma 变量），顶层打开时不自连 |
| `generation-protocol.ts` | W2b `moe-workbench-generation-v1` 严格 DTO 与嵌套字段校验；独立于保存/编辑桥 |
| `generation-bridge.ts` | W2b 子页控制器：复用 W2a session、项目同步、用途授权、任务状态、预览、原子采用和未知恢复；不访问网络或凭据 |
| `generation-panel.tsx` | 图片/视频用途、预设与模型、独立发送许可、任务操作、媒体预览和显式恢复界面 |
| `tools-protocol.ts` | W2c `moe-workbench-tools-v1` 严格 DTO、四工具与工具状态/回执形状校验 |
| `tools-bridge.ts` | W2c 工具桥：请求排队、按请求同步围栏、预览/批准/整批安装、未知交付与恢复锁；不直接改图 |
| `graph-validation.ts` | 工具补丁、节点字段与项目候选的共用校验；媒体注入和未知字段拒绝 |
| `assistant-protocol.ts` | 助手 `moe-workbench-assistant-v1` DTO、运行状态与固定错误码校验 |
| `assistant-bridge.ts` | 助手桥：预设/模型授权、独立发送许可、提交/取消/未知/清除关注；不读凭据正文 |
| `assistant.tsx` | 可折叠助手面板：预设与模型、发送许可、运行状态、工具提案预览/应用/放弃 |
| `mcp-protocol.ts` | 本机 MCP `moe-workbench-mcp-v1` 控制 DTO 与严格校验 |
| `mcp-bridge.ts` | MCP 控制桥：默认关闭、开启/停止、连接详情按需读取、换项目/reload 失效旧能力 |
| `mcp-panel.tsx` | MCP 开关、连接状态与按需展开的连接详情；口令不常驻显示 |
| `desktop-banner.tsx` | 桥未连接/恢复锁/退出阻断横幅与「继续编辑 / 查询状态 / 新建或保存」处置入口；不把重载丢失的内存图声称为已恢复 |
| `history.ts` | 纯函数撤销日志：压栈丢重做分支、容量上界、undo/redo |
| `node-actions.ts` | 媒体节点构造、删除连带清理连线、复制（纯函数） |
| `limits.ts` | 节点、连线、文本、素材和项目容量的统一上限 |
| `issues.ts` | 校验错误形状与对象字段检查 |
| `media.ts` | 本地素材白名单、文件签名识别、data URL 解析、真实尺寸解码与导入 |
| `project-format.ts` | 项目结构、严格校验、序列化与解析；不接触浏览器文件 API |
| `project-files.ts` | 浏览器读取本地项目和下载项目文件；不解析项目结构 |
| `project-media.ts` | 打开项目前复验本地图片/视频可解码且尺寸与记录一致 |
| `rule-node.ts` | 角色动作规则的类型、默认值、范围归一化与严格校验 |
| `rule-node-view.tsx` | 画布上的规则摘要卡（只展示配置，不冒充生成） |
| `graph-api.ts` | 图读取、校验、整组原子修改的共用入口；读取结果不包含媒体 data URL |
| `workbench-canvas.tsx` | 画布装配：选择框、拖动（rAF 节流）、连线拖拽、右键菜单、键盘快捷键、文件选择 |
| `topbar.tsx` | 新建/打开/保存本地项目、缩放/适配视图、撤销重做、背景模式、深浅色切换 |
| `inspector.tsx` | 随选中对象出现并可收起的属性区；规则节点的全部参数编辑 |
| `notice.tsx` | 本地的保存/打开/导入结果提示，5 秒自动关闭，不上报网络 |
| `context-menu.tsx` | 通用右键菜单 |

快捷键：`Delete`/`Backspace` 删除所选；`Ctrl+Z` 撤销；`Ctrl+Shift+Z` 或 `Ctrl+Y` 重做；`Escape` 取消选择；空格 + 拖动或按住 `Ctrl` 临时平移；滚轮缩放；双击文本节点编辑内容，双击标题重命名。

## 项目文件与本地素材

- 项目文件为 JSON，扩展名 `.moe-workbench.json`；保存走浏览器下载，打开走本机文件选择，不发起网络请求。
- 只允许 `text`、`image`、`video` 和 `rule:character-action` 节点；媒体内容只允许白名单 MIME 的 `data:<mime>;base64,...`，远程 URL、`javascript:`、`data:text/*`、SVG、脚本字段和未知凭据字段全部拒绝。
- 项目上限：128 节点、512 连线、64 字符标题、200,000 字符文本、96 MB JSON；图片 12 MB、视频 32 MB。数值必须是有限值，坐标/尺寸/视口/规则参数都有范围检查。
- 打开项目先做结构校验，再实际解码每个图片/视频并比对记录的尺寸；结构、引用、容量或解码任一项失败都不提交，当前画布保持原稿。
- 导入素材先检查文件大小、类型和文件签名，再解码真实尺寸；解码失败只提示错误，不添加节点，也不使用占位尺寸。
- 打开或新建项目会取消未结算计时器并递增代际；打开中的旧读取、旧素材解码和旧重做不会写入新项目。
- 素材和项目都只在本机内存/文件中处理，不进入云同步、遥测或远程插件路径。

## W2a 桌面桥（`?desktop=1`）

带 `desktop=1` 加载时，子页向父页发送精确 `{ channel, type: "ready" }`，父页以 `{ channel, type: "init", session, state, theme, recoveryRequired }` 应答；此后只接受同 session 的 reply/state/theme，状态按 `revision` 单调接收，同修订不同内容拒绝。命令（`state`/`begin_edit`/`replace`/`discard`/`continue_editing`/`save`）以 `{ channel, type: "request", session, id, command }` 发出，回执 `{ ok: true, reply }` / `{ ok: false, code }`；错误码映射为固定用户文案（`desktop-protocol.ts`），不展示原始错误码。请求有 10 秒回执超时，超时/未知/无效回包按 `unknown_result` 类收口，不自动重发变更。桥未就绪或未建立连接时编辑保持锁定，不退回浏览器保存。

- **编辑租约**：首次实际图修改前握手 `begin_edit(expectedRevision)`；期间连续输入按目标合并、手势只建候选（首次有效位移才握手、结束即取消、不重放迟到动作），离散意图按捕获目标排队（有界 32 条，超界拒绝），确认后同步重放并复验项目代际与目标——删除/复制固定捕获时的选择，不取最新 selection。校验失败或无实际改动的操作不取得租约；门被拒绝时不先结算历史。
- **门复验**：即使持有租约，宿主 `busy`、`exitBlocked` 或恢复/继续编辑在途期间所有图修改一律拒绝；原因变化时重新提示。
- **代际裁决**：项目操作与继续编辑开始即作废在途握手；迟到的 `begin_edit` 回复任何结果都不授予租约、清图或解锁，只有「仍是当前代际 + 回执版本高于发起版本 + 宿主已置脏」的匹配成功才授予租约。事件先到时允许同版同内容的匹配回执，旧版或同版冲突仍拒绝。继续编辑在发起时即封住旧清空/保存的本地完成回调，确认前保留恢复锁；宿主转 clean 即租约失效。
- **在途锁**：保存/清空/替换在途时锁定键盘、参数、手势、成组修改、撤销重做与媒体迟到完成；state 推送不能代替匹配回执解锁。回执按命令严格复验形状：save 必须携带与请求版本、回执 state.revision 一致的 written/cancelled 回执，其余命令 receipt 必须为 null；不符按无效回包保持未知锁。written 从不清图/历史；written 后租约复位，下次修改重新握手。
- **恢复锁**：`recoveryRequired`（含 init 时宿主 busy）、未知类结果（`unknown_result`/`request_timeout`/`invalid_reply`）只由显式 `continue_editing`、成功 `discard` 或经确认且匹配回执的 `replace` 解除；普通查询与推送不清锁。重载丢失的内存图不被声称为已恢复；横幅提供继续编辑/查询状态/新建或保存处置。
- **项目操作**：新建走 `discard`，匹配成功后才清空本地图/选择/历史；打开的整个等待链绑定开始时的 `editEpoch`，验证期间的真实编辑使旧候选过期（不发 `replace`、不假报成功），确认替换并匹配回执后才替换本地图并提示「尚未保存」；保存先按 v1 格式与硬预算序列化，失败不发起请求。
- **生成子页**：图片/视频分别选择受信预设和项目模型；`authorize` 与 `revoke` 是独立用户动作，预设选择不授予发送。只把提示词、用途、模型、尺寸和视频时长交给父桥；项目 JSON 仅用于宿主本地同步校验。任务查询、取消、远端刷新、结果预览和放弃均不自动重发。
- **结果采用**：结果先作为内嵌媒体预览，完成浏览器解码后才发送 `adopt_result`；子页不直接把候选写入图。采用期间冻结图编辑，匹配完整项目回执后作为一条可撤销修改应用。采用结果未知时保持编辑锁，只有显式 `state` + `read_project` 后由用户确认恢复才解锁。
- **桥接边界**：W2b 子页复用 W2a session，不发送 `attach`，也不携带 `documentRevision`；Vue 父桥绑定实际 iframe load，注入装载版本并转发状态、回执和命令。父桥读取合并为一个在途读取和一个待刷新标记；失败状态会清除可执行快照，显式 state 查询可恢复。跨前端互通回归驱动真实 Vue 父桥与 React 子控制器，仍不替代真实供应商验收。
- **授权与结果**：提交仅在选中预设/模型与当前用途授权完全匹配时启用；更换目标后可明确更新授权。取消用语表达本地取消请求，成功但未采用的结果可明确放弃；MIME、Unicode 字符数、base64 字节数和媒体预算按桥接协议共同校验。
- **主题**：跟随父页 `{ hue, chroma, mode }` 推送（mode 驱动 `data-theme`，hue/chroma 写入 `--h`/`--cm`，`html[data-desktop]` 作用域的外壳令牌按主窗 `tokens.css` 同款 oklch 公式实际派生）；只接收不上报，桌面模式隐藏本地深浅色切换。
- **边界**：点击选择、查看、视口与打开窗口不标 dirty；媒体、规则节点与折叠助手入口保留；参数输入被拒绝后回显模型值。独立浏览器（无 `desktop=1`）行为不变：本地往返 + 「已发起下载」提示。Vite `base: "./"`，产物可整体复制到 Vue `dist/workbench/` 子路径。

模拟桥测试（`tests/desktop-bridge.test.ts`、`generation-bridge.test.ts`、`tools-bridge.test.ts`、`assistant-bridge.test.ts`、`mcp-bridge.test.ts`）覆盖协议与状态机故障/交错路径；生成测试另通过实际 Vue `WorkbenchGenerationParentBridge` 完成 attach、推送、授权和提交往返，助手/MCP 另有 Vue 父桥与真实回环套件。它们不替代真实桌面、真实供应商或外部 MCP 客户端验收。父页命令、原生另存为和 CSP 已与 Vue/Rust 集成，W2a/W2c 真窗证据见 [阶段验收](../../docs/REVIEW.md#w2a-阶段验收2026-10-27) 与 [W2c 验收](../../docs/REVIEW.md#w2c-阶段验收2026-10-28)。

## W2c 共用图工具、助手与本机 MCP

- **同一图围栏**：四工具都经 `moe-workbench-tools-v1` 入队并在宿主同一锁内读取实际图；默认 `edit_graph` 只返回 preview，不改图、不标 dirty。用户批准提案或显式开启协作编辑后才提交，成功安装为一条可撤销的整批修改；媒体 content/URL/路径/凭据不能经补丁注入，新素材仍走 W2b/本地导入。
- **未知与恢复**：service/acknowledge 未知不重发，不以缺少 delivery 解冻；只有 state 证明终态、显式 recover 或明确 discard 才收口。已提交未交付图在 reload 后保留为恢复依据，不把新页空图当原图。
- **助手**：所选预设与模型、`authorize`/`revoke` 是独立用户动作；只发送本次指令、获准图摘要、节点目录和工具结果，不携带伙伴聊天/人设/私密记忆。取消只停止本地后续出站与接纳；未知保留到显式清除关注。
- **MCP**：默认关闭，开关和连接详情分开；开启绑定当前 project/openGeneration/document 与进程随机 Bearer token，仅本机回环、仅四工具。停用、换项目或 reload 使旧口令/能力失效，已提交图不回滚；支持子集为 2025-03-26 Streamable HTTP JSON 响应，不宣称 SSE 或任意外部客户端。
- **边界**：真实供应商、外部 MCP 客户端和真实用户存档未验收；质检执行、旧动画图保存/发布/导出未交付。详细契约见 [GATEWAY](../../docs/GATEWAY.md#w2c-共用图工具施工契约2026-10-27修订-2已验收-2026-10-28)。

## 明确不做（运行路径红线）

不接入上游的 Agent 自动连接、遥测、WebDAV、任意脚本/远程插件（plugin runtime 整体未迁入，`constant/canvas` 与注册表中的插件解析路径已移除）。W2c 的助手与本机 MCP 已按受信图工具接入，但不接上游自动连接或任意外部客户端；它们不直接调用模型、不读取伙伴快照，也不在独立浏览器发起生成网络请求。项目只接受本地媒体与本地 JSON，不接收 Key、凭据或任意远程 URL。正式生成真窗脚本位于桌面应用的 tests/workbench-generation-smoke.mjs，助手/MCP 为 tests/workbench-assistant-mcp-smoke.mjs，验收证据见 REVIEW；采用前取得 W2a 编辑租约，未知恢复不绕过原有保存/恢复锁。

## 依赖（固定到 `package-lock.json` 实际版本）

运行时依赖：`react` 19.3.1、`react-dom` 19.3.1、`zustand` 5.0.16（状态）、`nanoid` 5.1.16（ID）、`lucide-react` 1.61.0（图标）。

开发依赖：`vite` 7.3.7、`@vitejs/plugin-react` 5.2.0、`typescript` 5.9.3、`tailwindcss` 4.3.3 与 `@tailwindcss/postcss` 4.3.3（上游组件使用 Tailwind 原子类）、`vitest` 3.2.7（测试）、`@types/react` 19.3.0、`@types/react-dom` 19.3.0、`@types/node` 26.6.5。

组件交互回归使用精确版本 `jsdom` 30.1.3 与 `@testing-library/react` 16.3.3，均为 MIT，仅在测试边界模拟 DOM 和挂载真实 React 组件，不进入生产入口或 Rust 依赖。jsdom 要求 Node `^22.22.2 || ^24.15.0 || >=26`，当前验证使用 Node 22.23.2；这些测试覆盖节点身份切换及等待编辑许可时的真实表单行为。

以上均使用精确版本号，不再用 `latest` 或浮动范围重新拉取。本应用不新增与本切片无关的依赖。

## 样式

外壳遵循 [docs/AESTHETICS.md](../../docs/AESTHETICS.md)：低饱和底色、三级文字令牌、两级线与圆角刻度、`--warn`/`--danger` 语义色、深浅色跟随系统并可在顶栏切换（`html[data-theme]`；桌面模式下隐藏切换、跟随父页主题）。令牌定义在 `src/styles/globals.css`。画布内部（节点、连线、网格、选区）沿用上游 `canvas-theme` 的安静石灰色系。属性区随选择出现、可收起，窄窗下改为覆盖式面板；顶栏在窄窗收起文字标签，保留图标按钮和可访问名称。字体栈与主应用一致（Segoe UI Variable Text → Microsoft YaHei UI；等宽 Cascadia Mono → Consolas）。

## 运行

```bash
cd apps/moe-buddy-workbench
npm ci             # 按 lock 安装精确版本
npm run dev        # http://localhost:5180
npm run typecheck  # tsc --noEmit
npm test           # vitest run（图、项目、桥时序及真实组件交互回归）
npm run build      # 生产构建到 dist/（相对子路径）
npm run preview    # 预览生产构建（端口 5181）
```

## 许可

上游 `infinite-canvas` 为 MIT 许可（Copyright (c) 2026 basketikun），本目录 [`LICENSE`](./LICENSE) 保留其原文；`src/upstream/` 为其派生修改。

直接依赖许可：`react` / `react-dom` / `zustand` / `nanoid` / `vite` / `@vitejs/plugin-react` / `tailwindcss` / `@tailwindcss/postcss` / `vitest` / `@types/*` 为 MIT；`lucide-react` 图标为 ISC；`typescript` 为 Apache-2.0。工作台自有代码随 Moe Buddy 仓库整体许可。
