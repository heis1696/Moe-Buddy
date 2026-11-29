# 审核与验收

## 第一批 C4 退回整改复验（2026-11-29）

**桌面回归阻断与 Unknown 提示原因已关闭，固定测试版已刷新；真实 DeepSeek 错误模型后的恢复仍待用户持 Key 补验。** 本轮针对下节回审列出的三项逐一整改，未扩展到第二批 W1–W5 工作台范围。

- **问题 1（已关闭）：完整真窗冒烟中断与清理残留。** 定位为两处独立根因，均未放宽或跳过既有断言：
  - **产品退化**：`apps/moe-buddy-tauri/src/app/composables/useModelConfig.ts` 在内联端点 `configure_model` 提交成功并修改人设后，只回填了 `modelForm`，未同步隐藏的连接用途表单 `usageForm`，且 `useChatUsage.ts` 在内联模式下仍因旧人设把隐藏的 `usageForm` 判脏，导致点击「应用配置」成功后再切往「对话」或「记忆」即弹出虚假的「放弃未保存的编辑？」确认框。已修复为内联提交回执与内联隐藏态同步刷新 `usageForm` 基线，并在 `tests/connectionUsage.test.cjs` 补两条回归。
  - **清理脚本编码缺陷**：`apps/moe-buddy-tauri/tests/native-window.ps1` 是全仓唯一无 UTF-8 BOM 却含中文注释的 `.ps1` 文件；Windows PowerShell 5.1 在 CP936 下将中文句号（`0x82`）吞并随后的 LF，导致 `process-info` 里的 `$process = Get-CimInstance ...`（以及 `close-window` 首发 `PostMessageW` 与 `tray-command` 句柄转换）被并入注释，脚本恒报 `process not found` 而拒绝清理自有进程。已将 `native-window.ps1` 注释改为纯 ASCII（无 BOM），并在 `tests/native-smoke.mjs` 报告中增录 `cleanupIdentityError`。
  - **复跑证据**：对刷新后的固定 Release `builds/test/Moe Buddy.exe` 运行完整 `apps/moe-buddy-tauri/tests/native-smoke.mjs`，**106 项通过、0 失败、0 跳过、0 已知失败**，覆盖原失败三项（`net.no-transmission-without-consent`、`net.consent-granted-retains-process-key`、`chat.loopback-send-and-reply-displayed`）及记忆、重启恢复、保存/发布失败、冲突、会话生命周期、伙伴注册表与素材 C 全部场景；报告记录 `launched: 12`、`exited: 12`、`killed: 0`、`stillAlive: []`（未触发 `cleanupFailure` 字段，12 个实例全部以退出码 0 正常退出，报告 `target/native-smoke/native-smoke-2026-11-28T17-20-54-404Z.json`）。另对运行中的 `builds/test/Moe Buddy.exe` 实测 `native-window.ps1 -Action process-info`，PID、可执行路径与合成 `--data-dir` 核对通过。
- **问题 3（已关闭）：`transport.rs` Unknown 提示原因过窄。** `crates/moe-desktop-adapters/src/transport.rs` 不再把所有 Unknown 归入“超时或连接中断”，按实际观察到的固定安全类别分别提示：请求超时、连接中断或网络异常、服务端错误（5xx）、服务响应超出大小上限（> 128 KiB）、读取服务响应超时、无法完整读取服务响应（含正文截断与畸形分块）、响应内容无法解析，以及已响应但未返回可用文字；全部继续保持 `ModelOutcome::Unknown` 与禁止自动重发语义。`transport.rs` 11 项测试全部通过（补齐 500/503、断连、正文截断、畸形分块、超 128 KiB 响应、非法 JSON、无可用文字，以及响应头前超时与读取正文超时断言），同步更新 `crates/moe-desktop-adapters/README.md`。
- **问题 2（工程与真窗回环已补验，真实 DeepSeek 仍待补验）：填错模型后的恢复。**
  - **宿主回归与固定 Release 真窗回环（通过）**：在 `apps/moe-buddy-tauri/src-tauri/src/prototype.rs` 新增 `unknown_wrong_model_keeps_session_isolated_and_recovers_in_explicit_new_session`，并在刷新后的 `builds/test/Moe Buddy.exe` 上执行隔离真窗回环探针（报告 `target/c4-recovery-probe/report-2026-11-28T17-22-25-028Z.json`）：（a）HTTP 400 明确拒绝后改回 `deepseek-flash` 并重新确认许可，无自动重发，在**原会话**手动重发成功；（b）HTTP 500 进入 Unknown，界面显示「模型服务返回服务端错误（5xx）；结果未知，不会自动重发」（不含误导性的“超时或连接中断”）与隔离提示，改回 `deepseek-flash` 并确认许可后无自动重发且原会话保持 Unknown 锁定，点击「新建会话」开启新隔离会话后手动发送成功且不重放旧消息，完全退出重开后旧会话保持 Unknown、新会话保留恢复对话、连接与 `deepseek-flash` 保留、Key 与许可清空。
  - **操作说明同步**：更新[隔离测试版操作](../apps/moe-buddy-tauri/README.md#c4-隔离测试版操作)第 4 步，明确区分「服务明确拒绝（原会话改回模型手动重发）」与「未取得确定结果（保留原会话 Unknown 隔离，改回模型后显式新建隔离会话恢复对话）」。
  - **真实 DeepSeek 补验（未验 / 待用户补验）**：本轮整改环境不持有用户 DeepSeek API Key 或真实外传授权，未向真实 DeepSeek 发起请求；需由用户使用下方刷新后的固定测试版按 `README.md` 第 4 步提供进程内 Key 并显式授权完成真实补验，不得以本轮回环结果替代真实服务验收。

**刷新后的交付指纹与全链验证。** 主目录执行 `powershell -NoProfile -File scripts/moe.ps1 test -BuildOnly` 刷新 `builds/test/Moe Buddy.exe`（保留 `builds/test/data`）：版本 `0.1.0`，HEAD `a5a8ed2` 含未提交改动，构建时间 `2026-11-28T17:20:36.5539062Z`（UTC）/ `2026-11-29 01:20:36`（上海），源码指纹 `1a165921655f9256b26775d0eb27e780b9b0219370e924b7b8bbb10233aa7846`（520 个输入），实测 EXE SHA-256 `6e45aaa1022a1fd6292fa04d40a24393c859f42937c172aaaf2d54ca51c82a48`。全链门全部通过：Vue `typecheck`、646/646 测试与 React+Vue `build`；Rust `cargo fmt --all -- --check`、`cargo clippy --workspace --all-targets --locked --offline -- -D warnings`、`RUSTDOCFLAGS=-D warnings` 下 `cargo test --workspace --locked --offline`（74 个测试套件 1700 通过、0 失败、1 项既有手动探针忽略）、`cargo build --workspace --locked --offline`、`cargo doc --workspace --no-deps --locked --offline`；`scripts/check-docs.ps1` 与 `git diff --check`。

## 第一批 C1–C4 回审（2026-11-28）

**真实多轮聊天主路径接受，C4 整批签收暂缓。** 本次按第一批交付范围审查。W1–W5 动画工作台另批验收。

- **阻断：完整真窗冒烟再次中断。** 本轮在固定 Release 上复跑，27 项通过，3 项失败，涉及未授权发送、授权后保留进程 Key、回环回复展示。随后旧配置表单的确认框阻挡导航至记忆页，后续场景未执行。定位见 `apps/moe-buddy-tauri/tests/native-smoke.mjs` 的 `net.no-transmission-without-consent`。脚本清理也报告一个残留进程，复核 PID、EXE 和本轮隔离目录后已关闭。施工方需核清是旧测试操作还是产品退化，恢复这三个断言及后续场景，并验证自动清理。报告为 `target/native-smoke/native-smoke-2026-11-28T11-01-19-736Z.json`。
- **待补验：真实错误模型恢复。** 交付记录中的真实请求进入 Unknown，改回合法模型后未取得显式重发成功的证据。回环 HTTP 400 的恢复已通过。复验时区分明确的服务拒绝和无终态证据两种情形，保留 Unknown 隔离，在获准的新会话单独证明能恢复对话。不得据现有证据认定服务实际返回过 400。
- **一般问题：Unknown 提示原因过窄。** `crates/moe-desktop-adapters/src/transport.rs` 的共用提示写“超时或连接中断”，但收到 5xx、超出响应读取上限、无法解析 JSON 也走同一分支。建议按已有证据报告固定类别，保留不自动重发语义。
- 本轮重新计算 520 个构建输入的源码指纹和固定 EXE 的 SHA-256，均与 C4 交付记录一致。复跑 Tauri 前端 644 项和聊天传输 10 项，全部通过。真实两轮追问依据下节同一 EXE 的既有实测记录，本轮未新增付费请求。

## C4 固定测试版聊天验收（2026-11-28）

**真实两轮聊天与追问通过，错误模型后的真实重发待验。** 2026-11-28，用户在隔离测试版内为 DeepSeek 连接提供进程内 Key 并授权。正式取证使用同一进程、同一伙伴的会话 2，两轮「当前连接」均为 `DeepSeek · deepseek-flash`。会话 1 的首条输入带有多余尾字符，另建会话 2 后核对首条输入与约定原文完全一致。回复中的「离线验收」字样来自测试伙伴的人设。操作步骤见[隔离测试版操作](../apps/moe-buddy-tauri/README.md#c4-隔离测试版操作)。

| 真实服务项目 | 脱敏结果 |
| --- | --- |
| 第一轮「今天把蓝围巾叫作海浪」 | 伙伴回复同意今天将这条蓝围巾称为「海浪」。 |
| 第二轮「刚才说的海浪是什么？」 | 伙伴明确说「海浪」是给那条蓝围巾起的临时名字。追问答对。 |
| 错误模型与改正 | 向同一服务提交 `c4-invalid-model` 后，桌面显示「结果未知」，会话 2 进入隔离。已将用途改回 `deepseek-flash`。真实服务的确定拒绝及改正后手动重发仍待验，原请求按 Unknown 契约保留。 |
| 重开恢复 | 完全退出原进程，用相同隔离数据目录和全新 WebView 缓存启动固定 EXE。会话 2 恢复两轮原文、先后顺序及「结果未知」状态。连接和 `deepseek-flash` 保留，连接卡显示「本次进程没有 API Key」，聊天页显示「仅本地」。 |

| 验证范围 | 实际结果 |
| --- | --- |
| 固定 Release 真窗与本机回环 | 通过。从空目录在 UI 新建连接、选择伙伴及 `deepseek-flash`，以合成 Key 对字面回环授权。第二个 `/chat/completions` 请求包含首轮用户约定、合成回复和本轮追问。回环按夹具返回「蓝围巾」。 |
| 错误模型与显式重发 | 通过。回环对错误模型返回 HTTP 400，界面显示发送失败。改回模型、重新授权并保存后，请求计数仍为 3，手动重发后才到 4，新增一条伙伴回复。 |
| 完全退出并重开 | 通过。同一数据目录、全新 WebView 缓存重开。伙伴、人设、连接、模型、参数、会话 ID 和界面消息角色、正文及顺序与退出前一致。Key 和发送许可均已清空。 |
| 定向 Rust 回归 | `cargo test --locked --offline` 定向执行 5 项，全部通过，覆盖确定失败后显式重发、未知结果禁止重发、会话历史恢复、重开清空 Key 与许可，以及缺 Key 或许可时零连接。 |
| 完整宿主冒烟 | 未通过。刷新前对指定 SHA-256 的固定 EXE 运行 `tests/native-smoke.mjs`，27 项通过、3 项失败，后续场景中断。旧内联模型表单的确认弹窗阻挡导航。清理校验还报告 1 个残留进程，随后按 PID、EXE 和专用数据目录核对并关闭。原始报告在 `target/native-smoke/native-smoke-2026-11-28T04-31-33-699Z.json`。 |

**交付指纹。** 进场校验的 EXE 与下节 C2/C3 记录一致。主目录集成操作说明后执行 `powershell -NoProfile -File scripts/moe.ps1 test -BuildOnly`。本节专项真窗回环、真实服务聊天和重开核验均使用刷新后的 `builds/test/Moe Buddy.exe`。版本 `0.1.0`，HEAD `a5a8ed2` 含未提交改动，构建时间 2026-11-28 12:34:04（上海），源码指纹 `3b3f1a3d95ff9958fa5f458c3d2cb738df4b5d00b6dd335b5d83e4156a411e13`，实测 EXE SHA-256 `54f820a8433c539c8058d1c011fcc26c396e6b4cb1330cac412a0c71acfa8d08`。工程回环数据与真实服务验收会话各自独立，保留原有用户存档。

## C2/C3 设置、伙伴用途与聊天传输（2026-11-28）

- Windows 真窗从空目录新建连接，保存非法地址后表单保留输入。能力页保存模型和 `temperature`，聊天页在收到回环回复后再次测试连接，两条聊天消息逐字保留，测试结论在消息区之外。主目录实测的 12 张截图和 DOM 记录在 `target/v2-screens/2026-11-28T00-20-13-636Z/states.json` 同目录，可用 `node apps/moe-buddy-tauri/scripts/screens.mjs --states c2` 重现。
- Vue 回归验证两个伙伴复制用途后各自编辑，复制内容仅含连接引用、模型和参数。显式从 A 切到 B 再选回 A 后，后台更新 A，提交仍携带选中时的版本，收到拒绝后保留草稿。能力页按连接版本、模型和参数区分当前用途与上一次测试。
- 回环捕获了最终请求路径、模型、参数类型与值，以及第二轮里的第一轮提问和回复。旧完整端点按原路径发送。缺许可或缺 Key 时请求数为零。畸形 Key 在构造请求头时确定失败，换 Key 后可在原会话显式发送。服务端拒绝 Key 或模型时给出对应提示，结果未知后请求计数保持为一。工作台使用连接绑定伙伴时取不到聊天凭据。
- 无模型探测收到 HTTP 400 时显示端点已响应，凭据和模型待验。阻塞回环验证改址、删除或撤权能立即隐藏旧结果，在旧请求结束前发起的重测不会出站。
- 主目录测试版 `builds/test/Moe Buddy.exe` 构建于 2026-11-28 08:21:26（上海），HEAD `a5a8ed2` 含工作区改动。源码指纹 `13cacd14d05aa3cf42f880ab45ea0f41fb1df65a6a8f88c33f32b91d95a7f0c6`。实际文件 SHA-256 与 `BUILD-INFO.json` 一致，为 `f9bc99c43391d5ea5d0b1984bf782aa987b1ab6155e50682db23a94f0fdb0e26`。C4 负责使用交付程序验收真实服务两轮对话和重开恢复。

主目录验证通过。Vue 类型检查、644 项前端测试与构建通过。Rust workspace 测试 1698 项通过，1 项既有手动探针忽略。格式检查、全目标 Clippy、workspace 构建、严格 Rustdoc、活动文档检查和 `git diff --check` 均通过。

## C1 连接目录与伙伴用途（2026-11-28）

主目录交付了应用连接目录、伙伴聊天用途绑定、宿主命令和存档恢复。C2 与 C3 使用同一份[字段、错误、兼容样例与调用说明](GATEWAY.md#c1-应用级连接预设与用途配置契约2026-11-28)。

- 从空目录创建一份连接后，两个伙伴可分别保存模型和参数。改动其中一个伙伴后，另一个保留原值。尝试删除共用连接会列出两个伙伴，逐一改绑后可以删除。重启恢复非秘密配置，Key 和发送许可清空。
- 固定合成 v1 档案中两个伙伴使用相同的旧预设 ID、不同的端点和模型。恢复后两个绑定各归原伙伴，原完整路径保持原样。原会话两轮消息逐条比对角色、完整正文和顺序，读取保留 v1 档案原字节。
- 绑定旧版本连接返回 `connection_stale`，保留原绑定和许可。非聊天协议能保存和轮换 Key。回环验证了聊天路径、模型、Bearer 与改址后的凭据轮换。部分发布后旧目标的 Key 失效。
- 修正了工作台从聊天用途取得共享 Key 的问题。宿主回归覆盖从旧内联绑定转到连接、双伙伴共用、来回切换，再授权工作台图片生成。实际结果为 `credential_unavailable`，零网络任务，聊天连接的凭据仍有效。
- Windows x64 测试程序 `builds/test/Moe Buddy.exe`，构建于 2026-11-28 06:16:50（上海）。源 HEAD `a5a8ed2`，含工作区改动，源码指纹 `b558ca8ebdf9df6de189d4b0ebe98890ce1b3b7122d1df88f5197cec225c8ae5`，EXE SHA-256 `f3888cef0dd2a293740a580f0635a1372d74a154ce9b1276da6eee8d5fa63eca`。主目录运行 `scripts/moe.ps1 test -BuildOnly`，构建了 React 与 Vue，保留原 `builds/test/data`，并复核交付 EXE 的哈希。
- 待验含 C2 页面和真窗交互、C3 HTTP 参数及请求失败分支、C4 真实 DeepSeek 两轮对话、真实用户档案，以及多个伙伴重绑定中第二个实例才发生故障的定点注入。现有旧档证据使用合成数据。

主目录验证通过。Rust workspace 74 个测试套件合计 1668 通过、0 失败，1 项手动探针按既有设置忽略。`cargo fmt --all -- --check`、全目标 Clippy（`-D warnings`）、workspace build 和严格 Rustdoc 均通过。Vue 类型检查与 606 项前端测试通过。`scripts/check-docs.ps1` 检查了 19 份活动文档，`git diff --check` 通过。本轮 React 随测试版完成构建，React 单测未单独运行。

<details><summary>C1 改动文件（相对主目录，共 45 个）</summary>

- `apps/moe-buddy-tauri/` 下的 `README.md`。
- `apps/moe-buddy-tauri/src-tauri/src/` 下的 `contract.rs`、`prototype.rs`。
- `apps/moe-buddy-tauri/src/core/` 下的 `contract-fixture.json`、`protocol.ts`、`snapshot.ts`、`types.ts`。
- `apps/moe-buddy-tauri/tests/` 下的 `buddy.test.cjs`、`buddyLifecycle.test.cjs`、`buddyProtocol.test.cjs`、`componentLifecycle.test.cjs`、`connections.test.cjs`、`host-stub.html`、`managementDraftSync.test.cjs`、`modelConfigApply.test.cjs`、`pageNavigation.test.cjs`、`revokeCloseDialog.test.cjs`、`sessionLifecycle.test.cjs`、`snapshot.test.cjs`、`snapshotNotification.test.cjs`、`v2Presets.test.cjs`、`v2Shell.test.cjs`、`v2Theme.test.cjs`。
- `crates/moe-agent-runtime/` 下的 `README.md`。
- `crates/moe-agent-runtime/src/` 下的 `agent.rs`、`lib.rs`、`preset.rs`。
- `crates/moe-agent-runtime/tests/` 下的 `presets.rs`。
- `crates/moe-chat-app/` 下的 `README.md`。
- `crates/moe-chat-app/src/` 下的 `app.rs`、`buddy.rs`、`connections.rs`、`contract.rs`、`lib.rs`、`services.rs`。
- `crates/moe-chat-app/src/services/` 下的 `external.rs`、`turn.rs`。
- `crates/moe-chat-app/tests/` 下的 `connection_usage.rs`。
- `crates/moe-desktop-adapters/` 下的 `README.md`。
- `crates/moe-desktop-adapters/src/` 下的 `connections.rs`、`storage.rs`。
- `crates/moe-desktop-adapters/tests/` 下的 `connection_catalog.rs`。
- `docs/` 下的 `GATEWAY.md`、`AGENT-MEMORY-PLAN.md`、`REVIEW.md`。

</details>

## 同源开发与固定测试版交付（2026-11-07）

- 主目录已纳入工作台 W0–W3 的有效源码、锁文件、构建复制链、测试与许可工具；只读独立审核未发现源码遗漏或依赖漂移。开发与测试都从此处构建，测试程序固定为 builds/test/Moe Buddy.exe；发布只晋升测试版冻结文件，允许滞后，不另编译一份程序。临时工作副本快捷入口已移除，旧工作副本和个人存档保留。
- 渠道脚本在主目录通过 187 项合成断言（0 失败/跳过）：源码身份包含未提交/未跟踪输入与构建脚本；生成物和数据排除；构建失败、占用、源码变化拒绝更新；程序文件备份/部分写入回滚/清理失败保持 data 原地不动；发布等价、冻结哈希及 ZIP 检查保留。未知散文件不受程序文件替换影响；已成功更新后的备份清理失败仅警告并保留备份。未承诺跨文件掉电事务。
- 主目录实际验证：Vue 601/601、React 278/278、类型检查和 React/Vue 组合构建通过；Rust workspace fmt、all-targets Clippy（-D warnings）、test/build/doc（locked/offline，test/doc 使用严格 Rustdoc）通过；19 份活动 Markdown 与 diff 检查通过。日志在 target/repository-unification；旧中断过程及失败日志保留，不累计为额外通过数。
- 已实际执行 test -BuildOnly 并生成自包含测试版：源文件指纹 704fe4f949883d9e4d79e6d2301106bdcbbdf89098fc7f8f592bddd9345c330f（507 个输入），EXE SHA-256 为 80bcf564ec226b81e1cb1af0aa830536b442e574fac2e723540ec2199e48f323；HEAD 仍为 a5a8ed2，dirty 为 true，完整身份见交付目录 BUILD-INFO.json。324 个第三方组件的许可生成与实际候选核验通过；未复制用户数据或创建测试版 data。
- 同一测试 EXE 的真窗复验：便携模式两次正常启动/退出通过；工作台 37/37、媒体项目 12/12、生成 11/11、助手/MCP 16/16 均通过，程序正常退出，哈希前后未变。报告分别在 target/workbench-smoke/2026-11-07T09-18-39-682Z、target/workbench-project-smoke/2026-11-07T09-29-15-734Z、target/workbench-generation-smoke/2026-11-07T09-19-18-083Z、target/workbench-assistant-mcp-smoke/2026-11-07T09-19-39-434Z。已查看真实工作台截图。前轮拖拽连线与原生保存取消失败也保留，未改断言或二进制后重跑上述专项通过。
- **未通过项：完整主应用 native-smoke。** 两轮分别为 87 通过/19 失败、75 通过/12 失败；先发生 CDP websocket closed，后续同实例检查无法继续。第一轮在浮窗场景，第二轮在伙伴主窗隐藏场景；当前不能证明仅属环境干扰，也不据此修改生产权限或放宽断言。两轮遗留的自有合成实例均核对 PID、EXE 与临时 data-dir 后通过托盘正常退出。报告保留于 target/native-smoke/native-smoke-2026-11-07T09-19-46-025Z.json 与 native-smoke-2026-11-07T09-29-24-632Z.json；本轮不宣布完整主应用验收通过。
- 当前交付为最新测试候选；未生成新正式发布包、未触碰原用户存档、未连接真实供应商，也未 commit/push/创建分支。发布晋升只在合成目录验证过；既有 releases 保持原状。

## 工作台 W0–W3 合入主目录（2026-11-07）

领队已按哈希将 W3 创作工作台完整源码合入当前主目录；主目录现为唯一权威源码，`scripts/moe.ps1` 的 dev/test/package 均从同源构建。工作台不再是空态，也不再需要另开工作副本或临时快捷方式入口；本机忽略的「启动测试」快捷方式属于过渡入口，由领队最终清理，不作为正式使用路径。旧工作副本、旧程序与个人存档保留，不删除、未自动迁移。

主目录本次只做文档收口，没有重跑 W0–W3 的真窗/全链门。下文历史数字均为 2026-10-26 至 10-28 在工作台集成副本上的快照；2026-11-07 曾在原副本用临时存档复验既有 workbench-smoke 37 项通过、0 失败（程序 SHA-256 `b91618d57ea793905783e60edbf75a41cfc950d13c3a55105bf28d6cebe72b99`），该结果不代表主目录复跑。真实供应商、外部 MCP 客户端与真实用户存档仍未验收；旧动画图发布/导出、质检执行仍未交付。

> 本文于 2026-11-06 收敛：只保留有效验收结论、证据出处与未关闭问题；已被取代的过程记录与逐轮集成流水经 Git 溯源。文中测试数字均为对应日期的快照，不代表本轮复跑；最新历史快照为 2026-10-28 工作台集成副本的 Vue 601/601、React 278/278、Tauri 176/176。

## 仓库整理与版本入口（2026-11-06）

- 文档由 26 份减为 18 份：保留五份专题、根说明与开发指南及有效模块 README；清退旧项目八份归档、两个被 v2 替代的设计稿和历史 G5 清单/生成脚本。现行计划由 629 行收敛为 196 行，原 1479 行审核记录压缩为有效结论与未关闭事项；历史过程由 Git 溯源。原有截图脚本合并成果保留，统一维护 screens.mjs。
- 入口统一为 `scripts/moe.ps1` 的 dev/test/package；开发与测试分别构建 Debug/Release，显式隔离数据和 WebView 缓存，BuildOnly 不创建运行存档；package 委托既有便携打包脚本。根 BAT 与两个本机快捷方式已删除。复核修正构建/应用输出污染退出码，拒绝 Tauri 配置环境覆盖，移除测试恒真断言。
- 领队在主工作区实际复跑：脚本合成回归 68 项断言通过、0 失败/跳过；dev/test 的 BuildOnly 均按前端在先的顺序完成真实构建（Cargo locked/offline）；18 份活动 Markdown 检查、截图脚本语法检查及 git diff --check 通过。日志位于本机忽略的 target/repository-cleanup。未重新生成便携包，未启动真实应用或调用模型，未重跑 Rust 全链/真实窗口冒烟；此前业务验收数字不计入本轮。
- 目录仅清理复验为空的 target/dialogue-tests、target/publication-tests、target/tmp，以及只剩 Cargo 缓存标记和空 tmp 的 target/g5-development。保留用户存档、个人素材、既有便携包、验收证据、要求保留的 A 夹具和平台工作树/报告；本轮未 commit/push 或创建分支。

## 当前有效验收结论

- **前端 v2**：V2-0 至 V2-5 已施工，领队 2026-10-25 终审退回整改；V2-R 整改于 2026-10-26 完成并经队长自验裁定通过（用户授权队长全权负责前端）。守卫矩阵、快照收窄、主题校验、跨窗主题中继与验证门成立；三项未验：多屏/混合 DPI、真实 IME 组字、菜单窗在真实桌面的透明效果。对话页开场横幅与开场选项未做，待用户另定。
- **产品阶段 D→A→B→C**（2026-10-18/19/20）：Windows 工程及合成/回环范围完成，逐阶段结论见下文；真实模型服务、OS 级拖放、真实 IME、多屏/混合 DPI、托盘鼠标点击、磁盘满/掉电及非 Windows 平台未验。
- **创作工作台 W0–W3**（2026-10-26 至 10-28，工作台集成副本）：本地 React 画布与项目保存、W2a 桌面桥/原生保存、W2b 生成、W2c 共用图工具/助手/本机 MCP、W3 集成与便携包按阶段验收；保存/恢复/撤权/取消/未知/回执边界保留。仅经合成项目/Key、临时 data/profile 与字面回环服务，真实供应商、外部 MCP 客户端、真实用户存档未验；旧动画图发布/导出、质检执行未交付。主目录同版复验见本页顶部交付记录。
- **主窗 UI 重设计（2026-10-22，六页 v1）已被 v2 取代**；其期间修复的宿主注册表 Unknown 撤权投影缺陷与回归保留在现行代码。
- **离线底座**（M0–M5、上下文精进、G0–G5、R0–R4 离线工程、流程层、U0–U2）已交付；R4 整体暂不能验收，真实质量门未完成，详见 [RAG 记录](#rag-离线工程r0r4真实门未验证)。
- **便携包与版本控制**：历史轮次经用户授权完成过提交推送（main/origin/main）；本轮（2026-11-06 文档收敛）未获 commit/push 授权。便携产物保留本地不入库。领队 2026-10-25 复验包 releases/Moe-Buddy-0.1.0-windows-x64-20261025-184325.zip（SHA-256 4b8c5895921e34a2e2d7466d78d46933a196a2e3adad7de35c246b7d9c031fa4）通过 portable-smoke；队员侧 2026-10-26 重打包及冒烟见 V2-R 节。
- **原生验证宿主**（apps/moe-buddy-desktop，界面停止扩展）：持续日用验收未通过（2026-10-17），阻塞未关闭；仅限该验证宿主，不等同 Tauri 产品线（A 阶段已交付会话生命周期与恢复），见[原生验证宿主](#原生验证宿主界面停止扩展)。

## 领队终审：前端 v2 重构 V2-0 至 V2-5（2026-10-25）

**结论：退回整改（V2-R），功能与安全主体可保留，不作最终验收。** 守卫矩阵、快照收窄、主题校验与验证门均成立；但撤权后迟到回包可复活气泡/菜单状态（P1），两项不变式测试不足、一份导航冒烟未迁移（P2），且视觉还原与预览差距明显。整改单已由 V2-R 关闭（见下节）。

**复跑证据**（领队在主工作区、空闲机器）：`npm run typecheck` 通过、`npm test` 371/371、`npm run build` 通过；Rust 全链门（fmt、clippy -D warnings、build、doc）全过，`cargo test --workspace` 1422 通过 / 0 失败；`npm run smoke:native` 101/101（12 实例零强杀）；portable-smoke 通过（20261025 包）。`tests/ui-navigation-smoke.mjs` 失败：仍按 v1 布局在伙伴侧栏找 presets（属漏迁移而非回归，即 P2-3）。未验：多屏/混合 DPI、真实 IME 组字、OS 级拖动位移、菜单窗真实桌面透明度。

**代码审查要点**（V2-R 已修）：

- P1 `src/app/BubbleView.vue`、`src/app/MenuView.vue`：刷新回包只判 disposed，无请求序号或撤权代际；撤权后迟到的非撤权回包会覆盖已清空视图并复活消息。
- P2-1 气泡发送测试仅断言修订 `>=` 基线，未证明 send 自身重建与修订不变；`open_bubble` 的 `PrepareChatPanel` 缺不变式（会话/修订不变、主窗保持隐藏、确认挂起与撤权时拒绝）。
- P2-2 菜单 play 与主窗素材命令共用 worker 队列核实无误，但缺并发排队回归。
- P2-3 `tests/ui-navigation-smoke.mjs` 未迁移到 v2 页面 ID。
- P3 `tests/native-smoke.mjs` 有 `|| true` 恒真断言；Key 状态文案断言被收窄须补回。
- 核实无误：窗口标签一律取自 Tauri 可信调用上下文、守卫矩阵默认拒绝；快照与气泡回执在 Rust 返回前裁剪；气泡 send 在同一次 worker 调用内重建聊天面板；`src/core/theme.ts` 按 UTF-8 字节限 8 KiB、逐层白名单、拒未知字段。

**六项裁定（均已执行）**：

1. 跨窗主题定向 `prototype://theme` 事件：负载仅 hue/chroma/mode，三字段白名单与范围校验；仅 main 上报、宿主定向转发 pet/bubble/menu，不落盘、撤权时下发默认值。
2. `tokens.css` 未引用令牌处置：`--on-accent` 接主按钮文字、`--pet-*` 接宠物配色、`--r-*` 与 `base.css` 的 `--radius-*` 统一。
3. `osd.header` 保持 name/preset/status/paused；mood/energy 待暂停阶段获批再加。
4. 缺省色相保留 buddyId FNV 派生、浓淡限定 0.6–0.9 中段，须给出浅深两色下正文与按钮文字对比度 ≥4.5:1 的计算证据。
5. portable-smoke 新增断言保留。
6. `open_bubble` 的 `PrepareChatPanel` 前置批准，测试覆盖与发送前置一致。

## 前端 v2 整改 V2-R（2026-10-26，队长自验并裁定：通过，三项未验）

**代码整改**：P1 撤权迟到回包——气泡/菜单刷新回包与事件统一走 `applySnapshot`/`applyMenuSnapshot` 单入口（请求序号、撤权代际、永久撤权锁存；快照按修订单调排序，素材按 `(resourceGeneration, playbackGeneration)` 排序；撤权清空素材缓存），回归覆盖撤权后注入旧回包、撤权后再次刷新、新事件不被旧回包覆盖、paused 素材事件不被旧 playing 回包覆盖。P2-1 气泡发送测试改修订严格相等并补「关闭后直接 send」；`open_bubble` 五项不变式补齐（补测发现确认挂起与撤权状态下原实现误返回成功，已修实现）。P2-2 排队测试在 worker 执行边界阻塞首项，断言第二项在首项释放前未开始。P2-3 导航冒烟迁到能力页表单与正式跨作用域导航。P3 native-smoke 删恒真断言、补 Key 状态文案断言。跨窗主题中继落地（含增量 `prototype_theme_state` 只读补拉——超出裁定 1 原文，裁定保留：冒烟实测菜单窗会漏收启动期主题）；令牌接入；主题对比度遍历 360 色相 × 三档浓淡，最差读数浅色正文 14.81/按钮 4.92、深色正文 14.56/按钮 7.58，均 ≥4.5。视觉整改单 1–6（表单与卡片组件、文案门零内部术语、形象插画、菜单图标与浮窗透明、跨窗主题、标题副标题对齐）执行完毕。冒烟排障另修两个真实缺陷：撤权期间关闭确认死锁（`closeDialogBuddyId` 被撤权清场清空）、主题补拉只拉一次（改为有界重试）。

**验证门**（2026-10-25/26）：前端 typecheck 通过、`npm test` 408/408、`npm run build` 通过；Rust 全链门全过、`cargo test --workspace` 1430/0（最后一批前端修复未改 Rust）。队员侧真实 WebView2：`smoke:native` 103/103（12 实例零强杀）、`ui-navigation-smoke` 10/10（两轮）；重新打包 portable-smoke 通过（包在队员副本，SHA-256 ab775ad0e70db41d6b2f145dda38860b5f3bc7d5e7d53aaa71e17e9fc141c8a9）。截图对照：两尺寸 × 浅深色 × 17 页面状态共 68 张（截图脚本已合并为 apps/moe-buddy-tauri/scripts/screens.mjs）；DOM 断言覆盖 68 个页面状态、零裸原生控件；文案审计零命中（仅豁免 configure_model、select_preset 两个线协议字面量）。

**差异说明**：各页差异均为已裁定类别（合成数据对空态、暂停功能空态、预设/人设只读、插画头像、文案门改写副标题）；记忆/外观/能力页多出真实功能入口；对话页未加预览的「双击即可聊天」横幅（与开场选项一并待用户另定）。

**未验三项**（不计入通过）：多屏和混合 DPI、真实 IME 组字、菜单窗口在真实桌面上的透明效果（目前只有计算背景断言，待空闲机器补拍桌面合成截图）。

## 产品阶段验收

### D 阶段验收（2026-10-18）

**阶段1/D 已完成 Windows 工程与合成回环验收。** Tauri 新壳接入模型配置/显式发送许可、带票据后台聊天、私密记忆增改查删、预设、诊断与本地保存恢复；旧宿主真实 HTTP/文件适配提取至共享 crate moe-desktop-adapters，两端共用权威 LocalMemory/RawLocalStore。审查发现的设置保存三态证据、记忆版本冲突错误链、外传许可范围、管理编辑关闭保护、退出意图升级与旧确认失效、撤权/释放后迟到回填等阻塞均已关闭并配套回归；普通 `confirm_close` 必填 `expectedIntent`。

最终验证（主工作区）：前端 106 项测试、类型检查与生产构建通过；workspace fmt、严格 Clippy、test/build、严格 Rustdoc 通过（locked/offline，当时清单 1276 项）；真实 WebView2 DOM smoke 35/35，5 实例正常退出、无强杀/残留（报告 target/native-smoke/native-smoke-2026-10-18T00-14-19-410Z.json）。模型为受控回环，数据根与 WebView profile 隔离合成。

未验：真实模型服务、真实 IME、混合 DPI、多屏、托盘菜单鼠标点击、非 Windows。

### A 阶段验收（2026-10-18）

**阶段2/A 已完成 Windows 工程及合成回环范围。** 持久化宿主支持新建/切换/归档逻辑会话，旧 Unknown 显式另开隔离会话；版本化逐会话丢弃水位防止迟到回包复活旧稿；CloseChat 只丢弃当前草稿，Quit 保护全部会话与管理草稿。

容量与恢复交付边界（本阶段治理后的硬限）：

| 所有者 | 硬限与释放边界 |
| --- | --- |
| 应用/执行代际 | 64 事件、65536 字符、8 正常片段；按真实登记与退款结算，TTL 片段计入；逻辑目录最多 64 项，不自动删除会话 |
| Agent/入口/许可/导入账本 | 随执行代际退役，旧句柄不恢复；不抹除旧库正文或水位换容量 |
| 原文/冷历史 | 正常 30 天、回收 7 天；根最多 256 活动/待退役段、16 MiB；到期受控退役，未到期满额明确背压 |
| 诊断 | 运行/别名额度按代际轮转，历史缺口显式展示 |
| LocalMemory | 同一权威后端、幂等日志与版本水位保留；100000 操作/256 MiB 硬限，容量拒绝为 NotExecuted；无日志压缩 |
| 纯内存宿主 | 有原文账本时明确背压，不默认落盘 |

目录载荷为 v2（文件名仍 sessions.v1），区分 externalUnknown 与 recoveredUnsettled；退役 gate 版本 2 绑定完整稳定域与授权修订；原文检查点与目录提交不是跨文件原子事务。最终验证：fmt、严格 Clippy、test/build、严格 Rustdoc（locked/offline，当时清单 1342 项）、前端 153/153、真实 WebView2 DOM smoke 49/49（9 实例正常退出；报告 target/native-smoke/native-smoke-2026-10-18T14-10-21-332Z.json）。正式回归含单实例 4101 轮、16 次逐次恢复、超过 260 代退役、24 轮 TTL 截止等号等。

未验：真实模型、真实 IME、多屏/混合 DPI、托盘菜单鼠标点击、非 Windows、实际磁盘写满及掉电。

### B 阶段验收（2026-10-19）

**阶段3/B 已完成 Windows 工程及合成回环范围。** 受信伙伴注册/创建、稳定实例 ID、档案/人设/模型配置版本绑定、角色切换与归属恢复交付。两个伙伴的记忆、会话、草稿、配置、凭据与迟到结果隔离；新角色不继承私密经历，API Key 与发送许可不随档案恢复。交付边界：最多 8 个伙伴；共用同一 LocalMemory 权威与原根 64 会话、256 活动/待退役段、16 MiB 原文预算；注册表单帧 256 KiB；buddies.v1 为档案与非秘密配置唯一权威，坏档/未知版本/归属不符保档拒绝；恢复版本关系须满足 personaRevision ≤ modelRevision ≤ profileRevision ≤ buddiesRevision。

最终验证：fmt、严格 Clippy、test/build、严格 Rustdoc（locked/offline，当时清单 1380 项）；前端 214/214；真实 WebView2 66/66，11 实例正常退出（报告 target/native-smoke/native-smoke-2026-10-19T13-04-12-027Z.json）。覆盖双伙伴切换/重启、同局部会话 ID 隔离、旧入口缺档拒绝、候选准备/发布故障与 Unknown 受限处置、陈旧 Quit 拒绝。

未验：真实模型、IME、多屏/混合 DPI、托盘鼠标点击、实际磁盘满/掉电、非 Windows；Windows 目录同步不可用按 FileSyncedDirectorySyncUnavailable 如实报告，不宣称掉电事务保证。

### C 阶段验收（2026-10-20）

**阶段4/C 已完成当前 Windows 工程及合成/回环范围。** 用户可将本地素材包目录或 manifest.json 拖入主窗素材区，加载版本化纯 JSON 清单的 PNG 序列与 GIF，选择动作、播放/暂停/继续/停止重播/卸载/恢复 builtin。序列播放器复用现有 Animator，仅宿主注入时间推进；GIF 保留逐帧延时与透明/disposal 合成。清单、路径、编码/帧数/像素/临时缓冲预算在读取/解码边界裁决；独立分级审查发现的 P1/P2（清掩码故障被 Play 绕过、builtin 显式暂停/继续复活无票据画面等）均已修复并回归。

最终验证：fmt、严格 Clippy、test/build、严格 Rustdoc（locked/offline，当时清单 1409 项，宿主 92 项）；素材 42 包矩阵 7 接受/35 拒绝及独立像素/时长核对通过；前端 259/259；真实 WebView2 84/84，11 实例正常退出（报告 target/native-smoke/native-smoke-2026-10-19T18-11-03-511Z.json）。契约细节（硬预算、路径规则、GIF 合成策略、IPC 字段）见 [GATEWAY 的 C 契约](GATEWAY.md#c-素材包与播放器施工契约2026-10-19)。

交付限定：PNG 首版仅 8 位非交错静态格式（Adam7/其他位深/APNG 明确拒绝）；GIF 采用透明初始画布与 disposal2 清零策略。包选择仅当前进程，不新增 buddies.v1 字段或素材路径落盘。拖放为注入 Tauri 事件驱动生产监听器，非 OS 级鼠标拖放；真实模型、实际远程映射盘、IME、多屏/混合 DPI、托盘鼠标点击、磁盘满/掉电及非 Windows 未验。

## 原生验证宿主（界面停止扩展）

apps/moe-buddy-desktop 为保留的 Windows 原生验证宿主；浏览器验证宿主已于 2026-10-17 结构整理移除。宿主生命周期回调/DPI 两轮深度修复与桌面视觉重做的回归通过并保留在源码（2026-10-17）。

**日用初版三步（2026-10-17）验收执行完成，但持续日用验收不通过**：完整链（配置→发送→修改记忆→下轮召回→重启恢复）与异常链（60 秒超时、认证失败、撤权、设置保存/读取失败）均经真实窗口回环验证；阻塞未关闭——未知/中断恢复后没有保留旧请求并另开会话的入口，累计容量与回复预留预算不支持长时间连续使用，恢复聊天只读不自动续聊。当前仅适合受控短会话试用，不得指导用户删档规避。上述阻塞仅针对本原生验证宿主的旧实现，不等同 Tauri 产品线 A 阶段未交付会话切换、归档/轮转与 Unknown 隔离恢复。该宿主界面不再扩展；持续日用整体方案待明确后另行推进，不以删除存档或调大常量规避。

## 离线底座记录（2026-10-12 至 10-18）

### 留存与导入账本修复（2026-10-12）

收紧期限随净化结果持久化（恢复不得放宽）；导入账本只保留稳定域、内容指纹与片段键集合，不再克隆完整快照。指纹用 sha2 0.11（窄依赖例外，仅算指纹；不是权限凭据，非数学逐字节相等证明，受 16 MiB 临时编码预算约束）。

### RAG 离线工程（R0–R4，真实门未验证）

R0 密封候选/发送票据契约、R1 在线协议适配、R2 混合检索与索引生命周期、R3 门面与离线 Agent 最小注入、R4 安全回归/冻结质量工程/合成基准均已交付；用户复核复现的检索层误清、收口二次遍历、传输参数污染空间身份三项 P2 已修复并补回归。**整体 R4 暂不能验收**：真实 Embedding 非子串召回、真实 rerank 收益、本地 tokenizer 与完整 40 查询质量门缺受信环境未验证。

- 冻结语料 `crates/moe-memory-search/tests/fixtures/r4-chinese-v1.json`（SHA-256 2d50243e19510c41514c1299e682ebbd8c490c7cefed18f06423b5c3f32dc6a8，40 条评测/32 记录/16 释义，独立 12 校准）。
- 离线对照（2026-10-13 快照）：KeywordOnly Hit@5 17/32；人工正交向量回环 Hybrid 与 Hybrid+Rerank 32/32、NDCG@5 1.0——只证明流水线接线，不证明语义质量或真实收益；真实 Hybrid/rerank 列未验证。
- 合成规模基准（release 回环观测，非承诺）：10k 记录冷查询端到端 p50 237.505 ms、热 7 次 p50 235.404 ms、首次索引 75,197.587 ms；1k 分别为 16.639/16.700/546.239 ms。逐批完整快照复验成本保留，不据此引入 ANN。
- 显式真实入口（embedding_check、online_probe）六类无许可场景均实际非零拒绝；未搜索或使用真实凭据、未请求外部模型。依赖精确锁定：reqwest 0.13.5（禁默认特性、rustls）、tokio 1.53.2、serde_json 1.0.154、sha2 0.11.0；核心零第三方依赖。

### 流程基础库、聊天七阶段与呈现接口（2026-10-18）

通用流程内核下沉零依赖 moe-workflow-core（运行层兼容重导出）；聊天七阶段在线上/离线统一推进，外部结果绑定 `ExternalRequestTicket` 回交，`publish` 保留执行票据直到实际渲染；`ExecutionDisposition` 三态契约见 [现行计划](AGENT-MEMORY-PLAN.md#程序流程执行层)。集成全链门与原生 smoke 通过（2026-10-18）；独立审查提出的退出意图优先级覆盖、错误码推断表、具体播放器内部读取、分散帧描述、确认/故障投影等问题本批关闭。

### 可见运行日志首批内存交付（2026-10-13）

首批纯内存契约已交付（moe-agent-runtime）：默认关闭、独立采集/查看许可、分区硬预算、安全事件、正反向分页、运行双状态投影；独立审查 1 项 P1（自定义 Hasher 可抽取别名私有域）与 3 项 P2 已修复并补回归与 compile-fail 契约（当时清单 932 项）。该批交付时不含业务采集接线、查看器缓存租约、GUI、文件与导出；后续 D 阶段已据此在聊天应用与 Tauri 宿主接入应用诊断入口（见产品阶段验收），查看端缓存租约、独立查看器 GUI、文件与导出仍未实现。不改变 R4 或 G6–G8 边界。

### UI U1、五系统修复与 A1 集成（2026-10-14）

- U1 内核通过验收（定向 58 项＋workspace 全链，当时清单 1002 项）；补充复审复现两项生命周期 P2（同 key 待释放重开、失效加载阻止关闭），修复后新增 7 项回归（当时清单 1131 项）。
- 五系统审核确认的切片内存放大、内部取消 ID 冲突两项 P2 与排名错误链、动画审核哈希誊写两项 P3 已修复（当时清单 944 项；压力探针峰值内存 375.10 MiB→14.49/6.75 MiB，仅代表该合成场景）。
- A1 动画内核经独立审核后集成主干（当时清单 1124 项）；审核记录中的两份源码 SHA-256 原值随收敛摘要移除，经 Git 历史溯源。A2 已由产品 C 交付，A3 工作台已由 W0–W3 交付，边界见现行计划。

## 架构整理意见（未关闭维护项）

P2 是正式宿主接线/产品化前应收口的维护项，不等同已发生越权或原文丢失；未经用户授权不擅自重构。

- **P2-A 测试构造进入公共发布面**：`crates/moe-memory-local/src/lib.rs` 无条件导出 OfflineDialogue/OfflineFixture 等固定离线构造。建议未来把通用对话编排归 Agent 适配层、固定构造移入 examples/tests；不得借改名宣称生产完成。
- **P2-C SessionRuntime 职责集中**：会话、交互、批次、回收、权限、编解码、恢复多类变化原因聚集。建议 crate 内拆纯 codec/历史授权账本/恢复计划，统一预检和提交入口不变；不为此引入事件总线或跨层回调。
- **P2-D 全局失效与寿命配额是保守设计**：路由/凭据/任务/许可账本只增不减，修改无关路由会打断其他请求。有真实运行数据后再决定细分代际、墓碑或受信轮换；未获明确需求不放宽配额。
- **P3-E 局部重复复验与全状态复制**：同一次同步调用内的重复读取可在接口收口时共用验证结果；跨阶段复验必须保留。全状态复制支持失败原子性，真实瓶颈出现后再最小化。
- **既有公开面维护项**：`crates/moe-chat-app/src/lib.rs` 公开 panels 与实现类型、storage.rs 的 HistoryAccess 向受信适配提供整个可变 SessionRuntime，能力面宽于检查点/恢复所需；按调用收窄，不重写内核（呈现接入审查 2026-10-18 提出，未关闭）。
- **不应误删的边界**：受信身份、私密/共享归属、来源版本、读取用途与模型传输不是同一层授权；共享可读不等于可写；跨异步边界的取消/版本/权限复验、部分写出 unknown、未知不自动重发、错误后 poison 和恢复 CAS 均对应实际故障模型；长期记忆 journal 与原文快照分离，不为复用 codec 合并。

## 历史验收清单

下表只记录各快照当时的独立测试清单，不把前后快照相加、不代表今天重跑。当前范围见 [现行计划](AGENT-MEMORY-PLAN.md)。

| 快照 | 当时正式用例 | 关键交付/证据边界 |
| --- | --- | --- |
| M0 / M1 / M2 | 41 / 84 / 128 | 纯契约、日志适配、授权 reader。 |
| M3 / M4 / M5 | 181 / 237 / 280 | 生命周期、受控共享与离线对话。 |
| 敏感度修复 / 上下文精进 | 283 / 314 | 工作上下文收紧、保护装配与受控压缩。 |
| G0–G2 | G1：406；G2：454 | 预设/入口、暂存、统一离线 Agent。 |
| G3–G4 | G4：588 | 有界回收生命周期、可恢复文件。 |
| G5 | 674 | 固定 CLI 适配；无生产 Hook/模型联调。 |
| 两项留存修复后 | 679 | 新增 5 回归；留存 P1 由独立探针在 674 全绿之后揭示。 |

G5 旧源码清单（原 docs/G5-SOURCE.sha256，86 文件）与生成脚本（原 scripts/g5-source-manifest.py）仅用于历史快照取证，已于 2026-11-06 经用户授权删除；当时生成脚本、独立字节实现及 .NET 三路复核一致，历史通过结论经 Git 溯源。旧项目归档（docs/archive/pet-assistant 下 8 份 Markdown）同批删除，溯源方式相同。

## 未关闭问题与保留风险

1. **真实模型、工作台供应商与 RAG 质量门**：R1/R4 缺受信端点、凭据与完整许可未验证；聊天 HTTP/模型请求适配已在桌面宿主接线并经回环验证，真实模型服务联调未验收；工作台生成/助手/本机 MCP 只经合成与字面回环验收，未连接真实供应商或外部 MCP 客户端；对外网关、渠道、生产 Hooks 未接线。
2. **前端 v2 三项未验**：多屏/混合 DPI、真实 IME 组字、菜单窗真实桌面透明效果（待空闲机器补拍）；对话页开场横幅与开场选项待用户另定。
3. **持续日用**：原生验证宿主验收未通过（另开会话入口、容量预算阻塞；仅限该宿主，不等同 Tauri A 未完成）；Tauri 产品线的持续日用与真实模型验收未进行。
4. **通用未验面**：OS 级拖放、真实 IME、多屏/混合 DPI、托盘鼠标点击、磁盘满/掉电、非 Windows 平台、物理擦除与已交付副本召回保证。
5. **维护项**：P2-A 夹具公开、P2-C SessionRuntime 职责集中、P2-D 全局失效/寿命配额、P3-E 重复复验、panels/HistoryAccess 宽公开面（见上文架构整理意见）。
6. **暂停边界**：E/F/G、G6–G8（网关扩展，与产品阶段多宠 G 分属不同编号体系）、通用工具执行、主动搭话、心情/精力、知识库/Skill 后端——均须用户逐项授权，不自动开工。A2 素材导入、真实播放与 A3 工作台已交付，不在暂停范围。
7. **工作台未交付点**：旧动画图的保存/发布/导出、生成后的质检（QC）执行仍未完成；真实 IME、多屏/混合 DPI、托盘鼠标点击、非 Windows 平台沿用通用未验面，不能把回环测试称为真实供应商验收。

## W2c 阶段验收（2026-10-28）

**结论：W2c 关闭。** 共用图工具（`read_graph`/`list_node_types`/`validate_patch`/`edit_graph`）、预览/批准/整批撤销、助手独立发送许可与本机 MCP 2025-03-26 JSON 子集在同一受信图围栏通过真窗与回归。证据 `target/workbench-assistant-mcp-smoke/2026-10-28T11-48-20-296Z/result.json` 16/16，运行前后二进制 SHA-256 均为 `85f630f10f45d9d055554c64a4de1b40ffa0924106c5014b636b8a7a27046697`；同版 Vue 601/601、React 278/278、Rust workspace 全链与组合前端构建通过。覆盖未授权零请求、助手文本/未知/取消、图工具预览应用与一次撤销、MCP 开关/连接详情/真实回环 initialize/list/四工具、错误认证/会话/来源拒绝、停用后旧口令失效。

**保留限制：** 只使用合成项目/Key、临时 data/profile 与字面回环模型/MCP；未连接真实供应商、外部 MCP 客户端或用户存档。取消只停止后续本地出站与接纳，不声称远端停止；未知结果保留到显式确认；换项目、reload 或停用后旧能力/口令失效，已提交图不回滚；工具活动不冒充退出申请，最终退出仍由 Rust `exit_owner` 裁决。上述数字与证据均来自 2026-10-28 工作台集成副本，主目录同版复验见本页顶部交付记录。

## W3 集成收口（2026-10-28，已验收）

**结论：W3 关闭。** Windows x64 离线 release 构建与便携包通过；新鲜解压目录两次真窗便携运行正常退出，覆盖十五页入口、草稿退出取消/确认和同一伙伴身份重启，旧动画编辑器与素材画布均保留。最终候选为下文 `20261028-211341` 包；早期 `20261028-200546` 只含上游画布 MIT 许可，仅保留为历史回归证据。

### 第三方依赖许可与产物成本（2026-10-28）

新增可重复核验 `scripts/third-party-notices.mjs`：从 locked/offline 的 Cargo `x86_64-pc-windows-msvc` 运行时闭包和两个前端 `package-lock.json` 生产闭包生成 `THIRD-PARTY-LICENSES.txt`，逐包列出名称/版本/SPDX/来源并附上游 LICENSE/COPYING/NOTICE 原文（含 crate/包内嵌目录，如 aws-lc-sys 的 fiat、regex-syntax 的 Unicode 表、ring 的 polyfill/fiat、tracing-core 的 spin）；`package-windows.ps1` 在压缩前自动调用，生成后按同一闭包复核通知覆盖、允许许可证集合、包内无 DLL/无 data，并检查 ZIP 内实际含该通知；组件数、许可标识、MPL 源码地址和通知哈希写入 BUILD-INFO.json。允许集合为 MIT、MIT-0、Apache-2.0、BSD-2-Clause、BSD-3-Clause、ISC、Zlib、Unicode-3.0、MPL-2.0、CC0-1.0、Unlicense、0BSD；无 GPL/LGPL/AGPL/SSPL。

当前集成工作区实测包 `releases/Moe-Buddy-0.1.0-windows-x64-20261028-211341.zip` SHA-256 `6cd858048d428c6c0444ea89ac7edbf64c75ac42ffb77bfd23231eb5d014339b`，主程序 18,557,440 字节（SHA-256 `735f43464ee0449bac0c25d478caeaf71dc7f8b0e5e69c3a1019a412b468e6f2`），解压包 19,323,539 字节，ZIP 6,583,448 字节（压缩比 34.07%）。第三方组件 324 个：Rust Windows 运行时 279（另 20 个 build-only 依赖不随包，12 个工作区自有 crate 不计）、npm 生产依赖 45（Vue 侧 39、工作台 6；dev、peer-only 与 @types/* 不计）；12 个许可标识；MPL-2.0 5 个（cssparser、cssparser-macros、dtoa-short、option-ext、selectors），按各自源码 URL 提供未修改源码获取地址。通知原始 760,057 字节（占解压包 3.93%），deflate 93,288 字节；内嵌前端产物 Vue JS 655,343 / CSS 64,387、工作台 JS 478,250 / CSS 38,032 字节。上游缺许可文件的 5 个 crate（alloc-stdlib、selectors、webview2-com、webview2-com-macros、webview2-com-sys）在通知中披露并用标准全文补齐版权行。`infinite-canvas` MIT 原文独立随包为 `LICENSE.infinite-canvas.txt`；WebView2 Evergreen Runtime 不随包分发。复核 PE 导入 28 个 DLL 名，均为 Windows 系统组件，包内无第三方 DLL、无 data。证据 `target/w3-license-audit/Moe-Buddy-0.1.0-windows-x64-20261028-211341.artifact-cost.json`；复跑命令 `node scripts/third-party-notices.mjs verify --package <解压目录> --zip <zip> --evidence <json>`。

这仍只覆盖 Windows x64；npm 闭包按 lockfile 保守包含会被 tree-shake 的编译期包，不代表实际代码占比。构建工具链与 static_vcruntime 不在第三方组件清单内；MSVC/Windows 运行库按 Microsoft 工具链与系统条款处理，包内未单独分发运行库 DLL。未做法律意见，也未把仓库根缺失的项目自身 LICENSE 补成第三方许可；许可策略只按已核允许集合放行，新增许可证需人工复核。

**同版门禁与限制：** Rust workspace 测试、构建、fmt、all-targets Clippy `-D warnings`、严格 Rustdoc、Vue 601/601、React 278/278、组合前端构建、文档与 diff 检查通过；真窗助手/MCP 16/16、生成 11/11、项目 12/12、旧工作台 37/37、主应用 106/106，release 包两次正常退出。许可核验对通知正文、BUILD-INFO 二进制哈希与 ZIP 成员逐项复验；Windows x64 与 WebView2 边界不变。数字与证据均为 2026-10-28 工作台集成副本快照，主目录同版复验见本页顶部交付记录。未进行真实供应商、外部 MCP 客户端、真实用户存档或发布渠道验收；未 commit/push。

## W2b 阶段验收（2026-10-27）

**结论：W2b 关闭。** 复用实际预设目录与进程 Key owner，图片/视频有独立项目用途授权、真实 HTTP 子集、提交/取消/查询/结果/未知状态，以及受信项目身份、打开代际、图版本、原子采用和任务退出保护。生成不携带伙伴聊天/人设/记忆，Key 不进入前端或项目文件；取消只停止后续本地出站与接纳，不声称远端取消；未知不自动重发。最终同一二进制 SHA-256 为 `2309b2c4554dd263e830964b508b46968765f62599ab8c8d09686aa4ef0f343e`，汇总为 `target/w2b-integration/w2b-release-evidence.json`。

- 生成专项 **11/11**（`target/workbench-generation-smoke/2026-10-27T13-00-36-066Z`）：独立允许、图片生成/解码/采用/一次撤销重做、原生保存重开、取消后物理资源退出门、未知与拒绝区分、成功结果放弃、视频任务、丢失采用回包的显式恢复、撤权迟到隔离与正常退出。
- 媒体项目 **12/12**、旧工作台 **37/37**、主应用 **106/106**（12 实例正常退出，零强杀）。
- 同版 Vue **549/549**、React **170/170**、Tauri **176/176**；Rust workspace fmt、Clippy all-targets `-D warnings`、test、build、严格 Rustdoc 全部 locked/offline 通过。

**保留限制：** 只用合成素材/Key、临时 data/profile 与字面回环服务，没有真实供应商或真实存档验收；上述数字为 2026-10-27 工作台集成副本快照，主目录同版复验见本页顶部交付记录。

## W2a 阶段验收（2026-10-27）

**结论：W2a 关闭。** v2 主窗打开唯一工作台窗口，独立 React 产物以本地子路径加载；素材画布与旧动画编辑器常驻，切页/隐藏保留编辑，Rust Animator 及主应用入口保留。媒体保存经原生选择器、宿主校验和实际写入回执收口，不能清除另一编辑器的草稿；退出初检/终检均检查物理保存资源；没有新增通用文件/网络权限或远程演示站。最终同一二进制 SHA-256 为 `c422bdd6bd9c83addd6b398ed009d610841e04ae6779a80493023efc14d244fc`，汇总为 `target/workbench-integration/w2a-release-evidence.json`。

- 既有工作台专项 **37/37**、新增项目专项 **12/12**（图片/视频解码、原生保存取消/写入、项目新建/重开、坏文件保稿、主题复位、撤销/重做/Delete、窄窗、隐藏恢复与双稿退出）、主应用 **106/106**（12 实例正常退出，零强杀）。
- 同版 Vue **535/535**、React **138/138**，React 类型检查与两端组合生产构建通过；Rust workspace fmt、all-targets Clippy `-D warnings`、test、build、严格 Rustdoc 全部 locked/offline 通过。

**保留限制：** 只用临时 data/profile 与合成素材，没有读取真实存档/凭据或通过业务状态后门改图；旧动画图保存/发布仍不可用；数字为 2026-10-27 工作台集成副本快照，主目录同版复验见本页顶部交付记录。

## W0/W1 阶段验收（2026-10-26）

**结论：W0/W1 关闭。** W0 补齐浮窗 `presentationRevision`、统一通知/显式读取、入队固定草稿预期、主题接收代际与容器补拉；A→B→A 返回时修订递增后仍可恢复原稿，稳定伙伴/会话草稿归属键与完整派发预期分离，恢复不自动发送，撤权/卸载清除。W1 交付本地画布：图片/视频真实预览、项目 JSON 保存/打开与坏文件保稿、角色动作规则参数、成组图修改与有界历史；离散命令接共用图校验，容量拒绝时保持图、选择和历史。

最终集成验证：Vue **485/485**、React **62/62** 及两端 typecheck/生产构建通过（React JS 324.03 kB / gzip 100.41 kB，CSS 27.87 kB / gzip 6.61 kB）；Rust workspace fmt、all-targets Clippy `-D warnings`、test、build、严格 Rustdoc 全部 locked/offline 通过。队员真窗 native smoke **106/106**、工作台专项 **34/34**（2026-10-26 报告），未称为追加改动后的同二进制重跑。

**保留限制：** 本阶段尚不含 React 在 Tauri 内运行、宿主项目写入、助手/MCP 与生成服务接线；这些由 W2a/W2b/W2c 后续补齐，但真实供应商仍未验，QC 执行仍未交付。旧 Vue 动画入口保留，旧动画图发布仍未交付。数字为 2026-10-26 工作台集成副本快照，主目录同版复验见本页顶部交付记录。
