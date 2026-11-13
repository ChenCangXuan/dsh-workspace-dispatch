# dsh-workspace-dispatch

把 DSH 的工作区与会话创建链路封装成模型可直接调用的工具。一个 bundle，七个工具，外加会话标题行上的一个「复制会话 ID」按钮，官方插件列表里一个开关。

- `workspace_create`：创建或接纳一个工作区；可选补建缺失目录；可选同时创建一个会话并投递首个任务。
- `workspace_list`：列出工作区 id、标题、路径、会话数。
- `workspace_session_create`：在已有工作区里创建会话，可按 workspace id 或路径定位。
- `session_dispatch`：把任务派给另一个目录里的独立会话，让它按那个项目自己的规则去查、去做。
- `session_message`：给另一个会话发消息；被派发的会话用它回报结果。回报一律**直接插进对方的下一步**，不排队。
- `session_status`：列出自己派发的会话，每行带一个状态标签（`working` / `silent` / `reported-idle` / `reported-still-running` / `unreachable` / `closed`）。
- `session_close`：取消当前 turn、释放派发名额、归档会话；可按 id 关、按 id 列表批量关、或一次关掉所有「已回报且空闲」的派发。关闭时队列里还没读到的回报**收进返回值**，不再静默丢弃。

**没有等待工具，而且等不了。** 回报自己会唤醒派发方，不需要谁在那里守着。派发之后模型如果去 `Start-Sleep`、`Wait-Job`、`job_output` 带 `wait: true`、`sleep 30`，或者反复轮询 `session_status`，Host 侧的 guard 会直接拒掉那次工具调用并回一句「结束本轮，报告会自己开新回合」——见「禁止等待：Host 侧守卫」。派发会话没回报就停了（卡在批准、出错结束、或者干脆忘了回报）这种异常情况，由插件在 Host 侧的后台看门狗补一条告警——见「静默停止看门狗」。

**只派一层。** 被派发出去的会话不能再派发：它的账本里有 `parentSessionId`，`session_dispatch` 会直接拒绝。要跨三个项目，由顶层会话各派一次。子代理同样调不了这些工具（`ctx.agents.roots()` 那道门只放行顶层代理）。

## 为什么需要 session_dispatch

在本会话里查另一个项目（比如某个 E 盘项目里的反代 URL 与 API key）时，本会话既不认识那个项目的目录结构，也不加载那个项目的 `AGENTS.md`——项目规则是按 agent 的 cwd 从项目根逐级加载的，换个目录等于换一套规则。`subagent` 虽然能传 `cwd`，但子代理是空对话、一次性、只回传一份最终文本、父方必须阻塞，且在侧栏里看不见、不能被你接手。

`session_dispatch` 起的是**一条真正的会话**：它挂在目标目录的工作区里、侧栏可见、你可以随时点开接管，跑完把答案以消息形式回传。派发会话的模型只需要知道「我在给谁干活」，不需要知道自己是被派发的。

## 工具

### `workspace_create`

| 参数 | 必填 | 说明 |
|---|---|---|
| `path` | 是 | 工作区目录。绝对路径，或相对于调用代理当前工作目录；`~` 会展开 |
| `title` | 否 | 仅新建工作区时使用的标题；默认目录名 |
| `create_directory` | 否 | 目录不存在时递归补建；默认 `false` |
| `create_session` | 否 | 同时创建一个空会话；默认 `false` |
| `session_title` | 否 | 新会话标题；默认取 `initial_prompt` 第一行 |
| `agent_preset` | 否 | 新会话使用的 preset；默认部署默认 preset |
| `initial_prompt` | 否 | 作为新会话第一个 turn 投递的任务文本；必须与 `create_session: true` 一起用 |

行为：

1. 解析路径；目录存在则直接接纳，不存在且 `create_directory` 为 true 时先补建，未开则报错。
2. 目录存在但是文件、创建失败、沙箱策略不允许时明确报错。
3. 通过 `workspaceRegistry.create(path, title)` 注册；同路径已注册时返回已有工作区，`title` 只在新建时生效。
4. `create_session: true` 时调用 `sessionController.create({ workspaceId })`，会话自动挂到工作区；再按需重命名。
5. `initial_prompt` 通过 `resolveAgent` + `agent.followup` 投递，`source.kind = "workspace-provision"`，不会伪装成用户消息。

返回文本包含 workspace id/title/path、是否新建、目录是否补建、session id、prompt 是否投递以及 warnings。会话创建失败但工作区已建时不回滚工作区，返回 `session: failed`，避免模型重试时重复建目录/工作区。

### `workspace_list`

无参数。按注册顺序输出：

```text
Workspaces: 7
<id> | <title> | <path> | sessions=N
```

### `workspace_session_create`

| 参数 | 必填 | 说明 |
|---|---|---|
| `workspace_id` | 二选一 | `workspace_list` 返回的 id |
| `path` | 二选一 | 已注册工作区的目录 |
| `session_title` | 否 | 会话标题；默认取 prompt 第一行 |
| `agent_preset` | 否 | preset |
| `initial_prompt` | 否 | 首个 turn 的任务文本 |

`workspace_id` 与 `path` 必须且只能给一个。路径未注册时提示先用 `workspace_create`，不会自动创建。

### `session_dispatch`

| 参数 | 必填 | 说明 |
|---|---|---|
| `task` | 是 | 给新会话的任务，**短**：要查什么或做什么，以及要交还什么。它看不到本会话的上下文，问题与期望的答案形式要写清楚；不要贴大段文件内容或日志，给路径 |
| `path` | 二选一 | 目标项目目录，必须已存在；绝对路径或相对当前工作目录；`~` 会展开 |
| `workspace_id` | 二选一 | `workspace_list` 返回的 id |
| `title` | 否 | 新会话标题；默认取 `task` 第一行 |
| `agent_preset` | 否 | 新会话 preset；默认部署默认 preset |
| `register` | 否 | `path` 未登记为工作区时是否当场接纳；默认取 `dispatch.registerWorkspace` |

行为：校验目录（只 stat，**绝不创建**）→ 找/建工作区 → `sessionController.create({ workspaceId })` → 重命名 → 记一行派发账本 → 用 `sessionController.prompt` 投递 `<session_task>` 种子。种子写明父会话 id、工作目录、任务，以及「做完用 `session_message` 带 `final: true` 回报」。

返回新会话 id、路径、工作区、标题与种子投递状态。

### `session_message`

| 参数 | 必填 | 说明 |
|---|---|---|
| `text` | 是 | 消息正文，**短**：结论 + 接收方要用的精确值，再长就落盘并把路径放进 `detail_path`。不要复述探索过程、贴文件内容、贴日志、贴代码。受 `dispatch.maxReportChars`（默认 3000）限制，超限直接报错 |
| `detail_path` | 否 | 长细节文档的绝对路径。渲染成信封上的 `detail` 属性，接收方可以直接打开，不必再问一遍 |
| `target` | 否 | 目标会话 id。被派发的会话省略它即可回到派发方 |
| `final` | 否 | 标记为派发任务的最终回报；默认 `false`，仅作进度 |

正文包进 `<session_report from="..." title="..." detail="..." final="true|false">` 信封，接收方能据此区分「另一个会话发来的」与「用户发的」。`detail` 仅在给了 `detail_path` 时出现。

**没有 `mode` 参数。** 投递方式由插件按接收方当前状态决定：对方正在跑就 `steer`（在它的下一个步骤边界插进去），对方空闲就 `followup`（直接开一个新 turn）。两种都不会丢消息，也都不需要发送方等待。

被派发的会话只能把消息发回派发它的那个会话；发给第三方会被拒绝。

### `session_status`

| 参数 | 必填 | 说明 |
|---|---|---|
| `session_ids` | 否 | 要查的会话 id；省略则列出本会话派发且未关闭的全部 |

每行：`id | 标题 | 状态标签 | running= pending= queued= | parent= | dispatched= [reported=] [timed-out=] [closed=] | 路径`。

状态标签：

| 标签 | 含义 |
|---|---|
| `working` | 没回报，还在跑 |
| `silent` | 没回报，也没在跑（掉线或做完了没说话） |
| `reported-idle` | 回报已到，只剩名额没释放——`session_close` 收掉即可 |
| `reported-still-running` | 回报已到但还在跑（常见于它自己去收尾了） |
| `unreachable` | 查状态时报错（会话已不存在等） |
| `closed` | 已关闭 |

`reported-idle` 不占派发名额，所以看到它不用急着关，但侧栏会一直留着那条会话。

### `session_close`

| 参数 | 必填 | 说明 |
|---|---|---|
| `session_id` | 三选一 | 要关闭的单个会话 |
| `session_ids` | 三选一 | 要关闭的会话 id 数组（自动去重），用于一次收掉一批 |
| `reported_idle` | 三选一 | `true` 时关掉本会话**所有**「已回报且当前空闲」的派发，不用一个个点 |
| `archive` | 否 | 是否归档，使其离开工作区会话列表（日志仍留在磁盘）；默认 `true` |

三个选择互斥，混用会报错。顺序是先 `cancel`（对已死会话的 `session/not-found` 静默跳过，对已停的会话不 cancel），再 `archiveSession(stopActivity: true)`，再写账本，最后把该子会话还压在父会话队列里、未被消费的 `<session_report>` 收回来（只动 `placement: queued` 且 `from` 指向该会话的项，用户的输入不受影响）。

收回来的回报**不会被静默丢掉**：短的直接内联在返回值里，超过 `dispatch.maxReportChars` 就写到 `<DSH_HOME>/workspace/closed-reports/<sessionId>-<时间戳>.md` 并把路径返回。**失败或卡死的派发会话总能清掉**，不会像成员名单那样越积越满。

自己关自己不再抛错，只给一条 warning 并跳过该项。

## 派发协议

种子与回报都是纯文本信封，稳定且可读。**两边都按「结论 + 关键值 + 细节路径」三段写，不复述过程**：回报是要被另一个会话当聊天输入读的，几千字的回传会推高接收方的上下文成本，也不易读。超过 `dispatch.maxReportChars` 时先落盘，把路径放进 `detail_path`。

```text
<session_task>
You are an independent Session dispatched by another Session, not a subagent.
Parent session: <id>
Working directory: <path>

Task:
<你的任务>

When you are done, call session_message once with final true, in this shape:
Result: <one-line conclusion>
Values: <the exact values the parent needs; omit this line if none>
Details: <absolute path of a document with the long form, or none>

Keep the whole message under <limit> characters. Do not restate your
exploration, quote file contents, paste logs, or paste code: write those to a
file and give its path as Details instead.
</session_task>
```

种子里有两句硬规则，别删：

1. **One layer only**——被派发的会话不能再派发，做不完就在回报里说清哪一截够不着，由派发它的会话决定怎么办。
2. **不要只为了确认父会话还在不在而发消息**——回报会自己送到，问了也是白问。

```text
<session_report from="<childId>" title="<title>" detail="<absolute path>" final="true">
Result: <结论>
Values: <关键值>
Details: <路径或 none>
</session_report>
```

`detail` 属性只在给了 `detail_path` 时出现。

**回报的投递方式**：走 `sessionController.resolveAgent(target)` 拿到活的 `Agent`，消息 source 是 `{kind:'agent-message', form:'relay', senderSessionId}`。对方正在跑就 `agent.steer(...)`（下一步边界插进去），空闲就 `agent.followup(...)`（开新 turn）。不用 `sessionController.prompt`——它的 source 由 RPC 层固定成 `{kind:'user', rpcId}`，回报会与用户输入完全同形，界面和模型都分不清是谁说的。代价是：需要目标会话能解析出活的 Agent（冷会话会自动恢复），且没有 `prompt` 的 requestId 幂等。

**不要等。** 回报是一条独立消息，它自己会唤醒派发方开新 turn。派发方发完 `session_dispatch` 就该结束本轮：继续干别的、或者直接收尾都行，报告到了自然接上，上下文都还在。等来的唯一效果是让一个 turn 空转——第一版有 `session_wait`，实测连等三次、空转八分钟，最后拿到的还是 `final=false` 的进度消息，所以删了。

## 静默停止看门狗

派发会丢消息的只有一种情况：子会话停了，但没回报。卡在批准提示（`input-required`）、出错结束、或者干脆忘了调 `session_message` 就 idle 了——父会话永远不会知道。

`session_dispatch` 成功后，插件在 Host 侧起一个**不阻塞任何 turn** 的后台监视（`lib/watch.mjs`）：每 60 秒对那个子会话调一次 `sessionController.wait`，只看状态不取内容。一旦发现它 idle 而账本里还没有 final 回报，或者它正卡在 `input-required`，就用**和回报完全相同的那条通道**（`resolveAgent` + `agent.followup`，source `agent-message`）给父会话投一条告警：

```text
<session_alert from="<childId>" title="<title>" state="stopped-without-report|waiting-for-input|still-running" reported="no">
<为什么发这条>
- reason: idle
- running: no
- pending input: none
- last output: <最后一条输出的首行，最多 200 字符>

Inspect it with session_status, reply with session_message, or release it with session_close.
</session_alert>
```

每个子会话只告警一次。`session_close` 关掉它、或它发来 `final: true` 回报，监视立即停止。`watchMaxSeconds`（默认 3600）到点还没结论时按 `dispatch.watchTimeoutAction` 处理：默认 `alert` 只发一条 `still-running` 然后收工；设成 `interrupt` 则先 `cancel` 掉子会话、账本记 `timedOutAt`、再发一条 `interrupted` 告警（不归档，留给你查看现场）。父会话因此**从来不用等**：正常收报告，异常收告警，两种情况都只走一条通道。

## 禁止等待：Host 侧守卫

`session_dispatch` 的返回文案、系统提示、种子协议三处都写了「不要等」，但那都是劝说。真正的闸门是 Host 侧的 guard（`ctx.tools.guard`，在工具执行前同步判定，返回字符串即拒绝该次调用、工具体根本不跑）：

- 只要本会话还有**没交答案的派发**（已回报的不算，此时也没什么好等的），`pwsh` / `bash` / `terminal_send` / `terminal_open` 的命令文本里出现 `Start-Sleep`、`sleep <数字>`、`Wait-Job`、`Wait-Process`、`Wait-Event`、`while ($true)` 这类阻塞等待，或者 `job_output` 带 `wait: true`，一律拒绝，并回一句「结束本轮，报告会自己开新回合」。
- 同一批派发期间 `session_status` 最多连查 `dispatch.statusPollLimit` 次（默认 2），再查就拒绝。成功派发一次会重置这个计数，派发全部关闭后也不再限制。
- 只约束「在等派发回报的会话本身」：它派出去的 subagent 该睡就睡（subagent 在干自己的活），`session_status` 只看别的会话（`session_ids` 里没有自己派发的）也不算等待。

判别只看工具名和命令文本，不拦普通的长时间命令（跑构建、跑测试不受影响），也不是沙箱。规则写着保守：宁可漏一次，不要误伤正常命令。配置 `dispatch.preventWaiting: false` 可以整个关掉这道守卫。

## 界面：复制会话 ID

浏览器半侧（`lib/client.js`，manifest 里 `dsh.client.platform = "web"`）在 `conversation.session.header.actions` 注册一个按钮，cell id 是 `workspace-tools:copy-session-id`，`order: 0`（落在 `agent-preset` -10 与 `subagent-catalog` 10 之间）。它是**带可见文字**的小按钮（图标 + 「复制 ID」），点一下把当前会话的完整 id 写进剪贴板，文字换成「已复制」再换绿色勾，1.6 秒后复位。

它解决的是「手动告诉别人会话 id」这一步：想让某个会话做完事回报，直接复制它自己的 id 发过去即可，不用翻日志文件。按钮拿的是 slot 的 `sessionId` 标准 prop，不额外请求宿主接口；复制失败（非安全上下文或无权限）时退回 `window.prompt` 让文本可手选。

按钮文案走 `workspace-tools-ui` 命名空间的 `zh` / `en` 两份字典，跟随界面语言；配色只用已注册的主题 token（`--dsw-alias-label-secondary`、`--dsw-alias-state-success-primary`、`--dsw-alias-state-error-primary`），不硬编码颜色。

### 这一侧的三个坑（都踩过，改之前先读）

1. **`react/jsx-runtime` 的 `jsx(type, props, key)` 第三个参数是 key，不是子元素。** 写成 `jsx('svg', {...}, jsx('rect'), jsx('path'))` 会把子元素当 key 丢掉，渲染出一个空标签。本文件因此只用 `React.createElement`，图表全部走位置参数传 children。
2. **header actions 里纯图标等于不可见。** 该槽位的官方成员（`agent-preset`、`job-list`）都带文字，容器是 `flex:none`，一个没有文字、没有尺寸的空盒子在视觉上就是「按钮没做出来」。必须给出可见文字，不能只靠 `title`。
3. **`active: true` 证明不了可见。** `Slots.listSubTree` 只能证明注册成功；看不到按钮时先确认 `client.js` 的改动确实落盘且 `/plugins/events` 出现过该 id 的 `rebuilt` 帧，再看浏览器控制台有无 import 报错，再用 `localStorage['dsh-workspace-dispatch:probe']`（自检写入的 `width`/`height`/`text`）判断是否真的渲染出像素；`localStorage['dsh-workspace-dispatch:probe-missing']` 记录的是「slot 没把 `sessionId` 传进来」这一种情况。

改这一侧之后按仓库纪律处理：只改 `lib/client.js` 由宿主 client-hmr 热替换，不用重启；只有模块路径变化、`duplicate factory registration`、Host release 变化才需要完整退出重启（见根 `AGENTS.md` 第 5 节）。`dsh_reload` 只重组 Host 半侧。

## 目录补建与沙箱

`create_directory: true` 时插件先检查调用会话的 `sandboxPolicy`：

- `read-only`：拒绝。
- `workspace-write`：目标必须在该会话的 workspace root 或 `additionalWritableRoots` 内；否则拒绝。
- `danger-full-access`：允许。
- `sandboxPolicy` 服务不可用：按 fail-closed 拒绝。

创建前按最近的现存祖先做 realpath 预检，创建后再 realpath 复核一次。插件不会删除目录；如果目标已存在但不是目录，直接报错。配置 `directoryCreation: false` 可以全局关闭补建。`session_dispatch` 自己从不建目录。

## 配置

在 profile 的 `cordis.patch.yml` 里按 id 覆盖：

```yaml
- id: workspace-tools
  config:
    directoryCreation: true
    maxPromptChars: 24000
    maxTitleChars: 120
    guidance: true
    dispatch:
      enabled: true
      registerWorkspace: true
      maxDispatchedPerParent: 8
      maxDispatchedTotal: 32
      watchSilentStop: true
      watchMaxSeconds: 3600
      watchTimeoutAction: alert
      preventWaiting: true
      statusPollLimit: 2
      maxTaskChars: 24000
      maxReportChars: 3000
```

| 字段 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关 |
| `guidance` | `true` | 是否向顶层代理注入工具指引 |
| `directoryCreation` | `true` | 是否允许补建目录 |
| `maxPromptChars` | `24000` | `initial_prompt` 上限 |
| `maxTitleChars` | `120` | 工作区/会话标题上限 |
| `dispatch.enabled` | `true` | 是否注册四个派发工具 |
| `dispatch.registerWorkspace` | `true` | `session_dispatch` 遇到未登记目录时是否当场接纳为工作区 |
| `dispatch.maxDispatchedPerParent` | `8` | 单个父会话同时在飞的派发数上限（1–64）。已回报的不占名额，只看还没交答案的 |
| `dispatch.maxDispatchedTotal` | `32` | 本机同时在飞的派发数上限（1–256）。同上，已回报但仍在跑的照算 |
| `dispatch.watchSilentStop` | `true` | 是否为每次派发起静默停止看门狗 |
| `dispatch.watchMaxSeconds` | `3600` | 看门狗最长盯多久（60–86400） |
| `dispatch.watchTimeoutAction` | `alert` | 盯到点后的动作：`alert` 只发 `still-running` 告警；`interrupt` 额外 `cancel` 子会话并记 `timedOutAt` |
| `dispatch.preventWaiting` | `true` | 是否在派发期间拒绝阻塞等待类工具调用（见「禁止等待：Host 侧守卫」） |
| `dispatch.statusPollLimit` | `2` | 派发期间 `session_status` 允许的连续查询次数，超过即拒绝（0–20；设 0 表示第一次查询就拒） |
| `dispatch.maxTaskChars` | `24000` | `task` 上限（1000–100000） |
| `dispatch.maxReportChars` | `3000` | `session_message` 的 `text` 上限（200–100000）。超限**报错不截断**：静默截断会让发送方以为对方拿到了全文 |

## DSH 侧依据

- `workspaceRegistry.create(path, title?)` 只接纳已存在目录，内部 `fs.realpath` 规范化；同路径幂等；`title` 只用于新建。
- Web UI 的 `workspaceController.create({ path })` 也是先 `resolveByPath` 再 `workspaceRegistry.create(path)`，不传 title，所以 UI 默认标题是目录名。
- `sessionController.create({ workspaceId })` 会创建会话并 `workspace.attachSession`；工作区与路径二选一（不能同时给 `cwd`）。
- `sessionController.prompt({ sessionId, mode, content })` 可向任意会话投递一条 prompt，不受父子邻接限制；`wait` / `state` / `cancel` 提供回执与收尾。
- `sessionController.create` 在只给 `cwd` 时会 `mkdir -p` 且不挂工作区，所以 `session_dispatch` 只走 `workspaceId` 并在前面拦住不存在/不是目录的路径。

## 已知限制

1. **回报与告警在日志里都是 `agent-message`，但仍是 user role。** 宿主的消息模型只有 user/assistant 两种 role，`source` 用来区分来源。界面与模型都能看出「这条来自某个会话」而不是用户，但队列面板本身不区分。
2. **派发会话是正常会话，不是隐形进程。** 它出现在目标目录的工作区里、侧栏可见、可被你点开接管——这是刻意的。反过来，这也意味着十次派发会在侧栏多出十条记录，需要你（或 `session_close`）收尾。
3. **账本是单机文件。** `<DSH_HOME>/workspace/dispatch-ledger.jsonl` 记录父/子关系与开关时间，用于「我是谁派来的」与名额统计；它不跨机器同步，删掉文件只丢失派发关系查询能力，不影响会话本身。
4. **看门狗是进程内内存对象。** 应用重启后不会自动接管上一次进程里启动的监视；重启前没有回报的派发，只能靠 `session_status` 手动查。这也是刻意的：重启后的进程不知道那些会话当时被承诺了什么。
5. **并发就是并行。** 派发是异步的，发完立即返回，可以连续派十个再干别的；回报与告警各自唤醒父会话，不需要任何等待动作。
6. **禁止等待的守卫只认模式，不是沙箱。** 它拦的是明确的阻塞写法（`Start-Sleep`、`sleep <数字>`、`Wait-Job`、`Wait-Process`、`Wait-Event`、`while ($true)`、`job_output` 带 `wait: true`），拦不住「跑一条本身就很久的命令」「开个常驻进程再轮询输出」这类变通。真正的约束还是提示词与返回文案；守卫只是把最常见的空转路径焊死。
7. **一层派发的判据是账本。** 判据是 `dispatch-ledger.jsonl` 里这个会话有没有 `parentSessionId`，不是宿主的父子关系（宿主只有子代理才有 parent，派发出去的是独立会话）。账本被删或换了 `DSH_HOME`，这道门就当没派发过——与「我是谁派来的」共用同一个前提。

## 安装

要求 DSH `>=0.2.2-rc.1 <0.2.3-0`、Node `^22.19 || >=24`。

从 GitHub 安装（尚未发布到 npm）：

```text
plugin_manager install_bundle github:ChenCangXuan/dsh-workspace-dispatch
```

本地开发时直接指向工作副本：

```text
plugin_manager install_bundle <本仓库绝对路径>/packages/dsh-workspace-dispatch
```

安装后设置 → 插件里出现 `Workspace tools / 工作区工具`，一个开关管七个工具。

## 验证

`node test/smoke.mjs` 覆盖：

- 缺失目录补建、未开补建时报错、read-only 拒绝、workspace-write 边界内允许/边界外拒绝。
- 已存在目录接纳、已有工作区不重复创建、title 只对新工作区生效的 warning。
- 会话创建、preset 传递、标题重命名、seed prompt 的 `workspace-provision` source。
- 按 id / 按路径创建会话，`workspace_list` 会话计数。
- 派发参数校验（地址二选一、目录不存在/不是目录、task 类型）、未登记目录的 register 闸门。
- 派发全链路：种子协议、账本父子关系、`session_message` 回报走 `agent-message` 来源与 `reportedAt`、`session_status` 的 `reported-idle` 标签、`session_close` 释放名额、把排队中未读的回报收进返回值、自关只给 warning。
- 一层派发门：`dispatchSession` 对被派发会话直接拒绝，工具层 `session_dispatch` 同样拒绝。
- 名额只算在飞：已回报且空闲的派发不占名额，可以继续派；已回报但仍在跑的照占。
- 回报投递：对方空闲走 `followup`、在跑走 `steer`；被派发会话只能回给自己的派发方。
- 禁止等待的 guard：`Start-Sleep` / `sleep 30` / `Wait-Job` / `job_output wait:true` 被拒，`npm test` 与 `wait:false` 放行；`session_status` 连续超过 `statusPollLimit` 次被拒，重新派发后计数重置，全部关掉后不再限制。
- 批量关闭：`reported_idle: true` 一次收掉多条、`session_ids` 去重、三种参数互斥时报错。
- 看门狗七条：已 final 回报时一条告警都不发；idle 但没回报时发 `stopped-without-report`；卡在 `input-required` 时发 `waiting-for-input`；已关闭的子会话不再被监视；盯梢期间收到 final 回报就退出且不补发告警；到点 `alert` 只告警、`interrupt` 会 `cancel` 并记 `timedOutAt`。
- 名额配额、`task` 长度上限、`text` 长度上限（超限拒绝而非截断）、关闭未派发过的会话仍能归档并给 warning、死目标投递失败与缺 target/自发消息的拒绝。
- 信封渲染与占位符替换（含 `detail` 属性只在给 `detail_path` 时出现、种子里的 `{limit}` 必须被替换掉）。

浏览器半侧不在 `test/smoke.mjs` 覆盖范围内（smoke 只跑 Host 半侧的纯 Node 逻辑）。它的离线校验是 `node test/client.mjs`：用桩 `React` 与桩 `ctx` 执行 `lib/client.js`，断言 loader id 等于包名、注册到 `conversation.session.header.actions`、cell id 与 order 正确、图标 svg 真的带子元素、按钮有非空的可见文字、无 `sessionId` 时渲染 `null`。最后两条专门用来拦「注册成功但界面一片空白」这类回归。
