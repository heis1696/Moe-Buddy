# Moe Buddy

以独立陪伴 Agent 为目标的 Rust 项目：先建立稳定身份、私密/共享记忆与可信交流入口，再接入真实模型、渠道和桌宠表现。

Tauri 桌面已完成 D→A→B→C 与创作工作台 W0–W3（历史验收 2026-10-26 至 10-28）：模型配置与聊天、持续会话、稳定伙伴档案、PNG/GIF 素材播放、私密记忆管理、诊断与本地恢复，以及本地画布、项目保存、图片/视频生成、共用图工具、内置助手与本机 MCP。API Key 和发送许可不落盘；验收使用合成回环、临时存档与隔离进程，真实模型服务、真实供应商、外部 MCP 客户端与真实用户存档尚未验收。旧动画图发布/导出、质检执行仍未交付。详情见 [桌面说明](apps/moe-buddy-tauri/README.md)、[工作台说明](apps/moe-buddy-workbench/README.md) 与 [现行计划](docs/AGENT-MEMORY-PLAN.md)。

当前仓库主目录是唯一权威源码，工作台源码已按哈希合入；`dev` 和 `test` 从主目录同源构建，`package` 晋升现有测试产物。旧工作副本、个人存档与旧程序保留在本机，不删除、未自动迁移；工作副本快捷方式不再作为测试入口。

## 本地开发与测试入口

统一入口为 `scripts/moe.ps1`，`dev`/`test` 都从当前主目录同源构建前端与宿主。三个完整命令（仓库根目录执行）：

```powershell
powershell -NoProfile -File scripts/moe.ps1 dev
powershell -NoProfile -File scripts/moe.ps1 test
powershell -NoProfile -File scripts/moe.ps1 package
```

- `dev`：Agent 开发/自测入口；构建 Debug 宿主并启动，存档与 WebView2 缓存隔离在忽略的 `target/dev`，不读写日常存档。
- `test`：从同一主目录源码构建 Release，并刷新固定 `builds/test/Moe Buddy.exe` 供用户直接双击，无需开发工具；更新保留 `builds/test/data`，构建失败保留旧版。
- `dev`/`test` 支持 `-BuildOnly`：只构建，不启动；`test` 仍会更新交付物。
- `package`：把已准备的测试产物原样晋升为 `releases/` 下的时间戳便携包，不重新构建不同程序、不夹带数据；发布可以落后于测试版。

开发环境需要 Node.js、仓库指定的 Rust 工具链和已准备好的依赖；两个前端分别用 `npm --prefix apps/moe-buddy-tauri ci` 和 `npm --prefix apps/moe-buddy-workbench ci` 安装依赖，Rust 依赖可用 `cargo fetch --locked` 预取。入口不会自动安装依赖，Cargo 使用 `--locked --offline`。改过代码后重跑对应命令即可；退出用左侧栏底部「退出应用」或托盘。原根目录启动 BAT 已退出使用。每次交付前由 Agent 验证并更新测试版，用户测试不需要安装开发工具或自行编译。

## Windows 测试版

用户直接双击固定位置 **builds/test/Moe Buddy.exe**。每次功能交付由 Agent 更新并验证这个位置，无需 Rust、Node 或手动编译；需要 Windows x64 和 Microsoft Edge WebView2 Runtime。主窗 **退出应用** 会关闭整个程序，有未保存内容时先确认。窗口 X 仍是关闭聊天/隐藏到后台。对外发布的 ZIP 则在完整解压后运行包内同名程序。

便携包内的 `moe-buddy.portable` 标记选择同目录 `data` 存档及 WebView 缓存；首次启动自动创建。升级前退出程序，保留完整数据目录。包内不包含已有聊天、密钥或私人素材。将素材目录或其 `manifest.json` 拖入主窗素材区即可播放；素材选择目前不跨重启保存。

开发者在依赖已缓存的工作区生成便携包：

```powershell
powershell -NoProfile -File scripts/moe.ps1 package
```

产物写入忽略的 `releases/`：便携目录、ZIP、SHA-256 文件；包内 BUILD-INFO.json 沿用测试版内容指纹、HEAD、dirty 与二进制哈希，并记录发布渠道和晋升时间。打包不会发布 GitHub Release，不重新编译，也不夹带数据。

日常交付先由 Agent 用 `test` 刷新 `builds/test/Moe Buddy.exe` 并验证，用户直接双击使用；`package` 只晋升已准备的测试产物，发布可以落后，但不会以不同程序替换。

## 仓库目录

| 目录 | 内容 |
| --- | --- |
| `apps/moe-buddy-tauri/` | 当前产品入口；src 为 Vue 界面，src-tauri 为 Rust 宿主，tests 为界面与真窗验证 |
| `apps/moe-buddy-workbench/` | 创作工作台：独立 React 画布，由 Tauri 宿主以本地子路径加载 |
| `apps/moe-buddy-desktop/` | 保留的 Windows 原生验证宿主，界面停止扩展 |
| `crates/` | 记忆、流程、Agent、UI、聊天应用与共享桌面适配，各模块职责见 AGENTS |
| `docs/` | 五份现行文档：计划、记忆、网关、审核、美学手册；历史归档已删除，经 Git 溯源 |
| `scripts/` | 统一开发/测试/打包入口与仓库文档检查脚本 |
| `target/` | 忽略的编译缓存、临时合成数据及验收证据；不能整体清理来代替存档治理 |
| `builds/test/` | 用户固定测试版及其独立 data 存档；由 Agent 在每次交付前更新 |
| `releases/` | 忽略的本机测试包输出，不入源码提交 |
| `local-materials/` | 忽略的个人导入素材，不入源码提交 |

平台队员工作副本及报告也忽略；不要手动删除已注册的工作树。源码与文档保留在既有层级，构建产物、个人素材、测试存档不混入源码。

## 当前状态

- M0–M5、上下文精进与 G0–G5 的离线范围已交付；两项原文留存 P1 已修复。R0–R4 离线工程及程序流程执行层第一版已完成；R1/R4 真实模型与完整质量门仍未验证，最新独立测试清单和全链证据见 REVIEW。
- 私密记忆按桌宠实例隔离，共享库可共阅不代表可共写；模型只提议，权限/来源/版本/取消及实际提交由可信服务裁决。
- 已有预设、会话暂存、回收区、原文文件恢复及固定 CLI Hooks 适配。通用流程已下沉到零依赖 `moe-workflow-core`；应用通过七阶段统一线上与离线聊天，异步结果绑定请求票据，提交与展示发布分别记录。真实服务验收、对外 HTTP 网关、微信/QQ 和生产 Hooks 仍未完成。
- UI 管理 U1 的两项生命周期 P2 已修并补正式回归；U2 已交付 Windows 原生桌面首版，复用记忆、预设、Agent 流程、诊断与 UI 管理，并接入受控真实模型请求与本地恢复。浏览器验证宿主已移除，当前仍不冒称真实模型服务验收。
- 创作工作台 W0–W3 已合入主目录，覆盖本地画布、项目 JSON/原生保存、角色规则节点、图片/视频生成、共用图工具、内置助手与本机 MCP；旧动画编辑器与素材画布两页常驻，切页/隐藏保留编辑。真实供应商、外部 MCP 客户端与真实用户存档未验收；旧动画图发布/导出、质检执行仍未交付。
- 动画编排 A1 与产品阶段 C 已集成：PNG 序列/GIF 实际解码、动作选择、播放/暂停/继续/停止重播、切包和释放沿用同一 Animator。坏包拒绝保留有效旧播放，换皮保持伙伴身份。
- 架构基本分层，但夹具公开、会话职责集中等整理项仍存在；Agent 现经核心窄契约注入记忆门面，不把离线全绿当作生产闭环。

## 文档

项目概要、模块职责与编程规范统一见 [开发指南](AGENTS.md)；具体契约和进度使用以下专题入口。

| 内容 | 入口 |
| --- | --- |
| 下一版本讨论、决策、架构、阶段和统一验证门 | [现行计划](docs/AGENT-MEMORY-PLAN.md) · [整体规划讨论稿](docs/AGENT-MEMORY-PLAN.md#下一版本整体规划讨论稿) |
| 记忆治理、上下文及 DSH 参考 | [记忆系统](docs/MEMORY.md) |
| 预设、Agent、流程执行、暂存/回收、文件格式和 Hooks | [网关契约](docs/GATEWAY.md) |
| 修复、架构待整理项和验收证据 | [审核与验收](docs/REVIEW.md) |
| 前端视觉、组件语汇与文案取向 | [美学手册](docs/AESTHETICS.md) |
| 工作台画布、桌面桥、生成与助手/MCP | [工作台说明](apps/moe-buddy-workbench/README.md) |

公开 API 与示例：[workflow-core](crates/moe-workflow-core/README.md)、[memory-search](crates/moe-memory-search/README.md)、[memory-core](crates/moe-memory-core/README.md)、[memory-local](crates/moe-memory-local/README.md)、[agent-runtime](crates/moe-agent-runtime/README.md)、[cli-hooks](crates/moe-cli-hooks/README.md)、[ui-core](crates/moe-ui-core/README.md)、[chat-app](crates/moe-chat-app/README.md)、[desktop-adapters](crates/moe-desktop-adapters/README.md)。raw-local 公开 API 见生成的 Rustdoc。旧项目归档已删除（2026-11-06），历史经 Git 溯源，不代表现行实现说明。

## 桌面宿主与存档

当前产品入口为 Tauri 2 + Vue 3 + TypeScript 宿主，包含主窗、宠物窗、聊天气泡与菜单；日常开发和测试统一使用本文开头的 `moe.ps1` 命令。原 Windows 验证宿主保留供回归参考，界面停止扩展，说明见 [原生宿主](apps/moe-buddy-desktop/README.md)。

开发版和测试版分别使用 `target/dev` 与 `builds/test`（含 `data`），既有 `target/manual-test` 存档保留，不自动迁移。便携包使用包内 `data`。直接运行不带便携标记、也不带 `--data-dir` 的二进制仍会读取 `%LOCALAPPDATA%\MoeBuddy\daily`；开发验证应使用统一入口。配置完整模型端点并明确允许发送人设、获准私密记忆和当前会话后才联网；重启不续跑旧请求，不恢复密钥或发送许可。真实窗口 smoke 与逐平台验证边界见 [宿主说明](apps/moe-buddy-tauri/README.md) 和 [审核记录](docs/REVIEW.md)。

## 业务边界与入口

业务边界见 [chat-app](crates/moe-chat-app/README.md)，网络和保存适配见 [desktop-adapters](crates/moe-desktop-adapters/README.md)。桌面壳与动画只接表现适配，不成为聊天或记忆业务的权限来源。

## 验证

工具链固定为 Rust 1.99.0。完整统一门见现行计划，最小本地检查：

```powershell
cargo fmt --all -- --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
cargo build --workspace --locked
powershell -NoProfile -File scripts/check-docs.ps1
powershell -NoProfile -File scripts/tests/moe.tests.ps1
```

提交与推送须用户明确授权；不默认放行云传输、全量用户查看或工具执行。
