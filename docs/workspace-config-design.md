# 工作区配置 workspace-config — 设计方案

日期：2026-11-24
状态：v0.1.0 已实现核心链路

## 1. 目标

CC GUI 和 CC Switch 都只能管理全局配置（`~/.claude/settings.json`、`~/.claude.json`）。
Claude Code 本身有项目级覆盖机制，但散落在三个键、三套语义里，没有统一入口。

本插件提供一个面板，按**当前工作区**管理四类资源，只做开关，不增删：

- 插件（plugin）
- MCP server
- 技能（skill）
- 命令（command）

硬约束：

1. 只写 `<workspace>/.claude/settings.local.json`
2. 不修改任何全局文件，CC Switch 的配置不受影响
3. 新工作区不写任何键，自然继承全局
4. 不新增、不删除资源，只切换启用状态

### 1.1 工作区是什么、什么时候变

CC GUI 里「工作区」就是**当前会话所在的项目目录**，不是应用窗口：一个窗口可以同时开多个会话标签，每个标签属于某个工作区。同一工作区下的多个会话（例如同属 `D:\projects\MatrixHub` 的若干标签）共享同一个目录，在这些标签之间切换不会改变工作区；只有切到**另一个工作区**的会话时才会变。

宿主通过两条路径把这个目录交给插件：

| 路径 | 用于 | 说明 |
|---|---|---|
| `component({ workspacePath })` | 右侧 panel tab | 宿主直接传 prop，变化时重新渲染 |
| `ctx.workspace.getMetadata()` | 中央页签、轮询兜底 | 返回 `{ path }`，宿主不保证主动通知 |

中央页签的组件**拿不到** `workspacePath` prop，所以插件每 2.5 秒轮询一次 `getMetadata()`（页面隐藏时跳过），只有宿主真的换了目录才跟着切换。用「上一次看到的宿主工作区」比对，而不是每轮强行覆盖，是为了不把用户在中央视图里手动选的工作区拉回去——手动选择会保留到下一次宿主切换为止。

## 2. 四类资源的项目级语义

### 2.1 插件

- 键：`enabledPlugins`（scope 为 `Any file`）
- 三态：`inherit`（不写）/ `on`（写 `true`）/ `off`（写 `false`）
- 项目 `settings.local.json` 的键压过 user 层同键
- `on` 只对本机已安装的插件可用；未安装的灰显

### 2.2 MCP

- 键：`deniedMcpServers`（scope 为 `Any file`，跨所有 scope 合并成一个 denylist）
- 三态：`inherit`（移除该 `serverName` 条目）/ `off`（加入条目）
- **没有 `on`**：denylist 不可被覆盖，全局已 deny 的 server 项目级无法解除
- 只增删 `serverName` 条目；`serverCommand`、`serverUrl` 条目原样保留

同一 server 的定义优先级：`local > project > user > plugin > claude.ai connectors`。
本插件只读这些来源用于展示，写入只针对项目级 denylist。

### 2.3 技能

- 键：`skillOverrides`（scope 为 `Any file`），官方是**四态**：

| 值 | 对 Claude | 在 `/` 菜单 | 界面文案 |
|---|---|---|---|
| `on`（缺省） | 名称 + 描述 | 可见 | 启用 |
| `name-only` | 只有名称 | 可见 | 仅名称 |
| `user-invocable-only` | 隐藏 | 可见（标记 `user-only`） | 仅手动 |
| `off` | 隐藏 | 隐藏（Remote Control、Agent SDK 的命令列表也一起隐藏） | 禁用 |

- personal / project 技能：`inherit` + 四态共五档
- **plugin 提供的技能不受 `skillOverrides` 控制**（官方文档明确），只能关闭整个插件
- 同名技能：`enterprise > personal > project`，个人版压过项目版；`skillOverrides` 按名字生效，不区分来源
- **技能名取 `SKILL.md` frontmatter 的 `name`，目录名只是回落**（官方文档）。两条不一致时若用目录名写入 `skillOverrides`，键会对不上 Claude Code 认的名字，开关看着生效、实际无效；因此行内 meta 同时标出目录名
- 读不认识的取值时返回 `unknown`，界面只显示「其它取值」、不渲染按钮——把它猜成 `on` 会误导，而任何一次写入都会覆盖掉用户原值

因此技能栏按来源分流：

| 来源 | 面板行为 |
|---|---|
| personal | 五档开关（侧栏因宽度改自绘下拉；**不用 `<select>`**，Windows 原生控件外观与宿主不搭；展开的菜单是绝对定位浮层，不占文档流，否则会把当前行和整块列表撑高） |
| project | 五档开关 |
| plugin | 只读，显示「由插件控制」 |

**嵌套 `.claude/skills/`**：官方支持子目录里的技能（`apps/web/.claude/skills/x/SKILL.md`，monorepo 常见），旧扫描只认工作区根目录，会把它们全漏掉。现在按项目内部目录递归查找所有 `.claude/`，跳过 `node_modules`、`dist`、`.git` 等不可能放技能的目录，深度上限 20 层、条目上限 5000，防止符号链接成环。行上带 `rel`（相对工作区的路径）并显示在 meta 里：`apps/a` 与 `apps/b` 各有一个同名技能时，只显示目录名会让两行完全一样，无从分辨该关哪一个。

### 2.3.1 命令（command）

Claude Code 已经把自定义斜杠命令**并入 skills**：`.claude/commands/deploy.md` 与 `.claude/skills/deploy/SKILL.md` 产出同一个 `/deploy`，写同一个 `skillOverrides`。所以命令不是第五个配置键，而是同一套开关的**另一个入口**。

| 项 | 技能 | 命令 |
|---|---|---|
| 扫描路径 | `skills/*/SKILL.md` | `commands/**/*.md` |
| 名字来源 | frontmatter `name`，目录名回落 | **只能由路径推导**：文件名去 `.md`，子目录用 `:` 连接 |
| 示例 | `.claude/skills/fancy/SKILL.md` + `name: deploy` → `deploy` | `.claude/commands/frontend/component.md` → `frontend:component` |
| 写入键 | `skillOverrides[name]` | 同左 |
| 四态 | on / name-only / user-invocable-only / off | 同左 |

命令文件**没有 `name` frontmatter 字段**（官方明确），所以键名只能由路径推导。2026-11-30 用 Claude Code 2.1.319 实测确认：

- `frontend:component` 能关掉 `/frontend:component`，改成 `on` 后恢复可见——冒号形式就是 Claude Code 认的键名；
- 只写 `component` 无效，开关会「看着生效、实际什么也没改」；
- 同名命令与技能共用一个键（`deploy` 同时存在 command 文件与 skill 目录时，关一个两边都关），诊断区给一条 info 提示，不做拦截；
- 嵌套 `.claude/skills/` 里的技能同样能被 `skillOverrides` 关掉。

面板里命令是独立类别，行上标「命令 · 个人命令 / 项目命令」并显示相对路径。插件自带的命令只读。

**行 key 必须带 `rel`**：同名命令可以同时存在于个人目录与多个嵌套子项目（`apps/a`、`apps/b` 各有 `deploy.md`），它们的 `kind / id / source` 完全相同。只拼这三段会撞 React key，节点被复用后两行的开关状态会互相干扰。`rowKey` 收在 `src/lib/model.mjs`，构建时内联进 UI，单测、冒烟与界面共用同一份实现。

### 2.4 项目 `.mcp.json` 的审批

`<ws>/.mcp.json` 里定义的 server 还要单独走一道审批，Claude Code 把结果写在 **`.claude/settings.local.json`**（正是本插件独占的文件），三个键：

| 键 | 含义 |
|---|---|
| `enableAllProjectMcpServers` | 布尔总开关，全部批准、不再弹窗 |
| `enabledMcpjsonServers` | 逐个批准 |
| `disabledMcpjsonServers` | 逐个拒绝，**优先级高于前两者** |

三者都没覆盖时是「待审批」：不连接，也不出现在会话里。审批与「禁用」是**两根轴**——禁用写 `deniedMcpServers`，审批写这三个键；两者都通过才真正连上，所以界面在同一行里并排显示，`effectiveState` 同时考虑两者。

`enableAllProjectMcpServers` 为 `true` 时，单个 server 无法回到「待审批」（Claude Code 的语义，不是本插件能改的）；`setMcpApproval` 因此返回 `effective`，界面据此提示「实际仍是批准的」。

审批只对 `project` 来源有定义；`local` / `user` / `plugin` 来源的 server 不弹这个窗，界面也不显示审批控件。

### 2.5 还有两道不在本插件写入范围内的闸

「文件里写着批准」不等于「真的连上」。2026-11-24 用 claude 2.1.319 实测确认，另外还有两层会让一个已批准的 server 停在未连接状态，面板必须照实说出来，否则就是一个骗人的绿点：

| 闸 | 存放位置 | 语义 |
|---|---|---|
| 工作区信任 | `~/.claude.json` 的 `projects[<ws>].hasTrustDialogAccepted === true` | **批准侧的总闸**：未信任时批准一律不生效，仍按待审批处理；拒绝不受影响 |
| `/mcp` 手动开关 | `~/.claude.json` 的 `projects[<ws>].disabledMcpServers` | `/mcp` 里关掉的 server；键名没有 `Mcpjson`，与 `deniedMcpServers` 是两个完全不同的键；**同样只在已信任时生效** |

两处都在 `~/.claude.json`，不在任何 settings 文件，因此本插件只读不写（保持「绝不碰全局」的边界）。判定统一收在 `model.mjs` 的 `mcpBlockReason()` 里，按 Claude Code 的优先级返回唯一的卡住原因：

```
global-denied → project-denied → rejected → pending → untrusted → runtime-disabled → null（会连上）
```

`null` 才是绿点；其余六种都会让 `effectiveState` 落成 `off`，并在行上标出具体是哪一层挡住的（`blocked` 字段）。信任只挡「批准」这一侧，所以没有审批可言的来源（`approval === null`）不会被误判；`/mcp` 开关同样加了信任门槛——未信任时 Claude Code 根本不看它，面板也就不能据此说「被关了」。

诊断侧对应三条：`untrusted` 逐条 warn（说明怎么解）、`runtime-disabled` 逐条 warn（说明去 `/mcp` 恢复）、以及未信任且存在项目 server 时一条工作区级 info 汇总（逐条说会刷屏）。

## 3. 架构

```
main.js（单文件 ESM）
├── src/lib/model.mjs       纯函数：三态读写、空键清理、生效态计算
├── UI 组件                 panel tab + center tab，共享一个内存 store
└── SCAN_SOURCE             内联的 config-io 源码字符串

运行时：
  documentStorage.writeTextAtomic("runtime/config-io.mjs", SCAN_SOURCE)
  bridge.invoke("plugin_exec_run", { bin: "node", args: [脚本, <动作>, ..., "--out", <结果文件>] })
  脚本读改写 .claude/settings.local.json，把完整结果写进 --out 指定的文件，
  stdout 只回一个 {"ok":true,"out":"<结果文件>"} 小标记，UI 再从文件读
```

**为什么不直接用 stdout 回传**：宿主的 `plugin_exec_run` 在 stdout 较大时会破坏内容。实测（MatrixHub，约 70 KB）拿到的是一段**语法合法但结构错乱**的 JSON——`workspace` 的值变成了 `files.local` 的路径，中间 `","files":{"local":"` 整段消失。整段解析失败后界面只能报「配置脚本没有返回有效结果」，而报错里附带的 stdout 片段看起来又像个正常结果，极具误导性。改成文件回传后 stdout 只有约 40 字节。

结果文件按「序号 + 时间戳」唯一命名、读完即删：中央页签在轮询、用户还可能同时点刷新，共用同一个文件名时后一次会先删掉前一次刚写好的结果，两边都读到空。

宿主不提供文件系统 API（`documentStorage` 是插件私有隔离存储，`assets.grantDirectory` 只给资源 URL），`exec:node` 是唯一能碰项目目录的通路。

### 3.1 模块职责

| 文件 | 职责 | 测试 |
|---|---|---|
| `src/lib/model.mjs` | 三态模型，纯函数，不碰 I/O | `test/model.test.mjs` |
| `scripts/config-io.mjs` | 读全局/项目配置、扫描 skills、原子写回 | `scripts/smoke.mjs`（真实执行） |
| `scripts/build.mjs` | 内联 model 与 config-io，产出单文件 main.js | build 自检 |
| `src/main.head.js` | UI、store、exec 调用 | 由 smoke 间接覆盖 |

## 4. 状态模型

```js
projectState: "inherit" | "on" | "off"                      // 插件、MCP
projectState: "inherit" | "on" | "name-only"
            | "user-invocable-only" | "off"                  // 技能
approval:    "pending" | "approved" | "rejected" | null      // 仅 project 来源的 MCP
blocked:     "global-denied" | "project-denied" | "rejected"
           | "pending" | "untrusted" | "runtime-disabled" | null   // null 才是真的会连上
effectiveState = projectState === "inherit" ? globalState : projectState
               // MCP 再叠加「是否真的连上」：blocked 非 null 时一律 off
```

- `inherit` 表示不写键，改回 `inherit` 会删除对应条目并清理空对象/空数组
- MCP 的 `on` 在写入层直接拒绝
- 全局状态只用于展示，不参与写入决策
- 审批与禁用分开存储、分开写入：`mcpApproval` 是一个独立的写操作，不碰 `deniedMcpServers`
- `blocked` 由纯函数 `mcpBlockReason()` 统一判定，六种原因按 Claude Code 的优先级只出一个（见 2.5）

### 4.1 写入前的安全检查

`settings.local.json` 里可能同时住着用户手写的 `permissions` / `hooks` / `env`。因此写路径与读路径分开：

- 读（`scan`）：解析失败时报 `error` 级诊断，**不**当成「没有配置」——后者会让界面显示成全部跟随全局，用户点一下就覆盖了原文件
- 写（`set` / `setMany`）：用 `readForWrite` 严格读取，文件不是合法 JSON 就直接抛错停止。空文件与不存在视为「还没配置」，照常写入
- 顶层不是对象（数组 / 字符串）同样拒绝

## 5. 读取范围

全局路径不是写死的：设了 `CLAUDE_CONFIG_DIR` 后，Claude Code 会把 `settings.json`、`.claude.json`、`plugins/`、`projects/` 全搬进该目录，插件跟着走（`CLAUDE_DIR = $CLAUDE_CONFIG_DIR`）。未设时 `CLAUDE_DIR = ~/.claude`，而 `~/.claude.json` 仍留在 HOME 根上。

| 文件/目录 | 用途 |
|---|---|
| `~/.claude/settings.json` | 全局 `enabledPlugins`、`skillOverrides`、`deniedMcpServers` |
| `~/.claude.json` | user / local 两层 MCP；项目条目里的 `hasTrustDialogAccepted`（工作区信任）与 `disabledMcpServers`（`/mcp` 开关）只读，用于解释假绿点 |
| `~/.claude/plugins/installed_plugins.json` | 已安装插件及其 `installPath` |
| `~/.claude/plugins/cache/**/skills/*/SKILL.md` | plugin 技能 |
| `~/.claude/skills/*/SKILL.md` | personal 技能 |
| `<ws>/.claude/skills/*/SKILL.md` | project 技能 |
| `<ws>/**/.claude/skills/*/SKILL.md` | 嵌套子项目的 project 技能（跳过 node_modules 等） |
| `~/.claude/commands/**/*.md` | personal 命令 |
| `<ws>/.claude/commands/**/*.md` | project 命令，含嵌套子项目 |
| `<plugin>/commands/*.md` | 插件命令（只读） |
| `<ws>/.mcp.json` | project MCP；其审批结果在 `settings.local.json` 的三个 `*McpjsonServers` / `enableAllProjectMcpServers` 键里 |
| `<ws>/.claude/settings.json` | 团队配置（只读，用于展示冲突） |
| `<ws>/.claude/settings.local.json` | 读写目标 |
| `~/.claude/projects/<slug>/memory/*.md` | 自动记忆（只读浏览，见 6.5） |
| `~/.claude/agent-memory/<agent>/*.md` | subagent 的全局持久记忆（`memory: user`），只读 |
| `<ws>/.claude/agent-memory/<agent>/*.md` | subagent 的项目持久记忆（`memory: project`），只读 |
| `<ws>/.claude/agent-memory-local/<agent>/*.md` | subagent 的本地持久记忆（`memory: local`），只读 |

## 6. UI

- **右侧 panel tab**：跟随 `workspacePath`，紧凑列表 + 三态分段控件；四个类别用页内页签切换，页签条固定在滚动区外（列表再长也不会把切换器顶走）
- **中央 center tab**：同一 store 的宽视图，**左侧导航 + 右侧详情**——一次只看一类（插件 / MCP / 技能 / 命令 / 记忆），不会再有多块列表同时出现；左导航每项带总数，有本地覆盖时追加覆盖数徽标；搜索与「只看本地覆盖」只作用于当前类别，切类别会清空搜索词；窄屏（<880px）导航翻到顶部变成横向滚动条。需先在右侧面板激活一次工作区
- 每行显示：名称、来源元信息（市场 / scope / personal|project|plugin）、三态控件
- plugin 技能行显示「由插件控制」徽标
- 保存后提示生效方式：插件 `/reload-plugins`，MCP / 技能 / 命令新会话

### 6.1 分层显示

配置实际有 local / 团队（shared）/ 全局三层，而面板只写 local，因此每行同时给出两套状态：

| 字段 | 含义 | 用途 |
|---|---|---|
| `localState` | 只看 `.claude/settings.local.json` | **控件选中态**、批量统计、覆盖筛选 |
| `sharedState` | 只看 `.claude/settings.json` | 标记团队来源 |
| `projectState` | local 压过 shared 的合并结果 | 排序、生效计算 |
| `effectiveState` | 再叠上全局后的最终值；MCP 还要通过审批 | 圆点提示（开绿、中间态黄、关灰） |

团队层有显式值时，「跟随」按钮改为「跟随团队（配置）」，tooltip 说明清除本地覆盖后会回到团队配置；meta 行追加「团队禁用 / 团队启用」。MCP 因 `deniedMcpServers` 跨层 union，团队层禁用后本地无法解除：meta 标注「本地不可解除」，并把「跟随」按钮置灰。

### 6.2 诊断

`scan` 额外返回 `diagnostics`，每项 `{ level, kind, id, name, message, fixable }`：

诊断为空时整块不渲染——没有问题时不该占正文一行。

| level | 场景 | 可清理 |
|---|---|---|
| `error` | `settings.local.json` 不是合法 JSON，面板拒绝写入 | 否 |
| `stale` | local 里有键，但对应插件 / 技能 / 命令 / MCP 已不存在；`.mcp.json` 里已没有的 server 仍留在审批名单里 | 是 |
| `warn` | 全局启用但未安装；团队层禁用的 MCP；插件技能或命令被本地覆盖；项目 `.mcp.json` 的 server 待审批；已批准但工作区未信任；`/mcp` 里被手动关闭 | 否 |
| `info` | 项目技能被同名个人技能遮蔽；命令与同名技能共用一个开关；工作区未信任且存在项目 server（汇总一条，不逐条刷屏） | 否 |

残留项之所以必须由诊断区处理：列表只列现存资源，这些键不在任何列表里，用户没有其他入口。清理复用 `setMany` 的 `inherit` 操作，不新增写命令；审批类型在写入层把 `inherit` 翻译成 `pending`，等价于「把这一条从两个名单里删掉」。

### 6.3 生效链路

中央视图点击任意一行展开：

```
全局 → 团队配置 → 本地 → [审批] → 最终
```

数据全部来自 `scan` 已有的状态字段，纯展示。`[审批]` 只对项目 `.mcp.json` 定义的 server 出现。侧栏（`compact`）不提供展开，保持简洁。

`blocked` 非 `null` 且不是「待审批 / 已拒绝」时，行尾在审批徽标旁再挂一个灰徽标（`工作区未信任` / `/mcp 已关闭`），链路下方追加一句说明；灰点的 `title` 也会写成 `生效：关（工作区未信任）` 这种带原因的形式，避免用户以为开关坏了。

### 6.4 MCP 连接自检

`blocked` 那一套是**照配置推演**：它知道有没有被拒绝、有没有批准、工作区信不信任、`/mcp` 有没有关，但不知道 server 的命令写错了、启动即崩、端口被占、网络不通。这些只有真的握一次手才知道。

中央视图的 MCP 行右侧有「检测」按钮，点一次走一个新动作：

```
node config-io.mjs probe <workspace> <serverName>
```

内部是 `claude mcp get <name>`（带 `shell: true`，Windows 上 claude 是 `.cmd` 包装），单条实测 0.5–1.6 秒，超时上限 60 秒。输出按 Claude Code 的 Status 符号翻译：

| 输出 | status | 界面 |
|---|---|---|
| `Status: ✔ Connected` | `connected` | 已连上 |
| `Status: ✘ Failed to connect` + `Issue: …` | `failed` | 连不上（原因原样保留在 title） |
| `Status: ⏸ Pending approval…` | `pending` | 未批准（未信任时的已批准也是这个） |
| `Status: ⊘ Disabled for this project…` | `disabled` | `/mcp` 已关闭 |
| 找不到命令 | `no-cli` | 无 CLI |
| 超时 / 其余 `Status:` | `timeout` / `unknown` | 超时 / 原样回报 |

**副作用**：这个动作会真的启动该 server 的进程，所以只能由用户手动点击触发，**绝不参与 `refresh`**，否则每次刷新都会把所有 server 拉起来一遍（`claude mcp list` 就是这么慢的——实测 32 秒）。

**生命周期**：结果按 server 名存在 `store.probes`，只对检测那一刻的配置成立。重新扫描（`refresh`）会清空全部结果，避免改完审批后旧结论一直挂在行上。

**与推演的关系**：两者可以不一致，而且不一致本身就是信息。配置写着已批准、工作区也信任，但 server 启动就崩——`blocked` 是 `null`，自检却是 `failed`。界面上两个结论并排显示，不做谁覆盖谁。

**命令注入**：server 名来自 `.mcp.json` 的键，是任意字符串，还要拼进 shell 命令。`assertServerName` 只放行 `[A-Za-z0-9._:@/-]+`，并单独挡掉 `.` 与 `..`（会被当成路径）。空白、引号、`;`、`|`、`&`、`>`、`$`、反引号一律拒绝并给出中文理由。冒烟覆盖 9 个危险名与 6 个合法名。

侧栏（`compact`）不放自检控件——一行已经容纳开关和审批，再加一排会挤。

### 6.5 记忆浏览（只读）

中央页签左侧导航第 4 项，与三个开关类别用分隔线隔开——它是「看」而不是「改」。

记忆不止一种落点。**Claude Code 会自己写入的目录共有六类**，另加一类社区约定，面板全部覆盖：

| source | 位置 | 写入者 |
|---|---|---|
| `auto` | auto memory 目录，见下方「落点解析」 | 主会话 |
| `agent-project` | `<ws>/.claude/agent-memory/<agent>/*.md` | subagent（frontmatter `memory: project`） |
| `agent-local` | `<ws>/.claude/agent-memory-local/<agent>/*.md` | subagent（`memory: local`） |
| `agent-user` | `~/.claude/agent-memory/<agent>/*.md` | subagent（`memory: user`） |
| `legacy` | `<config dir>/memory/**/*.md` | 用户 / 第三方工具（见下） |
| `project` | `<ws>/CLAUDE.md`、`<ws>/.claude/CLAUDE.md`、上级目录链、`<ws>/.claude/rules/*.md` | 用户 |
| `user-rule` | `<config dir>/rules/*.md` | 用户（全局规则，项目级同名规则压过它） |
| `user` | `<config dir>/CLAUDE.md` | 用户 |

#### 规则目录的两层：位置不对称，优先级也不对称

`rules/` 是 CLAUDE.md 的拆分形式（一主题一文件），两层都扫：

| 层 | 位置 | source | 优先级 |
|---|---|---|---|
| 项目 | `<ws>/.claude/rules/*.md` | `project` | 高 |
| 用户 | `<config dir>/rules/*.md` | `user-rule` | 低（同名冲突时项目赢） |

**位置不对称**是最容易写错的地方：用户的在 `<config dir>/rules/`，不是 `<config dir>/.claude/rules/`。曾经按「两层结构相同」实现，结果用户级规则一条都扫不到。

展示顺序跟着优先级走：`user-rule` 排在 `project` 之后。

**`paths` frontmatter** 限定规则的生效范围。两种写法都支持：

```yaml
paths: ["src/api/**", "tests/api/**"]   # 行内数组
paths:                                   # 块状列表
  - docs/**
  - "*.md"
```

没写 `paths` 表示全局生效，行上不额外标注；写了就在行内和详情区标「仅限 / 作用范围：…」——否则用户会以为自己写的规则在别的目录也该生效。

#### `legacy`：`~/.claude/memory/` 是社区约定，不是官方加载路径

它**有 `MEMORY.md` 索引、有主题文件，长得和 auto memory 一样**，但 Claude Code 会话开始时不会加载它——官方 issue [#62026](https://github.com/anthropics/claude-code/issues/62026) 里用户报告的原话是「silently ignored at session start」。社区在用的变通办法是在 `~/.claude/CLAUDE.md` 里写一条「session 开始读 memory/」，或手动 `@` 引入。

面板把它列出来，但**来源标成「全局记忆（非官方）」并用虚线边框**，悬停提示写明不自加载——否则用户会以为这些偏好已经生效。子目录按各工具自己的分法递归扫（实测有 `personal/`，社区文章里还有 `domain/{topic}/`、`tools/{tool}/`），深度上限 6 层、文件上限 300，不跟符号链接。

同一位置的另一个产物是 memory-gardener 插件的 `memory/personal/`（它的 `promote` 命令把提炼结果写在那），也一并列出，不单独识别。

#### 落点解析（auto memory）

`~/.claude/projects/<slug>/memory/` 只是**默认**，不是唯一。真实落点按覆盖关系依次裁决，不是并列：

1. `autoMemoryDirectory`（任一 settings scope）——完全取代默认推导，值须为绝对路径或以 `~/` 开头
2. `CLAUDE_CODE_PROJECT_DIR_NAME`——把 `<project>` 换成固定名，路径变为 `<config dir>/projects/<name>/memory`
3. 默认——`<config dir>/projects/<slug>/memory`，`<slug>` 是工作区绝对路径里所有非字母数字字符逐一替换成 `-`

`autoMemoryDirectory` 的读取按 settings 优先级（项目 local > 项目 shared > user），并且**项目层设的值受两道闸约束**：

| 闸 | 条件 | 结果 |
|---|---|---|
| 工作区信任 | `~/.claude.json` 的 `projects[<ws>].hasTrustDialogAccepted !== true` | 项目层设置不采纳，回落默认目录 |
| `blockReadsOutsideWorkingDirectories` | 该权限开启 | 仓库指定的目录**既不读也不写**，回落默认目录 |

被闸掉时 `origin` 变成 `autoMemoryDirectory-ignored`，界面标「autoMemoryDirectory 未生效，已回落默认目录」并把原因写进 title。这不是猜——官方明确说了不生效，装作知道落点只会让用户对着空目录以为记忆丢了。

写成相对路径时官方没有定义行为，面板按相对工作区解释，但标 `valid: false` 并在界面上说明「实际落点未经确认」。

另外 `autoMemoryEnabled: false` 或 `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` 一旦生效，**目录里就算有文件也不生效**（Claude 既不读也不写，subagent 的 `memory` 字段同时失灵）。面板头部挂「自动记忆已关闭」徽标，避免用户误判成记忆坏了。

#### subagent 记忆

`agent-memory*` 三处与主会话 auto memory 是**两套独立目录**，但结构一致（`MEMORY.md` 索引 + topic 文件，同样只加载前 200 行 / 25KB），同样受 `autoMemoryEnabled` 控制。它们在列表里排在主会话自动记忆之后、项目 CLAUDE.md 之前，按 agent 名聚在一起，条目上单列 agent 名（等宽弱化），标签区分 `子代理·项目 / 子代理·本地 / 子代理·全局`。每个 agent 目录最多枚举 40 个。

链路仍是 `exec:node`，新增两个只读动作：

```
node config-io.mjs memory    <workspace>        列出全部记忆文件（含标题、描述、大小、mtime）
node config-io.mjs memoryRead <workspace> <path> 读正文
```

`memoryRead` 会**重新收集一遍列表**并只认自己列出来的绝对路径，所以这个动作无法被用来读任意文件（冒烟里断言了 `~/.claude/settings.json` 读不到）。正文用共用库 `markdown` / `markdown-view` 渲染成节点，全程不拼 HTML；超过 512 KB 只显示前 512 KB 并标注。

只读是设计边界，不是暂未实现：自动记忆的索引与正文由 Claude 维护，外部增删会造成「索引有条目、文件已不存在」这类不一致，插件不去碰。需要改就直接用编辑器打开界面上给出的绝对路径。

**布局**：左列表、右正文两栏各自滚动。进入记忆类别时中央滚动容器换成 `wc-scroll-fixed`（`overflow: hidden`），滚动交给 `.wc-mem-list` 与 `.wc-mem-detail`，正文再长也不会把文件列表带滚。不这么做的话两栏共用一个滚动条，读到正文中段时左侧列表已经滚没了。

**显示方式是三选一**（分栏 / 仅列表 / 仅正文），不是两个「收起/展开」按钮来回切：来回切的时候按钮文案会变、当前处在哪一态要靠记。三选一里点当前模式就回到分栏，因此不存在「两边都收空」。首次进入、还在读的时候也渲染同一条头和同一个模式控件，只有内容区换成「读取中…」——读完只是内容出现，界面不会整个换一套样子。窄屏（<880px）恢复整页滚动，否则两段内容各被压成半屏高。

**中央视图的类别导航可收起**：导航头部有收起按钮，收起后折成一条 46px 的图标栏，**仍然保留五个类别入口**（插件 / MCP / 技能 / 命令 / 记忆），点一下就切，收起不等于把导航弄丢。状态存在 `settings.navCollapsed`，与顶部区收起一样跨会话保持；窄屏下导航本来就是顶部横条，窄栏退化成一行。

### 6.6 插件版本信息

版本、安装时间、最后更新时间、git commit 全部来自 `installed_plugins.json`，**不需要联网**。有的插件按 git commit 分发，`version` 本身就是一串 sha，界面原样显示并缩到 7 位（再长会把行撑开）。

市场状态读的是 `~/.claude/plugins/marketplaces/<name>/.git/` 下的元数据文件，**不起 git 子进程**：

| 文件 | 内容 |
|---|---|
| `.git/HEAD` | 本地当前分支（或 detached 的 commit） |
| `.git/refs/heads/<ref>` | 本地 commit；新克隆可能压在 `packed-refs` 里 |
| `.git/FETCH_HEAD` | 最近一次 fetch 下来的远端 commit |

取舍的理由是实测出来的：单次 `git` 子进程约 140ms，8 个市场各跑 3 条命令会让扫描从 0.2s 涨到 **2~3s**；而直接读文件 8 个市场合计约 5ms。代价是**算不出「落后几个提交」**——那要遍历提交图，非起子进程不可。于是界面只报「未拉取过远端 / 已同步（<sha>） / 本地 x · 远端 y」这三种读得到的事实。

**面板不回答「有没有新版本」**：那需要联网比对市场清单，而本插件守「只读本地、只写项目配置」的边界。展开区给的是一条只读的 `claude plugin update <id>` 命令（可选中复制），**不代执行**——更新会下载文件、重写全局 `installed_plugins.json`，越过本插件的写入边界。

### 6.7 技能 / 命令正文预览

技能与命令行在中央视图展开后，除了生效链路还会渲染 Markdown 正文。文件由用户维护，面板只负责看见它。

走 `doc` 动作，与 `memoryRead` 同一套白名单思路：

```
node config-io.mjs doc <workspace> <absolutePath>
```

内部**重新收集一遍**当前工作区的技能与命令，只认这次列出来的绝对路径——这个动作无法被用来读任意文件（冒烟里用 `~/.claude/settings.json`、`.claude.json`、项目 `settings.local.json` 三个真实存在的文件断言拒读）。

收集逻辑抽成 `collectSkillEntries` / `collectCommandEntries`，scan 与 `readDoc` 共用：各写一份的话，「列表里有、点开说不存在」迟早出现。

按需加载：展开才发一次请求，结果按 `rel` 缓存在 `store.docs`，反复展开不重复读盘；切工作区时清空。超过 512 KB 只显示前 512 KB（与记忆正文同一口径）。

个人与插件来源的技能/命令不在工作区内，`rel` 为空——但它们在白名单内、后端读得到，所以**照常可预览**。预览的可用性与缓存键都按绝对路径 `path` 判定，不用 `rel`：`rel` 只是「工作区内相对路径」，拿它当判据会让 84 个条目（实测 70 技能 + 14 命令）全部不可预览。

## 7. 已知限制

1. ~~`skillOverrides` 的跨层合并需实测~~ 已实测（Claude Code 2.1.319）：项目层 `on` 能压过 user 层 `off`，双向成立，团队层同样参与
2. MCP 只有 deny 语义，没有反向启用
3. plugin 技能与 plugin 命令无法单独禁用（只能关整个插件）
4. 项目 `.mcp.json` 的「待审批」在 `enableAllProjectMcpServers: true` 时不可达，界面只能提示
5. 共享包 `validate-core` 未覆盖 `registerPanelTab` 的权限检测，产生一条固定 warn
6. 远程工作区（`host:workspace:remote`）下 `exec:node` 的执行位置未验证
7. 工作区信任与 `/mcp` 开关存在 `~/.claude.json`，本插件只读不写：能解释「为什么批准了没连上」，但不能替用户在面板里翻这两个开关（写全局违反本插件的边界）
8. MCP 连接自检要启动 server 进程，因此只能手动触发；一次只测一个 server，没有「全部检测」（那等价于 `claude mcp list`，实测 32 秒）
9. 宿主不主动通知工作区变化，中央页签靠 2.5 秒轮询；切换会话后最多有一个轮询周期的延迟
10. 记忆落点只看**磁盘上的配置推断**，不看会话内实际加载结果。`/memory` 的开关写进 user settings、`/context` 的加载明细都不在配置里；两者与推断不一致时，面板不会自我修正
11. `autoMemoryDirectory` 写在 `--settings` 传入的文件或 managed settings（policy）时不参与解析——插件只读 user / 项目 local / 项目 shared 三层
12. 插件提供的 subagent 也可以声明 `memory`，但其目录与手动放置的 agent 相同，面板不区分来源
13. 内置命令（`/clear`、`/compact`、`/model` 等）**没有**项目级或全局的单独开关，只有整个会话的 CLI 参数 `--disable-slash-commands`；面板不列出它们，也没有替代方案
14. 嵌套 `.claude/` 的扫描有上限（20 层、5000 条目），且不跟随符号链接；极深的 monorepo 或链接出来的目录可能漏掉
15. **面板不判断插件有没有新版本**：那需要联网比对市场清单。本地能算的只有「市场缓存有没有拉取过远端」（读 `.git/` 元数据，不起子进程），「落后几个提交」也放弃了——git 子进程约 140ms × 8 个市场会让扫描从 0.2s 涨到 2~3s，与收益不成比例
16. **面板不代执行 `claude plugin update`**：更新会下载文件、重写全局 `installed_plugins.json`，越过「只写项目配置」的边界。界面只给出可复制的命令

## 8. 测试

- 22 条纯逻辑单测：三态读写、技能四态往返与 `unknown` 只读、命令名由路径推导（子目录拼冒号、反斜杠归一、扩展名大小写）、命令与技能共用 `skillOverrides`、`rowKey` 在同名项跨子项目时必须不同、`parseOutput` 容忍 BOM/告警行/末尾杂项、`.mcp.json` 审批（拒绝优先、名单互斥、总开关语义）、`mcpBlockReason` 五道闸的优先级与信任只挡批准侧、空键清理、保留非托管键、生效态
- 557 项冒烟检查：临时 HOME + 真实落盘脚本，覆盖 scan / set / 再 scan / 还原，并断言全局文件未被修改；**命令与嵌套扫描**一组覆盖根目录命令、子目录命令拼冒号、嵌套 `.claude` 里的技能与命令、同名命令在两子项目各列一行且 `rel` 不同、`rowKey` 不撞、`node_modules` 下的 `.claude` 被跳过、个人技能的 `rel` 必须为空（跨盘符时 `path.relative` 会返回绝对路径）、命令写入后 `localState` 变 `off`、同名命令+技能给一条 info、插件命令被本地覆盖给一条 warn；**版本与市场状态**一组覆盖版本/安装/更新时间原样读出、未安装插件不编造版本、`.git/refs` 与 `packed-refs` 两种 ref 存放方式、从未 fetch 过时 `fetched=false` 且 `synced` 不得为真；**技能/命令正文预览**一组覆盖技能与命令均能读到、嵌套子项目路径、三种真实存在的非白名单文件拒读、目录/不存在/空路径拒读、**个人技能（rel 为空但有 path）在界面上也能展开预览**；技能四态与 `.mcp.json` 审批包含「待审批的 server 不显示成生效」「name-only 不被改写」「总开关开着时 pending 如实回报」等回归断言；另含坏 JSON 文件拒绝写入、审批名单残留可清理、`CLAUDE_CONFIG_DIR` 生效、frontmatter `name` 覆盖目录名四组用例；**记忆落点**一组覆盖默认 slug、`autoMemoryDirectory`（绝对路径 / `~/` 展开 / 相对路径标无效）、覆盖后默认目录不再被读取、`CLAUDE_CODE_PROJECT_DIR_NAME` 固定名、项目层设置未信任时回落默认目录并标 `ignoredBy=untrusted`、信任后同一设置生效、`blockReadsOutsideWorkingDirectories` 开启时回落、`autoMemoryEnabled=false` 与环境变量的关闭提示；**subagent 记忆**一组覆盖三个 scope 的目录枚举、agent 名与文件数摘要、排序位置、白名单可读与跨目录拒读；**社区全局记忆**一组覆盖根目录索引、`personal/` 与 `domain/billing/` 多层子目录递归、非 `.md` 不进列表、展示路径形如 `memory/...`、索引排最前、白名单可读；**规则目录**一组覆盖项目级与用户级两层（注意位置不对称：项目是 `<ws>/.claude/rules/`，用户是 `<config dir>/rules/`）、非 `.md` 不进列表、`paths` 的行内数组与块状列表两种写法、没写 paths 表示全局生效、用户规则排在项目规则之后、白名单可读且带回 paths；**信任层与 `/mcp` 开关**一组覆盖「未信任 + 已批准 → untrusted / off / 有 warn 诊断」「已信任 → 连上」「`/mcp` 关闭 → runtime-disabled」「拒绝不受信任影响」「全局禁用压过一切」「汇总 info 只出一条」；**MCP 连接自检**一组用假 CLI（`fake-bin/claude` + `claude.cmd`）覆盖五种 Status 输出与无法识别的状态，并用 9 个危险 server 名验证命令注入防护、6 个合法名确认不误伤；**工作区跟随**一组让 `ctx.workspace.getMetadata()` 换一个目录，断言中央视图在一个轮询周期内跟上（把轮询关掉这条会失败，避免假绿）；记忆动作包含 slug 派生、三类来源、索引排序、白名单外拒读、空工作区兜底。另用 fake-react 真实渲染右侧面板、中央页签与设置页，包含团队层 fixture、五档按钮与**自绘**下拉（断言不是原生 select、菜单 CSS 必须是绝对定位浮层而不是行内展开、展开五档、当前项高亮、再点收起，「仅名称/仅手动」必须带解释性 title）、**Toast 实色底**（读注入的 CSS 字符串，禁止半透明底）、审批控件写盘、**未信任时灰点 + 徽标 + title 三处都要说出来**、诊断识别与清理、生效链路展开、**插件行带版本、展开后给出安装/更新时间/市场状态与只读更新命令且不得出现 undefined/NaN**、**缺时间戳时显示「未记录」而非 1970**、**技能行展开后渲染正文预览**、自检按钮文案与「无 CLI 时如实降级、有结果后改口重测」、页签固定位置与切换归顶、**命令是独立类别**（左导航可切换、子目录命令按冒号显示、行上带文件相对路径、插件命令标「随插件」、同名命令在 UI 上也各渲染一行）、**统计区覆盖四类**（四张卡，且 CSS 不得写死三列）、左导航切换与覆盖数徽标、顶部区收起/展开、记忆列表与 Markdown 正文渲染、**legacy 来源的标签标「（非官方）」且悬停说明不自加载、CSS 用虚线边框区分**、**用户规则标「用户规则」且悬停说明项目级压过它、带 paths 的规则行上标出作用范围**、**记忆两栏独立滚动**（外层 `wc-scroll-fixed` + 两栏 `overflow-y: auto`，去掉外层换成普通滚动时断言会失败）、**三选一显示模式**（分栏 / 仅列表 / 仅正文，点当前模式回分栏，不存在收空）、**首次进入与读完后的界面结构一致**（还没读完时头部和模式控件已在）、**类别导航收起后仍能切类别**（拿掉窄栏里的类目项时断言会失败）、**类别导航收起状态持久化**。检查项数由 `assert` 计数包装统计，不再手写
