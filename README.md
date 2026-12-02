# 工作区配置 workspace-config

CC GUI 插件。把「当前工作区」的 Claude Code 配置收进一个面板：MCP、插件、技能、命令各一个开关。

## 为什么需要它

CC GUI 和 CC Switch 管理的是**全局**配置——写 `~/.claude/settings.json` 和 `~/.claude.json`。Claude Code 本身支持项目级覆盖，但散落在几个不同的键里，没有统一入口：

| 资源 | 项目级键 | 默认 | 项目级能做什么 |
|---|---|---|---|
| 插件 | `enabledPlugins` | 跟随全局 | 在本项目启用 / 禁用 |
| MCP | `deniedMcpServers` | 跟随全局 | 在本项目屏蔽（不能解除全局的禁用） |
| 技能 | `skillOverrides` | 跟随全局 | 五档：跟随 / 启用 / 仅名称 / 仅手动 / 禁用；插件提供的技能除外 |
| 命令 | `skillOverrides` | 跟随全局 | 与技能同一套五档（命令就是技能的旧格式） |
| 项目 `.mcp.json` 审批 | `enableAllProjectMcpServers`、`enabledMcpjsonServers`、`disabledMcpjsonServers` | 待审批 | 批准或拒绝本项目的 server |

这个插件只做这些开关，不新增、不删除资源。

## 边界

- **只写** `<workspace>/.claude/settings.local.json`，从不修改全局文件
- 新工作区不写任何键，自然继承全局（也就是 CC Switch 配的那套）
- 插件提供的技能由插件控制，面板只显示来源，请到插件栏关闭整个插件
- 记忆文件**只读**：自动记忆的索引与正文由 Claude 维护，插件不提供增删改
- 项目配置不是合法 JSON 时**拒绝写入**并报错——那份文件里还有你手写的 `permissions`、`hooks`，覆盖掉就是事故
- 设了 `CLAUDE_CONFIG_DIR` 时，全局配置与自动记忆都跟着去该目录读
- 工作区信任（`~/.claude.json` 的 `hasTrustDialogAccepted`）与 `/mcp` 开关（`disabledMcpServers`）**只读**：面板会告诉你它们挡住了什么，但不会替你改全局文件

## 使用

1. 安装后在右侧面板打开「工作区配置」，它会跟随**当前会话所在的项目目录**。同一工作区下的多个会话标签共享同一个目录，在这些标签之间切换不会变；切到另一个项目的会话时自动跟上（中央页签最多延迟一个轮询周期，约 2.5 秒）
2. 每项三态：跟随全局 / 启用 / 禁用；技能与命令是五档（跟随 / 启用 / 仅名称 / 仅手动 / 禁用），面板不认识的取值只显示、不写入
3. 中央页签可打开更大的同款视图：左侧导航选类别（插件 / MCP / 技能 / 命令 / 记忆）、右侧看当前类别的完整列表，搜索与「只看本地覆盖」只作用于当前类别
4. 左侧导航最后一项「记忆」可以只读浏览这些记忆文件：自动记忆（`~/.claude/projects/<slug>/memory/`）、subagent 记忆（三个 scope）、`~/.claude/memory/`、项目 `CLAUDE.md`、规则（`<ws>/.claude/rules/` 与 `~/.claude/rules/`）、个人全局 `CLAUDE.md`。正文按 Markdown 渲染，路径可直接复制去编辑器里改
5. 插件改动点 `/reload-plugins` 生效；MCP / 技能 / 命令下次会话生效
6. 中央视图里点任意一行，展开「全局 → 团队配置 → 本地 →（审批）→ 最终」的生效链路
7. 中央视图顶部的诊断区会列出残留覆盖、全局启用但未安装、团队层锁死、未批准的 `.mcp.json` server 等问题；残留项可一键清理
8. MCP 行右侧的「检测」按钮会让 Claude Code 真的连一次这个 server，告诉你它到底连不连得上。**这会启动该 server 的进程**，所以只在手动点击时发生，不会随刷新自动跑
9. 插件行显示版本；在中央视图展开后还能看到安装时间、最后更新与市场缓存的本地状态，以及一条可复制的 `claude plugin update <id>` 命令。**面板不代执行更新**——那会改全局安装
10. 技能与命令在中央视图展开后直接显示 Markdown 正文，不用再去编辑器里找文件

## 关于「有没有新版本」

面板**不回答**这个问题。要判断得联网比对市场清单，而本插件只读本地配置。

能给出的是本地事实：插件版本、安装/更新时间来自 `installed_plugins.json`（不联网）；「市场缓存是否拉取过远端」来自 `~/.claude/plugins/marketplaces/<name>/.git/` 下的元数据文件（不起 git 子进程）。

也不显示「落后几个提交」：单次 `git` 约 140ms，8 个市场会让扫描从 0.2s 涨到 2~3s，而这条信息只是展示用。想看准确的新旧情况，先跑 `claude plugin marketplace update`。

## 关于规则目录

`.claude/rules/` 是 CLAUDE.md 的拆分形式，一主题一文件。两层都列出：

| 层 | 位置 | 优先级 |
|---|---|---|
| 项目 | `<ws>/.claude/rules/` | 高 |
| 用户 | `~/.claude/rules/` | 低（同名冲突时项目赢） |

**位置不对称**：用户的在 `~/.claude/rules/`，不是 `~/.claude/.claude/rules/`。

规则文件可以写 `paths:` frontmatter 来限定只在某些目录生效（如 `docs/**`）。写了的话行上会标出「仅限 …」，没写就是全局生效。

## 关于 `~/.claude/memory/`

面板会列出这个目录（含子目录），但标成「全局记忆（非官方）」。

它不是 Claude Code 的官方加载路径——官方只自动加载 `~/.claude/projects/<slug>/memory/`。这个目录有 `MEMORY.md` 索引、形态和自动记忆一样，但会话开始时**不会被读取**（[issue #62026](https://github.com/anthropics/claude-code/issues/62026)）。社区在这里放跨项目的偏好，靠 `~/.claude/CLAUDE.md` 里写一条「session 开始读 memory/」来手动喂。

面板能看见、能预览，但不该假装它已经生效——所以标签上写清楚了。

## 技能的四态

Claude Code 的 `skillOverrides` 不只有开和关：

| 值 | 对 Claude | 在 `/` 菜单 |
|---|---|---|
| `on`（缺省） | 名称 + 描述 | 可见 |
| `name-only` | 只有名称 | 可见 |
| `user-invocable-only` | 隐藏 | 可见，只能手动调用 |
| `off` | 隐藏 | 隐藏 |

后两档不是「禁用」。面板按原值显示，点「启用」也不会把 `name-only` 改写成 `on`。

技能名以 `SKILL.md` 里 frontmatter 的 `name` 为准，目录名只是回落；两者不一致时面板会在行内标出目录名，避免按名字找不到目录。子目录里的技能（`apps/web/.claude/skills/x/SKILL.md`，monorepo 常见）同样会被列出，行上带相对路径。

## 命令

Claude Code 已经把自定义斜杠命令并入技能：`.claude/commands/deploy.md` 和 `.claude/skills/deploy/SKILL.md` 产出同一个 `/deploy`，写同一个 `skillOverrides`。面板里「命令」是独立类别，开关行为与技能完全一致（五档）。

命名规则不一样：命令文件没有 `name` frontmatter 字段，名字只能由路径推导——文件名去 `.md`，子目录用 `:` 连接。

| 文件 | 命令 |
|---|---|
| `.claude/commands/release.md` | `/release` |
| `.claude/commands/frontend/component.md` | `/frontend:component` |

同名命令与技能共用一个开关：两者都存在时，关一个两边都关，诊断区会提示一句。插件自带的命令只读，只能关整个插件。

内置命令（`/clear`、`/compact` 等）没有单独开关，面板不列出它们。

## 项目 `.mcp.json` 的审批

`.mcp.json` 里定义的 server 需要批准后才会连接，结果由 Claude Code 写在 `.claude/settings.local.json`（和本插件同一个文件）：

- `enableAllProjectMcpServers: true`：全部批准
- `enabledMcpjsonServers` / `disabledMcpjsonServers`：逐个批准 / 拒绝，拒绝优先

未被三者覆盖时是「待审批」——看起来配了，实际没连。面板把审批和禁用分开显示，待审批的 server 不会显示成生效，诊断区也会提示。开了「全部批准」时单个 server 无法回到待审批，面板会如实说明。

### 批准了也可能连不上：还有两道闸

「文件里写着批准」不等于「真的连上」。另外两层住在 `~/.claude.json` 的项目条目里，本插件**只读不写**（写它就越过了「只碰项目级配置」的边界），但会把它们照实反映到界面上，免得绿点是假的：

- **工作区信任**：`hasTrustDialogAccepted` 不为 `true` 时，Claude Code 一律把 `approved` 当作待审批处理。在终端里跑一次 `claude` 接受信任对话框即可。**拒绝不受影响**——拒绝任何情况都生效。
- **`/mcp` 的手动开关**：`disabledMcpServers`（注意没有 `Mcpjson`，与 `deniedMcpServers` 是两个键）。在 `/mcp` 里关掉的 server 只有信任后才生效，要恢复也得回 `/mcp`。

这两种情况下，行上的圆点会变灰，`title` 写成「生效：关（工作区未信任）」，行尾再挂一个说明徽标；诊断区同时给出对应提示（未信任时还有一条工作区级汇总，避免逐条刷屏）。

### 推演不等于实测：「检测」按钮

上面这些判断都是照着配置文件推出来的，推不出「命令写错了」「启动就崩了」「网络不通」这类问题。MCP 行右侧的「检测」按钮会调 `claude mcp get <name>`，让 Claude Code 真的握一次手，把结果标在行上：`已连上` / `连不上` / `未批准` / `/mcp 已关闭` / `超时` / `无 CLI`。失败原因（比如 `CONNECTION_CLOSED`）会原样保留在悬停提示里。

两点需要注意：

- **它会启动 server 进程**，所以只能手动触发，不参与「刷新」。一次检测通常零点几秒到十几秒，超时上限 70 秒。
- 检测结论只对检测那一刻的配置成立。改动审批或开关后请重新检测；重新扫描会清空所有旧结果。

自检结论和推演结论可能不一致——比如配置里写着已批准、也信任了，但 server 启动就崩——这本身就是要显示出来的信息。

## 诊断

`settings.local.json` 里可能残留指向已卸载插件、已删除技能、已移除 MCP 的键。这些键在列表里看不到（列表只列现存资源），却仍然生效——重新安装同名资源时会突然变成禁用状态。诊断区把它们找出来，并可一键清除。`.mcp.json` 里删掉的 server 若仍占着审批名单，同样按残留列出。

其他诊断项只提示原因、不提供操作：

- 全局启用但本机未安装
- 团队配置已禁用，MCP 本地无法解除
- 项目技能被同名个人技能遮蔽
- 插件提供的技能或命令不受本地开关控制
- 命令与同名技能共用一个开关（改动会同时影响两者）
- 项目 `.mcp.json` 里定义了、但还没批准（本次会话不会连接）
- 已批准、但当前工作区尚未被信任（批准不生效，仍按待审批处理）
- 在 `/mcp` 里被手动关闭（本面板无法恢复，需回 `/mcp`）
- `settings.local.json` 不是合法 JSON（此时面板一律拒绝写入）

## 反馈

设置页底部有反馈区，两种方式任选：直接发送（走 CC GUI 的反馈中转），或在浏览器里打开预填好的 GitHub Issue。发送的内容只有正文、插件版本与 CC GUI 版本，不含会话、代码或本机路径。

## 实现

宿主不提供文件系统 API。读写由 `scripts/config-io.mjs` 落盘后经 `exec:node` 执行：

```
main.js 内联 config-io 源码
  → documentStorage.writeTextAtomic("runtime/config-io.mjs", ...)
  → bridge.invoke("plugin_exec_run", { bin: "node", args: [脚本, <动作>, ..., "--out", <结果文件>] })
  → 脚本读改写 .claude/settings.local.json（或只读地跑一次 claude mcp get）
  → 完整结果写进 --out 文件，stdout 只回一个小标记，UI 再读文件
```

结果不走 stdout 是有原因的：宿主的 exec 在输出较大时会破坏内容（约 70 KB 的实际输出拿到的是一段结构错乱的 JSON），解析失败后只会报一句看不出原因的错。结果文件按序号唯一命名、读完即删，避免并发刷新互相覆盖。

`src/lib/model.mjs` 是纯函数层（状态读写、空键清理、生效态计算），单元测试直接 import。

## 开发

```bash
npm install
npm run build   # 拼单文件 main.js
npm test        # 纯逻辑单测
npm run smoke   # 临时 HOME + 真实落盘脚本，验证读/写/全局不变
npm run validate
npm run check   # 以上全部
```
