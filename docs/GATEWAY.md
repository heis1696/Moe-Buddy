# Agent 与对外交流网关契约

## W2c 共用图工具施工契约（2026-10-27，修订 2，已验收 2026-10-28）

W2c 已获授权并于 2026-10-28 关闭。本节在核对 Rust generation/workbench、Vue 父桥、React 编辑门和成组历史后冻结第一批施工接口；验收记录见 [W2c 阶段验收](REVIEW.md#w2c-阶段验收2026-10-28)。仍以合成项目/Key、临时 data/profile 与字面回环服务为限，真实供应商、外部 MCP 客户端与用户存档未验。

### 唯一图权威与按请求同步围栏

- 继续使用 WorkbenchState 的同一锁及 GenerationCore 的 documentRevision/documentSession、ProjectContext 和完整项目；不得另建工具专属项目身份或互不相认的图版本。工具服务放在 Tauri 宿主内，纯图操作与 I/O 分离，不向零依赖核心引入 JSON/网络依赖。
- 每次工具请求先登记不可变的工具参数、原调用者能力、项目/打开代际、策略水位及批次 ID，得到宿主 requestId；排队本身不读旧图、不执行编辑。实际服务前，当前 React 页结算连续输入/手势，冻结所有图修改及保存/替换/生成采用，捕获 session/projectEpoch/editEpoch，序列化实际图稿。父桥注入已由 W2b attach 核实的 documentRevision，不能由子页或外部客户端自填。
- `service` 在同一锁内复验请求、document、W2a 版本、退出/保存门、原项目/打开代际和策略；完整验证项目，按 W2b 同一规则接纳实际图并推进 graphVersion，然后再复验工具参数里的预期图版本、校验与裁决整批修改。即使宿主之前的图未同步，只要本地实际改过，旧版本修改必须拒绝。旧修改被拒时可以保留已成功同步的最新本地图，但不能留下部分工具修改。
- 这是按工具请求建立的同步围栏，不宣称宿主持续镜像本地图。图读取、节点目录、校验和编辑都通过这条队列，不能由 MCP/模型直接读取 generation 的旧快照。读取的线性化点为当前实际图被接纳后、同一锁内生成有界输出之时；读取不标 dirty。前端断开、实际装载未就绪、保存/恢复锁、生成采用未知或另一编辑交付未收口时，工具不能获得可执行图。
- 可能提交的请求在冻结前通过现有 `prepareExternalEdit` 取得正常 W2a begin_edit 租约，之后重新捕获并复验状态。默认预览请求不取编辑租约、不标 dirty。工具冻结与 W2b 采用冻结各有所有者，禁止用一个共享 boolean 相互解锁；所有本地图写入、撤销重做、导入异步完成和项目命令都须尊重围栏。
- 提交在宿主原子更新完整项目、graphVersion 和 W2a dirty/revision，保留一条待交付记录，包含提交前完整项目 beforeProjectJson 和提交后完整项目。前端只接受匹配 requestId/batchId/context/session/本地代际的完整项目，用现有历史命令形成一次整组撤销，不走清历史的普通导入。普通交付的提交前图必须匹配本地冻结图；reload 恢复时用受信 beforeProjectJson 重建该批的一步撤销基线，不能把新页空图当作该批原图，也不承诺重建更早的历史。前端安装成功后发送 `acknowledge`；前端安装/回执未知时保持锁，不能重发 `service`、重试编辑或用旧本地图 sync 覆盖恢复依据。每条待交付记录的前后项目各受 96 MiB 上限约束。
- 待交付期间 W2b sync/adopt、W2a 保存/替换/继续编辑及其他工具提交均拒绝；正常只读查询、撤销授权、取消任务、显式恢复和明确丢弃仍可操作。`recover` 只读取匹配记录中的已提交完整项目，用户明确恢复后才安装并 acknowledge；查询本身不清锁、不重复记历史。acknowledge 回包丢失时重读已记录的 applied 状态即可收口，不重复安装。
- 真正 iframe reload 仍调用现有 attach，并作废旧 document、能力、请求与提案；若有已提交未交付图，须保留它作为显式恢复依据，在同一锁内绑定到新 document 的受信 context，保持 dirty 与恢复锁。旧回包不能写入新页，普通 sync 不能覆盖保留图。显式新建/丢弃可清除该恢复记录，不能把 reload 当作用户丢弃；保存/物理任务和 W2b 未知语义保持原规则。
- 前端安装幂等以 requestId/batchId/documentRevision/session 及本地安装记录为准；不能仅因当前内容等于提交后图便省略撤销基线，reload 后空图恰等于“删除全部节点”结果也须保留前图。明确丢弃须同时取得正常 W2a 匹配成功回执与有效新状态；缺失状态不能当作原交付已清除。较新通知先于旧 service 回包时，用当前状态核对请求终态，证据不足保留可操作的未知恢复。恢复 ack 通过读取 applied 收口时，仍须走正常 ContinueEditing 租约流程。
- 非提交 service 回包未知也保持冻结，不能仅凭没有 delivery 解冻。state 必须证明对应请求已经到达 read/valid/invalid/preview/rejected/applied 终态，或 `reject` 在同一锁内成功终结尚未服务的请求，才允许收口；reject 与 service 竞争只能有一方取得未提交请求，迟到 service 必须被 tombstone 拒绝。已 committed 的请求不能被 reject 清除，按交付恢复处理；查不到请求/输出不证明它未执行。

### 工具、提案与权限

- 固定四个工具：`read_graph`、`list_node_types`、`validate_patch`、`edit_graph`。助手与 MCP 必须调用同一入队、服务、图校验和批次裁决代码，不能各写一套编辑实现。UI 可通过同一入口查看图/校验；测试不能绕过受信入口授予生产权限。
- read/list 参数为显式 `{ context: ProjectContext | null, batchId }`；null 仅表示读取当前已获准项目，调用者仍固定在授权时的项目/打开代际。非 null 必须精确匹配同步后的 context。validate/edit 参数为 `{ context: ProjectContext, batchId, patch }`，不允许省略身份或图版本。所有批次 ID 在当前打开代际中单次消费；同 ID 不重复编辑，内容不同也不能覆盖前批记录。
- patch 复用现有 GraphPatch 五个可选字段：addNodes、updateNodes、removeNodeIds、addConnections、removeConnectionIds。未知字段、重复/冲突操作、重复 ID、缺失目标、越界坐标/参数和超预算全部拒绝；构造完整候选并复用 W2a 项目校验后才提交。规则节点按现有完整规则 schema，连线按现有有向端点规则，不虚构当前没有的端口体系。
- 工具允许添加/更新文本和角色动作规则节点，以及删除、移动、改标题、改尺寸与连线。媒体节点只允许对已有节点调整这些呈现字段或删除，禁止通过 patch 注入/替换媒体 content、URL、路径、bytes、mimeType、naturalWidth/Height、任务状态或来源；新增媒体及生成结果采用继续走 W2b/既有素材入口。不能接受任意 metadata 对象作为权限后门。
- 图读取只输出节点 ID/type/title/position/width/height、连线、文本有界片段、规则及媒体的类型/尺寸/字节统计；不返回 data URL、文件路径、错误正文或任何凭据。文本每节点最多 4000 UTF-16 单元、总计最多 32000，须明确原长度和截断；总体输出最多 128 KiB。节点目录如实列出当前四种类型的可编辑字段、现有规则范围和媒体采用限制。
- 默认 `collaborationAllowed=false`。edit_graph 校验成功只登记完整类型化提案，返回 preview；不改图、不标 dirty。用户可以逐条“应用这组修改”或“放弃”，应用需重新排队、同步当前实际图并复验原 context。用户明确开启协作编辑后才允许后续请求直接提交草稿；开关变更用 expectedPolicyRevision CAS，关闭立即封闭旧直接提交资格。已有预览不会因开关开启被自动应用。
- approve 为提案创建新的宿主批次 ID，保留原 proposalId/原 batchId 的内部关联；原预览批次不再次消费。批准入队时就预留提案，重复点击、不同 clientRequestId 再次批准或未知回包后再批准均拒绝，不并行生成多个应用请求；只读 state 可通过 clientRequestId 找到原请求。原提案不因批准失败重新变成可重试，需用户重新产生建议；成功最多一次。新宿主批次使用保留前缀 `host:`，外部 batchId 禁用该前缀，避免碰撞。
- 模型/MCP 不能调用授权、切项目、服务围栏、恢复或任意项目命令；这些均为实际工作台 UI 的受信控制操作。MCP 访问许可、助手发送许可与协作编辑许可分开；配置 Key 或打开助手面板不授予其中任一权限。

### 第一批固定 IPC 与父子桥

新增 `prototype_workbench_tools { documentRevision, command }`，只允许实际 workbench 窗口。state 可使用 null documentRevision，其他命令必须匹配当前已 attach 的 document。无第二套 ready/attach；父桥复用当前 W2a session 和 W2b 装载结果。新 channel 为 `moe-workbench-tools-v1`，请求/回包/状态推送沿用生成桥的精确 envelope 形状，状态失效通知为 `prototype://workbench-tools` 的 `{ revision }`。通知只失效，不含图或工具正文。

```ts
type ToolName = 'read_graph' | 'list_node_types' | 'validate_patch' | 'edit_graph';
type ToolCall =
  | { name: 'read_graph' | 'list_node_types'; arguments: { context: ProjectContext | null; batchId: string } }
  | { name: 'validate_patch' | 'edit_graph'; arguments: { context: ProjectContext; batchId: string; patch: GraphPatch } };
type ToolRequestView = {
  id: string; clientRequestId: string; batchId: string; name: ToolName | 'apply_proposal';
  origin: 'local' | 'assistant' | 'mcp'; requiresEdit: boolean;
};
type ToolProposalView = {
  id: string; requestId: string; batchId: string; context: ProjectContext;
  origin: 'local' | 'assistant' | 'mcp'; patch: GraphPatch;
};
type ToolDeliveryView = { requestId: string; batchId: string; context: ProjectContext };
type ToolIssue = { code: string; path: string };
type ToolOutput = {
  requestId: string; batchId: string; context: ProjectContext | null;
  status: 'read' | 'valid' | 'invalid' | 'preview' | 'committed' | 'applied' | 'rejected';
  graph: GraphSummary | null; nodeTypes: NodeTypeSummary[] | null;
  issues: ToolIssue[]; proposalId: string | null; code: ToolsError | null;
};
type ToolsState = {
  revision: number; documentRevision: number; documentSession: string | null;
  context: ProjectContext | null; policyRevision: number; collaborationAllowed: boolean;
  pending: ToolRequestView[]; proposals: ToolProposalView[];
  delivery: ToolDeliveryView | null; outputs: ToolOutput[]; exitBlocked: boolean;
};
type ToolsCommand =
  | { type: 'state' }
  | { type: 'set_collaboration'; context: ProjectContext; expectedPolicyRevision: number; allowed: boolean }
  | { type: 'request'; clientRequestId: string; call: ToolCall }
  | { type: 'service'; requestId: string; expectedProjectRevision: number;
      expectedContext: ProjectContext | null; projectJson: string }
  | { type: 'reject'; requestId: string; code: 'editor_unavailable' | 'stale_context' }
  | { type: 'approve'; clientRequestId: string; proposalId: string; context: ProjectContext; expectedPolicyRevision: number }
  | { type: 'dismiss'; proposalId: string; context: ProjectContext }
  | { type: 'acknowledge'; requestId: string; context: ProjectContext }
  | { type: 'recover'; requestId: string };
type ToolsReply = {
  state: ToolsState;
  receipt: { operation: Exclude<ToolsCommand['type'], 'state' | 'recover'>;
    requestId: string | null; context: ProjectContext | null } | null;
  project: { requestId: string; context: ProjectContext; projectJson: string; beforeProjectJson: string } | null;
};
type ToolsResult = { ok: true; reply: ToolsReply } | { ok: false; code: ToolsError };
```

图工具只读 DTO 冻结如下；nullable 字段均须输出 null，不接受未经验证的任意 JSON。CharacterActionRule 复用现有规则节点的完整字段和界限。GraphPatch 的原结构见现有前端图接口，工具可写子集以上文为准。

```ts
type GraphText = { value: string; length: number; truncated: boolean };
type GraphMedia = { kind: 'image' | 'video'; mimeType: string; width: number; height: number; bytes: number };
type GraphNodeSummary = {
  id: string; type: string; title: string; position: { x: number; y: number }; width: number; height: number;
  text: GraphText | null; media: GraphMedia | null; rule: CharacterActionRule | null;
};
type GraphSummary = {
  nodes: GraphNodeSummary[]; connections: { id: string; fromNodeId: string; toNodeId: string }[];
  counts: { nodes: number; connections: number; media: number; rules: number }; truncated: boolean;
};
type NodeParameter = {
  path: string; kind: 'string' | 'number' | 'integer' | 'boolean' | 'enum';
  minimum: number | null; maximum: number | null; maxLength: number | null; values: string[];
};
type NodeTypeSummary = {
  type: string; label: string; canCreate: boolean; editableFields: string[];
  parameters: NodeParameter[]; acceptsConnections: boolean;
};
```

纯图模块只提供 `read_graph(project_json)`、`node_types()`、`apply_patch(project_json, patch)`：先校验输入完整项目，apply_patch 生成完整候选及 changed 标志而不提交宿主状态，validate_patch 与 edit_graph 共用这条候选构造路径。输出错误为有界 ToolIssue（静态 code 和字段/index 路径，不嵌入用户原文/ID）。GraphPatch 及更新节点逐层 deny unknown fields，metadata 只允许文本 content/fontSize 或规则 rule；不接受 status/errorDetails/groupId 或任何媒体 metadata。纯函数不签发身份、许可、任务或文件写入回执。

- 命令、嵌套字段与回包严格校验，所有 nullable 字段必须显式 null；ID/正安全整数沿用 W2b 规则。ToolsError 为 W2a 七种桥错误，加 `stale_context / stale_request / stale_policy / invalid_project / invalid_patch / capacity_exceeded / duplicate_request / duplicate_batch / editor_unavailable / collaboration_denied / recovery_required / exit_in_progress`。错误/issue 不透出原始模型响应、路径、项目正文或凭据。
- pending 最多 8、提案最多 32、待交付最多 1、输出保留最近 32 条，每打开代际累计请求/批次最多 256；已消费 ID 单独保留到代际失效，不能因淘汰输出而重用。每批最多 128 项操作，patch 编码最多 256 KiB，完整项目仍为 W2a 96 MiB/128 节点/512 连线；达到上限明确拒绝。所有计数器在产生副作用前预检，耗尽不留半状态。
- 前端最多一个 service 在途；pending 自动驱动有界服务循环，状态通知合并为一个在途读取和一个待刷新标志，不能轮询热循环。每个响应绑定发起 session/load/本地代际；低 revision 不回退，同 revision 不同内容失败封闭。错误 envelope、超时或丢失变更回包不能当作已执行/已拒绝的证明。
- 入队、批准、删除提案及所有实际可见变更均推进 revision；`requiresEdit` 仅在该请求已获准直接提交或属于人工批准时为 true，默认 edit_graph 预览为 false。service 提交成功的 state.context、receipt.context、project.context、delivery.context 与 GenerationCore 当前 context 必须相同；不能在返回的状态中保留提交前版本。所有队列参数在保留前检查字节/操作数预算，不能把预算检查延后到 service。耗尽预检覆盖整个命令所有推进步，reject/ack/退出提示也不能先改状态再报错。
- reload 若有交付记录，在 attach 的同一锁内用保留的提交后图建立新代际 context，并同时更新 delivery；state/recover 立即可读同一新 context。新建/替换/reload 都关闭协作许可、推进策略水位并作废旧输出/请求/来源能力；仅保留当前未交付记录及它必须的恢复证据。幂等 acknowledge 仍须核对精确 context，不能给错误 context 返回成功。恢复新页图不新增业务提交；明确安装并确认交付后，前端通过原有 ContinueEditing 命令取得新页正常编辑租约，再允许撤销重做，不直接设置 leaseGranted。
- 宿主内部来源门固定为 `authorize_tool_source(origin, context) -> ToolCapability`、`revoke_tool_source(&capability)`、`enqueue_tool_call(&capability, clientRequestId, call)` 与 `tool_output(&capability, requestId)`；命名可按 Rust 风格实现，语义不变。ToolCapability 不序列化、字段私有，固定当前 document/project/openGeneration 和单调 grant ID，只有受信 Rust 授权入口创建；授权表/累计 ID 有硬预算。队列保存来源能力并在 service 再验，结果读取只能取得该能力自己的请求；撤权不能回滚已提交图，但立即封闭后续服务/输出外传。前端 local 命令和该内部入口共用同一入队实现；不能让内部调用绕过身份、预算或批次检查。助手配置来源失效/MCP 关闭后由对应拥有方调用撤权，整个打开代际变化自动失效全部能力。
- 当前纯图与助手适配统一使用 serde_json 的单次 Value 解析结果，重复 JSON 成员按最后值归一化后再完整校验，校验与执行不得分别重新解释原文。已验证覆盖前一个媒体注入的后值不会令媒体变更，最后值为媒体注入仍被拒绝；这不是权限豁免。后续原始传输如改为拒绝重复成员，应在转成 Value 之前一致实施，不引入第二套取值语义。
- request 的 local origin 由实际 Tauri 窗口入口建立；后续助手/MCP 只能经宿主内部窄门提交带能力的请求，不能从 JSON 自填 origin 取得权限。外部工具成功仅在相应结果明确后返回；committed 表示宿主已提交，applied 表示前端已确认安装，不能混称。排队/校验/预览不等于编辑或生成成功。
- queued、未交付提交以及后续助手/MCP 的实际资源纳入同一退出初检/终检。单纯预览可在显式关闭时丢弃；不能因普通读取清除未交付或未知记录。实际网络/线程票据单独记账，不用逻辑取消释放仍在工作的资源。

### 后续助手与 MCP 接线边界

- 内置助手复用实际 preset_catalog 与原进程 Key owner 的来源水位，独立 Chat 用途授权；请求只含本工作台用户输入、获准图摘要、节点目录和本轮工具结果，不使用聊天 ExternalInput，不含伙伴聊天、人设或私密记忆。固定兼容 chat/completions 工具调用子集、有界轮数/工具数/正文，端点由预设解析；出站前、工具请求入队前和最终发布前均复验来源与授权。取消/撤权停止后续调用与迟到接纳，未知不自动重发。
- 独立助手 HTTP 适配使用现有 desktop-adapters 的 reqwest/tokio/serde_json，不读取凭据、不授予权限、不承担工具执行。固定接口为 `assistant::request(&AssistantInput, key: &str)` 异步单次请求；AssistantInput 仅含 endpoint/model/messages/tools。消息为封闭 System/User/Assistant/Tool 枚举，Assistant 消息可含 content 和 typed function calls，Tool 消息只能关联既有 tool_call_id；ToolDefinition 的 name 及返回 ModelToolCall.name 只接受上述四工具，parameters 为由宿主提供的有界 schema。端点复用 generation::normalize_api_root 从受信预设解析，固定同 origin 拼接 chat/completions，HTTPS/字面回环 HTTP、禁代理/重定向/重试、连接 10 秒/总 60 秒。
- 适配请求 JSON 固定 model/messages/tools/tool_choice=auto/parallel_tool_calls=false/stream=false/max_tokens=2048，不接受 URL/Header/Key/任意额外 body 字段。模型名最多 256 Unicode 字符，调用 ID 最多 128 字节且非空/不含控制字符；消息最多 32、序列化请求最多 1 MiB、响应最多 512 KiB；一次最多 4 个唯一调用 ID，单 arguments JSON 对象编码最多 256 KiB，回复文本最多 8000 Unicode 字符。没有工具调用时，空白回复不证明成功。工具结果与调用 ID 须一一匹配，禁止在未回答调用之间插入下一轮用户/助手消息；宿主总计最多 4 轮模型调用和 8 次工具请求。输入不合法或缺 Key 为 InvalidInput（零出站）；HTTP 4xx 为 Rejected，5xx/断连/坏包/不支持的响应/超预算为 Unknown。成功返回 AssistantResponse 的 content 与工具列表，不接受任意工具名或把自由文本解析成可执行命令；错误和 Debug 不包含正文、Key、完整端点或原始供应商响应。
- MCP 采用显式开启的本机 Streamable HTTP JSON 响应子集，绑定字面 127.0.0.1 的随机端口，用进程随机 Bearer 凭据；无新依赖、无外部工具客户端、无脚本执行。开启绑定当时项目/打开代际，仅开放上述四工具；前端只在明确连接设置中展示本次连接信息，凭据不进入项目、模型、日志或工具结果。关闭/换项目/reload 作废旧凭据及后续操作；Host/Origin、请求大小/超时/并发、初始化/版本与工具 schema 必须在传输边界验证。
- 此处冻结技术边界，不把尚未落地的助手/MCP 控制 DTO 当成可调用 API；第二批基于首批实际共用服务冻结其控制接口再派发。2026-10-27 匿名 AnySearch、MCP 官方传输页面和 OpenAI 官方工具调用页面均连接失败；未取得当日规范页面证据，不宣称最新规范或真实供应商兼容验收。需以真实回环 JSON-RPC/HTTP 与合成模型工具调用验明支持子集，并记录限制。
- W2c 必测：本地未同步编辑后的旧图请求拒绝、请求/权限 ABA、跨项目/load 迟到、预览不改图、整批失败零半状态、协作许可 CAS 与撤回、媒体注入拒绝、整体撤销重做、未知提交与确认恢复/reload、保存/退出门；随后同一模型/外部 MCP 四工具结果一致、未授权零请求、取消与物理资源、真实窗口完整交互。W2b 已关闭回归全部保留；W2c 已于 2026-10-28 关闭，见 [阶段验收](REVIEW.md#w2c-阶段验收2026-10-28)。

### W2c 助手与 MCP 控制协议（2026-10-28，修订 3，已实现并验收）

共用图服务、来源门和实际图围栏已有候选实现。助手及 MCP 必须使用 authorize_tool_source / enqueue_tool_call / tool_output / validate_tool_source，工具定义统一来自 workbench_tools/schema.rs；不得直接读 generation 缓存或另写执行器。begin_tool_activity 返回由真实 worker 持有的 RAII 票据，最多 4 个物理活动；begin_tool_attention 的逻辑关注票据独立，未知结果须保留到用户明确确认。两者纳入同一退出初终检，跨撤权/换图仍保留实际资源，只有各自拥有方结束才释放。cancel_tool_request 只终结该能力的指定排队请求；cancel_tool_requests 用于整个来源关闭。已提交交付记录不会被取消回滚。

助手使用独立的 prototype_workbench_assistant IPC、moe-workbench-assistant-v1 channel 和 prototype://workbench-assistant 通知。MCP 控制使用 prototype_workbench_mcp / moe-workbench-mcp-v1 / prototype://workbench-mcp。两个 Tauri 命令参数均为 { documentRevision, command }，只允许实际 workbench 窗口，沿用当前 W2a session/W2b document，不另起 attach；state 可传 null documentRevision，其他操作必须匹配当前 document。父子桥 envelope 与 tools 一致，通知只有 { revision }；父桥注入 document、精确解析所有字段、合并通知并封闭迟到回包。所有 ID、版本、水位、null 和错误脱敏规则沿用前文。

~~~ts
type AssistantPreset = {
  id: string; label: string; protocol: string; endpoint: string;
  defaultModel: string; credentialAvailable: boolean; supported: boolean;
};
type AssistantBinding = {
  context: ProjectContext; presetId: string; model: string; endpoint: string;
  catalogRevision: number; transmissionAllowed: boolean;
};
type AssistantRun = {
  id: string; requestId: string; revision: number; source: ProjectContext | null;
  presetId: string; model: string;
  status: 'queued' | 'running' | 'waiting_tools' | 'succeeded' | 'failed' | 'cancelled' | 'unknown';
  delivery: 'not_sent' | 'unconfirmed' | 'response_received';
  resourceBusy: boolean; acknowledged: boolean; message: string | null; code: string | null;
};
type AssistantState = {
  revision: number; documentRevision: number; documentSession: string | null;
  context: ProjectContext | null; catalogRevision: number; presets: AssistantPreset[];
  bindingRevision: number; binding: AssistantBinding | null;
  runs: AssistantRun[]; activeResources: number; exitBlocked: boolean;
};
type AssistantCommand =
  | { type: 'state' }
  | { type: 'authorize'; context: ProjectContext; catalogRevision: number;
      expectedBindingRevision: number; presetId: string; model: string }
  | { type: 'revoke'; context: ProjectContext; expectedBindingRevision: number }
  | { type: 'submit'; context: ProjectContext; catalogRevision: number;
      bindingRevision: number; requestId: string; prompt: string }
  | { type: 'cancel' | 'acknowledge'; runId: string; expectedRunRevision: number };
type AssistantReply = {
  state: AssistantState;
  receipt: { operation: Exclude<AssistantCommand['type'], 'state'>; requestId: string | null; runId: string | null } | null;
};
type AssistantResult = { ok: true; reply: AssistantReply } | { ok: false; code: AssistantError };

type McpState = {
  revision: number; controlRevision: number; documentRevision: number; documentSession: string | null;
  context: ProjectContext | null; enabled: boolean; serverId: string | null; endpoint: string | null;
  clientConnected: boolean; activeResources: number; exitBlocked: boolean;
};
type McpCommand =
  | { type: 'state' }
  | { type: 'start'; context: ProjectContext; expectedControlRevision: number }
  | { type: 'stop'; expectedControlRevision: number }
  | { type: 'connection' };
type McpReply = {
  state: McpState;
  receipt: { operation: 'start' | 'stop'; serverId: string | null } | null;
  connection: { serverId: string; endpoint: string; token: string; protocolVersion: '2025-03-26' } | null;
};
type McpResult = { ok: true; reply: McpReply } | { ok: false; code: McpError };
~~~

- AssistantError 为 ToolsError 加 stale_catalog / stale_binding / unsupported_preset / credential_unavailable / transmission_denied / run_unavailable / resource_busy；run.code 只允许 provider_rejected / transport_unknown / source_changed / cancelled_locally / invalid_tool / limit_reached / start_failed / editor_unavailable 或 null。McpError 为 ToolsError 加 stale_control / server_unavailable / resource_busy / start_failed。只能返回固定码，不返回原始 HTTP/模型/线程/系统错误。
- 助手目录与凭据继续复用现有 generation 接收的真实 preset_catalog 和原进程 Key owner，不能读环境、磁盘或另建凭据库。增加窄只读 Chat 配置解析方法时须保留实际协议、端点、目录来源代际和缺 Key 检查；只支持现有 openai-compatible Chat 子集，offline-fixture 必须不可发送。解析所得 Key 仅由内部 Rust 绑定/worker 使用，不进入任何 DTO/Debug。catalogRevision 来源沿用已有 owner 发布/Unknown 封闭路径，不能以端点/模型字符串相等代替来源复验。
- authorize/revoke 对独立 bindingRevision 做 CAS（初始 1，每次成功都推进）；授权绑定项目/打开代际/document/目录来源及所选预设和模型，不修改伙伴 Chat 绑定。配置 Key、选择预设和打开面板都不授权外传。显示实际 chat/completions 目的地址及发送内容后，用户明确允许才可 authorize；选择与已授权绑定不一致时禁止发送。
- 每次 submit 仅发送用户该次指令、通过共用围栏取得的图摘要/节点目录及本轮工具结果，不携带过去伙伴或助手对话。prompt 为 1–4096 Unicode 字符，允许普通多行/制表；空白指令拒绝。run.source 在初次实际 read_graph 后固定，准备前为 null；初次 read_graph/list_node_types 也走同一队列。每次最多 4 个模型 HTTP 请求、总计最多 8 次图工具请求（含准备），一次模型返回最多 4 工具；跨轮调用 ID 不得重复，工具调用参数经共用 ToolCall 校验，不执行自由文本命令。
- 助手每进程累计最多 64 次 submit，requestId 不重复，最多 1 个运行中的 worker；runs 保留至多 64，正文总量有硬上限。网络线程、初始同步等待与工具等待都使用有界期限（工具等待最多 15 秒），不能无限等待 editor。每次实际出站前复验绑定/目录/能力，队列服务由共用门再验，最终发布再验；取消、撤权、换项目、reload 或来源改变后禁止后续请求和迟到内容发布。HTTP 出站及结果分类用已实现 assistant 适配，不自动重试 Unknown。
- 运行终态与编辑提交分开：预览不是已应用，工具 committed 须等到 applied 或明确未知才能告诉模型“已应用”；取消不回滚之前已确认的草稿。cancel 只停止本地后续出站/接纳并终结本运行未服务请求，不承诺远端停止；resourceBusy 直到真实 worker 结束。已登记 unknown 保持关注直到显式 acknowledge；取消/撤权/换项目不把 unknown 洗成可静默退出的 cancelled。acknowledge 不释放仍在途物理资源，也不代替工具交付确认。
- AssistantReply 的 state 命令只允许 receipt=null；authorize/revoke 的 receipt 中两 ID 均 null；submit 的 requestId 必须回显且 runId 非 null；cancel/acknowledge 的 runId 必须匹配命令而 requestId=null。run.message 仅最终已接纳的模型文字，最多 8000 字符；未知/失败只显示固定原因。UI 按 run.source 和本地编辑代际标识旧画布回答，不能把旧结果自动写入新图。
- MCP 默认关闭。start 明确授权向连接的本机 MCP 客户端开放当前画布摘要和四图工具，权限固定在本次 project/openGeneration/document，协作许可仍独立、默认预览；使用 getrandom 产生至少 256 位进程 Bearer token 与不可猜 session，绑定 127.0.0.1:0 的实际端口，只开放 /mcp。stop 和所有 start/stop CAS 使用独立 controlRevision，活动状态更新不改变该水位。换项目/reload 自动失效 token/能力；新 start 必须重新授权，不从项目文件恢复服务。
- MCP 仅支持固定 2025-03-26 Streamable HTTP JSON 响应子集：initialize、notifications/initialized、ping、tools/list、tools/call、notifications/cancelled；GET 返回 405，不宣称 SSE；DELETE 结束当前 MCP 会话并终结其未服务请求，不回滚已提交图。最多一个已初始化客户端会话，后续请求核对 Mcp-Session-Id 与协议版本；tools/list 使用共用 schema，tools/call 通过同一来源能力入队并等待匹配输出，不能把 WorkbenchState 完整 state/project 或恢复正文回给客户端。
- TCP 请求只收有 Content-Length 的单个 HTTP/1.1 JSON POST，禁 Transfer-Encoding/重复关键 Header/流水线复用，响应 Connection: close；Header 最多 8 KiB、JSON 请求最多 512 KiB，读取/写入超时 5 秒，图工具等待最多 15 秒，并发连接最多 2。Host 必须精确匹配绑定的字面回环地址与端口，存在 Origin 的浏览器来源请求全部拒绝，无 CORS；每次含初始化都要求本次 Bearer token。协议/参数错误使用固定 JSON-RPC 错误，工具业务拒绝使用 isError，不泄露原文；解析、排队、提交和回应前都复验 session/能力。真实 HTTP/JSON-RPC 回环须覆盖初始化、发现、四工具、无权限/错 session/远端 Origin、超限、关闭、取消与未知；不宣称支持未测的外部客户端。
- MCP connection 仅 start 成功回包或实际 UI 显式 connection 读取可非 null，state/通知/工具结果均不得携带 token。connection 的 receipt 为 null；start/stop receipt 匹配 operation/serverId。控制器关闭立即撤回 token 和后续入队资格，活动 worker 仍持有实际资源直到结束；空闲监听不阻止正常退出，接受新的连接活动必须经过共同退出门。未完成 RPC/图交付会阻止静默退出；不能用 stop 清除已提交交付记录。
- 前端继续分别验证真实父窗口、同源、session、请求 ID、状态版本和当前 document。模型运行与 MCP 控制独立于工具泵：后两者只发控制命令，任何图读取/修改都由已接通的 tools 围栏完成。助手发起、状态未知、撤权/取消、提案预览/整体撤销、MCP 开关/连接信息、正常退出已实际真窗验收；该批于 2026-10-28 关闭，见 [W2c 阶段验收](REVIEW.md#w2c-阶段验收2026-10-28)。

## 工作台助手与 MCP（2026-10-25 目标边界，W2c 已按此实现）

用户明确保留裁剪版创作工作台的 Agent 聊天和 MCP，用于按需启用 AI 优化工作流，并复用现有 API 预设。W2c 已按以下边界实现本机回环助手与本机 MCP；真实供应商、外部 MCP 客户端、旧动画图发布/导出与质检执行仍未交付。具体 IPC 与权限以 W2c 已交付契约为准。

- 复用 PresetRegistry 的配置、凭据引用、解析与版本检查，由宿主为工作台解析所选预设；助手和生成节点可分别绑定用途。已有 Chat/ImageGeneration 用途不等于已支持工作台工具调用或视频协议，按接线需求补齐用途/能力映射，不伪称现有枚举已覆盖。模型供应商凭据只在宿主适配边界使用，不作为图稿、助手正文、工具回包或 MCP 返回字段。
- 内置助手围绕当前工作台项目工作，上下文来自获准的图快照、节点能力、参数和显式选定的素材/结果。复用预设不自动读桌宠聊天或私密记忆，也不继承伙伴发送许可；用户启用工作台 AI 时按所选项目、用途和预设建立相应调用上下文。
- 画布工具初步包括读取图、查询节点能力、校验草稿、提交一组节点/连线/参数修改。内置助手和 MCP 入口调用同一受信实现；MCP 用于让已连接的外部 AI 操作获准画布，内置助手可以直接使用所选 API 模型，不依赖外部 Codex/Agent。MCP 对外连接方式及是否接入外部工具服务须按具体实现评估，不默认扩成任意命令或脚本执行入口。
- AI 输出为修改建议或类型化编辑请求；宿主复验项目、图版本、当前编辑权限、节点与端口规则，再由既有草稿命令层提交。默认展示修改预览，用户启用协作编辑后可以直接应用受控草稿修改；一组修改应可整体撤销，批次校验失败不留下半组修改。切项目、重置、退出及迟到结果沿用归属与版本保护。
- 草稿编辑与生成运行分开。若用户后续要求助手执行生成，须进入同一任务提交/取消与结果回执通道；不能以连线变更、优化完成或 MCP 调用成功冒充生成成功，未知结果不自动重发。正式素材采用与动画发布复用各自的提交裁决。

## W2b 生成任务契约（2026-10-27，已验收）

本节对应已实现并通过合成回环/真实桌面验收的 W2b，证据见 [W2b 验收](REVIEW.md#w2b-阶段验收2026-10-27)；真实供应商尚未验收。预设复用既有 PresetRegistry 发布的非秘密目录与配置校验，运行层已追加 VideoGeneration；宿主另记项目/用途授权和原进程凭据 owner。聊天传输的 ExternalInput 带聊天上下文，生成不复用该输入或调用聊天发送。保留 Rust/Tauri/Vue/React 分层和既有依赖，不引入新 SDK、全局凭据库或第二套项目文件格式。

接口修订 2 的独立审查及后续实现审查已关闭授权排序、项目生命周期、结果采用、视频查询失败、物理票据与未知发布封闭等缺陷；采用使用下述宿主原子提交，不沿用早期缺少前置版本的 authorize/revoke 或仅在前端采用结果的接口。

### 预设、授权与来源

- 目录来自当前受信伙伴应用实际发布的非秘密预设配置，不扫描存档、不读取环境 Key、不从前端虚构预设。仅向工作台投影下述 PresetSummary，离线夹具明确不可生成。宿主使用既有 PresetConfig/PresetRegistry 校验和解析，新增 VideoGeneration 用途；图片和视频各自绑定用途，不更改伙伴的聊天绑定。
- 工作台显式选择预设，并确认本项目、用途、模型与发送范围后，宿主才为该用途签发进程内授权。模型默认取预设值，用户可为该用途明确填写媒体模型；这是项目级绑定，不回写伙伴配置。端点只能由选中预设的受信配置解析，命令不能自填 URL、Header、Key 或凭据引用。
- 进程 Key 只可在宿主原授权 owner 内解析，并在用户明确授予工作台使用后交给生成适配。工作台不能读取 Key，也不继承伙伴的 allow_transmission。目录/绑定须显式显示凭据是否可用，缺 Key 拒绝；不把空 Key 隐式当作匿名联网许可。API 预设页面仍是现有目录投影，不宣称已建全局库。
- 宿主为目录维护单调 catalogRevision，内部固定原伙伴身份、选择代际、实际配置版本和独立凭据代际；更换 Key、清 Key、撤权、切伙伴及 A→B→A 都使旧授权失效，不能仅比较端点/模型字符串。读取、提交、实际出站前、远端查询及结果发布均复验来源；失效后禁止新增出站与结果采用，已发请求按准确取消/未知语义保留。用户可重新选择并授权，不能自动重绑最新伙伴。
- 只外传用户明确提交的提示词、所选模型、固定尺寸和视频时长。项目图仅传给本地宿主校验；不发送完整项目、连线、未选素材、伙伴人设、聊天或记忆。W2b 支持文字生成图片/视频；素材编辑、多图输入和任意工具执行不在此协议内。

### 项目身份与本地快照

- 在 WorkbenchState 的受信同步边界内维护项目身份、打开代际、已校验图版本以及任务退出保护；不能用 W2a revision、前端 projectEpoch 或文件里的 version 代替。项目 ID 是宿主分配的 opaque 字符串，打开代际是宿主单调值，均不由 JSON 文件恢复成权限。另保留 documentRevision（初始为 1）和 documentSession（初始为 null）作为实际 iframe 装载围栏；它们不从项目文件恢复。
- sync_project 复用既有 v1 项目及媒体预算校验，接纳完整的本地图快照。首次接纳分配 context；随后要求精确 expectedContext，节点/连线定义实际变化才推进 graphVersion，视口平移缩放不推进。保存不换项目身份；成功新建/替换、iframe 失去本地图后的显式恢复必须使旧项目打开代际及授权失效。单纯隐藏/切页不换代际。新旧状态变更与任务接纳/退出终检在同一受信同步边界串行，不能先放行 Quit 再登记网络资源。
- W2b 的图快照仅供任务来源复验，尚不开放工具改图。W2c 在同一身份/版本服务上扩展图读取/校验/成组编辑，不能另建互不相认的图权威。前端每次提交和采用前同步当前图，并捕获本地 projectEpoch、editEpoch 与桥 session；异步阶段任何实际编辑/换图/断桥都禁止旧回调写回。
- 生命周期映射固定如下：W2a discard/replace 成功时，在同一锁内作废 context、图快照及各用途授权，推进宿主打开代际；失败不变。普通 continue_editing 仅使保存/编辑票据失效，不换项目身份。每次实际 iframe load 后，由 Vue 父桥以新 W2a session 调用 attach；attach 在宿主同一锁内推进 documentRevision 和打开代际、作废 context/授权及旧逻辑保存票据，并推进 W2a 项目 revision，使旧页命令失效；保留原 dirty、物理保存资源和全部任务。即使原图 clean，也不能沿用旧 context。父桥先捕获 W2a 的丢图恢复要求，attach 失败或未知时不开放生成；隐藏/切页不调用 attach。
- attach 用请求携带的预期 documentRevision 做 CAS，旧 load 的迟到 attach 不得覆盖新 load。同 session 已登记时仅允许当前 documentRevision 的幂等确认；当前装载仍须取得匹配成功回执或显式重读核实 documentSession 后才开放生成。父桥卸载前/每次派发前复验 load，所有后续生成命令在宿主复验 documentRevision；客户端 session 只关联实际装载，不单独授予权限。context 失效后仅当前已登记 session 可 sync_project 建立新 context。
- 每个任务永久固定提交时的 context、sourceNodeId、预设及授权版本。sourceNodeId 为 null 或已接纳图中的文本节点，非空时提示词必须等于该节点的文本内容；手工提示词用 null。图改变不改写在途任务来源，不自动插入结果。旧图结果可在同项目/打开代际内预览；采用要求同步后的当前 context 与来源完全一致，且当前授权仍有效。换项目的结果不能进入新图。
- result 读取仅提供预览/解码候选，不签发可延后使用的采用许可。浏览器完成媒体解码后调用 adopt_result，宿主在同一同步裁决内复验 document/context、原来源/预设/凭据及绑定版本、taskRevision、取消状态、退出门、节点/项目预算，构造并提交一个含该真实结果的新媒体节点，推进 graphVersion 和 W2a dirty/revision，返回新完整项目。提交是采用的线性化点：此前撤权则拒绝；此后撤权不回滚已经由用户采用的本地图。不能用“再查一次授权后由前端自由写图”代替这次原子提交。
- adopt_result 期间前端冻结全部图编辑并保留旧稿；仅匹配 session/本地代际/期望 context 的回执可将返回项目作为一次可整体撤销的修改应用，不能走会清空历史的普通导入。失败保留旧稿；未知不重发采用、不自行解锁。显式恢复时先读 state，再用 read_project 读取匹配当前 context 的受信项目，由用户明确选择恢复后收口未知锁。查询本身不改图，不证明采用或保存成功。采用成功在宿主内同时标记任务 acknowledged 并释放独立结果缓存，结果字节仍作为项目内容受 W2a 保存保护。
- 真正发送 adopt_result 前，前端通过 DesktopBridgeController.prepareExternalEdit 复用 W2a begin_edit 匹配回执取得正常编辑租约；不会将外部结果提交绕过为自由编辑权限。已有独立恢复锁、保存/替换/继续编辑或握手在途时拒绝。取得租约后再复验本地代际与 W2a 状态，成功采用后的撤销/重做继续走同一编辑门。采用未知期间任何本地图 sync_project 都禁止，避免旧稿覆盖宿主恢复依据。
- 伙伴创建、切换、改名或配置发布为 Published/Unknown 时失效旧生成授权，Unknown 立即封闭生成凭据与后续接纳；Published 只有重新解析实际 owner 后才恢复可配置目录，不恢复旧授权。真实 HostWorker 命令及临时 buddies.v1 故障回归验证此边界，不以手动推进目录代际代替入口验证。

### 固定命令与线格式

新增 `prototype_workbench_generation { documentRevision, command }`，只允许实际 workbench 窗口。state 允许 documentRevision 为 null，以便父页初始化；attach 要求它等于当前 documentRevision；其余命令须等于当前已 attach 的 documentRevision。命令、嵌套对象、回包逐层拒绝未知字段。所有 revision、版本和代际均为正 JS 安全整数，溢出拒绝且不留下半状态。所有 null 字段都须显式传 null。

projectId/taskId/requestId/presetId 最长 128 ASCII 字符，使用 `[A-Za-z0-9][A-Za-z0-9:_-]{0,127}`；sourceNodeId 保持现有同一节点 ID 规则，不收窄冒号支持。session 使用现有 W2a 非空字符串规则并限 256 字符。progress 是 0–100 的有限百分比，未知为 null，不接受越界或 NaN。model 为非空、不含控制字符的最多 256 Unicode 字符；prompt 1–4096 Unicode 字符，允许普通多行文本及制表，拒绝 NUL/其余控制字符。尺寸枚举与时长规则见传输节。

```ts
type Purpose = 'image' | 'video';
type ProjectContext = { projectId: string; openGeneration: number; graphVersion: number };
type PresetSummary = {
  id: string; label: string; protocol: string; endpoint: string;
  defaultModel: string; credentialAvailable: boolean; supportedPurposes: Purpose[];
};
type BindingView = {
  purpose: Purpose; presetId: string; model: string;
  bindingRevision: number; catalogRevision: number; transmissionAllowed: boolean;
};
type TaskView = {
  id: string; requestId: string; revision: number; source: ProjectContext; sourceNodeId: string | null;
  purpose: Purpose; presetId: string; model: string; bindingRevision: number;
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'unknown';
  delivery: 'not_sent' | 'unconfirmed' | 'response_received';
  progress: number | null; resourceBusy: boolean; canRefresh: boolean;
  resultAvailable: boolean; acknowledged: boolean; code: string | null;
};
type GenerationState = {
  revision: number; context: ProjectContext | null; catalogRevision: number;
  documentRevision: number; documentSession: string | null;
  bindingEpochs: { image: number; video: number };
  presets: PresetSummary[]; bindings: BindingView[]; tasks: TaskView[];
  exitBlocked: boolean; activeResources: number;
};
type GenerationCommand =
  | { type: 'state' }
  | { type: 'attach'; session: string }
  | { type: 'sync_project'; expectedProjectRevision: number;
      expectedContext: ProjectContext | null; projectJson: string }
  | { type: 'authorize'; context: ProjectContext; catalogRevision: number;
      expectedBindingRevision: number; presetId: string; purpose: Purpose; model: string }
  | { type: 'revoke'; context: ProjectContext; purpose: Purpose; expectedBindingRevision: number }
  | { type: 'submit'; context: ProjectContext; bindingRevision: number;
      requestId: string; purpose: Purpose; sourceNodeId: string | null;
      prompt: string; size: string; seconds: number | null }
  | { type: 'cancel' | 'refresh' | 'acknowledge'; taskId: string; expectedTaskRevision: number }
  | { type: 'result'; context: ProjectContext; taskId: string; expectedTaskRevision: number }
  | { type: 'adopt_result'; context: ProjectContext; taskId: string; expectedTaskRevision: number;
      naturalWidth: number; naturalHeight: number; position: { x: number; y: number } }
  | { type: 'read_project'; context: ProjectContext };
type GenerationReceipt = {
  operation: Exclude<GenerationCommand['type'], 'state' | 'result' | 'read_project'>;
  context: ProjectContext | null; taskId: string | null; requestId: string | null;
};
type GenerationResult = {
  taskId: string; source: ProjectContext; purpose: Purpose;
  mimeType: string; bytes: number; dataUrl: string;
};
type GenerationReply = {
  state: GenerationState; receipt: GenerationReceipt | null; result: GenerationResult | null;
  project: { context: ProjectContext; projectJson: string } | null;
};
```

- authorize 就是用户独立允许发送的操作，点击前必须展示实际目的端点、用途、模型、发送内容与撤回入口；不在页面加载或预设选择时暗中调用。PresetSummary.endpoint 为宿主校验并解析后的 API 根，前端仅按固定用途展示其 images/generations 或 videos 目的路径，不接受用户改写。bindingEpochs 两种用途初始均为 1，即使没有绑定也保留；authorize/revoke 要求 expectedBindingRevision 精确匹配该用途水位，成功均推进（包括未授权时撤回），删除/新建/来源失效同样推进而不重用，阻止旧 authorize 越过后来的 revoke。revoke 立即失效该用途授权，取消其未结任务的本地结果接纳。
- 界面所选预设/模型与当前用途已授权绑定不一致时，提交保持禁用并要求明确更新授权；不能展示新选择的端点/模型，却继续使用旧绑定发送。授权状态须关联实际 catalogRevision、bindingRevision 和当前选择，配置编辑本身不签发许可。
- receipt.operation 必须匹配命令，submit 的 requestId 必须原样返回，其他操作 requestId 为 null；submit/cancel/refresh/acknowledge/adopt_result 的 taskId 非 null。sync_project/authorize/revoke/adopt_result 的 receipt.context 为操作后的 context，cancel/refresh/acknowledge/submit 则为任务 source，attach 为 null。state/result/read_project 的 receipt 为 null；仅 result 命令的 result 可以非 null，仅 adopt_result/read_project 的 project 可以非 null。
- adopt_result 的自然尺寸须为 1–100000 的整数，位置为绝对值不超过 1000000 的有限数；这些是解码测量值，不授予素材合法性，宿主仍复验其缓存的真实媒体字节与签名。宿主分配不冲突的新节点 id，固定 type 为任务 purpose、title 为“生成的图片/视频”、metadata 为该结果内容/真实字节数/MIME/自然尺寸及 success，显示宽高按自然比例缩至最大边 480、每边至少 1；任何容量/节点校验失败不得标记任务已采用。前端不得把任意 projectJson 或任意候选媒体传给 adopt_result 逃过结果来源检查。
- submit 先校验授权、来源、图版本、参数和容量，再登记任务并启动适配；返回只证明任务受理。requestId 仅做同项目/打开代际内的重复检测；同 ID 不二次出站，也不隐式重试。任务 id 由宿主签发，不能由 requestId 推导权限。前端未知提交通过 state 中的 requestId 和 source 找对应回执关联，不得据“列表暂时没有”自动重发。
- result 只返回匹配任务的内嵌媒体候选；不接受远程 URL 或任意路径。它不是正式素材发布，也不能清媒体 dirty。acknowledge 仅用于明确放弃任务关注/独立结果缓存，不证明图已采用或文件已保存；实际采用只走 adopt_result。unknown 的放弃须有明确提示，不能通过普通查询、取消保存或新建项目暗中完成。
- 错误使用 `{ ok: false, code }`，成功使用 `{ ok: true, reply }`；IPC 和父子桥共用这层结果。code 冻结为 W2a 七种桥错误，以及 `stale_context / stale_catalog / stale_binding / stale_task / invalid_project / invalid_parameters / unsupported_preset / credential_unavailable / transmission_denied / capacity_exceeded / duplicate_request / task_unavailable / result_unavailable / resource_busy / exit_in_progress`。TaskView.code 只允许 `cancelled_locally / source_changed / provider_rejected / transport_unknown / invalid_media / capacity_exceeded / start_failed` 或 null；不透出第三方响应、原始异常、凭据或系统路径。
- React 与 Vue 仍严格校验同源及实际 contentWindow。生成使用独立 channel `moe-workbench-generation-v1`，沿用已经就绪的 W2a session，无第二套 ready/init。请求精确 `{ channel, type: 'request', session, id, command }`，回复精确 `{ channel, type: 'reply', session, id, result }`；id 为该 channel 内单调正安全整数。父桥要求当前 W2a load/session 已就绪且宿主 attach 成功，调用 IPC 时注入自己保存的 documentRevision，并绑定异步回调的发起 load；旧页回包不能给新页建立 context 或授权。attach 仅由父桥生命周期发起，子页 command 白名单不包含 attach；子页不能自填 documentRevision。父桥 attach 后须重读 W2a 项目状态并转发，子页不得以装载前的旧 revision 发起 sync_project。
- 父页在 attach 收口及每次有效重读后向本次子页推送精确 `{ channel, type: 'state', session, state }`，state 为 GenerationState；当前读取失效时可为 null，只表示生成连接不可执行，不能清采用未知锁。React 必须消费该推送，不能要求用户再次查询才完成连接或看到任务终态。双方所有回执/读取/推送共用 revision 水位，迟到低版本不回退；同版本异内容失败封闭。父桥失效后仍保留显式 state 恢复通路，先核实宿主 documentSession 与当前 W2a session，再恢复执行资格，不能让“重新读取”永久停在 stale_session。
- 生成快照不得广播正文或配置。可新增事件 `prototype://workbench-generation`，只含 `{ revision }` 失效通知；父页按实际窗口鉴权重读。事件不作为权限证明。前端也可合并有界本地 state 查询，状态查询不会发起供应商请求；远端 refresh 由用户明确点击。读取失败立即使对应展示不可执行，不能继续消费旧授权。父子桥单次最多 4 个在途请求，sync_project 最多一个，禁止自动重发变更。
- 状态重读的界限针对并发与重复通知，不是整个页面生命周期只允许两次读取：最多一个在途读取加一个待刷新标记，连续后续任务变化仍需呈现；查询与通知合并，卸载/换 load 终止旧轮。成功但未采用的结果也必须有明确“放弃结果”入口；只关闭预览不等于处置任务，不能让不采用的用户被退出门永久卡住。

### 传输子集与任务终态

- 新传输放在共享桌面适配层；输入仅为不可变生成输入和当前任务凭据，不含 ExternalInput。复用既有 HTTPS/字面回环 HTTP 校验、无代理、无重定向、无重试、连接与总超时策略，出站由宿主登记的票据驱动。适配不签发权限，不决定图提交，也不向浏览器返回鉴权头。
- 端点只接受预设给出的 `/v1`（可有受信前缀）或以 `/chat/completions` 结尾的既有聊天端点，从该固定根派生 `images/generations`、`videos`、`videos/{id}` 与 `videos/{id}/content`；不接受任意相对路径或从服务响应取得下一跳 URL。视频 provider id 只允许有界 ASCII 字母/数字/下划线/短横线，作为单个路径段构造。
- 图片子集：POST JSON `{ model, prompt, n: 1, size }`，只接纳 `data[0].b64_json` 内嵌结果，禁止跟随响应 URL。尺寸仅 `1024x1024 / 1536x1024 / 1024x1536`。视频子集：POST multipart 纯文本字段 `model/prompt/size/seconds`，接纳有 id 的 `queued/in_progress/completed/failed`；用户 refresh 对固定 id GET 状态，completed 后由宿主 GET 同源 content。视频尺寸仅 `1280x720 / 720x1280`，时长 4/8/12 秒；图片 seconds 必须为 null。无附件 multipart 可用现有 HTTP 依赖编码，正文不得突破固定字段或注入边界。
- 以上是本项目明确支持的协议子集，模型名由配置给出，不硬编码当前可用模型或宣称所有兼容网关支持。2026-10-27 官方文档搜索及页面读取遭遇 TLS 连接失败，未取得当日页面证据；实现必须先经真实回环 HTTP 验证，真实供应商兼容/账户可用性仍待实际授权验收。参考入口为 [图片接口说明](https://developers.openai.com/api/docs/guides/image-generation) 与 [视频接口说明](https://developers.openai.com/api/docs/guides/video-generation)，这些链接不作为本次已在线核实的证据。
- 本地 queued/running 反映任务进展；delivery 单独表示发送证据。提交 POST 的 HTTP 4xx 证明本次请求被拒，可为 failed；视频 POST 已有 id 后，状态查询/content 的任何 4xx、5xx、断连、坏包或超限都只证明本次读取失败，任务转 unknown 并保留原 id/提交证据/关注保护，可显式再次查询，不能伪造生成失败或解除退出门。只有匹配原 id 的供应商明确 failed 状态才能证明视频生成失败；返回不同 id 不得替换原关联。所有阶段的 5xx、断连/超时、成功状态但坏 JSON/未知 schema/超预算/不支持返回媒介均保守为 unknown；预检失败/线程未启动可证明 not_sent。仅拿到完整、预算内、签名和 MIME 一致的内嵌结果才 succeeded。
- HTTP 构造须防正文越过边界：multipart 分隔符不得出现在任一字段中，模型值同提示词均不能注入附加字段；多行提示词不能为防注入而整体禁用。媒体 Content-Type 按精确 MIME token 解析并核对签名，拒绝 video/mp4evil、空内容和伪 MIME；图片按真实签名识别支持格式，视频只接项目已有格式。根 URL 拼接保持原 origin，即使原 path 以双斜线开始也不能因 URL join 变成新 authority。输入/响应的 Debug 必须隐藏提示词、媒体字节、完整 URL 与供应商 id。
- cancel 的语义是停止本地后续出站与结果接纳，不调用未经核实的远端取消/删除接口，也不声称退款或撤回已发送内容。已发送者保持 delivery 的真实证据并显示“已停止接收，远端可能仍在处理”。在途网络资源未结束时 resourceBusy 继续为 true；迟到成功不得覆盖 cancelled 或被撤权的结果。刷新只查询已知远端任务，unknown 提交没有 id 就不能凭空恢复，绝不再 POST。
- 已登记 unknown 的任务不会因为 cancel、来源失效、换项目或换装载变成可静默退出的 cancelled；这些操作只停止后续查询/采用，保留 unknown 和关注保护，直至用户明确 acknowledge。原任务及未结证据不可因重建图或目录而从列表消失。
- 每进程累计最多 64 个任务，最多 2 个物理请求，目录最多 32 项，提示词最多 4096 Unicode 字符、模型最多 256 字符。单图片原始字节 12 MiB、单视频 32 MiB；所有在内存保留的结果总计 64 MiB，接纳前预留容量，并包括取消后尚未释放的物理资源。图片 JSON 包络另限 17 MiB、视频状态 JSON 64 KiB；流式读体在分配前检查上限。项目仍为 96 MiB/128 节点/512 连线。容量不足显式拒绝，不淘汰未确认结果来伪造可用空间。
- 任一 queued/running、未确认 unknown、未处置成功结果或实际网络资源都阻止整应用静默退出；媒体保存/清空及旧动画处置不清任务。未知任务须显式 acknowledge，且只有物理资源释放后才可放行；cancelled/failed 在资源已释放后可关闭，不要求用户再放弃不存在的结果。退出初检、聊天/管理稿确认后的终检均检查任务，并聚焦同一 workbench 的任务提示；获得退出门后 sync/authorize/submit/refresh 和新编辑全部拒绝。切项目只失效旧结果采用及授权，保留旧任务的取消/放弃入口和退出保护。

### W2b 验收门

正式回归及同版真窗已覆盖缺 Key/未授权零请求、用途隔离、伙伴/Key/预设 ABA、端点和字段注入、来源节点/图版本/打开代际、重复提交及变更未知不重发、图片真实字节/视频排队与轮询/内容获取、4xx/5xx/坏包/超限、取消后迟到成功、项目切换、实际网络资源与退出初终检、结果明确采用/一次撤销、保存重开往返及 W2a 双稿保护。网络测试只用回环服务与合成 Key/PNG/WebM，真窗使用临时 data/profile；测试分层、具体覆盖与证据见 REVIEW，不声称真实供应商通过。下一阶段 W2c 扩展同一受信项目服务；W2b 的图快照只在 sync_project/采用等边界更新，不能冒充持续同步的助手/MCP 图权威。最终 W3 仍须同版集成收口。

## W2a 桌面桥接施工契约（2026-10-26，已验收）

本节约束 W2a 两侧接线；实现与阶段验收见 REVIEW。保留唯一 `workbench` 原生窗口与 main 的 `prototype_workbench { command: { type: "open" } }` 入口。Vue 外壳默认展示素材画布，以常驻本地 iframe 装入独立构建的 `workbench/index.html?desktop=1`；另一页保留既有 Vue 动画编排与编辑保护，切页和隐藏不卸载编辑器。主窗动作页及 Rust Animator 不变。Vue 构建不得编译 React 源码，不新增窗口或通用文件/网络插件。

### 窗口与消息

- React 桌面模式只通过 Vue 外壳代理固定项目命令，不调用伙伴、聊天、记忆、预设或任意 Tauri 命令。普通独立浏览器仍可本地预览和下载；带 `desktop=1` 时桥未就绪必须锁定编辑，不能退回浏览器保存并声称已保存。
- 消息 channel 固定 `moe-workbench-desktop-v1`。子页先发送精确 `{ channel, type: "ready" }`；父页回复 `{ channel, type: "init", session, state, theme, recoveryRequired }`。父页为每次 iframe load 分配新 session（非空随机字符串），`state` 是下述项目状态，`theme` 为 `{ hue, chroma, mode }` 或 null，`recoveryRequired` 为布尔值。双方必须同时校验实际 `event.source`、本地同源 `event.origin`、精确字段和 session；发送目标使用精确 origin，不用星号。ready 仅用于初始化，不授予调用权；旧 load/session 的回包不得生效。
- 父页在设置 iframe src 前安装监听，缓存早于 load 的 ready，等本次 load 的 session 和启动状态就绪后发送 init；重复 ready 只重发当前 init，不轮换 session。子页只在初始化或明确重建连接时接受 init，同 session 重发不得重置编辑/待决请求；已经建立连接后不能接受迟到的其他 session。首次 boot 的 ready 不能依赖父页已经收到 load。
- 请求为 `{ channel, type: "request", session, id, command }`，id 为本会话内单调正安全整数。父页只接受下述命令，限制请求体与并发量；回复为 `{ channel, type: "reply", session, id, result }`，result 精确为 `{ ok: true, reply }` 或 `{ ok: false, code }`，code 只用固定安全错误码。未知、超时或通道卸载不自动重发变更。
- 桥错误码冻结为 `invalid_command / invalid_reply / bridge_unavailable / bridge_busy / stale_session / unknown_result / request_timeout`；父子两侧仅接受此枚举，界面映射为固定用户文案，不显示原始错误码或 invoke 错误。父页已经派发的调用异常按 unknown_result 处理，不能假定未执行；无效回包与变更超时同样保留未知锁。请求和编辑意图队列必须有界，状态查询合并并发；恢复入口可用不能依靠自动重试变更。
- 状态与主题推送分别为 `{ channel, type: "state", session, state }` 和 `{ channel, type: "theme", session, theme }`。状态按 revision 单调接收；父页复用已有主题接收代际及启动补拉，React 只跟随，不能上报。卸载清理监听及待决请求。消息不得夹带伙伴身份、正文、路径或凭据。
- theme 为 null 只表示尚未取得初值；应用回到默认主题时仍转发完整默认三字段，不能用 null 代替复位通知。初值补拉与后续主题订阅均须接入；只注入 CSS 变量而没有实际样式变化不算主题验收。
- 卸载只使前端请求失效，不代表宿主变更未执行。父页跨 iframe load 保留已转交变更的未结/未知记录：存在旧请求未收口，或新页没有与 dirty/busy 对应的本地图时，init 的 recoveryRequired 为 true。该锁不由普通 state 查询或推送清除；新 session 在显式匹配版本的继续编辑、清空或经确认的项目替换成功之前不得编辑/保存。恢复握手须推进宿主版本使旧命令/保存票据失效，旧完成不能解除新会话的锁。界面不能把重载后丢失的内存图声称为已恢复；正常切页、关闭隐藏及重开不重载 iframe。

### 媒体项目命令与回执

新增固定 `prototype_workbench_project { command }`，仅实际 `workbench` 调用窗口可用，命令与嵌套形状拒绝未知字段。项目状态精确为 `{ revision, dirty, exitBlocked, busy }`；revision 是正 JS 安全整数。回复精确为 `{ state, receipt }`，普通命令 receipt 为 null。`prototype://workbench-project` 事件只含上述状态，不广播项目正文或回执。

dirty、busy 或 exitBlocked 任一可见变化都必须推进 revision；相同 revision 只能对应相同状态，接收方拒绝同修订不同内容。保存开始进入 busy 时推进版本，内部票据同时固定请求 expectedRevision 和开始后的版本；退出提示等仅呈现变化可推进版本但不擅自撤销已受理的保存票据，实际发布仍复验票据是否有效及退出门。保存完成/取消/失败退出 busy 也推进版本；继续编辑/替换/清空明确使旧票据失效。状态查询与事件不能代替变更调用的匹配回执，也不能解除前端独立在途/未知锁。

| command.type | 额外字段 | 行为 |
| --- | --- | --- |
| `state` | 无 | 只读当前媒体状态。 |
| `begin_edit` | `expectedRevision` | clean 时先标 dirty 并推进版本，确认后才接受首次实际图修改；退出已获放行或 busy 时拒绝。 |
| `replace` | `expectedRevision` | 为已验证的本地导入推进版本并标 dirty，使旧操作失效；用户确认替换后才提交，回包匹配后才替换本地图。导入提示仍需保存。 |
| `discard` | `expectedRevision` | 显式新建/清空当前媒体项目；推进版本、清 dirty/退出提示，不处置动画稿；只在匹配成功回执后清空本地图/选择/历史。允许 clean 项目显式新建。 |
| `continue_editing` | `expectedRevision` | 显式保留本地图、推进版本并置 dirty，取消媒体退出提示并使旧在途操作失效；clean 但回执未知时也允许保守恢复。 |
| `save` | `expectedRevision`, `projectJson` | 冻结本次媒体编辑、保留原 dirty，在原生另存为选择后写入；没有前端路径参数。下述写入规则与回执成立才清 dirty。 |

保存 receipt 精确为 `{ status: "written" | "cancelled", expectedRevision, committedRevision, fileName }`；`fileName` 在 written 时仅为文件名，在 cancelled 时为 null。expectedRevision 绑定发起版本，committedRevision 对应回复 state.revision；取消保留原图及 dirty。错误不伪造 written，失败保留草稿；成功保存只更新保存状态，绝不清空图或历史。前端须复验 session、请求、发起版本与本地项目/编辑代际，迟到成功不能清掉新稿。

保存入口按 W1 的 `moe-buddy-workbench-project` v1 格式与硬预算校验：最多 96 MiB UTF-8 项目，128 节点、512 连线，固定节点/字段/引用规则，媒体仅允许已支持的内嵌本地 data 内容，不按文档中的 URL 或路径读取资源。由 Rust 调用 Windows 原生保存选择器（可扩展已有 windows-sys feature，不新增依赖），只写本次显式选定的目标；临时文件写完并同步后发布，避免失败截断已有项目。busy 包含选择器和 I/O，不能持状态锁等待选择器；开始和提交复验版本/退出门，在途由内部操作票据绑定。并发保存拒绝；继续编辑使旧票据失效后，旧操作不得发布文件或清 dirty。发布与状态裁决之间须防止新操作穿插；无法确认写入时保持未知，不自动重试。

W2a 只建立媒体编辑租约和文件写入边界，图稿仍在本地编辑器，不能把该租约、project-format 或 graph-api 当作 W2c 的受信项目身份/图版本服务。首次实际修改前握手；选择、查看、视口、主题、切页及打开窗口均不标 dirty。保存/清空/替换在途及未知时锁住所有图变更（含键盘、参数、连续手势、媒体异步完成与撤销重做），只保留显式查询/继续编辑恢复。解析或媒体验证失败保留原图；异步导入期间的新编辑使旧导入失效。

逻辑保存票据与物理选择器/I/O 资源分开：显式继续编辑可使旧票据失效并解除逻辑 busy，但旧任务结束前仍占用唯一保存资源；再次保存、退出初检及退出终检均复验该资源。RAII 释放后，已无 dirty/busy 的资源等待提示随版本推进清除。取消保存保留原 dirty；dirty 的退出提示可以保留，前端不得把这种匹配 cancelled 回执当作未知。clean 保存取消及确认替换项目会清除已经过时的媒体退出提示。

父桥所有读取及变更回调都绑定发起 load；旧回包只能按归属收口自身记录，不能为新页建立初始状态或解除其恢复要求。跨 load 的单调状态水位仍保留，防止迟到旧事件或查询把新页初始化为 clean。本次装载须取得有效读取或事件后才能初始化。

既有同步 store 提交接口保留实际节点/布尔/校验结果语义，不将排队意图冒充已提交。上层捕获类型化编辑意图，等待许可后复验项目代际、实际编辑代际和目标仍有效，再同步提交；校验失败或无实际改动不预先取得编辑租约。手势按下只建立候选，首次有效位移才握手；手势结束/取消后不重放迟到动作，连续输入不得丢首字符或串到其他选中节点。异步文件/媒体导入绑定随实际图修改推进的编辑代际，不能仅凭 projectEpoch 判断仍有效；任何真实修改、替换、清空、断桥及新加载都按归属使旧候选失效。

### 退出与资源

既有 `prototype_workbench` 三字段状态继续只描述旧 Vue 编辑器，不能拿媒体回执清除它。宿主在同一同步边界协调旧稿、媒体稿和退出 owner：任一 dirty 或 busy 均阻止 Quit；仅两边都清且无在途才取得退出门，之后两边新编辑都拒绝。被阻止时仍恢复/聚焦同一个窗口，外壳呈现对应页的退出提示，两边都有稿时允许逐页处置。系统退出、聊天/管理稿后续确认与 owner 释放沿用既有规则；清空一个编辑器不是另一个的丢弃授权。

React 产物复制到 Vue dist/workbench，Vite 使用相对子路径。生产不依赖 dev server 或远程站；CSP 只增加本地 frame/self 与图片/视频需要的 data/blob，不放宽脚本、外网 connect 或任意文件读取。iframe 常驻，关闭窗口继续 hide；桌面主题跟随主窗。构建及一键试用脚本必须包含两个前端，使用临时 data/profile 及合成素材验收。

## 创作工作台界面与通知契约（2026-10-24）

本节继续描述旧 Vue 动画/生成编辑器。独立 `workbench` 窗口由新版主窗“工作台”入口打开，固定本地页面、默认隐藏，重复打开只恢复/聚焦同一窗口；关闭工作台隐藏并保留本次编辑。旧编辑器提供动画/生成画布、规则节点与模型连接参数界面，仍未接真实模型、素材处理、动画运行校验/预览/发布或旧图稿文件保存；React 媒体项目另按上节保存。图稿不归聊天/伙伴管理稿所有，不读取聊天凭据或获得其发送许可。

宿主 IPC 为 `prototype_workbench { command }`，严格拒绝未知字段；命令 `type` 是 `open / state / begin_edit / discard / continue_editing`，后三种带必填 `expectedRevision`。open 仅 main，编辑类命令仅 workbench，state 仅 main/workbench；pet 和未知来源拒绝。回复及 `prototype://workbench` 通知只含 `{ revision, dirty, exitBlocked }`，版本为正 JS 安全整数且单调，不包含图正文、路径、伙伴、聊天、记忆或密钥。窗口 capability 只提供事件监听/取消监听，不提供文件/网络/创建窗口或其他业务命令权限。

- 首次编辑先确认 begin_edit 才接受本地草稿命令；编辑定义、画布布局与在途动画分离，前端不执行生成或动画状态机。清空在途或未知期间锁定编辑，回包/事件单调处理；无业务回执时不得伪称清空成功。
- 时序边条件表单可以暂存未完成的类型/名称/比较值，明确标记未提交；“应用条件”原子提交整组字段。布尔相等条件显式保留 true/false，完成/循环边界条件不混入名称或比较值。切换选中对象、撤销等按界面提示放弃未应用表单，不能将其提交给另一条边。节点/画布访问器返回独立快照；复制在分配 ID 或写入历史前校验全部目标坐标，越界整次拒绝。
- discard 按精确版本从 dirty 转为 clean，并推进版本；本地两类草稿/历史只在对应成功或可证明完成的更新 clean 状态后清空。相同版本 dirty 查询不能证明旧 discard 未执行，不能据此提前解锁。
- 显式 continue_editing 对匹配版本的 dirty 状态可受理，不要求 exitBlocked；保留 dirty、清除退出提示并推进版本，使尚未执行的旧版本 discard 失效。若旧 discard 已先执行则恢复请求被拒，随后据权威状态收口；前端保留操作代际，旧失败回包不能重新锁住后来一轮编辑。未知操作不自动重发。
- 整应用 Quit 在丢弃聊天/管理稿及释放应用前检查工作台；dirty 时阻止退出、呈现工作台。清空工作台后需重新发起退出，沿用其他草稿确认，不能把一个窗口的清空当作其他草稿的丢弃授权。工作台退出门绑定有效 Quit 请求，取得门前校验业务上下文；取消、失败、陈旧请求按归属释放，已经确认进入应用关闭的门保持锁定直到进程结束。
- 系统 ExitRequested 在 worker 尚存活时进入同一 Quit 邮箱，不能通过 stop 直接释放应用跳过草稿保护。worker 完成收口后，最终退出才放行。

Tauri 2.12.4 的通用 Any 监听可接收按 label 定向的事件，`emit_to` 不作为读取授权。`prototype://snapshot` 因此只发送 `{ revision }` 失效信号，完整业务投影仅通过原 main 专属 snapshot/dispatch 回复返回。主窗合并通知重读，最多一个在途读取和一个待刷新标记；同 revision 也可触发重读，以保留宿主呈现/管理回执更新。成功的自动重读只协调权威投影，不清除命令错误；通知中的业务错误不替换原命令错误，显式重读和成功命令回执才按修订收口。释放监听后不消费迟到查询；pet/workbench 即便监听到失效信号，也不能取得完整快照。管理丢弃回执、撤权清理、Unknown 和迟到回包继续遵守原规则。

真实 Windows 窗口、编辑恢复和跨窗读取隔离证据见 REVIEW；界面通过不代表真实供应商或外部 MCP 验收，旧动画图保存/发布/导出与质检执行仍未交付。

### v2 浮窗排序补修（2026-10-26，已实现）

W0 独立审查确认业务 revision 属于各伙伴应用，不能拿它给所有浮窗全局排序；同业务 revision 也可能有新的关闭确认等呈现状态。bubble/menu 窄视图增加 `presentationRevision`，直接映射宿主现有全局呈现计数，不由前端猜测或重新计数。业务 revision 保留原义；三类通知仍只有 `{ revision }`，真正落地根据鉴权重读取得的呈现修订及请求代际判断，不能恢复正文事件。

气泡草稿队列在接受编辑时捕获完整伙伴/会话预期；切换作用域后取消旧队列，不把旧文本与新预期拼成请求。未同步正文最多保留四个稳定伙伴/会话槽位，目录修订推进后可以恢复到原伙伴/会话输入框，但不自动重新派发；派发仍要求当次用户意图和完整版本预期。撤权或卸载清除；晚到旧回执不能改写新输入或释放新作用域的发送锁。通知查询与显式查询共享排序及撤权保护，较新的同业务修订呈现可以生效。

主题的监听和启动补拉共享接收代际。查询期间收到有效新事件就丢弃旧查询，解除订阅/卸载后取消重试与应用；通过同一回调设置 html 及各窗 `.themed` 内联变量，不能仅写 html 后被容器默认值覆盖。实现及关闭证据见 REVIEW 的 W0/W1 阶段验收；此处不授予工作台上报主题或读取伙伴正文的权限。

## C 素材包与播放器施工契约（2026-10-19）

以下为已交付的阶段4/C现行契约，Windows工程及合成范围的证据与限制见[C验收](REVIEW.md#c-阶段验收2026-10-20)。素材是本地呈现数据，不是档案权威、模型输入或授权入口。新模块留在Tauri宿主适配；Animator及ClipPlayer继续使用现有运行层契约，核心不接触文件或解码器。

### 本地包与硬预算

首批包是一个目录，入口为 `manifest.json`，不接受压缩包、URL、HTML、SVG、可执行脚本或插件。清单UTF-8 JSON严格拒绝未知/重复字段及未知版本，字段为 `formatVersion: 1`、`id`、`version`、`label`、`clips`、`actions`、`defaultAction`。id及各Clip/动作ID为1至64字节ASCII字母/数字/下划线/连字符，版本为正JavaScript安全整数；label为1至64个非控制Unicode标量。各目录ID唯一，defaultAction及动作引用必须存在。

- 序列Clip为 `{ id, type: "sequence", frames: [{ path, durationMs }] }`，首版接受8位非交错静态PNG（灰度、RGB、索引色、灰度alpha及RGBA）；其他位深、Adam7及APNG明确报未支持，不冒称完整PNG支持。GIF Clip为 `{ id, type: "gif", path }`，帧时长取文件中的真实延时。动作是 `{ id, label, clip, mode: "once" | "loop" }`；宿主把它编译为现有Animator定义，不导入任意业务绑定、脚本或表达式。GIF内置重复次数不启动另一套循环。
- 清单最多64KiB；每包最多32个Clip、32个动作，每Clip最多256帧、全包最多512帧；单帧宽高各至多512，RGBA每像素4字节。单个编码文件最多8MiB，全包实际读取的编码数据累计最多16MiB（重复引用也计工作量）。每帧时长1至600000毫秒、单Clip总时长至多3600000毫秒；零时长明确拒绝，不猜FPS或静默钳制。
- 单包解码帧累计最多32MiB；旧包和候选同时驻留至多64MiB像素，另设至多8MiB可控解码/合成临时缓冲，编码缓冲也须有界。计数、乘法、累加均在分配/解码前检查，不能先收集全部帧再检查预算。OS解码器内部开销单独说明，不把应用可控像素预算宣称为进程RSS硬上限。
- 资源路径只允许包根下相对路径、正斜线分隔；拒绝空组件、`.`、`..`、反斜线、绝对/盘符/UNC/设备路径、冒号、控制字符和根外解析结果。不跟随包内symlink/junction/reparse重定向；须在实际打开/读取边界复验，不能只对文本做normalize。Windows从本地盘根逐段持有目录句柄，禁止写入/删除共享；包根句柄覆盖整次加载，内部父目录及文件句柄覆盖实际读取，句柄路径直接核对、不重新跟随名称解析。每条绝对目录链最多128个组件，超限在打开前拒绝。素材读取只读、不递归扫描、不中转到业务存档，不自动复制或修改来源文件。
- 格式头、尺寸、帧数、矩形及实际字节内容都须验证，扩展名不证明格式。PNG不支持APNG时明确拒绝。GIF必须正确处理调色板、透明、局部矩形、交错及disposal 0/1/2/3；保留/清背景/恢复上一帧用可断言的像素夹具验证。坏流、未支持语义、截断和超预算保留错误链并明确拒绝，不交付部分包或伪造播放成功。

预算补充：512边长同时约束GIF逻辑画布、局部矩形和每张合成输出。32MiB计全部Clip的完整RGBA帧，不只计算局部图块；64MiB含旧包及唯一候选，不能并发准备第二个候选。8MiB临时额度含合成画布、disposal=3备份、解压/过滤/LZW工作区及向不可变帧转换时的额外副本；当前编码文件缓冲最多8MiB，清单另计64KiB，累积读取工作量仍为16MiB。解析器自身的额外压缩数据副本计入临时额度，所有容量须在创建前有界。

首版GIF合成明确采用透明呈现策略：初始画布全透明；disposal 0/1保留，2将上帧局部矩形清为RGBA全零，3恢复绘制上帧之前的画布。透明下标不覆盖已有像素，其他像素alpha=255；LSD背景色不作为不透明窗底。该策略须在README及独立像素夹具一致声明，不把系统GDI+不同背景结果当作通过。GIF原始延时不按浏览器习惯钳制。

### 播放与资源所有权

原生命中区域清除失败是独立故障锁：保留旧帧/区域及Unknown证据，非恢复命令在副作用前拒绝，不能用播放清掉错误。只允许显式停止/卸载在原生清除实际成功后解除锁；宠物掩码回包、旧暂停入口、后台tick和只读刷新不能解锁。builtin显式暂停/继续和旧TogglePause均核验实际状态与活动票据，停止/卸载后保持empty帧。关闭确认一经受理即失效既有加载候选，同轮取消关闭不会使候选重新有效。

已验证包是不可变资源；播放实例单独持有票据、游标、模式与暂停状态。prepare核对Clip ID、版本、时长和能力，不停止旧通道。advance只消耗注入毫秒并回报下一个边界，按变长帧区间决定画面；前端只绘制权威帧，不用GIF标签、CSS动画、墙钟或requestAnimationFrame再推进动作。

候选加载失败不得改变旧包、旧动作或稳定伙伴身份；完整验证成功后才停止旧通道并发布新包。停止确认失败则保留故障锁，不宣称切换成功。成功停止释放播放持有的帧/票据，已加载目录可保留以供显式重播；卸载、成功替换与宿主退出还须释放旧包的像素、解码器及前端画面缓存。测试分别证明通道引用和包引用归零，不以暂停冒充释放。晚到的旧包帧、旧加载结果和卸载后的回包不得复活旧资源，宿主资源代际与前端异步代际须对应。

本批只选择当前进程的呈现包，不扩展buddies.v1或恢复文件格式，不默认落盘素材路径或绑定。换皮/播放/暂停/卸载不改变PetIdentity、buddiesRevision、人设/模型版本、私密记忆、会话、Key或发送许可。主窗的素材选择意图仍须捕获并在执行/发布时复验B的完整context；宠物窗只获呈现数据，不新增伙伴目录或业务权限。具体IPC见下节，不提供无上下文的文件读取或任意路径取帧接口。

### C 跨端接线契约

本批选择入口采用Tauri已有原生拖放事件：用户将素材包目录或其中的manifest.json拖入主窗素材区域，前端在接收事件时固定完整B context和当前资源代际，明确派发一次加载意图。不新增对话框插件或依赖，也不需要路径编辑表单；不能借素材动作消费buddyCommit或清B管理稿。只在此受控导入命令接收路径；要求本地磁盘绝对路径，拒绝UNC/远程/设备根，不能把D的业务data-dir变成可从前端指定。路径不进入响应、宠物窗、错误正文或档案。测试用临时路径显式调用同一入口，不新增生产测试后门。

- `prototype_material_state` 为main/pet可读的纯呈现查询；返回 `MaterialState`，字段严格为 `revision, resourceGeneration, playbackGeneration, source, pack, actions, actionId, status, loading, decodedBytes, frameCount, error`。前三项为正JS安全整数；source是 `builtin | package | empty`；pack为null或 `{ id, label, version }`，actions为 `{ id, label }[]`，actionId为string或null；status是 `playing | paused | stopped | faulted`，loading为bool，decodedBytes/frameCount为非负有界整数；error为null或固定安全 `{ code, message }`。不含路径、伙伴信息、票据或业务正文。状态变更事件 `prototype://material` 只向main/pet发布同一投影，revision单调，旧查询/事件不得覆盖新状态。
- `prototype_material_command { command, context }` 仅main调用，执行时复验B完整context；command使用 `type` 判别，所有命令必含 `expectedResourceGeneration` 和 `expectedPlaybackGeneration`。类型为 `load { path } | play { actionId } | pause | resume | stop | unload | builtin`，附加字段按该类型严格解析。回复 `{ ok, state, error }`；state为上述MaterialState，error为null或现有安全Failure形状。C错误只处理C意图，不解除B Unknown或改变业务状态。load立即返回已受理/拒绝；最终成功/失败由状态事件或重读体现，loading结束不等于加载成功。失败保留旧包和播放，安全error给出明确原因。
- 首次加载只保留一个后台任务及一个有界结果通道，读取/解码不占用HostWorker循环。后台持有私有加载序号、原始context、资源/播放代际与取消标记，仅返回不可变候选；HostWorker发布前复验所有绑定以及退出/撤权状态。loading期间其他load/play/builtin明确Busy；stop/unload、伙伴切换、撤权和退出使候选失效，不得以新context续用旧请求。候选未结束前不启动第二个加载；取消合作检查点覆盖读取/解码主要循环，迟到结果只释放。退出先失效并收口后台任务，再按既有确认链释放，不能卡住B草稿/退出邮箱或虚报已释放。
- 沿用 `prototype://frame` / `prototype_frame`，`FrameSnapshot` 扩成严格必填 `{ resourceGeneration, playbackGeneration, presentationSequence, source, clipId, frameIndex, width, height, paused, faulted }`。代际/序号均为正JS安全整数；source同上，builtin固定clipId=`idle-four-frame`且320×320，package使用真实Clip及0至255帧索引，empty时clipId/frameIndex为null、width/height为0。停止/卸载/单次结束发布显式empty帧，不能用第0帧冒充仍在播放。资源代际在成功装包、卸载或恢复builtin时推进；播放代际在实际新播放与停止时推进，同包重播也不能复用；presentationSequence在帧/暂停/故障/空状态改变时全局单调推进，不因切包或伙伴切换重置，耗尽拒绝而不回绕。
- `prototype_material_pixels { frame: { resourceGeneration, playbackGeneration, presentationSequence } }` 仅pet调用；只复制与三项完全匹配的当前package帧，返回Tauri原始二进制Response（RGBA，长度恰为当前width×height×4、最多1MiB），其他来源或陈旧请求明确拒绝。不接路径/Clip索引，不给任意资源读取能力。pet最多一个在途取帧、一个最新待处理描述；绘制前再次复验三项及组件代际。无效/卸载回包立即丢弃，不缓存全包或独立计时，不自动重试同一失败令牌。
- 原 `prototype_set_hit_mask` 保留width/height/alpha，并增加必填frame三元组；仅pet可写，宿主在实际原生应用掩码时复验当前三元组，失配不得更新。停止/卸载立即清除旧命中区域；empty清空使用1×1零alpha及对应empty帧三元组，拒绝empty下非零alpha。加载新包和同包重播均不能被迟到掩码覆盖。原pet/tray暂停仍只操作当前呈现，不返回业务context；主窗新素材控制走上述带context入口。
- 前端只保留一张源RGBA、一份在途二进制及必要的当前/待替换Canvas/ImageData；应用可控呈现副本合计上限16MiB，显示backing宽高各至多1024并等比缩放，命中掩码至多256×256。不得为每个Clip/帧按窗口或DPI复制画布。停止/切包/组件释放要清空旧Canvas尺寸并丢弃像素引用；后台及IPC生成使用有界队列，单次二进制最多1MiB。上述是应用可控缓存预算，不声称浏览器/IPC引擎或整个进程RSS硬限。

既有测试猫只作为builtin呈现，正式包使用同一Animator驱动真实SequenceClipPlayer；复用必要的只读帧视图，不开放可变播放器或绕过stop的资源替换。prepare得到的新目标在停止旧播放后必须仍可start，这是现有Animator的实际调用顺序，不允许修改内核顺序掩盖适配错误。

## B 角色档案与实例管理施工契约（2026-10-18）

以下为阶段3/B现行跨端接口，实施与验收状态见REVIEW。A会话契约继续适用，不接受缺字段的旧主窗命令兼容旁路。

- 主快照增加必填 `activeBuddyId: string|null`、`buddiesRevision: number`、`buddies: { id, label, profileRevision, personaRevision, modelRevision }[]`，以及当前受信档案的 `activeBuddyPersona: string|null`。后者用于未配置模型时显示和编辑已有的人设，不返回其他伙伴正文；无活动伙伴或撤权时为null。实例ID为非空ASCII安全标识，最多64字节；最多8个伙伴，显示名最多64个Unicode标量且不允许控制字符。修订是正的JavaScript安全整数，耗尽明确拒绝。撤权后活动ID为null、列表为空；列表不授予私密数据或外传权限。
- `buddiesRevision` 是受信注册表的选择/档案栅栏：创建、切换及已提交的档案/绑定配置变更均推进，A→B→A不得回到旧修订。档案、人设和模型配置分别有版本；人设与模型配置的实际内容和版本必须同属一个受信提交，不能只在界面计数。模型预设选择也纳入对应伙伴的绑定，恢复不由全局最后设置覆盖。
- `prototype_dispatch` 保留 `command`，另增加必填 `context: { expectedBuddyId: string, expectedBuddiesRevision: number }`。所有主窗业务命令，包括关闭/确认/撤权和管理面板操作，均在执行时复验此上下文；缺失、旧修订或另一伙伴明确拒绝为NotExecuted，不改变当前身份。现有会话命令还须复验自己的会话ID/目录修订，伙伴上下文不能替代A的校验。
- `prototype_management_draft_state` 同样携带必填 `context`，并增加必填 `kind: none | general | buddy_create | buddy_rename`；主快照 `managementDraft` 同步增加此字段，回执仍仅 `{ version, dirty }`。`dirty=false`只允许none，`dirty=true`必须是其余三种；每次编辑或种类变化推进版本。受信邮箱更新及最终消费都要绑定伙伴与选择修订，旧同步不能污染另一伙伴或使旧关闭确认有效。只读快照可无上下文；原生窗口/托盘动作由宿主取得当前受信上下文，不允许WebView借窗口命令绕过业务校验。
- 新增 `create_buddy { label, persona, expectedManagementDraftVersion }`、`switch_buddy { id }`、`rename_buddy { label, expectedManagementDraftVersion }`，均经上述context进入。创建/改名表单属于受保护管理草稿；提交只可消费同伙伴、同选择修订、同种类且精确版本的对应dirty表单，不能借保存清掉其他编辑。版本为非负安全整数。提交期间仍保留退出保护，禁止先将邮箱标clean再开始I/O；成功仅清匹配的提交版本，更新编辑保留，失败或Unknown不清稿。切换仍拒绝任何未保存管理稿。新建成功选择新伙伴；新ID由受信注册服务签发，前端不提供ID/路径/继承来源。初始模型未配置且没有凭据/发送许可。人设后续编辑沿用模型配置入口并推进绑定版本，改名仅推进档案版本；本批不提供复制私密经历或删除入口。
- 创建/切换要先确认本地执行与展示已结束、没有待处置存储错误或关闭确认；除上述精确匹配的本次创建表单提交外，不得带着未保存管理编辑切换。Unknown沿用A的合法隔离资格，只隔离旧请求，不解锁存储或管理未知。草稿同步成功后才能切换，失败保留原选择和文本。原实例及其未提交聊天草稿有界保留；关闭聊天只处理当前伙伴当前会话，退出进程保护全部伙伴全部会话以及管理草稿。
- 宿主保持全局单调 `presentationRevision`；伙伴内部的应用修订不得重置全局快照排序。前端所有缓存、预期版本、操作未知锁及异步回填至少按伙伴ID/选择修订隔离；聊天缓存进一步按会话ID隔离。发起时捕获context，不能在回包时用“当前伙伴”替换。新伙伴的模型表单、记忆/诊断视图及API Key输入不能从旧伙伴回填，释放、撤权和显式丢弃后的旧回包无效。
- 外部请求保持原应用私有票据，另外由宿主保存准确的所属实例；拒票不消费另一实例pending，不把结果投递给当前活动伙伴。配置/人设改变仍复验原有来源、版本与许可，不靠新注册表绕过既有业务服务。切换不是取消证明，不能把旧Unknown改成Ready或自动重发。
- 档案存储由共享适配负责有版本的有界元数据、排他写入、预期版本发布和准确I/O处置；旧档案明确绑定 `offline-companion`，新实例身份永不复用。档案含非秘密模型/人设及版本，但不能恢复运行权或接纳任意路径。API Key和发送许可仅属于对应实例的本次进程，不默认复制或恢复；重新打开应用须重新显式配置凭据/许可。
- 注册表不是记忆后端或素材管理器。仍用现有私密身份隔离、原文稳定域和授权复验；原A的全根容量、留存、pending保护及旧格式恢复要求不放宽。换皮、播放/暂停与窗口可见性不得改实例ID；正式素材实现留给4/C。

首批集成后的细化要求：

- ID严格使用首字符ASCII字母/数字，其余字符只允许字母、数字、点、下划线或连字符；名称非空且不含控制字符。人设非空白、最多4096个Unicode标量，允许LF/CR/TAB而拒绝其余控制字符，保留D/A已接受的多行人设；不能让旧合法设置因新增档案校验而无法恢复。
- 注册表编码单帧最多256KiB，发布时current与pending分别有界，不能在大小检查前无界读取。`buddies.v1`成为B档案与非秘密配置的唯一权威；旧settings仅用于明确首次接入，不能在后续启动、配置保存或旧宿主入口中覆盖B绑定。
- 已接入B后注册表缺失必须拒绝，不能据“没有buddies.v1”自动重做迁移、回退修订或遗失伙伴目录。首次接入证据须持久化且有界，既有实例目录/注册痕迹也需复验；坏档、未完成接入及缺失文件保留现场。该要求不宣称能抵御整套存档被恶意一致回滚。恢复的档案版本须满足 `personaRevision ≤ modelRevision ≤ profileRevision ≤ buddiesRevision`；预设目录ID、实际绑定及恢复后可选择ID必须一致。
- 同一宿主持有一个共享存储门面及根写锁，串行复用同一个LocalMemory和全根预算；有界保留已打开的各伙伴应用实例，切换只改变受信选择，不以销毁重建应用丢草稿或重置运行水位。不得把共享锁句柄开放给前端或任意调用者，用同根第二个独立写者绕过排他锁。
- 切换前准备/验证目标，成功发布注册表后再发布活动投影。配置同样先做无副作用预检，以档案的实际发布回执为准推进内存绑定；已发布但内存应用失败须报告准确已提交/未知并封闭不一致运行，不回写旧配置伪造回滚。pending/write/sync/publish失败保留现场；确定未执行与已有副作用必须分开。恢复先确认注册表完整，再按匹配身份加载数据及版本，凭据/发送许可清空。
- 注册表的 `NotPublished/Published/Unknown` 仅描述该文件发布结果，不能单独推断整次操作的 `NotExecuted/Settled/Unknown`；目标准备、来源登记、历史恢复及运行配置可能有独立回执或失败。宿主须保留错误链并复验所有实际副作用，不能将包裹的存储Unknown因注册表未发布而降格为未执行。
- 创建前检查未完成档案发布；准备发生来源/原文副作用后失败，保留一个有界的候选身份、已有回执和待处置状态，并阻止再次签发新身份。不能丢掉候选应用后继续制造不可选择的原文目录直到共享预算耗尽；不自动删档或续发。跨重启也须识别待处置候选，保留现场并拒绝继续创建。
- 候选准备的保证沿用下文F.4/F.5及MEMORY的既有平台边界：必须先完成候选文件sync_all，再开始来源/原文准备；目录同步成功、不可用和实际调用失败分别报告，不能丢弃候选阶段的同步结果。Windows目录同步不可用时按FileSyncedDirectorySyncUnavailable交付，不声称新目录项可抵抗掉电或已实现跨文件掉电事务；实际文件/目录同步失败停止准备并保留现场。进程中断与有界故障恢复是当前验收范围，突然掉电后防重签不在已保证范围。清候选使用独立I/O阶段，不能把已发布后的清理失败描述成“发布未完成”。此处澄清既有保证，不引入新依赖或用不可用的目录同步条件禁用Windows创建。
- 注册表Unknown冻结选择与新业务，但不能封死既有实例的安全处置。提供按已知实例、私有票据及预期草稿版本约束的只读检查、原请求回执收口、撤权和显式退出丢弃窄入口；不能开放任意普通业务访问。退出仍先保护全部伙伴草稿，允许用户取消或明确确认后正常退出，不用整体销毁对象代替确认。
- Unknown下撤权成功仍发布完整撤权投影：清空伙伴/会话目录、当前人设、聊天正文与草稿水位、预设/记忆/诊断、提交回执和凭据，不得只改revoked标记而沿用旧快照。前端保持严格校验；全局撤权入口不依赖打开管理面板。后续退出只接受匹配该撤权快照修订的空伙伴上下文，旧修订或其他伙伴继续拒绝；不解除注册表Unknown，也不开放普通业务。
- Unknown期间，已知活动实例的管理草稿元数据同步也属于受限处置：仍复验完整既有context、kind、递增版本及确认水位，不接受正文或改变业务配置。不能因为普通业务被封闭而拒绝该同步，导致前端flush永远失败、取消/确认退出都无法送达；新编辑继续使旧确认失效。
- 首次接入状态的复验覆盖新旧全部公共适配入口：配置读取/保存、应用打开及伙伴门面均检查注册表、onboarded、candidate、实例痕迹与pending。缺档或中断时不得从旧settings回退或创建空memory；兼容入口不能成为绕过B恢复拒绝的路径。
- 旧应用打开也不能仅凭没有settings就判断首次使用：已有chat目录内容或memory.pending即是存档证据。原memory.v1缺失必须拒绝，不能创建替代日志；该检查复用首次接入的同一窄校验。RawLocal本身的独立原文契约不变，桌面恢复夹具需具备真实桌面档案原有的记忆日志。
- `prototype_window` 的主窗 `show_chat | hide_chat | quit` 请求增加必填 `context`（与业务派发同形），排队后在执行时再核验，缺失或陈旧即拒绝。主窗发起上下文不得由宿主补取最新值；WebView退出保留原context直到退出意图实际受理。原生窗口/托盘事件由受信宿主捕获上下文。宠物窗仅保留原有呈现/聚焦入口，`show_chat`只请求聚焦受信主窗，不返回伙伴目录或正文；宠物窗不接收业务派发、hide_chat或quit，不通过新增只读业务接口获取上下文。
- 管理稿丢弃和后续隐藏/退出是不同回执：丢弃已完成但窗口效果失败，回复须含已提交丢弃回执及后续错误和准确disposition。全伙伴Quit最终回复取全部提交后的最新快照，不能返回提前构造的close_result；不依赖事件必达来补齐调用结果。

### B 档案提交回执与编辑协调（2026-10-19）

快照新增必填 `buddyCommit`，为 null 或 `{ kind, fromBuddyId, fromRevision, toBuddyId, toRevision, managementVersion }`。`kind` 取 `create_buddy | switch_buddy | rename_buddy | configure_model | select_preset | bind_chat_usage | update_connection`，与共享夹具 `buddyCommitKinds` 一致。ID 遵循伙伴规则，修订是正安全整数，`toRevision` 等于 `fromRevision` 加一，`managementVersion` 为非负安全整数。宿主在档案持久化和运行绑定完成后签发最近一次动作的回执。创建和改名使用精确提交版本，其他动作捕获受理时的管理状态版本。回执只含控制信息，在启动或撤权时为 null。Unknown 仍按原请求核查。

普通快照修订推进仍不能使旧排队编辑取得新context。当前操作的成功回执若精确匹配发起伙伴/修订、动作、管理版本及仍有效的本地编辑代际，可协调到回执指定的新context并消费相应成功结果；事件先到、调用回复先到或丢失后重读均按同一证据处理。无匹配证据或已有更新编辑时保留文本与退出保护，不清API Key输入或回填旧配置。成功模型保存须正常清除已提交的密码输入并退出脏状态，不要求用户随意再改一个字符才能继续。

伙伴切换意图在首次点击时固定完整context，草稿/管理状态同步的每个等待边界都复验同一context，不能同步完成后重新取较新修订派发。创建/改名的事件和调用回复共用精确提交证据与本地编辑代际；创建成功后的活动身份变化不能先清掉提交后新增的表单。新增稿保留其未提交性质及退出保护，不自动套用到另一伙伴。

创建/改名提交正文、表单快照、编辑信号及管理保护版本还须在首次等待前一同捕获。聊天或管理同步等待后若表单/版本已改变，取消本次提交并保留新稿；不能把旧正文与等待后取得的新版本拼成一份提交。用户再次显式保存时重新捕获当前完整意图。

宿主在自己的成功配置/预设提交后，将匹配旧context的现有管理状态受控绑定到新context，保留尚未消费的dirty/kind/version；不把更新编辑当作已保存，也不放行旧context队列。前端显式点击保存可以在当前获准context下重新同步当前表单作为新的用户意图；这与后台旧队列自动改用新修订不同。创建/改名沿用精确提交版本的消费。故障测试针对当前buddies权威文件及真实提交阶段，不能继续用旧settings文件制造不相关故障。

### C1 应用级连接预设与用途配置契约（2026-11-28）

连接预设是应用级受信目录：连接拥有名称、协议、服务地址、地址种类和凭据，不拥有模型与参数；伙伴的聊天用途引用连接，并独立保存模型与受支持参数。目录规则在 `moe-chat-app` 的 `ConnectionCatalog`，地址与参数校验在运行层 `ConnectionConfig`，文件与旧档兼容由 `moe-desktop-adapters::BuddyStorage` 收口。首批只接通聊天用途：Vue 页面由 C2、HTTP 发包由 C3 接入；连接测试命令与用途复制粘贴见下文 [C2 小节](#c2-连接测试与用途复制粘贴2026-11-28)，跨重启记住 Key 不在契约内。

**地址种类。** `endpointKind` 为 `complete` 时保存的是历史完整端点，原样发送、永不追加路径；为 `service_root` 时保存服务根地址，由运行层 `ConnectionConfig::chat_endpoint` 按协议解析出唯一的完整聊天请求路径（当前只适配 `openai-compatible`，追加 `/chat/completions`，尾随斜杠不重复，其余协议返回 `UnsupportedCapability`）。服务根地址不得本身已是 `/chat/completions` 结尾的完整路径，追加聊天路径后也不得超过地址长度上限（2048 字节），两者都在创建即拒绝，避免重复追加或写出无法绑定的连接。旧档内联端点一律按完整端点处理。

**宿主命令。** 四条命令仍只从 main 窗口经 `prototype_dispatch` 进入，携带与其他业务命令相同的 `context`；`apiKey` 字段必须出现，取字符串或 null。

```json
{ "kind": "create_connection", "name": "DeepSeek", "protocol": "openai-compatible",
  "endpoint": "https://api.deepseek.com", "endpointKind": "service_root",
  "expectedConnectionsRevision": 1, "apiKey": "sk-synthetic-example" }
{ "kind": "update_connection", "id": "conn-0123456789abcdef0123456789abcdef", "expectedVersion": 2,
  "expectedConnectionsRevision": 4, "name": "DeepSeek", "protocol": "openai-compatible",
  "endpoint": "https://api.deepseek.com/v1", "endpointKind": "service_root", "apiKey": "" }
{ "kind": "delete_connection", "id": "conn-0123456789abcdef0123456789abcdef", "expectedVersion": 3,
  "expectedConnectionsRevision": 5 }
{ "kind": "bind_chat_usage", "connectionId": "conn-0123456789abcdef0123456789abcdef",
  "expectedConnectionVersion": 2, "model": "deepseek-flash",
  "parameters": [ { "name": "max_tokens", "kind": "integer", "value": "512" },
                  { "name": "temperature", "kind": "number", "value": 0.3 } ],
  "persona": "合成人设", "allowTransmission": false }
```

- `create_connection`：标识由存储签发（`conn-` 加 32 位十六进制），调用方不提供；`apiKey` 为非空字符串时设置本次进程凭据，null 或空串表示暂不设置。凭据按连接自身的协议、地址与地址种类保管，不以协议能否解析出聊天地址为条件。只改动连接目录，不签发 `buddyCommit`。
- `update_connection`：按连接版本与目录修订做 CAS。地址、协议或地址种类变化时 `apiKey` 为 null 被拒绝，不把旧凭据发往新地址；空串清除、字符串替换。引用该连接的伙伴随之推进模型配置版本并按新地址重新绑定，请求地址变化或清除 Key 时它们的发送许可被收回；有引用伙伴存在在途请求、或任一引用用途（包括尚未加载的伙伴）解析不出合法聊天地址时整次编辑不执行。推进了档案版本时签发 `buddyCommit.kind = update_connection`。
- `delete_connection` 在仍有伙伴聊天引用时返回 `connection_in_use`。错误信息与快照 `connections[].usedBy` 列出全部引用位置。C1 通过改绑释放引用。如果这是目录里唯一的连接，先新建替代连接，再逐一改绑列出的伙伴。引用归零后可删除，宿主同时清除该连接的进程凭据。
- `bind_chat_usage`：把 `context` 指定的当前伙伴的聊天用途绑定到连接，模型与参数只属于这位伙伴，`persona` 随同一次提交写入档案。`expectedConnectionVersion` 必填，取用户选中连接时快照里的 `connections[].version`：未被引用的连接改址只推进连接版本、不推进任何伙伴修订，伙伴上下文的栅栏拦不住仍显示旧地址的表单，所以宿主与存储在任何提交之前都按这个字段复验，同一 ID 的版本不一致时返回 `connection_stale`，旧 ID 已删除时返回 `connection_not_found`（即使同名重建），两者均未执行，原绑定、许可与本次进程 Key 保持不变；复验先于发送许可的 Key 前置检查。`allowTransmission` 每次显式给出，为 true 时所引用的连接必须已有适用于其当前协议、地址与地址种类的本次进程 Key。协议解析不出聊天地址的连接在此以 `connection_protocol_unsupported` 拒绝。成功签发 `buddyCommit.kind = bind_chat_usage`。伙伴已引用连接时，旧的内联 `configure_model` 被拒绝，`select_preset` 只有重复选择当前连接是空操作、选择其他预设被拒绝（`usage_bound_to_connection`），不把连接用途覆盖回内联端点。

参数线格式为 `{ name, kind, value }`，`kind` 取 `number | integer | boolean | text`；整数用十进制字符串，避免超出 JavaScript 安全整数范围丢精度。名称有序、不重复、至多 16 个；允许集合与范围沿用运行层预设扩展参数（`temperature`、`top_p`、`frequency_penalty`、`presence_penalty`、`max_tokens`、`seed`、`reasoning_effort`），未审核的参数拒绝而不静默忽略。

**快照字段。** 主快照新增三个必填字段；撤权后目录为空、用途为 null。

```json
"connectionsRevision": 4,
"connections": [ { "id": "conn-0123456789abcdef0123456789abcdef", "name": "DeepSeek",
  "protocol": "openai-compatible", "endpoint": "https://api.deepseek.com",
  "endpointKind": "service_root", "version": 2, "hasApiKey": true,
  "usedBy": [ { "kind": "buddy_chat", "buddyId": "offline-companion", "buddyLabel": "离线验收伙伴" } ] } ],
"chatUsage": { "source": "connection", "connectionId": "conn-0123456789abcdef0123456789abcdef",
  "endpoint": "https://api.deepseek.com/chat/completions", "model": "deepseek-flash",
  "parameters": [ { "name": "max_tokens", "kind": "integer", "value": "512" } ] }
```

`hasApiKey` 只报告本次进程是否持有凭据。`chatUsage` 是当前伙伴的用途（未配置模型为 null）；`source` 为 `connection` 或 `inline`，后者表示历史内联端点，此时 `connectionId` 为 null、`endpoint` 原样来自旧档。既有 `modelSettings.endpoint` 同步给出解析后的完整请求路径，`modelSettings.hasApiKey` 取当前用途实际使用的凭据来源。前端类型、命令构造器与严格解析在 `apps/moe-buddy-tauri/src/core/protocol.ts`、`apps/moe-buddy-tauri/src/core/snapshot.ts` 与 `apps/moe-buddy-tauri/src/core/types.ts`，字段清单由 `apps/moe-buddy-tauri/src/core/contract-fixture.json` 冻结；缺字段或出现未知字段仍整份拒绝。

**凭据、许可与撤权。** Key 归连接所有，只存在于宿主进程内存，并与录入时连接自身的协议、服务地址与地址种类一起保管；连接任一项变化后旧 Key 自动失效，不会被发往新地址，目录已发布而档案未完成的情形也一样（此时范围已变的凭据立即作废，随失败命令提交的新 Key 不保存；宿主缓存的模型设置与 Key 镜像按存储现状重新解析，`modelSettings.hasApiKey` 与 `connections[].hasApiKey` 一并报告为 false）。协议能否解析出聊天地址不参与凭据保管：非聊天协议的服务根地址等合法连接照常保存、轮换与清除 Key，`connections[].hasApiKey` 如实报告；聊天适用性在绑定用途或发送时单独检查，解析不出聊天地址即拒绝。发送许可以伙伴为单位、绑定连接的确切范围，并以可用的 Key 为前提：清除 Key 会收回全部引用伙伴的许可，连接用途在发送受理前复验可用 Key，缺失时以 `api_key_required` 拒绝且不登记本轮。重开应用恢复连接目录与各伙伴的模型、参数，Key 与许可一律不恢复；撤权清空全部连接凭据，快照中的连接目录与用途一并清空，此后的连接命令一律以 `authorization_revoked` 拒绝。快照、存档与下文样例都不含 Key 正文；在使用处复制粘贴只应包含连接 ID、模型与参数，凭据始终由原连接在本次进程提供。

**错误码。** 以下拒绝均为 `not_executed`：`connection_invalid`（名称、协议、地址或地址种类不合法）、`connection_context_stale`（目录修订已变化）、`connection_stale`（同一连接 ID 的版本已变化；`update_connection`、`delete_connection` 与 `bind_chat_usage` 都按发起时看到的连接版本复验）、`connection_not_found`、`connection_in_use`（仍被引用）、`connections_full`（目录上限 64）、`connection_revision_exhausted`、`connection_protocol_unsupported`（协议解析不出聊天地址）、`invalid_parameters`（参数线格式不合法）、`unsupported_parameter`（不在允许集合或超出范围）、`usage_bound_to_connection`、`api_key_required`、`buddy_storage_unavailable`。沿用既有码：`model_configuration`、`buddy_context_stale`、`buddy_profile_stale`、`request_pending`、`authorization_revoked`；目录或档案发布结果为 `Published` / `Unknown` 时为 `buddy_storage_failed` 且处置 `unknown`，宿主同时收回发送许可并撤销生成资格。

**工作台凭据边界。** C1 仅接入伙伴聊天用途。工作台的生成和助手共用宿主的凭据投影。伙伴改绑到应用连接后，这个投影报告 `credentialAvailable: false`，图片授权返回 `credential_unavailable`。旧内联档案沿用既有工作台授权流程。

**存档格式与旧档兼容。** `connections.v1` 与 `buddies.v1` 同根并共用 `.buddies.lock`；目录单帧至多 256 KiB，经 `connections.pending` 同步后改名发布。涉及两份文件的提交固定先发布目录、后发布档案，已发布的档案永不引用未发布的连接；目录已发布而档案未完成时，引用伙伴的实例被封闭而不是沿用旧地址。任一 pending 文件存在、连接文件缺失而档案仍有引用、或引用的连接不在目录中，都保留现场并拒绝打开。

```json
{ "version": 1, "revision": 4, "nextVersion": 5,
  "connections": [ { "id": "conn-0123456789abcdef0123456789abcdef", "version": 2, "name": "DeepSeek",
                     "protocol": "openai-compatible", "endpoint": "https://api.deepseek.com",
                     "endpointKind": "service_root" } ] }
```

`buddies.v1` 载荷 v1（历史内联绑定 `{ endpoint, model, presetId }`）原样可读，打开不写任何文件；新提交一律写 v2，连接用途保存为 `{ connectionId, model, parameters }`，每个参数记为 `{ "kind": "number | integer | boolean | text", "value": … }`。两种载荷都不含凭据或发送许可。旧伙伴改用连接时，先以 `complete` 种类和 `modelSettings.endpoint` 新建连接，再 `bind_chat_usage`。

**供 C3 使用的解析入口。** `AgentRuntime::dispatch_external` 交出的 `ExternalInput` 中，`endpoint()` 已是解析后的完整聊天请求路径（历史完整端点原样），`model()` 为用途模型，`parameters()` 为用途的受支持参数；`ExternalRequest::connection_id()` 给出本次请求引用的连接，宿主据此选择该连接的进程内 Key。`ChatApplication::chat_usage_settings()` 只读返回当前生效的非秘密用途配置。传输适配据此组装请求，不自行拼接或再追加路径。

**验收对应。** 空目录新建连接、两个伙伴共用且参数独立、修改一方不影响另一方、重开恢复非秘密配置、编辑连接传播到全部引用伙伴、删除前列出引用、重开清除 Key 与许可、旧档（v1 载荷与含消息会话）仍可打开，以及绑定携带选中时的连接版本（未被引用的连接改址后，旧版本的绑定未执行且原绑定与许可不变），见 `crates/moe-desktop-adapters/tests/connection_catalog.rs` 与 `crates/moe-chat-app/tests/connection_usage.rs`；宿主命令、错误码、重开与回环核对实际请求路径，以及过期绑定表单、非聊天连接保存与轮换 Key、改址轮换后的实际请求头、目录单独发布后旧 Key 失效，见 `apps/moe-buddy-tauri/src-tauri/src/prototype.rs` 的连接测试。界面证据由 C2 提供。

**聊天请求传输（C3，2026-11-28）。** 传输只按 `ExternalInput::endpoint()` 原样发出，不拼接或追加路径。JSON 请求体为 `model`（用途模型）、`messages`（人设作 `system`，每条获准私密记忆作一条 `user` 资料，随后是会话中的用户与助手事件，故第二轮请求含第一轮的用户消息与回复）、`stream: false`，以及用途的全部受支持参数：按类型保真，整数是 JSON 整数而不是线格式的十进制字符串，数值仍是数值，文本仍是字符串。用途未设 `max_tokens` 时沿用回复上限 2048。`model`、`messages`、`stream` 属宿主字段且最后写入，任何参数不能覆盖；参数允许集合已由运行层校验，传输只做编码，无法表示为 JSON 的取值在发送前以确定失败拒绝。Key 无法构成请求头时返回本地确定失败，回环收到零次请求，更换 Key 后可在原会话显式发送。状态映射：401/403 为确定失败（认证），其余 3xx/4xx（例如模型被拒）为确定失败（请求被拒），5xx、断连与不带可用文字的 2xx 为未知；重定向不跟随。每次调用只发一个请求，会话处于未知时应用拒绝新的发送。回环证据见 `crates/moe-desktop-adapters/src/transport.rs` 的测试（路径、参数类型与值、第二轮历史、拒发零连接、错误 Key、错误模型改正后显式重发、未知只到达一次、重定向不跟随）与 `apps/moe-buddy-tauri/src-tauri/src/prototype.rs` 的连接测试（完整宿主链路上的路径、连接 Bearer、参数正文、第二轮历史、`transmission_denied`/`api_key_required` 零连接、错误 Key 与错误模型的可定位提示、未知只交付一次并阻止重发）。真实服务的两轮对话验收属于 C4。

### C2 连接测试与用途复制粘贴（2026-11-28）

C1 的连接命令自本批起接入界面：「设置 · API 预设」维护连接目录，「伙伴 · 能力」用连接用途表单绑定连接并独立保存模型与参数，「对话」页展示当前连接并可显式测试。新增的宿主命令只有 `test_connection`；聊天传输按上文 C3 契约发送当前用途的参数。

**宿主命令 `test_connection`。** 仍只从 main 窗口经 `prototype_dispatch` 进入，携带与其他业务命令相同的 `context`，字段清单由 `contract-fixture.json` 的 `connectionTestFields` 冻结。

```json
{ "kind": "test_connection", "id": "conn-0123456789abcdef0123456789abcdef",
  "expectedVersion": 2, "expectedConnectionsRevision": 4,
  "model": null, "parameters": [] }
```

- 只测试**已保存**的连接，按 `id + expectedVersion + expectedConnectionsRevision` 做与编辑、删除相同的复验。凭据由宿主取该连接本次进程的可用 Key（仍按连接自身的协议、地址与地址种类保管），没有可用 Key 时不带凭据探测。命令里没有任何 Key、人设、历史或许可字段。
- `model` 必须出现（null 或字符串）。null 表示只探测连接本身，此时 `parameters` 必须为空；给出模型与参数时，先按与 `bind_chat_usage` 相同的规则校验，再探测这份用途是否被服务接受。
- 探测只向解析出的聊天请求地址发送一条固定的最小请求：不带人设、获准记忆或会话历史，不登记聊天轮次，不写入原文，不改变任何伙伴的绑定、发送许可、管理稿或 `buddyCommit`，不落盘。带模型的探测把 `max_tokens` 封顶为 16，其余参数原样发送；探测只读取状态码，不读取响应体。
- 命令只做校验与受理并立即返回，实际请求在后台线程执行，宿主循环轮询后把结论写入主快照。同一进程最多一个在途探测，在途期间的新请求以 `request_pending` 拒绝；受理新测试前先收走已到达但尚未轮询的回执，已经结束的探测不会继续挡住显式再测。探测不阻塞宿主循环。
- 受理阶段的拒绝均为 `not_executed`：`authorization_revoked`、`buddy_storage_unavailable`、`connection_context_stale`、`connection_not_found`、`connection_stale`、`request_pending`、`connection_protocol_unsupported`、`connection_invalid`、`invalid_parameters`、`unsupported_parameter`、`model_configuration`。目录不可读沿用既有存储映射。
- 回执到达时再复验一次：应用已撤权、连接已不在目录、连接版本或协议/地址/地址种类已变，结论丢弃且不发布。连接被更新或删除、目录发布结果为 `Published`/`Unknown`、撤权时，既有结论立即隐藏；实际在途的探测不受影响，宿主保留它的占位直到回执到达并处理，期间的新测试仍以 `request_pending` 拒绝，不会发出第二个 HTTP 请求，回执处理后才可显式再测。

**快照字段 `connectionTest`。** 必填，取 null 或下列对象；撤权后必为 null，结构非法或指向目录中已不存在的连接版本的快照整份拒绝。

```json
"connectionTest": { "connectionId": "conn-0123456789abcdef0123456789abcdef",
  "connectionVersion": 2, "model": null, "status": "rejected",
  "httpStatus": 400, "elapsedMs": 320,
  "message": "端点已响应，但未接受这次不带模型的探测；凭据与模型仍待验证，绑定模型后再测试。" }
```

- `status` 取 `pending | passed | unauthorized | rejected | server_error | unreachable`。`pending` 与 `unreachable` 没有状态码，其余结论必带 `httpStatus`。`message` 是宿主给出的固定安全说明，不含响应正文或 Key。
- 只探测连接时，只有 2xx 记为 `passed`（服务可达并接受了探测），401/403 为 `unauthorized`，3xx 为 `rejected`（不跟随重定向），其余 4xx 同为 `rejected`：端点已响应，但没有接受这次不带模型的探测，凭据与模型仍待验证，不写成通过，`httpStatus` 保留实际状态码。5xx 为 `server_error`，连接失败或超时为 `unreachable`。带模型时只有 2xx 记为 `passed`，其余 4xx 为 `rejected`。探测只说明服务是否接受请求，不代表模型回复质量，真实对话验收属于 C4。
- 界面把结论放在独立的状态条里，并写明测试对象与状态文字：设置页与能力页在对应连接或表单处，对话页在输入区上方，且只认连接版本、模型和参数均与已保存用途一致的结论。能力页草稿变化后，仍可识别的旧回执标为「上一次测试」，并列出当时的模型与参数。结论不进入消息流，不产生伙伴回复，也不授予发送许可。探测不改变业务状态，回包丢失或受理被拒只提示，不进入未知锁。

**用途的复制粘贴。** 只在前端进行，不新增宿主命令。复制对象是当前伙伴**已保存**的连接用途，文本是固定键序的 JSON：`{ format: "moe-buddy.chat-usage", version: 1, connectionId, model, parameters }`。它只含连接引用、模型与参数；凭据始终由原连接在本次进程提供，人设属于伙伴档案，发送许可只属于被复制的那位伙伴，三者都不进入文本。

- 粘贴由用户把文本粘入对话框后显式载入。解析按精确键集合进行：夹带 Key、人设、许可或任何未知字段，格式或版本不符，参数不在允许集合或超出范围的文本整体拒绝并说明原因，不静默忽略。
- 载入时连接必须仍在当前目录中，`expectedConnectionVersion` 取此刻目录里的版本；人设保持当前伙伴自己的设置，发送许可回到关闭。载入只是把内容放进表单，保存仍是一次显式的 `bind_chat_usage`。
- 系统剪贴板不可用时不假装复制成功：文本保持可见可选，由用户手动复制。

**页面的并发与清场语义。** 连接编辑器、连接用途表单与历史内联表单同属 `presets` 面板的受保护管理草稿：任一有未保存编辑即受退出与切换保护；显式放弃、撤权、卸载与伙伴切换时一并丢弃并清空密码框。切换编辑对象时，各条连接的未保存草稿（含密码框）各自保留，切回即恢复，恢复时目录修订取当时的值、连接版本仍是打开草稿时看到的值。用途表单在选中或重新选择连接时清掉草稿里的发送许可；改模型且尚未主动确认时同样取消。即使选回已绑定的连接，后台刷新也保留用户显式选中时的版本。连接被更新后，表单保留草稿与选中时捕获的版本，提交被 `connection_stale` 拒绝，只有用户点击「按当前连接重新选择」才换成当前版本。已引用连接的伙伴不再提供内联端点表单；连接没有可用 Key 时不能启用发送许可。

**验收对应。** 地址与命令构造、参数线格式、用途复制文本的严格解析见 `apps/moe-buddy-tauri/tests/connectionForms.test.cjs` 与 `connections.test.cjs`；选中→连接被更新→提交被拒绝且草稿保留、第二位伙伴粘贴后独立修改且原伙伴不变、复制文本不含 Key、测试结论不进入消息流、空目录新建与保存失败保留输入见 `connectionUsage.test.cjs` 与 `v2Presets.test.cjs`；宿主侧的受理、单飞、实际回环结论与结果丢弃见 `apps/moe-buddy-tauri/src-tauri/src/prototype.rs` 的连接测试与 `moe-desktop-adapters` 的 `connection_probe` 测试；其中无模型的 4xx 记为 `rejected` 且保留状态码，改址、删除、撤权与不确定提交后结果立即隐藏而在途占位保留，由持住请求的阻塞回环证明期间重测不发出第二个请求、回执处理后可显式再测。

## A 会话生命周期施工契约（2026-10-18）

以下为阶段2/A 冻结的产品与恢复边界，实现和验收状态以现行计划及 REVIEW 为准。

- 稳定逻辑会话 ID 由受信应用签发，前端只选择已有 ID，不提供归属、文件路径、运行身份或权限。归档后仍能显式选择查看，但不能发送；归档不触发原文回收、删除、续期或长期记忆操作。本阶段不提供解归档、删除会话或自动摘要。
- 主窗新增 `new_session { expectedSessionId, expectedSessionsRevision }`、`switch_session { id, expectedSessionId, expectedSessionsRevision }`、`archive_session { id, expectedSessionId, expectedSessionsRevision }`。生命周期命令在应用层复验当前会话与目录修订；拒绝陈旧命令，不从请求切换受信身份。归档目标限当前会话，不隐式创建下一会话。新建和切换期间若有本地在途执行、未完成展示发布或关闭确认则明确拒绝；已经结束本地处理的 Unknown 允许用户显式新建隔离会话，旧会话保持 Unknown。
- 主快照新增 `activeSessionId: string|null`、`sessionsRevision: number`、`sessions: { id, label, archived, status }[]`，状态沿用 `ready | sending | failed | unknown`。ID 为不超过 64 字节的非空 ASCII 安全标识，目录最多 64 项且无正文；修订为可安全传往 JavaScript 的递增整数。撤权后 ID 为 null、目录为空，不靠目录授予正文查看或发送权。归档当前会话仍保留其选择和原状态。
- `set_draft` 与 `send` 增加必填 `expectedSessionId` 和 `expectedSessionsRevision`，防止排队的旧草稿/发送在切换后进入新会话；原命令其他字段不变。聊天草稿在应用内按会话有界保留，切换不自动丢弃或搬运草稿，草稿不因此获得落盘许可。前端先完成当前草稿同步，再请求生命周期动作；迟到回包按会话/修订及释放、撤权状态复验。
- 草稿权威不能取自会隐藏/卸载清空的展示缓存。生命周期命令先校验聊天面板可见及可接收切换，提交后的展示失败不得声称 NotExecuted。关闭聊天仅处理当前草稿并保留其他会话；退出整个应用须覆盖全部会话草稿及原有管理草稿，确认绑定待丢弃集合的版本和退出意图，新编辑使旧确认失效。退出取消不清稿，确认丢弃仅消费匹配版本；前端丢包后的恢复同时检查会话 ID、目录修订及交互代际，A→B→A 不能复活旧稿。
- 主窗草稿控制投影为 `chatDraft: { revision, discard, sessions }`；`discard` 为最近一次显式丢弃的 `{ revision, sessionIds }` 或 null，`sessions` 最多64项 `{ id, revision, discardedRevision }`，后者保存该会话最近变更修订与最近显式丢弃修订（无丢弃为null）。全部修订为安全整数，无正文、不落盘；撤权后列表为空、discard为null。按会话保留丢弃水位，其他会话的编辑不能使旧回执失效，漏收多次事件也不能复活已丢弃缓存。前端按每份缓存的同步修订及本地编辑代际消费，保留更新未同步正文；不能把普通空快照当作丢弃，不能仅因全局修订前进就跳过会话丢弃水位。
- Unknown 至少区分外部请求未知与持久化/管理副作用未知。本地取消、执行释放和截止等号拒收不证明外部请求取消；已交给外部的请求在缺乏确定证据时保留未知，不自动重发。显式新建只隔离旧会话的发送未知，不能解除存储故障、撤权或记忆/设置的未知锁。普通快照不解除业务 Unknown。
- 主快照另有必填 `sessionIsolationAllowed: boolean`，仅在当前会话存在受信服务验证的未结请求证据、本地处理已结束、没有存储隔离/撤权时为 true。证据可来自本次外部Unknown回执，或当前许可下完整恢复、核对并持久化的历史未结原文；旧v1没有新目录字段不构成永久禁用隔离的理由。历史证据不证明请求曾实际外发，传输状态仍未知。只有Unknown状态标记而无合法请求证据、未恢复存储或存在坏档/pending时不得放行。由应用裁决，前端不得由操作名/错误码推断；它只允许显式另开，不解锁旧会话或全局副作用，命令仍复验全部条件。
- `ExternalRequestTicket` 继续由应用私有签发，复验应用实例、逻辑会话、执行代际与轮次后才消费 pending；拒票不得触发保存、发布或影响另一会话。切换不恢复旧任务，恢复数据不包含执行许可，未知历史不自动变为可发送会话。
- 执行代际轮转必须在受信边界完成：先确认旧本地执行已结束、维护留存并成功封存，再建立独立运行身份和新原文基线；失败不发布半切换，持久化结果不明时保留现场并封闭写入。原文继续使用 RawLocalStore/RawSnapshotV1 的现有授权、期限、坏档及 pending 保护，不拿空运行覆盖既有基线。历史冷存放在适配层，按明确总容量有界管理；恢复只按需加载有界只读投影，不把每次重启的旧片段全部塞回新执行代际。
- 在线发送/检查点及宿主定期维护接入既有 `maintain_retention`；截止等号、回收区背压、撤权清理和部分维护结果按原服务契约报告。轮转不把归档当作回收或删除；留存仍为已授权的正常 30 天、回收 7 天，不新增正文副本、导出或传输范围。
- 容量按 REVIEW 所有者逐项交代：应用与原文额度真实结算；Agent/入口/许可与导入账本随隔离执行代际有界退役，旧句柄不得复活；诊断运行/别名采用显式代际轮转并展示历史缺口。WorkflowRuntime 原本逐轮析构、MemoryTask 原本无累计登记表，不增加无用治理层。LocalMemory 及其幂等日志、来源/版本水位独立保留，达到硬限明确背压，不能用会话轮转清空或假称日志压缩已实现。

### A 持久化分代与容量收口

- `ChatHistory` 扩展为纯注入契约，覆盖加载目录、封存当前代际、创建独立基线、CAS 发布目录、按会话加载有界历史页和有界维护。适配负责文件 I/O，应用保留会话状态与切换裁决。恢复目录只包含稳定会话/存储段标识、修订、归档和结果证据；存储段序号仅用于定位数据，绝不恢复运行身份、票据、执行权、API Key、外传许可或草稿。
- 旧 `chat/raw-local.v1` 作为一个受管理的旧段接入，先用既有授权链恢复、净化和封存；原文件保留，不能复制正文后遗留一个不受维护的旧副本。缺目录仅允许明确首次创建或可验证的旧格式接入；目录缺失但新段已存在、坏目录、未知版本或 pending 必须保留现场并拒绝，不能重建空目录覆盖。单写锁覆盖目录与其段集合。
- 切换/轮转顺序为：复验当前授权及本地执行结束 → 维护 → CAS 封存旧段 → 准备独立新段和运行身份 → CAS 发布目录 → 发布应用切换并释放旧执行代际。原文检查点和目录提交分别持有真实回执，不宣称多文件天然原子；目录发布前崩溃或结果未知须能识别候选/现场，禁止静默丢段、重发或让目录 Ready 掩盖原文未结交互。完整旧/新段证据无法统一时按未知封闭。
- 活跃代际仍使用原有 64 事件/65536 字符、片段及 Agent 限制；在下一轮受理前预留所需额度，达到安全阈值时封存并轮转。反复启动、TTL 新片段和会话切换均不得把旧冷段导入新执行区累计占位。展示只取有界近期投影并明确历史窗口，冷段不是默认模型上下文。诊断可独立轮转，记忆/预设高频操作也不能静默耗尽运行/别名额度。
- 应用依据实际登记回执跟踪本执行代际的片段句柄；达到正常区8片段额度即在下一轮登记前轮转。活跃TTL截止等号后的新片段也计入，不能只按总事件/字符推算；计数仅随成功封存后的代际释放，Agent绑定及原文账本仍由各自服务维护。
- 持久化根的初始工程硬限为 64 个逻辑会话、256 个受管理原文段、16 MiB 原文段及目录总字节；预检同时计入待发布候选、pending 与当前文件的峰值占用，不能只计算最终文件。单段仍受 RawSnapshotV1 和运行时原上限约束。尚未到期的内容不能因满额自动删除；达到根预算明确背压。目录标签有界，未知/归档状态不凭正文到期自动消失。此为分层容量，不承诺无限会话目录或无限留存。
- 256 段是当前受管理段上限，不得变成永不归还的累计生成次数。最终到期且正文已由既有服务清理的冷段可受控退役，须先将不可复用段序号/必要撤销证据持久化到有界目录栅栏，再释放段额度；未到期、未确认提交、未知正文状态或坏档不得退役。退役的旧文件/快照不得重新成为可选活动段，失败保留可识别现场。归档及 Unknown 会话目录本身不因退役删除，正常/回收期限不变。纯内存切换同样不能只保留展示文本而丢弃权威原文及账本来重置容量。
- 退役标记只保存待完成工作的数据，不授予删除权。首次退役和重启续做均须用当前原文许可复验精确域，取得并保持同一RawLocal段锁，核对标记绑定的已净化帧版本/提交回执及当前空正文事实，再按阶段删除。另一合法写者持锁、帧已改变、域/授权变化、坏档或未结pending都保留现场并拒绝；不能在 `open_directory` 尚无当前授权时直接删段。中断后缺失文件只在匹配且明确的已完成删除阶段中接受，不能把任意缺档当成删除成功。
- 现有正常30天/回收7天期限继续由原文服务维护，冷段也不能绕过期限与授权复验。维护有工作量上限及进度，错误和回收区背压如实返回；正常/回收到最终到期的原文清理继续保留必要防重放与来源水位，不能通过重开旧段复活正文。内存模式同样说明保留数据预算，不能靠默认落盘或丢弃未到期原文获得无限运行。
- 未结交互的结果证据与正文显示窗口分开：回收区不展示正文、页大小为零或正文最终到期，都不证明交互成功或取消；旧格式首次纳管须在净化前提取获准控制证据并持久化未知状态。启动/恢复时收紧的期限必须在报告恢复成功之前按原文契约实际提交，不能只做只读投影后封存目录；后来换回较宽策略也不能恢复已收紧期限。
- 未结概要覆盖所有受支持的交互，不能只取最近一条终态；较新Completed不覆盖较早未结。任何会清除这类原文证据的净化/退役之前，先耐久发布无正文的未结概要，发布失败保留原文；后续启动/新段创建失败再恢复也不得变回Ready。读取工作量预算必须包含实际文件读取、解码及重复处理，在正文分配/解码之前裁决，不能先完整preview再把超预算结果排除统计。
- 冷维护的峰值预算按净化后实际编码长度预演，包含回收元数据增长、目录和退役标记；不能拿旧文件尺寸代替候选尺寸。容量阻塞须有明确原因、实际进度和已经取得的回执，不能静默当作普通分页结束。自动分代若已提交，后续发送拒绝必须保留分代回执及准确处置，不声称整次命令 NotExecuted；优先在任何提交前联合检查轮转和本轮预留。
- 历史读取同时限制段数、编码字节、事件和正文窗口，按近期顺序逐段读取，满足窗口即停止；零条请求不读取正文。不能先聚合全部段再截128条，独立控制证据不能为了展示分页重新依赖完整正文扫描。实际授权、版本及期限复验不因页大小省略。
- LocalMemory 的 `CapacityExceeded` 仅在明确日志追加前拒绝的调用点映射为稳定容量错误及 `NotExecuted`，保留原错误链；日志写入不确定仍为 Unknown。聊天分代保留同一个权威记忆后端与水位，不引入日志压缩、旧库迁移或新记忆格式。

持久化目录文件仍命名 `sessions.v1`，内部载荷版本为2，分别记录 `externalUnknown` 和 `recoveredUnsettled`。旧v1目录缺少恢复证据不自动授予隔离资格，须从当前许可下验证的原文建立；v2缺字段拒绝。原文帧及RawSnapshot线格式仍为v1。冷读取使用 `RawLocalStore::open_projection`，打开即按同一预算读帧并返回可复用计划，避免打开时另做一次无预算解码。退役侧边gate版本2包含完整稳定域、授权修订及帧回执；公开续删接口也核对这些字段，guard持有借用的当前访问并在每步复验。旧式无域gate保留并拒绝续做，gate实际编码长度计入根峰值。

## Tauri 宿主 D 接线（2026-10-18）

Tauri 主窗经有界命令队列调用既有 ChatApplication，新增模型配置、记忆搜索/新增/版本化修改/确认删除、预设与诊断入口；宠物窗无业务读取/派发权限，主快照事件不发往宠物窗。网络和文件代码实质提取为共享 moe-desktop-adapters，两个宿主复用 LocalMemory、RawLocalStore 与原 HTTP 传输；核心和应用不依赖宿主或适配 crate。

- 无便携标记时默认数据根沿用 daily，受信进程启动参数 `--data-dir` 优先指定根；Windows 测试包由可执行文件旁的 `moe-buddy.portable`（内容为 `1` 加 LF）选择同目录 data，WebView 缓存置于 data/webview。无效标记拒绝启动，不回退 daily；前端不能通过 IPC 指定业务数据根。坏档、pending 和恢复错误保留现场并拒绝启动，不覆盖为空库。恢复历史只读、不续跑请求；密钥和外传许可不落盘。人设、获准私密记忆和当前会话的发送许可在界面明确列出。
- 主窗“退出应用”先等待正文/管理稿同步，复验完整发起伙伴 context 和同步队列，再提交既有 Quit 邮箱；撤权后仍允许退出。宿主保持全部伙伴全部会话及管理稿确认，窗口 X 保持 CloseChat 语义。无回复显示未确认且不自动重试；不以强制终止绕过草稿保护。
- 模型凭据只保留在宿主进程，`apiKey` 必须为字符串或 null；空串清除，null 仅在端点/模型未变化时保留。请求携带不可变输入，结果绑定原 ExternalRequestTicket 回交，拒票不能消费正确在途请求。业务和传输结果分别表达，诊断不可从模型回复反推已送达。
- 设置保存的窄详细入口保留 `SettingsSaveStage`、`SettingsSaveError` 与 I/O source；旧 String 门面兼容包装。应用配置已改变后，保存前置拒绝不得写成 NotExecuted；确定的内存修改与关闭外传结果为 Settled，写入/发布不确定仍为 Unknown。磁盘记忆 update/delete 的精确 RevisionConflict 在日志追加前拒绝，固定为 `memory_revision_conflict/NotExecuted`，原 PersistenceError/MemoryError 链保留；I/O 和 RecoveryRequired 不因此降为确定失败。
- 管理编辑以递增版本和 dirty 位同步，不发送草稿或凭据正文。关闭/退出确认同时约束编辑版本和具体意图；确认裁决前有界处理已受理的编辑并合并退出升级，旧确认不能丢弃新草稿或授权更强的退出。普通 `confirm_close` 必须携带 `expectedIntent` 字段（含显式 null），值不匹配当前待确认意图即拒绝。
- 宿主发出的 `managementDiscardedVersion` 是具体版本的丢弃回执；事件或响应先到均幂等消费，匹配版本才清本地编辑，较新的编辑保留。此回执不能解除其他 Unknown 操作。撤权、组件释放和交互代际变化都在异步回填前复验；释放先清展示缓存，迟到回包不得写回。

D交付时将会话新建/切换/归档与有界轮转留给阶段A，没有通过删除存档、清计数或重发规避；其后续行为以本文件A契约为准。真实服务、其他平台、IME和多屏验收独立记录，工程验证见 [审核记录](REVIEW.md)。

## 日用桌面请求与恢复接线（2026-10-17）

用户本轮明确授权桌面真实模型与本地保存；不扩大回环 HTTP 白名单、渠道、生产 Hooks、工具或动画范围。原 `OfflineModel` 保持纯离线；真实聊天在应用层统一七阶段工作流 `chat-turn` v1 内推进：受理、准备输入、请求/等待、接收、解析、提交、发布展示结果。线上使用 `prepare_external → dispatch_external`，离线使用 `prepare → infer`，接收后统一 `finish`；每一步由应用层组合器经 `WorkflowRuntime` 实际驱动并调用原有可信入口、会话、Agent、记忆与展示门面，不在聊天内再嵌套 `AgentWorkflow`，也不复制业务校验。发送与结果提交仍复验预设、来源、上下文／会话修订及撤权；应用留在 UI 线程，只有不可变 `ExternalInput` 进入工作线程，窗口以有界单结果通道收取回执。HTTPS／数值回环 HTTP、无自动重试／重定向／代理，60 秒总超时与 128 KiB 响应上限。超时、断连、不可解析成功响应及 5xx 保守未知；认证拒绝明确失败。

每次外部请求在应用内生成不可由宿主构造的 `ExternalRequestTicket`，绑定本轮及对应 `WorkflowRuntime` 实例；`take_external_request` 只交付一次输入与票据，完成必须使用 `complete_external(ticket, outcome, now_ms)`，没有省略票据的旁路。票据在取走当前 pending 之前核验：重复、跨轮、跨实例、迟到及撤权后回调被拒绝，且不执行检查点、展示刷新或发布收尾，不影响正确在途请求（拒票触发的存储失败也不能隔离后续正确请求）。等待期间保持 workflow 执行票据，UI 不阻塞；`chat_progress()` 只读展示七节点状态、`committed`/`published` 与真实 `AgentDelivery` 业务终态 `business_outcome`，流程 `Succeeded`（含业务 `Unknown`）不能单独解读为业务成功或展示已发布。`publish` 节点只在真实展示门面渲染本轮投影后完成：展示失败时节点 `Failed`、`published=false`，提交回执独立保留并返回 `display_failed`（`Settled`）；已登记回复可在重开面板后读取，不重发模型、不重复登记、不倒改已终结流程。解析节点经可注入窄 `ReplyParser` 执行有界纯文本投影，模型原文与展示/表现提议分离；首版不解释标签、脚本或工具语法，不扩大原文落盘范围。失败、取消、Unknown 均以真实 Agent/会话回执收尾。已受理回调的业务、本地保存与展示失败分别保留于主错误链与独立保留错误中，任一未知副作用不冒充 `Settled`。`ExecutionDisposition` 由应用在受理/提交边界记录（受理前拒绝 `NotExecuted`、权威终态 `Settled`、无法确认 `Unknown`），宿主只展示，不按公开错误码推断。

发送前先检查点既有 RawLocalStore，提交结果后再次检查点；失败不发布虚假保存成功。进程关闭在途请求不会恢复重发。原文适配导入把未结交互降为取消，应用因此保守将恢复的取消／未知标为中断未知并禁用发送；恢复只读展示，不恢复旧执行权，也不自动加入新会话模型输入。原文正常期 30 天、回收期 7 天，遵守既有期限收紧和坏档／pending 保留规则；宿主注入 Unix epoch 基准加单调增量。磁盘与网络不是一个事务，已经获得但尚未落盘的回复不能冒称已耐久。

桌面设置只保存端点、模型、人设；API Key 与发送许可不落盘，重启重新输入／确认。文件系统存储不等于加密；此版不安装系统凭据库。实际服务验收仍需真实端点与凭据，回环结果不作替代。

> 更新：2026-10-18。本文统一维护预设、可信入口、流程执行、短期暂存、回收/文件恢复、Hooks 与可见运行日志设计。G0–G5 及流程执行第一版已实现离线范围；聊天应用已接统一七阶段工作流与绑定票据的外部完成回调，聊天 HTTP/模型请求传输适配已在桌面宿主接线并经回环验证，真实模型服务联调、闲时学习提交与平台接线暂停。可见运行日志首批纯内存契约已交付，产品阶段 D 已在聊天应用接入应用诊断入口；查看端缓存租约、独立查看器 GUI、文件持久化与导出仍未实现。两项留存修复已体现在快照与文件契约中，v1 磁盘格式不变；证据及架构意见见 [审核记录](REVIEW.md)。

## 导航

- [产品边界](#产品边界)、[预设与统一离线入口](#预设与统一离线入口)（I）、[程序流程执行层](#程序流程执行层)、[会话与暂存](#会话与暂存)（S）、[应用级连接预设与用途配置](#c1-应用级连接预设与用途配置契约2026-11-28)（C1）、[连接测试与用途复制粘贴](#c2-连接测试与用途复制粘贴2026-11-28)（C2）。
- [原文生命周期](#原文生命周期)（G3）、[运行快照](#运行快照)（R）、[本地原文存储](#本地原文存储)（F）、[Hooks 适配](#hooks-适配)（G5）。
- [可见运行日志](#可见运行日志)（L，首批纯内存契约已交付，D 已接入聊天应用诊断入口；查看器 GUI、文件与导出未实现）：后台消息、错误与运行时间线的受控只读视图。
- 编号前缀用于区分契约组，不是新增阶段；公开签名/示例还可查 [运行层 API](../crates/moe-agent-runtime/README.md) 和 [CLI API](../crates/moe-cli-hooks/README.md)。
- UI 调用中心的分层与生命周期由 [UI 框架契约](AGENT-MEMORY-PLAN.md#u1-冻结契约) 维护，公开入口见 [ui-core](../crates/moe-ui-core/README.md)。U1 只管理逻辑面板与有界展示驱动，不替代本文件中的业务授权、版本、提交或日志查看租约；产品阶段 D 已在应用与宿主接入预设、记忆和诊断面板。

## 产品边界

入口是“桌宠的对外交流入口”，不是透明供应商 API 代理。调用方指定获准桌宠别名后，人设、记忆和能力边界从请求开始参与，不默认先生成裸答案再二次润色。桌面、协议客户端、渠道与 Hooks 使用同一稳定桌宠，但不共享各渠道原文或推导身份。

| 配置 | 职责 |
| --- | --- |
| 上游 API 预设 | 协议/端点/模型/凭据引用和逐用途绑定，与桌宠身份独立。供应商密钥不交给外部调用方。 |
| 桌宠 Agent | 稳定身份、人设、获准记忆和任务/表现策略，普通记忆不能覆盖工具权限。 |
| 对外入口 | 入口凭据、路由别名、认证主体、渠道范围、会话和原回复目标。localhost 也不能替代鉴权。 |

后续兼容方向可从 Chat Completions 与获准别名列表起步，但当前没有 HTTP 端口；Responses、流式、多模态、结构化输出和工具协议不能假称通用兼容。不支持能力显式拒绝。将来支持严格 JSON/代码时，人设也不得破坏结果格式；表现事件独立，不默认每个后台请求都发声。

微信、办公软件属于已确认场景，具体软件/账号形态尚未选定；普通 QQ 账号是期望目标，困难可延期，不暗中替换为官方机器人。平台适配须验证事件、说话者、重试和回复能力；昵称相同不等于同一用户，单向 Webhook 不等于聊天通道。CLI 优先使用其真实支持的 Hooks，不强制绕行 HTTP，也不默认收集终端、环境、凭据、项目文件或隐藏推理。

```text
鉴权/身份/会话隔离 → 原文登记及即时状态 → 人设与获准上下文
→ 离线推理及结果/表现分离 → 原目标回复和终态登记
→ 闲时固定批次与候选（实际提炼/长期提交尚未交付）
```

原始正文不改写；密钥、鉴权头、未展示推理不进入聊天原文。每轮问答不立即提炼。暂存与工作状态是短期职责，治理后的事实才可成为长期记忆；回收是留存状态，不新增归属类型。

## 预设与统一离线入口

### I.2 G0：预设与可信入口契约（已验收）

#### I.2.1 预设

- 稳定 ID、显示名、协议、端点、凭据引用和默认模型独立于桌宠身份。凭据仅保存 opaque 引用，不保存或导出供应商密钥。
- 用途包括聊天、生图、人设访谈、视觉、语音和记忆提炼；只是显式配置绑定，不表示已支持这些协议或能力。缺失绑定、悬空引用都返回明确错误，不跨预设或跨供应商隐式回退。
- 预设变更使用版本检查，失败不改变状态；删除再建不能复用版本造成 ABA。提供只读解析结果，包含实际命中的预设及版本，不生成上游请求或传输授权。
- 端点只允许严格校验的 HTTPS 地址或字面回环 HTTP 地址；拒绝 URL 凭据、查询、fragment、控制字符和含混 authority。端点合法不等于获准联网，不做 DNS 或可用性探测。
- 扩展参数使用显式允许集合及类型/范围校验；不支持任意嵌套 JSON。身份、上下文、模型、messages、tools、stream、headers、端点和鉴权等宿主字段不得被扩展参数覆盖。未审核的参数拒绝，不静默忽略。
- 当前没有供应商密钥保存/导出、任意协议 payload 合并或自动检查；聊天传输只按上文 C3 契约组装固定的 OpenAI 兼容请求体，其余保持后续适配范围，不借配置扩张传输权限。
- 应用级连接预设与伙伴用途配置自 2026-11-28 起按 [C1 契约](#c1-应用级连接预设与用途配置契约2026-11-28) 执行：连接不再拥有模型与参数，这两者属于各使用处。

#### I.2.2 可信入口

- 宿主登记路由别名到完整 `PetIdentity` 的映射；别名不是上游模型名，也不授予访问权。
- 宿主安装入口凭据和显式允许别名，绑定调用主体、渠道、渠道范围和回复目标；外部输入不可自填这些受信字段。凭据与上游密钥分离，Debug/错误不包含 token 或正文。
- 只接受新用户纯文本输入和可选的客户端会话提示。system/developer、工具、多模态、结构化输出及流式等尚未适配的能力必须显式拒绝；不得丢弃后伪称兼容。
- 请求先鉴权，再校验路由许可与输入。客户端会话提示只在已认证主体、凭据、完整桌宠身份、渠道及渠道范围内解释；不同维度不得合并。无会话提示时每次接纳都分配新请求隔离标记，即使文字或客户端请求 ID 相同也不自动合并或幂等。
- 请求证明由服务私有构造，绑定进程运行实例与配置代际；暴露只读访问器。另一运行实例不能接受旧证明；路由、凭据变更或撤销之后必须重新接纳，不允许旧证明继续授权。配置与计数器溢出失败不得发布半更新。
- G0 鉴权是离线、进程内契约，不声称是已部署的密码学安全网络认证；没有随机 token 生成器、监听服务、持久化或生产密钥管理。后续网络适配需单独审查比较方式、密钥熵、TLS、限流与日志。
- 凭据撤销采用精确 token 墓碑并限制累计签发量，默认活跃 256/累计 512；达到累计预算后仍允许撤销，但拒绝新签发，避免无限轮换造成无界内存。运行实例编号溢出拒绝分配；会话隔离键也包含运行实例，不能只靠每实例从 1 开始的请求/凭据编号。
- 凭据管理句柄同样绑定签发运行实例与局部序号；撤销前校验归属。另一实例或重建前的旧句柄不得命中本实例同序号凭据，拒绝时保持 token、墓碑及配置代际不变。

#### I.2.3 G0 验收

- 多预设/逐用途绑定、版本冲突、删除重建、缺失/悬空错误、扩展字段防覆盖、端点拒绝、Debug 脱敏。
- 不同桌宠/工作区/用户/凭据/渠道/群私聊范围隔离；未鉴权、越权别名、伪造宿主角色、不支持能力拒绝。
- 相同文本或客户端请求 ID 不自动去重，无会话提示默认隔离；固定原请求回复目标，撤权/换路由/运行实例切换拒绝旧请求。
- 确认预设和入口凭证不能授予模型传输、记忆读取或工具执行；不修改既有记忆授权或日志格式。

### I.3 G1：会话时效与有界内存暂存（已实现）

- 完成 G0 验收后才实施本批；遵守 [会话设计](GATEWAY.md#会话与暂存)。使用 G0 可信请求，不接网络或模型。
- 宿主注入进程内单调毫秒时间；默认 30 分钟滑动窗口，可显式配置。仅成功登记的新用户事件续期；重试、历史、回复、工具结果和后台事件不续期。恰好到期失效，新交互生成新片段；重启清空活跃状态，不跨运行比较旧时间。
- 原文保持不同来源角色，不改写正文；只在有界内存中暂存，不新增可恢复落盘权限。宿主显式配置会话数、事件数、单条正文及总字符容量；满额返回背压错误，不能静默丢弃未处理证据。
- 可信宿主事件 ID 与客户端重试提示分离；没有可信事件 ID 不依据文本判重。返回实际回复需要登记终态并沿用原回复目标；撤销/撤权立即阻止继续读取或写回。
- 同会话串行、固定事件范围及水位的闲时批次先做离线调度票据；默认至少安静 3 分钟、交互已终结、预算允许才可调度。仅显式确认/跳过推进水位，失败及部分确认可重试，不实际提炼、提交长期记忆或自动共享。
- 验收涵盖截止边界、重复/乱序事件、跨维度隔离、容量拒绝原子性、取消/撤权、旧片段/旧批次拒绝、部分确认与重启。

实现细则与可运行示例见 [运行层 API](../crates/moe-agent-runtime/README.md#g1-会话与暂存)：原文不可原地改写，来源纠正/删除先保守撤销受影响片段，再登记新来源；默认任务期限 60 分钟、批次期限 5 分钟，独立于 30 分钟活跃时效。旧片段不能作为当前上下文，但获准保留的原文仍可按固定票据离线处理；期限内原在途任务只能登记到原片段及回复目标，不复活活跃状态。部分确认仅是 G1 事件级离线调度收口，不代表已经提炼候选或提交长期记忆。

### I.4 G2：统一 Agent 离线链路（已实现）

- 完成 G1 后接入既有授权记忆与请求上下文投影，使用可注入离线模型夹具；人设与获准记忆在推理前参与，不事后二次润色。
- 固定桌宠身份和回复渠道；工具默认不可执行；纯文本结果与表现事件分离，失败/取消/未知不伪造成功。
- 继续尊重实际读取集、来源、版本、取消与工作上下文禁止持久化派生边界；配置变更和迟到结果必须重验。
- 验收跨渠道共用稳定身份但不共享原文/权限，记忆授权拒绝可解释，模型失败无成功回执，撤权/取消拒绝迟到结果，Debug/日志脱敏。

实现为 `crates/moe-agent-runtime/src/agent.rs`，宿主显式绑定 G1 片段及精确来源许可，分配隔离记忆会话 ID；复用核心 `OfflineReasoning` 真实任务与 `RequestContext`，要求人设获准且存在。完整读取集超出渠道许可时整体拒绝，预算省略不洗掉读取依赖。私有任务/结果句柄只支持准备、一次离线推理及最终复验返回，不提供长期提交或工具执行能力。

预设配置证明同时防止改绑 ABA 与同版本注册表替换；G1 仅增加内部捕获/复验方法，不改变原有时效、闲时票据或取消语义。新消息不进入已捕获任务；旧片段到期后的期限内任务仍可回原片段/目标，不成为新片段上下文。最终登记容量失败不发布成功或回复。详细边界、可运行夹具和不可伪造句柄回归见 [运行层 API](../crates/moe-agent-runtime/README.md#g2-统一离线-agent)。

## 程序流程执行层

流程只编排业务节点，不接管 G0 入口、G1 会话或记忆权威。通用实现已迁到独立零依赖 [moe-workflow-core](../crates/moe-workflow-core/README.md)，不依赖 Agent、记忆、GUI 或 I/O；运行层重导出原有 `Workflow*` 路径，并保留 `agent_workflow.rs` 中的离线包装器。应用层的 `services/turn.rs` 定义实际聊天七阶段。运行层兼容入口见 [流程 API](../crates/moe-agent-runtime/README.md#程序流程执行层)。

- 受信代码先构造不可变定义并校验重复/缺失/循环，实例固定定义版本。节点前置必须全部成功；同一实例按首个就绪节点的声明顺序受控推进，不接受任意跳转或模型生成流程。实例之间互不阻塞，不是并行调度器。
- 节点执行由宿主负责，受信宿主持有绑定具体实例/节点执行的私有票据并回交结果。重复、跨协调器、取消后或迟到票据不推进状态；Failed/Unknown/Cancelled 都停止，不自动重跑未知副作用。
- `AgentWorkflow` 的 `prepare/infer/finish` 原样复用 G2 方法和 `MemoryContextAccess`，每步仍验证当前许可、来源、版本与时间，后端错误链不降级。任务与结果不向包装器外开放，顺序不符先拒绝，不能绕过终验取正文。
- `infer` 完成表示已有待裁决结果，不声称模型成功。模型失败/未知/取消经 `finish` 原账本登记后才反映对应流程终态；Agent 方法报错则停止流程且不伪造会话终态，未结交互由宿主显式处置。此第一版不开放自动或手动重试节点，原 G2 直连 API 仍保留自身背压语义。
- 包装器准备后取消须先获得 G1 授权取消回执，再停止流程并丢弃任务/结果；取消授权失败不改流程。准备前取消仅阻止该流程继续。取消不撤销已发生操作，进度成功也不证明记忆提交、消息送达或工具执行。
- 通用内核查询仅返回定义/版本、节点状态及下一就绪节点元数据，快照不可回写。内核不接诊断、模型或渠道；应用层可按既有许可调用这些服务并记录节点观察。此次接入不扩大查看、外传、落盘及导出许可，真实模型服务/RAG 质量门与外部渠道状态不变。
- 应用层 `moe-chat-app` 在现有门面之上新增唯一 `chat-turn` 组合器，使用本流程内核推进受理、准备输入、请求/等待、接收、解析、提交与发布七节点。`commit` 只保留真实 `AgentRuntime::finish` 回执；`publish` 在业务阶段后开始，但由应用层以私有待发布状态/票据延后到真实展示门面渲染后收尾（离线同样在 `dispatch` 内完成），GUI 不进入流程内核，展示失败时节点 `Failed` 且 `published=false`。离线七步同步完成；线上在请求/等待节点保留 workflow 执行票据并返回宿主，完成票据核验后继续接收至发布，再由应用层取得展示结果完成 `publish`。该组合器不形成第二套嵌套流程，也不把流程成功当作业务回执或展示成功；`ChatTurnProgress.business_outcome` 单独暴露真实业务终态，`AgentWorkflow` 的公开兼容接口保持不变。等待进度只经应用只读快照暴露，不开放改阶段入口。

## 会话与暂存

聊天失败的确定性以实际证据区分：解析或版本复验失败后取得权威取消回执，保留 Failed/send_cancelled，允许用户显式发起新轮次；不自动重发旧请求。没有终态证据、模型结果为 Unknown 或存储副作用未确认时仍隔离为 Unknown。新 Send 在受理前拒绝，不得利用上一轮 committed 标记触发存档检查点。应用收到的 ModelOutcome 不携带独立网络传输回执，因此外部诊断保持 TransportState::Unknown，不由正文或 Failed/Cancelled 反推 Written/Failed/Cancelled。

### S.2 暂存区与工作区

#### S.2.1 原文暂存区

保留实际收到的消息、实际发出的回复、必要工具回执以及完成/失败/取消状态；另附可信的桌宠、渠道、会话、说话者、事件标识与时间。正文不摘要、不改写，流式事件保持顺序，模型输出不能被标成用户的新证据。

「原封不动」针对交互正文，不包括上游 API 密钥、鉴权头或未向用户展示的内部推理。历史重传和同一请求重试不能重复登记为新交互；去重需要真实事件标识，不能仅以文本相同判断。兼容客户端缺少可靠会话标识时默认请求隔离，不根据内容相似猜测合并。

原文留存期限、跨重启恢复、容量与清理策略和会话活跃时效独立；本次不擅自确定无限留存、具体磁盘保留时长或扩大已有落盘授权。容量不足时明确背压，不静默丢弃未处理原文，也不在聊天主链路强制提炼。

#### S.2.2 即时会话工作区

从已验证的接入事件确定性更新会话状态，并按授权与预算引用近期原文。这个过程不调用模型做语义拆解，不把暂存正文修改为摘要。

建议会话状态字段包括稳定桌宠身份、入口/渠道身份、外部会话、经过验证的说话者、会话片段代际、最后一次有效用户交互时间与活跃截止时间。内部会话键至少区分桌宠、渠道账号、群/私聊、外部会话及读取主体；群成员不自动合并为同一主人。

「当前请求来自 QQ」来自本次请求的可信元数据，不靠记忆猜测；「这段时间我们在这个 QQ 会话聊天」是有时效的工作区视图，不是可覆盖工具权限或核心人设的权威记忆写入。

### S.3 会话时效默认规则

以下数值是本项目拟采用的产品默认值，不是 QQ 平台限制或已验证的最优参数；后续允许宿主配置，但不允许模型自行修改。

| 项目 | 默认规则 |
| --- | --- |
| 连续对话窗口 | 最后一次有效用户交互之后 30 分钟，滑动续期。 |
| 续期触发 | 新的、通过接入校验并成功登记的真实用户交互。 |
| 不续期的事件 | 重试、重传历史、桌宠自身发言、工具后台回调、摘要、整理、检索命中和系统心跳。 |
| 到期判断 | 到达截止时间即失效；读取时判断，不要求后台定时器恰好触发。 |
| 到期后的新消息 | 创建新的会话片段代际，不自动复活旧片段或注入旧原文。 |
| 重启 | 不直接恢复「现在仍在 QQ 聊天」的活跃判断；收到新的有效交互才建立新的活跃状态。原文能否恢复另按留存授权处理。 |

示例：10:00、10:12、10:25 分别有新的有效 QQ 交互，窗口依次延至 10:30、10:42、10:55。10:55 起旧片段不再作为当前活跃对话；10:56 的新消息开启新片段。旧原文是否还在暂存、是否已完成整理，均不改变上述判断。

运行时以受信宿主注入的单调时间判断窗口，接入顺序与源消息时间分开保存；模型提供的时间、乱序旧消息和重试不能任意延长活跃窗口。重启后不得直接比较旧进程单调计时值。

会话读取、旧摘要再利用、模型回复和工具长任务不能给这个窗口续命。到期不代表强制取消已经获准的在途任务：任务仍受自己的期限、取消及授权栅栏约束，结果按原请求目标返回，不能改投最新聊天渠道。

### S.4 多入口与隐私

活跃状态按会话独立保存，不建立唯一的「用户当前只能在 QQ」全局开关。用户同时在 QQ 和桌面发言时，两个会话可以各自活跃，回复目标始终取自对应请求。

桌面和 QQ 的片段不因时间接近就合并。同一用户跨渠道身份必须经过可信绑定，群聊、私聊及不同群之间也不自动搬运原文或私密经历。受信宿主可以在既有授权范围内提供跨渠道的低信息量场景提示，但不存在默认跨渠道全文读取。

会话撤销、来源删除/撤权、权限收紧时立即失效，不等待 30 分钟；已交付快照不可追回仍沿用现行边界。

### S.5 闲时整理与活跃窗口分开

建议默认在某会话最后一次有效用户交互后至少安静 3 分钟、该批次相关交互已终结且前台资源/整理预算允许时，才进入可调度状态。3 分钟只是最低安静间隔，不承诺恰好在第 3 分钟执行；不必等待 30 分钟活跃窗口结束。

同一会话的整理任务串行，不同会话受全局并发与预算约束。任务固定一个已完成的事件区间和版本水位；新消息可以继续追加，不进入该在途批次。批次只有在全部预期提交或明确跳过都得到确认后才推进已处理水位，部分提交重试使用逐候选幂等，不能重复制造记忆。

提炼只生成候选：私密事实/经历仍通过服务提交，通用知识候选仍经过独立共享发布审查。原文纠正、撤权、删除或取消后，旧批次不能回写；模型发言、旧摘要和注入上下文不能循环制造新用户证据。

处理成功不自动删除原文；会话活跃到期也不自动删除原文。反过来，旧原文仍被保留也不意味着可以继续作为当前上下文。留存、读取有效性、整理水位和物理清理是四个独立状态。

## 原文生命周期

### G3.2 显式配置与时间

- 正常留存时长、回收留存时长及回收区容量均为宿主必填正值，无内置 24 小时或 7 天默认值。两者仍是候选产品值，不影响用合成配置推进本批。
- 正常区沿用显式会话/事件/单条正文/总字符限制；回收区独立限制片段数、事件数和总字符。任何统计、期限、ID 或代际运算溢出必须明确失败，不发布半更新。
- 全部时间由可信宿主注入当前运行内的单调毫秒值；拒绝倒退，不从渠道原始时间、正文或系统时钟取得权威时间。不同运行的时间不比较；重启后恢复真实期限是 G4 的验收项。
- 首次成功登记原文的受信时间固定为 `created_at`，初始正常截止为 `created_at + normal_ms`，总留存硬截止为 `created_at + normal_ms + recycle_ms`，先检查计算再发布片段。
- 新消息、回复、读取、整理确认、重复删除都不延长既有片段的原文期限。自然到期的逻辑回收时间是原正常截止，而不是维护任务实际运行时间；迟到维护不得重算一个新的完整回收窗口。
- 首次进入回收区将最终截止固定为“既有硬截止”与“逻辑回收时间加回收时长”的较早值。恢复后正常截止可设为 `min(now + normal_ms, 最终截止)`；重复删除/恢复不得延长最终截止。
- 边界统一使用 `now >= deadline` 即失效。活跃 TTL、任务期限、正常留存、回收留存是四个独立概念；只到活跃 TTL 不触发原文回收或提前取消期限内任务。

### G3.3 状态转换与容量

```text
正常暂存 --正常留存到期/获准软删除--> 回收区
回收区 --显式恢复且未到最终截止--> 正常暂存（新生命周期代际）
正常暂存/回收区 --最终到期/获准清空/撤权清理--> 清理
```

- 每次实际生命周期转换推进不可复用的代际/版本。片段和原始事件 ID 不因回收/恢复改变；清理后的 ID、句柄及配置证明不得命中后来创建的内容。
- 显式软删除先完成权限、版本、期限和回收容量检查；失败保持原文、状态、两区统计、水位、票据与截止时间不变。不能为了完成软删除驱逐另一条可恢复记录。
- 正常到期即禁止使用，不依赖维护函数或定时器。若回收区已满，允许保持“逻辑到期、待转移”的原区计费状态并明确背压；不得继续向 Agent 提供，也不得无界扩大回收区或静默清除尚在恢复期内的原文。
- 提供显式受信维护入口，使到期片段转移、最终到期内容移除并释放容量。维护须可重复调用；多片段失败边界需文档说明，不得声称不存在的全局事务。单片段转换必须原子。
- 清理移除受管理正文、重试正文副本和批次缓存，释放对应区域片段/事件/字符容量；不留无界正文墓碑。单调签发 ID 不回退、不复用，仍需耗尽检查。
- 当前运行的撤权防重放不依赖可选宿主事件 ID：清理后原 `TrustedRequest` 不能重新登记成活跃交互；所有接纳宿主事件 ID 的入口复验同一隔离域内撤销栅栏。另按完整 `RequestIsolation` 保留接入序号及来源顺序的最大水位，每隔离域最多一条且不保存正文；登记时与尚存片段水位合并，任一顺序不超过已知最大值仍为历史消息，不续活跃期或获得回复执行权，不用全局水位误伤其它会话。请求序号、来源 ID 和隔离域水位账本各以正常区全局事件数为累计上限，超出时清理照常完成，但本协调器永久拒绝新用户/关联事件接纳（`ReplayProtectionExhausted`）；不得静默忘记撤销或水位后继续放行。既有片段查看/恢复/终态登记及维护清理仍按原闸门执行，恢复不清空该栅栏；不承诺跨重启防重放。
- 原文、来源角色、渠道原始时间和已确认处理水位保持保真；审计元数据与正文分离。本批只描述真实存在的“未处理/部分确认/已确认”等状态，不把批次确认伪称为长期记忆已提交。

### G3.4 独立本机管理能力

- 本机主人管理与入口调用、记忆读取、模型传输、共享、工具权限分别授权。仅持入口 token 或 `TrustedRequest` 不能取得原文查看、恢复或清空权限；普通远程路径不暴露能力签发。
- 由受信宿主在已完成本机主人校验后，显式安装最小管理能力。能力私有构造，绑定签发协调器/运行实例、完整桌宠身份与原隔离域、精确片段范围及权限集合；默认无权限，不提供通配全部私密记忆的捷径。
- 查看、软删除、恢复、清空分别裁决；权限可拆分，能力自身支持撤销或不可复用授权证明。能力和管理操作使用当前权威入口配置检查撤权，不接受历史配置克隆替代当前状态。
- 能力签发、撤销、过期/配置变化和重复使用的语义必须写清；异实例、跨宠、跨用户/工作区/凭据/渠道/范围的能力均拒绝且不改变状态。能力签发及撤销记录必须有界，不新增无限增长的管理账本。
- 管理读取返回只读快照，不输出供应商凭据或桌宠其它私密记忆；快照、能力、错误及状态 Debug 不输出正文、token 或凭据引用。
- 这是离线宿主能力契约，不是已实现的 OS 登录认证、密码学 capability 或本机 GUI。宿主根接口不得直接作为模型工具、Hook 或远程 API 开放。

### G3.5 恢复与撤权

- 恢复要求当前有效的独立能力及预期生命周期版本，重新检查原入口身份/隔离域、配置/凭据及片段撤销状态；缺失、到期、已清理或已撤权均拒绝。不能通过重新签发管理能力复活已不可逆清理内容。
- G1 的 `HostEventId` 不是记忆核心的 `SourceRef`。本批不为恢复新建记忆来源，不恢复已撤销的核心来源；若涉及 G2 既有记忆使用，仍由核心的完整来源/版本复验裁决。
- 恢复原文不恢复活跃截止、旧交互执行权、旧批次或旧 Agent 任务。未完成交互必须不可再由旧句柄输出；终态/取消等控制元数据可独立于原文保存。恢复不自动回复、不重放工具、不自动共享或调用模型。
- 保留原始事件身份、已确认前缀及必要幂等记录；重复恢复应返回明确幂等结果或版本冲突，不推进水位、不重复登记事件、不重复整理已确认项。
- 如需再次处理未确认内容，必须显式签发新批次并重新通过当前隔离、权限、版本、期限和并发检查。恢复本身不是调度许可；新用户交互仍按 G1 规则进入新的非复活片段。
- 恢复前检查正常区全部容量；容量不足原子失败，回收区内容、原截止及水位不变。不得部分恢复或挤掉其它原文。
- 撤权不等于软删除。已撤销片段及权威入口授权失效的内容不得借回收区继续被查看/恢复；启用 G3 的维护/撤销路径应移除其受管理原文。逻辑拒绝须即时，内存释放时机与维护要求如实说明。

### G3.6 G1/G2 全链复验

- 生命周期与逻辑期限检查覆盖所有正常读取、用户/关联事件登记、交互完成、批次签发/读取/确认，以及 G2 绑定、准备、推理前和最终登记；不能只给管理界面隐藏内容。
- 回收/到期立即使旧在途票据与推理任务失效并释放批次并发占额；恢复之后也不能重新有效。未到原文期限时，保持 G2 原有“片段活跃 TTL 到期但原交互期限内可回原目标”的行为。
- G2 推理前拒绝时回调调用次数为零；已得到结果后发生回收/清理/撤权，`finish` 必须拒绝，不返回正文、表现事件或成功交付。
- 已交付出去的快照、模型输入或平台消息无法追溯追回。清理仅覆盖受管理在线数据；不承诺 RAM 安全擦除、磁盘安全擦除、备份清理、撤回外部副本或永久删除后的跨重启去重。
- 清理会话原文不调用长期事实删除/共享撤回；用户要求忘记事实必须继续走核心管理及派生失效链路，不得用回收区替代。

## 运行快照

### R.1 定位与不变量

- 本契约是 `SessionRuntime` 的纯内存扩展：导出产出结构化快照与字节序列，导入接收结构化快照；运行层不访问文件、网络或系统时钟，所有时间由受信宿主注入。
- 快照是**不带权限证明的数据**：不含 `TrustedRequest`、入口 token、凭据句柄、管理能力、批次票据、Agent 任务或任何可执行授权。快照内的校验和、修订号、代际数字均不授予许可；恢复必须由当前运行实例重新鉴权。
- 未启用留存（未用 `SessionRuntime::with_retention`）时四个持久化入口全部返回 `RetentionNotConfigured`，G1–G3 行为与内存占用不变。`RawSnapshotV1::sweep_expired`（§R.8）是快照值上的纯函数，不触碰运行状态、不要求留存配置。
- 依赖方向不变：本模块只被外层存储适配调用；`moe-raw-local`（本批外层适配）据本文的签名与 v1 线格式持久化字节，不反向影响运行层。

### R.2 稳定域与当前授权映射

#### R.2.1 稳定域 `RawDomainKey`

稳定域是跨重启可比对的完整隔离键，精确涵盖六元组，缺一不可：

| 分量 | 类型 | 来源 |
| --- | --- | --- |
| 桌宠全身份 | `PetIdentity`（工作区 + 用户 + 稳定实例） | 路由绑定 |
| 调用主体 | `CallerSubject` | 入口凭据 |
| 渠道 | `ChannelId` | 入口凭据 |
| 渠道范围 | `ChannelScope` | 入口凭据 |
| **稳定凭据归属** | `String`（identifier 规则校验） | **受信宿主权威显式声明**（§R.2.1.1） |
| 会话 hint | `String`（identifier 规则校验） | 宿主适配器 |

```rust
pub struct RawDomainKey { /* 私有字段 */ }

impl RawDomainKey {
    pub fn new(
        identity: PetIdentity,
        subject: CallerSubject,
        channel: ChannelId,
        scope: ChannelScope,
        credential: String,
        hint: String,
    ) -> Result<Self, GatewayError>;

    pub fn from_request(
        ingress: &TrustedIngress,
        request: &TrustedRequest,
    ) -> Result<Self, GatewayError>;

    pub fn identity(&self) -> &PetIdentity;
    pub fn subject(&self) -> &CallerSubject;
    pub fn channel(&self) -> &ChannelId;
    pub fn scope(&self) -> &ChannelScope;
    pub fn credential(&self) -> &str;
    pub fn hint(&self) -> &str;
}
```

- `RawDomainKey` 实现 `Clone、PartialEq、Eq、PartialOrd、Ord、Hash`；`Debug` 输出身份/主体/渠道/范围/凭据归属并隐去 hint（`hint: REDACTED`）。
- **无 hint 明确拒绝**：`RequestIsolation::Fresh`（无会话提示）的请求没有稳定归属，`from_request` 返回 `InvalidInput("request has no stable session hint")`，不得凭运行内序号推测稳定域；导出与导入均先走本检查。
- **凭据归属缺失明确拒绝**：当前请求的已认证 `CredentialId` 未被宿主绑定稳定归属时，`from_request` 返回 `InvalidInput("credential has no stable attribution")`；该凭据名下的片段不属于任何稳定域，导出与导入均不触达。
- 运行内 `RequestIsolation::Hinted` 中的 `run_instance` 与 `CredentialId` 是本运行局部句柄，**不进入**稳定域；进入稳定域的是宿主为该句柄显式声明的稳定归属。同一稳定归属在不同运行可对应不同凭据句柄（轮换续用），同一运行内不同凭据句柄（不同归属）即使主体/渠道/范围/hint 全同也是**不同稳定域**。

#### R.2.1.1 稳定凭据归属与授权修订绑定（`TrustedIngress` 新增）

```rust
impl TrustedIngress {
    pub fn bind_stable_credential(
        &mut self,
        credential: CredentialId,
        attribution: impl Into<String>,
    ) -> Result<(), GatewayError>;

    pub fn bind_stable_credential_revision(
        &mut self,
        credential: CredentialId,
        attribution: impl Into<String>,
        revision: u64,
    ) -> Result<(), GatewayError>;

    pub fn credential_attribution(&self, credential: CredentialId) -> Option<&str>;

    pub fn stable_credential_revision(&self, credential: CredentialId) -> Option<u64>;
}
```

- 归属由**受信宿主权威**在凭据安装后显式声明，运行层从不从 token、`run_instance`、凭据局部序号或旧 ingress generation 推导。运行层无法验证宿主所给字符串的业务稳定性（例如渠道账号 ID），但保证：未绑定即无稳定域、绑定一经存在即为可比对的历史事实。
- **授权修订**与归属一同绑定：`bind_stable_credential` 以该归属当前修订绑定（新归属为初始修订 1），等价于 `bind_stable_credential_revision(credential, attribution, 当前修订)`——既有调用兼容。宿主宣告授权撤销并换发新授权时，必须对同归属显式绑定**更高**修订；旧修订随之退役，此后旧修订不能被重新绑定（含换新凭据、凭据局部序号巧合相等或重签历史许可的情形），当前权威无法确认修订关系时拒绝。绑定规则（任一违反即 `InvalidInput`/`ForeignRequest`，不产生半状态）：
  1. 凭据必须属于本运行实例且当前在册（跨实例 `ForeignRequest`，未知凭据 `InvalidInput`）。
  2. 归属字符串按 identifier 规则校验；修订号必须为正。
  3. 在册凭据的归属串不可改写：对已绑定凭据重报相同归属按修订规则处理（相等幂等成功、更高即推进并退役旧修订、更低拒绝）；报不同归属拒绝——运行中改标签即洗白通道。
  4. 一条归属同时最多绑定一张在册凭据（1:1）：第二张在册凭据报相同归属拒绝。**因此同一入口内两张有效凭据必然落在不同稳定域**，正文与水位双向隔离。
  5. 修订只前进：任何绑定不得低于该归属当前修订或已退役水位；`stable_credential_revision` 对已撤销凭据继续返回其历史修订，供域比对与快照修订闸门使用，不恢复任何准入权。
- `revoke_credential` 释放该归属（可由宿主绑定到轮换后的新凭据，修订不变），但 `credential_attribution`/`stable_credential_revision` 对已撤销凭据**继续返回原归属与修订**：撤销把凭据标记为"归属及其修订的历史持有者"，供清理栅栏与旧片段在导出时归入正确稳定域；这不恢复任何准入权（已撤销凭据的请求在 `validate` 即拒绝）。**凭据轮换（撤销+重绑同归属同修订）不是授权撤销**；授权撤销以显式推进修订表达。
- 绑定与解绑不推进配置代际：归属/修订声明不吊销、不改写任何既有准入或权限，只在持久化入口投影域与快照修订闸门时参与比对；普通 G0–G3 请求行为不变。

#### R.2.2 当前授权映射（恢复的鉴权链）

重开后的运行实例按以下顺序重新鉴权，任一步失败即拒绝且不改变状态：

1. **留存已启用**：`with_retention` 构造，否则 `RetentionNotConfigured`。
2. **当前请求复验**：`SessionRuntime::check` 复用 G1 闸门——`TrustedRequest::validate`（异实例 `ForeignRequest`、配置代际落后/凭据撤销 `Revoked`）、入口运行实例一致、时间不回退。
3. **当前请求稳定投影**：`RawDomainKey::from_request(&ingress, &当前请求)` 必须等于快照 `domain`，否则 `ForeignRequest`。投影要求当前已认证 `CredentialId` 的稳定归属已绑定且等于快照域内归属——映射由"宿主声明 + 当前认证"共同决定，快照内的域字符串、归属串或任何档内数字本身都不构成映射。撤销后轮换：宿主把原归属绑定到新凭据即可重新投影同一域，但旧片段的原授权代际检查（第 5 步）不因此豁免。
4. **授权修订一致**：快照内保存的 `authorization_revision` 必须等于当前凭据归属绑定的修订号（`stable_credential_revision`），否则 `Revoked`。已撤销的旧修订不能凭相同局部数字的新凭据或重签历史许可恢复；无法确认映射关系的更新修订同样拒绝。档内修订号只用于一致性比对，不是授权。
5. **独立历史许可**：受信宿主在本机主人校验并核对此前授权仍有效后，显式安装 `RawHistoryGrant`（见 §R.3）；导入要求在册、未撤销、同入口运行实例且精确绑定该域。`install_raw_history_grant` 另要求域内归属当前有在册凭据持有（映射缺失即拒绝，`InvalidInput`）。权威服务无法确认旧授权仍有效时宿主不得安装，导入即失败封闭。
6. **不被档内数字洗白**：快照内保存的代际号、生命周期版本、校验和与凭据归属描述只用于一致性预检，不作为授权；导出侧拒绝任何原授权代际落后于当前权威配置的在域片段（`Revoked`），已撤销历史只能以栅栏形式进入快照（§R.6.3）。

#### R.2.3 撤销的两类语义（导出必须区分）

- **能力撤销**（`revoke_session`、`purge_fragment`、清空、管理能力撤销）：片段正文即时移除，清理账本保留宿主事件 ID、**稳定片段键**、来源顺序水位等稳定栅栏；同代际再导出只能得到无正文快照。重新签发管理能力不能复活正文（旧 `SessionId` 已 `StaleHandle`/异协调器 `ForeignRequest`），跨重启恢复也不能把它当可导入片段（快照中它只以栅栏存在；携带同键"存活"片段的旧快照在首次导入即被片段键栅栏拒绝，事件没有宿主事件 ID 也不能借此复活）。**撤销历史许可（`revoke_raw_history_grant`）只撤销该句柄，不删除任何正文**——正文仍按 G3 生命周期留在域内，由管理查看/软删除/清空或受信维护另行处置。
- **历史授权撤销**（配置代际推进后原片段授权落后，或宿主推进稳定归属的授权修订）：片段仍在域内但导出整体拒绝（`Revoked`），只有受信 `maintain_retention` 撤权清理移除正文并留下栅栏后才可导出；新凭据绑定原归属、重签能力或重启都不能把这类片段洗成可恢复历史，旧修订的快照导入同样被修订闸门拒绝。
- 运行层导出路径对上述两类都做显式检查：在域片段 `revoked` 标记置位即拒绝（防御性契约，正常留存流程撤销即清理，不应出现该状态），授权代际落后即拒绝；二者都不得半更新后返回部分快照。

#### R.2.4 跨重启绑定结果

导入成功的片段绑定**当前运行实例**：`RequestIsolation` 取当前导入请求的完整隔离（含新运行实例号与凭据句柄），授权代际取当前请求代际，`SessionId` 由受信服务新签发。此后入口凭据重装、配置升版或 `maintain_retention` 撤权清理均按 G3 既有规则处理这些片段，不享受任何豁免。

### R.3 API 与准确签名

```rust
pub const RAW_SNAPSHOT_MAX_TOTAL_BYTES: usize = 16_777_216;

pub struct RawHistoryGrant { /* 私有字段 */ }
impl Clone for RawHistoryGrant {}
impl fmt::Debug for RawHistoryGrant {} // 输出 "RawHistoryGrant(REDACTED)"

pub struct RawSnapshotV1 { /* 私有字段 */ }
impl Clone for RawSnapshotV1 {}
impl PartialEq for RawSnapshotV1 {}
impl Eq for RawSnapshotV1 {}
impl fmt::Debug for RawSnapshotV1 {} // 只输出域、提交时间、片段/事件/栅栏计数，不含正文

impl RawSnapshotV1 {
    pub fn encode(&self) -> Result<Vec<u8>, GatewayError>;
    pub fn decode(bytes: &[u8]) -> Result<Self, GatewayError>;
    pub fn sweep_expired(&self, now_ms: u64, retention: &RawRetention)
        -> Result<RawSnapshotSweep, GatewayError>;
    pub fn domain(&self) -> &RawDomainKey;
    pub fn committed_at_ms(&self) -> u64;
    pub fn fragment_count(&self) -> usize;
}

pub struct RawSnapshotSweep {
    pub snapshot: RawSnapshotV1, // 净化后的新快照；输入不被改动
    pub removed: usize,          // 按当前可信时间已到最终截止、正文被移除的片段数
    pub transferred: usize,      // 正常区逻辑到期、转入回收区并固定最终截止的片段数
    pub retained: usize,         // 保留原文且固化收紧期限的有效片段数
}
impl Clone for RawSnapshotSweep {}
impl PartialEq for RawSnapshotSweep {}
impl Eq for RawSnapshotSweep {}
impl Debug for RawSnapshotSweep {} // 经 RawSnapshotV1 的脱敏 Debug

pub struct RawImportReceipt {
    pub domain: RawDomainKey,
    pub committed_at_ms: u64,
    pub duplicate: bool,
    pub replay_protection_exhausted: bool,
    pub fragments: Vec<RestoredRawFragment>,
}

pub struct RestoredRawFragment {
    pub key: u64,
    pub session: SessionId,
    pub zone: RetentionZone,
    pub normal_deadline_ms: u64,
    pub final_deadline_ms: Option<u64>,
}
impl Clone for RawImportReceipt {}
impl Eq for RawImportReceipt {} // 含 PartialEq、Debug 派生
impl Clone for RestoredRawFragment {}
impl Eq for RestoredRawFragment {} // 含 PartialEq、Debug 派生

impl SessionRuntime {
    pub fn install_raw_history_grant(
        &mut self,
        ingress: &TrustedIngress,
        domain: RawDomainKey,
    ) -> Result<RawHistoryGrant, GatewayError>;

    pub fn revoke_raw_history_grant(
        &mut self,
        grant: &RawHistoryGrant,
    ) -> Result<(), GatewayError>;

    /// 文件适配在读取、净化与导入前复用的历史访问闸门。
    pub fn validate_raw_history_access(
        &self,
        access: SessionAccess<'_>,
        grant: &RawHistoryGrant,
        domain: &RawDomainKey,
    ) -> Result<(), GatewayError>;

    pub fn export_raw_snapshot(
        &mut self,
        access: SessionAccess<'_>,
        committed_at_ms: u64,
    ) -> Result<RawSnapshotV1, GatewayError>;

    pub fn import_raw_snapshot(
        &mut self,
        access: SessionAccess<'_>,
        grant: &RawHistoryGrant,
        snapshot: &RawSnapshotV1,
    ) -> Result<RawImportReceipt, GatewayError>;
}
```

签名补充说明：

- `validate_raw_history_access`：精确签名 `(&self, SessionAccess<'_>, &RawHistoryGrant, &RawDomainKey) -> Result<(), GatewayError>`，是导入的鉴权前置（§R.6.1 第 1–2 步），也供文件适配在读取/净化旧档前对当前请求做同一鉴权：留存已启用、当前请求复验（`check`）、域投影等于目标域、许可在册未撤销且绑定同运行实例与精确域；任何失败不改变状态。通过本闸门不等于内容可导入——导入另受修订、期限、预算与语义校验约束。
- `install_raw_history_grant`：要求留存已启用、`ingress.run_instance()` 等于协调器运行实例、域内稳定凭据归属当前有在册凭据持有（否则 `InvalidInput`）；账本上限 64 条，满额 `CapacityExceeded`。能力私有构造，只绑定协调器、运行实例与精确域；默认不可用，撤销前一直有效，可重复用于该域多次导入尝试。`revoke_raw_history_grant` 幂等置位，异协调器句柄 `ForeignRequest`，未知句柄 `StaleHandle`。**撤销许可只撤句柄，不删除正文**（§R.2.3）。
- `export_raw_snapshot`：域由当前请求投影得出（含当前凭据归属解析），不接受调用方另行指定；`committed_at_ms` 不得早于 `access.now_ms`（`InvalidInput`），由受信宿主在密封快照时注入。快照携带导出时归属绑定的授权修订号。全部校验通过、且快照可完整编码后才一次性提交新片段键与序号推进；任何失败（含键候选耗尽与编码超限）不产生半更新（§R.7）。
- `import_raw_snapshot` 见 §R.6 恢复算法；`duplicate == true` 表示规范内容完全相同的幂等重放（§R.6.4），未制造任何事件或计数变化。
- `sweep_expired` 见 §R.8；无 I/O、全量预检、输入值不被改动。
- 新增错误变体沿用：`GatewayError::RawSnapshotInvalid(&'static str)`，专用于 v1 线格式与结构/语义一致性损坏（magic/版本/校验和/长度/枚举/字段语义/事件关系），与调用方输入错误区分。

### R.4 时间模型

- 持久化使用受信宿主注入的 **Unix epoch 毫秒**单一时间轴；运行层不读取系统时钟，也无法自行验证宿主是否真的使用 epoch 毫秒。启用持久化的宿主必须从构造 `SessionRuntime` 起在同一时间轴上注入全部 `now_ms`；未启用持久化时保留 G1–G3 的进程内单调毫秒契约，两者不混用。
- 导出：`committed_at_ms >= access.now_ms` 必须成立。快照保存提交时间与每片段 `created_at、normal_deadline、hard_deadline、final_deadline（已固定时）`，全部为原运行时间轴上的绝对值。
- 导入（重开）：`now_ms < snapshot.committed_at_ms` 返回 `ClockWentBackwards`，失败封闭；运行内既有 `last_now_ms` 回退检查不变。`sweep_expired` 同样要求 `now_ms >= snapshot.committed_at_ms`，否则 `ClockWentBackwards`，输入不被改动。
- **收紧政策，不续期**：导入、读取/维护与 `sweep_expired` 对每片段取收紧结果，并共享同一**有效生命周期算法**——
  - `eff_normal = min(原 normal_deadline, created_at + 当前 normal_ms)`
  - `eff_hard = min(原 hard_deadline, created_at + 当前 normal_ms + 当前 recycle_ms)`
  - `eff_final = 原 final_deadline.map(|f| min(f, eff_hard))`
  - **有效最终截止**：已固定时取 `eff_final`；尚未固定时按 `min(eff_normal + 当前 recycle_ms, eff_hard)` 推算——即"原（收紧后）正常截止 + 当前回收时长"。由此，收紧政策（例：旧 50/50、新 100/10）下 `now` 一超过 `原 normal + 新 recycle` 即对导入、管理读取、导出与净化**即时拒绝**，不再等到（可能更晚的）硬截止；自然回收仍按原正常截止计算逻辑回收点，不按迟到维护或恢复时刻重给完整回收窗口。
  - 当前政策候选上界在 `checked_add` 溢出时视为"该上界不收紧"，最终值仍不超过档内原值；**有效最终截止推算加法溢出即失败封闭**（导入拒绝、净化整单失败、读取返回 `IdentifierExhausted`），不用饱和运算悄悄放宽期限。
- 正常区逻辑到期（`now >= eff_normal`）沿用 G3：维持入口以存储的有效正常截止作为逻辑回收时间；恢复后的正常截止不超过既有最终截止；`now >= 有效最终截止`（含等号）即对查看、恢复、维护、快照维护与全部使用路径拒绝正文。
- 渠道原始时间（`source_timestamp_ms`）与事件登记时间（`received_ms`）原样保真，不参与期限计算，不能延长任何期限。

### R.5 v1 线格式（`moe-raw-snapshot` v1，字节精确）

> 修订说明：v1 仍在 G4 批次内收敛，无已发布字节兼容负担。首次修订在内容区加入稳定凭据归属字段；本闭环审查修订再加入 `authorization_revision` 与稳定片段键撤销栅栏两个字段，并把提交时间纳入校验和覆盖范围。

- 全部整数为**小端**定长；字符串为 `u32 字节长度 + UTF-8 字节`；可选标量为 `u8 标志（0=无，1=有）+ 值`；计数为 `u32`。
- `content_checksum` 为 **FNV-1a 32 位**（offset basis `0x811C9DC5`、素数 `0x01000193`），覆盖 `[16, len)`——**提交时间与内容区一并纳入完整性校验**，不含 magic 与版本。它**只检测意外损坏，不作内容同一性或真实性证明**：32 位非密码学摘要存在可构造碰撞，重复导入与 CAS 改用规范内容的 SHA-256 指纹（§R.6.4，提交时间独立排除），不比较 FNV 校验和。
- 总长度上限 `RAW_SNAPSHOT_MAX_TOTAL_BYTES = 16_777_216` 字节；解码在分配前先检查总长度，再按剩余字节检查每个长度前缀与计数，坏长度/坏计数明确拒绝，不按声称值预分配。编码方向同样前置预算：内容区逐字段写入，累计长度超过上限立即 `CapacityExceeded`，不先分配超限缓冲。结构化导入（`import_raw_snapshot`）不绕过该预算：导入先按结构计算内容区精确字节数，连同头部超过上限即 `CapacityExceeded`。

| 偏移 | 大小 | 字段 |
| --- | --- | --- |
| 0 | 8 | magic = `4D 4F 45 52 41 57 31 00`（`"MOERAW1\0"`） |
| 8 | 4 | `format_version` u32 = 1 |
| 12 | 4 | `content_checksum` u32（FNV-1a，覆盖 `[16, len)`） |
| 16 | 8 | `committed_at_ms` u64 |
| 24 | 变长 | 内容区，依次为： |

内容区布局（顺序固定，无分隔符）：

```text
str  identity.workspace_id
str  identity.user_id
str  identity.instance_id
str  subject
str  channel
str  scope
str  credential（稳定凭据归属，identifier 规则）
str  hint
u64  authorization_revision（导出时归属绑定的授权修订号）
u8   replay_protection_exhausted（0/1）
u32  revoked_host_event_id_count
×    str revoked_host_event_id
u32  revoked_fragment_key_count
×    u64 revoked_fragment_key
u8   has_source_watermark（0/1）
[u64 highest_source_order]
u32  fragment_count
×    fragment:
       u64 fragment_key
       u8  zone（0=Normal，1=Recycle）
       u64 created_at_ms
       u64 normal_deadline_ms
       u64 hard_deadline_ms
       u8  has_final_deadline（0/1）
       [u64 final_deadline_ms]
       u64 lifecycle_version
       u32 processed_through
       u32 event_count
       ×   event:
             u8  role（1=User，2=UserHistory，3=Assistant，4=ExternalAgent，
                       5=ToolReceipt，6=InjectedContext，7=Background）
             str body
             u64 received_ms
             u32 parent_ordinal（0=无父事件，否则原片段内 1 起始序号且必须小于自身序号）
             u8  has_source_timestamp_ms（0/1）+ [u64]
             u8  has_source_order（0/1）+ [u64]
             u8  has_client_request_hint（0/1）+ [str]
             u8  has_host_event_id（0/1）+ [str]
             u8  terminal（0=无，1=Completed，2=Failed，3=Cancelled，4=Unknown）
             u8  acknowledgement（0=无，1=Confirmed，2=Skipped）
```

解码校验（全部失败为 `RawSnapshotInvalid`）：magic、版本、校验和、总长与剩余字节、UTF-8 有效性、枚举取值、标志取值、`parent_ordinal < 自身序号`、标识符与正文规则（身份/主体/渠道/范围/凭据归属/hint/宿主事件 ID/客户端提示按 identifier 规则；正文非空、无 NUL，字符数以快照总字节预算为上界——回复正文上限由宿主配置，可能超过入口 16,384 字符，故编解码不采用入口上限，导入时按当前运行 `body_chars` 预算检查）、撤销宿主事件 ID 与撤销片段键各自去重；内容区尾部不得有余字节。解码完成后执行与结构化导入/净化**共享的语义校验**（§R.6.1 第 5 步，`validate_content`）：重复片段键、片段键同时存活且被撤销、宿主事件 ID 同时存活且被撤销、存活宿主事件 ID 重复、回收区片段缺少已固定最终截止、`created_at <= committed_at`、`created_at <= normal <= hard`、`created_at <= final <= hard`、`received_ms` 不早于创建且不晚于提交、`processed_through <= 事件数`、确认前缀内逐事件已确认、用户角色事件无父事件、非用户事件必须有父事件且父事件为用户角色。语义坏档在解码即拒绝，不能先发布再等待维护触发错误。`encode` 为确定性重编码，结构化快照相同则字节相同；超过总长上限返回 `CapacityExceeded`。

### R.6 恢复算法（`import_raw_snapshot`）

#### R.6.1 完整预检（全部通过前不改动任何状态）

1. **鉴权闸门（复用 `validate_raw_history_access`）**：留存已启用；`check(&access)` 复验当前请求、运行实例与时间；`RawDomainKey::from_request(&ingress, 当前请求)` 等于快照域（§R.2.2 第 3 步含凭据归属解析）；`RawHistoryGrant` 在册、未撤销、同入口运行实例且域精确匹配。文件适配在读取/净化前调用同一闸门。
2. **授权修订闸门**：快照 `authorization_revision` 必须等于当前凭据归属绑定的修订号，否则 `Revoked`（§R.2.2 第 4 步）。
3. `now_ms >= snapshot.committed_at_ms`，否则 `ClockWentBackwards`。
4. **结构与 16MiB 预算**：`validate_content` 语义校验（§R.5 解码校验清单，解码与导入共享同一实现）；按结构计算内容区字节数，连同头部不超过 `RAW_SNAPSHOT_MAX_TOTAL_BYTES`——结构化导入不绕过线格式预算。
5. 域内无活动片段冲突：本域已存在不属于既导入记录的片段（含完全未导入过却有在域片段）返回 `InvalidInput`；导入不与运行内已登记片段混合。
6. CAS（§R.6.4，规范内容 SHA-256 指纹比较）与导入账本容量：记录条数上限 64 域；保留首导入内容区字节数的累计接纳预算，总和不得超过 `RAW_SNAPSHOT_MAX_TOTAL_BYTES`，超限在发布前整体拒绝（`CapacityExceeded`），不静默淘汰记录。账本只持有指纹、稳定域、片段键、首提交时间与计费字节数，不持有正文；该预算不是实际常驻正文大小。
7. **栅栏冲突（域级）**：快照内存活片段的稳定片段键或存活事件宿主 ID 命中当前稳定域已撤销栅栏（跨凭据轮换的同域隔离记录一并计入）时整体拒绝（`InvalidInput`）——首次导入旧快照不能凭"事件无宿主 ID"复活已撤销正文（§R.2.3）。幂等重放（第 6 步判定 duplicate）不受此步影响，不复活已清理片段也不新增事件。
8. 容量预算：片段键快照内唯一（语义校验已含）；每片段事件数 ≤ `events_per_session`；正文 ≤ `body_chars`；正常区片段/事件/字符并入 `limits`，回收区片段/事件/字符并入 `retention` 回收配额；任何溢出或超限 `CapacityExceeded`。
9. 期限与到期：按 §R.4 收紧并推算**有效最终截止**（推算溢出即 `IdentifierExhausted` 失败封闭）；任一片段 `now >= 有效最终截止` 返回 `RawExpired`（最终截止等号不可导入），整单拒绝、不部分导入。存量的部分到期快照应先经 §R.8 的 `sweep_expired` 净化（文件适配可先原子提交净化快照再导入）。
10. **栅栏账本累计预算预演**：新增撤销宿主事件 ID 与新增撤销片段键按全部隔离域累计，连同隔离域条目数一起以正常区全局事件数为上限；放不下时在发布前**整体拒绝**（`CapacityExceeded`），不静默丢弃栅栏后放行内容。一旦账本已耗尽（`replay_protection_exhausted`），不再继续增长；快照携带的耗尽标志照常并入。
11. 计数器：`session_sequence` 增量 `checked_add` 预演，溢出 `IdentifierExhausted`。**档内片段键与生命周期版本不折入全局序号/代际计数**（§R.6.2/§R.7）：一个域的 `u64::MAX` 键或 `u64::MAX` 版本不毒化其它域的导出与转移，全局计数只按必要增量推进。

#### R.6.2 原子发布

预检通过后一次性发布：新 `SessionId` 顺序签发；片段 `isolation`/授权代际取当前请求；`active_until_ms = None`、`last_user_ms = None`、`batch = None`、`revision = 0`；生命周期按收紧后值与档内版本重建（档内版本只保存在该片段上，不推进全局代际）；事件按原序号、角色、正文、渠道时间、来源顺序、客户端提示、宿主事件 ID、确认标记重建，父事件序号保真；用户类事件（`User/UserHistory`）一律补 `History` 型登记元数据并将未终结者置为 `Cancelled`，同时挂接**惰性交互记录**（请求序号固定为 0，任何新请求都不可能命中），使一致重传可命中幂等重复路径，而终结/追加/取消/推理全部被既有闸门拒绝。导入完成后推进 `session_sequence` 与 `last_now_ms` 并写入无正文的导入记录（含首导入计费字节数）；`raw_key_sequence` 与 `lifecycle_generation` 不因导入折入档内极值（§R.6.1 第 11 步）；`replay_protection_exhausted` 只能置位不能清除。

#### R.6.3 清理栅栏与耗尽状态

- 快照按**完整稳定域**携带栅栏：已撤销宿主事件 ID 集合 + **已撤销稳定片段键集合** + 来源顺序最高水位 + 耗尽标志，与正文同一快照密封，不使用全局水位，也不只依赖可选 `HostEventId`——片段键栅栏保证事件没有宿主 ID 的已清理片段同样不能被旧快照复活。
- 导入将栅栏并入**当前请求隔离域**的清理账本（与 G3 清理同一数据结构，合并去重、水位取最大），使重启后的新登记继续拒绝已撤销宿主事件 ID（`Revoked`）、旧来源顺序只按 `UserHistory` 处理不续活跃期；冲突裁决见 §R.6.1 第 7 步。
- 运行局部请求序号栅栏不导出、不导入：旧 `TrustedRequest` 因绑定旧运行实例在结构上无法跨重启重放，跨重启防重放由宿主事件 ID、稳定片段键与来源顺序水位这些稳定栅栏承担。
- 账本累计预算沿用 G3（宿主事件 ID 与隔离域条目各以正常区全局事件数为上限，片段键并入同一累计口径）：放不下时**整体拒绝**（§R.6.1 第 10 步）；耗尽后账本不再增长，清空、恢复或重签能力不能重置已耗尽或已撤销状态。
- 当前运行已耗尽时，任何非幂等的新导入在分配/克隆/发布前由 `check_replay_budget` 拒绝（`ReplayProtectionExhausted`），不依赖清理时因预算不足未能保存的具体键/事件栅栏。尚未耗尽的新运行可以首次恢复携带耗尽标志的最新快照，并永久置位；此后只允许已经在册、精确内容相等的无新增幂等回执（§R.6.4），已清理片段不重建。

#### R.6.4 重复导入与 CAS（规范内容指纹）

- 每域首导入只保存**规范内容的 SHA-256 指纹**、完整稳定域、已导入片段键集合、首提交时间和首导入内容区字节数；不克隆或持有结构化快照、事件正文或其可逆编码。记录上限 64 域，累计接纳预算仍按 §R.6.1 第 6 步执行，不因清理而释放防重放元数据。
- 指纹复用 v1 内容区的确定性编码，覆盖域、授权修订、耗尽标志、撤销宿主事件 ID 序列、撤销片段键序列、来源顺序水位、全部片段键/区/期限/版本/水位/事件正文与元数据；排除头部 `committed_at_ms`。使用评审后的 `sha2`，不自制密码学实现，不以 FNV32 或默认集合哈希判重。
- 指纹相同才返回 `duplicate = true`，不制造事件、不推进身份计数、不重置水位或耗尽状态；回执按记录键集合解析当前仍存活的句柄，已清理片段不出现也不复活。指纹不同返回 `VersionConflict`，无论提交时间先后，不能在已导入/登记状态上叠写。
- 此处依赖 SHA-256 的抗碰撞假设，不再宣称持有全文后逐字段比较或数学上零碰撞；该指纹不持久化为新的正文档案，不证明授权、来源真实性或抗恶意文件篡改。编码计算会临时分配受 16MiB 上限约束的缓冲，返回后释放，未承诺安全内存擦除。
- 幂等重放同样要求 §R.6.1 第 1–5 步成立（当前鉴权、修订一致、时间、无活动片段冲突），快照本身不因曾经导入过而免检。
- 成功的幂等回执会将运行内防回拨时间水位 `last_now_ms` 推进到本次注入时刻，后续操作不能再使用更早时间；这是时间检查的一致性，不改变快照字节、事件/栅栏账本、确认水位或身份计数，也不重建已清理正文。失败路径不推进该水位。

#### R.6.5 导入结果的权利边界

导入不产生：活跃会话（`read_active` 返回 `SessionExpired`）、可完结/可追加交互（惰性交互记录对任何新请求返回 `ForeignRequest` 或 `InteractionClosed`）、Agent 绑定与执行（`bind_session` 走 `read_active` 同样拒绝）。导入的未确认历史**并非永久禁止新批次**：历史只允许在当前完整闸门下显式开新批次——受信宿主的新用户事件按现行规则登记并滑动续期后，`issue_idle_batch` 才可能就绪；导入本身不签发任何批次、任务或结果（导入片段 `last_user_ms` 为空、无活跃会话，故导入后立即签发返回 `NotReady`），旧批次/交互/Agent 任务或结果不可复用，不因新消息或重开获得执行权，新处理不代表长期提交。旧运行实例的 `SessionId/InteractionId/BatchTicket/ManagementCapability/TrustedRequest` 句柄在新实例内一律 `ForeignRequest/StaleHandle`，不被复制或复活。

### R.7 导出规则

- 域由当前请求投影（含当前已认证凭据的稳定归属解析与授权修订解析）；仅导出稳定域精确相等的片段（含正常区、回收区、逻辑到期待转移者），其他域不受影响。同一入口内归属不同的两张有效凭据互不可见：正文、片段键与清理栅栏（含水位与片段键栅栏）双向隔离。
- 导出分三阶段，任一失败不产生半更新：先对域内全部片段做完整校验——`revoked` 置位拒绝（`Revoked`，§R.2.3）、原授权代际落后于当前权威配置拒绝（`Revoked`，先 `maintain_retention` 撤权清理后再导出）、已达有效最终截止拒绝（`RawExpired`，先维护/清空）——两类内容不得借导出洗成可恢复历史；再在本地状态构建快照并**预演编码**；全部通过后才一次性提交：新片段键写入会话、`raw_key_sequence` 推进到最后一个分配候选。**编码超限（`CapacityExceeded`）或键候选耗尽（`IdentifierExhausted`）时键与序号都不先行发布**，重试不消耗键空间。
- 新键一次性预分配：候选自 `raw_key_sequence + 1` 起步，跳过本稳定域已用的片段键（在域片段、导入记录与清理栅栏中的键）——**已撤销键不复用**；档内极端键值不折入全局序号，一个域导入 `u64::MAX` 键不会耗尽其它域的键空间，同域新键以最小未用候选分配。既导入片段沿用其键；键是域内唯一的不透明序号，不是授权，也不跨域比较。
- 栅栏区收集本稳定域全部清理账本条目（按各条目原凭据的归属解析归域，凭据撤销后仍可归入原域），合并去重（宿主事件 ID、稳定片段键）、水位取最大，耗尽标志如实携带；运行局部 `cleaned_requests` 不导出（§R.6.3）。
- `encode` 产出的字节由外层适配持久化；运行层不落盘、不建临时文件。重复导出不重掷片段键：同状态两次导出的编码字节逐字节相同。

### R.8 快照过期维护与收紧（`RawSnapshotV1::sweep_expired`）

```rust
pub fn sweep_expired(&self, now_ms: u64, retention: &RawRetention)
    -> Result<RawSnapshotSweep, GatewayError>;
```

供文件适配在导入前净化过期快照：无 I/O、不触碰任何运行状态，输入快照不被改动；先拒绝 `now_ms < committed_at_ms`（`ClockWentBackwards`），再对全部片段按 §R.4 收紧期限并推算**有效最终截止**做全量预检（含全部 `checked_add`，推算溢出整单失败 `IdentifierExhausted`），然后构建净化后的新快照。对每片段判定：

- `now >= 有效最终截止`（未固定时按原正常截止 + 当前回收时长推算并封顶硬截止，等号即过期）：**移除**。片段全部正文与事件不再出现在结果中；其**稳定片段键**、宿主事件 ID（按片段内顺序去重）与事件来源顺序最大值一并并入结果的撤销栅栏与水位——清理不回退任何栅栏，也不只收集可选宿主事件 ID。
- 正常区且 `now >= eff_normal` 但未到有效最终截止：**转移**为回收区，最终截止固定为该有效最终截止——自然回收按原（收紧后）正常截止计算逻辑回收点，不按维护时刻重给完整回收窗口；转移出的片段必然仍处于恢复期内，不会转入已最终到期片段；生命周期版本 `checked_add(1)`，溢出整单失败 `IdentifierExhausted`。
- 其余片段**保留原文并固化收紧期限**：正文、事件及生命周期版本不改写；正常截止、硬截止和已固定最终截止全部写入有效收紧值。转移分支同样保存收紧后的正常/硬截止，最终截止固定为逻辑计算值。不重给时长；后续以宽松政策重开，也不能放宽这些已落盘期限。

保证与边界：

- 维护不发执行权：结果是仍不带权限证明的快照，导入仍走 §R.2.2 完整鉴权链；不重置耗尽标志、不解除撤销栅栏、不放宽任何档内期限。
- `removed`/`transferred`/`retained` 与结果快照一致；全部片段移除时结果为仅含栅栏的零片段快照，仍可正常导入（§R.6）。
- 本接口不替代导入预检：结构损坏、域冲突、容量不足等仍在导入时失败封闭；`sweep_expired` 只按期限净化正文（语义校验与解码共享，坏档在解码即拒）。
- 典型文件适配流程：载入字节 → `decode` → `sweep_expired(可信当前时刻, 当前政策)` → 原子提交净化快照 → `import_raw_snapshot`；适配在载入与净化前对当前请求调用 `validate_raw_history_access` 完成鉴权。

### R.9 保证与限制（如实声明）

- 本批交付：无 I/O 的导出/导入契约、稳定域（含受信宿主声明的稳定凭据归属及授权修订）与当前授权映射、能力撤销/历史授权撤销的导出栅栏（宿主事件 ID、稳定片段键、来源顺序水位、耗尽标志）、稳定片段键撤销栅栏的首次导入裁决、导入/读取/维护/净化共享的有效生命周期算法、Unix epoch 毫秒时间与收紧规则（提交时间纳入完整性校验）、完整预检后原子导入、新历史句柄、重复导入幂等与规范内容指纹 CAS、导入记录条数与累计接纳预算、栅栏账本累计预算（放不下整体拒绝）、有界 v1 编解码（双向预算前置，语义坏档解码即拒）、快照过期维护 `sweep_expired`（固化保留与转移片段的有效期限）、导出编码预检（编码失败不发布键）。
- 不承诺：文件锁、崩溃原子性、断电耐久、坏档保留策略（`moe-raw-local` 步骤 3 交付）；防恶意整份旧档替换（快照可被整份伪造，鉴权在当前授权链；从未被当前权威栅栏记录过的旧正文快照无法被运行层单独识别为过期——适配必须持久化并呈现**最新**快照与栅栏）；跨运行去重；加密或物理擦除。
- 已知限制：宿主谎报时间轴无法被运行层发现；宿主所报稳定凭据归属的业务稳定性（是否真是跨重启同一逻辑凭据）及其授权修订语义（何时算撤销并换发）同样无法被运行层验证，运行层只保证"未声明即拒绝、声明即精确比对、在册凭据归属不可中途改写、一条归属同时只属一张在册凭据、修订只前进且已退役修订不可重绑"；导入记录仅存无正文的规范内容指纹与稳定键元数据（上限 64 域，仍按首导入内容字节累计 16MiB 接纳预算），判等依赖 SHA-256 抗碰撞假设；导出不包含运行局部请求序号栅栏。

## 本地原文存储

### F.1 边界与启用

- `moe-raw-local` 的运行依赖仅为 workspace 路径 `moe-agent-runtime` 与 Rust 标准库；测试另以路径 dev-dependency 使用 `moe-memory-core` 构造合成身份。适配不依赖宿主、GUI、模型或持久化实现，长期记忆日志格式不变。
- 调用方显式选择 `CreateNew` 或 `OpenExisting`，提供受信目录、当前 `TrustedIngress`/`TrustedRequest`、精确 `RawDomainKey`、当前历史许可与受信 Unix epoch 毫秒。适配通过 `RawDomainKey::from_request(&ingress, &request)` 重新计算域并逐字段比较；不从路径、快照或凭据序号推断归属。缺 hint、稳定凭据归属或当前许可时拒绝。
- API 为 `RawLocalAccess::new(runtime, ingress, request, grant, bound_domain, now_ms)`、`RawLocalStore::open(root, mode, access)`、`store.checkpoint(access, expected_revision)` 与 `store.restore(access, retention, expected_revision)`。每次操作都构造新 access 并复验；`OpenMode` 只含 `CreateNew`/`OpenExisting`。
- 不构造 Store、不调用其显式开库方法时没有原文文件 I/O。启用后只访问选定根目录下的三个固定名称，不遍历父目录或其他域：`raw-local.v1`（唯一当前快照）、`raw-local.lock`（固定锁）、`raw-local.pending`（单次提交临时帧）。目录本身由可信宿主选定；路径不得来自消息或模型输入。
- 独立 `raw-local.lock` 由 `File::try_lock` 跨进程排他占用；锁句柄在 Store 生命周期内持有。锁文件永不删除、不自动破锁。一个根目录只承载一个显式稳定域，重开时帧内域必须与当前请求及 Store 绑定域完全相等。
- Store API 不把运行时历史访问许可变成路径或档案权限。所有触碰已有原文的打开、读取、导出、净化、检查点和恢复阶段，均以 `SessionRuntime::validate_raw_history_access(SessionAccess::new(...), grant, domain)` 对当前入口和精确域重新鉴权；快照修订号、完整性校验和以及旧句柄均不授予访问权。CreateNew 仅在初始快照提交成功后固定该次 `RawHistoryGrant` 私有句柄；OpenExisting 不建立运行基线，检查点返回 `BaselineNotRestored`。
- 每次检查点既验证本次 access，也用当前 `SessionRuntime` 重新验证 Store 固定的 grant。该私有句柄把 Store 绑定到成功创建或恢复该基线的运行实例；新建空运行即使持有同域新 grant 并通过 CAS，也不能覆盖已有档案。

### F.2 独立 v1 帧格式

所有整数为 little-endian；帧无可选字段、扩展尾部或隐式 padding。文件长度上限为运行层 `RAW_SNAPSHOT_MAX_TOTAL_BYTES` 加 44 字节，长度先由文件元数据和已分配的有界缓冲检查，之后才解码。

| 偏移 | 长度 | 字段 | v1 规则 |
| --- | ---: | --- | --- |
| 0 | 8 | magic | ASCII `MOERLOC1` |
| 8 | 4 | frame version | 仅 `1` |
| 12 | 8 | CAS revision | 初始空快照为 `1`，每次成功检查点严格加一；溢出拒绝 |
| 20 | 8 | committed epoch ms | 宿主注入的 Unix epoch 毫秒；不得读取系统时钟 |
| 28 | 8 | payload length | 精确等于后续运行层 payload 字节数 |
| 36 | N | payload | `RawSnapshotV1::encode()` 的完整字节 |
| 36+N | 8 | checksum | FNV-1a 64，覆盖偏移 0..36 及全部 payload，不含 checksum 字段 |

总长度必须精确等于 `44 + N`；短帧、附加字节、错误长度、未知 magic/version、校验失败、超预算或运行层 `RawSnapshotV1::decode` 拒绝的 payload 均为坏档。不得忽略、截断、覆盖或回退到空库。解码后还必须确认 payload 的 `domain()` 等于绑定域。该校验仅发现意外损坏，不提供认证、加密或恶意篡改保护。

运行层 payload 保持其自身 `moe-raw-snapshot` v1 格式和语义；适配不复制/重写字段，不保存授权、token、密钥、会话执行权或新私有快照格式。外层 CAS revision 与 epoch、payload（其中含运行层提交时间、完整域、正文、期限、确认前缀及撤销/顺序/耗尽栅栏）整体纳入 checksum。

### F.3 创建、打开及状态

- `CreateNew` 在授权后获取锁；仅当固定锁文件、快照和 pending 均不存在时创建。锁文件使用 `create_new` 建立且之后永不删除，因此中断在首次快照前也不会被当成新空库重建。用当前运行层导出生成初始快照并以 revision 1 提交；遇到既有档案、pending 或无法确认的状态就拒绝，绝不覆盖。提交成功后固定该 access 的 grant 作为检查点基线。
- `OpenExisting` 在授权后获取锁，只读取精确当前文件。缺失返回 `NotFound`；pending 存在、坏档或未知版本均保留原文件并失败封闭；不自动删除 pending、不自动恢复其候选提交，也不创建空库。成功打开只验证档案并记录 revision/time，不代表当前运行已恢复；必须先成功调用 restore，才能检查点。
- Store 记录已验证的内存 revision 与最近持久化 epoch。调用方必须显式提供期望 revision（CAS）及宿主时间。`now_ms < committed_epoch_ms` 为时钟回拨并拒绝；提交时间不倒退，revision 使用 checked arithmetic。Store 进入 poisoned 状态后拒绝全部读写/恢复，须释放并重新打开以核对明确落盘状态。
- `CommitReceipt` 明示 revision、epoch 与耐久等级：目录同步成功为 `FileAndDirectorySynced`；目标平台没有可用目录同步时为 `FileSyncedDirectorySyncUnavailable`。后者只确认临时文件 `sync_all` 与原子替换调用成功，不声称目录项已抵抗断电。
- 没有自动备份、历史帧、永久审计正文或后台扫描。成功原子替换后，适配管理范围内只有当前帧包含正文；清理后的帧包含净化正文和必要控制栅栏，不保留旧全文副本。

### F.4 检查点与故障契约

恢复净化会把保留/转移片段的有效正常截止、硬截止及已固定最终截止一并提交；恢复成功后直接关闭也已固化更严格政策，无需额外检查点。重复导入账本改为无正文的规范内容 SHA-256 指纹及稳定键元数据，详见 [运行层契约 §R.6.4](GATEWAY.md#r64-重复导入与-cas规范内容指纹)；文件 v1 格式及提交顺序不变。

检查点只表示该次显式检查点的快照已提交；不把此前内存中的 G3 操作冒称已持久化。先鉴权、精确域/CAS/时间验证、运行层完整导出和编码预算检查，再构造完整有界帧。随后按以下次序执行：

1. 在同目录以 `create_new` 创建固定 `raw-local.pending`，写入完整帧并调用文件 `sync_all()`。
2. 使用同目录原子替换将 pending 发布为 `raw-local.v1`；不先删除当前帧。
3. 在支持的平台同步父目录；仅在此完成后更新内存 revision/epoch 并返回耐久回执。

发布前且确认未触及当前帧的校验/CAS/容量/编码失败，不改变已提交状态。pending 创建之后的写入、文件同步、替换或目录同步失败一律 poison，返回含故障阶段的 `CommitOutcomeUnknown`；保留能保留的当前/pending 文件，不发布内存 revision 或成功回执。若替换已发生但目录同步失败，磁盘可见的新帧与未确认的断电耐久性明确视为“提交结果未知”，重开依据当前文件校验，不谎称旧帧仍在或新帧已耐久。进程中断留下 pending 时，后续打开明确拒绝并保留现场；本版不提供恢复接口。

帧完整校验、运行层预算/语义验证与授权都在任何新句柄导入前完成。历史恢复顺序固定为：当前许可复验 → 读取及验证帧 → 域/CAS 时间检查 → 再次鉴权 → `sweep_expired(now_ms, retention)` → 对净化结果原子提交正文和栅栏 → 再次鉴权 → `import_raw_snapshot` 创建新历史句柄。任何一步失败都不导入未净化正文；重复导入依赖运行层精确幂等规则，不复制事件。只有导入成功后，Store 才固定本次 grant 作为运行基线；授权句柄撤销后，单独重新签发许可不会重绑 Store，须以新许可成功恢复后才可再次检查点。OpenExisting 冷开不得凭当前许可与 CAS 覆盖档案。恢复不续期、不恢复旧执行权。检查点/净化提交成功与运行层导入成功是两个不同结果，不合并成跨层事务回执。

### F.5 平台保证与威胁边界

- `File::sync_all()` 对文件生效；仅可实际支持并测试的平台尝试同步目录。Windows MSVC 目录同步能力不可用时明确跳过，不声称替换目录项已抵抗断电；文件同步和文件系统原子替换也不等同于普遍的掉电事务保证。目录同步失败则提交状态未知并 poison。
- 本 crate 的验收目标为仓库固定的 Windows x86_64 MSVC Rust 1.99.0；其它平台保证须分别实测后补记。标准库文件锁依赖底层 OS/文件系统语义，不通过删除锁文件规避占用。
- 非密码学 checksum 不抵御有意伪造；不防止攻击者整体回滚旧档，不实现 OS 主人认证、加密、RAM/磁盘安全擦除，也无法追回外部备份、文件系统快照、硬件缓存或已返回给调用方的正文。
- `raw-local.pending` 或损坏的 `raw-local.v1` 会保留并阻止打开。需要人工/未来显式恢复流程核对；本 crate 不自行选择旧/新版本。不会静默丢坏档、清除栅栏或破锁。

### F.6 验证范围

使用只含合成身份、凭据和原文的临时目录。覆盖显式创建/打开、真实父子进程冷启动正常/回收恢复、确认水位、旧句柄失效、跨进程锁、时间回拨与截止等号、坏档/长度/未知版本/半写、CAS/容量/注入故障原子性、净化后旧全文无适配副本、精确域越权/重新鉴权拒绝及重复恢复不复制。运行层集成行为缺陷不在本批写范围内；若阻碍验证，记录具体失败与对应运行层接口，不修改运行层。

## 可见运行日志

### L.1 目标与边界

本模块让获准查看者回答三个问题：后台正在做什么、哪里出错、一次运行经历了哪些步骤。它是诊断与展示设施，不是新的记忆类别、聊天原文库或执行账本。2026-10-13 经用户明确启动，首批纯内存服务已实现；本节保留完整目标契约，已实现范围及限制见本节末尾，公开 Rust API 以 [agent-runtime README](../crates/moe-agent-runtime/README.md#可见运行日志首批纯内存服务) 与 Rustdoc 为准。

- 首批仅在现有 agent-runtime 中实现标准库纯内存契约与回归，不增加 crate、依赖、HTTP 端口或 GUI 框架，不改变 R4 施工批次，也不恢复 G6–G8。
- 现有 memory-local 的追加日志承担命令持久化与重放，可能含记忆正文，不能直接当作用户可见日志读取。原文文件、运行快照、模型上下文和工具输出也不是本模块的数据源。
- 默认关闭；只有受信宿主显式配置采集策略后，才在内存中记录最小诊断元数据。采集许可不等于查看许可；查看、落盘、导出、删除和云传输分别授权，未配置就拒绝对应动作。
- 离线夹具可用合成身份和显式测试策略验证全部内存契约；不能据此宣称生产日志、桌面查看器或真实模型/渠道已经接通。

### L.2 信息分类与事件结构

类别与严重度正交；“后台消息”不等于聊天内容，“错误”也不自动等于整个任务失败。

| 类别 | 展示内容 | 典型事件 |
| --- | --- | --- |
| `Background` | 后台服务状态、阶段变化与受控提示 | 启动、等待、完成初始化、后端不可用。 |
| `Error` | 固定错误码、发生阶段、影响与安全建议 | 授权失败、版本冲突、模型不可用、写入结果不确定。 |
| `Run` | 单次运行的阶段、耗时和结果时间线 | 已受理、上下文准备、推理结束、终态登记、输出回执。 |

严重度采用 `Trace / Debug / Info / Warn / Error`；正常取消通常为 `Info`，未知结果或降级为 `Warn`，明确失败为 `Error`。崩溃用固定 `process.crashed` 事件和 `Error` 表达，不假设总能捕获崩溃。开发级别只控制详细程度，不能绕过脱敏与权限。

`LogEvent` 在完成安全投影后不可变，仅包含下列白名单字段；不开放任意 `String` 正文、任意键值属性或任意 JSON 扩展。

| 字段 | 约束 |
| --- | --- |
| `schema_version`、`event_id` | v1 模式；内部以受信宿主提供的进程日志代际、精确域和域内递增序号去重，重启不复用。对外只返回绑定获准视图的 opaque 事件别名，不输出原始序号。未知模式拒绝解析，不尝试显示原始内容。 |
| `occurred_at_ms`、`elapsed_ms` | 宿主注入的可选墙钟时间和单调耗时；无墙钟显示“时间不可用”。排序使用序号，时钟回拨不改写顺序或产生负耗时。 |
| `scope` | 经鉴权绑定的稳定桌宠实例域，或独立授权的宿主诊断域；不从显示名、当前活动角色或模型字段推导。宿主域不是“所有桌宠”。 |
| `run_id`、`step` | 宿主生成的运行关联标识和固定阶段枚举；无运行的服务消息不伪造运行 ID。外部请求 ID 不能直接成为受信关联 ID。 |
| `source`、`kind`、`level`、`event_code` | 固定来源枚举、类别、严重度和稳定事件码，例如 `agent.prepare.started`；不得让调用方自填模块路径或事件码。 |
| `message_key`、`safe_args` | 本地化模板和有界的枚举、计数、耗时参数；显示文本由模板生成，不接受模型回复、供应商错误正文或自由文本插值。 |
| `error_code`、`retry_hint` | 可选白名单错误码与“需人工确认 / 可显式重试 / 禁止重试”提示；提示不执行重试，结果未知时不得建议自动重发。 |
| `operation_state`、`transport_state`、`evidence_ref` | 分离的业务/传输观察状态与可选内部回执关联；无实际回执就没有已确认成功。关联不是授权票据，不能序列化活权限或直接跳转读取账本。 |
| `redaction` | 标明仅元数据、字段已省略或事件被拒绝；不保存被省略值。 |

桌宠实例、会话、运行和回执标识的展示使用域内 opaque 别名；真实身份仅供受信服务绑定与校验，不直接导出。不用正文或凭据的哈希充当安全别名。身份未核验的请求只能产生不含目标、账号和会话标识的固定宿主安全事件，不能猜测归属后写进某个桌宠日志。

### L.3 分层与可信接线

```text
已认证宿主调用既有服务 → 接收真实返回值或回执 → 类型化诊断事件
                                                  ↓
                                  可信归属校验、白名单安全投影
                                                  ↓
                                有界内存缓冲 / 日志健康状态
                                                  ↓
                                每次读取重新鉴权 → 只读查看器
```

- 首个实现候选放在现有 agent-runtime 的独立诊断子模块，使用标准库纯契约、策略和有界内存服务；memory-core 不依赖它，memory-local/search 不反向依赖运行层。
- 宿主在既有调用边界映射事件，不为记录日志而改写核心算法。logger 不直接访问文件、网络、系统时钟或全局活动角色；时间、代际、运行身份和许可由受信宿主注入。
- `LogEmitter` 由受信服务为精确域和运行创建，模型、Hook 输入和普通查询调用方不能构造或反序列化它。公开枚举只表示诊断数据，不构成受信身份。新事件只接受封闭类型，未知字段、控制字符和超长参数拒绝。
- `LogAccess` 由授权服务创建，绑定主体、实例/宿主域、许可类别、最高详细度、授权版本和有效期；服务对每次读取复验当前许可，不只校验查询参数。首版查看许可仅支持域、类别和详细度粒度，运行 ID 只是域内筛选条件，不授予或细分权限。重启不恢复活许可。
- 文件、终端与将来桌面壳属于宿主适配边界。首个内存实现不新建空适配 crate；若以后需要跨宿主持久化，再单独评审适配归属、依赖和磁盘格式。

首批可映射点如下；首批交付时现有代码尚未产生这些诊断事件，不为尚未接通的能力虚构“已执行”记录。后续接线（含产品阶段 D 的应用诊断入口）按同一封闭事件类型与边界裁决记录。

| 现有边界 | 可记录的安全事件 | 不得推导的事实 |
| --- | --- | --- |
| `TrustedIngress` / 会话入口 | 受理、重复请求、受控拒绝。 | 外部字段声称的身份或跨域原文可见性。 |
| `AgentRuntime::prepare / infer / finish` | 阶段开始、阶段返回、已登记的 `TerminalState`。 | `Completed` 不代表输出已送达，也不证明工具运行。 |
| `moe-chat-app` 外部完成回调 | 业务阶段与已登记 `TerminalState`；无传输回执时传输状态只记 `Unknown`（离线请求记有据的 `NotAttempted`）。 | `ModelOutcome::Text/Failed/Cancelled` 是业务结果，不证明请求已写出、写出前失败或远端取消；不从正文推断传输状态。 |
| 记忆门面调用返回值 | 检索阶段、获准计数、健康门拒绝、受信提交回执状态。 | 记忆正文、匹配片段或仅凭调用成功推断持久化。 |
| `HookRuntime` / `write_claude_context` | 准备输出、写出尝试、实际 `HookReceipt::outcome`。 | `Written` 仅证明宿主输出传输完成，不证明 CLI 消费或外部动作完成。 |
| 宿主生命周期 | 开始、正常退出、可捕获故障。 | 无尾记录不代表成功或已取消；断电时不保证写出退出事件。 |

`write_claude_context` 的 `Err` 不等于传输 `Failed`：部分写出或 flush 失败可能已登记 `Unknown`，写出后的回执登记也可能因授权失效失败。只采信与本次调用精确关联的真实回执；无法取得回执时保持“未知/未确认”，不能按返回错误或账本最后一条记录猜测，也不能自动重发。后续取得受信回执后才更新观察状态，不覆盖原错误事件。

运行列表是这些事件的有界派生视图，不成为新的权威状态。`operation_state` 可投影为进行中、完成、失败、取消、未知；`transport_state` 独立显示未尝试、已写出、失败、取消、未知。没有终态证据显示“未确认”，重启截断显示“中断/未知”；日志缺口不能把进行中自动判为失败或成功。重放日志、点击条目或导入文件均不得提交记忆、恢复许可或触发工具。

### L.4 权限与脱敏

- 查询域由 `LogAccess` 与当前授权共同限定；共享知识库可读、桌宠换皮或拥有某个别名均不授予日志权。按获准实例隔离，禁止默认跨宠聚合、按名称合并或提供未授权存在性探测。
- 权限过滤先于检索、排序、分页、计数和运行摘要；未授权条目不能影响可见总数、搜索建议、丢失计数或导出结果。运行摘要只由当前许可允许的事件投影，不复用更高权限摘要。无日志与无权限使用不同界面状态，但拒绝信息不透露目标是否存在。
- 不收集聊天/记忆正文、模型请求和回复、隐藏推理、工具参数与输出、Header、token、凭据引用、完整 URL、文件路径、环境变量或原始堆栈。错误通过明确的类型匹配映射到安全错误码，不直接使用第三方 `Display / Debug / to_string`。
- 安全投影必须发生在内存缓冲、运行摘要、文件、终端和 UI 之前；未知错误降为固定 `error.unclassified`，不得退回原始错误字符串。脱敏失败拒收并增加域内固定计数，不先保存再遮盖。
- 查看器只消费已投影 DTO，按纯文本渲染；不执行 Markdown/HTML/ANSI、不自动打开链接或路径。`Debug` 与模块自己的错误也不得泄露原始内容。
- 授权撤销、版本改变或许可到期使既有 cursor 和后续读取失效。缓存展示采用宿主显式配置的有界查看租约，租约不能超过许可剩余有效期；服务复验成功后才允许续租，暂停滚动不暂停到期检查。宿主注入单调时间，查看器在显示及交互前检查租约；缺少租约配置或不能判定有效性时不展示缓存。
- 收到撤权/变更通知、读取拒绝、租约到期或检测到断连/无法复验时，查看器隐藏并丢弃相应域的列表、详情、摘要和索引，重新授权前不恢复展示。不依赖一定存在的推送通知：未及时检测到的撤权最迟在当前租约到期时停止展示，不承诺无通知情况下即时清屏。已被用户复制的内容不可召回，不能承诺物理擦除或撤销已交付副本。

### L.5 内存、查询与故障语义

首个版本用同步的有界环形缓冲与 cursor 拉取，不引入异步运行时或无限订阅队列。下表描述接口意图；首批 Rust API 使用调用方提供的有界输出切片，名称与具体限制见 README：

| 接口意图 | 输入与结果 |
| --- | --- |
| `emit` | 受信 `LogEmitter`、类型化事件、注入时间；返回已接收/已省略/容量拒收，不回传敏感正文。 |
| `query` | `LogAccess`、有界过滤条件、页大小与可选 cursor；返回已授权安全条目、下一 cursor 与本域缺口提示。 |
| `list_runs / inspect_run` | 相同访问上下文；只投影获准事件，并标记证据不完整，不直接读取原文或业务内部集合。 |
| `health` | 相同访问上下文；返回获准域与类别/详细度内的采集开关、缓冲状态与损失计数，不暴露其他域或高权限类别的活动。 |

- 过滤支持类别、级别、来源、域内运行 ID、时间范围和模板生成安全文本；搜索词长度、扫描量、页大小均有硬上限。查看权限不隐含全文/原始错误访问权。
- cursor 是服务生成的不透明封闭句柄，绑定进程代际、主体、授权版本、域、过滤条件、分页方向及读取高水位；不能单独授予读取权，也不暴露全局序号或未授权偏移。分页和尾随高水位只由获准分区推进，不使用同域总体水位。首版仅支持进程内句柄，不序列化；追加事件不移动历史页高水位，实时尾随另取新高水位，同一事件别名不重复展示。
- 环形淘汰或读取落后只在当前许可允许的分区存在相关历史损失时返回 `Gap`，注明缺口后才继续，不静默假装连续；隐藏分区的淘汰不能触发缺口或降级。跨代际或授权变化要求重新查询。不按内部序号差估算丢失量，只有能按当前许可精确计算时才显示数量，否则显示“数量未知”；数量未知不是放行未授权缺口提示的理由。
- 容量策略必须同时限制事件数、实际分配字节、单条大小、域数、运行摘要数、别名映射、cursor 和并发查询；索引、字符串容量和健康计数槽位也计入预算，不能只计算序列化字节。标识和计数溢出不得绕回。生产配置由宿主显式提供，缺配置拒绝启用。
- 合成夹具可显式设置最多 2048 条、合计 4 MiB、单条 2 KiB、每页 100 条与 128 个运行摘要；这些只是回归边界示例，不是批准生产采集、保留时长或后台轮询频率。
- 容量隔离单元为“精确域 × 类别 × 详细度”的固定分区；事件、索引、运行摘要、别名、损失计数和健康槽位均按相同边界计费，不能用同域共享池抵消隔离。查询及 cursor 的预算还须绑定获准查看上下文，不能被其他上下文按需占满。启用策略时预先划分全部上限，全局上限为分区预算之和；隐藏分区不得借用、抢占或挤掉可见分区预算。若将来新增运行级/字段级权限，必须先扩展隔离标签与投影规则，否则不支持该策略。
- `Trace / Debug` 在各自分区内按策略省略，旧事件只能在本分区内淘汰；错误和终态的有限预留也不得跨分区挤占。重复告警只在同一分区按固定码和有限窗口合并，保留内部首次/末次序号与次数，对外仍需权限投影。只改变同域不可见事件，不得改变可见分页、缺口、摘要或健康结果；不承诺永不丢失，也不把本设计当作消除操作系统调度/硬件计时侧信道的保证。
- 诊断写入失败不能改变实际业务返回值、撤销已成功提交、把未知改成成功或诱发自动重试。业务账本/安全审计所需的强制持久化不由本模块替代；需要这类闸门时另设权威服务。
- 日志故障通过独立固定容量健康槽位汇报，不递归写同一 logger；不得回退为向 stdout/stderr 打印原始错误。CLI Hooks 的 stdout 是协议输出，禁止混入诊断；stderr 也只在另获许可时输出安全文本。

### L.6 查看器交互规范

这里只规定只读组件与交互，不交付 GUI、绑定桌面框架或重做宠物窗口。宿主完成查看授权后才能挂载查看器。

| 区域 | 内容与行为 |
| --- | --- |
| 顶部状态与筛选 | 显示明确的当前获准实例/宿主域、采集与连接状态；提供类别、级别、来源、运行和安全文本筛选，无默认“所有桌宠”。 |
| 三个视图 | “后台消息”显示 `Background`；“错误日志”显示 `Error` 及其他类别的 `Warn / Error`；“运行记录”显示按运行分组的阶段、耗时、业务与传输双状态。所有视图复用同一数据源和授权。 |
| 日志列表 | 时间、级别文字标签、来源、安全摘要、域内运行别名；新条目只在处于底部且开启“跟随最新”时自动滚动，暂停滚动不停止有界采集。 |
| 详情面板 | 展示固定字段、错误码、安全建议与证据是否完整；允许跳转到同域运行时间线，不展开原文、密钥、原始堆栈或账本。 |
| 运行时间线 | 区分“处理完成”和“已写出”；未知/中断/缺口保持可见。收到乱序时间戳按内部服务顺序展示，耗时不可用就明确标注。 |
| 操作 | 可获准复制单条安全摘要；“清空当前视图”只清本地显示缓存，不删除服务缓冲或磁盘文件，后续查询可能重新出现。不存在“重试执行”或隐式写操作。 |

必须分别覆盖加载中、已授权但无记录、无查看权限、采集未开启、采集降级、历史缺口、已断开、许可到期和许可已撤销状态；不能用一个“暂无日志”掩盖故障。未来桌面查看器采用可虚拟化列表，沿用宿主字体/间距体系；级别用文字与图形而非仅靠颜色区分，筛选、暂停、行选择与详情关闭均能键盘操作，保留可见焦点。实时更新不抢焦点、不逐条触发读屏播报；只提供可控的新增数量提示。

虚拟化仅限制渲染节点，不能代替内存预算。宿主须为查看端另行配置条目数、实际分配字节、已加载页数、运行摘要、详情、别名和去重索引的硬上限，所有 DTO 与索引容量共同计费；缺配置不挂载查看器。持续尾随、翻页和暂停滚动均遵守上限，达到阈值按明确窗口规则淘汰最旧页及其索引/详情引用，不能为保持选中项而无限保留。暂停位置被淘汰时显示“本地历史已淘汰”，区分服务端 `Gap`，不冒充删除服务记录；重新加载仍需鉴权并受相同预算约束。

### L.7 可选持久化与导出边界

首个版本只在内存中工作，退出后不保留诊断。文件/导出接口默认不存在或返回 `NotConfigured`，不能因为已启用采集或用户点击按钮而自动获取权限。

后续若明确批准本地文件适配，写入的也只能是同一安全投影；可评审逐行 JSON 模式，但不能修改或复用 memory-local journal、G4 原文格式及运行快照。文件根、允许实例域、单文件/总容量、轮转、保留期限、读写许可与平台耐久限制须单独确定；不默认启用天数、压缩备份、自动上传或正文调试档。文件系统权限不等于加密，哈希不等于防篡改或权威执行证明。

导出与复制属于独立交付动作：重新鉴权并确认精确域、过滤范围、条数/大小和目标，只交付安全 DTO；不得顺带打包原文、快照、配置或凭据。磁盘清理需要独立删除许可与明确根/域；清屏不删除记录，删除日志也不删除记忆或业务账本，且不承诺召回外部副本。

### L.8 验收与后续启动条件

| 验收组 | 必须证明 |
| --- | --- |
| 分类与关联 | 三类视图一致；固定错误码可检索；同一运行串联阶段；时间回拨、ID 耗尽和重启代际不导致碰撞或错误排序。 |
| 权限 | 跨宠/跨运行伪造、未知实例、共享读权限冒用、旧许可/cursor、撤权中分页均拒绝；计数、搜索、损失提示和摘要不泄露其他域。仅改变同域不可见类别/详细度的活动，保持相同可见输入，可见分页、缺口、摘要与健康结果必须等价；隐藏事件不能推进可见尾随水位。 |
| 脱敏 | 合成凭据、聊天正文、路径、URL、控制字符、注入文本及第三方错误串均不进入事件、缓存、`Debug`、终端或导出；只读 DTO 不包含原始错误。 |
| 结果真实性 | 仅 prepare 成功不显示已交付；`Completed` 与 `Written` 分开；取消、失败、未知、断电截断和日志缺口不变成成功；点击/重放不会执行业务。 |
| 容量与隔离 | 单条/数量/实际分配字节/索引/摘要/域数全部有界；高频消息降级可见且不递归，域内类别/详细度分区不互相挤占；分页快照不重不漏，真实缺口显式报告。查看端持续尾随、反复翻页与暂停时，DTO、页缓存、去重索引及详情均不超预算，历史淘汰明确区分本地与服务端。 |
| 故障独立性 | 注入诊断拒收和将来的文件故障，业务回执保持原样；stdout 协议字节不受污染。Hook 部分写出、flush 失败、写出后授权失效均不能仅因 `Err` 映射成确定未写出；无精确回执保持未知，且不得自动重发。 |
| 查看体验 | 加载、空、拒绝、降级、缺口、到期、撤销各有状态；暂停不抢滚动/焦点，清屏不冒充删除，键盘与非颜色级别提示可用。暂停/断连期间到期或撤权时停止展示并清理缓存；通知缺失时以显式租约上限封闭旧展示，未复验不能续租。 |

首批施工已按用户明确授权交付纯内存契约，配置仍只由宿主显式提供；离线夹具中的主体、域、级别和预算不构成生产授权。持久化、导出与桌面查看器必须另行明确范围；应用诊断入口已由产品阶段 D 在聊天应用与 Tauri 宿主接入（有界投影与查询），此首批之外的新采集边界仍须单独授权，不与 R4 或暂停阶段捆绑开工，也没有自动启动的后续日志阶段。

### L.9 首批内存实现与限制

- `crates/moe-agent-runtime/src/diagnostics.rs` 提供 `DiagnosticsService`、`DiagnosticsConfig`、`LogEmitter`、`LogAccess`、`RunHandle` 与 `LogCursor`；默认关闭。启用必须提供非零且跨重启不复用的宿主进程代际、精确域、采集级别、查看主体/版本/期限及全部预算。重新配置清空旧诊断并使全部旧句柄失效，不能通过版本改回恢复许可；没有从文件恢复活许可的入口。
- 固定类别、来源、阶段、事件/错误码和安全模板在入缓冲前确定，无自由正文、第三方错误文本或任意属性。公开 opaque 别名不实现 `Hash`，避免自定义 Hasher 抽取私有域/主体偏移；服务实例使用 checked 唯一标识而非可复用裸地址。真实身份与内部顺序不通过 DTO、错误或 `Debug` 输出。
- 容量按精确域×类别×详细度预分区；事件环槽可复用，运行登记和每查看授权的别名映射是重配置前的累计额度，到限明确拒收/拒读，不承诺无限尾随。cursor 额度独立于其他主体，查询同步串行且仅支持并发预算 1；实际 `Vec::capacity`、固定结构及保守分配开销计费，不声称测量平台分配器元数据或操作系统峰值。
- `query_into` 支持类别、级别、来源、事件码、单调时间半开区间、1–96 UTF-8 字节安全模板/事件码搜索及正反向分页；搜索拒绝控制字符、ASCII 大小写不敏感，不匹配原始内容。cursor 固定获准分区高水位并绑定所有过滤条件，追加不改变历史快照，淘汰显式返回 `Gap::Possible` 而不猜测缺失数量。跨分区排序按受理顺序，内部顺序由有界分区序号在 u128 中求和生成，不增加能被隐藏分区耗尽的共享序号预算，也不对外暴露它。
- `list_runs_into` 与 `inspect_run_alias_into` 只使用当前许可内的事件及别名；业务/传输分别采用各自最新证据，没有回执即未知。可见分区的淘汰、拒收或省略均保守标记证据不完整，可能连带影响同域其他可见运行，但隐藏分区不影响该状态。运行别名可跨获准分区关联且仅在原授权视图中解析；所有读取错误清空输出切片，不发布占位别名。
- 本批没有重复告警合并、优先级预留、查看端缓存租约/缓存管理、GUI、文件、终端、导出或业务边界采集；不把合成事件当作真实 Agent、Hook 或模型执行。后续产品阶段 D 已在聊天应用与 Tauri 宿主接入应用诊断入口（有界投影与查询），查看端缓存租约、独立查看器 GUI、文件、终端与导出仍未实现。DTO 交付不保证既有副本即时清除，后续查看器仍须独立实现 L.4/L.6 的租约及内存上限。验证证据由 [审核记录](REVIEW.md#可见运行日志首批内存交付2026-10-13) 维护。

## Hooks 适配

### G5.1 事件、角色与数据边界

- 首个 CLI 子集为同步 command 类型的 `UserPromptSubmit`。只处理显式获准的 `session_id`、`hook_event_name`、`prompt`，其余字段仅做有界语法检查并丢弃；不打开 transcript、项目文件，不扫描终端、环境或隐藏推理。
- 事件名不能证明 prompt 是人类发言。Claude Code 2.1.286 的同一入口也可接收外部通知，且 stdin 没有可信角色标志。因此输入固定为 **UnverifiedPrompt**，不登记为 G1 用户事件，不送入 G2 用户推理入口，不转成长期证据。JSON 中的 role、owner、权限、取消或回复目标都不授信。
- 输出仅为 **InjectedContext**，不是用户发言、可见助手回复、工具回执或 CLI 已消费证明。只允许已登记且版本仍有效的受信宿主上下文，不接受模型任意自填回复正文。
- 稳定桌宠全身份、调用主体、凭据、渠道/范围及固定回复目标沿用可信入口裁决。CLI session_id 必须匹配宿主显式登记的预期值，只是与可信绑定共同使用的关联键；不能独立认证、绑定身份或去重。缺少逐事件 ID 时不按相同文本自动合并。
- 获准观察 prompt、返回上下文和允许该上下文用于 Claude 模型输入为独立许可，默认拒绝。上下文由宿主显式审核、登记来源及修订；本批不自动读记忆、不调用模型、不发网络请求、不写原文或快照，不继承全部用户查看或共享权。

### G5.2 受信服务与生命周期

- Hook 服务仅存在于运行层内存。宿主登记有界绑定及上下文，提供单调时间和期限；调用端只传 CLI 事件。绑定与调用句柄私有构造并绑定服务实例，累计签发量有界，序号耗尽拒绝。
- 每次接纳及准备输出复验当前入口凭据/配置代际、完整绑定、许可、上下文修订、期限及取消状态。授权或上下文更改使旧调用失效，不因改回旧值复活。
- 回复固定到原调用的目标和 CLI session，不改投最新会话。准备输出不是交付；宿主写出前须再次核验，写失败或状态不明不得报告 CLI 已消费。写后账本至多证明宿主输出传输完成。
- 失败、取消、超时、重复完成、跨服务句柄、撤权和迟到结果有独立回归。CLI 的取消不自动等于本服务撤权；服务取消也不能召回已交出的上下文快照或停止外部模型。
- Hooks 不借用 G4 文件格式，不增加原文落盘授权。Windows 目录断电耐久、坏档保档拒绝、外部备份与恶意有效整档回滚的既有限制保持不变。

### G5.3 实际 CLI 契约核验

- 本机 `claude --version` 为 **2.1.286 (Claude Code)**。独立只读核验包 @anthropic-ai/claude-code 的 package.json 和 bin/claude.exe；未启动真实对话或安装 Hook。
- 可执行文件共 245092000 字节，SHA256 `0b6ecec8edef1ce3069682f696c894d1553239faa6b84e56e167a3ced88fa333`。输入构造字节区间 `[211014181, 211014849)`，SHA256 `96fe342a62b9375846427d4003c3eebbbed2e83db59f07fff829dce1a1c7df68`。偏移是本机该版本的 0 起字节偏移，不适用于其它版本。
- 官方参考：[Hooks reference](https://code.claude.com/docs/en/hooks)。滚动文档不是本机版本保证：本版不适用要求 >=2.1.295 的 onFailure:block。升级 CLI 后需重新核验，不声称覆盖所有版本。
- stdin 是 UTF-8 JSON 加换行后关闭。基础字段包括 session_id、transcript_path、cwd、permission_mode、hook_event_name、prompt；条件字段可能有 scratchpad_dir、prompt_id、agent_type、session_title。本适配不要求非必要字段，也不将缺字段当作人类来源证明。
- 同步输出仅使用 exit 0 与单个 JSON 对象的 hookSpecificOutput.hookEventName=UserPromptSubmit / additionalContext 字符串。本版消费分支在 bin/claude.exe 字节位置 207860420、211023948；不得把 additionalContext 放到顶层或输出普通聊天正文。
- 失败契约核验位置 211080532、211082000、211084400：exit 2 通常阻断 prompt，但有插件缺文件例外；其它非零退出仍可能采纳有效 JSON；默认 30 秒超时取消、丢结果但不保证阻断 prompt。输出为空、坏 JSON、启动失败也不是可信阻断闸门。本适配失败不输出上下文，不宣称阻止 CLI 继续。
- session_id 取 CLI 会话 ID；外部通知也进入 Hook 的调用位置 226871990、227147385。输出模式校验位置 207860420；JSON.parse 位置 201178393 采用重复键后值覆盖，因此本适配须在建对象前拒绝递归重复键。
