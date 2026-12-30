# Agent Note: 可配置的模型轮次限制与独立会话接续

Status: implemented

## Problem

会话 `session-994805c6-ca24-4336-99de-cedf688eb96e` 出现供应方 `session_turn_limit_exceeded`，服务报已回复 105 轮；本地请求估算与供应方口径并不相同。用户先询问本插件能否承接该方案，随后明确批准按提供方、模型自定义轮次阈值和关闭／仅提醒／自动接续模式。此记录由初次可行性评估更新为获批实现及验收记录；发布和修改用户实际配置不在本次范围内。

原工作区已有 `xingchi_session_handoff` 桥接代码，依赖个人全局 skill 和 macOS 安装路径，且在源工具尚未退出时投递目标；仅依赖模型主动调用也不能确保提前转场。新实现把计数、暂停、持久化和投递交给宿主，任务摘要仍由模型生成。

## Decision

`/handoff` 复用客户端命令注册和当前会话的排队输入。命令本身会改变工作水位，因此模型在本轮获取水位并保存最新摘要，未触发自动接续时再调用 `continue_session`。直接交付旧摘要虽然省一次请求，却可能遗漏最近的工作。接续工具仍负责校验规则、冻结源会话和等待空闲。

### 配置与界面

- `lib/handoff-rules.js` 定义共享契约 `{version:1,rules:[{provider,model,mode,limit,checkpointAt,rolloverAt}]}`；按提供方和模型精确匹配，未知模型关闭。整个规则表替换，空表禁用全部规则，最多 200 条，拒绝重复标识、控制字符和非正安全整数。必须满足 `checkpointAt < rolloverAt < limit`。
- 内置 `magpie-responses / xingchi/gpt-6.1-sol` 的 `100 / 80 / 85` 是可编辑的保守预设，默认关闭，不称作供应方权威上限。`limit` 表达预算参考，不能修改服务商限制。
- `lib/index.js` 导出整个节点可实时修改的 `Config.continuation`。设置界面位于会话表头“模型轮次”，复用既有 Mf* 原语及主题。原生 `settings.describe/mutate` 负责存储与版本冲突；本地未保存草稿在写入失败、外部更新和重连后保留。无法唯一定位本插件设置命名空间、宿主只读或接口缺失时不写入。
- 原生设置服务（0.4.0 起键名 `remote:settings`，更早宿主是 `remote.settings`）经网关返回 `{ok, value}` 信封，失败为 `{ok: false, error}`；客户端必须解包后才能读取 `writable / hasDocument / namespaces`，写入回执同样解包。`lib/client.js` 的 `remoteValue()` 也接受裸结果，并把失败信封转成带 `code` 的错误，使冲突识别仍然有效。直接读信封字段会让弹窗恒显示“未找到支持此规则契约的插件设置”，即使命名空间、schema 和可写性都正常。
- 模型身份可以直接从宿主模型目录选择。宿主 0.3.0 把目录迁到 `models/catalog`（服务 `modelController`），客户端读模型目录服务（0.4.0 起键名 `remote:models`，0.3.x 是 `remote.models`）的 `.catalog()`，结果为 `{ok, value}` 信封，`value` 是 `{default, routableProviders, groups:[{id, name, models:[{id, name, reasoning?}]}], failures}`；0.2.x 的 `remote.session.modelCatalog()` 在 0.3.0-rc.1 已整体移除（安装包内 0 处该符号），因此按 `remote:models.catalog` → `remote.models.catalog` → `remote.session.modelCatalog` 顺序探测（两种键名由 `remoteService()` 统一解析，见下条），两个来源共用一个解包与归一化流程。选中即写入 `provider` 与 `model` 两个字段，文本框保留用于目录外身份。没有任何目录来源或读取失败时不渲染下拉，静默退回手填，不阻塞保存。
- 仅提醒模式按阈值提醒，但同一会话+同一模型只提醒一次是错的：提醒过之后继续消耗轮次就没有任何提示。现在 `checkpointAt` 与 `rolloverAt` 各提醒一次，越过 `rolloverAt` 后按 `Math.floor((count+1-rolloverAt)/5)` 分桶，每 5 次请求重复一次，通知里带上当前尝试次数与该阈值；去重键因此改为 `rollover:<route>:<bucket>`。该模式始终不拦请求、不请求摘要、不创建目标。
- 提醒只报到阈值等于没提醒：真实会话里连着三条提示，用户读完仍不知道要做什么，下一条消息问的是"为什么没有提醒新会话继续"。现在两条提醒都写明下一步——新开会话或压缩上下文；估算达到 `limit` 时改写成"已达配置上限，只能新开会话或压缩后继续"，不再让人自己从数字里推断。
- 拦截通知必须带可执行的数字。规则在会话已经跑过阈值之后才切换到自动时，摘要从未被请求过，而摘要需要一次模型请求才能写出，于是"先有摘要才放行"变成死锁。通知因此附带当前估算请求数、当前 `limit/checkpointAt/rolloverAt`，以及从估算出发可用的最小组合（`checkpointAt=估算`、`rolloverAt=估算+2`、`limit=估算+3`）；恢复文案改为"估算已达 `limit` 时须同时抬高 `limit`"，旧文案只让抬高 `rolloverAt`，在估算 ≥ `limit` 时无解。
- 设置服务是可选能力，组件通过 Cordis 公开的 `ctx.get()` 取 `remote:settings`（0.4.0 起 Cordis 关联服务键名改用冒号；旧宿主只认 `remote.settings`，`remoteService()` 先试冒号再回退旧写法，`ctx.get("remote")` 读父服务不受影响）。直接读取未注入的 `ctx.remote` 会触发 `cannot get property "remote" without inject`；尤其 effect 内未被加载错误处理包住的 `$on` 订阅会使宿主槽错误边界卸载整个 header 入口及其弹窗。现有移动宿主直接渲染 utilities，并非点击后关闭菜单；修复服务访问后保留既有组件归属，关闭重开保留草稿，header 真正卸载时清理订阅。

### 请求、摘要与暂停

- `lib/handoff-store.js` 通过 `appendPluginRecord` 在原生会话日志记录 `plugin:dsh-message-forward/continuation` 状态；插件记录带 `ignorable: true`，否则持久化层会在重启加载时以“未知事件类型”拒绝整个会话（`dsh-session-persistence` 的 `validateStoredEvents`）。`llm/stream` 只处理 agent-loop 请求，在真正发出前预占并 flush，覆盖工具后的继续生成及内部重试。历史基线与新预占分开计算，使用实际 settlement seq 关联，避免把重启前未完成请求和关闭期间的回复错误配对。写盘失败时暂停，不能把未知计数当作零。
- 关闭模式不主动生成摘要或新建目标；仅提醒模式不会自行创建和投递；自动模式在步骤准入及实际请求边界检查预算。已经冻结或完成交接的源会话仍受保护，关闭规则不会使它与目标并行继续。
- `continuation_status` 返回本地计数及工作状态水位；`save_continuation_checkpoint` 保存摘要；`continue_session` 显式请求交接；兼容保留 `xingchi_session_handoff` 名称。提前摘要不结束当前任务，最终交接摘要才 concludeTurn。摘要包括目标、约束、已执行外部操作、未完成项、文件和验证证据。
- `agent/pre-step` 已 claim 的输入在拒绝继续时持久化，并以原生通知提示。工作状态变化后旧摘要不得继续交接。模型没有保存可用摘要时，程序在预算阈值停下，不能承诺强制模型输出合格摘要。
- 规则在会话已越过 `rolloverAt` 之后才切换到自动模式时，不能把用户输入静默吞掉：步骤准入放行一轮，并在该轮末尾追加“必须在 `rolloverAt` 前写出最终摘要”的指令；实际请求边界记下 `state.grace`（`route`、`rolloverAt`、`at`）并放行一次预占，下一轮起才拦截并保留输入。同一 `rolloverAt` 只放行一次，保存摘要时清除 `grace` 与 `summaryRequest`，抬高 `rolloverAt` 后按新阈值重新计算。`lib/handoff-runtime.js` 的 `preStep`、`stream`、`turnStopping` 三处判定必须一致，否则会出现“界面有提示、模型不跑”或反过来的错配。

### 目标创建与恢复

- `lib/handoff-runtime.js` 在工具栈之外等待源 `whenIdle()`，进入 `runMaintenance()` 后检查 `workspace/session-activity`，存在后台任务、子代理或调度工作时暂停。不会通过取消旧工作强行交接。
- `lib/handoff-host.js` 固定交接计划、目标 ID 和投递 requestId。先按实际 cwd 新建独立空白普通会话，再单独附加原工作区分组，避免 create 的 cwd/workspaceId 互斥。继承并核对模型及推理参数、代理预设、命名权限或自定义有效权限；不复制一次性授权，不修改全局默认模型。不能可靠继承的自动权限配置阻断交接。
- 每次投递前复核源设置、摘要和活动状态。创建后失败重用目标；投递回执丢失时凭稳定 requestId 或首条已落盘消息复核，不重复生成目标或摘要。投递 accepted 表示进入目标收件箱，不能表述为目标已经回复。
 - 新目标标题沿用源会话最后一条 `session/title` 事件的标题并追加序号：源标题以 ` (N)` 结尾时变为 `base (N+1)`，否则为 `源标题 (1)`（用户以截图「1-1+1 / 1-1+1 (1)」要求一眼认出同源会话）。通过 `ctx.get("sessionTitle").rename()` 在首次交付记录前写入，`source.kind: "user"` 固定标题、阻止宿主随后用摘要首句自动生成标题；宿主按 `maxTitleBytes`（默认 120 字节）截断导致后缀丢失时，按返回快照的字节上限截短 base 再写一次。标题服务缺失或 rename 抛错时静默跳过，不阻断交付；源会话尚无标题时不写，保持宿主自动标题。
- 临时故障恢复后可在界面保存关闭再恢复自动模式，设置事件会重新检查待处理交接，无需消耗源会话的额外模型请求。已有交接计划保持冻结；计划后到达的输入保留并提示手动转发。尚未生成计划而摘要过期时，需要在实际预算允许范围内增加接续阈值，让源模型更新摘要。
- 已交接（accepted）源会话永久锁定，调高阈值或关闭规则都不能恢复；原拦截通知却无条件附带"抬高 rolloverAt 后重发源输入"的恢复建议，把用户引向无效操作（真实案例：session-41d3300c 已交接后两次"继续"被拦，用户改 20/10/11 仍无效）。现在 `lib/handoff-runtime.js` 的 `recoveryFor` 按状态给出建议：accepted 用中文直接指向目标会话 id（旧会话保留的输入可复制或转发，并说明改阈值或关闭规则无效）；已有交接计划（prepared/created）只给投递恢复建议；摘要有效且等待空闲时说明无需改阈值；只有缺摘要或摘要过期才提示抬高 `rolloverAt`。`continuation_status.recovery` 与工具错误返回同步按状态生成。accepted 拦截通知去重键改为 `blocked:transferred:<target>`，让已收过旧英文通知的源会话在下一次发送时也能看到新指引。
- 冻结（frozen）绑定保存摘要时的路由。切到其他未配置或非 auto 路由（off/remind）时，`lib/handoff-runtime.js` 的 `releaseForeignFrozen` 在 `preStep` 与 `llm/stream` 两处把无计划的冻结复位为 `blocked`，保留 checkpoint 与 `pendingMessages`，下一条输入带着被拦消息在新模型上继续，旧路由的自动投递被放弃；同路由 off/remind 仍保持冻结等待设置恢复后投递（不消耗源模型请求），已交接 accepted 永久锁定，已有交接计划（prepared/created）不释放。真实案例：session-97e890a7 在 chatflowsai/gpt-6.3-astra 冻结后切到未配置的 magpie/workbuddy/deepseek-v4.1-flash，输入被 `locked(state)` 永久拦截，因为 frozen→blocked 复位只在当前规则为 auto 时发生。

### 先前真实交接证据及适用边界

初次评估读取到源 checkpoint 指向 `session-e2c3ce99-9a4a-40e8-ac8d-c120f5343d5a`；该目标是普通、未播种、无父会话的独立会话，保持原模型和 cwd，首条用户消息包含源 Handoff-ID，随后有 5 条助手回复。这证明当时独立会话能够继续请求。它是旧桥接的历史证据，不能替代本次新增自动流程的真实供应方长任务验证。

宿主接口依据本机安装包中的 `@deepseek-ai/dsh-llm`、`dsh-agent`、`dsh-session-store` 和会话控制器源码核对。`appendPluginRecord` 由 `@deepseek-ai/dsh-session-store` 导出。误从 `dsh-session` 加载会在注册工具前退出，客户端仍显示 `/handoff`。入口测试通过 `apply` 验证工具注册，覆盖直接注入模拟记录函数时遗漏的依赖解析。`agent/pre-step` 并不覆盖每次内部重试，因此计数另放在 `llm/stream`。宿主不具备所需服务时发出可见诊断，手动转发保持可用。现有 DOM 漂移检查只验证前端选择器，不代表所有未来宿主版本的生命周期契约。

### 与已有决策的关系

- [工作区筛选](../../implemented/feature/2026-10-15-forward-target-workspace-scope.md)：沿用工作区归属与 cwd 的区分。
- [会话身份绑定](../../implemented/bug-fix/2026-10-21-batch-selection-session-binding.md)：沿用源会话身份核对及源工作区优先。
- [声明准确性](../../implemented/process/2026-10-16-claim-accuracy-and-change-triage.md)：区分本地模拟、旧真实交接、投递接受与目标回复。
- [宿主漂移检查](../../implemented/process/2026-10-21-host-drift-check.md)：保留 DOM 检查，并增加宿主接续契约测试。

## Alternatives considered

- **只保留全局 skill。** 适合个人环境、改造少，但无法确保模型及时检查，也依赖本机路径。工具名保留兼容，计数与执行改为插件内部模块。
- **只压缩原会话上下文。** 可降低输入体积；是否重置服务商轮次取决于供应方。本次未验证它能重置上限，因此不代替独立会话接续。
- **复制全部历史或基于原会话 fork。** 更容易保留细节，但增加输入成本，也不能据此认定服务商获得新会话身份。选择空白普通会话和摘要，并保留原日志按需查询。
- **只在 pre-step 计数。** 接口更简单，但遗漏同一 step 内部失败重试；使用实际 agent-loop stream 边界持久化预占。
- **按顺序配对所有新回复与未完成请求。** 实现简短，但崩溃、关闭规则后继续请求再重启会错配。选择显式 settlement 序号关联，无法归属的历史事件保守计数。
- **自建设置 RPC 或通用表单框架。** 增加接口和前端依赖；原生 settings 已提供版本持久化，使用现有组件只补本功能的规则编辑器。
- **把 remote/settings 加入全插件硬注入。** 能直接授权属性读取并绑定服务生命周期，但缺失设置服务时会连带禁用原有转发入口。选择公开 `ctx.get` 读取可选服务，保持禁写提示和转发能力的原有边界。
- **阻止点击冒泡或把设置状态搬到 overlay。** 对会卸载入口的菜单可以分离生命周期，但实测宿主点击抛出的是未注入服务访问错误，当前 header utilities 没有菜单关闭分支；改变事件或状态归属不能修复这个错误，因此只修正服务访问。
- **自动补全过期摘要后继续交接。** 可能重做操作或漏掉新输入，且额外模型调用可能已无预算。选择暂停并保留输入，要求明确恢复后再继续。

## Consequences

- 配置默认关闭、未知关闭；精确匹配、自定义阈值、空表、重复项和无效输入测试通过。
- 请求计数覆盖工具继续、失败重试、重启、模型切换、关闭再启用、未落盘失败；无预算或保存失败时不发下一次请求。
- 提前摘要继续任务；最终摘要在源空闲且无后台活动时投递；过期摘要及新增输入阻断，输入有可恢复记录。
- 直接工具和真实形状的 PTC `run_code` 包装事件都能保存及交接；包装层的管理调用不得误判工作变化，同一包装内真正的后续工作必须使旧摘要失效。
- 工作区分组、子目录、模型及推理参数、代理预设、命名和自定义权限继承通过；不改变全局默认或复制一次性授权。
- 重复触发、创建后失败、投递回执丢失及重新加载保持同一目标和请求标识；已交接源保持暂停。
- 设置增删、保存重开、失败草稿、版本冲突、只读、命名空间歧义、重连和中英文通过；同场景／同视口／同主题前后截图及设置窗口窄屏检查完成。
- 完整回归、宿主 DOM 硬依赖检查、语法与差异空白检查通过；验收记录明确哪些使用模拟宿主、哪些是真实浏览器，不能将其写成真实模型长任务测试。

- 移动端入口回归使用真实 Cordis 服务访问保护及 header 槽错误边界；验证加载、保存、关闭／重开草稿、Escape、header 卸载／重挂载、缺失 remote/settings 的禁写降级。该保护在修复前稳定复现原错误，普通对象 mock 无法覆盖此问题。

## Risks

服务商实际计数可能变化；本地估算不等于远端余量。新会话不能消除账户额度、余额或速率限制，也不能承诺对所有供应方均能重置会话限制。

摘要内容仍依赖模型，程序只能检查工作状态是否变化，不能证明摘要语义完整。PTC 检查依据宿主工具 dispatch 日志，绕过工具的 JavaScript 文件或进程副作用不在可观测范围；注入指令与工具说明要求 checkpoint 包装仅查询状态和保存摘要，其他工作单独调用。提前量用于留下保存和恢复空间，实际安全余量由用户按服务商行为调整。接续产生摘要输出、新会话摘要输入及缓存重建成本，默认关闭。

本轮不安装、发布插件，也不消耗真实供应方请求验证长任务。真实保存验证临时把 `limit` 改为 101 再改回 100，落盘值与内置预设完全相同，实际生效配置未变。兼容证据限于已检查的宿主接口、模拟事件及本地浏览器；后续发布前仍需在目标宿主和供应方做受控集成验证。

## Verification

移动端入口修复通过 `npm test` 全部 14 个套件、846 个测试／断言项，其中设置 UI 146 项、移动端 45 项。真实宿主的 390×780 iframe 同会话、同主题、同 header 点击场景在修复前触发未注入服务错误并卸载入口，修复后弹窗保持打开，关闭与重开有效；1280×800 桌面入口也可打开。当时判断为“宿主未返回匹配的 namespace”，后续在真实宿主定位到真正原因：`describe()` 返回 `{ok:true, value:{...}}` 信封，客户端却读取信封上的 `namespaces`，因此恒为空。修复后同一宿主可正常读写，见下方第三轮记录。前后截图、原始失败日志、复现步骤及完整回归见 [移动端修复证据](../../../artifacts/mobile-handoff-fix/REVIEW.md)。本次 `lib/client.js`、`tests/test-handoff-ui.mjs` 语法及 `git diff --check` 通过。

宿主第二轮修正已独立验收。`npm test` 的 14 个套件全部通过：规则 4、runtime 33、host 16、设置 UI 113，其余原有套件均通过，共 813 个测试／断言项。12 个 JavaScript 文件语法检查及 `git diff --check` 通过。`npm pack --dry-run --ignore-scripts` 确认分发包含 4 个接续模块；未执行安装或发布。宿主 DOM required 8/8、enum 6/6 通过，非必需兜底和旧类名指纹缺失不构成硬依赖漂移。

独立复核发现并交回修复的 PTC 问题已关闭：只做管理调用的包装结束后水位不变；摘要后实际工作在 dispatch 开始及完成时均使旧摘要失效，未完成工作拒绝保存；未知／冲突／失败包装保守处理。除新增 14 项回归外，lead 使用独立的原生形状事件序列复现并验证同一性质。设置 UI 已完成独立视觉验收：1400×804 浅色场景前后配对、实际打开的桌面弹窗及 390×780 窄屏均通过。窄屏 body 可滚动 243px，三个阈值输入和保存按钮可达，无横向溢出；真实浏览器将规则改为 200/170/180 + auto 后，内存设置替身恰好收到一次正确写入。UI 子任务三次异常结束后，lead 只接管剩余视觉验证和资源清理。完整证据见 [UI 验收记录](../../../artifacts/handoff-ui/REVIEW.md)。

设置弹窗“未找到”第三轮修复已在真实宿主验收。根因是网关结果信封：真实控制台输出 `{"keys":["ok","value"],"count":0,"raw":"{\"ok\":true,\"value\":{\"writable\":true,\"hasDocument\":true,\"namespaces\":[...]}}"}`，客户端读到的是信封而不是描述对象。`lib/client.js` 新增 `remoteValue()` 并在 `describe` 与 `mutate` 两处解包；`tests/test-handoff-ui.mjs` 的 mock 改为返回信封，并新增失败信封用例。`npm test` 14 个套件全绿，设置 UI 167 项。真实宿主 1280×800 浅色场景：修复前显示“未找到支持此规则契约的插件设置”，修复后弹窗列出 100/80/85；把请求数上限改为 101 后保存出现“模型轮次规则已保存”，`/Users/chen/.dsh/profiles/desktop/cordis.patch.yml` 于 15:17:45 写入该规则；再改回 100 并保存后落盘为 100/80/85；整页重载后重新打开弹窗仍从磁盘读到 100/80/85 且保存按钮为无改动禁用态。前后截图见 [信封修复证据](../../../artifacts/handoff-envelope/REVIEW.md)。本轮未安装、发布或重启宿主。

拦截通知补数字后，`test-handoff-runtime.mjs` 增至 34 项，新增用例断言通知包含估算值、当前阈值与可用组合；`npm test` 14 个套件全绿。真实宿主上该文案需重启宿主后才生效，本次未重启。

越过阈值后的放行改造后，`test-handoff-runtime.mjs` 为 36 项：新增用例断言越阈会话的第一轮 `pre-step` 返回 `enter` 且末条指令含“Final continuation checkpoint required before rollover”，实际请求只预占一次，第二次发送被拒绝并保留在 `pendingMessages`；`npm test` 14 个套件全绿（host 17、设置 UI 192）。死锁的现场证据是三个 glm 会话日志（估算 13/13/9、`phase=blocked`、`reason="missing or stale checkpoint"`）与其中一个会话保留的 4 条 `pendingMessages`。

模型下拉选择已并入同一弹窗并验收。`npm test` 14 个套件全绿，共 892 项，设置 UI 由 167 增至 192 项；新增用例覆盖分组渲染、身份回显、选中写回两个字段、原契约保存、目录外手填、缺少 `remote.session` 与目录读取失败两种降级。真实宿主 1280×800 浅色场景中，弹窗出现“从本地模型选择”并回显当前规则身份，下拉可访问名称包含 `DeepSeek-V4.1-Flash · deepseek-flash` 等真实目录项；未保存、未改配置。证据见 [模型下拉证据](../../../artifacts/handoff-model-picker/REVIEW.md)。

全库笔记格式检查通过。目录链接扫描另有 4 处既有图片笔记的行内代码示例被识别为真实链接；属于检查器误报，原示例语义保留。本条笔记的真实相对链接另行核对。

已交接源提示修复后，`test-handoff-runtime.mjs` 增至 39 项：新增 3 项回归断言 accepted 拦截通知与保留输入通知均含目标 id 且不含 `raise rolloverAt`/`resubmit the source input`，`status().recovery` 同理；已有交接计划的投递失败只给投递恢复建议；冻结等待后台工作说明无需改阈值。`npm test` 14 个套件全绿。插件经 `~/.dsh/profiles/desktop/node_modules/dsh-message-forward` 符号链接到本工作区，新文案需重启宿主后才生效，本次未重启。

切换模型后冻结源会话被吞的修复：`test-handoff-runtime.mjs` 增至 42 项，新增 3 项回归（未配置模型带保留输入释放并注入、配置为 off 的其他路由在 `llm/stream` 路径释放、未配置模型无 pending 释放）；同路由 off 冻结、accepted 锁定、带计划冻结的既有用例保持通过。`npm test` 14 个套件全绿（runtime 42、host 21、设置 UI 205）。需重启宿主加载插件后生效；未重启宿主。
