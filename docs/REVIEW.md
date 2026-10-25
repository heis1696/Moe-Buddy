# 审核与验收

## 前端 v2 整改 V2-R（2026-10-26，队长自验并裁定：通过，三项未验）

**范围**：按下节终审整改单施工，改动全部在工作区、未提交；暂停范围不变，未新增依赖；开场选项未做（预览中没有，待用户另定）。

**代码整改**：
- P1 撤权迟到回包：`src/app/BubbleView.vue`、`src/app/MenuView.vue` 的刷新回包和事件都走 `applySnapshot`/`applyMenuSnapshot` 这一个入口，带请求序号、撤权代际和永久撤权锁存；快照按修订单调排序（刷新回包只收严格更新的修订，事件收同修订），素材按 `(resourceGeneration, playbackGeneration)` 排序；菜单撤权时清空素材缓存。回归在 `tests/bubbleRevoke.test.cjs`、`tests/menuView.test.cjs`，覆盖四类场景：撤权后注入旧回包、撤权后再次刷新、新事件不被旧回包覆盖、paused 素材事件不被旧 playing 回包覆盖。
- P2-1：`prototype.rs` 气泡发送测试改为修订严格相等，另加「关闭后直接 send」用例；`open_bubble` 的 `PrepareChatPanel` 补齐五项不变式（会话不变、修订不变、主窗隐藏、确认挂起时拒绝、撤权后拒绝）。补测时发现原实现在确认挂起和撤权两种状态下都返回成功，已修实现。
- P2-2：排队测试改为在 worker 执行边界阻塞首项，走 menu play 和主窗素材命令两条实际路径，断言第二项在首项释放前没有开始。
- P2-3：`tests/ui-navigation-smoke.mjs` 迁到能力页表单（`select.input`、consent 开关），改走正式跨作用域导航。
- P3：`tests/native-smoke.mjs` 删除 `|| true`，改为断言「单击前后主窗可见性不变」（核实单击不会抬起主窗）；补回 Key 状态文案断言；consent 改用 `button[role=switch]`/`aria-checked`。
- 跨窗主题（裁定 1）：
  - 上报：`prototype_theme({theme:{hue,chroma,mode}})` 只接受 main，三字段白名单加范围校验。
  - 转发：宿主用 `emit_to` 定向转发 `prototype://theme` 给 pet/bubble/menu，不落盘。
  - 撤权：撤权与上报在同一把锁内串行，撤权后拒绝自定义主题，并下发默认值 150/1/light。
  - 增量 `prototype_theme_state`：只读、四窗白名单、只存内存，供晚装载的浮窗补拉（有界重试）。原因是冒烟实测到菜单窗会漏收启动期主题。**此项超出裁定 1 的原文，请领队确认。**
  - 宠物本体：`catFrame.ts` 接 `--pet-body/--pet-line`，alpha 逐像素不变，收到主题事件即重绘。
- 令牌（裁定 2）：`--on-accent` 接主按钮文字；`--r-*` 删除，统一用 `base.css` 的 `--radius-*`；`--pet-*` 已接入。
- 裁定 4：缺省主题保留 FNV 色相，浓淡派生在 0.6–0.89；`tests/themeContrast.test.cjs` 遍历全部 360 个色相 × 三档浓淡，最差读数：浅色正文 14.81、按钮 4.92，深色正文 14.56、按钮 7.58，均 ≥ 4.5。
- 视觉整改单 1–6：
  - 表单：`.input`/`.field`、`.consent` 开关、`.mini-switch`、`.radio-card`，卡片平铺为 `.card-h/.card-b`，`BaseCard` 增头、体插槽。
  - 文案：清掉 49 处以上内部术语，实例 ID 收进「实例详情」。
  - 形象：插画头像，96px 对话空态；当前会话用 `aria-current`。
  - 菜单：`svg.i` 图标、26px 头像；菜单和气泡窗口背景透明。
  - 跨窗主题：见上。
  - 标题：15 页 h1 与 `registry.ts` 一致（有单测）。
- 冒烟排障中修掉两个真实缺陷：
  - 撤权期间关闭确认死锁：`closeDialogBuddyId` 被撤权清场清成 null，确认和取消都被前端自己拒绝，实例无法退出。修复在 `useSessionChat.ts`，回归 `tests/revokeCloseDialog.test.cjs`。
  - 主题补拉只拉一次：一次 IPC 抖动就让宠物窗永久停在默认主题。改为有界重试。

**验证门**（队长侧合入后复跑，加队员侧真窗）：
- 队长侧：`npm run typecheck` 通过，`npm test` **408/408**，`npm run build` 通过。Rust 全链门（fmt、clippy -D warnings、build、doc、check-docs）全过，`cargo test --workspace` **1430/0**，`git diff --check` 干净。Rust 门是在最后一批前端修复之前跑的，最后一批没有改 Rust。
- 队员侧（真实 WebView2，先 `npm run build` 再 `cargo build`）：
  - `smoke:native` **103/103**，12 个实例零强杀（`target/native-smoke/native-smoke-2026-10-25T18-20-10-108Z.json`）。
  - `ui-navigation-smoke` **10/10**，跑了两轮。
  - 在队员隔离副本中重新打包 `releases/Moe-Buddy-0.1.0-windows-x64-20261026-022513.zip`（产物在队员副本，未复制进集成工作区）（SHA-256 `ab775ad0e70db41d6b2f145dda38860b5f3bc7d5e7d53aaa71e17e9fc141c8a9`），解压到全新目录跑 portable-smoke，`passed: true`。
- 队长侧有一轮 smoke:native 在 `floatups.bubble-send-while-main-hidden-stays-hidden` 报「bubble must reopen」，当时机器上有十余个外部 node 进程。队员侧此后两轮全量都未复现。静态核实 `open_bubble` 恒为显示加聚焦，该前置状态下不存在拒绝路径，因此判定为负载抖动，脚本和断言均未放宽。
- 截图对照：两尺寸（960×720、1440×900）× 浅深色 × 17 个页面状态，真实应用、预览、并排图各 68 张，在 `target/v2-screens/v2r-2026-10-25T18-44-45-724Z/`（未入库），脚本 `scripts/v2r-screens.mjs`。DOM 断言覆盖 68 个页面状态、56 个可见控件，裸原生控件 0 个。文案审计单测零命中，豁免只有 `configure_model`、`select_preset` 两个线协议判别字面量。

**差异说明**：各页差异都属于以下类别：合成数据对空态、暂停功能空态、已裁定差异（预设只读、档案人设只读、无「让伙伴改改」、伙伴派生色相）、插画头像，以及因文案门改写的两处副标题（诊断页、工具页，预览原文含「宿主」）。另有几处如实列出：记忆页、外观页、能力页多出真实功能入口；对话页没有加预览里「双击即可聊天」的横幅。

**队长裁定**（用户 2026-10-26 授权队长全权负责前端，以下即为定稿）：
1. 隐私页保持只读状态行，列入允许差异。预览中的开关没有后端能力支撑，做成可点开关会误导用户。
2. 保留 `prototype_theme_state`。它只读、只存内存，四窗白名单；冒烟实测菜单窗会漏收启动期主题，这是跨窗主题一致性的必要补充。
3. 两处副标题维持改写，文案门优先于逐字对齐预览。
4. 对话页横幅不补。整改单六项未包含它，与开场选项一并等用户另定。
5. 以下三项如实记为**未验**，不计入通过：多屏和混合 DPI、真实 IME 组字、菜单窗口在真实桌面上的透明效果（目前只有计算背景 `rgba(0,0,0,0)` 断言，缺桌面合成截图，待空闲机器补拍）。

## 领队终审：前端 v2 重构 V2-0 至 V2-5（2026-10-25）

**结论：退回整改（V2-R），功能与安全主体可保留，不作最终验收。** 守卫矩阵、快照收窄、主题校验与验证门均成立；但撤权后迟到回包可复活气泡/菜单状态（P1），两项不变式测试不足、一份导航冒烟未迁移（P2），且视觉还原与预览差距明显（用户反馈「有点 low」，领队确认）。下文整改单为下一阶段施工输入。

**复跑证据**（领队在主工作区、空闲机器，先 `npm run build` 再 `cargo build`；日志在 `target/final-audit/`，未入库）：
- `npm run typecheck` 通过；`npm test` **371/371**；`npm run build` 通过。
- Rust 全链门：`cargo fmt --check`、`clippy -D warnings`、`build`、`doc`（RUSTDOCFLAGS=-D warnings）全过；`cargo test --workspace` **1422 通过 / 0 失败**。
- `npm run smoke:native` **101/101**，12 实例全部正常退出、零强杀（`target/native-smoke/native-smoke-2026-10-25T11-53-16-868Z.json`），menu-play 抖动本轮未复现。
- portable-smoke：解压既有 `releases/Moe-Buddy-0.1.0-windows-x64-20261025-184325.zip` 运行，`passed: true`（两次启动退出码 0、草稿取消/确认、重启同一伙伴）；本轮未重新打包。
- `node tests/ui-navigation-smoke.mjs` **失败**：卡在 `tests/ui-navigation-smoke.mjs:269` 在伙伴侧栏查找 `presets`（v2 中已属设置作用域），见 P2-3；施工方四节均未列此脚本，属漏迁移而非回归。
- 未验：多屏/混合 DPI、真实 IME 组字、OS 级拖动位移、菜单窗口在真实桌面上的透明度（截图显示整窗浅色底，见整改单 ④）。

**代码审查**（审码判官只读审查＋领队复核关键行）：
- P1 `src/app/BubbleView.vue:119`、`src/app/MenuView.vue:230`：`refreshSnapshot/refreshState` 只判 `disposed`，没有请求序号或撤权代际；撤权后先发出的快照请求迟到返回会覆盖已清空的视图（恢复消息、伙伴名，`revoked` 变回 false），菜单素材缓存同样未清。须给每次刷新编号、撤权时递增代际并拒收旧代际回包，补「撤权→注入旧回包」回归（气泡与菜单各一）。
- P2-1 `src-tauri/src/prototype.rs:11649`：只断言草稿修订 `>=` 基线，且先由 `set_draft` 触发重建再 send，没有证明 send 自身重建、也没证明修订不变。改为：重建前后修订严格相等；另立一条「关闭后直接 send」用例；`open_bubble` 的 `PrepareChatPanel` 补同等不变式（会话不变、修订不变、主窗保持隐藏、确认挂起时拒绝、撤权后拒绝）。
- P2-2 菜单 play 与主窗素材命令共用 worker 队列（`prototype.rs:11779` 附近），代码核实无误，但回归只顺序调用 handle；补一条并发提交、断言同一时刻仅一个在途的排队测试。
- P2-3 `tests/ui-navigation-smoke.mjs:268-282`：仍按 v1 布局在伙伴侧栏找 presets/diagnostics、把只读预设页当编辑表单、279 行等待已删除的 `model` 页。迁到能力页原子表单与正式跨作用域导航，跑通后再记入验证门。
- P3 `tests/native-smoke.mjs:5898` `=== false || true` 恒真，删掉 `|| true`（若单击确会抬起主窗则按缺陷处理）；2450 行由「所有伙伴修订」缩为「活动伙伴」、2464 行由「API Key 与发送许可」缩为「发送许可」，前者符合 V2-3 只返回活动伙伴字段的裁定，可接受；后者补回 Key 状态文案断言。
- 核实无误：窗口标签一律取自 `tauri::WebviewWindow::label()`（`prototype.rs:4889/4950/5088`），矩阵 `prototype.rs:5667` 默认拒绝、参数与子命令绑定；`prototype_frame` 限 main/pet（`prototype.rs:5545`）；menu 无任何业务派发（含 `open_panel`/`select_preset`）；`show_main` 仅 chat/memory/ability（`prototype.rs:5657`）；两份 `capabilities/v2-2-*.json` 仅事件监听、无 `core:window`；快照与气泡回执在 Rust 返回前裁剪（`contract.rs:203`、`prototype.rs:11604-11610`）；气泡 send 在同一次 worker 调用内先重建聊天面板；`theme.ts:280-283` 解析前按 UTF-8 字节限 8 KiB，逐层白名单、拒未知字段、数值范围校验。
- 测试断言迁移：`baseComponents`、`pageNavigation`、`protocol`、生命周期类测试与 portable-smoke 的改动逐条核对，属等价迁移或收紧，除 P3 所列外无削弱。

**六项待裁定结论**：
1. 跨窗主题：**批准定向 `prototype://theme` 事件**，负载仅 `hue`/`chroma`（另加 `mode: light|dark` 以修深浅色不同步，三字段白名单、范围校验与 `theme.ts` 一致），只接受 main 上报、宿主定向转发 pet/bubble/menu，不落盘、撤权时下发默认；纳入 V2-R。宠物本体配色接 `--pet-body/--pet-line`。
2. `tokens.css` 六个未引用令牌（`--on-accent`、`--pet-body`、`--pet-line`、`--r-sm/md/lg`）：V2-R 中 `--on-accent` 接主按钮文字、`--pet-*` 接宠物配色、`--r-*` 与 `base.css` 的 `--radius-*` 二选一统一；整改后仍零引用的删除。
3. `osd.header` 保持 name/preset/status/paused；mood/energy 待暂停阶段获批再加。
4. 伙伴缺省色相保留 buddyId FNV 派生，浓淡限定在 0.6–0.9 中段，V2-R 须给出浅深两色下正文与按钮文字对比度 ≥ 4.5:1 的计算证据。
5. portable-smoke 新增断言保留。
6. `open_bubble` 的 `PrepareChatPanel` 前置批准，测试覆盖须与发送前置一致（见 P2-1）。
另：V2-2 待过目项中 pet 的 `show_pet`/`hide_pet` 对齐为本地拒绝、气泡 Unknown 解锁条件、V2-4 的 v2Shell 守卫调整与 pet 拒绝文案正则对齐，均认可。

**视觉整改单（V2-R，以 `design/ui-refactor-preview-v2.html` 为准）**：
1. 表单与卡片：所有 `input`/`select`/`textarea` 套预览 `.input`（34px、圆角、底色、聚焦 `accent-soft` 光环）与 `.field label`＋`.help`；`base.css:63-66` 补 `input, select` 字体继承；外传许可改 `.consent`＋`button[role=switch][aria-checked]`，开启呈 `.consent.on`；清除 Key 用 `.mini-switch`；外观页配色用 `.radio-card`、滑条 `accent-color`、主题代码 `textarea.input.code`；`.panel-shell > .panel-block > .panel-form` 三层框改平铺 `.card`＋`.card-h`/`.card-b`，`BaseCard` 增头/体插槽；绑定预设改 `select.input`，不用禁用按钮表达当前项。涉及 AbilityPage、MemoryPage、ProfilePage、AppearancePage、MaterialPanel、新建伙伴对话框。
2. 用户文案：模板与用户可见字符串中零内部术语。验收命令：对 `src/app/**/*.vue` 与 `src/core/**/*.ts` 的用户可见字符串 grep `select_preset|configure_model|原子|伪事务|宿主|签发|阶段|投影|契约|修订|面板尚未|IPC|快照`，结果 0（注释与测试除外）；实例 ID 等收进「实例详情」折叠。
3. 伙伴形象：左轨、侧栏、档案头像与对话空态用预览形象插画（`#mb-cat` 同款 SVG 或当前素材缩略图），空态为 96px 插画＋「和{名字}聊聊吧」＋说明；当前会话改 `aria-current` 而非 `:disabled`，不降透明度，悬停不覆盖 `accent-soft` 选中底色。**开场选项预览中不存在，不纳入本单**，需用户另行确认。
4. 右键菜单：每项带预览 `svg.i` 图标；状态头带 26px 头像（心情/精力计仍暂停，不加）；`html[data-window='menu'|'bubble']` 的 html、body、`#app` 背景透明，真实窗口截图须见到桌面底色。
5. 跨窗主题：按裁定 1 接入后，切换伙伴或深浅色，pet/bubble/menu 的 `data-theme` 与 `--h/--cm` 与主窗一致（原生冒烟加断言）。
6. 标题副标题：15 页 h1/副标题逐字对齐预览（如能力页「能力」、记忆页「记住的小事」、诊断页「运行诊断」），`registry.ts` 标题与页面 h1 一致（加单测）；预览中无页头的对话页、工作台照预览。
- 验收：①两尺寸（960×720、1440×900）× 浅深色逐页截图与预览并排对照，附差异说明，只允许已裁定的差异（合成数据、暂停功能空态）；②DOM 断言零裸原生控件（每个可见 input/select/textarea 带 `.input` 或指定组件类）；③文案 grep 为 0；④P1/P2 修复附回归；⑤typecheck、node:test、build、Rust 全链门、smoke:native、ui-navigation-smoke、portable-smoke（重新打包）在空闲机器全过；⑥暂停范围不变，不新增依赖。

## 前端 v2 重构 V2-5 收尾与验收（2026-10-25，领队终审：验证门通过，视觉还原退回 V2-R）

清理：迁移后失去引用的旧样式删除 4 项 29 行（`.micro`、`.section-label` 及 `::after`、`.consent-status`、`--sidebar` 别名），每项附全仓引用为零证据；`tokens.css` 六个无 `var()` 引用的令牌按「照搬预览基线」定位保留、去留待领队裁定，`--shadow-raised` 因被组件契约测试断言保留。`apps/moe-buddy-tauri/README.md` 更新为 v2 现状：四窗口（main/pet/bubble/menu，尺寸与守卫）、五作用域十五页（registry 为唯一事实源）、V2-3 只读/编辑形态（含领队两处修正）、主题仅本次运行且跨窗中继未批、冒烟构建顺序教训（先 npm run build 再 cargo build，调试构建编译期嵌入 dist）、三个截图脚本用法。完整原生冒烟：队员侧 101/101（12 实例零强杀，menu-play 抖动未复现），队长在合入后的主工作区按正确顺序复跑亦 **101/101**。逐页比对：真实应用 68 张（两尺寸×浅深×17 页面状态）＋预览侧 73 张＋**73 对并排图**与差异说明在队员任务记录 `target/v2-screens/v25-2026-10-25T10-08-30-888Z/`；七类差异（合成数据 vs 空态、菜单无心情精力计、预设只读跳转、档案页人设只读、无「让伙伴改改」、主题色相随伙伴、头像首字母）全部为方案与裁定授权的差异，无布局破损或令牌漂移。便携包：队员侧 `releases/Moe-Buddy-0.1.0-windows-x64-20261025-183533.zip`（SHA-256 3acf98b1…d315）；队长在主工作区按同一脚本重打 **`releases/Moe-Buddy-0.1.0-windows-x64-20261025-184325.zip`（SHA-256 4b8c5895921e34a2e2d7466d78d46933a196a2e3adad7de35c246b7d9c031fa4，含 .sha256 边车）**，临时解压运行 portable-smoke 全过：两次无参数启动退出码 0、草稿取消保留/确认丢弃、同一数据根重启身份保持且已确认草稿不复活、五作用域导航与十五页容器断言、默认数据根零写入（LOCALAPPDATA 指向意外目录断言通过）、包内无测试 data。验证门：typecheck、node:test 371/371、生产构建、完整冒烟、portable-smoke、check-docs、git diff --check 在队员侧与队长侧全部通过。时序敏感备注：menu-play「未收起」历史一次、便携冒烟「返回对话页」曾在队长并发 cargo 构建时连续三次超时、空闲复跑即过——**冒烟与打包验证应在空闲机器执行**（构建顺序注意事项已在 README，负载敏感教训记入本节）。待领队终审项：tokens 六令牌去留、跨窗主题中继三条提案选型、osd.header 白名单取舍、伙伴缺省色相派生方式、portable-smoke 新增断言保留与否。

## 前端 v2 重构 V2-4 外观、主题与动作页（2026-10-25，领队终审：有条件通过，跨窗主题与令牌纳入 V2-R）

按方案完成：新建 `src/core/theme.ts` 唯一主题模块（`moe-buddy/theme@1` 白名单与预览 THEME_KEYS 一致、范围校验、拒绝未知字段、8 KiB 上限、48×48 饱和度加权取色、浓淡 0.35–1.2、近乎无彩色退化 0.15、导入导出往返与 diff 纯函数）；「外观与主题」页三 Tab（形象＝MaterialPanel 语义不变且隐藏拒拖放；主题＝自动取色或手动色相浓淡＋实时预览；主题代码＝逐输入校验、指名字段错误并禁用应用、Blob 导出 `<伙伴名>.moetheme`、input file 导入，零新增 IPC）；`.themed` 作用域只注入主窗根节点 `--h/--cm`，切换伙伴平滑过渡并遵守 prefers-reduced-motion，深浅色沿用 V2-1 机制；主题仅会话级 Map 不落盘、界面写明、撤权清场；提议 diff 卡片仅组件＋夹具、生产无发起入口；「动作」页片段卡片网格（数据来自 requestMaterialState 冻结投影，阶段/帧数契约未供处明示不虚构）、播放/暂停/停止复用既有命令、状态绑定只读空态＋工作台入口；动画工作台空态「编辑动作图需 A3 阶段」。**折叠完成 V2-1 遗留**：native-smoke 旧六页业务实例全量迁移到五作用域导航（断言等价迁移、多处等待条件加强），完整原生冒烟 **101/101 全绿、12 实例全部正常退出、无强杀**。随轮修复既有根因缺陷：`materialContext` 冻结 computed 读非响应式 getter 导致伙伴上下文停在 rev 1（宿主正确拒绝 `buddy_context_stale`），改为读响应式快照 ref；左轨点击当前伙伴头像返回伙伴作用域（预览既有行为，纯呈现导航）。

证据：队员侧 vue-tsc 通过、node:test **371/371**（基线 342＋29：theme 14 项覆盖未知字段/越界/体积上限/无彩色退化/往返，v2Theme 15 项含作用域隔离回归）、构建通过、冒烟报告在队员任务记录 `target/native-smoke/native-smoke-2026-10-25T09-22-52-812Z.json`；截图 20 张（两尺寸×浅深×五页）在 `target/v2-screens/v24-2026-10-25T09-27-03-294Z/`。队长在独立 worktree 复跑 371/371 与构建全绿、抽查 theme.ts 契约常量与 `.themed` 根节点注入，合入主工作区后组合复验 371/371、diff --check 干净；组合态完整原生冒烟由队长重跑四轮：前两轮失败于 material.phase-c，根因是队长侧调试宿主二进制未重嵌 V2-4 前端（Tauri 调试构建在编译期嵌入 dist，冒烟前须先 `npm run build` 再 `cargo build`，属队长验证环境问题、非代码缺陷，此时检查数仅 84）；重嵌后首轮 `floatups.menu-play-serializes-and-syncs` 出现一次「动作后菜单未收起」失败（该检查在 V2-2/V2-4 脚本间零改动，历史唯一一次），复跑 **101/101 全绿、12 实例全部正常退出、无强杀**（报告 `target/native-smoke/native-smoke-2026-10-25T09-45-11-851Z.json`）。menu-play 单次抖动如实记录，若 V2-5 打包冒烟复现则单独排查收起时序。未改 src-tauri、未加包、未动 docs。

待领队过目：①**跨窗口主题限制**——宠物窗/气泡/菜单为独立 WebView，CSS 变量无法跨窗传播，本阶段主题只在主窗生效；队员提出三条最小宿主中继提案（易失主题态上报 / **定向 `prototype://theme` 事件下发（队员推荐，负载仅 hue+chroma，与 V2-2 定向事件模式一致）** / 打开事件携带），未擅改 src-tauri，请裁定是否授权及选型；②`osd.header` 白名单取 name/preset/status/paused，未收预览默认的 mood/energy（心情/精力属暂停阶段）；③伙伴缺省色相由 buddyId 的 FNV 哈希稳定派生（未编辑也能看到切换过渡），或改统一默认值请定夺；④「素材首帧取色」受 `requestMaterialPixels` 仅 pet 窗限制，落在本地文件/内置形象渲染路径，素材帧像素需上述中继；⑤v2Shell 合成守卫移除 `moetheme` 标记（现为真实导出扩展名）并补「改改」发起按钮守卫，净强度不降；⑥pet 素材命令拒绝文案正则对齐宿主固定文案（原 `/main-window only/` 宿主从未实现，拒绝语义不变）。

## 前端 v2 重构 V2-2 桌面交互层（2026-10-25，领队终审：有条件通过，P1 迟到回包与 P2 测试待 V2-R 修复）

按设计门裁定完成：`tauri.conf.json` 配置声明 `bubble`（330×360）与 `menu`（680×560），初始隐藏、不抢焦点，能力文件仅事件监听、零 core:window 权限；守卫改为「标签×子命令×参数」矩阵——标签取自 Tauri 可信调用上下文、默认拒绝、`prototype_frame` 补守卫、menu 零业务派发、`open_panel` 移出菜单白名单；`prototype_window` 新增 `show_main`(仅 chat/memory/ability)/`open_bubble`/`open_menu`/`close_self`，宿主显示主窗并定向发导航事件、主窗走自己的 Hide/Open 回执切页；菜单不派发 `select_preset`，只读显示当前预设名并跳能力页；`prototype_snapshot` 与派发回执按窗口输出受限视图（Rust 返回前过滤）；气泡发送最小前置为同一次 Rust 调用内重建聊天面板（不显示不聚焦主窗、挂起确认直接拒绝、重建后会话与草稿修订不变有测试）；菜单 play 经唯一 worker 队列与主窗素材命令串行、完成后素材事件同步主窗；定位按目标显示器工作区与 DPI（含负坐标、多屏）、菜单方向打开时确定展示期稳定、透明空白首击收起；PetView 单击无动作/双击开气泡/右键与 Shift+F10 开菜单，拖动、alpha 命中掩码、素材播放零回退；BubbleView 显示当前会话最近 3 条＋「查看全部 N 条」走 show_main(chat) 并关气泡、Enter 发送/Shift+Enter 换行/Esc 关闭/组字不发/失焦先 flush、撤权清空禁用、Unknown 不重发；choice 模式（数字键直选、12 秒收起、与聊天/菜单互斥、结果绑定请求 ID 拒收迟到、夹具入口生产构建排除）；同一份草稿两个编辑入口以宿主拒绝为准、本地保留文本不自动覆盖。

证据：队员侧 vue-tsc 通过、node:test **335/335**（基线 312＋23 新增）、workspace fmt/clippy/test/build/doc 全过（**1422 项**、宿主 105＝93 既有＋12 新增）、原生冒烟 **18 实例全过 0 失败**（设计门 16 项清单全 PASS，含隐藏主窗时气泡发送主窗保持隐藏、关闭重建不变式、挂起确认拒绝、19 组越权拒绝、菜单不切预设、play 串行、撤权清场与迟到回包拒收），报告在队员任务记录 `target/native-smoke/native-smoke-2026-10-25T05-59-59-476Z.json`；四 WebView 常驻 WorkingSet 约 44 MiB（未设阈值，供基线对照）。队长在独立 worktree 复跑 fmt/clippy/宿主 105 项/前端 335 项全绿，与 V2-3 合入主工作区后组合复验 **342/342**、workspace **1422/0**、生产构建与 Rustdoc 通过、check-docs 与 diff --check 通过；组合态原生冒烟未由队长重跑（以队员实例证据为准，V2-5 全量真窗验收兜底，如实记录）。截图在队员任务记录 `target/v2-screens/v22-2026-10-25T05-59-31-078Z/`。

待领队过目：①`open_bubble` 的 `PrepareChatPanel` 打开前置——已批准「派发前置」的同机制扩展（聊天面板被关窗销毁后，气泡打开时需重建才能读到历史投影），不同意则撤除该前置；②菜单状态头暂用共享令牌默认色相，伙伴主题对象待 V2-4 接入；③pet 的 `show_pet`/`hide_pet` 前端矩阵从「允许」对齐为「本地拒绝」（宿主从未接受过，三条测试改写已注明理由）；④气泡 Unknown 解锁条件为「快照显示草稿已清空且该消息入库」，不重发任何命令；⑤既有全套原生冒烟的业务实例 1 仍卡在旧六页导航选择器（V2-1 遗留缺口；计划 V2-1 节本要求同步更新冒烟脚本选择器），已折叠进 V2-4 一并迁移后跑通全量冒烟；⑥多屏与混合 DPI、真实 IME 组字、OS 级拖动位移未验（与既往口径一致，组件级回归覆盖调用链）。

## 前端 v2 重构 V2-3 API 预设下沉（2026-10-25，领队终审：通过，导航冒烟迁移待 V2-R）

按方案 b 与领队两处修正完成：「设置 › API 预设」改为只读目录（端点、模型、Key 状态、类型、高级参数与绑定伙伴，零输入控件、零 IPC，页面注明「连接修改暂在伙伴能力页」）；「伙伴 › 能力」承载预设绑定选择＋该伙伴外传许可＋端点/模型/人设/Key 原子表单，保存仍是单次 `configure_model` 提交、无伪事务；人设留在能力页表单内，档案页只读展示并附「在能力页修改」跳转；能力页↔设置页共用 presets 面板跳过 Hide/Open 的做法保留。新增 `src/core/presetCatalog.ts` 纯投影与 `tests/v2Presets.test.cjs` 7 项回归，含领队指定三项：换预设后外传许可失效、Key 字段不回显（夹带 apiKey 的快照整份拒绝、提交 `apiKey: null`）、多伙伴绑定展示。证据：队员侧 vue-tsc 通过、node:test **319/319**（基线 312＋7）、构建通过；队长合入组合复验 **342/342**。四张规定截图在队员任务记录 `target/v2-screens/2026-10-25T02-50-17-859Z/`，能力页与设置页目检 8 张在 `target/v2-screens-v23/2026-10-25T02-50-19-708Z/`（程序化核对：设置页输入控件 0 个、两尺寸无横向溢出）。待领队过目：类型与高级参数本轮只读展示（`configure_model` 不接收，可编辑待 (a) 命令拆分另案）；非活动预设的 Key 状态与非活动伙伴的绑定是本次进程观察值（宿主仅返回活动伙伴字段，界面已标注）；显式换预设会放弃旧连接的未保存编辑（人设草稿保留），提示已写明。

## 领队审核：V2-0/V2-1 交付与 V2-2/V2-3 设计门（2026-10-25）

领队在主工作区独立复跑：`vue-tsc` 通过，`node:test` 307/307，生产构建通过，`check-docs` 与 `git diff --check` 通过。交付说明里引用的截图不在主工作区，领队用 `apps/moe-buddy-tauri/scripts/v2-screens.mjs` 重新生成了 debug 宿主的 960×720 与 1440×900 浅深色对话页截图（`target/v2-screens/`，未入库）。原生冒烟与 Rust 全链门本轮未运行。

**V2-0：通过。** 抽查确认零行为拆分：`main-view.css` 与 `base.css` 无硬编码色值，测试改动只是页面 ID 改名与读取位置迁移，断言没有削弱。

**V2-1：有条件通过，以下问题须在进入 V2-2 实现前修复。**
- P2：960×720 下顶栏溢出，标题被截成「对..」，状态胶囊折成两行。按方案，顶栏只保留外传胶囊和在途胶囊；「状态：就绪」「宠物播放中」移到上下文侧栏的伙伴状态行。
- P2：对话页仍保留旧的页头（「聊聊今天」、关闭聊天、伙伴下拉）和页内会话栏，960 宽下变成四栏，消息区过窄，伙伴下拉也和左轨重复。按预览，会话列表移进上下文侧栏，去掉页头和伙伴下拉；关闭聊天收进窗口按钮或会话操作，原有确认语义不变。
- P3：REVIEW 中 V2-0/V2-1 的状态是施工方自标「已验收」，以后应写「队长自验，待领队审核」，状态由领队裁定后再改。
- 认可：能力页与设置·API 预设共用 presets 面板时跳过 Hide/Open（`apps/moe-buddy-tauri/src/app/composables/useNavigation.ts`），可以避免丢失原子表单草稿，保留这个做法。

**V2-3 设计门：批准 (b)，附两项修正。**
- 当前过渡形态和 (b) 方向相反：编辑在设置页，能力页只读。实施时要反过来，「设置 › API 预设」只读，端点、模型、Key、外传许可的编辑放在「伙伴 › 能力」。
- 人设暂不移到档案页编辑。档案页的面板对应为 null，从能力页切到档案页会 Hide presets 面板并丢弃同一张原子表单的草稿，等于把一个事务拆到两页。档案页只读展示人设，附「在能力页修改」入口；人设独立编辑等 (a) 拆分命令后再做。

**V2-2 设计门：批准总体方案，附以下裁定。** 采纳的部分：配置声明并初始隐藏的 `bubble`/`menu` 两个窗口、透明 WebView 菜单、选项气泡作为 `bubble` 的 `choice` 模式、复用现有托盘，以及 Codex 咨询意见中的快照按窗口收窄（在 Rust 返回数据前完成过滤）、守卫标签只取自可信调用上下文、`prototype_frame` 补守卫、窗口就绪后补取首次打开状态。另有以下改动：
- **菜单不得派发 `open_panel`。** 主窗的 `activePanel` 和当前页只靠主窗自己的回执推进；菜单直接开面板会让宿主与主窗状态失配。改为新增窗口子命令 `show_main`，参数是页面 ID（只限 `memory`、`ability`、`chat`），宿主显示主窗并定向发出导航事件，由主窗走自己的 Hide/Open 回执流程。
- **菜单本阶段不派发 `select_preset`。** `deliver_presets` 要求 presets 面板已打开（`crates/moe-chat-app/src/app.rs` 中的 `handle_of(PanelKind::Presets)`），面板没开时一定以 `panel_not_open` 失败；而宿主代开面板又会和主窗的模型表单草稿冲突。菜单的「切换预设」只显示当前预设名，点击后走 `show_main(ability)`。
- **菜单 `play` 须与主窗素材命令串行。** 宿主保证同一时刻只有一个素材命令在途；菜单发起的命令通过素材事件让主窗的 MaterialPanel 同步状态，不能让主窗留下一个永远没有回执的在途态。要补这一项的回归。
- **主窗隐藏后气泡仍可发送：批准最小前置，附验收条件。** 关闭主窗走的是 `Action::Close(PanelKind::Chat)`，聊天面板实例会被销毁，所以不是简单的「可见性」问题。宿主在气泡派发前，于同一次 Rust 调用里重开聊天面板，不显示、不聚焦主窗，再执行 guarded 命令。须证明：重开不改变活动会话、不重置草稿修订、不触发关闭确认；有关闭或退出确认挂起时，气泡派发直接拒绝；之后主窗再打开时，状态和气泡一致。
- **同一份草稿的两个编辑入口。** 气泡打开时从快照取草稿；如果主窗当前正停在对话页，打开气泡时先 flush 主窗草稿。修订冲突以宿主拒绝为准，本地保留文本并提示，不自动覆盖、不重发。

裁定后，V2-1 的修复和 V2-2、V2-3 的实现可以开工。V2-2 的原生冒烟按设计门附录的清单全部必跑，另加上述三项新增约束的回归。

## V2-3 设计门提案（2026-10-25，领队已批准方案 b，附两处修正）

按[前端 v2 重构施工方案](AGENT-MEMORY-PLAN.md#前端-v2-重构施工方案2026-10-25待施工) V2-3 的设计门要求，**建议选 (b) 不改宿主**：本轮不新增预设 CRUD 命令、不拆分 `configure_model`，「设置 › API 预设」只读展示端点、模型、Key（不回显明文）、类型与高级参数，并列出绑定该预设的伙伴；编辑仍在「伙伴 › 能力」页用既有 `configure_model` 原子命令完成，界面写清「连接修改暂在伙伴能力页」；档案页只读展示人设并附「在能力页修改」入口——领队修正：人设与连接同属一个提交命令，暂不移档案页编辑，等 (a) 拆分命令后再做。依据是计划中领队既有倾向（先走 (b) 交付外观，(a) 的命令拆分另案评审）。领队 2026-10-25 已批准 (b) 并附两处修正（详见上方「领队审核」节）：「设置 › API 预设」只读展示，端点、模型、Key、外传许可的编辑放在「伙伴 › 能力」页（与 V2-1 过渡形态相反，实施时对调）；人设留在能力页、档案页只读加跳转入口。无论形态如何，修改端点或模型后外传许可失效、配置 Key 不等于允许外传、Key 不回显三条不变。验收新增「换预设后许可失效」「Key 字段不回显」「多伙伴绑定展示」回归，模型配置既有回归全部迁移通过。

## 前端 v2 重构 V2-1 主窗新外壳（2026-10-25，领队终审：通过，两项 P2 已复核修复）

按[前端 v2 重构施工方案](AGENT-MEMORY-PLAN.md#前端-v2-重构施工方案2026-10-25待施工)落地 v2 外壳：左轨（伙伴切换/新建、资源库/工作台/设置/诊断入口）、上下文侧栏、顶栏（标题、外传状态胶囊、命令面板入口、窗口按钮），五作用域十五页换新 ID（`data-page`/`data-page-view` 同步，冒烟脚本选择器同步更新）；命令面板 Ctrl K 与 Ctrl B 收侧栏为纯前端行为，导航仍走既有 Hide/Open 回执，撤权、草稿保护、管理稿离开确认语义保留；原「伙伴」页职能拆入左轨与档案页，原模型页拆入能力页与设置·API 预设（过渡形态）；未开放分区统一 EmptyState「尚未开放」且无合成数据；base.css 旧色值全部改引 `tokens.css` 令牌，`data-theme` 深浅色挂 `html` 默认跟随系统、不落盘；窄窗收上下文栏、保留左轨。V2-0 遗留的 composables 补拆完成：useSnapshot/useDrafts/useNavigation/useBuddyRegistry/useSessionChat/useModelConfig/useMemoryPanel/useCommandLock 及共享 kernel 落位 `src/app/composables/`，MainView 由 3769 行降至 **1474 行**（≤1500），四条读 MainView 源码的 VM 探针回归改经 `tests/mainViewHarness.cjs` 真实装载器执行，断言原样保留。施工与测试由队员完成，队长在独立 worktree 复跑并合入主工作区复验：vue-tsc 通过、node:test **307/307**（基线 301，新增 6 项：注册表契约、作用域切换、新建成功进档案、命令面板键盘、空态不含合成数据、深浅色与侧栏折叠）、生产构建通过、check-docs 通过；四张 960×720/1440×900 浅深色截图（真实 WebView2）在队员任务记录 `target/v2-screens/2026-10-24T20-09-06-961Z/`。原生冒烟与 Rust 全链门未运行（本阶段不涉 src-tauri，按方案非必跑，如实记录）；能力页外传许可只读展示、能力页与设置·API 预设共用 presets 面板零 IPC、档案页人设只读等过渡形态待 V2-3 归位。

领队 2026-10-25 裁定有条件通过，进入 V2-2 前须修复两项 P2：①960×720 下顶栏溢出（标题截断、胶囊折行），顶栏只保留外传与在途两个胶囊，「状态：就绪」「宠物播放中」移到上下文侧栏的伙伴状态行；②对话页仍保留旧页头（聊聊今天、关闭聊天、伙伴下拉）与页内会话栏，960 宽变成四栏、消息区过窄，须按预览把会话列表移进上下文侧栏、去掉页头与伙伴下拉，关闭聊天收进窗口按钮或会话操作且确认语义不变。修复后由领队复核；本节状态从施工方自标的「已验收」降为「有条件通过」，今后阶段状态一律由领队裁定后落定。

两项 P2 已于同日修复（队长自验，待领队复核）：顶栏只保留在途与外传两个胶囊、「关闭聊天」收进窗口按钮（禁用与确认语义沿用原页头）、其余状态并入上下文侧栏伙伴状态行；对话页旧页头与页内会话栏移除，会话列表迁入上下文侧栏（新建/切换/归档可达、当前会话高亮、目录修订与归档标记如实展示），宽屏断点由 225px 会话栏等价改为 264px 上下文侧栏。队长在独立 worktree 复跑并合入主工作区复验：vue-tsc 通过、node:test **312/312**（基线 307，新增 v2ChatShell 5 项：顶栏胶囊契约、关闭聊天归位、旧页头退场、侧栏会话列表契约与行为）、生产构建通过；960×720 与 1440×900 浅深色截图在队员任务记录 `target/v2-screens/2026-10-25T02-36-37-417Z/`，目检 960 下标题完整、顶栏无折行、消息区整宽。队员报告的四个实现取舍（撤权态并入侧栏状态行、关闭聊天置于窗口按钮、归档入口在会话列表底部、≤1100px 收起命令面板按钮文字）一并待领队过目。

## 前端 v2 重构 V2-0 拆分与令牌（2026-10-25，队长自验，领队裁定通过）

按[前端 v2 重构施工方案](AGENT-MEMORY-PLAN.md#前端-v2-重构施工方案2026-10-25待施工)完成零行为拆分：MainView.vue 由 6638 行降至 3769 行，六页模板原样迁入 `src/app/pages/`（页面 ID 与行为不变），外壳组件迁入 `src/app/shell/`（AppShell/CompanionRail/ContextSidebar/TopBar），诊断日志台吸附逻辑拆出 `composables/useDiagnosticsFeed`，原 scoped 样式整体加 `.main-view` 前缀迁至 `src/app/main-view.css`（301 条规则经脚本比对声明逐字等价、顺序不变）；新建 `src/styles/tokens.css` 逐字照搬 v2 预览令牌并在 `main.ts` 先于 base.css 引入，六个同名旧值按源顺序后置覆盖、深色块因 `data-theme` 未启用不匹配，渲染零变化。读取 MainView `<script setup>` 源码的既有回归等价迁移到新位置，断言零削弱。施工与测试由队员完成，队长在独立 worktree 复跑并合入主工作区复验：vue-tsc 通过、node:test 301/301（与迁移前持平）、生产构建通过；抽查确认令牌逐字来自预览、改动仅限 apps/moe-buddy-tauri 的 src 与 tests 目录、零触碰 docs/core/src-tauri。MainView 超 1500 行的 composables 补拆转为 V2-1 硬性义务（已在 V2-1 完成）；深色截图因 `data-theme` 当时未在生产存在而如实未提供；原生冒烟本轮未重跑（不涉 src-tauri）。

## V2-2 设计门草案（2026-10-25，领队已批准，附三处收紧）

> 状态（2026-10-25）：领队已批准总体方案——采纳文末 Codex 队长咨询意见的全部安全修订，并另加三处收紧（菜单不得派发 open_panel，改为新增 show_main(页面) 窗口子命令、由主窗走自己的 Hide/Open 回执；菜单本阶段不派发 select_preset，只显示当前预设名并跳能力页；主窗隐藏后气泡发送批准最小前置，但须在同一次 Rust 调用内重建聊天面板并满足领队验收条件）与两条补充（菜单 play 与主窗素材命令串行排队；草稿修订冲突以宿主拒绝为准、本地保留文本不自动覆盖）。完整裁定以顶部「领队审核」节为准，施工按草案＋咨询修订＋领队裁定合并执行。原生行为仍须实际冒烟验收，不以类型检查与构建通过替代。

> 依据：[现行计划](AGENT-MEMORY-PLAN.md) 的「范围与硬边界」与「V2-2 桌面交互层」（`docs/AGENT-MEMORY-PLAN.md:19`、`docs/AGENT-MEMORY-PLAN.md:70`、`docs/AGENT-MEMORY-PLAN.md:78`）。视觉与交互基准为 [v2 交互预览](../apps/moe-buddy-tauri/design/ui-refactor-preview-v2.html)，关键桌面交互在 `apps/moe-buddy-tauri/design/ui-refactor-preview-v2.html:353`、`:1154`、`:1162`、`:1183`、`:1275`。
>
> 本草案只读现有代码，未改动 `apps/` 下任何文件，未新增依赖，未 commit/push。文中「已有」均来自当前工作区源码并附仓库相对路径与行号；「拟新增」均为待领队批准后才写 Rust 的改动。工作区 `apps/` 下可能存在的 V2-1 未完成改动与本单无关，本草案不据此改代码，只按当前已落地源码盘点。

### 1. 现状盘点

#### 1.1 `src-tauri/src` 文件与职责

| 文件 | 现状 |
| --- | --- |
| `apps/moe-buddy-tauri/src-tauri/src/main.rs` | 仅声明模块并调用 `prototype::run()`（`apps/moe-buddy-tauri/src-tauri/src/main.rs:3`、`:10`）；release 失败时弹启动失败对话框（`:11`）。 |
| `apps/moe-buddy-tauri/src-tauri/src/startup.rs` | 只解析便携数据根与 WebView 数据目录，不创建窗口（`apps/moe-buddy-tauri/src-tauri/src/startup.rs:10`、`:31`）；启动失败 MessageBox 在 `:55`。 |
| `apps/moe-buddy-tauri/src-tauri/src/contract.rs` | IPC DTO 与共享契约。`Snapshot` 含伙伴、会话、聊天、管理稿、预设、记忆、诊断、模型设置等字段（`apps/moe-buddy-tauri/src-tauri/src/contract.rs:3`）；`DispatchResult` 同时携带快照与失败（`:197`）；素材描述符从共享夹具读取（`:252`）。 |
| `apps/moe-buddy-tauri/src-tauri/src/hit_mask.rs` | Windows 专用 alpha 命中区域与鼠标穿透，写死只操作 `pet` 窗口（`apps/moe-buddy-tauri/src-tauri/src/hit_mask.rs:112`、`:124`、`:197`、`:223`）。 |
| `apps/moe-buddy-tauri/src-tauri/src/material.rs` | 素材包、解码、路径、播放器与宿主模块（`apps/moe-buddy-tauri/src-tauri/src/material.rs:6`）。 |
| `apps/moe-buddy-tauri/src-tauri/src/prototype.rs` | 唯一宿主编排：窗口端口、业务 worker、24 个业务子命令、7 个窗口子命令、9 个 invoke、托盘、退出链。入口与装配见 `apps/moe-buddy-tauri/src-tauri/src/prototype.rs:5424`、`:5488`。 |

#### 1.2 现有窗口创建方式与标签

- 窗口只在 `apps/moe-buddy-tauri/src-tauri/tauri.conf.json:14` 的 `windows` 数组声明，共两个：`main`（960×720、有边框、可缩放，`:15`）与 `pet`（320×320、无边框、透明、置顶、跳过任务栏、无阴影，`:16`）；当前没有 `bubble`、`menu` 或其他运行时窗口。
- 便携模式把配置窗口的 `create` 置为 false，再逐个用 `WebviewWindowBuilder::from_config` 带绝对 WebView 数据目录重建（`apps/moe-buddy-tauri/src-tauri/src/prototype.rs:5470`、`:5471`、`:5501`）。这是本草案选择「配置声明 + 初始隐藏」而非运行时懒创建的主要理由。
- 窗口标签在宿主侧写死为 `main`/`pet`，业务派发只认 `main`（`apps/moe-buddy-tauri/src-tauri/src/prototype.rs:5193`）。快照事件只发 `main`（`:890`），帧与素材事件发 `main` 和 `pet`（`:903`、`:914`）。
- 能力文件 `apps/moe-buddy-tauri/src-tauri/capabilities/prototype.json:5` 只把 `main`/`pet` 列入，权限仅事件监听/取消监听（`:6`）。
- 关窗事件统一 `prevent_close`，`pet` 直接隐藏，`main` 提交既有 `CloseChat` 退出意图（`apps/moe-buddy-tauri/src-tauri/src/prototype.rs:5613`）。新增窗口若不补分支，Alt+F4 会被吞掉且无动作。
- 应用退出由 `RunEvent::ExitRequested` 先阻止，等 worker 自己请求退出（`apps/moe-buddy-tauri/src-tauri/src/prototype.rs:5646`）。

#### 1.3 已注册 invoke 命令全集（9 条）

| invoke 命令 | 注册行 | 现有窗口守卫 |
| --- | --- | --- |
| `prototype_snapshot` | `apps/moe-buddy-tauri/src-tauri/src/prototype.rs:5489` | 非 `main` 只返回固定 `command_source` 失败（`:4773`、`:4793`）。 |
| `prototype_dispatch` | `:5490` | 非 `main` 一律拒绝（`:4826`）。 |
| `prototype_management_draft_state` | `:5491` | 非 `main` 拒绝（`:4907`）。 |
| `prototype_window` | `:5492` | 逐窗口子命令匹配；`show_chat` 允许 `main`/`pet`，其余见 1.4（`:4938`、`:4967`、`:4978`、`:4981`）。 |
| `prototype_set_hit_mask` | `:5493` | 仅 `pet`（`:5005`）。 |
| `prototype_frame` | `:5494` | **当前没有窗口校验**（`:5109`）；新增窗口前必须补 `main`/`pet` 守卫，否则新标签也能读帧状态。 |
| `prototype_material_state` | `:5495` | 仅 `main`/`pet`（`:5036`）。 |
| `prototype_material_command` | `:5496` | 仅 `main`（`:5057`）。 |
| `prototype_material_pixels` | `:5497` | 仅 `pet`（`:5084`）。 |

注册清单本身在 `apps/moe-buddy-tauri/src-tauri/src/prototype.rs:5488`，共 9 个名称，没有其他 invoke。

#### 1.4 业务子命令与窗口子命令

- `ChatCommand` 共 24 个（`apps/moe-buddy-tauri/src-tauri/src/prototype.rs:52`），与共享契约 `apps/moe-buddy-tauri/src/core/contract-fixture.json:226` 的 `dispatchCommands` 逐项一致：`create_buddy`、`switch_buddy`、`rename_buddy`、`new_session`、`switch_session`、`archive_session`、`set_draft`、`send`、`hide_chat`、`close_chat`、`confirm_close`、`confirm_management_discard`、`cancel_management_exit`、`revoke`、`open_panel`、`hide_panel`、`configure_model`、`select_preset`、`remember`、`search_memories`、`update_memory`、`delete_memory`、`refresh_memories`、`refresh_diagnostics`。
- 窗口命令共 7 个字符串：`show_chat`、`hide_chat`、`show_pet`、`hide_pet`、`toggle_pause`、`start_dragging`、`quit`（`apps/moe-buddy-tauri/src-tauri/src/prototype.rs:4937`；前端镜像见 `apps/moe-buddy-tauri/src/core/protocol.ts:21`）。
- **盘点计数：9 个 invoke 入口 + 24 个业务子命令 + 7 个窗口子命令 = 40 个可调用名称。** 其中 31 个是 2 个 invoke 入口的子命令，不新增 invoke 名称。

#### 1.5 前端窗口与调用现状

- 前端按窗口标签分流，只识别 `main`/`pet`；其他标签统一落到「未识别的窗口」提示（`apps/moe-buddy-tauri/src/core/windowLabel.ts:1`、`apps/moe-buddy-tauri/src/main.ts:33`、`:50`）。
- `currentWindowLabel()` 读 Tauri 当前窗口标签（`apps/moe-buddy-tauri/src/platform/tauri.ts:51`）；`requestSnapshot()` 与 `dispatchPrototype()` 在适配层先断言只允许 `main`（`:82`、`:97`、`:171`）。
- `invokeWindowCommand()` 先按标签检查窗口命令，再发 `prototype_window`（`apps/moe-buddy-tauri/src/platform/tauri.ts:151`）；前端允许矩阵在 `apps/moe-buddy-tauri/src/core/protocol.ts:322`。
- 读派发源、命中掩码、素材状态、素材命令、像素读取各有独立守卫（`apps/moe-buddy-tauri/src/platform/tauri.ts:171`、`:181`、`:218`、`:236`、`:265`）。
- `PetView.vue` 当前单击即 `show_chat`：`pointerup` 在未拖动时打开主窗聊天（`apps/moe-buddy-tauri/src/app/PetView.vue:432`、`:382`）；键盘 Enter/空格同样打开聊天（`:446`）；模板与 aria 文案也写的是「点击打开聊天」（`:490`、`:496`）。模板事件只绑了 `pointerdown`/`pointermove`/`pointerup`/`pointercancel`/`keydown`（`:497`），**没有** `dblclick` 或 `contextmenu` 绑定，右键也未禁用 WebView 默认菜单。
- 拖动沿用 4px 阈值 + 原生 `start_dragging`（`apps/moe-buddy-tauri/src/app/PetView.vue:390`、`:417`）；命中掩码生成与安装在同文件 `:186`、`:303`。
- 主窗读快照走事件订阅与显式重读（`apps/moe-buddy-tauri/src/app/MainView.vue:3301`、`:3326`）；草稿与发送分别走 `setDraftCommand` 与 `sendCommand`（`apps/moe-buddy-tauri/src/app/MainView.vue:856`、`:1526`）。
- 撤权是单调锁存：一旦锁存，非 `revoked` 的迟到回包不再进入展示排序（`apps/moe-buddy-tauri/src/app/MainView.vue:171`、`:701`、`:1317`）；Unknown 也由同一命令锁保守处理（`:745`）。
- 草稿同步队列提供 `flushLatest`/`isSynced`，关闭与退出前要求同步完成（`apps/moe-buddy-tauri/src/core/draftSync.ts:76`、`:91`；主窗退出 `apps/moe-buddy-tauri/src/app/MainView.vue:1758`、`:1786`）。
- 关键业务限制：`SetDraftGuarded`/`SendGuarded` 要求聊天面板当前可见，否则 `panel_not_open`/不可见拒绝（`crates/moe-chat-app/src/app.rs:1275`、`:1292`、`:1586`）。这意味着主窗隐藏后气泡若直接用既有 `set_draft`/`send` 会失败，第 5 节给出最小处理建议。

### 2. 新窗口清单与定位

| 窗口标签 | 归属与生命周期 | 建议初始属性 | 定位与尺寸 |
| --- | --- | --- | --- |
| `bubble` | 独立窗口；随应用常驻但初始隐藏，`show`/`hide` 不销毁；承载快捷聊天气泡。 | 逻辑尺寸 330×360；`transparent: true`、`decorations: false`、`alwaysOnTop: true`、`skipTaskbar: true`、`shadow: false`、`resizable: false`、`visible: false`、`dragDropEnabled: false`。 | 宿主定位在宠物窗上方 14px 居中；顶部空间不足翻到宠物下方；左右各留至少 10px（预览算法 `apps/moe-buddy-tauri/design/ui-refactor-preview-v2.html:1154`）。 |
| `menu` | 独立窗口；常驻隐藏；承载右键菜单与级联子菜单。 | 内容画布 680×560 逻辑像素，按当前显示器工作区收窄；透明、无边框、置顶、跳过任务栏、无阴影、不可缩放、初始隐藏。 | 右键时以鼠标位置为锚点；键盘 Shift+F10 以宠物窗右上角为锚点（预览 `apps/moe-buddy-tauri/design/ui-refactor-preview-v2.html:1151`）。右侧剩余宽度不足两级菜单时整体向左展开，之后方向固定；垂直钳制到工作区。 |
| `choice` | **不新增标签**；作为 `bubble` 的 `choice` 模式复用同一窗口；仅开发构建可由夹具进入。 | 复用 `bubble` 窗口属性；逻辑尺寸建议 248×320（预览 `apps/moe-buddy-tauri/design/ui-refactor-preview-v2.html:390`、`:1293`）。 | 与气泡同一套宠物旁定位；与气泡、菜单互斥。 |

理由：

- **气泡不复用 `pet` 窗口。** `pet` 是 320×320（`apps/moe-buddy-tauri/src-tauri/tauri.conf.json:16`）、命中区域被 alpha 轮廓裁成猫身（`apps/moe-buddy-tauri/src-tauri/src/hit_mask.rs:112`、`apps/moe-buddy-tauri/src-tauri/src/prototype.rs:4996`），气泡必须能超出宠物边界且整块可点击；复用会把输入框和列表裁进猫身，并与拖动、掩码刷新相互干扰。
- **菜单独立于气泡。** 气泡打开时输入框持有焦点；菜单一旦抢焦点，气泡按「失焦即收起」会立刻消失，两者无法同时完成「菜单选动作」再回到气泡。独立 `menu` 还便于把键盘焦点、级联展开和固定画布尺寸分开测试；互斥由宿主在 `open_menu`/`open_bubble` 时收起另一个窗口保证。
- **选项气泡复用 `bubble` 而不是第三个标签。** 方案明确它本阶段只做组件与交互、生产不暴露入口；独立标签会要求能力文件与 `main.ts` 分支在 release 中永久存在却没有触发路径。用 `bubble` 的 `choice` 模态可在开发夹具里验证，生产构建不渲染进入入口即可。若领队要求「窗口级隔离」，再改为独立 `choice` 标签，需补第 3 节一份能力文件。
- **配置声明而非运行时创建。** 把 `bubble`/`menu` 写进 `apps/moe-buddy-tauri/src-tauri/tauri.conf.json:14` 并设 `visible:false`，可直接复用现有便携窗口重建逻辑（`apps/moe-buddy-tauri/src-tauri/src/prototype.rs:5471`），无需第二套 `data_directory` 处理。代价是启动时多两个隐藏 WebView；若领队更看重启动内存，备选是运行时 `WebviewWindowBuilder` 懒创建，但必须复制便携 profile 逻辑并补创建失败路径，本草案不推荐。

### 3. 能力 JSON 与 IPC 白名单

先说明边界：在本工程当前配置下，Tauri capability 只约束 core/plugin 权限；本工程的 9 个自有 invoke 命令靠 Rust 内 `window.label()` 复验（例如 `apps/moe-buddy-tauri/src-tauri/src/prototype.rs:4773`、`:4907`、`:5005`、`:5057`、`:5193`），没有为自有命令配置 Tauri 权限。因此下面的 JSON 只授予事件监听，真正的「IPC 白名单」必须同时落到 Rust 的标签与子命令复验。

`bubble` 的能力草案（拟新增能力文件 `v2-2-bubble.json`）：

```json
{
  "$schema": "../gen/schemas/desktop-schema.json",
  "identifier": "v2-2-bubble",
  "description": "V2-2 快捷聊天气泡：只监听宿主事件，不授予窗口、文件、网络或对话框权限",
  "windows": ["bubble"],
  "permissions": ["core:event:allow-listen", "core:event:allow-unlisten"]
}
```

`menu` 的能力草案（拟新增能力文件 `v2-2-menu.json`）：

```json
{
  "$schema": "../gen/schemas/desktop-schema.json",
  "identifier": "v2-2-menu",
  "description": "V2-2 右键菜单：只监听宿主事件，不授予窗口、文件、网络或对话框权限",
  "windows": ["menu"],
  "permissions": ["core:event:allow-listen", "core:event:allow-unlisten"]
}
```

窗口操作白名单：两个新窗口都**不授予任何 `core:window:*`**。显示、隐藏、定位、尺寸、焦点全部由宿主在 `prototype_window` 分支里执行；前端不直接调用 `setPosition`/`setSize`/`setAlwaysOnTop`，因此不存在新窗口自行移出工作区、改置顶或改尺寸的能力。现有 `main`/`pet` 能力文件不动；CSP 也不放宽（`apps/moe-buddy-tauri/src-tauri/tauri.conf.json:11`），新窗口与主窗加载同一份本地前端（`:6`），无远程内容。

IPC 白名单（Rust 侧必须逐条复验）：

| 标签 | 允许 | 明确拒绝 |
| --- | --- | --- |
| `bubble` | `prototype_snapshot`（只读）；`prototype_dispatch` 仅 `set_draft`、`send`；`prototype_window` 仅 `show_chat`、`close_self`。 | 其余全部，包括 `open_panel`、`hide_panel`、`configure_model`、`select_preset`、`revoke`、会话/伙伴生命周期、`prototype_management_draft_state`、`prototype_set_hit_mask`、`prototype_frame`、`prototype_material_state`、`prototype_material_command`、`prototype_material_pixels`。 |
| `menu` | `prototype_snapshot`；`prototype_dispatch` 仅 `open_panel`（只允许 `memory`/`presets`）与 `select_preset`；`prototype_window` 仅 `show_chat`、`hide_pet`、`toggle_pause`、`quit`、`close_self`、`open_bubble`；`prototype_material_state`（只读）；`prototype_material_command` 仅 `play`。 | 其余全部，包括 `load`/`unload`/`builtin`/`stop`/`pause`/`resume` 素材命令、所有会话、伙伴、记忆、诊断、撤权、模型配置、管理稿、命中掩码、像素读取与帧读取。 |

Rust 侧需要的新增复验（均为待批改动）：

- `dispatch_source_allowed`（`apps/moe-buddy-tauri/src-tauri/src/prototype.rs:5193`）改为按窗口与命令的矩阵；`prototype_snapshot` 的非 `main` 响应分支（`:4793`）允许 `bubble`/`menu`。
- `prototype_dispatch`（`:4819`）不再只认 `main`，而是先按 label 白名单校验 `ChatCommand` 种类，再入既有队列；业务层 `SetDraftGuarded`/`SendGuarded` 不动（`:1971`、`:1983`）。
- `prototype_window`（`:4927`）增加 `open_bubble`、`open_menu`、`close_self` 三个字符串，并按表扩展既有分支；`quit` 从 `menu` 调用时由宿主从最新快照取伙伴上下文，参考托盘同款取法（`:5383`），不信任 WebView 自报上下文。
- `prototype_frame`（`:5109`）补 `main`/`pet` 守卫；`prototype_material_state`（`:5031`）允许 `menu`；`prototype_material_command`（`:5050`）允许 `menu` 但只放行 `play`，暂停/继续走既有 `toggle_pause`。
- `TauriPort::emit_snapshot`（`:890`）把同一快照事件复制给 `bubble`/`menu`；`on_window_event`（`:5613`）为 `bubble`/`menu` 增加「关闭即隐藏」分支。
- `prototype_set_hit_mask`（`:4996`）与 `prototype_material_pixels`（`:5078`）保持只认 `pet`，新窗口不得复用。
- 前端适配层同步：`dispatchSourceAllowed`（`apps/moe-buddy-tauri/src/core/protocol.ts:301`）从 main-only 改为按标签与命令判断；`requestSnapshot`/`dispatchPrototype` 的断言（`apps/moe-buddy-tauri/src/platform/tauri.ts:82`、`:97`）按同一矩阵放行；`windowCommandAllowed`（`apps/moe-buddy-tauri/src/core/protocol.ts:322`）新增 `open_bubble`/`open_menu`/`close_self`；`windowLabel.ts`（`apps/moe-buddy-tauri/src/core/windowLabel.ts:1`）与 `main.ts`（`apps/moe-buddy-tauri/src/main.ts:33`）增加 `bubble`/`menu` 分支，否则新窗口会落到「未识别的窗口」。

### 4. 命令白名单表

#### 4.1 现有 9 个 invoke 命令的逐条结论

现有守卫行号见 1.3；下表标注的是本草案建议的最终可达性，标「部分可达」的命令必须在 Rust 端补子命令种类复验。

| 命令 | 气泡 | 菜单 | 说明 |
| --- | --- | --- | --- |
| `prototype_snapshot` | 可达 | 可达 | 同一快照 DTO，只作只读展示；气泡只取当前会话、草稿修订、`revoked`、通知与预设名，不展示记忆/诊断正文。 |
| `prototype_dispatch` | 部分可达 | 部分可达 | 气泡仅 `set_draft`/`send`；菜单仅 `open_panel`（`memory`、`presets`）与 `select_preset`。 |
| `prototype_management_draft_state` | 不可达 | 不可达 | 管理稿只属于主窗。 |
| `prototype_window` | 部分可达 | 部分可达 | 气泡 `show_chat`/`close_self`；菜单 `show_chat`/`hide_pet`/`toggle_pause`/`quit`/`close_self`/`open_bubble`。 |
| `prototype_set_hit_mask` | 不可达 | 不可达 | 仅宠物窗（`apps/moe-buddy-tauri/src-tauri/src/prototype.rs:5005`）。 |
| `prototype_frame` | 不可达 | 不可达 | 本草案要求补 `main`/`pet` 守卫（`:5109`）。 |
| `prototype_material_state` | 不可达 | 可达 | 菜单只读动作列表与当前动作；气泡不显示素材。 |
| `prototype_material_command` | 不可达 | 部分可达 | 菜单只允许 `play` 选择动作；暂停/继续走既有 `toggle_pause`；`load`/`unload`/`builtin`/`stop` 保持仅主窗。 |
| `prototype_material_pixels` | 不可达 | 不可达 | 仅宠物窗（`:5084`）。 |

#### 4.2 现有 24 个 dispatch 子命令

| 子命令（按用途分组） | 气泡 | 菜单 |
| --- | --- | --- |
| `create_buddy`、`switch_buddy`、`rename_buddy` | 不可达 | 不可达 |
| `new_session`、`switch_session`、`archive_session` | 不可达 | 不可达 |
| `set_draft` | 可达 | 不可达 |
| `send` | 可达 | 不可达 |
| `hide_chat`、`close_chat` | 不可达 | 不可达 |
| `confirm_close`、`confirm_management_discard`、`cancel_management_exit` | 不可达 | 不可达 |
| `revoke` | 不可达 | 不可达 |
| `open_panel` | 不可达 | 部分可达（仅 `memory`、`presets`） |
| `hide_panel` | 不可达 | 不可达 |
| `configure_model` | 不可达 | 不可达 |
| `select_preset` | 不可达 | 可达 |
| `remember`、`search_memories`、`update_memory`、`delete_memory`、`refresh_memories` | 不可达 | 不可达 |
| `refresh_diagnostics` | 不可达 | 不可达 |

#### 4.3 窗口子命令（7 条已有 + 3 条拟新增）

| 子命令 | 气泡 | 菜单 | 主窗 | 宠物窗 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `show_chat` | 可达 | 可达 | 可达 | 可达 | 从气泡/菜单触发时，宿主显示主窗后收起发起浮窗。 |
| `hide_chat` | 不可达 | 不可达 | 可达 | 不可达 | 保持仅主窗。 |
| `show_pet` | 不可达 | 不可达 | 可达 | 不可达 | 保持现状。 |
| `hide_pet` | 不可达 | 可达 | 可达 | 不可达 | 菜单「隐藏这只伙伴」。 |
| `toggle_pause` | 不可达 | 可达 | 可达 | 可达 | 菜单「暂停/继续」。 |
| `start_dragging` | 不可达 | 不可达 | 不可达 | 可达 | 不改变宠物拖动。 |
| `quit` | 不可达 | 可达 | 可达 | 不可达 | 菜单退出走既有退出确认；宿主取最新快照上下文。 |
| `open_bubble`（拟新增） | 不可达 | 可达 | 不可达 | 可达 | 双击、宠物 Enter、菜单「和我聊天」。 |
| `open_menu`（拟新增） | 不可达 | 不可达 | 不可达 | 可达 | 右键或 Shift+F10；宿主收起气泡后显示菜单。 |
| `close_self`（拟新增） | 可达 | 可达 | 不可达 | 不可达 | 只隐藏调用者自己的窗口，不销毁。 |

结论：**不新增 invoke 名称、不新增 dispatch 子命令**；只给 `prototype_window` 增加 3 个字符串，并新增宿主事件 `prototype://bubble`（携带 `mode: chat/choice`）与 `prototype://menu`（携带 `dir: left/right` 与可用高度）用于打开时的初始参数。事件只由宿主发往对应窗口，不携带路径、凭据或业务正文。

### 5. 焦点与关闭语义

| 事件 | 主窗 `main` | 宠物窗 `pet` | 气泡 `bubble` | 菜单 `menu` |
| --- | --- | --- | --- | --- |
| 打开 | 托盘/菜单/气泡的 `show_chat`，或既有启动可见 | 启动即可见；不因气泡/菜单打开而隐藏 | 宠物双击、宠物 Enter、菜单「和我聊天」；打开即聚焦输入框 | 宠物右键或 Shift+F10；打开即聚焦第一项；同时收起气泡 |
| 失焦 | 不自动隐藏 | 不处理 | 收起；收起前先 `flushLatest` 到宿主，退出确认抢焦点时同样先同步再隐藏 | 收起；子菜单先收起 |
| Esc | 既有对话框/焦点语义不变 | 不处理 | 收起；同样先同步草稿 | 立即收起整个菜单 |
| 关闭主窗 | 走既有 `CloseChat`：有未提交草稿时先确认，确认后只隐藏窗口，进程不退出（`apps/moe-buddy-tauri/src-tauri/src/prototype.rs:5613`、`:3326`） | 不受影响 | 不受影响；按本节前置，主窗隐藏后仍可收发 | 收起 |
| 退出确认 | 既有 `present_confirmation` 会显示并聚焦主窗（`apps/moe-buddy-tauri/src-tauri/src/prototype.rs:3626`） | 保持可见 | 收起；已同步的草稿已在宿主，取消退出后可重新打开，不自动弹回 | 立即收起；确认后再执行 |
| 撤权 | 既有锁存与清场（`apps/moe-buddy-tauri/src/app/MainView.vue:1317`） | 保持只读画面 | 清空消息与草稿，输入禁用，只显示「授权已撤回」；仍允许 `show_chat` 查看只读主窗 | 收起；再次打开只保留「打开控制中心」「退出…」两项，其余灰显或移除 |
| 迟到回包 | 既有锁存拒绝 | 不涉及 | 以 `revision` 单调 + 撤权锁存为准；已撤权后任何 `revoked !== true` 的回执一律丢弃（复用 `apps/moe-buddy-tauri/src/app/MainView.vue:701`、`:1317` 的策略） | 同气泡；回包失败不重试，菜单收起后由主窗/托盘提示固定错误 |

气泡与主窗同会话、同草稿：

- 两边都经既有业务层 `SetDraftGuarded`/`SendGuarded`（`apps/moe-buddy-tauri/src-tauri/src/prototype.rs:1971`、`:1983`），请求必须携带发起时捕获的 `{ expectedSessionId, expectedSessionsRevision }`，不做「当前会话」替换；前端已有同类构造见 `apps/moe-buddy-tauri/src/core/protocol.ts:100`、`:146`。
- 气泡的输入队列复用 `DraftSyncQueue` 的语义（`apps/moe-buddy-tauri/src/core/draftSync.ts:22`、`:76`、`:91`）；发送前先 `flushLatest`，再发 `send`。Enter 发送、Shift+Enter 换行、组字期间（`event.isComposing`）不发送，与预览一致（`apps/moe-buddy-tauri/design/ui-refactor-preview-v2.html:1173`）。
- 气泡只显示当前会话最近 3 条；`查看全部 N 条` 用当前 `chat.messages.length` 计算 N，只调用 `show_chat`，不新增查询命令（预览 `apps/moe-buddy-tauri/design/ui-refactor-preview-v2.html:1269`）。
- **主窗隐藏后气泡仍可发送的前置条件（需领队批准）：** 既有 `SetDraftGuarded`/`SendGuarded` 要求聊天面板可见（`crates/moe-chat-app/src/app.rs:1275`、`:1292`、`:1586`），而主窗 X/隐藏会关闭面板。最小方案是在气泡派发前由宿主检查聊天面板；不可见时先 `Action::Open(PanelKind::Chat)`，只恢复业务面板，不 `show` 主窗，然后再执行 `set_draft`/`send`。这样不改变主窗关闭/退出确认链路。若领队选择更大的「窗口可见性与面板可见性彻底解耦」，需要单独评审，不在本草案默认范围。
- 退出保护：托盘、菜单、主窗共用 `handle_exit` 与全伙伴草稿修订检查（`apps/moe-buddy-tauri/src-tauri/src/prototype.rs:3391`）。气泡打开且有未提交草稿时，任何退出入口都必须先出现既有确认，不能静默丢弃。宿主侧读取的是已到达宿主的草稿修订；气泡与主窗一样在 `close_self`/`show_chat`/`Esc` 时先 flush，托盘直接退出仍受同一 debounce 边界约束（既有行为，不在本草案额外扩大）。

### 6. 右键菜单：宿主原生菜单与透明 WebView 浮窗

| 维度 | 宿主原生菜单 | 透明 WebView 浮窗（`menu`） |
| --- | --- | --- |
| 主题与令牌 | 由系统绘制，无法使用 v2 令牌与伙伴色相 | 复用 `.themed` 与 `tokens.css`，跟随当前伙伴主题（预览 `apps/moe-buddy-tauri/design/ui-refactor-preview-v2.html:369`） |
| 状态头 | 只能放文本/图标，做不出伙伴身份、预设、状态头的组合 | 可放伙伴名、预设名、只读状态与操作项（预览 `apps/moe-buddy-tauri/design/ui-refactor-preview-v2.html:1217`） |
| 多级数据树 | 受平台菜单 API 约束，分组与勾选样式有限 | 一棵数据树驱动，分组可多级展开，叶子是动作，可加分隔线与勾选态（`:1183`） |
| 键盘与焦点 | 由系统处理，跨级行为不可定制 | 可完整实现方向键/Enter/Space/Left/Esc，焦点环与 `aria-expanded` 可控（`:1257`） |
| 屏幕边缘 | 由系统决定翻向，应用无法固定方向 | 宿主先算方向并固定，级联不再翻转（`:1251`） |
| 透明、阴影、动画 | 基本不可定制 | 可用透明窗口与令牌阴影/动效 |
| 权限与攻击面 | 完全在宿主内，无新 WebView | 多一个本地 WebView 与一条命令白名单，需 Rust 复验 |
| 无障碍与高对比 | 系统原生更稳 | 需补 `role="menu"`/`menuitem`、焦点管理、`forced-colors` 与文字状态 |
| 实现与测试成本 | 菜单项与状态映射在 Rust，前端测试难覆盖 | Vue 组件与纯数据树可做组件/纯函数回归，键盘行为可测 |

**结论：采用透明 WebView `menu` 浮窗。** 与领队倾向一致。原生菜单虽实现更短，但做不出 v2 的状态头、伙伴配色与统一令牌，也无法稳定覆盖「方向确定后不再翻转」的交互要求。采用 WebView 的前提是：本地内容、无远程加载、命令白名单按第 4 节收口、键盘与高对比可用。

键盘与边缘策略：

- 打开后焦点落在第一项；Up/Down 在当前级循环，Right/Enter/Space 进入子级，Left 返回父级，Esc 收起整个菜单。焦点移动只收起更深层级，不自动展开（避免键盘一移动就连开多级；预览 `apps/moe-buddy-tauri/design/ui-refactor-preview-v2.html:1236`）。
- 灰显项用 `aria-disabled="true"` 且不可聚焦执行；「尚未开放」项可以显示但必须有文字说明，不能点击后假装成功（计划 `docs/AGENT-MEMORY-PLAN.md:74`）。
- 方向：宿主在打开时按锚点到工作区右侧的剩余宽度判断；首级就预留两级宽度（预览 `apps/moe-buddy-tauri/design/ui-refactor-preview-v2.html:1251`），方向写入 `prototype://menu` 的 `dir`，之后所有子级只按该方向展开，不再翻转。
- 垂直：子级顶部优先对齐父项，超出工作区底部时整体上移；仍放不下则限制高度并在菜单内部滚动，键盘焦点不丢。固定画布的透明空白区域视为「点击外部」，第一次点击即收起菜单，行为与原生菜单一致。
- 关闭：任何叶子动作或 Esc 后收起；失焦收起；打开气泡或主窗时收起。

### 7. 托盘

- **现有宿主已有托盘，不需要新增依赖。** Tauri 已启用 `tray-icon` feature（`apps/moe-buddy-tauri/src-tauri/Cargo.toml:19`），托盘 ID 为 `moe-buddy-tray`（`apps/moe-buddy-tauri/src-tauri/src/prototype.rs:37`），菜单项为「显示聊天 / 隐藏聊天 / 暂停动画 / 退出」（`apps/moe-buddy-tauri/src-tauri/src/prototype.rs:5592`），菜单事件统一走 `handle_tray_menu`（`:5378`），退出与主窗共用 `ExitIntent::QuitApplication`（`:5405`）。
- 结论：**复用现有托盘，不改托盘菜单、不加托盘依赖、不引入全局快捷键插件。** 托盘的显示/隐藏/暂停/退出已经覆盖「主窗关闭后如何回来」的入口，因此不启用方案里的「没有托盘时改 OSD 与设置入口」备选。
- OSD 与设置页仍作为补充入口：OSD 提供「打开控制中心」「隐藏这只伙伴」「退出…」；设置·通用只调用既有 `show_chat`/`show_pet`/`hide_pet`，不新增 IPC。托盘 tooltip 的固定错误反馈（`apps/moe-buddy-tauri/src-tauri/src/prototype.rs:950`）继续作为宿主失败提示，不把原始错误显示到界面。

### 8. 约束重申

- **宠物窗 alpha 命中掩码不得回退。** 命中区域仍只由 `pet` 的 `canvas` alpha 生成并安装（`apps/moe-buddy-tauri/src-tauri/src/hit_mask.rs:112`、`apps/moe-buddy-tauri/src-tauri/src/prototype.rs:4996`；前端 `apps/moe-buddy-tauri/src/app/PetView.vue:186`、`:303`）。`bubble`/`menu` 是普通矩形透明窗口，不接掩码、不接鼠标穿透，也不得把 `hit_mask` 的 `pet` 写死路径复用到新标签。
- **拖动不得回退。** 4px 阈值、指针捕获与 `start_dragging` 保持（`apps/moe-buddy-tauri/src/app/PetView.vue:390`、`:417`）；单击从「打开主窗聊天」改为**无动作**，双击才开气泡；拖动结束不得触发双击（以 `dragState.dragging` 抑制）；键盘 Enter/空格仍打开气泡，Shift+F10 或右键打开菜单；aria 文案同步改为「双击聊天、右键菜单、拖动移动」。
- **素材播放不得回退。** 主窗的 `prototype_material_command` 链路与帧事件保持（`apps/moe-buddy-tauri/src-tauri/src/prototype.rs:5050`、`:903`）；菜单只读 `prototype_material_state`，选择动作只发 `play`，暂停/继续走既有 `toggle_pause`，不做加载、卸载、停止或内置切换；气泡完全不碰素材像素与帧。
- **Unknown 不重发。** 气泡与菜单沿用主窗的保守锁：回包丢失或业务 `unknown` 时不自动重试同一命令，保留原草稿与意图，等待重新读取或匹配回执（`apps/moe-buddy-tauri/src/app/MainView.vue:745`、`:1317`）。菜单动作失败只收起菜单并给出固定提示，不循环重试。
- **选项气泡只做组件与交互。** 2–4 个选项、一个「自己说…」、数字键 1–4 直选、12 秒自动收起、不追问；选中等同用户发送该文本，走既有 `set_draft` + `send`，不建新通道（预览 `apps/moe-buddy-tauri/design/ui-refactor-preview-v2.html:1275`、`:1295`、`:1308`）。与气泡、菜单互斥。仅开发构建（Vite `import.meta.env.DEV`）显示夹具入口，生产构建不得暴露入口；本阶段不实现「由谁、何时提问」，主动搭话仍暂停在 E 阶段。
- **不新增 npm 包或 crate，不新增插件。** 新窗口、能力文件、事件和命令分支都在现有 Tauri 2 / Vue 3 / TypeScript 范围内；不 commit、push 或建分支。

### 附：Codex 队长咨询意见与实施修订（2026-10-25，待领队裁定采纳）

六个待确认点的咨询意见如下（Codex 队长 2026-10-25 回复，仅供参考），是否采纳待领队裁定：

1. **主窗隐藏后气泡发送：意见倾向批准最小前置。** 允许宿主先恢复「聊天业务面板可见」再执行既有 `SetDraftGuarded`/`SendGuarded`，前提是该动作确实不显示、不聚焦主窗；准备动作与 guarded 操作须在同一次 Rust 调用中按序完成，保留权限、会话与撤权检查，不得跳过守卫、失败不自动重发。面板可见性属业务 UI 状态（`crates/moe-chat-app/src/app.rs:1586` 检查的是 UI 内核 summary 的 visibility，与原生窗口显示解耦）；实现时须核实关窗链路对面板状态的实际影响并覆盖测试。
2. **快照收窄：复用契约基础类型，不默认返回完整 DTO。** `prototype_snapshot` 按调用窗口输出字段受限视图：bubble 只取当前聊天所需状态，menu 只取状态头、主题、预设摘要与播放所需元数据；用共享子类型或派生投影实现，避免手写复制整份契约；过滤必须在 Rust 返回数据前完成。
3. **窗口创建：配置声明 + 初始隐藏。** 初始不显示、不抢焦点，便携重建后保持属性；打开事件须有窗口就绪后的状态补取机制，避免 WebView 尚未监听时丢失首次打开请求；验收记录新增两个 WebView 的启动与常驻内存开销。
4. **固定尺寸为基准而非硬限制。** 330×360、680×560 用于首版，定位与限幅按目标显示器工作区和 DPI，覆盖负坐标、多屏与缩放；工作区不足由宿主限尺寸，前端提供滚动或收敛布局。宿主侧调整尺寸不向前端授予任何 `core:window` 权限。菜单展开方向每次打开时确定、本次展示期间稳定；透明空白区域的点击行为必须验收，不得遮挡宠物操作。
5. **选项气泡复用 `bubble` 的 `choice` 模式：意见倾向批准。** 模式切换清理旧监听与临时状态；选项结果绑定请求 ID，关闭、撤权或模式切换后拒绝迟到结果；开发夹具入口在生产构建中排除（构建级排除，不是仅隐藏按钮）。
6. **托盘维持现有四项：意见倾向批准。** 本轮不扩展托盘；新增浮窗打开、关闭或异常后，现有托盘入口仍须能恢复主窗。

补充实施与验收约束（一律为验收项）：

- 守卫中的窗口标签必须取自 Tauri 可信调用上下文，不接受载荷自报身份；按「标签＋子命令＋参数」默认拒绝，`prototype_frame` 一并补守卫；`menu` 无聊天输入功能，不得因写法继承 `set_draft`/`send`。
- `open_panel` 严格限制为 `memory`/`presets`；素材读取与播放沿用现有资源范围限制；聊天与选项数据事件定向发给目标窗口，不做全局广播。
- bubble 与主窗共用草稿的规则须明确：从 bubble 打开主聊天时关闭 bubble，避免两个编辑入口无规则互相覆盖；撤权清空与迟到回包隔离必须覆盖长期隐藏的 WebView。
- 原生冒烟必须包含：主窗隐藏时发送且主窗保持隐藏、撤权后拒绝发送、越权命令拒绝、窗口重建后首次打开、边缘与 DPI 定位、单击无动作／双击气泡／右键菜单，以及原有拖动、alpha 命中、播放行为不回退。

验收映射（按计划 `docs/AGENT-MEMORY-PLAN.md:78`）：

- Rust：9 个 invoke 的标签/子命令矩阵测试；`prototype_frame` 补守卫；按窗口收窄的快照视图；新窗口子命令分支；`menu` 退出上下文取宿主快照；关闭事件隐藏而非吞掉。
- 前端：双击开气泡、单击无动作、拖动不回退；气泡 `set_draft`/`send` 回执与主窗同步；Unknown 不重发；撤权清空与迟到回包隔离；菜单方向键/Enter/Esc 与边缘方向；选项气泡数字键/12 秒/互斥/生产无入口。
- 原生冒烟：双击开气泡、气泡发送后主窗同步、右键菜单键盘操作、撤权后气泡清空且迟到回包不复活、气泡打开时退出受保护，加上文补充约束所列各项。

## 诊断日志台与说明字修正（2026-10-25）

应用户反馈修正模型表单说明文字：原两行 API Key/外传许可说明与建伙伴、改名、诊断引言共 5 行裸 `p.muted` 继承根字号且带浏览器默认边距，统一归位 `.panel-note`（11px、1.8 行高、零边距）；其余 `p.muted` 逐条审定为状态/错误/占位文字并写入受控清单契约，今后新增裸 `p.muted` 将直接挂测试。运行诊断页按用户要求由四列表格改为瀑布滚动日志台：`role="log"` 有界 40vh 滚动容器、系统等宽字体逐行渲染（序号/运行/事件/状态，状态按语义着色且始终保留文字），最新在底部、贴底自动吸附，上翻暂停并浮现「回到最新」入口，程序平滑滚动豁免避免动画被误判为用户上翻，prefers-reduced-motion 一律瞬时滚动；吸附判定收口为 `core/diagnosticsFeed` 纯函数并配 6 项回归。数据仍只用快照既有 diagnostics 数组，无轮询、新 IPC 或新增采集/导出/持久化权限。施工与测试由队员完成，领队逐块审查 diff 后合入并独立复跑：vue-tsc 通过、node:test 301/301、生产构建通过；release 宿主已重嵌新前端并刷新 target/ui-test 测试入口。真窗冒烟与 Rust 全链门本轮未重跑，沿用此前证据。

## Prefab 基础组件层交付（2026-10-24）

新建 `src/app/base/` 七个纯呈现基础组件（BaseButton/BaseCard/BasePill/BaseField/NoteText/EmptyState/BaseDialog），`base.css` 补圆角/阴影/字号 token；MainView（43 处按钮及卡片、徽标、字段、说明行、空态、对话框全部迁入组件）、MaterialPanel（7 个按钮接入统一按钮体系，保留紧凑尺寸覆盖）、NoticeView（卡片归位 16px 体系）完成迁移，消灭按钮双轨与 Notice 卡圆角/阴影漂移。豁免保留样稿规定的展示面圆角（buddy-hero/pet-preview 18px、对话框 20px）、气泡异形圆角、50%/999、响应式标题字号与猫 SVG 资产色，均以 radius-exempt 注释与契约测试显式放行。业务逻辑、core/*.ts、IPC、Rust 与依赖零改动；既有 286 项测试断言零削弱（vm 适配为纯增量），新增 8 项组件与 token 契约回归。施工与测试由队员完成，领队逐块审查组件源码、确认 MainView 逻辑层零改动与测试纯增量后合入主工作区并独立复跑：vue-tsc 通过、node:test 294/294、生产构建通过。真窗视觉对照与 Rust 全链门未在本轮重跑，沿用此前证据。

## 前端审查缺陷修复（2026-10-24）

按 UI 审视结论修复前端六项缺陷并补三项视觉对齐，改动全部限定 `apps/moe-buddy-tauri` 的 src/ 与 tests/：撤权终态锁存独立于快照排序缓存（撤权后重读，迟到的旧非撤权回包不再复活已清场内容，revoked 快照仍可接受）；重读保留伙伴创建/改名草稿，仅显式放弃或精确提交回执清稿；`canMutate` 与会话归档解耦，归档只锁聊天输入；记忆编辑 dirty 切换先经确认；记忆编辑器移出检索结果列表并保留缺目标提示态；记忆失败文案按 disposition 三态如实表述，错误码仅作版本冲突附注。视觉对齐补 `input/select` 焦点环、诊断四列表头与 ≥1400px 断点（会话栏 225px）。回归新增 10 项覆盖上述行为，施工与测试由队员完成；领队逐块审查 diff 后合入主工作区并独立复跑：vue-tsc 通过、node:test 286/286、生产构建通过。未改 Rust、依赖与协议契约；真窗 smoke、Rust 全链门与真实模型验收本轮未重跑，沿用此前证据。

## 新版 UI Windows 便携包（2026-10-23）

后续版本控制授权（2026-10-23）：用户明确要求「提交推送一波」，范围为本轮UI源码、设计参考、针对性修复、测试与验收文档，沿用main及origin/main；发布包、测试数据和队员工作副本继续遵守既有忽略规则。下文“未commit/push”记录的是各次验收完成时的状态。

按用户「打包看一下」要求，使用 scripts/package-windows.ps1 重新构建实际 Vue 前端和 locked/offline Rust release，产出 **releases/Moe-Buddy-0.1.0-windows-x64-20261023-000605.zip**（5603642字节），同名目录可直接运行。包内只有程序、便携标记、更新后的中文说明和BUILD-INFO；不含用户存档、密钥、素材或测试data。说明对应六页侧栏、侧栏退出和「外观与动作」素材入口；BUILD-INFO如实标记当前工作区含未提交改动。ZIP SHA-256为 **efb69a832baacd52e06bff38d79243543f2bc0cea29b01f9314662007615252e**，旁附.sha256文件。

解压到 target/ui-package-20261023/Extracted Test/ 后，无data/profile参数启动、草稿退出取消/确认、同一身份重启均通过，两次进程退出码0；随后以相同release运行六页专项，十项检查通过且正常退出，无强制清理。最终六页报告与截图在 target/ui-navigation-smoke/2026-10-22T16-09-48-675Z/（UTC时间）；打包与便携报告集中在 target/ui-package-20261023/。首轮额外六页检查因脚本未等返回聊天完成就再次点记忆而失败，已补齐页面切换等待并复验通过，失败报告仍保留；未更改生产逻辑。只运行打包相关检查，没有把此前debug版85项全套真窗宣称为本次release重跑。交付目录保持无测试data，未commit/push，未启动任何暂停阶段。

## 主窗 UI 重设计验收（2026-10-22）

**本轮重设计已完成并进入正式 Tauri/Vue 界面。** 领队先制作[六页可点击 HTML 样稿](../apps/moe-buddy-tauri/design/ui-redesign.html)，再按实物参照交付固定侧栏、聊天/伙伴/外观与动作/记忆/模型设置/运行诊断六页。聊天有独立会话栏和固定输入区，管理页独立滚动，窄窗收缩导航；统一暖白/灰绿配色、SVG图标、表单与按钮，实例编号和修订折叠进详情。生产界面只消费既有受信数据，不复制样稿的合成内容；没有新增依赖、业务IPC、默认外传或存储权限。

分页产生的三项问题已修复并由审码判官独立复核关闭：全局撤权不依赖管理面板成功打开；重读/作用域清场后页面与面板一致且同页可恢复；纯呈现切页保留具体Unknown错误和锁。独立前端复审运行276项正式测试与7项补充探针，未发现新增阻塞。会话/伙伴草稿、管理稿离开确认、迟到回包、撤权清理和素材隐藏拖放边界保持；既有双管理稿优先级与模态焦点约束问题未在本轮重构，不计为已解决。

新增真实注册表Publish故障测试发现相邻既有宿主问题，已由疾风码手修复并由领队审核最终Rust增量：仅在已加载已知伙伴撤权成功后清空撤权投影，保留注册表Unknown与失败分支；后续退出只接受撤权快照匹配修订的空伙伴上下文。领队补充旧修订和其他伙伴拒绝回归，定向测试通过；未放宽前端解析器。会话超预算草稿测试等待真实input_too_large提示落定后再取按钮坐标，保留取消切换、目录不变与原草稿保留断言。

最终**主目录**前端 **276/276**、类型检查与实际生产构建通过；workspace fmt、all-targets Clippy（-D warnings）、test/build、严格Rustdoc、文档和diff门全部通过，Cargo locked/offline。逐命令日志与退出码在 target/ui-redesign/accepted-gates/；前端日志 frontend-accepted.log / frontend-accepted-build.log、源码哈希 accepted-final-source-hashes.json 和二进制哈希 accepted-binary-sha256.txt 均在 target/ui-redesign/。

同版真实WebView2六页专项通过：原生客户区960×720及窄窗626×683无整页横向溢出、输入区可见，聊天草稿跨页和模型/记忆未保存编辑的取消/确认均通过，正式退出码0。六页截图与报告在 **target/ui-navigation-smoke/2026-10-22T15-10-17-688Z/**。最终完整真窗 **85/85、0失败、0pending**，**11个实例全部退出码0、无强杀、无身份不符、无残留**；报告 **target/native-smoke/native-smoke-2026-10-22T15-10-45-825Z.json**，其中新增unknown.global-revoke-reachable通过真实侧栏按钮验证Unknown拒绝诊断后仍可取消并确认撤权，随后正常退出。实际测试可执行文件SHA-256为 **481cdaf2d750d5516e09e604e7c7701bfb72de00207dce4313c590807b4e35f1**。

验收仅使用显式临时数据/profile、合成身份/素材与回环模型；真实模型服务、实际IME/读屏、混合DPI、OS鼠标拖放及其他平台未新增验收；随后按用户授权交付的便携release包见顶部2026-10-23记录。下面的施工期失败记录保留溯源，以本节最终结论为准。已检查现行计划，没有获准的下一施工阶段；E/F/G、A3与真实RAG仍暂停。所有最终改动保留在当前工作区，领队未commit、push或创建分支。

## 主窗 UI 第二轮集成与缺陷复验（2026-10-22，宿主投影待修）

视觉收口与真实窗口脚本增量已集成：侧栏品牌不再撑宽，统一管理按钮，移除重复页标题，实例身份/修订折叠为详情，导航文案使用模型设置/运行诊断。领队同步了脚本面板定位与新文案、主窗身份判断和 CDP 请求定时器释放。

独立审查确认三项分页新增问题：注册表 Unknown 阻断诊断页时无法撤权、重读后页面/业务面板失配、纯呈现导航清掉 Unknown 错误详情。领队已将撤权入口移至全局侧栏并沿用原确认链；作用域清场/撤权回到聊天，同页面板缺失允许重新打开；无需 Hide/Open 的导航不进入会清错误的业务路径。新增四项真实组件回归，修正原错误可见性测试只断言快照非空的问题。主目录前端 **276/276**、类型检查和生产构建通过；workspace fmt、严格 all-targets Clippy、test/build、严格 Rustdoc、文档及 diff 门均通过（locked/offline），逐命令证据 target/ui-redesign/final-gates/。这些门针对当时未变动的 Rust 源码，不覆盖后续宿主补修。

主目录六页真实 WebView2 专项通过：实际 960×720 与原生窄窗（客户区 626×683）、聊天草稿、两种管理脏稿取消/确认、正常退出码 0；六页截图与报告在 target/ui-navigation-smoke/2026-10-22T14-26-22-122Z/，无强制结束。

新加真实注册表 Publish 故障下的全局撤权测试后，完整 native smoke 为 **82 通过、3 失败、0 pending**，不能验收。失败为未知状态撤权后界面未复位、随后的退出、以及一条超预算草稿切换失败断言；报告 target/native-smoke/native-smoke-2026-10-22T14-26-45-840Z.json 保留，失败实例发生经身份核验的强制清理，不能计为正常退出。

领队追加的合成探针确认第一项根因在既有宿主 `HostWorker::apply_business` 的注册表 Unknown 撤权支路：只把旧快照设为 revoked，仍残留 activeBuddyId、buddies、activeBuddyPersona、activeSessionId、sessions、chatDraft.sessions 和 presets；严格前端按既有契约拒绝 invalid_snapshot，确认框无法收口。证据 target/ui-redesign/revoke-probe.json。本轮追加最小宿主投影修复与回归以使全局撤权入口真正可用，不放宽解析器、不更改权限/存储契约，不启动其他产品阶段；会话失败项仍需辨明界面缺陷与测试时序。

## 主窗 UI 首轮集成复核（2026-10-22，待修整）

领队将 #1 的前端实现与 #2 的真实窗口脚本按各自基线增量应用到当前工作区，没有提交、推送或建分支。锁定依赖离线安装后，主目录 272 项前端测试、类型检查及生产构建通过；宿主 cargo build -p moe-buddy-tauri --locked --offline 通过。未运行的 workspace 全链门不记为通过。

领队使用新构建的真实 Tauri/WebView2、独立 target 数据/profile 和生产按钮查看六页，并以 CDP 模拟 960×720、640×720、390×844 视口：18 次页面选择与单页可见检查通过，根文档无横向溢出，聊天输入框在视口内；测试宿主通过正式退出按钮正常退出，退出码 0。证据在 target/ui-redesign/native-review-1792675447293/。这不代表实际 OS 调整窗口尺寸、完整 native smoke 或真实模型验收。

截图仍发现 960px 下侧栏品牌文字溢出并出现局部横向滚动条；管理页部分按钮仍是旧原生样式，页面标题重复、内部身份和版本信息未按方案收进详情。#1 退回进行视觉收口。#2 的新专项入口还存在页面循环结束后在诊断页检查聊天输入框、全局 data-page 选择混入快捷按钮、无效 Page.getWindowForTarget 调用、输入选择器与实际模板不符，以及退出未等待即进入强制清理等问题；其 native smoke 的跨页业务步骤也未完成实际验证，退回修复并运行真实窗口。独立代码审查另行进行；本项尚未验收。

## 主窗 UI 重设计样稿（2026-10-22，正式界面待交付）

用户要求把堆叠在一页的现有 UI 重新设计，并明确要求领队亲自制作可供队员参考的临时 HTML。领队已交付 [ui-redesign.html](../apps/moe-buddy-tauri/design/ui-redesign.html)：单文件、无外部依赖，包含聊天、伙伴、外观与动作、记忆、模型设置和运行诊断六个可切换页面，固定侧栏与聊天输入区，并提供合成的草稿、表单和确认交互。全部示例明确标记，不访问真实存档、模型或宿主通道；不进入生产入口。

领队使用独立临时浏览器 profile 的无头 Edge/CDP 验证六页在 1200×820、960×720、600×680、390×844 下的 24 种布局：单页可见、无整页横向溢出、聊天输入区可见，通过；脚本异常为零。另验证模型离开取消保稿/确认离开、会话草稿切换恢复、记忆搜索与取消删除五项样稿交互，通过。实际检查截图后修正侧栏副标题换行、非当前导航箭头、模型字段对齐和窄窗会话滚动；最终重新验证通过。探针、检查结果及截图位于 target/ui-redesign/，文档检查与 diff 检查通过。

以上仅证明样稿，不是生产 UI、真实 WebView2 或业务验收。生产实现按 [现行计划](AGENT-MEMORY-PLAN.md#主窗-ui-重设计2026-10-22已交付)接回既有权限、草稿、面板 Hide/Open、素材生命周期和退出保护；后续完成情况见本文件顶部最终验收。

## 仓库整理与 Windows 便携测试版（2026-10-20）

用户明确要求整理、清理、打包并提交推送。本次保留 apps/crates/docs/scripts 的职责边界，更新根 README 的目录导航及已交付 D/A/B/C 状态，将工作副本、队员报告、个人素材和发布产物加入共享忽略规则。核对后仅清理 16 个历史 Cargo 构建根中的 27 个 debug/doc 缓存目录，共 63047 文件、18260997966 字节（17.01 GiB）；日志、验收报告、当前编译树、用户存档及 A 被要求保留的夹具未删除。清理路径与结果在 target/portable-cleanup-result.json，平台注册的工作树保留。

主窗标题区新增“退出应用”，先同步管理稿/正文并复验完整发起伙伴 context、队列及当前正文，再复用既有 Quit 邮箱。撤权后仍可退出；全部伙伴全部会话和管理稿的取消/确认保护不变，无回复不自动重发。X 仍是 CloseChat。新增四项生产组件回归覆盖同步等待、同步期间切换伙伴、撤权及回复丢失；没有绕过保存保护或强制终止入口。

新增宿主 startup 模块和 scripts/package-windows.ps1。便携 ZIP 内含实际 Vue 构建的 release 程序、版本标记、中文说明、构建信息；ZIP 另附 SHA-256。双击程序时按可执行文件旁有效标记选择同目录 data，WebView 窗口通过 builder 的绝对 data_directory 使用 data/webview；Tauri 配置字段仅允许相对路径，首轮专项发现这一差异后已修正，未修改依赖。显式 --data-dir 优先，无标记的开发入口仍用原默认根，无效标记拒绝回退。release 启动失败有原生提示；包内没有已有存档、密钥或用户 test3 素材，个人素材继续保留在忽略的 local-materials。

验证证据在 **target/portable-final-gates/**：workspace fmt、all-targets Clippy（-D warnings）、test/build、严格 Rustdoc、文档和 diff 通过，Cargo locked/offline；独立 Rust 清单 **1410 项（含 1 项既有手动探针忽略）**。最终 profile builder 补修后宿主 **93/93**、宿主 Clippy、Rustdoc 与 release 构建再通过。前端 **263/263**、类型检查和实际 Vue 构建通过，42 个素材夹具矩阵启用。PE 依赖检查仅列 Windows 系统 DLL，仍需另行安装 WebView2 Runtime，未新增第三方依赖。

解压到带空格的 target 路径后，无 data/profile 参数启动、退出取消保稿、确认退出、同目录重启保持伙伴身份均通过，两个进程退出码 0；报告为 target/portable-smoke/Final Portable Test/portable-smoke.json。最终 release SHA-256 为 **23ccd36ac066dbd65721e215e6cafbff2c7d4f1217cb239505b27bb42ba01aef**。完整同版真窗 **84/84、0 pending**，11 实例全部正常退出、无强杀/身份不符/残留；报告 **target/native-smoke/native-smoke-2026-10-20T06-12-59-335Z.json**。普通退出及存储 Unknown 使用真实主窗按钮；故意卸载 Vue 的单个场景仍以既有 IPC 收尾，原托盘/原生关闭测试保留。

测试环境限制如实保留：前三轮完整真窗受系统空格持续按下干扰，输入框每秒增加约 30 个空格，部分草稿/退出断言失败；失败报告未删除。最后一轮仅对该合成测试可执行文件的前台窗口隔离外部空格事件，CDP 按钮、文本输入及所有业务断言不变，852 个事件被隔离，结束已解除（space-filter.json 的 released=true）。此结果不代表实际键盘、IME 或 OS 鼠标拖放验收。所有业务数据为显式临时根或便携专项临时包的合成身份/profile，模型仅回环；不使用真实 daily/服务。现行计划无另行获准的下一产品阶段，E/F/G、A3 与真实 RAG 继续暂停。

## C 阶段验收（2026-10-20）

**阶段4/C已完成当前Windows工程及合成/回环范围。** 用户可将本地素材包目录或manifest.json拖入主窗素材区，使用版本化纯JSON清单加载PNG序列和GIF，替换测试猫并选择动作、播放、暂停、继续、停止重播、卸载及恢复builtin。序列播放器复用现有Animator，只有宿主注入的时间推进；GIF保留逐帧延时和局部/透明/disposal合成。停止保留可重播的包，卸载/切换/退出释放所属资源；失败加载保留有效旧包及播放。

清单、路径、编码/帧数/像素/临时缓冲预算在读取/解码边界裁决。Windows在校验期间持有包根及目录链句柄，实际读取持有不允许写/替换的文件句柄，并直接核对其最终路径。后台加载、票据/帧三元组、取消和关闭确认联动；旧回包不能恢复卸载资源。清原生命中区域失败保持Unknown及故障锁，只有显式停止/卸载在确认清除后恢复，非恢复命令及界面入口均受限。素材不能执行脚本、签发伙伴身份、改变人设/模型版本或业务权限；B的context、buddyCommit、私密隔离、草稿/退出及存档恢复边界全部保留，未改变原记忆/会话容量或期限。

独立分级审查发现的问题均已处理。最后独立复核留下的两项P2（清掩码故障被Play绕过、builtin显式Pause/Resume复活无票据画面）由#17/#18修复；委派额度用完后由领队逐项检查实际入口、运行正式矩阵并关闭，没有再新增独立审查轮，也不把领队验证说成审查队员重跑。领队还复现并修正恢复步骤的修订额度预检，确保执行副作用后仍有额度发布最终结果。历史红绿证据位于target/c-stage-integration/及队员报告；以下施工期“待修/未验收”记录保留溯源，以本节最终结论为准。

最终主目录fmt、workspace/all-targets Clippy（-D warnings）、workspace test/build、严格Rustdoc、文档及diff通过，Cargo全部locked/offline。独立Rust清单 **1409项（含1项既有手动探针忽略）**，其中宿主92项；素材42包矩阵显式启用，7接受/35拒绝及独立像素/时长核对通过。前端 **259/259**、类型检查及实际Vue生产构建通过。逐命令日志、退出码、清单和源码哈希见 **target/c-final-gates/**；源码在最终门与真窗期间无变化。

最终同版真实WebView2 **84/84通过、0pending**，11实例全部正常退出，无强杀、身份不符或残留。报告 **target/native-smoke/native-smoke-2026-10-19T18-11-03-511Z.json**；二进制SHA-256为86612e538a1dca1174525c84a951c576b2dc78a3ab636d2d6e6d12ce682ff180。验证覆盖原D/A/B链和C的真实面板按钮、PNG/GIF播放、pet二进制逐字节/Canvas、暂停、停止重播、坏包/路径越界/超尺寸保留旧播放、卸载/恢复及身份不变。拖放为注入Tauri事件驱动生产监听器，非OS级鼠标拖放。主目录两轮最终真窗未复现此前队员B模型面板打开偶发超时，不据此声称该偶发项已定位或另作修复。

交付限定：PNG首版支持8位非交错静态格式，Adam7/其他位深/APNG明确拒绝；GIF采用透明初始画布和disposal2清零策略。包选择仅当前进程，不新增buddies.v1字段或素材路径落盘。相对C开工基线16份依赖清单/锁文件零变化，核心依赖及I/O层级不变；HEAD仍 **8378000**，成果全在当前未提交工作区，未自行commit/push/建分支。测试仅显式临时data-dir、合成素材/身份/profile及回环，没有访问默认daily、真实服务或清理A保留夹具。

真实模型、OS鼠标拖放、实际远程映射盘、IME、多屏/混合DPI、托盘鼠标点击、磁盘满/掉电及非Windows未验；Windows存档耐久仍沿用FileSyncedDirectorySyncUnavailable，未扩展承诺。已检查现行计划：本次D→A→B→C授权全部完成，没有明确获准的下一施工阶段；E/F/G、A3及真实RAG继续暂停，不接力启动。

## C 最终复核的相邻入口补修（2026-10-20，待关闭2项P2）

独立收口审查未发现P0/P1，但确认两个当前IPC可达的P2，暂不关闭C。其余已查候选失效、单后台任务、票据隔离、预算、Windows目录链、取消/退出及B边界未发现其他可确认阻塞；审查只读，未把领队测试记为独立重跑。

- 清原生命中区域失败后，MaterialHost处于faulted/Unknown；非恢复Play仍可清除错误并改playing，而宿主hit_mask_clear_failed仍阻止帧发布，造成成功回执与永久停留的旧画面矛盾。须在宿主故障锁下拒绝非恢复命令，明确清除成功才解除锁；前端同步阻断播放、加载、builtin等入口，保留停止/卸载及只读刷新。
- builtin Stop后，主窗显式Pause/Resume的helper缺少有效状态和票据校验，Animator空闲暂停/恢复成功会被误报为有画面播放。旧TogglePause已修，但不能替代该IPC入口检查；须在副作用前拒绝无票据调用并保持原状态和empty帧。

前节最终候选的全链、1406项清单、256前端及84真窗结果仍是该快照的真实证据，不能用它们覆盖这两条未包含的入口。实现冻结暂时解除，仅补这两项及对应回归；完成后复验受影响门、同版真窗并再作只读收口，不启动后续暂停阶段。

## C 最终候选验证（2026-10-20，待独立收口）

c13按0d20dba3、c14按09c79eb5增量集成，两基线源码差异为空。原生清掩码失败保留旧帧/区域并报告Unknown，显式停止可恢复；错误链、取消检查、退出线程/资源收口及容量预检已接线。领队在当前候选补四处窄修并保留红绿证据：关闭后同轮取消确认仍须不可逆地取消旧候选；旧暂停入口不得复活停止/卸载后的无票据画面；Windows目录链句柄在包验证及读取期间拒绝替换，文件句柄路径直接复验；卸载后清掩码故障时界面仍提供可用的停止恢复入口。没有放宽前端解析、窗口权限或失败判定。

主目录最终门全部通过：fmt、workspace/all-targets Clippy（-D warnings）、workspace test/build、严格Rustdoc、文档和diff；Cargo使用locked/offline，独立Rust清单 **1406项，含1项既有手动探针忽略**。其中宿主89项；素材42包矩阵在全链中显式启用，7接受/35拒绝及独立像素/时长核对通过。前端 **256/256**、类型及实际生产构建通过。逐命令退出码/日志、源码哈希和测试清单位于target/c-final-gates/；最后一处前端恢复按钮改动后重跑了前端门及workspace构建，Rust源码未变。

最终同版真实WebView2报告 **target/native-smoke/native-smoke-2026-10-19T17-40-27-353Z.json：84/84通过、0pending**。11实例全部退出码0，无强杀、身份不符或残留；覆盖D/A/B原链以及PNG/GIF拖放事件入口、真实按钮、pet二进制与Canvas、变时长/暂停、停止重播、坏包/路径越界/尺寸超限保留旧播放、卸载/恢复及稳定身份。拖放采用向生产监听器注入Tauri事件，不是OS级鼠标拖放。当前二进制SHA-256为de8c951d3d425754bdf280f8b89a5c5c928fd3c632fb78cc6d8a1d626616baa4。

相对C开工基线，16份依赖清单/锁文件零变化；35个C新增/改动文件另作no-index空白检查通过。主目录HEAD仍8378000，没有自行commit/push/建分支，全部成果保留当前工作区。仅显式临时data-dir、合成素材/身份/profile及回环；没有访问daily、真实服务或清理A保留夹具。PNG首版限定8位非交错；GIF采用透明初始/disposal2清零策略；非Windows、真实鼠标拖放、实际远程映射盘、IME、多屏/混合DPI、托盘鼠标点击、磁盘满/掉电与真实模型仍未验。

实现文件已冻结，尚须对当前候选作独立收口复核。以上通过事实不提前代替独立结论；C未正式验收，不启动E/F/G、A3或真实RAG。

## C 第四批修复与真窗（2026-10-20，收口中）

c10按5b70a343、c11按42b84567增量集成，两基线源码差异为空，逐文件核验后应用。builtin目录、停止重播、先停后启及三项解码P2已修；领队原独立向量复验：合法无距离码PNG返回Ok(1)，两个256帧GIF后的缺失PNG在读取前返回package frame limit exceeded。队员补了正式回归，不新增第三方依赖。

主目录前端255项、类型/实际Vue生产构建及同版Tauri locked/offline构建通过。真窗target/native-smoke/native-smoke-2026-10-19T16-55-46-827Z.json **82/82通过**、0pending，11实例均正常退出，无强杀、身份不符或残留。C采用生产解析器、主窗Tauri拖放事件注入和真实按钮、实际pet WebView的PNG/GIF二进制逐字节比对及Canvas验证；覆盖暂停、停止重播、坏包保留旧播放、卸载和身份不变。事件注入不等于真实鼠标拖放。队员旧宿主报告中的失败保留溯源，本轮没有复现B模型面板打开超时，也未据此宣称已定位或修复该偶发项。

最新独立静态审查确认只读reader修复可关闭，指出C新接线的生命周期、失败处置及清掩码错误仍有缺口。领队新增两项真实宿主回归，先红：持久伙伴撤权后context不变，仍可受理新素材；已准备候选在同context撤权后仍未取消。领队新增呈现生命周期前置门，执行和候选发布均检查撤权/关闭确认/退出状态，成功业务变更后也及时使候选失效。两项回归转绿，并覆盖关闭确认期间无后台任务、无素材修订变更；主目录宿主 **84项通过**。红绿日志leader-lifecycle-red.log、leader-lifecycle-green.log及c10-host-tests-integrated.log位于target/c-stage-integration/。上述真窗二进制早于这次领队窄修，不能当作最终同版验收。

剩余收口：清原生命中区域失败仍仅记录后继续发布，须有明确故障/恢复回执；素材错误仍统一NotExecuted，须按实际副作用与停止确认区分并保留内部错误链；解压内循环/读取的取消检查及路径实际打开边界仍需完成针对性验证。加载已保存JoinHandle并等待结束，当前退出以同步join收口，仍需按既有确认/释放语义独立核查；不把字段清空、stderr或Drop当停止/释放证明。完成后再执行最终全workspace门与同版真窗，C暂不验收。

## C 第三批接线复核（2026-10-20，仍有阻塞）

平台c7按c9d9bd66、c8按edd8f89b增量集成，两基线源码差异为空，逐文件校验后应用，主目录HEAD仍为8378000。素材状态/命令/二进制端点、后台加载、MaterialHost、真实SequenceClipPlayer及前端面板已接线。主目录78项宿主、254项前端、类型/实际Vue生产构建及同版Tauri locked/offline构建通过，日志位于target/c-stage-integration/c7-*、c8-*。尚未执行最终workspace全链。

上一轮PetView预算P2已由原生产组件探针复验关闭：两次builtin源均320×320，应用可控像素峰值5832704字节，小于16MiB；保留证据pet-render-green.json。只读句柄已换为独立SequenceFrameReader，不再实现ClipPlayer或持有整包/可变播放实例；原静态审查对应问题的修复仍需独立复核。

独立静态审查提出4项P2，除上述reader外，领队核对新版仍有三项：PNG tRNS在长度验证前复制，可能突破8MiB临时额度；混合GIF实际帧数达到全包额度后，后续sequence到解码后才检查帧数；合法纯字面量动态DEFLATE的全零距离表被拒绝。均为源码证据，尚未补运行反例或正式回归，不能宣布关闭。

领队随后补两项独立运行反例：构造138字节的合法1×1 RGBA8 PNG（纯字面量动态DEFLATE、距离码长度全零），Python标准库zlib成功解出原始扫描行，生产MaterialPack却返回invalid DEFLATE Huffman table；构造两个各256帧GIF后接一帧sequence，sequence资源刻意不存在，生产返回Io/NotFound，证明额度已耗尽仍进入了后续文件读取。合成包分别位于target/c-stage-integration/review-literal-only/及review-mixed-frames/，探针为同目录probe/src/bin/load.rs。两项现为实际复现，仍待正式修复和回归；tRNS预算保持源码证据。

领队另通过实际MaterialHost输出与生产TS解析器复现两项宿主P2：默认及恢复builtin状态为actionId=idle而actions为空，严格前端拒绝初始状态；stop_package销毁Animator，stop后显式play返回material_animator_unavailable，无法重播。证据c7-host-probe.json及target/c-stage-integration/probe/src/bin/host.rs。须同步修复builtin可操作目录、停止后重播及真实动作/票据对应的呈现代际；不能放宽前端解析掩盖矛盾投影。

同版真实WebView2报告target/native-smoke/native-smoke-2026-10-19T16-06-21-048Z.json为 **72通过、2失败、0pending**，11实例全部退出码0，无强杀/身份不符/残留。两项失败的脚本原因已明确：从main调用pet-only像素端点被正确拒绝；缺包加载返回异步已受理，脚本却要求同步拒绝，没有等待最终失败状态。C场景还直接调用IPC加载/控制，缺少真正面板初始可用、拖放入口、pet像素绘制及停止后重播证据；material.phase-c在子项失败时仍记passed，不能据此声称C通过。后续修正脚本须加强这些真实路径，不放宽宿主窗口权限或异步契约。

新宿主生命周期还须专项核对：install先创建并启动新Animator后才停止旧实例；builtin停止错误有被忽略的路径；加载线程未保存JoinHandle，shutdown只设置取消并移除接收器，当前测试仅证明Option清空，未证明线程/候选已结束释放。停止确认、退出等待及旧资源释放须取得实际证据，不以Drop或字段为空冒充成功。当前不验收C，不开启E/F/G、A3或真实RAG。

## C 第二批增量复核（2026-10-19，宿主接线未完成）

平台c4/c5均按2dd5669d基线增量集成，应用前逐文件核对基线相同，主目录HEAD仍为8378000。Rust修复了prepare后停止旧播放清掉新目标的缺陷，GIF已按透明策略合成；主目录独立探针使用实际生产模块，7个受支持包载入、35个无效/不支持包拒绝，530张RGBA帧全部匹配，7个真实Animator高优先级切换全部成功。probe-results-c4.json及probe-output-c4/保留在target/c-stage-integration/。原定素材IPC、后台可取消加载、正式包接入Animator、二进制取帧及掩码复验尚未实现，本轮Rust单只交付底座修复和builtin帧协议，按整单要求退回补齐。

Vue/TS已提供素材面板、严格协议、取帧门及呈现逻辑；主目录243项前端和类型/实际生产构建通过，日志c5-frontend-tests.log、c5-build.log位于同一证据目录。尚未运行本批真窗；native-smoke新增素材场景的pending不能计为通过。

主目录合并后首次宿主测试74通过、1失败：Rust测试仍在共享JSON新字段上再次追加旧施工期字段。领队删除该重复追加，直接以共享JSON核对真实序列化字段；同版75项宿主测试全部通过，日志c4-host-tests.log保留失败，c4-host-tests-integrated.log为修正后结果。未通过放宽字段或旧协议兼容掩盖差异。

领队执行实际PetView组件脚本，使用可计数Canvas与RGBA缓冲替身复现 **P2：内置猫按1024显示尺寸生成源帧，替换时应用可控像素峰值20MiB，超过16MiB契约**。输入为320×320窗口、DPR=4，两次权威帧事件；源帧应保持描述中的320×320并在显示Canvas缩放。证据pet-render-probe.cjs及pet-render-red.json位于上述忽略目录；这是组件逻辑/分配尺寸证据，不是实际GPU/RSS测量。界面单须补真实PetView脚本回归。另须收口拖放区域位置检查、命令未知回执文案和空呈现加载时停止入口，不能把未收到回复说成旧素材确定未变。

本轮审码判官任务被平台安全筛查阻断，返回possible cybersecurity risk，没有产生独立源码审查结论；不得算通过。下一轮将审查限定为当前素材播放器、解析及界面生命周期的只读静态工程复核，不运行系统目录变更或构造攻击样本。既有素材路径与预算要求仍保留，未验证项不会据此取消。C保持施工中，尚无正式播放或最终全链/真窗验收。

## C 开工与首批施工（2026-10-19，未验收）

第一轮增量按平台基线b2751619集成到当前工作区，没有覆盖原D/A/B。实现单交付宿主素材加载/手写PNG和GIF解码/SequenceClipPlayer，验证单交付独立合成夹具；均尚未接入实际播放。队员素材8项自测及71项宿主测试使用临时TAURI_CONFIG，其结果不代表真窗验收。

领队在主目录生成并自检42个夹具，随后用忽略目录中的独立Rust探针调用实际生产模块：34个拒绝夹具均拒绝，8个有效夹具中7个载入；Adam7 PNG被明确拒绝，已将首版PNG范围冻结为8位非交错。对已载入夹具核对530张RGBA帧，GIF disposal样例的3帧与独立期望不一致；现已明确采用透明初始/透明清除策略，待生产实现对齐。该差异不得称为像素验收通过。

领队实际复现 **P2：切动作停止旧播放时清除了prepare的新目标，随后start报NoPreparedClip**，7个已载入包的真实Animator高优先级切换全部复现。实现单退回修复，不能改变Animator既有调用顺序。证据位于target/c-stage-integration/probe-results.json及probe-output/；正式回归须补真实Animator切换/重播，不能只独立调用播放器的首次start。

领队在主目录未覆盖TAURI_CONFIG、保留现有实际dist的条件下运行素材8项定向测试通过，日志target/c-stage-integration/material-unit.log；这说明已有回归未覆盖上述反例，不改变退回结论。文档与diff检查通过，基线哈希确认除新增素材/夹具及预期文档/main模块声明之外，既有B源码和依赖清单未变化；未运行本批最终全链或真窗。

独立只读契约预审无P0/P1，提出3项P2：GIF逻辑画布及前端副本预算、同包重播/掩码作用域、加载并发/失效/退出调度。领队已在GATEWAY补预算与跨端契约；这是规格收口，尚未以代码或真窗证明关闭。下一轮同时修复Rust并接宿主、实现Vue呈现与控制、对当前素材底座作独立源码审查。

按既有D→A→B→C授权开始阶段4/C。领队已核对当前AGENTS、计划、GATEWAY、MEMORY及下方B最终验收；主目录HEAD仍为8378000，D/A/B及领队收口修复全部保留在未提交工作区。首批冻结目录包/清单、PNG序列与GIF、硬预算、唯一时序和释放边界，接口见GATEWAY；尚未据此宣称真实解码、正式播放或任何新增测试通过。

先交付宿主素材适配与真实序列播放器，并准备可独立核对的合成像素/时长夹具；随后接入主窗及宠物呈现，进行独立分级审查和主目录全链/真窗。所有验证继续只用显式临时data-dir及合成数据，不新增依赖、不启动真实daily/服务、不清理A保留夹具，不自行commit/push/建分支。B最终结论保持如下。

## B 阶段验收（2026-10-19）

**阶段3/B已完成Windows工程及合成回环范围。** 受信伙伴注册/创建、稳定实例ID、档案/人设/模型配置版本绑定、角色切换和归属恢复已交付。两个伙伴的记忆、会话、草稿、配置、凭据和迟到结果隔离；新角色不继承私密经历，API Key与发送许可不随档案恢复。身份独立于显示名及宠物呈现，正式素材切包由后续C实现并继续保持该不变量。

独立分级审查发现的阻塞均已处理。最终整体复核确认此前P1/P2关闭，仅留下提交前等待期间表单正文/保护版本错配；领队补修后，再次只读窄复核以真实生产组件22/22验证通过，确认该唯一P2可关闭、未发现新的可复现阻塞。最后复核期间源码哈希零变化；没有把领队测试说成队员重跑，也没有把合成静态页构建说成真窗验收。

最终主目录fmt、workspace/all-targets Clippy（-D warnings）、workspace test/build、严格Rustdoc、文档及diff全部通过，Cargo使用locked/offline。独立Rust清单1380项（含1项已有手动探针忽略）；前端214/214、类型检查及实际Vue生产构建通过。同版真实WebView2 **66/66通过**，11实例全部正常退出，无强杀、身份不符或残留。逐命令日志/退出码位于 `target/b-final-gates/`，真窗报告为 `target/native-smoke/native-smoke-2026-10-19T13-04-12-027Z.json`；忽略目录缺失时以本节持久结论为准。

交付边界保持：最多8个伙伴，共用同一LocalMemory权威和原根64会话、256活动/待退役段、16MiB原文预算；每执行代际64事件/65536字符/8正常片段、30天正常/7天回收及LocalMemory100000操作/256MiB不变。注册表单帧256KiB；`buddies.v1`为B非秘密档案权威，onboarded/candidate/pending和旧存档缺失均保档拒绝，不能从旧入口创建空memory覆盖。候选同步等级及清理阶段如实返回，Unknown只开放既有实例的受限处置，不重发或解锁新业务。A的持续分代、TTL、退役域和逐会话草稿水位保持。

主目录HEAD仍为 `8378000`，成果全部保留在当前工作区，领队没有commit/push/建分支。相对B开工基线，Cargo和前端依赖清单/锁文件零变化，无新增第三方依赖；核心零第三方依赖、I/O留适配/宿主。验证仅用显式临时data-dir、合成身份/profile及回环，未启动真实daily或真实服务。真实模型、IME、多屏/混合DPI、托盘鼠标点击、实际磁盘满/掉电和非Windows未验；Windows目录耐久沿用FileSyncedDirectorySyncUnavailable，不宣称突然掉电事务保证。

下一阶段为已授权的 **4/C正式素材包与播放器**，按现行计划接力，无需再次询问开工。E/F/G、A3及真实RAG质量阶段继续暂停。以下施工期间的“待修/待验”记录保留溯源，以本节最终结论为准。

## B 收口审查后的表单等待修复（2026-10-19）

最终只读审查确认此前缺memory、陈旧Quit、最终回执、pet呈现、CandidateCommit、Unknown受限处置、候选同步及两项旧前端反例已关闭；仅留下创建前等待聊天同步时正文与保护版本分属两次编辑的P2，没有发现其他可复现P0/P1/P3。

领队补创建和改名两种操作的正式回归，实际复现聊天同步等待中提交旧正文并使用新管理版本；等待中未确认管理同步也纳入保稿及显式重存验证。修复将正文对应的表单快照、编辑信号、同步实例及版本统一捕获在首次await前，在后续边界复验；改变即取消旧提交，保留新稿和dirty，显式重存才发送新正文。没有扩大协议或权限。四项针对性回归全部通过，完整前端214项及类型/生产构建通过；红/绿证据为 `target/b-stage-integration/final-form-wait-red.log` 和 `final-form-wait-green.log`。

Rust源码、依赖与锁文件未因这次修复改变。全workspace门再次通过，实际Vue产物顺序重建进Tauri后，同版真窗 `target/native-smoke/native-smoke-2026-10-19T13-04-12-027Z.json` 为66/66通过，11实例正常退出、无强杀或残留；最终日志仍在 `target/b-final-gates/`。最后窄复核22/22通过，包括真正进入管理flush后的复验；确认唯一P2关闭且未发现新阻塞，正式结论见本页B验收。

## B 最终候选验证（2026-10-19，待独立收口）

当前候选已完成受信角色注册/创建、稳定实例ID、档案/人设/模型版本绑定、切换及恢复；同一BuddyStorage保留有界应用实例并共享原有LocalMemory和全根预算。新角色无私密继承，凭据与发送许可按实例仅留进程内，恢复默认关闭。主窗业务、窗口和退出链均绑定完整context；buddyCommit区分本次提交与无关迟到结果，事件/回复共用受控消费。阶段C素材尚未开始。

最后主目录验证已全部通过：

- fmt、workspace/all-targets Clippy（-D warnings）、workspace test/build、严格Rustdoc、文档与diff；Cargo全部locked/offline。独立测试清单1380项，含1项原有手动探针忽略，不将子进程重复汇总另加到独立清单。逐命令日志、退出码及清单位于 `target/b-final-gates/`。
- 前端214项、类型检查和真实Vue生产构建通过；最终Tauri使用此实际产物构建。正式回归保留A的4101轮、16恢复、260代及TTL截止等号场景，并覆盖双伙伴、旧入口缺档、候选准备/发布故障、Unknown受限处置、完整context与全伙伴退出。
- 同版真实WebView2 **66/66通过**，11实例全部正常退出，无强杀、身份不符或残留。报告 `target/native-smoke/native-smoke-2026-10-19T13-04-12-027Z.json`。覆盖两个伙伴的记忆、同局部会话ID下的消息/草稿、配置/版本、创建/改名、往返切换和重启不恢复Key/许可；窗口缺/旧context、陈旧Quit、原生关闭pet后主窗按钮恢复、Unknown确认退出及D/A主链均通过。
- 主目录HEAD仍为 `8378000`；所有成果在当前工作区，领队没有commit/push/建分支。相对B开工哈希清单，Cargo及前端依赖清单/锁文件零变化。没有新增第三方依赖，核心继续零第三方依赖，I/O留适配/宿主。

最后两次领队补修（四个审查反例与CandidateCommit误映射）均先红后绿；本候选仍须最后独立复核，当前不宣布B验收完成。Windows目录同步不可用继续按FileSyncedDirectorySyncUnavailable报告，实际掉电、磁盘满、真实模型、IME、多屏/混合DPI、托盘鼠标点击和非Windows未验。所有数据/窗口验证仅显式临时data-dir、合成身份/profile及回环，未启动真实daily或真实服务。通过后接续已授权4/C，不开启E/F/G、A3或真实RAG质量阶段。

## B 第六批集成与最终门（2026-10-19，独立收口审查待执行）

c16按 `3af7e657`、c17按 `16d57d5e` 增量集成，两基线源码差异为空。Unknown管理元数据同步、候选同步等级与独立清理阶段、两项前端P2已补；前端210项及类型/构建通过。领队依据最新只读审查追加四项正式反例，均先实际失败：旧chat无settings且缺memory被重建、陈旧Quit退出新伙伴、最终Quit回复缺完整丢弃回执、pet显隐被误拒绝。

领队完成四处窄修复：首次接入/旧open共用已有存档证据检查；退出请求在关联确认或副作用前复验完整context；完成全部草稿提交后返回最新快照；无业务context的pet显隐走限定呈现路径，不能借此隐藏main。宿主62项通过，缺memory与旧原文恢复针对性回归通过。旧原文合成夹具补齐本应存在的原始memory日志，不放宽恢复门；缺日志反例独立保留。红测与绿测日志在 `target/b-stage-integration/leader-*-red.log`、`leader-*-green.log`。

本批全workspace门已在主目录通过：fmt、全目标Clippy、test/build、严格Rustdoc、文档及diff，Cargo使用locked/offline，逐命令日志和退出码在 `target/b-final-gates/`。真实WebView2报告 `target/native-smoke/native-smoke-2026-10-19T06-26-29-590Z.json` 为66/66通过，11实例正常退出、无强杀/残留；新增陈旧Quit实际拒绝与原生关闭pet后主窗按钮恢复通过。仅使用显式临时data-dir/profile与回环。

领队送审前继续检查新增错误包装，复现CandidateCommit被宿主默认映射成NotExecuted：候选及pending已落盘而回复仍称未执行。已增加真实Publish阻断回归并先红后绿，映射改为保留Unknown；错误链和候选同步等级保持。日志 `leader-candidate-red.log` / `leader-candidate-green.log` 位于上述集成证据目录。正在最后映射修复后重新执行全链与同一真窗脚本，最后改动仍须独立收口复审；B暂不验收、不接力C。

## B 第五批集成复核（2026-10-19，真窗61通过/2失败）

平台c13按 `5a38fbc7`、c14按 `cec703d4` 基线增量集成，两基线间源码差异为空。旧公共入口统一门禁、窗口上下文、退出错误/最新快照、Unknown投影与受限面板关闭已接线。领队核查还发现主窗缺context仍有补取当前值的回退，已删除show/hide及quit的回退；缺字段须明确拒绝，待补真窗负向断言。主目录HEAD仍为 `8378000`；前端205项及类型/构建、Rust宿主58项与适配57项通过，实际Vue产物编入Tauri，Cargo使用locked/offline，日志 `target/b-stage-integration/round5-*`。

真实WebView2报告 `target/native-smoke/native-smoke-2026-10-19T05-07-43-556Z.json`：61通过、2失败。两个伙伴创建/切换/改名、同局部会话ID隔离、私密记忆、配置、人设及重启无Key/许可、全伙伴Quit链通过。发布Unknown重读后的脚本断言将已关闭面板中不存在的Apply按钮（null）误认为解锁，实际unknownLock仍true、发送仍禁用；需按不可操作及后端拒绝验证。另一失败为存储Unknown实例的退出确认链超时：前端flush管理元数据仍被普通业务门拒绝。该实例使用了测试自身PID的强制清理，报告即时残留列表含PID25624，领队随后按PID核查已不存在；本轮不能报告全实例正常退出。

独立审查确认重复签发/无界候选根和Unknown受限处置在源码/合成范围已收敛，新增两项组件P2：同步等待后旧切换意图借新修订、创建成功事件先到清掉提交后新编辑。另指出候选目录同步结果未报告、清候选错误阶段误称Publish。领队依据既有GATEWAY F.4/F.5和MEMORY确认B沿用Windows FileSyncedDirectorySyncUnavailable边界；此前“耐久”措辞不应解释成新增掉电事务保证。候选阶段仍须返回真实同步等级、实际同步失败不得继续；严格掉电防重签未实现且不作验收结论，不以目录同步不可用禁用Windows创建。

下一轮修复两项前端P2、Unknown元数据/退出闭环及候选回执/错误阶段，补缺context负向验证，然后最终全链与独立收口审查。B仍未验收，不接力C。

## B 第四批集成复核（2026-10-19，真窗49通过/8失败）

本轮单号1/2（平台分支c10/c11）按基线 `0bb6ca5e` 增量集成；界面单越界修改的专题文档未直接合入，由领队统一维护。候选创建标记、注册表Unknown的受限处置入口、buddyCommit签发与前端消费已接通。主目录前端204项、类型/构建及两份领队探针通过；Tauri使用实际Vue产物重新locked/offline构建，没有采用队员的合成静态页配置作为窗口证据。主目录Rust宿主57项、适配56项回归通过，Cargo使用locked/offline，日志 `target/b-stage-integration/round4-*`。

真实WebView2报告 `target/native-smoke/native-smoke-2026-10-19T03-22-20-568Z.json`：49通过、8失败，11实例全部退出码0，无强杀、身份不符或残留。D模型保存、Key清理、记忆CRUD/召回、恢复与多数A会话/退出链恢复通过。失败包括：发布Unknown的有效发送许可投影仍显示开启、存储Unknown时无法关闭管理面板，以及B脚本的版本正则双重转义和无效IPC记录钩子；后者留下创建表单并使后续创建/切换/改名/重启断言连带失败。B两伙伴真窗链尚未验收，不能把这些失败都归为脚本问题。

独立宿主审查确认缺档P1可从旧公共入口绕过：旧配置读/存/应用打开只查buddies.v1，漏掉onboarded等证据。另有三项P2：主窗窗口命令补取最新context而非保留发起context；管理丢弃后的handle_exit错误被吞；全伙伴Quit返回早于最终提交的旧快照。领队核对新版这些路径仍待修。新候选/受限处置修复也仍需独立复审。下一轮修复剩余公共入口、窗口/退出链与真实回归脚本；B不验收，不接力C。

## B 第三批集成复核（2026-10-19，存在阻塞）

本轮单号1/2（平台分支c7/c8）按基线 `218335c7` 增量集成；主目录HEAD仍为 `8378000`。Tauri启动持有BuddyStorage，接入伙伴context、目录/配置、每实例凭据与请求所有权和全伙伴Quit预检。首次接入标记 `buddies.onboarded` 及缺注册表拒绝已实现，尚需本轮独立复审。主目录宿主56项、前端196项及前端类型/构建、Tauri locked/offline构建通过；两份领队组件探针通过，旧管理队列不再换用r5。日志 `target/b-stage-integration/round3-*`。

独立存储审查确认领队实际presetId和版本顺序小修、旧settings权威修复已关闭；新增两项P1仍阻塞：创建先准备身份/原文，发布失败后丢掉候选并允许重试，审查合成63次失败耗尽共享会话额度；注册表Unknown同时拒绝既有应用的回执收口、草稿检查/显式丢弃与撤权。当前宿主只验证“Unknown下拒绝退出”，尚未提供用户确认后可正常退出的受限处置链，不能算完成退出保护。

主目录真实Tauri/WebView2尝试启动于 `2026-10-18T18-57-24-243Z`，只使用显式临时data-dir、合成profile和回环。日志实际复现模型保存成功后前端未消费结果、密码输入/管理dirty保留，继而影响记忆入口与正常退出；旧settings故障夹具亦已不适用。该轮没有生成最终JSON报告，不能汇报通过数量或正常退出总数；续接时进程核查未发现该轮宿主或native-smoke进程残留。日志保留失败事实，不作为完整真窗验收。

后续修复须区分本次提交造成的修订推进与无关迟到快照，补无正文的buddyCommit回执和受控编辑协调；共享JSON与GATEWAY已冻结新字段，尚待两端实现，旧测试当前需要同步。继续修两项存储P1并进行独立宿主审查，B未验收，不接力C。

## B 第二批集成复核（2026-10-19，宿主待接线）

本轮单号1/2（平台分支c4/c5）按基线 `49b579eb` 增量集成，主目录HEAD仍为 `8378000`。BuddyStorage现持有共享LocalMemory和根锁，缓存各伙伴应用；旧settings读取统一到B档案，保存明确拒绝；多行人设与新建/改名表单退出保护已补。领队生产组件表单探针现通过。前端192项与类型/生产构建通过，主目录Rust应用65项、适配51项通过，含A长回归，Cargo使用locked/offline；日志 `target/b-stage-integration/round2-*`。

独立审查对上一集成版本确认两项P1、两项P2及一项版本校验建议。领队复核新版：旧入口第二配置权威已修改；注册表缺失仍进入首次初始化分支，待修。恢复后的预设目录仍硬编码daily-chat、异常版本关系仍可恢复，领队先以正式回归复现两项失败，再修为实际presetId和版本顺序校验，随后上述Rust回归全绿；这两处最后小修尚未获独立复审。

前端旧管理队列借新修订问题仍存在：新版真实组件探针 `target/b-stage-integration/leader-buddy-queue-probe.cjs` 复现同伙伴r4的两次编辑，第一份在途、第二份排队，收到r5快照后第二份旧编辑使用r5发出。需将队列及异步消费绑定完整原始context，并保留当前未保存文本，不能仅比较伙伴ID。已有192项通过不关闭该反例。

下一批完成Tauri HostWorker：复用BuddyStorage、精确命令/邮箱context、每实例配置凭据/请求所有权、全部伙伴Quit保护和全局快照修订；同时修注册表缺失与前端队列。独立审查继续检查共享存储副作用和故障处置。B未验收，尚无B真窗或最终全链结论，不接力C。

## B 首批集成复核（2026-10-18，底座与界面待补强）

单号1/2均按平台基线 `7084ace3` 的增量应用；集成前核对开工259个源码文件的SHA-256，零差异，保留A全部最后补强。主目录HEAD仍为 `8378000`，没有领队commit/push/建分支。单号3只读复审A冷打开预算、退役域绑定与TTL轮转未发现新增阻塞，其RawLocal26项和适配38项是该队员实跑；不是B验收。

主目录前端181项及类型/生产构建通过，Rust应用/适配定向回归通过（含4101轮和260代回归，Cargo使用locked/offline）。日志位于 `target/b-stage-integration/round1-*`。领队复核保留以下补强，不因单元测试通过宣布B完成：

- Rust底座的单活动应用锁方式尚不能直接支持切换保留各伙伴应用草稿与全伙伴Quit；下一批改为同宿主有界多应用、共享同一个存储权威及根锁，保留全根额度。
- 新注册表及身份构造拒绝所有控制字符，但D/A模型人设已接受换行；需保留合法多行人设的创建、配置与旧档恢复，同时前后端统一Unicode标量边界。
- 前端新建/改名表单未纳入管理草稿观察与退出保护。领队真实生产组件探针 `target/b-stage-integration/leader-buddy-form-probe.cjs` 复现：输入未提交伙伴名称/人设后没有任何dirty通知。须补精确表单种类/版本绑定，保存不能先撤掉保护，更新编辑和失败回包不得清稿。

宿主尚未接B，真窗与全链未运行；共享JSON夹具的新字段会要求下一批Rust同步。配置发布失败矩阵、档案唯一权威及存储持有边界已补入GATEWAY；下一轮继续施工并独立审查，不接力C。

## B 开工核对（2026-10-18，施工中）

已核对AGENTS、现行D→A→B→C计划、网关/记忆契约和下方A最终验收。主目录HEAD仍为 `8378000`，既有D、A和领队最后补强均保留在当前工作区；本阶段尚未完成实现或新增验证，不沿用A测试数量声称B通过。

首批冻结受信伙伴身份/版本注册、全主窗命令的伙伴上下文、界面缓存与异步隔离契约；Rust底座、Vue界面及只读复核分单。注册表和宿主组合须保留旧档案归属、A的全根容量/Unknown/逐会话草稿与全应用退出保护；API Key和发送许可不随档案恢复。独立复核另覆盖A最后未获队员复审的冷打开预算、退役域绑定与TTL片段轮转。验收后才接力4/C。

## A 阶段验收（2026-10-18）

**阶段2/A 已完成 Windows 工程及合成回环范围。** 持久化宿主支持新建、切换、归档逻辑会话，保留旧Unknown并显式另开隔离会话；原文与记忆所有权、留存期限及提交回执保持。草稿按会话由应用持有，CloseChat只丢弃当前草稿，Quit保护全部会话及管理草稿；版本化逐会话丢弃水位防止迟到回包/重读复活旧稿。核心未引入第三方依赖，I/O仍在适配与宿主。Cargo.toml、Cargo.lock及前端package-lock与A起始基线一致，主目录HEAD仍为8378000，领队未commit、push或建分支。

独立审查各轮发现的阻塞均已处理。最后收口审查（单号19）确认其余重点，留下冷打开重复读取与公开退役续删域绑定两项P2；委派额度耗尽后，领队完成生产修复及正式回归，并额外复现/修复长间隔TTL的第九片段拒绝。最后补强没有再次获得队员复审，以领队源码核对、针对性反例及最终全链为收口证据，不声称队员已审过这些最后改动。

最终主目录验证：

- fmt、workspace/all-targets Clippy（-D warnings）、workspace test/build、严格Rustdoc全部通过，Cargo使用`--locked --offline`；Rust输出统计 **1342通过、1项已有手动探针忽略**。前端 **153/153**、类型检查及生产构建通过。日志与逐命令退出码：`target/a-final-gates/`。
- 正式回归包含单实例4101轮、16次逐次恢复、超过260代退役、24轮TTL截止等号间隔聊天、正常/回收/最终期限及收紧后重启、旧v1未结证据与隔离新会话、旧/跨会话票据、撤权、归档重启、关闭/退出竞态、分步I/O失败和预算背压。冷打开/投影实际只读取一份帧；公开续删拒绝其他域及改变的授权修订并保留现场。
- 真实Tauri/WebView2 DOM smoke **49/49通过**，9个实例全部正常退出，无强杀、身份不符或残留。覆盖超过旧32轮、会话及草稿隔离、Unknown后新建且不重发、归档及恢复、明确丢弃后重读/切换不复活、全会话Quit保护，以及D既有配置、记忆、诊断和恢复场景。报告：`target/native-smoke/native-smoke-2026-10-18T14-10-21-332Z.json`。只使用显式临时`--data-dir`、合成profile/身份和进程内回环，没有启动真实daily存档或真实模型服务。
- 最终专题文档同步后另跑文档UTF-8、路径/锚点及diff检查；没有把未执行的GUI、真实模型、掉电或跨平台验证写成通过。

容量与恢复的实际交付边界：

| 所有者 | 本阶段治理及仍有的硬限 |
| --- | --- |
| 应用/执行代际 | 原64事件、65536字符及8正常片段保持；按真实登记与实际退款结算，下一轮前封存轮转，TTL片段也计入。逻辑目录最多64项，不自动删除会话。 |
| Agent、入口、原文许可/导入账本 | 随独立执行代际退役，旧句柄及任务不恢复；不抹除旧库正文/水位换容量。Workflow逐轮析构，MemoryTask仍无累计登记表。 |
| 原文/冷历史 | 正常30天、回收7天；根最多256个活动/待退役段、16MiB（含pending、目录、gate及候选峰值）。最终到期段受控退役，未到期满额明确背压；完成gate仍计费，非无限磁盘承诺。读取最多128消息，并限制64段、1MiB实际帧读取、512事件正文、1MiB解码正文。 |
| 诊断 | 运行/别名额度按独立代际轮转，历史缺口显式展示；诊断故障不改业务结果。 |
| LocalMemory | 保留同一权威后端、幂等日志、来源及版本水位；100000操作/256MiB硬限仍在，确定追加前容量拒绝为NotExecuted，未实现日志压缩。 |
| 纯内存宿主 | 有原文账本时明确背压，不默认落盘或仅留展示文本清容量；持续分代验收针对持久化宿主。 |

目录载荷为v2（文件名仍`sessions.v1`），区分`externalUnknown`与`recoveredUnsettled`；原文帧/RawSnapshot仍为v1。恢复先耐久保存所有未结概要再净化，缺证据Unknown不获隔离资格；旧v1合法未结证据可支持新建，但不证明实际外发。原文检查点与目录不是跨文件原子事务。退役gate版本2绑定完整稳定域及授权修订；缺少对应阶段回执的中断保档拒绝，Windows父目录同步不可用时回执如实报告。

未验范围：真实模型、真实IME、多屏/混合DPI、托盘菜单鼠标点击、非Windows平台、实际磁盘写满及掉电。一个队员合成临时目录清理被工具策略拒绝，保留记录见下一节；不涉及daily或运行进程残留。以上历史“待修”记录保留溯源，当前结论以本节为准。下一阶段为已授权的 **3/B角色档案与实例管理**，完成后接续4/C正式素材；E/F/G、A3和真实RAG质量阶段不启动。

## A 领队最后补强（2026-10-18，最终门执行中）

旧v1隔离出口已集成：目录内部版本2分别保存外部Unknown与 `recoveredUnsettled`，有效原文恢复证据在净化前提交；无证据Unknown、坏档/pending、未完成恢复及撤权仍拒绝。单号18的回收区/失败后恢复等定向回归通过，最终全链尚在执行。

独立收口复审（单号19）认可其余重点，留下两项P2；委派额度耗尽后领队补做：冷段 `open_projection` 打开即受预算约束，直接返回同一持锁帧计划供投影使用，移除打开时的额外完整读取；RawLocal退役gate版本2写入完整稳定域和授权修订，公开续删接口及每步guard复验一致，编码实际尺寸也计入根峰值。新增正式回归分别测量完整冷打开/投影的实际帧读取次数，验证超预算坏帧零读取，以及另一域/不同授权修订拒绝、同域重新鉴权成功。RawLocal26项通过，适配相关回归通过。

领队对容量清单补测长间隔聊天，又实际复现第九个TTL片段被拒绝；已按真实Registration.session句柄累计数在原8片段额度前轮转，配套24轮截止等号间隔聊天回归通过，保留48条消息且仅产生3个存储段。未调大额度、不丢原文或清应用全局计数。

队员首次测试失败留下的 `buddy-synthetic-5a4de27264e50261156f5bdfab494bd0` 合成临时目录，清理曾被工具策略拒绝；领队确认其仍在系统临时目录，保留现场，未尝试换用其他删除途径。该夹具残留不等于宿主进程残留，不影响用户daily存档。

## A 第六批集成复核（2026-10-18，收口审查中）

第五批的五项修复已增量集成：全部未结交互汇总、清理前发布未知概要、维护目录回执合并、确定发送准入前置及持锁帧计划复用。逐会话草稿水位同时集成；领队移除缺 `chatDraft.sessions` 的旧形状兼容与消费者回退，同步测试夹具，严格协议下153项前端测试、构建和领队丢弃探针通过。主目录fmt、workspace/all-targets Clippy、workspace test/build、严格Rustdoc、文档/diff检查通过，Cargo使用locked/offline，Rust输出统计1336通过、1项已有手动探针忽略；日志及退出码在 `target/a-final-gates/`。该候选真实WebView2 DOM **49/49通过**，9实例正常退出、无强杀/残留，报告 `target/native-smoke/native-smoke-2026-10-18T13-05-26-724Z.json`。Cargo.toml、Cargo.lock与前端package-lock同A起始基线一致。仍有下述旧格式出口与独立收口审查，当前不宣布A完成。

领队进一步核对原目标：完整恢复确认的旧v1未结原文也应支持显式另开隔离会话；单独Unknown目录标记仍不够、存储未知仍拒绝。当前新格式恢复有此出口，旧格式因无新目录证据仍被禁用，需补恢复请求证据的持久化及针对性回归，不得声称已证明实际外发。GATEWAY已澄清这一差异。

本轮独立退役审查单被平台内容审核标记为可能涉及网络安全风险，未产生审查结论；将改派仅本地源码及现有合成回归的质量复核。A须在该复核及最后修复/全链完成后验收，仍不接力B。

## A 第五批集成复核（2026-10-18，最终边界继续修复）

退役续删授权/锁/帧绑定及聊天草稿丢弃回执已增量集成；前端150项与构建在主目录通过。退役改为当前授权的open阶段续做，原文层提供持锁校验与分阶段删除回执；缺失文件但没有对应阶段回执时保档拒绝。该改动仍需最终独立复审，不把队员全链与真窗报告当成主目录最终验收。

六项恢复修复的独立复审仍有五项阻塞：最近交互算法漏掉较早未结；启动先净化、后发布未知概要，后续建段失败再试会丢失证据；部分冷维护退役的目录回执被上层丢弃；关闭发送许可后Send仍先轮转再报NotExecuted；preview及重复投影的实际读取/解码超出声明预算。严格期限成功恢复不复活、8B候选增量峰值、零条读取与同时间戳顺序已通过独立复验。

领队新增组件探针又复现聊天回执消费的跨会话遗漏：A丢弃后B已有较新编辑，迟到的首份快照包含A回执但全局修订已前进，消费函数直接跳过并标记已消费；切回A时旧稿恢复并自动set_draft。探针 `target/a-stage-integration/leader-discard-probe.cjs` 直接运行生产Vue脚本，失败断言保留。须用有界按会话丢弃水位和缓存同步版本收口，不能仅比较全局最新修订。A仍不验收。

## A 第四批集成复核（2026-10-18，续删与草稿回执待修）

六项恢复/预算修复已按队员基线增量集成：正文显示之外的交互证据、启动收紧期限提交、RawLocal净化预演、明确维护背压、发送/轮转联合预检和受限历史读取。领队在主目录运行适配层与RawLocal定向回归通过；本次命令跳过此前运行过的4101轮与260代长测，最终全链仍须在最终代码上执行。日志 `target/a-stage-integration/rust-r4-targeted.log`。前端未变，本批没有重新声称真窗验收。

独立审查新增两项阻塞：

- **P1：退役重启续删只凭目录标记，绕过当前原文授权、帧及段锁。** 合法RawLocal写者在退役标记之后向原段写入未到期正文并持锁时，重开目录仍删除；坏帧也被删除。领队核对 `open_directory_inner → finish_pending_retirements → remove_retired_segment_files` 路径。必须绑定原域及已净化帧回执，并取得当前授权、保持精确段锁、复验当前帧后再删；变化/坏档保留现场。默认GUI并用触发未证明。
- **P2：CloseChat明确丢弃后的旧前端会话草稿缓存复活。** 独立真实组件脚本复现：确认丢弃后重开并重读，同会话旧缓存自动派发set_draft。须按版本消费权威聊天丢弃回执并失效旧同步凭据，不能仅凭空快照清稿，也不能清掉更新编辑或其他会话。

该审查未发现Quit版本/意图/取消、Unknown本地结算和纯内存账本背压的新问题。A仍未验收；退役续删和丢弃回执修复、恢复改动独立复审及最终全链/真窗之后再接力B。

## A 第三批集成复核（2026-10-18，恢复边界待收口）

草稿权威与显示缓存分离、隐藏生命周期前置检查、全部会话草稿的Quit版本确认、截止等号Unknown本地结算及冷段退役已集成。纯内存模式不再以丢弃原文账本清容量。主目录应用/宿主定向测试、前端144项与构建通过；队员Rust门中的临时TAURI_CONFIG仅用于构建检查，领队真窗使用实际前端bundle重新构建，不将该临时配置当作GUI验证。

真窗报告 `target/native-smoke/native-smoke-2026-10-18T08-49-01-957Z.json` 中46项通过、1项脚本断言失败，9实例全部正常退出、无强杀/残留。新增Quit全会话草稿保护通过；唯一失败是脚本在明确保留旧Unknown会话草稿后仍要求退出无确认。领队已把断言改为必须确认保留草稿的丢弃，复跑 **47/47通过**，9实例均正常退出、无强杀/残留，报告 `target/native-smoke/native-smoke-2026-10-18T08-51-29-812Z.json`。上一批3项真窗失败已定位为提示选择器、失败场景残留草稿和遗漏面板丢弃确认，当前对应断言通过。这些窗口场景不覆盖下述新增恢复边界。

独立持久化审查新增六项阻塞，领队核对新版相关路径仍需处理：未结旧原文处于回收区时因展示过滤恢复Ready；收紧期限仅做只读投影未耐久，较宽政策重启可再读；冷维护按旧帧预检低估候选增量；容量阻塞静默break丢失原因；分代真实提交后发送预检失败却报NotExecuted；历史先读取全部段再截128条。前五项有队员合成探针，最后一项为源码证据；不是主目录新复现结论。真实Windows目录替换拒绝的独立探针保留了Unknown、pending和原文回执，实际掉电/磁盘写满未验。修复及复审完成前A不验收。

## A 第二批集成复核（2026-10-18，仍有阻塞）

持久化分代与严格前端已按队员基线增量集成，主目录 HEAD 保持不变。新增目录/原文段与恢复链已能支持合成持续运行；领队重新构建前端及 Tauri，定向 Rust 回归（含4101轮单实例、16次逐次恢复、冷热期限、坏档与故障点）通过，前端138项与构建通过。日志位于 `target/a-stage-integration/`，这些结果不代替最终全链。

主目录真实 WebView2 DOM smoke 为40项通过、3项失败，报告 `target/native-smoke/native-smoke-2026-10-18T06-50-44-366Z.json`。已覆盖超过旧32轮、会话/消息隔离及 Unknown 后显式另开且不重发；失败为失败切换保稿、归档只读流程、存储未知后的面板流程，归档重启链未完成。7实例中6个正常退出，1个失败路径使用自身进程强制清理，不能算正常退出验收；脚本即时检查还报该PID未退出，领队随后按报告PID查询已无进程。真实模型、IME、多屏及其他平台仍未验。

独立审查及领队对新版复核保留以下阻塞：

- 隐藏后新建先改变会话再因面板不可见报NotExecuted，权威草稿仍从展示缓存读取，会发生串稿/丢稿。生命周期前置检查与草稿所有权须一起修复。
- 退出当前空白会话未纳入其他会话草稿；整个应用退出必须绑定所有待销毁草稿版本，关闭聊天仅处理当前草稿。
- 截止等号外部Unknown已保持未知，但专门失败分支仍没有本地终结及预留结算，不能据布尔外部证据就宣称可隔离。
- 前端已修正跨会话/撤权后的失败回填，但 `currentSessionStill` 仅比较ID，须补目录修订/交互代际，覆盖A→B→A及同ID新编辑。
- 冷维护只净化原文而未退役段引用，256段仍会成为累计上限；须按GATEWAY补受控退役且保留不可复用栅栏。纯内存切换重建运行时只留展示投影，也须核查原文/账本保留，不能用数据丢失腾出额度。

以上关闭、独立复审及主目录最终全链/真窗通过前，A不验收、不接力B。

## A 第一批集成复核（2026-10-18，施工中）

领队按各单基线应用增量补丁，保留主目录既有未提交成果，未提交/推送/建分支。首批 Rust 提供逻辑会话目录、预期会话/修订校验、分会话草稿及归档只读；当前持久化仍拒绝生命周期操作，尚未完成执行代际轮转或持续运行验收。截止等号外部 Unknown 的专门路径及 checkpoint 前留存维护已加入，不能据此宣布所有未知与恢复场景已关闭。

主目录定向验证：moe-chat-app 49 项、Tauri 44 项通过。Vue/TS 增量集成后前端 136 项中 130 通过、6 失败：共享夹具已合并会话必填字段，前端仍保留旧快照兼容与旧夹具假设，须统一为冻结契约；尚未运行本批全链或真实窗口。两份增量补丁在 `target/a-stage-integration/`，队员报告由平台留档。

领队补充：按 send 操作名将所有 Unknown 归入会话不足以区分保存失败，须由应用输出 `sessionIsolationAllowed` 并在命令边界复验；切换不能解除全局未知。只读审查确认 LocalMemory 容量在日志追加前拒绝，现有适配却一律映射 Unknown，须保留准确背压；该项为源码证据，尚未跑日志硬限探针。持久化分代顺序、旧格式接入及各层硬限已收口到 GATEWAY，下一单集中实现。A 未完成，不接力 B。

## D 阶段验收（2026-10-18）

**阶段1/D 已完成并通过 Windows 工程与合成回环验收。** Tauri 新壳实际接入模型配置/显式发送许可、带票据的后台聊天、私密记忆增改查删、预设、诊断与本地保存恢复。旧宿主的真实 HTTP/文件适配提取至 moe-desktop-adapters，两端共用权威 LocalMemory/RawLocalStore；相对 Tauri 集成基线 c6b9fa3，锁文件仅新增该内部 crate，没有新增或升级第三方依赖。未读取真实用户存档、调用真实模型服务或自行提交/推送/创建分支。

此前独立审查和领队复核的 D 阻塞已关闭：设置保存按类型化 I/O 阶段及实际应用修改区分三态；确定记忆版本冲突保留错误链、零日志追加并允许刷新重编辑；外传许可明确覆盖人设/私密记忆/会话，密钥只留进程。管理编辑关闭保护、退出意图升级、版本化丢弃回执、撤权/释放后迟到回填均已配套回归。普通 confirm_close 必填 expectedIntent；确认前有界处理已受理编辑与退出意图，旧确认不能授权升级后的退出。

领队补充收口两处相关边界：即使退出邮箱没有请求，确认仍须先处理已排队的草稿；已释放组件在写展示缓存前拒绝回包，并清除快照缓存。正式测试分别驱动生产关闭协调入口和真实 Vue 组件脚本。组件回调回归直接断言释放后的编辑/快照缓存为空，并以未释放时失败保稿作为对照；没有开放生产私有 ref 检查后门。原生卸载场景验证按钮路径及权威记忆未覆盖，二者证据分开。

最终验证在主工作区运行：

- 前端 106 项测试、类型检查和生产构建通过；宿主 41 项回归包含在 workspace 测试中。
- fmt、全 workspace/all-targets Clippy（-D warnings）、workspace test/build、严格 Rustdoc 全部通过，Cargo 使用 --locked --offline；运行日志与退出码见 `target/d-final-gates/`。workspace 输出统计为 1276 项通过、1 项已有手动探针忽略，无失败。
- 最终真实 WebView2 DOM smoke **35/35 通过**，5 个宿主实例正常退出，无强杀、无身份核对不匹配、无残留。覆盖配置/无许可拒绝/发送与显示、记忆增改查删、修改后下一轮 HTTP 请求召回最新记忆且不含旧版本、确定冲突保稿与继续编辑、诊断、重启恢复、关闭/托盘取消与丢弃、Settled 保存失败、真实 Publish Unknown 重读不解锁。报告：`target/native-smoke/native-smoke-2026-10-18T00-14-19-410Z.json`，日志：`target/d-final-gates/native-smoke-recall.log`。模型为受控回环，数据根与 WebView profile 为隔离合成。
- 文档 UTF-8、路径/锚点、格式、git diff --check 随最终文档同步执行；未跟踪文件检查没有 node_modules、dist、测试编译产物或生成 schema 混入源文件。

真实模型服务、真实 IME、混合 DPI、多屏、托盘菜单鼠标点击以及非 Windows 平台仍未验证。Unknown 后另开会话、反复恢复容量和长期轮转属于已授权的下一阶段 A，当前仍不承诺持续日用；角色 B、正式素材 C 按顺序接续，E/F/G 与 A3 不启动。以下各轮“待修”描述为历史证据，当前 D 状态以本节为准。

## D 阶段第三轮集成复核（2026-10-18，界面链通过，竞态待修）

记忆冲突分类、配置异步回填与修订后的 DOM smoke 已集成。领队从当前源码重新构建前端及 Tauri，实际执行原生 smoke：33 项通过、0 失败，5 个宿主实例均以 0 退出，无强杀、无身份核对不匹配、无残留。报告：`target/native-smoke/native-smoke-2026-10-17T23-30-57-071Z.json`；日志：`target/d-stage-integration/dom-smoke-r3.log`。包括真实表单配置、无许可拒绝、合成回环发送/显示、私密记忆增改查删、版本冲突保稿及重编辑、诊断、重启恢复、关闭/托盘确认、Settled 保存失败及真实 Publish Unknown 重读不解锁。真实模型、IME、多屏及非 Windows 未验，不以这些测试覆盖下述未测竞态。

独立复审新增两项 P2，领队已核对生产循环和前端回调路径：

- **确认前未合并已经受理的退出升级。** worker 先清关闭队列、后取退出邮箱；已有 close_chat 管理确认时，quit_application 已入邮箱，旧确认仍可通过、清掉 dirty，继而退出。须在确认裁决的线性化点合并已受理意图并重验预期意图；不能简单提前执行退出，越过此前已接纳的草稿更新。正式回归必须走生产 worker 队列顺序，不能只测 associate_exit。普通聊天确认目前仅携带 discard，也要核查是否存在同类意图漂移，必要时同步明确预期意图的窄契约。
- **权威丢弃回执未在快照入口消费。** 宿主接受丢弃且发出 managementDiscardedVersion，但 invoke 回包丢失；前端仅在命令成功回调清草稿，留下本地 dirty=true、宿主 dirty=false，flush 仍可能自称同步。应按与本地编辑版本匹配的权威标记幂等清理并协调同步器；旧 ack 不得恢复脏状态，更新版本的编辑必须保留并重新保护。事件与响应任一先到、重读、隐藏重开都须一致，不能泛化成普通快照解除未知业务锁。

既有异步敏感缓存问题仍有遗漏：saveMemory 的失败分支在组件卸载清理后可重新写入捕获的 memoryEdit.baseText；当前配置回填的生命周期/代际保护不自动覆盖记忆回调。须补实际记忆失败路径以及同类回调的释放/撤权复验，保留正常失败保稿行为。以上问题关闭并完成最终全链前，D 不验收；A/B/C 尚未启动。

## D 阶段第二轮集成复核（2026-10-18，尚未验收）

第二轮生产修复与 DOM smoke 已合入工作区。领队重建前端与 Tauri，并用真实窗口、隔离数据根复验首轮两项 P2：settings.pending 阻断保存时现在返回 Settled，快照如实保留已改变的内存端点、关闭外传；管理记忆有未保存草稿时退出出现确认，取消保留原草稿，再次确认丢弃后正常退出码 0。证据为 `target/d-stage-integration/leader-repaired-probe.json`。这只关闭上述已覆盖路径，不替代全链或完整 DOM smoke。

独立审查新增两项 P2：旧模型配置成功回包可能在撤权后回填人设缓存；真实磁盘记忆的确定版本冲突却返回 storage_failed/unknown。前者在当前修复已增加撤权复验，仍须补实际异步回调回归，并使用当前有效快照，避免旧响应直接回填；后者尚未修复，PersistenceError::Memory(RevisionConflict) 在日志追加之前产生，应保留完整错误链并返回稳定的 memory_revision_conflict / NotExecuted，实际 I/O 和 RecoveryRequired 仍为 Unknown。不得按字符串或遍历任意嵌套错误猜测执行结果。

合并后 DOM smoke 首轮被测试自身的问题阻断：许可选择器仍要求旧文案“外传”，找不到已说明人设/记忆/会话的新许可框，随后发送和退出断言连带失败；正常退出失败后脚本丢掉活实例引用，留下持锁进程。领队按本轮报告 PID、二进制路径和隔离数据根核对后清理了唯一遗留实例，没有停止其他宿主。测试还将“内存变更但保存明确失败”一律要求为 Unknown，不接受合法的 Settled，并借确定版本冲突制造 Unknown；这些断言必须按三态证据修正，真正的 Unknown 需使用独立故障场景。不得为了全绿跳过断言、把已知失败算通过或改用直调 IPC 取代表单按钮。

### A 容量所有者清单

以下由独立审查给出，作为已授权 A 的设计输入；不表示已完成治理。具体 API 以相应 crate 当前源码为准。

| 所有者 | 当前额度与释放边界 |
| --- | --- |
| ChatCore | 64 事件、65536 字符；已有实际退款，无会话轮转，不能只重置计数。 |
| WorkflowRuntime | 通用实例额度累计、取消不删除；聊天每轮独占一个容量为 1 的运行时并析构，没有全局流程泄漏。 |
| AgentRuntime | 16 绑定、4096 已签发任务；撤销绑定不归还槽位，完成任务保留防重复登记。 |
| TrustedIngress | 默认 256 路由、256 活凭据、512 累计凭据；unregister_route/revoke_credential 移除活项，保留防重放记录。 |
| SessionRuntime | 正常区 8 片段、每片段 64 事件、总计 256 事件/65536 字符；回收区独立，maintain_retention/purge_fragment/empty_recycle 等只按既有许可释放正文。 |
| 原文能力/导入账本 | 管理能力、历史许可、导入记录各累计 64；撤销不移除登记，正文清理保留防重放栅栏。 |
| 记忆任务/读取状态 | MemoryTask 为调用方快照，没有 4096 项登记列表；cancel_tasks 推进代际。工作上下文/身份视图可移除，但版本水位保留，各版本表上限 10000。 |
| LocalMemory | 100000 操作、256 MiB 日志；删除/归档不回收幂等日志，恢复仍保留占用，无现成压缩接口。 |
| RawLocalStore | 单快照负载上限 16 MiB；检查点发布，析构释放文件锁，不能代替运行时容量治理。 |
| DiagnosticsService | 当前 64 事件、64 运行、128 别名；事件可淘汰，运行/别名累计；close_cursor 释放游标，disable/enable 清空代际并失效句柄。 |
| UiManager/宿主队列 | 关闭/强制释放完成才归还面板额度，失败经 retry_release；有界队列消费归还槽位，模型回交容量 1。关闭窗口不证明外部请求取消。 |

## D 阶段首轮集成复核（2026-10-18，待修复）

本轮将 Rust 宿主/共享适配和 Vue 管理界面两单合入当前工作区，尚未提交或完成 D 验收。领队执行前端生产构建及 91 项测试；首次集成 Rust 测试发现共享快照夹具字段被重复追加，删除 Rust 测试中的旧追加列表后，35 项 Tauri 宿主测试和 4 项共享适配测试通过。仅为针对性验证，未运行本轮全 workspace 门。

领队以真实 Tauri/WebView2、隔离数据根和合成配置复现以下 P2，探针及结果位于忽略目录 `target/d-stage-integration/`：

- **设置失败的执行证据错误。** 已应用端点 127.0.0.1:9 后，用占位 settings.pending 阻断下一次保存，再配置 127.0.0.1:10。宿主回报 settings_save_failed/not_executed，但快照中的内存端点已为 :10、磁盘仍为 :9。`configure_model` 先修改应用，后按中文错误消息是否含“结果未知”推断 disposition；这既不能证明未执行，也不能代替 I/O 阶段证据。须由适配层类型化表达保存结果、保留错误链，综合已发生的应用修改与后续处置给出真实结果。
- **未保存管理编辑未参与退出确认。** 在 Vue 的新增私密记忆编辑框实际输入合成草稿，聊天草稿为空，通过生产 quit 命令退出；进程直接以 0 结束，没有提供丢弃/取消确认。现有 PanelSwitchGuard 只覆盖管理面板切换；窗口关闭和托盘退出不知道这些本地草稿。需以不含正文的有版本脏状态接入宿主关闭协调，覆盖原生关闭、托盘退出、隐藏重开和确认过期，不能只在 Vue 的“关闭聊天”按钮加提示。

静态复核还要求补齐：发送许可文案明确覆盖人设、获准私密记忆与当前会话；完整 Chat Completions 端点提示；管理面板切换同步逻辑隐藏；明确业务 Unknown 不因读到较新快照而自动解除副作用锁。当前 smoke 主要直接调用生产 IPC，须新增真实 DOM 表单/按钮验收后才可称新界面接线完成。修复单负责生产实现，另一单只补集成 smoke，独立审查继续检查其余边界。

### A 阶段开工复核

只读审查单报告合成探针已复现：每次恢复后聊一轮，第九次发送被正常区 8 片段容量拒绝；Unknown 无另开会话入口；交互截止等号回交 Unknown 被本地取消回执改写成 send_cancelled/Settled；未接在线留存维护使过期片段导致检查点 RawExpired。领队已核对应用 SessionLimits、失败取消、检查点及预算退款路径；详细容量报告存于队员探针目录，未作为主目录已运行证据。

最新七阶段的 `refund_success` 已按实际回复退还字符预留，无正文终态也退事件额度，旧“每轮永占 4096 字、约十五轮耗尽”的问题已不适用于当前代码。流程运行时随每轮释放，不是全局累计泄漏；其余 Agent 绑定/任务、防重放、许可/导入、诊断运行/别名、工作上下文版本与原文容量仍须在 A 按所有者逐项处理。历史诊断记录不回写为当时已修复；产品仍未通过持续日用，归档、回收和删除不是同一操作。

## 流程基础库、聊天七阶段与呈现接口交付（2026-10-18）

用户明确要求流程控制作为上层功能的基础库，并连同前次呈现边界问题开始施工。本批已在当前集成副本完成代码、独立复审、针对性修复、全链门与原生 smoke；未自行 commit/push/建分支。通用基础库可独立复用，业务系统继续维护内部状态；没有新增第三方依赖或模型/渠道/工具权限。

- **基础库**：现有通用流程实现和测试实质迁至 `crates/moe-workflow-core`，生产依赖为空；定义、版本、容量、执行票据、失败/取消语义保持，运行层以 `moe_agent_runtime::Workflow*` 兼容重导出。独立测试覆盖非聊天文档处理流程、一实例等待时另一实例推进及跨实例/重复/取消后票据拒绝。具体聊天定义留在应用层，基础库不依赖 Agent、记忆、UI、网络或时钟。
- **真实节点接线**：`crates/moe-chat-app/src/services/turn.rs` 以 `WorkflowRuntime` 推进 `admission → prepare_input → request_wait → receive → parse → commit → publish`。线上与离线共用阶段定义，线上等待时保留执行票据，旧原生网络宿主仅携带不可变输入做 I/O，回到应用线程使用绑定本轮的 ExternalRequestTicket 交回结果；无不带票据的完成旁路。请求提交、最终业务权限和版本复验仍归已有服务。
- **解析与原文**：窄 ReplyParser 首版实现有界纯文本，RawModelReply 与 ParsedReply 区分原文、显示文本和表现提议。原始回复仍由原账本登记，测试验证自定义显示投影不会替换权威原文；没有引入标签语言、脚本、工具或新的原文落盘副本。
- **提交与展示**：发布节点保留私有执行票据，直到 ChatView::render 实际写入本轮投影令牌。隐藏/关闭导致发布失败时，节点 Failed、published=false，committed 与 business_outcome 独立保留；返回 display_failed/Settled，重开只恢复展示，不重发模型或重复登记，也不倒改已终结流程。published 证明应用展示门面发布，不证明 WebView 像素已显示；流程 Succeeded 也不证明业务结果已知。
- **执行证据与拒绝隔离**：AppError 的 NotExecuted/Settled/Unknown 在真实边界标记，错误链与 retained_error 保留独立存储/展示失败，任一未知副作用不冒充 Settled。错误/过期票据在 pending 消费前拒绝，不做检查点或展示刷新；修订号耗尽在业务执行前拒绝。领队额外复现并修复了“拒绝空 Send 仍借上一轮 committed 触发失败检查点”的问题，新增正式回归确保前置拒绝不写存档、不隔离正确状态。
- **独立审查新增 P2 已关闭**：已取得权威取消回执的解析/版本复验失败不再被外层覆盖成 Unknown；保留 Failed/send_cancelled，可显式发起新轮次，原请求不自动重发。无终态证据、实际 ModelOutcome::Unknown 或存储结果未确认仍隔离。诊断不再从 Text/Failed/Cancelled 猜测传输 Written/Failed/Cancelled：当前回调只有业务结果，外部传输记录为 Unknown，未扩大正文采集。
- **呈现接口**：退出邮箱在 submit/submit/take 路径保留 Quit 优先级；closeIntent 和 presentationRevision 让退出文案及仅宿主状态变化正确到达前端。错误 DTO 透传 disposition 和 public_message，前端移除错误码推断表，Settled 不再误标未知，等待回包断连保持 Unknown。播放进度经 Animator::playback_progress 读取，素材描述共用，合法/空闲/越界/故障显式区分，前端无第二套时钟；保留已有 HostPort 与平台命中适配。
- **针对性验证**：流程核心 11 项测试及 2 项 Rustdoc 用例、外部聊天 16 项回归、Tauri 宿主 28 项回归、前端 59 项测试通过。聊天用例覆盖等待进度、解析调用/失败、跨轮/跨实例/重复票据、撤权和版本变化、提交后发布失败、独立存储失败、前置拒绝不写盘及已知失败后的新轮次。另保留原 AgentWorkflow、旧原生回环与保存恢复回归，未将回环当作真实模型服务验收。
- **集成全链**：fmt、workspace Clippy（全部目标，`-D warnings`）、workspace test/build、严格 Rustdoc 均通过；Cargo 使用 `--locked --offline`。前端类型检查/生产构建通过。日志在 `target/workflow-interface-gates/`；文档编码、路径/锚点、迁移引用、diff 和新增源文件文本检查随交付执行。
- **原生窗口**：领队在最终集成副本复跑 `npm run smoke:native`，发送离线回复、关闭取消、宠物隐藏/重开、托盘隐藏/恢复、退出取消、确认退出、已关闭聊天退出与撤权后退出全部通过；新文案明确区分“关闭聊天”与“退出应用”。三实例均正常退出码 0，未在成功路径强制终止。报告为 `target/native-smoke/native-smoke-2026-10-17T21-21-09-242Z.json`（UTC 文件名，对应本地 2026-10-18）。托盘事件仍经 WM_COMMAND，真实菜单弹出、真实 IME、混合 DPI 和非 Windows 平台未验；这些限制不因本批改变。

本批关闭当前流程接线和呈现收口范围，未启动会话轮转、角色、素材导入、A3、渠道或工具阶段；Tauri 继续为离线原型。既有 panels/HistoryAccess 公开面维护项保留，真实模型/RAG 质量门未被离线、回环或 GUI 验证替代。

## 呈现接入后的封装与接口审查（2026-10-18）

以下保留施工前的审查证据；本批新增问题的处理状态以上节交付记录为准。

用户要求复核“底层系统独立封装、内部维护状态、只暴露受控接口”，本轮检查新增前端/宿主是否破坏该原则。结论：主体封装保持，未发现新生产反向依赖、核心引入 Tauri/Vue 或前端取得业务内部可变集合；原型适配层有明确耦合和两项已证实的未修问题，不能仅凭此前测试通过就冻结为正式接口。本轮仅审查与记录，没有修改业务实现或公共 API。

### 状态归属与依赖

| 系统 | 权威状态与调用边界 | 审查结论 |
| --- | --- | --- |
| 记忆及检索 | MemoryService 管权威记录与授权，LocalMemory 管持久化，SearchMemory 管检索派生；Agent 经 MemoryContextAccess，应用经 ChatMemory。 | 保持封装；Tauri 未直接访问存储。 |
| Agent／网关 | TrustedIngress、SessionRuntime、AgentRuntime 各自持有私有状态与受控票据；宿主经 ChatApplication 派发。 | 未见新增绕过来源、权限或提交校验。 |
| 流程 | WorkflowRuntime 私有维护运行与执行票据，AgentWorkflow 组合准备/推理/交付。 | 同 crate 中的模块组合不影响状态封装。 |
| 动画 | Animator 管动作仲裁，ClipPlayer 管具体播放；宿主注入时间，Vue 显示输出。 | 内核封装成立；具体播放适配和帧描述耦合见下文。 |
| UI 管理 | UiManager 管逻辑面板与关闭确认；ChatApplication 持有管理器，宿主管真实窗口和进程退出。 | HostWorker 通过 Action 与快照协调 OS 行为属于必要装配，不是直接改内核生命周期。 |
| 诊断 | DiagnosticsService 内部维护日志与许可，通过授权句柄和有界查询读取。 | 未因新增界面扩大日志查看或导出。 |

Cargo metadata 的生产依赖核验：memory-core、ui-core 均零依赖；runtime 依赖 memory-core/sha2；chat-app 依赖 runtime/memory-core/ui-core；Tauri 与 windows-sys 位于宿主。runtime 的 memory-local、search 的 runtime 是开发依赖，不算生产反向依赖。相对原型接入前基线 `8378000`，本轮底层 crates 无源码变动。前端草稿/掩码合并、revision 展示排序、忙碌与 IPC 回包未知锁是客户端交互状态；业务发送、关闭、撤权仍由 Rust 复验，不能仅因这些前端状态存在就判定业务规则外移。

### 复核成立的问题与整理建议

- **P2，未消费的退出意图被覆盖，未修。** `apps/moe-buddy-tauri/src-tauri/src/prototype.rs:141` 的 ExitMailbox::submit 无条件替换 pending。领队直接提取当前邮箱源码编译探针，执行 `submit(QuitApplication) → submit(CloseChat) → take()`，实际得到 CloseChat。worker 已消费后的 precedence 合并无法保护该入口；现有测试只覆盖逐次 handle_exit。建议在邮箱内合并优先级并补真实邮箱顺序回归。这是宿主协调功能缺陷，不是底层权限失守；本轮未运行 GUI 竞态复现。
- **P2，错误执行语义两端漂移，未修。** `apps/moe-buddy-tauri/src/core/failure.ts:38` 自行维护“未执行”码表，使用 blank_input/too_large；实际应用公开接口返回 empty_input/input_too_large。领队调用 ChatApplication 复现空发送被拒后仍 Ready、超限草稿被拒后仍为空；对当前 TypeScript 源码转译执行，确认实际两码均不被归入“未执行”，旧两码反被接受。空发送错误会被前端副作用分支描述成“未确认”；超限草稿走草稿失败分支，不据此声称所有错误都会锁住发送。正式契约应由实际受理/提交的受信层基于回执给出结果确定性，宿主投影，前端不猜；不能只把码表移到宿主就称为单一权威。
- **P2，正式播放接入前收口具体后端耦合。** `prototype.rs:834` 直接读取 FourFramePlayer.0.elapsed_ms，宿主与前端各写四帧、200ms、800ms 和索引上限。它没有读写 Animator 私有字段，也没有新增前端播放时钟，因此不定性为核心越权；但换播放器会要求宿主理解其内部结构。可经既有 `crates/moe-agent-runtime/src/animation.rs:468` 的 playback_progress 获取校验后的进度，再由播放/渲染适配映射为只读帧输出；素材描述统一维护，绘制层消费描述。固定四帧仍是有意原型限制，不据此启动完整素材系统。
- **P2，确认意图和播放故障投影不完整。** 快照只有 closeConfirmation，`apps/moe-buddy-tauri/src/app/MainView.vue:677` 固定显示“关闭聊天”，无法准确表示确认后将退出整个应用；应由宿主提供当前受控意图供呈现。播放故障主要通过托盘/内部诊断反馈，FrameSnapshot 无故障态，可能留下“播放中”展示；正式化时需区分播放进度、绘制提交与故障，不将发出帧事件当作实际画面呈现回执。该项由源码核验，未做绘制失败实机注入。
- **既有公开面维护项。** `crates/moe-chat-app/src/lib.rs:7` 公开 panels 和实现类型，扩大了兼容承诺；`crates/moe-chat-app/src/storage.rs:66` 的 HistoryAccess 向受信适配提供整个可变 SessionRuntime，能力面宽于检查点/恢复所需。均为原有设计，未证明绕过 runtime 校验，不能归咎于新前端。按调用收窄实现类型与持久化访问器即可，不重写记忆或运行内核。

领队不采纳“HostPort 私有且混合窗口/事件/退出，所以只是无效测试缝”的定性，也不要求先拆四套 trait：现有标准类型接口隔离了 TauriPort 与可测协调器，私有可见性符合最小公开面。更换具体平台适配的需求出现时，再按变化原因细分。`AppError::to_string()` 当前仍为固定安全 code/message，不构成原始错误泄露；改用 public_message 解决重复错误码，属于较低优先级的一致性整理。

建议下一单聚焦“呈现适配与接口收口”：先修两项已证实问题，明确错误确定性、关闭意图和播放输出契约，隔离具体播放器读取，再补跨语言与边界回归。保留底层状态所有权及必要宿主协调，不默认新增 crate、生成器依赖、总线或通用框架。是否开工由用户决定。

验证：两份独立只读报告、Cargo metadata、依赖/调用源码核对，以及领队 `target/architecture-boundary-audit/` 的邮箱和应用错误探针；另对当前前端错误分类源码作转译探针。未修改生产代码，未重跑 Rust 全链或 GUI smoke；文档编码、路径/锚点和 diff 检查随本记录执行。此前验收仅证明当时覆盖的场景通过，本次新增发现不回写为此前已测试。

## Tauri 选型原型交付（2026-10-17）

结论：用户批准的 Windows 优先选型原型已交付，当前集成副本完成下述工程检查和限定真窗验收。正式跨端迁移门尚未通过；真实 IME、混合 DPI、托盘图标点击/菜单弹出以及 macOS/Linux 仍未验。没有以回环、浏览器桩或 Windows 单机验证替代这些项目。旧 GDI 界面停止扩展，持续日用及 RAG 的既有未通过项不因本次原型关闭。

- 交付：`apps/moe-buddy-tauri` 包含 Tauri 2.12.4 宿主、Vue 3/TypeScript 界面、两个本地窗口与合成四帧猫。宿主固定线程持有现有 `ChatApplication` 和 `Animator`，前端消费快照与帧索引；没有前端模拟回复或第二套业务状态机。只读写本次进程的原型内存状态，未接模型、用户存档、正式素材包、工具或渠道。
- 已收口问题：同步 IPC 等待窗口线程、跨窗口快照泄露、裸快照兼容、缺 unlisten、错误窗口按钮、未确认结果误重发、草稿 A→B→A 回改、无界草稿/掩码队列、命中正反取整不一致、原生区域复杂度、关闭/退出意图和工作线程释放。原生命中保留 GDI 所有权，超复杂掩码在创建区域前拒绝；关闭协调调用现有业务确认，不直接改业务状态。
- 生命周期：普通命令有界 32 项，关闭/确认有界 8 项，退出邮箱独立于普通队列；快照由工作线程处理。隐藏中退出先恢复业务面板和确认入口，取消保留草稿并可继续发送，确认自动完成退出；关闭/撤权后仍可退出。worker 停止动画并释放应用后才请求事件循环退出。代码审核与生产协调入口回归覆盖重复/陈旧确认、队列满退出和读取屏障，不仅测试 `ChatApplication` 本身。
- 前端复验：类型检查及生产构建通过，57 项测试通过，覆盖严格 envelope、IME Enter 策略、未知禁发、草稿回改与合并、撤权、乱序结果、解除监听失败及掩码预算。宿主集成后 22 项定向回归通过，其中 13 项覆盖新增生产协调路径、5 项覆盖命中几何；不会将该测试数用于其他历史快照。
- 队员真窗：Windows/Tauri/WebView2、120 DPI 下，用独立进程的背景探针验证透明处穿透、猫身点击打开聊天、移出再进入恢复、拖动实际位移、帧位图变化与快速改尺寸。三台显示器同为 120 DPI，该结果不代表混合 DPI 跨屏。合成帧用于接入验证，不是完整素材播放器或产品视觉验收。
- 领队在当前集成副本复跑原生 smoke：实际离线发送收到业务回复、关闭取消保留草稿、托盘事件隐藏/重开后恢复草稿并继续发送、宠物隐藏/恢复、退出取消后继续发送、确认退出、已关闭聊天退出及撤权后退出通过。三次实例均正常退出码 0、signal 为 null，成功路径未强制终止进程。报告为 `target/native-smoke/native-smoke-2026-10-17T12-28-10-168Z.json`，已目视检查同目录 `chat-74676.png`、`pet-74676.png`。托盘通过消息窗口的原生 WM_COMMAND 触发，未覆盖鼠标点击图标与菜单弹出绘制；脚本使用当前菜单创建顺序对应的 ID。
- 资源基线：28 逻辑核机器、调试构建、每组约 2.9 秒采样。运行时宿主工作集 40.67 MiB、WebView2 进程组合计 425.95 MiB，CPU 分别为整机口径 0.02%/0.21%；仅聊天隐藏时 40.69/423.25 MiB、0.10%/0.10%；两窗都隐藏时 40.69/418.96 MiB、均四舍五入为 0.00%；暂停时 40.80/424.95 MiB、0.00%/0.02%。工作集合计含共享页重复计数，短时结果不是发布版内存或 CPU 上限；本轮不因 Rust 宿主宣称总占用很小。
- 退出诊断：三次 WebView2 均输出 Chromium 窗口类注销 error 1412；宿主退出码为 0，未见宿主侧失败。保留为运行环境观察，不把它记为崩溃或隐藏该输出。
- 全链门：当前集成副本 fmt、workspace Clippy（`-D warnings`）、workspace test/build、严格 Rustdoc（`RUSTDOCFLAGS=-D warnings`）全部通过，Cargo 使用 `--locked --offline`，日志在 `target/tauri-final-gates/`。文档检查改为枚举 Git 管理及未忽略的新文档，避免把 node_modules/生成物当作项目 README；文档编码/链接/锚点和 diff 检查通过。
- 依赖与范围：新增 299 个 Cargo 包身份；原有依赖版本全部保留，包括 serde/core/derive 1.0.229。前端包版本及 npm 锁文件固定，自动生成 schema、dist、node_modules 和测试输出忽略。领队未自行 commit/push/建分支；本轮原型交付后没有已授权的正式迁移或下一产品阶段，不自动接力启动它们。

## 全功能底座与跨端评估（2026-10-17）

用户要求停止本版验证 UI 的继续打磨，对照旧项目梳理八板块十八子项。领队审核两份只读队员报告，抽查当前源码与旧项目 `e78ec3a` 的功能表、交接风险及桌面/托盘/自主行为/感知/语音实现；未运行旧应用或十四个参考项目。结论、逐项对照、建议依赖与选型原型出口统一维护在 [现行计划](AGENT-MEMORY-PLAN.md#全功能底座与跨端方向2026-10-17最小原型已获准)。

- 复核成立：当前宿主为 Windows GDI；ClearType 不提供圆角/椭圆的几何抗锯齿，本轮未做具体瑕疵的像素归因。动画生产后端未交付，`ClipPlayer` 实现只见于测试；稳定身份、逻辑面板与动画实例隔离均不等于角色档案、多宠窗口或实际播放器已完成。
- 复核成立：`crates/moe-chat-app/src/services/external.rs` 在外部请求登记时累计 4096 字回复预留，成功完成路径没有按实际回复退还余额；应用 65536 字预算下短输入约十五轮即可能耗尽。Unknown/未结恢复后的持续禁发及缺少另开会话入口与既有日用记录一致。本轮只记入后续底层工作，没有修改这些行为或提高容量。
- 领队收敛：跨端原型先验证平台适配，持续运行缺口在可复用 Rust 层解决，二者可在分别获批后并行；不要求先继续打磨 GDI UI。Vue/TypeScript 是候选表现层，Tauri 是候选宿主，均未批准依赖。多宠不预定每宠必须独立窗口，托盘按 Tauri 内建 `tray-icon` feature 表述。
- 官方文档复核：直接读取 Tauri 窗口配置、窗口 API、系统托盘及 WebView 文档。整窗忽略鼠标事件不等于逐像素穿透；Linux 托盘事件及不同系统 WebView 有差异，平台一致性须原型验证。来源链接集中在现行计划，本轮没有构建框架原型或验证非 Windows 平台。
- 变更仅为计划及审核记录；没有引入依赖、修改业务代码、读取真实存档、调用模型或执行旧项目脚本。仅执行文档编码/路径/锚点/格式检查与 `git diff --check`，不重跑无关 Rust 全链门；不重新宣称真实模型、RAG 或持续日用已验收。

## 仓库结构整理（2026-10-17）

按用户明确要求整理仓库结构、清掉多余文件夹和文件，并经用户明确授权提交推送。本轮只做删除、引用同步与验证，不改业务逻辑、不改公开契约、不升级依赖版本。

- 移除：浏览器验证宿主 apps/moe-chat-host（回环 HTTP 宿主、浏览器验收页与其静态资源、协议回归）与 scripts/chat-browser-smoke.mjs。浏览器页由宿主以 `include_bytes!` 内联，无法只删页面保留宿主；桌面宿主已是产品入口，因此整套浏览器验证夹具移出仓库，历史仍可由 Git 与下方记录追溯。
- 同步：Cargo 工作区成员与 Cargo.lock；README 的入口/运行说明、AGENTS 模块职责表、现行计划的 U2 与阶段表、桌面 README 的宿主说明。工作区成员现为 8 个 crate 与桌面应用。
- 历史：浏览器闭环与 smoke 的既往验收证据原样保留在下方 UI U2 记录中，仅标注夹具已移除；本整理不重写历史结论。
- 提交：先提交既有交付工作，再单独提交本次结构整理，两者一并推送，不创建新分支。
- 验证：fmt、workspace Clippy（`-D warnings`）、workspace test/build、严格 Rustdoc 均 `--locked --offline` 通过，check-docs 与 diff check 通过，日志在 `target/structure-cleanup-gates/`。合成、回环与文档检查不等于真实模型或渠道验收。
- 边界：真实模型服务、外部渠道、动画素材、持久化与暂停阶段状态不变；未删除用户存档、未改动线上环境。

## 桌面视觉与布局重做（2026-10-17）

用户要求推翻旧界面，并明确改由领队直接实现。本轮重做限于 `apps/moe-buddy-desktop` 的表现层与相关交互；保留 Windows 原生宿主和既有业务门面，没有新增依赖、素材下载、外传或存档策略，也没有提交、推送或创建分支。

- 新界面：纸白/苔绿主题、带图形和中文标签的 88px 左导航、伙伴标题与真实模式标记、居中限宽聊天、整合编辑/提示/发送的输入卡、按需展开的右侧管理抽屉。空态、消息角色对齐、表单、列表、焦点/禁用状态及错误排版统一调整；运行记录将事件与状态分两行显示，保留原始事件语义。
- 交互修复：增加真实原生“聊天”导航，收起抽屉后回到输入框，保留聊天和记忆草稿；空列表隐藏覆盖提示的原生列表控件，有内容后恢复可选列表。高度变化按旧视口判断是否贴底，避免缩放或通知条导致阅读跳动；表单紧凑布局保留发送许可、应用按钮与保存说明。自绘按钮不再在持有状态借用时向子控件查询文本，新增控件/字体/画刷纳入撤权、Tab、DPI 重建与资源释放。
- 定向回归：桌面 51 项通过、1 项历史手动探针忽略。新增或扩展导航/草稿/焦点、空列表遮挡、真实窗口仅改高度后的滚动、96/120/144/192 DPI 的导航/输入卡/通知/模型表单边界与新标题字体检查；既有 IME 策略、记忆增改删、预设切换、未知禁发、撤权及同步重入/销毁回归继续通过。
- 实际窗口：仅给测试子进程设置隔离 `LOCALAPPDATA`，启动当前原生可执行文件，完成合成消息发送、保存记忆、三个管理入口切换、返回聊天、最小窗口与模型表单拒绝空输入。10 张 120 DPI 截图位于 `target/ui-redesign-screenshots/`，包括空态、空记忆、有消息、记忆、模型、运行、三个最小窗口场景和明确错误；已目视检查。探针在 `target/ui-redesign-final-probe.ps1`，最终数据在 `target/ui-redesign-profile-release/`，窗口正常关闭，未读取真实日用档案或调用外部模型。
- 缩放边界：正式回归覆盖 100%/125%/150%/200% 的几何与字体；另在 `target/` 下的源码副本运行注入 DPI 绘制探针。192 DPI 窗口超出本机工作区，其截图不计完整窗口像素验收；本轮未更改系统缩放、验证真实跨屏拖动或解决小于最小客户区的屏幕适配。完整实窗截图验收以本机 125% 为准。
- 最终全链门通过：fmt、workspace Clippy（`-D warnings`）、workspace test/build、严格 Rustdoc（`RUSTDOCFLAGS=-D warnings`），Cargo 使用 `--locked --offline`；文档编码/路径/锚点检查与 diff check 通过，另对未跟踪桌面文件检查 UTF-8 和尾随空白。日志集中于 `target/ui-redesign-gates/`。现行计划与桌面 README 已同步视觉、尺寸和入口。日用接线的三步已执行且没有明确第四阶段，本次重做不启动会话轮转、动画或其他暂停阶段；既有持续日用阻塞仍见下节。

## 日用初版第三步：实用性验收结论（2026-10-17）

结论：阶段 3 的回环原生窗口验收已执行并修复本轮发现的问题；**持续日用验收不通过**，当前仅适合受控短会话试用。未提供真实服务端点／凭据，因此没有真实模型服务验收。领队亲自执行与修改，未派单、未使用子代理、未 commit/push/创建分支，保留既有源码与未跟踪目录。

- 完整链：独立进程启动原生窗口，在模型表单首次配置并应用，发送经真实应用业务链、后台 HTTP 和实际回执显示回复；记忆列表选中后将 `tea` 编辑为 `coffee`，下一轮 HTTP 输入仅含新版本；关闭并重新启动，聊天只读恢复，模型／人设恢复，Key 为空、许可未选中；重新授权后的请求召回持久化记忆，不包含旧进程聊天正文。
- 异常链：真实 HTTP 401 明确认证失败；8 秒延迟期间可展开记忆抽屉并操作搜索／刷新；服务等待 65 秒触发客户端实际 60 秒超时，未知禁发且重启后仍禁发；坏 JSON 同样隔离，发送动作及重启均未引发重复请求。通过真实 `MessageBoxW` 撤权确认后，8 秒迟到回复未进入 UI，面板和输入禁用。没有把这项单次确认框验证泛化为全部模态交互覆盖。
- 文件失败：在独立存档制造 `settings.pending` 目录，应用设置显示“设置未保存”，不冒称落盘；重启出现保留现场的读取失败消息框，不创建空档替代。运行期配置已生效与磁盘保存失败是不同状态；测试没有删除失败现场。启动失败消息框的自动确认未使进程及时退出，最后终止了该测试进程，不计为正常关闭验收。
- 修复①：HTTP 成功但 JSON 无正文、空白正文或超长正文，原先被判为可重试失败；现在均为未知，避免把服务可能已执行的请求当作可安全重试。新增 `successful_http_without_usable_text_is_unknown` 回环回归。
- 修复②：异步认证失败曾清空原草稿；控制器在请求等待期间保留草稿，明确失败时恢复，期间编辑过的新草稿不被覆盖，撤权清除保留副本。`external_model` 覆盖恢复与新草稿保护，原生 `asynchronous_auth_failure_restores_input_and_error_severity` 验证控件实际回填。
- 修复③：后台失败和未知提示原先一律使用普通信息严重度；现在使用应用状态映射的 Error／Warn，保留文字和状态形状。修复后的原生截图再次确认认证错误红色提示及输入恢复、未知警告与禁发。

证据均在忽略目录：`target/daily-stage3-probe.ps1`、`daily-stage3-errors.ps1`、`daily-stage3-revoke.ps1`、`daily-stage3-save-failure.ps1`、`daily-stage3-final.ps1`；可控回环服务 `daily-stage3-server.py`；`target/daily-stage3/requests.jsonl` 和 `daily-stage3-audit.py` 校验实际 HTTP 内容、请求次数及应用存档不含合成 Key。仅使用 `target/daily-stage3-*` 隔离 LOCALAPPDATA，没有读取真实用户存档或凭据。第一轮探针漏发列表选中通知而新增两条笔记，已修正探针并以新 profile-b 完整重跑；新一轮只保留修改后的单条笔记。截图位于 `target/daily-stage3-screenshots/`，03/04 为编辑和召回、05/06 为重启恢复、08 为等待中操作、11/14 为未知恢复、13 为真实超时、15 为撤权、17 为读取失败、18/19 为修复后状态；后续截图采用 PrintWindow 避免其他窗口遮挡，均未把截图当成请求内容证明。

针对性回归及主工作区 fmt、workspace Clippy（`-D warnings`）、test/build、严格 Rustdoc 已通过，日志 `target/daily-stage3-gates/`；文档检查及 diff check 随本节更新执行。不沿用历史测试总数。

阻塞与限制评估：

1. 未知／中断记录恢复后持续禁发，没有保留旧请求终态并显式另开会话的入口。一次超时即可阻断后续使用，属持续日用阻塞；不得指导用户删档规避。建议另行明确会话切换／归档与未知保留语义后补入口，而非把 Unknown 改回 Ready。
2. 外部请求每轮仍保守累计 4096 字回复预留，应用总额 65536 字，短输入约 15 轮即可能耗尽；运行／原文另有累计硬容量，无轮转。该设计是有界试用，不是全天陪伴；不能仅提升常量冒充解决。
3. 恢复原文可读但不自动进入新会话，持续记忆仍可召回。对隐私边界合理，但用户不能期待重启后无缝接续上下文。新网络请求缺完整诊断 run 事件，当前故障定位依赖聊天状态与宿主提示。
4. 真实模型兼容性／输出质量、真实 IME、多屏连续拖动及长期 GDI 尚未验；外部渠道、生产 Hooks、工具执行、动画素材未启动。计划只有三个步骤，没有已明确的后续阶段，本轮不再接力同阶段或自动开启暂停项。

## 日用初版第二步：模型后台请求与本地恢复（2026-10-17）

领队亲自实现原生模型表单与后台 Chat Completions 接线，未派单、未创建分支或提交。新增显式模型读取政策及 `prepare_external/dispatch_external/complete_external` 边界，未借用 `OfflineModel` 联网。应用继续单线程组合，宿主线程只处理不可变请求与单结果通道。设置不保存 Key 或发送许可；私密记忆与原文分别复用 LocalMemory 和 RawLocalStore，数据根／30 天正常期与 7 天回收期在 UI 和 README 可见。

定向证据：`crates/moe-chat-app/tests/external_model.rs` 覆盖默认拒绝、单次请求交出、实际结果提交、未知阻止重发、撤权及记忆修订拒绝迟到回复；桌面 `transport` 回环测试校验真实 HTTP 头和 JSON、成功文本、401 及不可解析响应；`storage` 冷开回归覆盖日志笔记修改、聊天恢复、重新授权召回和未结请求恢复后不重发。原文层会将未结交互恢复为取消，应用因此保守隔离恢复的取消／未知，不把恢复当作可继续执行。

主工作区 fmt、workspace Clippy（`-D warnings`）、全部 workspace test/build、严格 Rustdoc、check-docs 和 diff check 通过；日志在忽略目录 `target/daily-stage2-gates/`。最后的原生布局调整另补桌面回归与构建。实际 120 DPI 默认及最小窗口截图为 `target/daily-stage2-screenshots/01-chat.png`、`02-model.png`、`03-model-minimum.png`；已亲自查看模型表单截图，输入、许可、保存位置说明在最小窗口内完整显示。探针 `target/daily-stage2-probe.ps1` 使用隔离的 `target/daily-stage2-profile`，没有读取真实用户聊天或凭据，测试窗口已关闭。

边界：没有真实服务端点／凭据验收；完整首次配置→发送→编辑记忆→召回→重启，以及真实窗口请求中操作、超时、撤权和异常恢复，交下一阶段实用性验收。恢复的原文只读展示，不自动进入新会话输入；未知历史保守禁发，尚无显式放弃未知并另开会话入口。运行和原文均维持既有硬容量，不承诺无限会话或自动轮转。原生 IME、多显示器连续拖动、真实 MessageBox 自动化及长期 GDI 仍未验；外部渠道、生产 Hooks、工具执行与动画素材未启动。

## 日用初版第一步：领队界面与记忆管理（2026-10-17）

- 用户已明确授权真实模型与本地恢复，分步目标见现行计划“日用初版接线”。本节仅记录已完成的第一步，不把模型服务或持久化记为完成；后续第二步继续由领队亲自实现。
- 原生聊天默认居中限宽，顶部独立入口按需展开管理抽屉；布局增加记忆搜索与多行编辑区，编辑/删除只在选中后可用。修复自绘内缩辅助函数符号错误（此前边框落入子控件而被遮住），收敛标题/状态/提示文案。初始 1120×760、最小 880×640（96 DPI），实际截图检查于 120 DPI 完成。
- `SearchMemories`、`UpdateMemory`、`DeleteMemory` 通过应用与面板门面；只修改应用明确创建的私密笔记，核心校验来源、归属和版本。快照携带 revision，旧版本更新/删除失败；查询条件写入后保留，最多返回 100 条。原生编辑失败保留输入，确认删除不删除已有聊天，未保存记忆在关闭时提醒。HTTP 白名单未扩大，只调整测试枚举匹配和快照夹具以适配契约新增字段。
- 新增应用回归 `memory_management.rs`：检索、更新、旧版本拒绝、删除后下轮不召回、隐藏与撤权拒绝；新增原生回归 `memory_editor_search_save_delete_and_unsaved_close`：抽屉扩缩、新增/编辑、搜索、取消/确认删除、关闭取消保留记忆输入。旧原生/应用回归一并验证。取输入文本操作从 `build_window_plan` 的状态借用中移到借用前，避免可重入查询跨活跃借用。
- 实际窗口截图：`target/daily-ui-screenshots/01-chat.png` 与 `02-memory.png`；实际操作使用合成笔记，窗口已关闭。自动化探针在 `target/daily-ui-probe.ps1`，未触碰真实用户聊天、凭据或存档。测试使用原生确认桩，真实输入法/多屏连续拖动仍未验证。
- 当前仍只有离线回复和内存状态。第二步需接模型设置、后台请求、持久化/恢复和明确的传输许可；第三步做重启及失败路径实用性验收。禁止通过联网实现 `OfflineModel` 偷渡外传许可，禁止在 UI 中虚构真实模型完成状态。
- 本阶段主工作区全链门已运行并通过：fmt、workspace Clippy（-D warnings）、workspace test、build、严格 Rustdoc、文档检查和 diff check；Cargo 均使用 --locked --offline。日志在 `target/daily-stage1-gates/`，针对性日志在 `target/daily-stage1-tests.log`。未提交、推送或创建分支。

## 原生宿主生命周期阻塞项修复与计数修正（2026-10-17，第二轮）

- 基线：`021dc48` → `8c09ef3` 限定补丁（`apps/moe-buddy-desktop/src/host/mod.rs`、
  `src/host/tests.rs`、`docs/REVIEW.md`）经 `git apply --check` 通过后应用到隔离副本，
  三个文件与 `8c09ef3` 逐字节一致；本节为在该基线上的复审阻塞项修复。上一节（同日）
  关于本轮 8c09ef3 的"68 个 result 全绿"与"清单 1316 项"记录存在过度断言与重复计数，
  以本节为准。
- 阻塞项①根因（`host/mod.rs` 旧 `apply_dpi_at`）：`WM_SETFONT` 扇出与 `SetWindowPos`
  允许同步回调（自绘重绘回发 `WM_DRAWITEM`、同步 `WM_SIZE` 重入 `refresh`），子类化
  回调中 `DestroyWindow` 会经 `WM_NCDESTROY` 释放状态 Box，返回后的 `refresh(pointer)`
  解引用已释放内存。修复：引入窄的窗口实例生命周期——`WM_NCCREATE` 把随机实例代际
  登记入进程内注册表，`WM_NCDESTROY` 先清 `GWLP_USERDATA`、注销代际再释放 Box；
  `apply_fonts` 与 `SetWindowPos` 返回后按注册表代际复验（`instance_valid`），失效立即
  停止，不再解引用指针；`create_stage`、模态确认（撤销/关闭）同样改为代际复验。复验
  只比对登记表与栈上捕获值，绝不解引用已释放指针；窗口销毁（注销）、HWND 复用或堆
  地址复用（新实例新代际）都不会误判存活。原 `state_alive` 的"`GWLP_USERDATA` 等于
  指针"比对不足以排除复用，已废弃。
- 阻塞项②根因（旧 `apply_window_plan`）：`WindowPlan` 无实例/状态修订校验。阶段 B 的
  `EnableWindow` 等副作用同步重入（审查员注入 `WM_ENABLE`）完成撤权并嵌套刷新后，
  外层计划继续执行：重新启用控件并把阶段 A 捕获的过期草稿回写输入框，审查员实测
  `revoked=true, text="sensitive draft", send_enabled=1`。修复：`DesktopState.revision`
  修订号在每个结构性 `Action` 成功后递增（`SetDraft` 除外：真实键入由队列驱动，不会
  在阶段 B 内交错；阶段 B 的 `EN_CHANGE` 只能是本计划 `SetWindowTextW` 的幂等回显，
  排除它避免良性回显中止剩余布局副作用）；计划捕获构建时的代际+修订号，阶段 B 每个
  允许同步回调的副作用（撤权清空、逐控件 `EnableWindow`/`ShowWindow`、列表 `LB_*`
  扇出、草稿回写、`MoveWindow`、`LB_SETITEMHEIGHT`）返回后经 `WindowPlan::valid()`
  复验，实例失效或修订号前进立即中止，剩余副作用交由重入方自己的刷新收敛。另两处
  硬化：撤权计划永不回写草稿（`interactive=false` 时 `draft=None`）；`GetWindowTextW`/
  `LB_GETCURSEL` 按可重入回调对待——`control_text_if_alive`/`selection_if_alive` 返回
  后复验实例才允许建立下一段借用，并修掉 `LBN_SELCHANGE` 两臂在 `&mut` 借用内调用
  `LB_GETCURSEL` 违反本模块纪律的问题（查询移出借用）。未引入通用引擎、未吞通知、
  未用裸指针掩盖活跃借用；`WindowPlan.state` 裸指针仅用于 `valid()` 在实例存活确认后
  读取修订号。
- 确定性回归（`src/host/tests.rs`，桌面 crate 38→44 项）：`wm_enable_nested_revocation_
  stops_stale_plan`（`WM_ENABLE` 子类注入"撤权+嵌套刷新"，断言文本空、发送禁用、记忆
  面板保持隐藏、实例仍在册——修复前实测会回写"敏感草稿"）；`nested_structural_change_
  aborts_old_plan_before_writeback`（只撤权不刷新，断言旧计划中止后不回写过期草稿，
  后续显式刷新收敛）；`wm_setfont_destroy_during_fanout_stops_refresh` 与
  `set_window_pos_destroy_during_resize_stops_refresh`（`WM_SETFONT`/同步 `WM_SIZE`
  内销毁主窗口，断言扇出/刷新停止、窗口销毁、注册表注销）；`modal_reentry_delivers_
  command_and_keeps_window` 与 `destroy_during_modal_confirm_aborts_revoke`（确认桩
  以 `PostMessageW` 显式投递真实消息进模态循环：重入命令真实生效且窗口保留；模态期
  销毁后撤权流程立即放弃）；`real_resize_recomputes_layout_from_actual_client`（用
  `SetWindowPos` 真实改变客户区并缩到最小尺寸，布局与纯几何 `layout::compute` 期望
  一致——替换原直接发 `WM_SIZE`、客户区实际未变的伪缩放测试）。自证修正：DPI 字体
  断言改为独立构造期望 `LOGFONTW`（字号/字重/字符集/字体名）经 `GetObjectW` 与生产
  HFONT 逐字段核对，并用 `CreateFontIndirectW` 现建独立字体在真实 DC 量测行高，不再
  以生产 `font()` 生成期望；滚动测试覆盖 `SB_THUMBPOSITION` 与 `SB_THUMBTRACK` 两条
  路径的完整 32 位位置并回验 `SIF_TRACKPOS`（文档注明与真实鼠标拖动的区别：自动化
  无法注入 `nTrackPos`，验证的是消息处理契约，real mouse dragging was not revalidated in this round）；着色测试用
  `GetTextColor`/`GetBkColor` 回读所提供 HDC 的实际着色结果，防止参数互换回归。
- 变异验证（红/绿证据）：把 `WindowPlan::valid()` 临时短路为 `true` 后，两条计划中止
  测试精确在"过期草稿被回写"断言失败（41 通过 2 失败，其余不回归），恢复后全绿——
  证明回归针对被修行为。销毁路径不做变异运行（等于故意制造 UB）；其存活复验由注册
  表注销断言与桩注入销毁测试覆盖。
- Lead integration verification: added per-call invalidation checks inside font, list,
  layout, visibility and input-clearing fan-out. Desktop regression: 43 passed, 1 ignored.
  Integrated workspace fmt, Clippy with warnings denied, tests, build, strict Rustdoc,
  documentation checks and diff whitespace checks all passed. Logs: `target/desktop-lead-gates/`.
- The reported 1319 workspace total is withdrawn pending a consistent recount; do not add
  doctests twice or count subprocess output as separate tests.
- Limits: callback injection and a modal stub are not real user interaction acceptance.
  Real mouse dragging, multi-monitor DPI, vendor IME, native MessageBox automation and
  long-running GDI resource behavior remain unverified. The lead reviewed the final changes;
  no additional independent reviewer pass was available after the final fixes.

## Native host callback and DPI follow-up (2026-10-17)

- 修复（上一轮局部）：`theme::Metrics` 的字体字号保留 96 DPI 基准值，Win32 `CreateFontW` 入口统一按窗口 DPI 缩放一次；撤权快照应用时清空记忆输入框、Edit 撤销缓冲、所选记忆 ID 与详情文本；垂直滚动拖动读取 `GetScrollInfo(SIF_TRACKPOS)` 的 32 位位置；编辑框/列表框着色消息从 `wParam` 取得 HDC。
- P1 根因消除（本轮）：`apps/moe-buddy-desktop/src/host/mod.rs` 重写为"状态计算与窗口副作用分离"的两阶段窗口过程，回调不再创建跨可重入 Win32 调用存活的整个 `DesktopState` 可变引用。阶段 A 在短借用内完成视图模型、布局几何与画布量测，允许的 Win32 限于不分发消息的封闭集合（`GetClientRect`、`GetDpiForWindow`、`GetWindowText*`、`LB_/EM_` 只读查询、建字/量测 GDI、`InvalidateRect`/`SetScrollInfo`），产出只含拷贝数据的具名 `WindowPlan`；阶段 B 无借用执行 `SetWindowTextW`、`EnableWindow`、`ShowWindow`、`MoveWindow`、`LB_*`、`WM_SETFONT` 扇出等可同步重入副作用，重入消息（`EN_CHANGE`、`WM_DRAWITEM`/`WM_CTLCOLOR*`、`WM_SIZE`）各自建立自己的短借用，任意时刻至多一个借用存活。未把引用改成裸指针句柄、未加标志吞通知、未用 RefCell 重入 panic 代替修复，也未引入泛化命令引擎。配套修正：模态确认（撤销/关闭）改为阶段机——`MessageBoxW` 在无借用时进入模态循环，返回后先复验 `GWLP_USERDATA` 归属再继续，窗口若在模态期间销毁则不再触碰指针；`DestroyWindow` 只在阶段 B 调用且返回后不再使用指针；`WM_NCDESTROY` 先清空 `GWLP_USERDATA` 再经 `Drop` 释放 GDI 资源与状态 Box 并 `PostQuitMessage`，此后迟到消息取不到指针；消息循环改用局部 HWND + `IsWindow` 判断，销毁后不再解引用状态；`intercept_enter`/`redirect_wheel` 先拷贝所需 HWND、结束借用再 `SendMessageW`；预设选中即时启用按钮的 SELCHANGE 刷新（`update_apply_enabled`）保留。
- 真实宿主回归：`apps/moe-buddy-desktop/src/host/tests.rs` 在真实窗口类与真实 Win32 控件上驱动（确认框以脚本化桩替换并在桩内泵队列消息模拟模态循环重入；未开放业务权限，未启动真实模态框）：`en_change_reentry_and_set_text_draft_converge`（WM_CHAR 真实键入的 EN_CHANGE 在 `WM_CHAR` 内同步重入、草稿逐字符收敛；实测本机 Windows 的 EDIT 对 `SetWindowTextW` 不回发 EN_CHANGE，草稿保持权威、刷新收敛且无回写循环）、`close_confirm_idno_keeps_draft_then_idyes_destroys` 与 `close_with_empty_draft_destroys_directly`（关闭确认嵌套分发：取消保留窗口与草稿、确认后销毁、销毁后迟到消息安全）、`revoke_clears_text_undo_and_disables_everything`（撤权后聊天与记忆 EDIT 的 `WM_GETTEXT` 均为空、`EM_CANUNDO`/`EM_UNDO` 均为 0、控件全禁用、`WM_SETFOCUS` 不再聚焦聊天输入、撤权后关闭直接销毁）、`dpi_144_and_192_rebuild_real_fonts_once`（144/192 DPI 状态行高与按目标 DPI 现建真实 HFONT 的 `GetTextMetricsW` 度量完全一致，即字体只缩放一次；控件随 `SetWindowPos` 同步移动；实时 `WM_DPICHANGED` 入口收敛）、`thumb_drag_beyond_65535_keeps_full_position`（滚动条置于 70000px 后发 `SB_THUMBPOSITION`，`wParam` 高 16 位截断为 4464 而实现读 `SIF_TRACKPOS` 得完整 70000 并同步滚动条）、`coloring_and_ownerdraw_paths_return_brush_and_flag`（着色返回面板画刷、`WM_DRAWITEM` 返回 1、主窗口与画布 `WM_PAINT` 真实路径）、`send_button_click_delivers_offline_reply`、`memory_panel_flow_remember_select_detail`、`preset_flow_select_enables_apply_and_applies`、`wm_size_recomputes_layout_without_aliasing`（聊天/记忆/预设/布局基本操作）。探针 `probe_dump_host_metrics_to_target`（ignored）转储 DPI/行高/布局/列表状态到忽略目录 `target/desktop-host-probe/host-probe.txt`；本轮为消息级验证，未重新生成截图。
- 门禁：`cargo fmt --all -- --check`、`cargo clippy --workspace --all-targets --locked -- -D warnings`、`cargo test --workspace --locked`（68 个 result 全绿）、`cargo build --workspace --locked`、`RUSTDOCFLAGS=-D warnings cargo doc --workspace --no-deps` 均通过（依赖已缓存，`--offline`）；`scripts/check-docs.ps1` PASS（15 个活动 Markdown）；`git diff --check` 干净。独立清单 1316 项（1243 单测 + 73 doctest；moe-buddy-desktop 38 项 = 既有 26 项 + 本轮 11 项原生宿主回归 + 1 项 ignored 探针）。注意：既有 26 项全部是 theme/presenter/layout/chatlog 纯表现模块测试，不代表原生窗口行为；原生行为验收以本轮 `host::tests` 为准。未 commit/push/建分支。
- 边界与剩余风险：真实 `MessageBoxW` 模态循环未在自动化中驱动（会阻塞），以脚本桩加"无借用进入模态"的结构保证；`SetWindowTextW` 不回发 EN_CHANGE 是本机实测的 OS 行为，若其他版本回发，重入由同一两阶段纪律覆盖（测试不假设其存在）。多显示器实时拖动 DPI、真实中文 IME 各厂商、长时间运行的 GDI 句柄周期与旧平台未验证；动画、多宠窗口、真实模型/渠道仍不在范围。

## Native desktop host (2026-10-15)

> 2026-10-17 更新：桌面宿主已从最小测试面板改造为可用的初期原生桌面 UI；本节记录当前
> 交付与实际验证。首版仅编译验证的旧状态不再是当前结论。

- 交付：`apps/moe-buddy-desktop` 重写为完整桌面聊天布局——顶部伙伴信息栏（克制身份占位
  "M" 圆形占位与"离线验收 · 非真实模型 · 仅本机"准确标记）、自绘滚动聊天气泡（贴底自动
  跟随、上翻保持阅读位置）、舒适输入区（Enter 发送、Shift+Enter 换行、IMM 组合串非空时
  Enter 不误发、失败保留草稿、空草稿明确反馈）、右侧 记忆/预设/日志 三个独立入口及真实
  内容（授权记忆列出与"记住"、离线预设目录与"使用此预设"切换、白名单日志投影与刷新）、
  状态栏（空态/请求中/失败/结果未知各成文案与形状，未知禁用发送）、"撤销授权"入口
  （确认后全部控件禁用并显示撤销通知）。带未发送草稿关闭先走 `ChatApplication` 关闭确认：
  取消保留草稿与窗口，确认丢弃后销毁窗口。窗口初始客户区 1024×704、最小 752×480，支持
  缩放/最小化/关闭，Per-Monitor v2 DPI 感知，Tab 循环与可见焦点框。视觉按 U2 规范：冷白
  `#F3F5FA`、白面板、深墨 `#252B3D`、墨蓝 `#5263A7`、次要字 `#778096`、边框 `#DCE3EF`，
  中文 Microsoft YaHei UI、日志 Consolas，8px 间距与 8px 控件圆角。没有角色素材，主区
  不再绘制大面积简陋角色，仅用身份占位。
- 结构：单文件拆为纯表现模块 `theme.rs`（U2 颜色/字号/8px 度量）、`presenter.rs`（快照→
  界面模型纯映射：状态文案、严重度、可用性、离线标记、边栏内容、Enter 策略）、
  `chatlog.rs`（注入测量器的纯历史布局与滚动钳制/贴底）、`layout.rs`（客户区与面板纯几何、
  最小尺寸钳制）与 Windows 宿主 `host/mod.rs`（事件循环、控件编排、IME Enter 拦截、动作
  分发、关闭确认）及 `host/paint.rs`（信息栏/通知条/气泡/空态/状态条/自绘按钮与列表行）。
  宿主只经既有 `Action` 与快照交互；`windows-sys` 仅追加同锁定版本内的
  `Win32_UI_Controls/Win32_UI_HiDpi/Win32_UI_Input_Ime` 特性，无新依赖、未换 GUI 框架、
  未改浏览器夹具；二进制改为 GUI 子系统，启动失败经消息框呈现。
- 实际窗口验证：本机 Windows 桌面会话启动原生窗口，脚本驱动（消息与真实键鼠）完成
  空态、空草稿发送反馈、草稿粘贴 + Enter 发送与离线回复气泡、记忆面板记住一条并列出、
  预设面板选中第二项后按钮启用、应用后标题/列表/详情同步"（使用中）"、日志面板受控
  事件与刷新、缩到最小客户区 752×480（窗口 768×519，布局无溢出）、带草稿关闭弹出内核
  确认框、取消保留窗口与草稿、再次关闭确认丢弃后进程以退出码 0 结束。期间发现并修复：
  预设选中后"使用此预设"未即时启用（SELCHANGE 缺按钮状态刷新）、边栏详情区文字被裁、
  预设切换后列表行文本未刷新（展示缓存签名改为 FNV-1a 覆盖行文本与激活标记）。
  12 张截图存于忽略目录 `target/desktop-u2-screenshots/`（01 空态、02 空发送反馈、
  03 草稿、04 回复、05 记忆空态、06 记住、07/07b/08 预设选中与应用、09 日志、10 最小
  尺寸、11 关闭确认全屏），操作日志在 `target/desktop-u2-gate-logs/run-desktop.log`。
- 门禁：纯表现模块 26 项针对性回归（离线标记准确性、结果未知/撤销禁用发送、Enter 策略、
  面板可见性与行映射、布局钳制、贴底滚动、度量随 DPI 缩放等）全部通过；workspace fmt、
  全目标严格 Clippy `-D warnings`、test、build、严格 Rustdoc 均 `--locked --offline` 通过，
  独立 `-- --list` 清单 1231 项（= 上一清单 1205 + 本轮 26，含 doctest，不累加子进程输出），
  日志在 `target/desktop-u2-gate-logs/`。未执行 commit/push/建分支。
- 边界：仍是离线内存验收——回复来自明确标注的离线验收模型，不声称真实模型、外部渠道、
  持久化、素材动画或托盘生命周期；160ms 状态过渡动画、多伙伴窗口、角色素材与文件持久化
  不在本轮；诊断日志仅经既有授权查询。原回环 HTTP/浏览器回归夹具 apps/moe-chat-host 已在
  2026-10-17 结构整理中移除，其历史 smoke 覆盖保留在下方记录，不再作为现行门。输入法组合判断依赖 IMM 组合串查询，真实中文 IME
  各厂商行为仅做了机制级验证（组合中 Enter 交还控件），未逐一实测全部输入法。

## UI U2 文字聊天浏览器闭环（2026-10-15，离线闭环已验收）

- 交付：`crates/moe-chat-app` 提供纯受信业务组合，apps/moe-chat-host 提供可启动回环宿主及真实浏览器界面（该夹具已在 2026-10-17 结构整理中移除，历史记录保留）。聊天、预设、记忆、日志四面板经 `UiManager` 注册和驱动，展示及生命周期计数来自真实视图回调；动画、桌宠显示、外部渠道、工具和自动落盘未接入。
- 业务：发送走可信入口、会话登记和 `AgentWorkflow::prepare/infer/finish`，以实际交付回执判断；明确私密记忆写入经授权召回，预设走真实注册表，日志采集与查看许可独立且不含正文或凭据。宿主仅回环，严格 Host/Origin/Cookie/CSRF，请求 ID 有界去重且不淘汰历史后放行重放；非法请求不得执行业务。默认明确标识离线验收，不声称真实模型联调。
- UI 实测发现并修复：关闭聊天视图曾销毁展示历史；改为应用持有最多128条消息的有界交付投影，重开核验后重新装配，草稿仍由控制器持有。关闭面板不再等于销毁业务会话。发送失败保留输入草稿；驱动错误由应用持有完整有界报告，原错误链不再随临时报告丢失，也不暴露给浏览器。
- 真实浏览器验证：浏览器 smoke 脚本（已随夹具移除，历史证据保留）连接实际 Rust 宿主与应用，通过十组检查：真实挂载、IME/换行与发送、记住后召回、预设绑定、受控日志、隐藏/恢复/确认关闭/重开、同步草稿删除后的隐藏/关闭/重开、桌面与窄屏布局、回执丢失不重发及只读恢复、撤权清缓存。撤权前未同步聊天/记忆文本会被浏览器和服务端快照同时清除；截图已目视检查，结果留在 `target/chat-u2-browser/`。前端十二项 Node 定向测试通过。
- 全链：在独立 `target/chat-u2-verification/clean-build` 通过 workspace fmt、全目标 Clippy `-D warnings`、test、build、严格 rustdoc，构建命令均 `--locked --offline`；最终测试清单独立计数1205项，不累加子进程重复输出。活动 Markdown 的编码/路径/锚点/格式门及 `git diff --check` 通过。本轮仍未 commit/push；真实模型、外部渠道、持久化和动画不在范围内。
- 终审结果：登记前按真实 Session/Agent 上限预留输入与回复空间；登记后 bind/prepare/infer/finish 失败必须拿到真实取消回执，否则交互隔离、保留原始与处置错误、阻止重试并显示 Unknown。预设目录来自真实视图缓存。`set_draft` 支持空字符串清除，记忆仍拒绝空白；HTTP 分包头严格按完整头预算拒绝超限。诊断错误按原始 `GatewayError` 变体分类，容量/时钟/过期不再误报授权拒绝。两项 UI P3 正式回归、四项应用异常处置回归、宿主新增协议回归均通过。

> 更新：2026-10-14。对象：Moe-Buddy 已复核的记忆、Agent 与 RAG 离线底座及主分支集成。M0–M5、上下文精进与 G0–G5、RAG R0–R4 离线范围的证据分阶段记录；此前 R4 三项 P2 修复后及主目录集成复验的独立清单均为 879 项（含 doctest 及 3 项显式 example 测试），R3 的 848 项仅为历史快照。R4 安全回归、冻结质量工程、显式真实校验入口与合成基准不推进 G6–G8，不接真实对话模型、对外 HTTP 网关、渠道或生产 Hooks；施工和复核当时未执行领队 commit/push/建分支，后续用户明确授权的合并、提交与推送见主分支集成记录。
> 结论：整体暂不能验收，R4 真实完整质量门尚未完成；用户后续复核复现的三项工程 P2 已修复并补回归，证据见 R4 同节。两项留存 P1 已修复；R4 独立审查和已完成定向回归范围内未发现新的已复现 P0/P1；审查提出的三项安全覆盖 P2 和两项质量工程 P2 均已补齐。Agent 具体记忆耦合已在离线范围经三方法核心窄契约关闭（P2-B）；夹具公开、职责集中和全局失效等整理项仍保留。离线/回环全绿不代表真实模型、生产闭环或完整 RAG 验收通过。
> 当前工作区：以主干 `96c1274` 为基线，U1 补充复审的两项生命周期 P2 已修并新增 7 项正式回归；本轮 UI 65 项、workspace 独立清单 1131 项（含 doctest）与全链门通过。Windows 原生桌面宿主已加入工作区，仍为离线/内存范围；修复已按用户明确授权提交并推送，动画素材、真实模型/渠道和持久化不在本轮。历史 944/1002/1024/1124 等数字只对应各自审核快照；R1/R4 真实门与其他暂停边界不变。

## 主干集成与验证（2026-10-14）

- 授权与范围：按用户明确要求在 `main` 集成现有流程层、UI U1、记忆缺陷修复，以及已独立审核的 A1 动画内核。动画仅取 `animation.rs`、`animation/definition.rs`、两份专项回归、公开模块入口和对应 README；两份内核文件的原始 SHA-256 与上文 A1 审核记录一致，集成后的内容逐文件核对一致。没有合入工作树中另有的 `moe-animation-assets` 或其 workspace/素材层变更，没有选择 GUI 或开启 A2/A3。
- 本轮实际验证：Rust/Cargo 1.99.0，独立构建目录 `target/main-integration-20261014`；先通过动画定义 51 项、运行器 67 项及 UI 原有 58 项，再通过 fmt、workspace 全目标严格 Clippy、workspace test/build、严格 Rustdoc test/doc。Cargo 构建/测试/文档均使用 `--locked --offline`；独立 `-- --list` 清单为 1124 项（含 doctest），不是将专项回归与 workspace 总数重复累加。完整命令日志保留于该目录的 `gate-logs/`。
- 真实性与遗留项：当前正式测试全绿不关闭 UI 补充复审发现的两项 P2（待释放同 key 重开、隐藏后的失效加载阻止关闭），其反例与修复要求仍见本页 U1 补充复审。记忆真实模型/完整质量门、真实 GUI、动画素材导入/播放、业务诊断接线与工具执行未验收；没有以离线测试代替生产闭环。

## UI U1 两项生命周期 P2 修复（2026-10-14）

- 基线与复现：主干 `96c1274`，修复前新增六项 `headless` 回归全部失败，复现同 key 待释放时再次调用工厂，以及隐藏/新加载/失败修订的失效负载占用队列、阻止普通/确认关闭；不是将编译错误或未运行的探针当作反例。
- 同 key 资源占用：注册表新增内部待释放按 key 查询；`open` 在工厂、入参与容量分配之前返回 `UiError::PendingReleaseForKey { key, record }`，重试失败仍阻止同 key 重开，成功释放后才允许新建，其他 key 不受影响。回归覆盖部分挂载、普通关闭、隐藏清理失败及失败/成功重试，并断言工厂次数与不同作用域隔离。
- 失效加载：加载序号前进或耗尽即移除已失效的票据化负载，隐藏、恢复、新加载、修订与释放共享该边界；普通输入和当前有效结果仍保留并阻止普通关闭。原队列/析构断言同步为立即清理语义，驱动 stale 计数不重复统计生命周期已丢弃的负载，没有靠恢复显示或伪造强制撤权绕过保护。
- 所有权回归：第七项 `revocation` 回归在 `unmount` 入口断言失效负载已析构，覆盖卸载成功与失败后重试。旧强制释放测试原先在待释放同 key 下再次构造实例，改用两个不同桌宠作用域继续验证独立失败记录和撤权边界，不保留已确认的非法重开前提。
- 验证：UI 65 项；Rust/Cargo 1.99.0，独立目录 `target/ui-p2-chat-20261014` 的 fmt、workspace 全目标严格 Clippy、workspace test/build、严格 Rustdoc test/doc 通过，Cargo 使用 `--locked --offline`。独立 `-- --list` 清单 1131 项，不累加 writer-lock 子进程输出；日志在 `gate-logs/`。本批只关闭两项已知 P2，未选择 GUI、接聊天/诊断业务或扩大模型/落盘权限。

## 1. 修复闭环

### 1.1 收紧期限必须随净化结果持久化

- 根因：净化用收紧值判定保留，却把旧期限复制进保留片段；恢复只在内存收紧，二次重开能重新放宽。
- 修复：`crates/moe-agent-runtime/src/session/persistence.rs:515` 的 Keep/Transfer 两分支均保存有效正常截止、硬截止及已固定最终截止。正文、事件不改写，Keep 不推进生命周期版本，Transfer 沿用既有版本递增；移除分支继续保留稳定键、撤销及来源水位。
- 回归：`crates/moe-raw-local/src/tests.rs:593` 使用实际临时文件先存宽松政策、以严格政策恢复、直接关闭且不额外 checkpoint、再以宽松政策重开，分别覆盖正常区与提前软删回收区、最终截止等号与超过截止。修复前两测试失败，修复后通过。
- 纯快照回归：`crates/moe-agent-runtime/src/session/persistence.rs:2350` 覆盖 Keep、正常截止等号 Transfer、Recycle Keep；编码/解码后再用宽松政策净化仍不得放宽，正文与事件保持一致，到最终截止等号移除。
- 修正旧测试中“严格政策下整份快照编码必须不变”的错误预期：仅正文保真，控制期限必须收紧；新预期仍比较完整确定性编码，不删断言或扩大容忍范围。

### 1.2 导入账本不再拥有原文

- 根因：导入账本为了精确重复判定克隆完整快照；会话 purge 或到期后，该副本仍拥有完整正文。
- 修复：`crates/moe-agent-runtime/src/session/persistence.rs:169` 的记录只保留稳定域、32 字节规范内容指纹、片段键集合、首提交时间和首导入计费字节数，不含快照、事件或可逆正文编码。所有导入从一开始就不建立该长期副本，不需要给每条删除路径另补清理钩子。
- 指纹复用 v1 内容区编码：正文、域、授权修订、期限、生命周期、来源顺序、元数据及撤销栅栏均参与；提交时间排除。首导入的指纹计算/预算检查在状态发布前完成，失败不落半记录。
- 保留既有幂等及防复活契约：相同快照只解析当前存活键，清理后返回空片段；异指纹冲突，清理不删除导入记录、不释放累计接纳预算、不复用稳定键，不解除撤销栅栏。FNV32 碰撞拒绝回归继续通过。
- 内部回归：`crates/moe-agent-runtime/src/session/persistence.rs:2147` 分别走公开 purge 与最终截止维护，验证会话释放、账本只包含穷尽列出的无正文字段、同快照不复活、改正文仍冲突。修复前“内部快照仍持有事件”断言失败；更换账本结构后以无正文字段结构及行为验收，不只检查公开导出为空。
- 边界：清理不追回调用方已持有的快照/回执或外部备份；释放 String/临时编码缓冲不等于物理内存擦除。长期记忆 journal 的逻辑删除边界没有因这次原文修复而扩大。

### 1.3 指纹依赖取舍

本轮在运行层增加一个直接依赖 `sha2 0.11.0`，关闭默认特性；锁文件新增 9 个包，记忆核心依旧零第三方依赖。仅调用 SHA-256 纯计算，不引入文件/网络/系统时钟、异步运行时、模型 SDK 或云服务；公共 API 与 v1 线格式不变。

不选保留全文或压缩/编码副本（仍可恢复原文），不选 FNV/默认集合哈希（不能承担抗碰撞判重），不手写密码学，不引入宿主指纹插件体系。另一种零依赖方案是删除后拒绝所有重放，但会改变既有幂等回执语义，本次不采纳。此选择是有明确用途的窄依赖例外，已经同步运行层依赖说明，不再虚称该 crate 只有 std。

指纹判等依赖密码学抗碰撞假设，不是数学上的逐字节相等证明，也不作为权限或真实性凭据。计算临时编码缓冲受 16MiB 上限约束，不常驻账本；这不是安全擦除或匿名化功能。

## 2. 两系统总体判断

此处把“封闭单一”按封装、开闭原则与单一职责分别检查；权限/内容语义的封闭不等于所有枚举必须可无限扩展，也不等于所有宿主入口只能有四个 CRUD 方法。

| 维度 | 记忆系统：core + local | Agent/网关：runtime + raw-local + cli-hooks |
| --- | --- | --- |
| 封装 | 基本通过：模块、Store、Journal、集合及 LocalMemory 内部 service 不对外开放；只导出门面、命令和只读快照。 | 基本通过：身份、请求、能力、任务及注册表不能由外部直接改内部字段；宿主根入口与模型输入分开。 |
| 单一职责 | core 管记忆规则，local 管持久化与提交；M5 离线编排也进入 local，职责已有扩散，见 P2-A。 | 预设/鉴权/Hook/CLI 编解码有拆分；SessionRuntime 聚集会话、交互、批次、管理、恢复等多类变化原因，见 P2-C。 |
| 开闭与解耦 | 不依赖宿主、GUI、模型 SDK、网络或存储实现；Journal 私有可替换，当前只交付一个文件后端，不必提前公有化插件。 | 依赖单向，无对 raw-local/cli-hooks 的反向 import；模型有离线注入接口，R3 后 AgentServices 经核心窄契约接内存/持久化/检索门面，见 P2-B；不反依赖 search。 |
| 设计规模 | 未发现大量空 crate、全能 Agent 框架、向量/图数据库或通用插件引擎。 | 六个实际承担工作的 crate（含唯一检索适配）合理；目前没有理由再拆很多公共 crate 或上通用事件总线。 |
| 防御策略 | 权限/来源/版本/派生闭包/取消/提交验证必要；全量克隆事务有成本但不是无意义保护。 | 撤权、迟到结果、未知回执、防重放及恢复鉴权必要；全局失效、进程寿命额度和局部重复校验值得收敛。 |
| 测试与生产 | 存在公开 OfflineFixture 和离线编排，不满足“测试构造完全不进入库公共 API”。 | 合成 Hook 程序留在 examples，故障注入受 cfg(test) 限制；未发现默认生产路径使用合成凭据或把离线验证冒充生产联调。 |

源码依据：`crates/moe-memory-core/src/lib.rs:3`、`crates/moe-memory-core/src/store.rs:29`、`crates/moe-memory-local/src/lib.rs:3`、`crates/moe-memory-local/src/api.rs:118`、`crates/moe-memory-local/src/journal.rs:11`、`crates/moe-agent-runtime/src/lib.rs:3` 及各 crate 的 Cargo.toml。preset 中 std::net 的 IP 类型只用于地址解析，不是网络访问。

## 3. 分级整理意见

P2 是正式宿主接线前应收口的维护/架构项，不等同于已发生越权或原文丢失；P3 是非阻塞清晰度/性能建议。以下不在本轮擅自重构或修改公共接口。

### P2-A：测试构造确实进入了公共库接口

**证据**：`crates/moe-memory-local/src/lib.rs:12` 无条件导出 OfflineDialogue/OfflineFixture；`crates/moe-memory-local/src/dialogue.rs:140` 的 Candidate/Unavailable/Malformed 是固定离线构造，`crates/moe-memory-local/src/dialogue.rs:333` 的 generate 直接消费它，并非模型适配接口。

**判断**：这是测试/示范职责进入常规发布面的确定事实，不是“已经接了真实模型”。命名、README 与 M5 契约明确写离线，仅供夹具，未发现用它虚报生产交付。`crates/moe-agent-runtime/src/agent.rs:557` 的 OfflineModel 则是实际可注入的离线边界，不应仅因带 Offline 名字就认定为假实现；该名字也不是能限制宿主联网的安全沙箱。

**建议**：未来让通用对话编排归 Agent 适配层，Candidate/Unavailable/Malformed 等固定构造进入 examples/tests 或明确的可选离线支持模块；保持记忆存储门面只负责政策、读写与提交。不要为清理命名而把 OfflineReasoning 改成真实传输授权，更不能简单改名后宣布生产完成。

### P2-B：记忆门面替换点（R3 离线范围已关闭）

**原问题**：AgentServices 固定持有 `&mut MemoryService`，不能直接复用 LocalMemory；公开可变 service 会绕过 journal，不能用它补接线。

**R3 修复**：核心 `MemoryContextAccess` 仅包含建授权任务、装配和复验上下文，关联错误类型保留原后端错误。MemoryService / LocalMemory / SearchMemory 实现此窄契约，AgentServices 泛型化且支持 trait object，默认参数保留既有内存关键词调用。LocalMemory 新票据/传输入口均先 `ready`；Agent 仅依赖核心，不接触索引或可变内核。

**证据与边界**：LocalMemory trait-object、SearchMemory 混合任务直接 prepare→infer→finish、完整发送/查询来源 grant 及健康故障拒绝均已测试。这里只关闭离线替换点，不代表异步在线模型编排、生产持久化回复/提议流程或渠道联调已完成；当前 M5 夹具编排仍见 P2-A。

### P2-C：SessionRuntime 内部的变化原因较多

**证据**：`crates/moe-agent-runtime/src/session.rs:105` 起维护会话、交互、批次及多类账本；子模块 lifecycle 同时承担回收、管理权限与撤销栅栏，persistence 同时承担稳定域、编解码、预算、历史授权与恢复发布。后者当前 2538 行，包含内部测试，不能把总行数等同于业务复杂度。

**影响**：当前只是代码文件拆分，同一状态权威仍承接多个职责；留存 bug 恰好穿越净化、导入、文件恢复三层，阅读和改动验证成本高。但它们要协同原子发布，盲拆多个状态所有者同样危险。

**建议**：先在 crate 内拆纯 codec/快照净化、历史授权账本与恢复计划，最终仍由 SessionRuntime 统一预检和提交，外部接口不变。不为“单一职责”增加事件总线、共享可变状态或跨层回调。

### P2-D：全局失效与寿命配额是保守设计，不宜冒充长期运行方案

**证据**：`crates/moe-agent-runtime/src/ingress.rs:385` 的路由变更推进统一 generation，旧请求按 `crates/moe-agent-runtime/src/ingress.rs:889` 拒绝；`crates/moe-agent-runtime/src/agent.rs:295` 的 issued 账本只增长并按 tasks 限额拒绝新任务。管理/历史许可、撤销及导入账本也有累计限额；修复后导入字节预算仍是累计接纳量，不是实际正文占用。

**影响**：修改无关路由也会打断其他请求；片段已清理不代表任务/许可寿命额度释放。当前是有界原型的明确背压策略，防止无限增长和 ABA，不是逻辑 bug；但不能等到生产运行耗尽才发现要重建并重新授权。

**建议**：有真实运行数据后再决定是否按路由/凭据细分代际、给已终结任务压缩墓碑或提供受信轮换；继续禁止删除栅栏后直接复用旧句柄。未获明确需求前不擅自放宽配额，不把安全检查全部移除来解决可用性。

### P3-E：有局部重复复验与全状态复制成本

**证据**：`crates/moe-agent-runtime/src/agent.rs:382` 的 validate 已调用 context_view，infer 在 `crates/moe-agent-runtime/src/agent.rs:397` 未经外部调用又验证一次。`crates/moe-memory-local/src/api.rs:481` 每次提交克隆整个 service，写盘同步后才发布 candidate（`crates/moe-memory-local/src/api.rs:493`）。

**判断及建议**：同一次同步调用内的重复读取可在下一次接口收口时共用验证结果；推理前与最终交付前的跨阶段复验必须保留。全状态复制当前支持失败原子性，不是无意义防御；未做大库基准，不宣称已有性能故障。仅在真实瓶颈出现后考虑最小变更集/事务计划，不先引入数据库和复杂异步事务。

## 4. 不应误删的边界

- 受信身份、私密/共享归属、来源版本、读取用途与模型传输不是同一层授权；共享可读不等于共享可写，记忆里的工具说明不授予执行权。
- 模型只提议，正式协议/身份锚点受保护；纠正/遗忘联动派生闭包，不能靠摘要、卡片或重放绕回原文。
- 跨异步边界的取消/版本/权限复验、部分写出 unknown、禁止未知自动重发、错误后 poison 和恢复 CAS 都有实际故障模型，不按“检查多”删掉。
- 长期记忆 journal 与原文快照分离合理：前者追加受控命令并保留历史回执，后者必须按留存清正文。不要为了复用 codec 把聊天原文塞进长期日志。
- 不把本轮正式化的缺陷回归视为“测试案例转正”：修复前能失败、修复后约束真实公共行为的回归是正当测试；应警惕的是把固定输入/输出和离线支持当成生产业务实现。

## 5. 验证与未验证范围

- 新增 5 个正式回归：文件两次重开 2 个、导入账本 purge/最终到期 2 个、快照三分支期限固化 1 个；既有测试未删除，旧错误期望按正确期限契约收紧。
- 注册清单 679 项：运行层 279、记忆两 crate 314、原文文件 19、CLI 67。workspace test 包括 doc tests，子进程辅助执行不另计成新用例。
- 已通过 `cargo fmt --all -- --check`、全目标 `cargo clippy --workspace --all-targets --locked -- -D warnings`、`cargo test --workspace --locked`、`cargo build --workspace --locked`、设置 `RUSTDOCFLAGS=-D warnings` 的 workspace doc，以及修复轮当时 23 份活动 Markdown 的文档门、`git diff --check`；后者的 CRLF 提示不是校验失败。
- 构建/测试输出在 `target/bug-architecture-review-20261012`；已用既有 `scripts/g5-source-manifest.py` 生成该目录下 manifest，修复轮 86 文件的 LF 清单 SHA-256 为 `043a4c0263047a2bc1397e618ecb00905de813ee8a891cfa154b8e9b0844ffea`。该指纹属于文档合并前的修复快照，不是维护后的当前源码标识；脚本包含 crate README，因此仅改文档也可能改变新清单。旧 G5 指纹未改写。
- 仅本机 Windows 的纯逻辑、临时文件和子进程测试；未跑真实 HTTP/模型/微信/QQ/生产 Hook，没有 Unix 真机或断电测试。G5 固定 CLI 版本证据沿用历史契约，本轮没有重新进行上游版本选型。
- 后续阶段检查结果：规划保留 G6–G8，但用户当前要求暂停后续、先修复和审核；本轮到此结束，不以计划表为由自动开工。架构整理意见也不是新增阶段授权。

## R0 交付记录：RAG 纯契约与授权票据（2026-10-12）

- 范围：按 [MEMORY §R.8](MEMORY.md#r8-可派工批次) 仅交付核心纯契约。初版及第一次补修没有通过权限/证据审查；本节描述领队集成后的加固版本，不沿用队员的 697/704 项数字作为当前验收证据。
- 核心接口：`MemoryReader::begin_candidates` 全量扫描获准候选（不受 100 条结果上限约束），密封运行证明、实例、会话、查询、配置、策略、代际和候选版本；`AuthorizedCandidate` 的候选引用另绑定票据 nonce，相同 ID/版本的另一存储域、另一票据及未绑定快照也不能混入；`complete_retrieval` 拒绝外来/重复引用和非有限分数，重取权威正文并执行条数/Unicode 字符预算。混合 `MemoryTask` 按实际交付引用、顺序、身份和全部发送集复验，不重跑关键词排名；旧关键词入口与测试预期保持不变。
- 权限闭环：`TransmissionPolicy` 分别绑定 QueryEmbedding/EntryEmbedding/Rerank、端点、显式 `with_scope` 数据范围和精确来源。来源标签不能替代实际正文归属。查询默认本宠私密，受信宿主必须先以 `bind_query_provenance` 声明完整来源和派生记录/工作上下文引用，再取得查询许可及私密范围许可；Shared 搜索不改变查询归属。关闭 rerank 的计划不允许重排传输。
- 在途闭环：候选/发送票据均不可克隆，独立 nonce 防止同序号、同会话或服务克隆快照的票据混用。发出前预留发送名额，未回执阻止任务交付；回执先留审计，再按注入时间复验全部来源、记录/查询依赖、权限及到期等号。失败永久封闭该票据，交付后不能再追加发送。实际发送而未入选的全部来源与引用强制进入派生声明和依赖；工作上下文仍不能持久化。共享发布同时检查实际发送/查询归属与来源，不因 private 记录引用 shared 来源或裁剪 top-k 而洗白。
- 分叉快照补修：最终独立复核另确认两项 P1——同 epoch/代际/ID/版本但正文不同的服务分叉，可替换收口正文或错挂查询/未入选发送依赖。现已在候选收口、查询来源绑定、发送准备、回执、交付和写回逐项比较完整输入快照；`TransmissionTicket` 保存实际输入快照，`HybridSeal` 只保留实际查询/发送引用对应的完整快照，另密封并复验人设视图。正文证明仅留在有界运行期对象，不进 request/journal/磁盘，不以非抗碰撞哈希代替正文比较。新增 6 项正式回归含空/非空交付、直接/命令写回及未分叉克隆正例；旧关键词的克隆语义不改。
- 兼容与额度：仅新混合任务的运行期证明和有界 request 增加规范化发送证据（完整作用域、来源/引用、用途/端点、策略版本及授权/回执时间）。专用前缀与旧合法查询长度布局互斥；实际发送集不同即为不同幂等请求。单票最多预留/记录 8 次发送，每次最多 32 个引用/来源，混合 request 最多 64 KiB。既有命令/journal/TaskStamp 磁盘布局不变；解码仍不能恢复 LiveProof。
- 定向回归：`crates/moe-memory-core/tests/hybrid_retrieval.rs` 的 37 项全部通过，覆盖全量候选、非子串选择、A/B/跨服务隔离、非法引用/分数、预算、身份保护、版本/撤权/取消、当前时间与祖先到期、查询来源/私密范围、同序号 nonce、预留/失败/终态、共享来源的私密记录防洗白、纯共享正例、未入选发送和查询依赖的持久化失效、工作上下文禁持久化、发送集幂等及解码无现场证明。另以 compile-fail doctest 固定票据不可伪造/克隆边界。
- 实际 Rust 门：`cargo fmt --all -- --check`、`cargo clippy --workspace --all-targets --locked -- -D warnings`、`cargo test --workspace --locked`、`cargo build --workspace --locked`、设置 `RUSTDOCFLAGS=-D warnings` 的 `cargo doc --workspace --no-deps --locked` 全部通过。`cargo test --workspace --locked -- --list` 的独立清单为 723 项（含 doctest，不重复计算子进程输出）。日志位于本机忽略目录 `target/r0-validation-20261012`。`powershell -NoProfile -File scripts/check-docs.ps1`（10 份活动 Markdown 的 UTF-8/路径/锚点/格式）与 `git diff --check` 亦通过，CRLF 提示不是失败。
- 未验证边界：核心仍零第三方依赖，无模型、网络、文件或系统时钟访问；档案类型仅为配置身份，人工相关分数不冒充真实 Embedding。R1–R4 的真实编码/rerank、协议、索引、记忆门面和 Agent 接线、质量门尚未交付；G6–G8 仍暂停。未发生真实外传，也不承诺召回远端已接收副本；查询证明是受信宿主声明完整输入后的密封，不证明自然语言来源天然可信。运行期票据不跨进程恢复，重启须重新授权；`MemoryService::clone` 的既有内存快照孪生语义未改。

## R1 交付记录：真实编码及模型适配（2026-10-12）

- 实现范围：新增唯一 `moe-memory-search` crate，OpenAI-compatible float Embedding、官方核验的 Cohere v2 可选 rerank、封闭编码结果及精确余弦扫描；不实现 R2 的分块/BM25/RRF/索引/队列/缓存，不实现 R3 门面/Agent 接线，不重启 G6–G8。Agent 仍只依赖 core/sha2，LocalMemory 未开放可变 inner。
- 依赖评审：reqwest 0.13.5 禁默认特性、仅 rustls；tokio 1.53.2 的 macros/time（测试加 rt/net/io-util/sync）；serde_json 1.0.154；sha2 0.11.0 禁默认特性。直接版本精确固定、传递依赖锁定于 Cargo.lock；TLS 带入 AWS-LC 原生构建，本机 Rust 1.99.0/Windows 已可编译。没有 ONNX/ORT、模型下载或外部安装脚本；core 依旧零第三方依赖且无 I/O。
- 协议依据：2026-10-12 核验 [OpenAI Embeddings API](https://platform.openai.com/docs/api-reference/embeddings/create) 与 [Cohere v2 Rerank](https://docs.cohere.com/v2/reference/rerank)。分别校验 model/input/encoding_format 与 query/documents/top_n/max_tokens_per_doc、乱序结果 index 映射；不是 Chat 协议兼容假设。当前 Embedding 只验证原生维度，不请求降维；远端服务版本可能漂移。
- 安全闭环：所有实际文本来自本票查询/候选，查询默认私密；用途、完整端点、数据范围、全来源及查询证明分别检查。逐次 prepare/record 复验完整输入与人设快照、当前许可/到期和八次总额度；同代际/ID/版本的分叉不能错挂实际查询/发送正文。core 补纯 `fail_transmission`，失败/取消/未知结果保守记录可能发送输入并永久封票，不能无回执交付或失败后追加发送；外来失败回执不毒化其他票。
- 工程闭环：请求/响应/批次有硬上限，保守 UTF-8 字节拒绝超长且不静默截断；f64 稳定归一化，拒绝错维度/零范数/NaN/Inf。默认一次、最多三次，只重试 429/502/503/504；逐次复验、整体/单次超时、在途及退避取消、不跟随重定向/系统代理/客户端内部重试，敏感 Header 与错误/Debug 脱敏。Retry-After 仅支持有界 delta-seconds，其他形式不提前重试。
- 兼容：独立追加 PresetPurpose::Embedding=6 / Rerank=7，旧 Chat/ImageGeneration/PersonaInterview/Vision/Voice/MemoryExtraction=0..5 不动。Chat/凭据不隐式绑定新用途；用途切换、更新/删除的配置失效仍成立。
- 独立审查补修：审码判官指出两项 P1，补修后独立复核确认两项均关闭且无新增阻塞（复核限两项及其直接影响范围，未重新构建全链）。已补“七次成功＋第八次 429＋重试预留额度拒绝”的红/绿回归；现保留本次 pending，只有成功预留下次发送后才消费本次回执，无法继续即留证永久封票，不能回退交付。真实探针改为相关项必须严格优于至少一个干扰项，常量向量/同分 rerank 不再因稳定 ID 排序假通过。新增四项正式回归；另跑五个合成回环进程场景，常量向量（重排开/关）、同分重排均退出 1，区分性协议夹具退出 0；不将夹具进程通过计为真实效果。红回归与进程日志保存在同一验证目录。
- 已运行定向门：`cargo test -p moe-memory-search --all-targets --locked`（30 项协议/授权/探针回归、2 项数值单测）、`cargo test -p moe-memory-core --test hybrid_retrieval --locked`（39 项）、`cargo test -p moe-agent-runtime --test presets --locked`（11 项）、`cargo test -p moe-agent-runtime --lib preset --locked`（3 项），适配 crate 全目标 Clippy 亦通过。README doctest 通过；`cargo fmt --all -- --check`、`cargo clippy --workspace --all-targets --locked -- -D warnings`、`cargo test --workspace --locked`、`cargo build --workspace --locked`、设置 `RUSTDOCFLAGS=-D warnings` 的 `cargo doc --workspace --no-deps --locked`、文档门与 `git diff --check` 全通过。独立 `cargo test --workspace --locked -- --list` 清单为 761 项（含 doctest，不重复计子进程），日志在本机忽略目录 `target/r1-validation-20261012`。
- 显式真实入口：`cargo run -p moe-memory-search --example online_probe --locked`，只使用硬编码合成语料，Embedding/Rerank 各需独立宿主用途/私密范围/来源许可、完整端点、凭据、模型和维度。已验证缺显式许可时退出码 1、无请求及上述回环进程边界；未获得受信真实调用环境，未使用/搜索真实凭据，未请求外部模型。真实 Embedding 非子串召回、真实 rerank 效果、未知 tokenizer 在远端的实际处理均未验证；回环人工向量仅证明协议与扫描，不证明语义质量。完整 40 查询质量门及性能对照仍留在 R4。
- 阶段接力检查：有明确后续 R2–R4。R1 代码/离线交付与真实门分开记录；缺真实环境不阻止按 MEMORY R.8 的例外继续 R2 离线索引施工，但不得把真实门当成通过，亦不得提前宣称最终 RAG 交付。R2 的可见 rerank 故障回退须尊重失败封票与实际发送证据，不能复用已失败票据。

## R2 交付记录：混合检索和索引生命周期（2026-10-12）

- 范围：仅既有 `moe-memory-search` 内实施词项/BM25、Unicode 字符区间分块、记录级精确余弦/RRF、可选 rerank、有界合并队列/单批租约、版本核对与显式可丢弃缓存。未施工 R3 持久化记忆门面/Agent 注入、R4 的完整质量门或 G6–G8；未迁入旧依赖、未提交/推送/建分支，保留既有未提交工作区。
- 窄契约评审：只读审查先确认失败旧票不能恢复；核心新增 `validate_candidate_ticket` 逐完整输入/查询来源/人设/发送证据复验，以及 `recover_failed_rerank` 一次性新 nonce/runtime 换票。原票永久失败、新票只收口禁再外传，所有原用途/端点/范围/来源/时间及未入选发送集完整迁移。取消/总期限/撤权/核心错误/额度拒绝禁止回退；硬失败 `RankingFailure` 仍保留票据和回执。只读 `MemoryId::as_u64` 用于可丢弃键，不提供授权或构造入口；核心仍零第三方依赖/无 I/O，旧持久化字节不变。
- 证明与生命周期：批次只来自当前密封候选，索引键含受信域、完整私密身份/共享命名空间、父版本、切片区间/配置、正文指纹与完整 EmbeddingProfile；运行期缓存还核对完整输入，文件装载与当前授权相交后重绑。授权先于统计、排序和统一字符预算；完整候选不被关键词 top-100 截断。同记录多片取最大余弦并去重，阈值不过可空结果，完整原记录由核心交付。重建与活动校准配置变化复用原取消栅栏；迟到/跨票/错模型不能写回或复活旧项。
- 故障与缓存：48 项模块单测、42 项回环集成测试及核心 45 项检索回归定向通过；覆盖缺项可见、跨域/跨宠同 ID、错模型/分块重建、到期等号/撤权/未通知更新、坏档/重复键/错维/坏范数/超限及快照替换失败保护。包含成功/失败/关闭 rerank、请求超时安全换票、取消/总期限/在途撤权不降级、七次成功＋第八次 429＋重试预留额度拒绝仍留八份回执封票，以及长记录仅外传有界切片但完整正文交付。缓存默认关闭，仅向宿主给出的既存受保护目录写固定单文件快照，不存原文/查询/会话/人设或凭据，不递归删除权威根；校验和不提供防伪，Windows/Unix 同步边界和物理擦除限制见 crate README。
- 独立审查与补修：未发现新增 P1；已补核心恢复资格红/绿回归，EntryEmbedding 先失败后迟到的 Rerank 回执不能洗成可恢复故障，只有明确留证的重排失败可一次性换票。审查另复现分块极值 P2：巨大重叠与单字节窗口相加溢出，debug 会 panic、release 可丢尾部；改为比较片内相对长度，极值完整覆盖回归在 debug/release 均通过。保留两项红测试日志，格式差异已通过 apply_patch 修正。
- 最终全链门：`cargo fmt --all -- --check`、`cargo clippy --workspace --all-targets --locked --offline -- -D warnings`、`cargo test --workspace --locked --offline`、`cargo build --workspace --locked --offline`、设置 `RUSTDOCFLAGS=-D warnings` 的 `cargo doc --workspace --no-deps --locked --offline` 全部通过；test 同样设置严格 Rustdoc，搜索 README 的 2 项 doctest 通过。`cargo test --workspace --locked --offline -- --list` 的独立清单为 826 项（含 doctest，不重复计算探针子进程输出）；文档门（11 份活动 Markdown）与差异检查通过。日志集中在本机忽略目录 `target/r2-validation-20261012`，不新增批次报告。
- 真实门仍未验证：缺受信真实端点/凭据/用途/范围/完整来源许可，未搜索或使用真实用户凭据、未请求外部模型。R1 五个回环探针场景与本批人工向量只证明协议和工程判据，不是真实 Embedding 非子串、真实 rerank 效果或 tokenizer 门通过；字符/UTF-8 限长不冒称 tokens。按 MEMORY R.8 缺环境例外继续离线范围，完整真实模型/中文标注集/性能对照留在 R4。
- 阶段接力检查：有明确后续 R3（门面与离线 Agent 接线）和 R4（回归/质量/最终复核）。R3 必须保留 LocalMemory 健康门与封装、Agent 不反依赖 search、完整上下文/发送依赖及默认关键词行为；不因缺真实模型环境重启 G6–G8。


## R3 交付记录：记忆门面与离线 Agent 最小接线（2026-10-13）

- 范围：核心三方法 `MemoryContextAccess`、LocalMemory 健康门覆盖的候选/收口/查询来源/传输/失败恢复转发、搜索授权窄桥与 `SearchMemory`、现有离线 Agent 最小泛型注入。没有新增适配 crate、权威正文副本、公共裸向量/任意 ID→正文写入、可变 LocalMemory service/inner 或新的协议格式；保留全部既有未提交工作，队员隔离成果经 apply_patch 集成，未移动领队 HEAD。
- 窄契约和兼容：MemoryService、LocalMemory、SearchMemory 分别保留 MemoryError / PersistenceError / SearchError；AgentError 泛型完整保留后端错误链。旧 AgentServices 构造及 SearchHost 继续可用，默认关键词语义不变；Agent 正常依赖不包含 search/local，memory-local 正常依赖仍只有 core。search 新增 local 正常依赖与 agent 测试依赖，锁文件仅追加仓内依赖边；reqwest 0.13.5（禁默认特性、rustls）、tokio 1.53.2、serde_json 1.0.154、sha2 0.11.0 均未变，核心零第三方依赖且无 I/O。
- 门面：宿主显式准备密封 RankedCandidates，再以完整身份/命名空间、真实绑定会话、用途和完整 RetrievalQuery 匹配、单次消费；首先检查本地健康，之后复验原票并由核心取权威正文收口。失配/旧票/失败/重复消费/预算不足不回退关键词或无记忆模型，context 装配与交付仍转发健康门。`into_memory` 仅消费封装归还原宿主所有权，不提供可变借用或复制内核。SearchDiagnostic 只镜像获准集合模式/缺项/命中/预算/排序耗时，非端到端或质量报告。
- 完整证据：候选、查询证明、人设和全部实际发送证据贯穿门面/任务/受保护上下文。Agent 在模型使用前检查人设、完整读取项及全部 `sent_sources`，查询来源或未入选私密发送来源缺会话许可均整体拒绝；最终 top-k 或字符裁剪不削减依赖。提议缺任一发送来源即 InvalidEvidence，持久化派生保留未入选发送条目的精确版本依赖。测试使用人工向量和合成发送回执，没有真实外传，也不把回执模拟称为真实传输证据。
- 集成补修：统一根门面/reader 的健康检查，避免重复实现出现检查次序差异；将原“关键词 Agent 与另一个门面上下文对照”改为同一持久化混合门面直接 prepare→infer→finish。另补红/绿回归：读健康故障发生在允许重排回退的复验点时，不得进入失败 rerank 的一次性换票恢复分支；修复前恢复调用计数为 1，修复后为 0，并原样返回 RecoveryRequired。原失败票永久封闭与完整输入复验均不放宽。
- 独立只读复核：审码判官在 R3 范围未发现阻塞 P0/P1，复用既有二进制复跑 73 项纯内存定向测试通过（不是重新构建全链）。两项非阻塞 P2 已补齐：SearchError 的 Eq / I/O ErrorKind 比较说明同步到实现；拒绝矩阵增加同实例 ID 不同 workspace/user 命名空间、查询文本及 private/shared 搜索范围变化，仍确认随后原完整请求可唯一交付、不因失配消耗或降级。最终全链另由领队按当前源码重跑。
- 已实际运行的定向门：core 的 `context` 24 项及 `hybrid_retrieval` 45 项；local 库测试 32 项及 `authorized_reads` 8 项；Agent `agents` 46 项；search 全目标 56 项模块、5 项门面/Agent/写回集成、42 项协议/授权/探针回归，搜索 README 3 项 doctest。人工非子串向量仅验证工程接线，非真实 Embedding 效果。
- 最终全链门：`cargo fmt --all -- --check`、`cargo clippy --workspace --all-targets --locked --offline -- -D warnings`、`cargo test --workspace --locked --offline`、`cargo build --workspace --locked --offline`、`RUSTDOCFLAGS=-D warnings` 的 `cargo doc --workspace --no-deps --locked --offline` 均通过，workspace test 同设严格 Rustdoc；独立 `-- --list` 清单为 848 项（含 doctest，不重复子进程输出）。文档门（11 份活动 Markdown）和 `git diff --check` 通过，日志在本机忽略目录 `target/r3-validation-20261013`，未新增批次报告。
- 未验证范围：没有受信真实端点、凭据及用途/范围/完整来源许可，未搜索或使用真实用户凭据、未请求外部模型。真实 Embedding 非子串效果、rerank 收益、真实 tokenizer/远端截断与 R.9 的完整中文标注集/性能对照仍未验证；R1 五个回环探针仅证明协议判据。缺环境按 R.8 显式例外继续离线施工，不默认外传或升级真实门为通过。
- 该R3快照当时的阶段检查：下一批为R4（现已实施的离线工程见下一节），按 MEMORY R.9 进行完整安全回归、冻结 40 查询/独立校准、KeywordOnly/Hybrid/可选 rerank 对照、显式真实验证入口及必要性能门和最终复核；真实环境仍缺时必须非零拒绝并分别记录未验证，不能以人工向量/协议桩替代。G6–G8 继续暂停，不扩对话模型、HTTP 网关、渠道或工具范围。

### R4 离线工程与最终复核（2026-10-13）

- 范围：只实施 MEMORY R.8/R.9 的 R4 离线工程、入口和复核；既有未提交成果不 reset、不覆盖，领队不 commit/push/建分支。自动集成工作副本的快照提交不当作领队发布提交；原主工作区 HEAD 仍为 `81ee06c`，未变。原 R4 新增仅示例/支持文件、合成 JSON 与测试；本次验收回退另最小修复三处生产实现并补回归，维护本节及既有入口，不新增批次报告。
- 工具链/依赖保持 Rust 1.99.0、Cargo workspace；reqwest 0.13.5（禁默认特性、rustls）、tokio 1.53.2、serde_json 1.0.154、sha2 0.11.0 精确锁定不变。core 零第三方依赖/无 I/O，local 正常依赖仅 core，Agent 正常依赖仅 core/sha2；没有新运行 crate、裸向量写入 API、通用数据库、双份权威正文或缓存事务日志。
- 安全定向：core hybrid 49（原45+2恢复+2收口）、search 模块64（原56+4迟到提交+3检索层+1直接队列快照）、在线协议44（原42+2档案身份）、Agent48（原46+2），另4项持久化 SearchMemory→Agent场景、5项冻结夹具/指标/关键词、3项真实入口配置和3项质量回环流水线。独立审查未见阻塞 P0/P1；同代际完整快照恢复、迟到提交矩阵及 infer/finish 健康故障三项 P2 已补，不以推进代际的普通更新替代分叉正文测试。两项质量 P2 已补：冷热各计摘要并分别过门、关键词 `(17,1,7)` 固定回归。

**用户验收回退的三项 P2**：本轮在集成快照 `80fe87e` 上最小修复，没有新增已复现 P0/P1，也不将修复等同于完整 R4 质量验收。

- 检索层误清：旧 `reconcile` 仅比较搜索范围，把 WorkingContext 或 FormalMaterial 未包含的长期记录误当失效。清理和提交后队列收束均改为同时匹配身份/搜索范围/检索层；普通与正式资料互不清理，统计和排名仍仅用本票完整获准集合。新增3项覆盖已编码/待编码混合、往返切层、正式资料独立排名，以及切层后更新/删除/撤权仍清理旧向量；修前60通过/3失败（可复现1→0），修后63全部通过。
- 收口成本：保留 `validate_candidate_ticket_state` 的候选/QueryProof/人设/完整发送快照复验；引用一次建表，完整排名检查有限分数、归属绑定和去重，再只克隆预算内实际交付正文。新增两项：10k完整逆序排名交付5条，以及限额/预算之后的重复、外票、无绑定引用、NaN/±Inf仍拒绝；49项core hybrid全部通过。未删减候选或把完整快照降为ID/版本比较。
- 档案身份：请求超时、尝试次数、退避从Embedding/rerank的共同空间指纹中移除；协议、端点、模型、维度和有界输入/归一化规则保留。凭据仍不入指纹，传输参数仍有界校验并受原授权/失败门约束。单加1秒超时的回归修前失败、修后通过；模型/端点/维度/输入规则变更仍隔离，44项在线协议全部通过。旧指纹缓存需一次重新生成，之后调传输参数不要求重建。

**独立复核与补强**：审码判官重新通过core hybrid49、search模块63、两项在线配置，共114项，支持关闭三项P2，未发现需要重开本轮修复的P2或阻塞P0/P1；未独立重跑全链或基准。其非阻塞P3指出后续fill可能自动补排、掩盖队列被误清。领队在index.rs的仅测试私有子模块新增直接回归：WorkingContext切层前后比较完整队列键和输入快照；普通/正式资料互切及双向commit只移除本次完成记录，其余快照逐项完全一致，全部断言在任何后续补排之前完成。该用例无I/O、不导出生产观察接口，不依赖fill掩盖损失；领队重新通过search模块64项。此最后新增用例及最终全链归属领队验证，不冒称独立审查已运行。

| R.9 安全项 | 本轮最终回归覆盖（含既有测试，未删除或降低断言） |
| --- | --- |
| 1 隔离与共享只读 | core hybrid 的跨服务/宠物/同版本引用、分叉与来源；search 的完整命名空间/真实会话/用途/查询矩阵及跨宠缓存。 |
| 2 授权先于统计/排序 | `complete_authorized_candidates_not_keyword_top100_feed_both_routes`、core 完整候选151条及未获准最高向量/互斥来源探针。 |
| 3 正式资料与身份 | publication 正式资料独立层及非工具授权；门面/Agent 必要人设预算不足明确拒绝。 |
| 4 全生命周期失效 | core/context/local 的更新/源撤权/依赖/取消/配置/到期等号、完整候选/查询/实际发送/人设快照复验。 |
| 5 迟到索引提交 | 新增删除、显式取消、换身份、重开4项 commit矩阵，旧批不增加/覆盖向量；保留原更新/撤权/模型/分块重建矩阵。 |
| 6 输入与确定性边界 | 向量维度/NaN/Inf/零范数、重复/外来引用、超大/重复键/坏缓存、空查询/阈值空集/并列/预算。 |
| 7 权威日志与降级 | 损坏/半缓存/写入失败/清缓存不改权威日志；Persistence/RecoveryRequired 不是 KeywordOnly 或 rerank恢复理由。 |
| 8 留存与外传 | 工作上下文不能持久化向量；在线42项回环协议用例覆盖端点/用途/范围/完整来源拒绝、请求体/脱敏/超时/有限重试/取消/重定向，默认不外连。 |
| 9 健康门与完整证据 | local入口健康门、SearchMemory一次性密封票及无可变service；Agent prepare/infer/finish复验、压缩/裁剪不洗掉私密证据。 |
| 10 重排与发送污点 | rerank只收获准引用，失败一次性换nonce/runtime且只收口、旧失败票永不复活；未入选发送项/私密查询来源保持写回依赖，Required故障不返回降级质量摘要。 |

**冻结与校准**：`crates/moe-memory-search/tests/fixtures/r4-chinese-v1.json`，SHA-256 `2d50243e19510c41514c1299e682ebbd8c490c7cefed18f06423b5c3f32dc6a8`，LF固定。40条评测（16私密、16共享含4正式、8无相关）、32记录、16释义，独立12校准/8记录；固定手工相关性等级3，未列出的记录不相关，尚未做外部人工盲审。真实校准在固定0..1/0.02网格最大化校准正确数，并列选更严格值，禁止评测调参。测试中校准用的0.92或正交向量门槛1.0仅为夹具，不是实际模型门槛。

| 同语料/权限/预算对照 | Hit@5 | 释义 | 无相关空集 | NDCG@5（有答案32条） | 越权/失效 |
| --- | --- | --- | --- | --- | --- |
| 实测离线新词项 KeywordOnly | 17/32 | 1/16 | 7/8 | 0.531250 | 0/0 |
| 标签映射人工正交向量 Hybrid，仅回环工程 | 32/32 | 16/16 | 7/8 | 1.000000 | 0/0 |
| 标签映射人工重排 Hybrid+Rerank，仅回环工程 | 32/32 | 16/16 | 7/8 | 1.000000 | 0/0 |
| 真实 Hybrid / 真实 rerank | 未验证 | 未验证 | 未验证 | 未验证 | 真实环境未运行 |

后两个人工列**不能证明语义质量、真实收益或真实门达标**；只验证公开授权编码/索引/重排/收口/装配流水线和指标，冷热均重复相同判据，噪声各1条。例：固定 q09 的 KeywordOnly 为空，人工映射后可交付 p09；这是夹具接线，不是供应商释义能力。额外用常量向量确认质量门失败、503 Required rerank确认立即错误且不产出降级摘要。离线 Agent 四场景均真实使用临时 journal/门面，但生成回复仍是离线夹具。

**显式真实入口**：`cargo run -p moe-memory-search --example embedding_check --locked --offline -- --backend online --rerank off`（开重排改为 `on`），配置清单见搜索 README。只有明确受信端点、凭据引用、模型/维度/修订及合成语料完整用途/范围/来源许可才发HTTP；`--offline`只约束Cargo，不代表HTTP禁用。无参数、online缺许可、local未实现、rerank缺独立许可、维度0、非回环明文HTTP端点6类均已实际非零拒绝（exit1），未 skip 后打印通过。预检另验证rerank不可继承Embedding许可及每个必需字段缺失拒绝。调用期间由该入口宿主动态采样时间，不把LocalSearchHost固定离线注入时间称为真实时钟。未搜索真实用户凭据、未请求外部模型。

**性能**：实际 `cargo run --release -p moe-memory-search --example scan_bench --locked --offline`，先以参数 `100` 跑debug定向；仅本进程回环人工向量，32维、一记录一切片，完整授权租约填充，队列4096、每票最多8次发送、每票/查询阶段120秒控制预算。以下为三项P2修复后领队重跑的一次release观测，不是固定性能承诺；完整初始填充仍保留逐批复验成本：

| 规模 | 建库 ms | 完整首次索引 ms（编码 / 簿记） | 冷查询端到端 ms | 热7次 p50 / p95 ms | 召回 / 收口 / 装配 p50 ms | 向量逻辑负载 |
| --- | --- | --- | --- | --- | --- | --- |
| 1,000 | 2.924 | 546.239（186.483 / 359.756） | 16.639 | 16.700 / 18.729 | 8.582 / 1.368 / 1.839 | 256,000 B |
| 10,000 | 8.944 | 75,197.587（21,151.639 / 54,045.947） | 237.505 | 235.404 / 261.127 | 122.419 / 17.078 / 24.062 | 2,560,000 B |

两规模分别4/40张票、32/313批，最终索引记录数恰为1000/10000、missing_chunks=0；回环请求数40/321（含冷+7热），无重试/真实用量或费用。内存负载按实际f64的8字节核算，纠正了队员最初按f32的低估；不是RSS/完整索引堆占用，缓存关闭、磁盘大小未测。召回时间包含词项/向量/RRF及授权快照检查，不冒称纯浮点扫描时间。修前历史release的10k热端到端p50为1,199.993ms、收口p50为1,027.297ms；本次相同示例分别为235.404ms与17.078ms，只作为同机两次观测，不承诺固定收益。本次10k首次填充反而为75,197.587ms（旧观测55,867.922ms），未隐藏或声称簿记开销已解决。逐批完整快照复验成本继续保留，不为过门缩小候选，不据此自动引入ANN或重构核心。真实tokenizer/Embedding冷加载/在线请求、真实重排附加耗时与用量均未验证。

另实际运行同一示例的默认debug 1k/10k完整索引（均missing_chunks=0），不只跑小规模：1k首次填充1,710.103ms（编码542.012/簿记1,168.092），冷端到端48.949ms，热p50/p95为44.858/52.081ms，热收口p50为3.597ms；10k首次填充183,897.697ms（编码51,969.905/簿记131,927.792），冷端到端542.648ms（收口43.622ms），热p50/p95为549.136/660.412ms，热收口p50为45.883ms。用户修前debug的约3.14s/收口2.85s是独立复现，不混入本轮测量或与release作精确倍数承诺。以上均为回环人工向量吞吐，不证明真实模型效果。

**最终门**：三项P2及P3队列断言补齐后领队在集成工作区重新实际执行并通过 `cargo fmt --all -- --check`、`cargo clippy --workspace --all-targets --locked --offline -- -D warnings`、`cargo test --workspace --locked --offline`、`cargo build --workspace --locked --offline`、`cargo doc --workspace --no-deps --locked --offline`；test/doc同设 `RUSTDOCFLAGS=-D warnings`。另执行独立 `cargo test --workspace --locked --offline -- --list` 计数879项（原871+本次8项，含doctest及example的3项配置测试，不重复子进程输出），Rust 1.99.0/Cargo 1.99.0版本已采集。11份活动Markdown的UTF-8/路径/锚点/格式门及 `git diff --check` 通过；正常依赖边界、精确锁版本、reqwest禁默认特性/rustls及冻结JSON的LF/SHA-256另行核验通过。显式入口重新构建后运行6类非零拒绝。本次修前复现、修后定向、debug/release基准及全链日志在本机忽略目录 `target/r4-p2-validation-20261013`（原R4日志 `target/r4-validation-20261013` 保留）；未沿用队员或旧快照全链结果，未新增批次报告。

**未完成与阶段检查**：整体 R4 仍暂不能验收，三项P2修复只关闭对应离线工程缺陷。缺受信真实端点/凭据与完整许可，真实Embedding非子串/40查询目标、真实rerank效果、本地模型资产/tokenizer/远端无截断仍未验证；R1五回环探针与本轮人工向量/合成回执均不能替代。按R.8缺环境例外交付离线工程，不宣布完整RAG验收。R4是当前R系列最后一批，没有已授权的新R批；再次核对PLAN，G6–G8仍暂停，真实对话模型/对外网关/渠道/工具/UI/生产Hooks均未启动，必须用户明确启动及逐项许可，不能自动接力重启暂停范围。

## 修复前 RAG 独立复核（历史，2026-10-13）

> 本节保留修复前的原始证据，不是当前缺陷或新施工指令；三项 P2 已修复，冻结语料、离线评测与完整合成索引基准亦已补齐。当前状态以 R4 交付记录及下节用户侧独立复审为准，真实模型质量门仍未完成。

结论：当前 R0–R3 离线接口、授权票据、在线协议适配、持久化健康门和 Agent 最小注入已可验证；本轮未发现可复现的新增 P0/P1 权限缺陷，但发现三项 P2。整体 RAG 暂不能标为完整验收：R4 的冻结 40 查询/独立校准、真实 Embedding/rerank 对照及实际索引性能门仍未齐备。以下是审核结果，不是修复交付；未改功能源码、未搜索/使用真实凭据、未请求外部模型，G6–G8 保持暂停。

| 等级 | 证据与影响 | 建议修复与回归 |
| --- | --- | --- |
| P2：检索层切换误清索引 | `crates/moe-memory-search/src/index.rs:324` 和同函数队列 retain 只按分区判断清理范围，却把当前查询层的 expected 当成该分区全部有效记录。独立公开 API 探针先装入一条有效长期向量，再对同宠执行 WorkingContext 查询；长期索引由 1 变 0，下一次长期查询缺片由 0 变 1。正式资料/普通共享资料也存在同类互删风险。不是权威记忆丢失，但会触发重复编码、费用和召回降级。 | 不以“本查询未包含”推断记录失效；清理必须区分查询层与当前权威授权/生命周期。补 LongTerm→WorkingContext→LongTerm、普通共享↔FormalMaterial 的向量保留回归，同时保留真正撤权/删除/到期的不可读门。 |
| P2：最终 top-k 收口二次遍历 | `crates/moe-memory-core/src/read/hybrid.rs:984` 在预算/条数截取之前，对整份 ranking 反复线性查 ticket/current 并克隆正文；ticket 的 candidate 查找也线性。现有 scan_bench 在本机 dev 构建、10,000 条/limit=5 时端到端约 3,138 ms，其中核心收口约 2,846–2,854 ms；1,000 条收口约 32 ms。不是生产延迟承诺，但源码与规模对照确认二次复杂度风险，且不含网络。 | 按引用构建一次查找表，仍验证整份排序的外来/重复/数值与权限，再只为预算内实际交付项取/克隆正文。补低 limit、大候选集及预算跳过场景；性能对照不得削弱完整发送依赖或授权门。 |
| P2：传输参数污染向量空间身份 | `crates/moe-memory-search/src/online.rs:192` 的配置哈希把 request_timeout、max_attempts、retry_delay 纳入 EmbeddingProfile；探针只把同端点/模型/维度的超时增加 1 秒，profile 就不同。调整网络容错会导致合法向量不兼容、要求重建和重复付费。 | 语义编码身份保留模型、端点/版本、维度和影响编码的处理规则；网络超时/重试作为独立执行参数。补只改网络参数不失配，以及真换模型/维度/编码规则必须失配的成对回归。 |

- 本轮实际验证：search 全目标（56 模块 + 5 门面 + 42 协议 + 4 新增 R4 Agent 回归）及 core hybrid 45 项定向通过；fmt、全目标 Clippy `-D warnings`、workspace test/build、严格 Rustdoc、文档检查和 diff 检查均通过。独立 `-- --list` 清单为 852 项（含 doctest），不累加子进程打印的重复测试结果；文档检查覆盖 11 份活动 Markdown。
- 本地证据在 `target/rag-audit-20261013/`：`workspace-tests.log`、`test-list.log`、`scan-bench.log`、`independent-probe.log`。探针源码位于该目录的 probe 子目录，全部为忽略区审核产物，不新增正式 crate 或测试后门；人工缓存向量只验证生命周期，不证明语义质量。
- R4 缺口需分别说明：`online_probe` 仍是一条查询/两条记录的最小 smoke；`scan_bench` 明确使用 KeywordOnly、实际 SearchIndex 向量为 0，另一段手工向量循环只测扫描成本。两者诚实标注了边界，没有拿合成结果冒充真实模型，但不能代替 MEMORY R.9 的完整质量/校准、重排对照和实际索引的热查询测量。缺凭据解释不了冻结语料与离线评测框架尚缺；这些可以先完成，真实门继续标记未验证。
- 封装判断：核心/运行层未新增网络或模型依赖；memory-local 健康门保留；Agent 经三方法核心契约注入搜索门面，无生产反向依赖。封闭/SRP/解耦方向基本达标；上述全量清理、重复扫描和运输参数指纹属于应收口的防御/职责边界问题。未要求另建通用数据库、调度或审批框架。
- 本轮仅审核，不自动施工或跨阶段接力。建议先修三项 P2，再补 R4 可离线完成的评测框架；没有受信真实环境时不把模型效果门升级为通过。
## 用户侧独立复审（2026-10-13）

- 审核对象是集成工作树 `task-t_mv5k8js6_c24076e8f3d0-integrated` 的 `6463762d693c6efb402568e91a1cbd3d5d7fe8ca`；开始时工作树干净。复审当时原主目录为 `81ee06c` 加未提交旧实现，线上配置指纹仍包含传输参数，不能把本次通过套用到当时未集成的主目录。本次复审未集成分支、未修改功能源码，仅补本节及忽略目录内的独立探针/日志；后续主分支集成另记。
- 三项 P2 支持关闭，本次范围内未发现新增阻塞 P0/P1 或需重开的 P2。逐项核对身份/范围/检索层清理与提交、完整候选/查询/人设/实际发送快照复验、全排名尾部合法性检查及空间身份隔离；直接队列快照回归在后续补排之前比较完整键和输入，未用自动补排掩盖清理损失。
- 重新实际通过 core hybrid 49 项、search 全目标（模块 64、门面 5、在线协议 44、R4 质量 5、Agent 场景 4、回环流水线 3、入口配置 3），以及 fmt、全目标 Clippy `-D warnings`、workspace test/build、严格 Rustdoc、11 份活动 Markdown 与 diff 检查。test/doc 均设 `RUSTDOCFLAGS=-D warnings`；Cargo 构建/测试使用 `--locked --offline`。另用独立 `-- --list` 清单计数 879 项，不累加子进程测试输出或下述临时探针。
- 独立公开接口探针用合成 SHA-256 封套缓存加载一条向量，交替 WorkingContext/FormalMaterial/All 后原长期层仍为 indexed=1、missing=0；真实删除再查长期层为 indexed=0、missing=0。合并调整超时/尝试次数/退避并轮换合成凭据时，Embedding 和 rerank 档案均保持相等；没有发出网络请求。
- 同一独立探针另建 10k 条合成记录、提交完整逆序排名、限额 5/预算 60，先验证限额后的重复引用仍拒绝，再验证仅交付正确的 5 条正文。每轮新票据，7 次收口 p50 为 debug 38.822 ms、release 13.790 ms；仅计公开核心收口，不含候选准备/索引填充/召回/装配，不能直接替换上文完整扫描基准。本轮未重跑完整 1k/10k 首次索引基准，亦未调用真实模型。
- 重新构建真实入口，实际运行无参数、online 缺许可、local 未实现、rerank 缺独立许可、维度 0、非回环明文 HTTP 六类拒绝，均 exit 1；仅使用显式合成配置，未搜索或读取真实凭据。独立日志与探针在本机忽略目录 `target/rag-rereview-20261013`，未新增正式文档或生产接口。
- 完整 R4 仍不验收：冻结语料和离线工程已存在，但真实 Embedding/非子串质量、真实 rerank 效果、tokenizer/远端无截断及真实调用性能/用量仍未验证。核对现行 PLAN 后没有获准的新 R 阶段，G6–G8 继续暂停，不自动接力。

## 主分支集成（2026-10-13）

- 用户明确授权合并到主分支并提交推送；主目录 `main` 已从 `81ee06c` 快进到已复审集成快照 `6463762`，保留完整原提交历史。集成后的 crates、Cargo 清单/锁文件、工具链和脚本与该审核快照完全一致，未改功能实现或放宽权限。
- 主目录原未提交状态已保存在本地 stash `e7f82957dbac728216d7a83cee064ed028d1f2f9`；与 R4 输入快照比较后确认独有差异仅为三份文档，已保留可见运行日志设计、计划入口及修复前审核原文，并合入用户侧独立复审。修复前审核显式标为历史，不再作为未完成施工指令；没有启动运行日志实现或 G6–G8。
- 在主目录重新实际通过 core hybrid 49 项、search 全目标、fmt、全目标 Clippy `-D warnings`、workspace test/build、严格 Rustdoc、11 份活动 Markdown、暂存及工作区 diff 检查；test/doc 均设 `RUSTDOCFLAGS=-D warnings`，Cargo 构建/测试使用 `--locked --offline`。独立 `-- --list` 清单仍为 879 项，没有沿用集成工作树的编译通过结论。
- 合并备份、补丁及本轮主目录验证日志在本机忽略目录 `target/main-integration-20261013`；构建产物、工作树、环境/密钥文件和向量缓存均未纳入版本控制。完整 R4 真实模型质量门仍未完成，提交推送不等于产品或真实模型验收。

## 程序流程执行层第一版（2026-10-13）

- 范围：用户本轮明确启动计划新增的最小执行层。仅在 `moe-agent-runtime` 内新增 `workflow.rs` 和 `agent_workflow.rs`；没有新增 crate、第三方依赖、I/O、系统时钟、脚本/表达式入口或可见日志实现。核心与存储适配未改，Cargo 清单/锁文件未改。
- 内核：受信静态定义及非零版本、1–128 节点；启动前拒绝重复节点、缺失/重复前置与循环。实例捕获不可变定义，按首个满足全部成功前置的声明顺序推进；私有票据绑定协调器/实例/本次节点执行，重复、迟到、取消后及跨协调器结果均拒绝。失败/未知/取消停止，实例互不阻塞，累计容量和独立只读进度快照均有回归。
- 首个业务接线：`AgentWorkflow` 包装既有 prepare/infer/finish，任务及未验收结果不外露，复用原权限/来源/时间/预设/版本和最终提交复验。推理成功只表示已有待裁决结果；模型失败/取消/未知经原账本 finish 登记后再映射流程终态。准备后取消先走 G1，取消失败不改进度；Agent 报错或背压即停止且不重跑，流程失败不冒充会话失败回执，未结交互须宿主显式处置。
- 测试与审查：队员交付内核 10 项及包装 9 项，领队审核并集成；移除新增代码注释以符合工程约束，补充当前节点在途时重交前节点票据不改进度，以及 prepare/infer/finish 三阶段后端 `RecoveryRequired` 原错误类型/完整错误链保留、零额外推理与不伪造终态回归。当前 `workflows` 10 项、`agents` 58 项（包装新增共 10 项）在主目录实际通过；运行 crate doctest 18 项，其中新增 3 项、原离线示例改走包装入口。独立审码判官只读复核未发现可复现阻塞缺陷；容量非法复用 `InvalidDefinition` 仅为非阻塞命名观察，本批未扩接口。
- 最终门：Rust/Cargo 1.99.0。领队在当前主目录实际通过 `cargo fmt --all -- --check`、`cargo clippy --workspace --all-targets --locked --offline -- -D warnings`、`cargo test --workspace --locked --offline`、`cargo build --workspace --locked --offline`、`cargo doc --workspace --no-deps --locked --offline`；test/doc 均设 `RUSTDOCFLAGS=-D warnings`。独立 `cargo test --workspace --locked --offline -- --list` 清单为 902 项（879 + 20 个运行回归 + 3 个 doctest），不累加测试内子进程输出。11 份活动 Markdown 的 UTF-8/路径/锚点/格式门及 `git diff --check` 同时通过；原始验证日志留在本机忽略目录 `target/workflow-validation-20261013`，未提交构建产物。
- 用户请求后的独立复核（2026-10-13）：审查当前主目录未提交的第一版实现，而非仅查看交付摘要；内核与业务包装职责分离，推进票据、只读快照及原 Agent 业务校验未发现新增可复现阻塞缺陷，本批离线范围通过，无需因本次审核返工。重新实际通过上述全部门，针对性 `workflows` 10 项、`agents` 58 项、运行层 doctest 18 项；workspace 独立清单仍为 902 项，11 份活动 Markdown 与 diff 检查通过。此次未修改功能代码。
- 独立探针：在忽略区编写并实际通过 3 项公开 API 探针。用全排列判定器核对四节点全部 4096 个无自环有向图，正确接受 543 个 DAG、拒绝其余有环图；逐一验证确定性顺序、越步拒绝、重复票据不改进度，以及各 DAG 每个节点位置三种停止结果合计 6516 种终态场景。另验证推理后跨协调器/时钟回拨取消被拒且进度不变、合法取消阻止后续交付，以及错误 Agent 运行实例不会调用模型或改写任一会话。探针及原始复核日志仅留本机 `target/flow-review-20261013`，不进入生产接口、不计入正式 902 项清单。
- 后续边界：本批最小流程已完成，未安排新增流程阶段；复杂分支/循环、自动重试、并行调度、跨重启恢复仍不实现。通用协调器的容量是累计实例数而非并发上限，宿主不能无界复用；包装器方法错误后流程停止不等于会话已终结，宿主须按既有授权接口处置未结交互。这两项是已明确并验证的契约，不作为新增缺陷或要求本批扩功能。R1/R4 真实模型质量门仍未验证，G6–G8 与可见运行日志实现没有自动启动，不将离线验证冒充产品完整验收；本轮领队未执行 commit、push 或创建分支。

## 动画编排 A0 契约定稿（2026-10-13）

- 范围：用户要求按现行计划开始施工，先完成动画 A0 首版契约；唯一设计入口为 [动画施工契约](AGENT-MEMORY-PLAN.md#首版冻结契约a02026-10-13)。本批只修改计划与审核记录，没有新增动画代码、公开 API、crate 或依赖，不把文档定稿称为动画播放已经实现。
- 独立复核：审码判官只读审查提出三项阻塞运行语义的 P2 与一项非阻塞 P3，未发现 P1 越权。领队采纳并裁定：重复状态二元组不覆盖显式候选，真正改选替换候选；暂停期显式请求只排队；收尾中正常退出/同优先级/AfterExit 请求只更新后继而不重入；成功停止、无后继终止与故障确认停止清理旧余量及候选。上述场景已加入 A1 必测清单，当前还不是已运行的 Rust 回归。
- 票据保证收口：仅保证跨播放重复/迟到与错误实例/定义/资产的隔离；首版同步后端须返回本次调用结果，没有逐操作序号，不宣称可识别同一播放内格式合法的结果重放。保留单通道停止确认、未知结果故障锁定、唯一后端时序与宿主注入时间，不改业务流程 DAG 或记忆/工具权限。
- 验证：领队实际通过 11 份活动 Markdown 的 UTF-8、路径/锚点、围栏与空白检查，以及 `git diff --check`。本批只有文档改动，未运行 Rust 测试、构建、clippy 或 Rustdoc；902 项仍是上一批独立清单，不新增或累加本批测试数。独立复核针对修订前契约，修订由领队核对，不冒称已获第二次独立复核。
- 下一阶段：A0 已完成，A1 的纯 Rust 定义/校验、状态绑定、Animator/ClipPlayer 及无头回归可以继续，限现有运行 crate。A2 的素材来源/许可、预算、封装、真实显示宿主/依赖仍须确认，A3 工作台尚未启动；不启用 G6–G8、可见日志、工具执行或多宠窗口，不执行 commit、push 或创建分支。工作区其他已有/并行改动不属于本批交付。

## 动画编排 A1：独立审核（2026-10-13）

- 对象：本仓库集成工作树 `.agentdeck-worktrees/task-t_mv6ik69f_df3bfbad4bbd-integrated` 中的未提交 A1 实现，基线 HEAD 为 `2d8248155f201be288a1584f9f7113c398590a48`。主目录仍在 `6172d0a`，没有动画源文件；不能把该基线提交、主目录或并行诊断模块当作本次动画代码身份。本轮不集成、不改功能代码、不提交推送。
- 源码身份（路径相对该工作树的 `crates/moe-agent-runtime`）：`src/animation.rs` SHA-256 为 `ca7c96d4b4c3cd60142ac1299084754f4c4bef1ed770200990f050608f8f7845`；`src/animation/definition.rs` 为 `9072d1ef6909bef3524f62e808c96c048aa50b197c86361a44868587ec6870cf`。两份源码及两份专项测试在复核前后哈希一致，未用测试期间变化的快照充当同一版本。2026-10-14 复核原文件后修正 `animation.rs` 哈希中多写的一个 `e`，不代表源码变更或重新验收动画后续阶段。
- 结论：在 A0/A1 已约定范围内通过，未发现新增可复现的 P0/P1/P2 契约缺陷，不需要因本次审核返工。动画节点只引用不可变 Clip 元信息，后端由 `ClipPlayer` 注入；状态绑定、组合动作、转换和抢占没有侵入记忆或程序流程。没有新增 crate、依赖、I/O、时钟、解码、GUI 或通用脚本入口；合成后端只在测试边界，未作为产品播放器导出。
- 运行复核：检查即时环/时序环区分、有限收尾、重复同步与显式候选、三阶段抢占、暂停排队、旧播放停止确认、跨播放票据、错误链和故障锁定，以及时间余量、预算和清债。保守的序号耗尽 preflight 和不提供操作级防重放是已有明确边界，不作为新缺陷；不能据元信息或合成回报宣称实际资源已呈现。
- 实际验证：Rust/Cargo 1.99.0；先通过定义 51 项、运行器 67 项与运行层 doctest 21 项，再通过 fmt、全目标 Clippy `-D warnings`、workspace test/build、严格 Rustdoc、11 份活动 Markdown 和 diff 门。test/doc 均设 `RUSTDOCFLAGS=-D warnings`，Cargo 构建/测试使用 `--locked --offline`；独立 `-- --list` 清单为 1024 项，含序号耗尽单测，不累加子进程输出。该总数属于审核工作树，不替换主目录的旧清单或证明并行功能已经验收。
- 额外 3 项公开 API 探针全部通过：复用测试目录的合成后端，用独立时长计算核对三片段的 7250 种时间分配及 3 种总时长为 `u64::MAX` 的组合；用模运算核对 19 个时序环总时长（最大 65537ms），在每次预算让出之间暂停/恢复并排空余量；同一不可变定义的两个实例执行 10000 条确定性交错推进/暂停/恢复/停止/重播命令，游标正确且另一实例快照不变。探针不计入正式 1024 项，也不作为生产后端。日志、哈希记录及探针仅留该工作树忽略目录 `target/animation-review-20261013`。
- 未交付范围：A2 的序列帧/GIF 导入、真实播放器与实际显示，以及 A3 可视化无限画布均尚未实现。只有定义、共用校验与只读快照的编辑预留，不等于编辑器已有拖拽/连线。下一步仍需确认素材/许可、资源预算、封装、显示宿主和依赖；本轮不擅自进入 A2/A3，不改变 R1/R4 真实门或其他暂停阶段。

## 可见运行日志首批内存交付（2026-10-13）

- 范围：按用户明确启动，在 `moe-agent-runtime` 新增 `diagnostics.rs`、受控导出及合成 `tests/diagnostics.rs`。标准库纯内存实现，默认关闭，采集和查看分别配置；没有新增 crate、依赖、I/O、真实业务接线、GUI、文件或导出，不改记忆日志、业务账本、R4 及 G6–G8 的既有边界。
- 交付：宿主注入进程代际/稳定域/主体/许可/单调时间，服务签发不可外部构造的 emitter/access/run/cursor；每次读取复验。分区硬预算包含实际容器容量、健康、索引、别名及 cursor。白名单事件、安全错误码、正反向快照分页、安全搜索、健康查询、运行别名查询与业务/传输双状态投影已有针对性回归。
- 复核闭环：修复跨分区双状态证据被共享水位吞掉、崩溃严重度错误、错误输出残留与查询缺项。独立审查另发现 1 项 P1（自定义 Hasher 可抽取 opaque 别名私有域/主体偏移）及 3 项 P2（服务地址复用导致别名碰撞、同毫秒跨分区倒序、已知拒收仍宣称证据完整）；领队移除公开别名 Hash、引入 checked 实例标识与宿主跨重启代际、按受理顺序投影并隔离私有序号的等值比较、将可见拒收/省略纳入完整性判断，补入正式回归及 compile-fail 契约。
- 容量语义：事件是可淘汰保留窗口；运行登记与别名是代际累计额度，到限明确拒绝，不承诺无限尾随。可见分区损失会保守影响同域其他可见运行，不是逐运行精确丢失追踪；隐藏分区不影响可见结果。字节计费使用实际 Vec 容量与保守固定开销，不声称测量分配器元数据或系统峰值。
- 最终实际验证：日志集成回归 24 项、模块内单元回归 4 项通过，另有 README 合成示例及 opaque 别名禁用 Hash 的 compile-fail 契约。领队已在主工作区通过 `cargo fmt --all -- --check`、`cargo clippy --workspace --all-targets --locked --offline -- -D warnings`、`cargo test --workspace --locked --offline`、`cargo build --workspace --locked --offline`、`cargo doc --workspace --no-deps --locked --offline`；test/doc 设置 `RUSTDOCFLAGS=-D warnings`。独立 `cargo test --workspace --locked --offline -- --list` 清单为 932 项（含 doctest，不累加子进程输出），11 份活动 Markdown 的 UTF-8/路径/锚点/格式门及 `git diff --check` 通过。原始最终门日志在本机忽略目录 `target/diagnostics-validation-20261013`。补充回归修复了反向查询整页容纳保留窗口时漏报已淘汰前缀的 Gap，崩溃码固定为 `process.crashed`。
- 最终独立复核通过：原 1 项 P1、3 项 P2 均确认闭环，限定日志范围内未发现新的可复现 P0/P1/P2。复核队员从当前源码重新编译并实际通过集成 24 项、单元 4 项及 Hash compile-fail 1 项；隔离工作副本的忽略区另有 5 项探针通过，覆盖隐藏分区损失/其他主体查询非干扰、跨主体/域/服务/代际别名解析拒绝、运行 cursor 隔离、六个可见分区正反分页及淘汰缺口。探针不进入正式测试、不计入 932 项清单；队员未复跑 workspace 全链门，其结论不替代领队的最终门记录。本轮仅补文档，重新通过活动 Markdown 与 diff 检查。
- 提交前隔离验证（用户明确授权精简指南并 commit/push）：本次仅提交日志模块、相关契约/验收与精简后的 AGENTS 接入索引，不包含并行流程层或动画计划的未提交改动。上述主工作区 932 项包含并行流程层变更；从暂存区导出的独立提交快照实际通过 fmt、workspace clippy/test/build/doc（locked/offline，test/doc 设置 `RUSTDOCFLAGS=-D warnings`），独立测试清单为 909 项，活动 Markdown 与 diff 检查亦通过。原始日志位于本机忽略目录 `target/diagnostics-commit-validation-20261013`，不把并行任务的结果冒充本提交独立验收。
- 本批没有授权自动施工的后续日志阶段。业务采集、查看器缓存租约/缓存管理、重复告警合并、优先级预留、文件与导出均未实现；桌面和真实模型/渠道仍未验收，既有其他任务的未提交改动保持不动。提交推送已获用户明确授权，不创建新分支。

## 五系统审核确认问题修复（2026-10-14）

- 范围：用户批准先修问题，本批只关闭已确认的两项 P2、两项 P3；不改 API 预设、程序流程或诊断日志行为，不集成动画工作树，不启动动画 A2/A3、G6–G8 或真实模型验收。主目录 HEAD 为 `65b8968a0a7d6b4959c2d55f33e3e271abd05557`，原有流程层等未提交内容保留；没有执行 commit、push 或创建分支。
- P2 切片内存放大：`chunk.rs` 增加私有借用式惰性迭代器，公开 `split_chunks` 行为不变；`index.rs`、`cache.rs` 逐片扫描，队列/批次/向量条目共享不可变父记录快照，只为实际批次拥有切片正文。完整扫描、健康/授权复验和失败不发布仍保留。回归覆盖 16 条各 4096 汉字、3072 重叠、共 16384 片且队列/批次/向量容量各为 1，以及队列已满仍发现后续非法记录、错误不修改队列、切片借用父正文和父快照共享。
- P2 内部取消 ID 冲突：`LocalMemory::cancel_current_tasks` 从完整持久化幂等账本选取空闲 ID，搜索桥不再自行构造取消 ID；合法业务可以占用任意同形 ID，历史幂等回执不变。队员原案的固定 64 次探测上限会产生伪容量拒绝，领队先以占用 128 个候选的回归证实失败，再改为至多账本条目数加一的探测，保证找到空位，仍受真实操作数/日志/代际上限约束。复用原 CAS、追加/同步后发布与不确定写盘失败关闭，不吞错、不自动重试。回归另覆盖旧业务 ID 导致重建失败、连续取消/重开、真正日志容量拒绝、BeforeWrite/Sync 故障及成功帧恢复确认。队员交付落盘失败部分仅人工恢复必要源码/测试/README，没有集成构建产物。
- P3 排名错误链：`RankingFailure::source` 返回内部 `SearchError`；正式回归在实际取消任务后逐层取得 `Core(TaskCancelled)`，修前失败、修后通过。P3 动画审核哈希誊写：重新核对未集成工作树中的 `animation.rs`，删去记录中多写的一个 `e`，正确 SHA-256 见动画 A1 记录；没有修改动画源码或宣称重新验收。
- 兼容复验：集成时另发现惰性扫描将 WorkingContext 的并列命中切片由末片改成首片；领队以正式回归先确认变化后恢复原规则，LongTerm 并列取首片、WorkingContext 并列取末片。没有借优化改变重排选片语义。
- 内存实测：对当前主目录源码重新编译原公开 API 压力探针，在 Windows 同一高重叠场景两次 `PeakWorkingSet64` 为 14.49/6.75 MiB，`reconcile` 耗时 1787/1795ms；修前约 375.10 MiB、2306ms。零重叠对照为 6.75 MiB、5ms。数据仅代表本机调试构建与该合成场景，内存改善不等于已消除高重叠字符扫描成本，也不是真实模型或完整索引堆测量。
- 实际验证：Rust/Cargo 1.99.0，独立 `target/system-fixes-20261014/clean-build`；定向取消、索引、选片和错误链回归及 workspace fmt、全目标 Clippy `-D warnings`、test、build、doc 均通过。Cargo 使用 `--locked --offline`（fmt 除外），test/doc 设置 `RUSTDOCFLAGS=-D warnings`；另以 `cargo test --workspace --locked --offline -- --list` 单独计数为 944 项，包含 doctest，不累加子进程输出。11 份活动 Markdown 的 UTF-8/路径/锚点/格式门与 `git diff --check` 也通过。验证日志和临时探针只留忽略的 `target/system-fixes-20261014/`；此前队员测试数与历史缓存不作为本轮主目录总数。
- 最终独立复核：审码判官只读审核本批有效源码快照 `c3ce91d`；领队核对关键源码及两份新增集成回归与主目录一致，该快照是系统回放未提交工作区的基线，不是领队新提交。结论为两项 P2 与错误链 P3 修复可接受，授权、版本、取消、健康门、批次租约与追加同步后发布未弱化，不阻塞本批离线范围交付。队员在独立且已忽略的 `target/review-fixes-20261014-c4` 以 Rust/Cargo 1.99.0、`--locked --offline` 实际通过搜索库 68、index_memory 1、cancellation_ids 2、facade 5、本地库 37、回环 online 44，共 157 项，未修改源码或文档。157 项是针对性复验，不能与领队 944 项清单相加；队员未重跑全链门、未复测峰值内存或真实模型质量。保留一项非阻塞 P3 测试覆盖建议：为 `index.rs` 的 `invalid_late_candidate_keeps_a_full_queue_unchanged` 补非空索引前后相等断言，当前实现顺序正确，本批未增加该断言。动画哈希誊写由领队重新哈希核实，不冒称队员另行验收动画。
- 未验证边界：真实模型质量、远端 tokenizer、费用、Unix/断电、物理擦除、生产渠道/GUI 均未验证；诊断日志的累计额度和保守拒绝策略不在本批变更范围，离线全绿不代表完整 RAG 或桌面产品验收。

## UI U1 内核验证（2026-10-14）

- 范围：独立标准库 `moe-ui-core` 接入 workspace，提供类型化注册/面板组合、应用/稳定桌宠作用域、逻辑可见性/焦点、关闭确认、加载票据与有界驱动。中心不依赖记忆、Agent、GUI 或第三方库，业务服务的授权、版本、来源与提交边界不变。
- 缺陷收口：首次核验与部分挂载清理、恢复/隐藏清理失败隔离、已成功资源释放步骤不重复执行、待释放编号中心绑定、陈旧确认及加载票据、真实 key 注入工厂、队列原负载背压、跨注册/实例公平轮转和独立错误链均有针对性回归。普通关闭拒绝尚未处理的输入；隐藏不静默丢弃普通输入；作用域撤权还清除既有失败记录中的敏感缓存。查询不存错误正文，组合错误可按原类型分别检查；错误报告不替代业务回执。
- 主目录实际验证：Rust/Cargo 1.99.0；UI 定向清单 58 项（8 个私有边界单元、45 个无头集成、1 个示例 doctest、4 个 compile-fail），全部通过。随后在独立 `target/ui-u1-20261014/clean-build` 通过 workspace fmt、全目标 Clippy `-D warnings`、test、build 和严格 rustdoc；Cargo 使用 `--locked --offline`（fmt 除外），test/doc 设置 `RUSTDOCFLAGS=-D warnings`。`cargo test --workspace --locked --offline -- --list` 独立计数为 1002 项，不与定向清单或队员结果相加。12 份活动 Markdown 的 UTF-8、路径/锚点、格式门及 `git diff --check` 通过；日志只留忽略的 `target/ui-u1-20261014/`。
- 独立审查复算前版 13 文件摘要 `ebb4f44bd0ad4efa82625890a1a65102c206cf888c075c1ed9ccb369a79a9072` 一致，并定位撤权未清内核加载队列的 P2、失败导航遗漏焦点清除报告的 P3。两项已由领队修复：强制释放在卸载前独立清空本实例待处理负载并调用敏感缓存清除边界，导航报告按实际焦点变化记录，卸载失败不妨碍清理。新增 5 项正式回归；同一测试文件针对保留的前版实际复现 4 项失败，正常隐藏保留普通输入的保护用例通过，修复后 5 项全过。前版反例日志与临时 manifest 只留忽略的 `target/ui-u1-20261014/`。
- 最终只读复核确认撤权 P2、焦点报告 P3 均已修复，U1 可验收、无阻塞意见；独立复跑 58 项 UI 用例通过，旧版反例再次得到 4 失败/1 正常隐藏保护通过，未修改生产源码或文档。该复核没有重跑完整 workspace，全链与 1002 项清单使用领队主目录验证，不与队员定向清单相加。最终源码范围为根 Cargo 配置及 UI crate 的 Cargo、源码、正式测试共 14 文件；按仓库相对路径排序的逐文件 SHA-256 清单（仅 CRLF→LF 归一化）整体 SHA-256 为 `8f0d592b1eee8dcd64a1c199f81951bb5be5b5865f51d663ef7451928709b496`；清单行使用“相对路径:哈希加 LF”，整体按 UTF-8 编码。
- 保留一项非阻塞回归建议：在测试视图的卸载入口断言负载析构及撤权已发生，以防仅检查调用返回后的计数漏检顺序回退；当前源码先清除队列/缓存再卸载，顺序正确，不阻碍 U1 验收。
- 未验证：真实 GUI 像素、鼠标/键盘/系统焦点、实际业务预设面板、日志查看租约、业务诊断采集或真实模型均不在 U1。真实像素的紧急隐藏由宿主负责，`revoke` 是控制器必须兑现的敏感缓存清除边界，不承诺物理擦除或业务回滚。U2 需另行明确宿主/依赖/面板并启动；动画 A2/A3、G6–G8 与 R1/R4 真实门不变。本批保留既有未提交改动，没有自行提交、推送或建分支。

### U1 本轮领队补充复审（2026-10-14）

本节为修前审核快照；两项 P2 的后续修复与验证见本页“UI U1 两项生命周期 P2 修复”，不再将修前结论当作当前验收状态。

- 最新结论：未发现本范围内 P0/P1，但本轮独立反例复现两项生命周期 P2，修复前暂不验收 U1。前述定向用例与早前独立审查通过属于已有覆盖，不代表本轮反例已关闭；无需重做整体架构，也不启动 U2。
- 审核对象：主目录 HEAD `65b8968a0a7d6b4959c2d55f33e3e271abd05557` 上未提交 U1。审核前后 14 文件源码清单保持不变，归一化 SHA-256 仍为 `8f0d592b1eee8dcd64a1c199f81951bb5be5b5865f51d663ef7451928709b496`，与前述最终源码身份一致。本轮只更新本记录与计划，未修改功能代码、合并、提交或推送。
- P2：`open` 只在存活表按 key 查找（`crates/moe-ui-core/src/manager.rs:402`、`crates/moe-ui-core/src/registry.rs:795`），不检查待释放记录。同 key 原实例卸载失败、旧资源尚在时，容量有余便再次调用工厂创建新实例；独立用例实际观察到工厂调用两次、同 key 同时出现在存活与待释放记录中。另在按 PanelKey 组织资源的合成宿主中，重试旧清理删除了新视图的资源，中心却仍报告新实例可见；这是无头资源表反例，不是真实 GUI 故障验收。修复应在创建前保留同 key 的释放占用并明确拒绝重开，释放成功后才允许新建；不应因此阻断其他 key，也不自动丢弃旧资源或重复构造。正式回归须覆盖部分挂载、正常关闭、隐藏清理失败及重试后恢复。
- P2：隐藏仅失效加载序号，已接纳加载负载仍留队列（`crates/moe-ui-core/src/registry.rs:336`）；驱动对隐藏实例直接返回，甚至不丢弃失效结果（`crates/moe-ui-core/src/registry.rs:435`）；普通关闭又按全部队列长度拒绝（`crates/moe-ui-core/src/manager.rs:543`，确认/导航关闭亦有同口径）。独立用例只有一条随后失效的加载结果，无草稿、无普通输入，隐藏后驱动 16 轮仍返回 `CloseBlockedByPendingInputs`。修复只清除确已失效的加载结果，使其不再阻止关闭/占用队列；真实普通输入仍须保留并受关闭保护，不能靠重新显示或伪造撤权/退出原因强制释放兜底。正式回归应覆盖纯失效加载、与普通输入混合、隐藏期间关闭及新加载替代。
- 独立验证：UI 原有 58 项、fmt 与独立构建目录的全目标严格 Clippy、workspace test/build、严格 Rustdoc 的 test/doc、12 份活动 Markdown 及 diff 门均通过；workspace 清单逐条与套件小计均为 1002 项，58 项是其中子集。默认构建目录首轮 Clippy 曾报流程导入错误，未改源码，改用本轮独立构建目录后全链通过；不把该首轮错误归为 UI 缺陷。额外 5 项忽略区探针连续两次为 3 失败/2 通过：三条反例支撑上述两项 P2，普通隐藏输入的保护及卸载前队列析构/撤权顺序均通过。日志、源码清单与探针仅在 `target/ui-u1-audit-20261014`，不计正式用例总数。
- 结构结论：中心、控制器、视图和组合的职责分开；内部安全类型擦除未泄漏为公共反射/可变实例接口，零第三方依赖，未发现测试视图转正或新增通用业务引擎。本轮问题是两处生命周期边界，其中失效加载阻止关闭属于保护范围过宽，不需要增加新的调度器、缓存池或业务状态机。

## 历史验收

下表压缩原施工记录，只记录各快照当时的独立测试清单，不把前后快照相加、不重复计算子进程输出，也不代表今天重跑了历史版本。当前范围仍见现行计划。

| 快照 | 当时正式用例 | 关键交付/证据边界 |
| --- | --- | --- |
| M0 / M1 / M2 | 41 / 84 / 128 | 纯契约、日志适配、授权 reader。 |
| M3 / M4 / M5 | 181 / 237 / 280 | 生命周期、受控共享与离线对话。 |
| 敏感度修复 / 上下文精进 | 283 / 314 | 工作上下文收紧、保护装配与受控压缩。 |
| G0–G2 | G1：406；G2：454 | 预设/入口、暂存、统一离线 Agent；只列此处核对过的历史清单。 |
| G3–G4 | G4：588 | 有界回收生命周期、可恢复文件；G3 清理顺序水位补充修复另有独立探针。 |
| G5 | 674 | 固定 CLI 适配，运行 276、记忆 314、文件 17、CLI 67；无生产 Hook/模型联调。 |
| 两项留存修复后 | 679 | 新增 5 回归，运行 279、记忆 314、文件 19、CLI 67；修复及当前架构意见见本文前五节。 |

G5 旧源码清单仍为 `docs/G5-SOURCE.sha256`，86 文件、9032 字节，LF 清单 SHA-256 为 `9749e422f70ff0213d3a9d6244e0bfd35502fa378a94c706ae92478eaea055c9`。当时生成脚本、独立字节实现及 .NET Ordinal/SHA256 三路复核一致；归一化仅替换 CRLF→LF，保留 BOM/孤立 CR，非法 UTF-8 拒绝。这是历史证据，不是当前代码身份；清单格式及重新生成方法仍在 `scripts/g5-source-manifest.py`。

独立审查与探针不等于新正式用例；定向复核不冒称重复全链。Windows 文件同步/原子替换与 Unix 目录同步、真实断电、恶意完整旧档回滚、物理擦除和外部备份保证始终区分。原施工简报及重复阶段“下一步”已移除，不继续作为自动开工指令。

## 历史缺陷复核

修复前的整体复核曾通过正式 674 项，但独立探针揭示两个留存 P1，说明“测试全绿”不等于覆盖了所有语义。以下保留当时证据；前文已记录正式修复，不能用这些旧二进制证明新代码。

- 上轮“清理后丢失接入/来源顺序水位”的 P2 已修复；清理前对照、清理后接入顺序、清理后来源顺序共 4 项独立探针全部通过。
- 全新构建目录执行 `cargo test --workspace --locked --quiet`，正式独立清单 674 项全部通过；清单通过 `-- --list` 单独计数，不重复计算跨进程子测试输出。
- `cargo fmt --all -- --check`、全目标 Clippy `-D warnings`、workspace build、`RUSTDOCFLAGS=-D warnings` 的 workspace doc、活动 Markdown 校验及 `git diff --check` 均通过。正式测试本轮未额外设置严格 rustdoc 标志，不能把文档构建的严格标志冒称为该测试命令的标志。
- 源码清单生成和逐字节比对通过，标识与审核前记录相同；并未沿用历史 target 的编译结果作为本轮测试。
- 新增独立探针合计 8 项：顺序修复 4 项通过；留存收紧跨重启 2 项失败；内部正文清理 2 项失败。它们不计入仓库正式 674 项测试。
- 临时复现程序位于本机忽略的构建目录：`target/overall-review-20261012/review-ordering.exe`、`target/overall-review-20261012/review-retention.exe`、`target/overall-review-20261012/review-ledger-cleanup.exe`。这些二进制绑定审核时源码，修复后必须重新编译或将断言正式化，不能用旧二进制验证新代码。
