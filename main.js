/* =========================================================================
 * 工作区配置 workspace-config — CC GUI 插件
 *
 * 把「当前工作区」的 Claude Code 配置收进一个面板：MCP / 插件 / 技能
 * 各自一个三态开关（跟随全局 / 启用 / 禁用）。
 *
 * 边界：
 *   - 只写 <workspace>/.claude/settings.local.json
 *   - 从不写 ~/.claude/settings.json 或 ~/.claude.json，CC Switch 的全局配置不受影响
 *   - 新工作区不写任何键，自然继承全局
 *
 * 宿主不提供文件系统 API，读写靠落盘的 config-io.mjs 经 exec:node 执行。
 * ========================================================================= */

const PLUGIN_ID = "workspace-config";
const TAB_KEY = "workspace-config";
const SCRIPT_REL = "runtime/config-io.mjs";
// 子进程把结果写到这里，UI 再从文件读。走 stdout 会在体积大时被宿主破坏。
// 文件名末尾会拼序号与时间戳，避免并发调用互相覆盖。
const RESULT_PREFIX = "runtime/result-";
const SETTINGS_KEY = "workspace-config.settings.v1";
const IO_TIMEOUT_MS = 20000;
const SCAN_TIMEOUT_MS = 30000;
// 宿主切换会话时只会更新它自己的工作区，插件拿不到事件，只能轮询。
// 切过去要「马上就对了」，所以间隔不能太长；页面隐藏时整轮跳过，不空转。
const HOST_WORKSPACE_POLL_MS = 2500;
// 自检会真的握手一个 server，比读写配置慢得多；留够余量免得进程还没起完就被掐。
const PROBE_TIMEOUT_MS = 70000;

// 反馈渠道。endpoint 必须与 manifest 的 network:<host> 逐字一致。
const FEEDBACK_ENDPOINT = "https://ccgui-feedback.2653990378.workers.dev";
const FEEDBACK_REPO = "renhao-wan/ccgui-plugin-workspace-config";
const FEEDBACK_PLUGIN_NAME = "工作区配置";
const FEEDBACK_TIMEOUT_MS = 15000;

// ---- 以下由 src/lib/*.mjs 与共用库 内联生成 ----
// ---- src/lib/model.mjs ----
/* 三态模型：项目级配置只表达「跟随全局 / 启用 / 禁用」，不碰全局文件。
 * 纯函数，浏览器与 node 都能跑；写操作一律返回新对象。 */

const PROJECT_SETTINGS_REL = ".claude/settings.local.json";
const SHARED_SETTINGS_REL = ".claude/settings.json";

const TRI_STATES = ["inherit", "on", "off"];
// MCP 只有 denylist 可写：项目级能禁用，不能解除全局的禁用。
const MCP_STATES = ["inherit", "off"];
// 技能官方是四态（code.claude.com/docs/en/skills）：
//   on                  名称和描述都给 Claude
//   name-only           只给名称，省掉描述
//   user-invocable-only 对 Claude 隐藏，只留 / 菜单手动调用
//   off                 两边都隐藏
// 后两者不是「禁用」，早先按 on 处理会在用户点「启用」时把原值改写掉。
const SKILL_VALUES = ["on", "name-only", "user-invocable-only", "off"];
const SKILL_STATES = ["inherit"].concat(SKILL_VALUES);

const has = (obj, key) =>
  obj !== null && typeof obj === "object" && Object.prototype.hasOwnProperty.call(obj, key);

/** settings 是 JSON 文档，深拷贝用 JSON 往返即可；不依赖 structuredClone。 */
function cloneSettings(settings) {
  return settings && typeof settings === "object" ? JSON.parse(JSON.stringify(settings)) : {};
}

/** 空键不落盘：面板把某栏全部改回「跟随全局」时，文件里不该留下空对象。 */
function prune(settings) {
  const next = cloneSettings(settings);
  if (next.enabledPlugins && Object.keys(next.enabledPlugins).length === 0) delete next.enabledPlugins;
  if (Array.isArray(next.deniedMcpServers) && next.deniedMcpServers.length === 0) delete next.deniedMcpServers;
  if (next.skillOverrides && Object.keys(next.skillOverrides).length === 0) delete next.skillOverrides;
  // 项目 .mcp.json 的逐个审批名单，Claude Code 也写在这份文件里。
  if (Array.isArray(next.enabledMcpjsonServers) && next.enabledMcpjsonServers.length === 0) delete next.enabledMcpjsonServers;
  if (Array.isArray(next.disabledMcpjsonServers) && next.disabledMcpjsonServers.length === 0) delete next.disabledMcpjsonServers;
  return next;
}

function assertState(state, allowed, kind) {
  if (!allowed.includes(state)) {
    throw new Error(`${kind} 不支持的状态：${state}（允许 ${allowed.join(" / ")}）`);
  }
}

/* ------------------------------------------------------------ plugin */

function getPluginState(project, id) {
  if (!has(project.enabledPlugins, id)) return "inherit";
  return project.enabledPlugins[id] === false ? "off" : "on";
}

function setPluginState(project, id, state) {
  assertState(state, TRI_STATES, "plugin");
  const next = cloneSettings(project);
  if (state === "inherit") {
    if (has(next.enabledPlugins, id)) delete next.enabledPlugins[id];
  } else {
    next.enabledPlugins = { ...(next.enabledPlugins || {}), [id]: state === "on" };
  }
  return prune(next);
}

/* ------------------------------------------------------------ mcp */

function getMcpState(project, serverName) {
  const list = project.deniedMcpServers;
  if (!Array.isArray(list)) return "inherit";
  return list.some((entry) => entry && entry.serverName === serverName) ? "off" : "inherit";
}

/** 只增删 serverName 条目；serverCommand / serverUrl 条目原样保留。 */
function setMcpState(project, serverName, state) {
  if (state === "on") {
    throw new Error("MCP 项目级无法显式启用：全局已禁用时不受项目控制，请改用 inherit");
  }
  assertState(state, MCP_STATES, "mcp");
  const next = cloneSettings(project);
  const list = Array.isArray(next.deniedMcpServers) ? next.deniedMcpServers.slice() : [];
  const filtered = list.filter((entry) => !(entry && entry.serverName === serverName));
  if (state === "off") filtered.push({ serverName });
  next.deniedMcpServers = filtered;
  return prune(next);
}

/* ------------------------------------------------------------ skill */

function getSkillState(project, name) {
  if (!has(project.skillOverrides, name)) return "inherit";
  const value = project.skillOverrides[name];
  // 未知取值原样返回，交给界面显示成「其它」并只读；猜成 on 会误导，
  // 而且后续任何一次写入都会把它覆盖掉。
  return SKILL_VALUES.includes(value) ? value : "unknown";
}

function setSkillState(project, name, state) {
  // 只拒绝面板自己不认识的值；unknown 是读取态，不是可写状态。
  assertState(state, SKILL_STATES, "skill");
  const next = cloneSettings(project);
  if (state === "inherit") {
    if (has(next.skillOverrides, name)) delete next.skillOverrides[name];
  } else {
    next.skillOverrides = { ...(next.skillOverrides || {}), [name]: state };
  }
  return prune(next);
}

/* ------------------------------------------------------------ 项目 .mcp.json 审批 */

// Claude Code 把项目 .mcp.json 里 server 的审批结果写在 .claude/settings.local.json
// （和本插件同一个文件），三个键：
//   enableAllProjectMcpServers: true   全部批准，不再弹窗
//   enabledMcpjsonServers: [name…]     逐个批准
//   disabledMcpjsonServers: [name…]    逐个拒绝；优先级高于前两者
// 未出现在任何名单里且没开「全部批准」时，server 是待审批状态：不连、界面上不该显示成生效。
//
// 还有一层别处管不到：工作区没被信任时（~/.claude.json 的 projects[ws]
// .hasTrustDialogAccepted 不为 true），**批准一律不生效**，仍然停在待审批；
// 拒绝不受影响。这条是 2026-11-24 用 claude 2.1.319 实测确认的。

function getMcpApproval(project, serverName) {
  const disabled = Array.isArray(project.disabledMcpjsonServers) ? project.disabledMcpjsonServers : [];
  if (disabled.includes(serverName)) return "rejected";
  const enabled = Array.isArray(project.enabledMcpjsonServers) ? project.enabledMcpjsonServers : [];
  if (enabled.includes(serverName)) return "approved";
  if (project.enableAllProjectMcpServers === true) return "approved";
  return "pending";
}

/**
 * 只改这一个 server 的审批结果，不动「全部批准」这个总开关。
 *
 * 传 "pending" 表示从两个名单里都移除。注意：如果 enableAllProjectMcpServers
 * 已是 true，移除后仍然是 approved——这是 Claude Code 的语义，不是这里能改的，
 * 所以界面要据此提示。返回里带上生效结果，调用方可直接显示。
 */
function setMcpApproval(project, serverName, state) {
  assertState(state, ["approved", "rejected", "pending"], "mcp 审批");
  const next = cloneSettings(project);
  const pick = (list) => (Array.isArray(list) ? list.filter((n) => n !== serverName) : []);
  const enabled = pick(next.enabledMcpjsonServers);
  const disabled = pick(next.disabledMcpjsonServers);
  if (state === "approved") enabled.push(serverName);
  else if (state === "rejected") disabled.push(serverName);
  if (enabled.length) next.enabledMcpjsonServers = enabled;
  else delete next.enabledMcpjsonServers;
  if (disabled.length) next.disabledMcpjsonServers = disabled;
  else delete next.disabledMcpjsonServers;
  // 总开关开着时「待审批」无法靠单个名单实现，如实回报，让界面说明原因。
  const blockedByAll = state === "pending" && next.enableAllProjectMcpServers === true;
  return { settings: prune(next), effective: blockedByAll ? "approved" : state };
}

/**
 * server 到底连没连上，以及卡在哪一层。返回 null 表示确实会连接。
 *
 * 五道闸按 Claude Code 的判定顺序排列（2026-11-24 用 2.1.319 实测）：
 *   global-denied   ~/.claude/settings.json 的 deniedMcpServers（对象格式才生效）
 *   project-denied  本项目 deniedMcpServers
 *   rejected        项目 .mcp.json 的拒绝，任何情况下都生效
 *   pending         还没批准
 *   untrusted       批准了，但工作区没被信任 —— 批准不生效，仍停在待审批
 *   runtime-disabled /mcp 里手动关掉的（~/.claude.json 项目条目的 disabledMcpServers）
 */
function mcpBlockReason({ globalDenied, projectDenied, approval, trusted, runtimeDisabled }) {
  if (globalDenied) return "global-denied";
  if (projectDenied) return "project-denied";
  if (approval === "rejected") return "rejected";
  if (approval === "pending") return "pending";
  // 未信任时 Claude Code 连「已批准」都不认，这是最容易漏的一层：
  // 面板写批准、文件里也确实写着批准，实际却还是待审批。
  // 只挡批准这一侧——没有审批可挡的 server（user/local/plugin 来源）不受影响，
  // 否则 !undefined 会把它们全部误判成未信任。
  if (approval === "approved" && !trusted) return "untrusted";
  // /mcp 的手动开关（disabledMcpServers）同样录在 ~/.claude.json 的项目条目里，
  // 未信任时 Claude Code 根本不看它，这里也就不能据此说「被关了」。
  if (runtimeDisabled && trusted) return "runtime-disabled";
  return null;
}

/* ------------------------------------------------------------ 命令名 */

/**
 * `.claude/commands/` 下的命令名。命令是技能的旧格式，写同一个 skillOverrides，
 * 但命名规则不同：命令文件没有 `name` frontmatter 字段，名字只能由路径推导——
 * 文件名去扩展名，子目录用 `:` 连接。
 *
 *   release.md                 → release
 *   frontend/component.md      → frontend:component
 *   a/b/deep.md                → a:b:deep
 *
 * 这是 Claude Code 认的键名（2026-11-30 用 2.1.319 实测：冒号形式能关掉嵌套命令，
 * 只写文件名则无效）。用错键名，开关会「看着生效、实际什么也没改」。
 */
function commandNameFromRel(rel) {
  const parts = String(rel || "").replace(/\\/g, "/").split("/").filter(Boolean);
  const last = (parts.pop() || "").replace(/\.md$/i, "");
  return parts.concat(last).join(":");
}

/* ------------------------------------------------------------ 行标识 */

/**
 * 列表行的 React key。
 *
 * 必须带上 `rel`：同名命令可以同时存在于个人目录与多个嵌套子项目
 * （apps/a、apps/b 各有 deploy.md），它们的 kind / id / source / path 之外
 * 前缀完全相同，只拼前三段会撞 key——React 复用节点后两行的开关状态会串。
 * `rel` 是文件在工作区内的唯一相对路径；个人与插件来源为空，退回绝对路径。
 */
function rowKey(row) {
  return [row.kind, row.id, row.source || "", row.rel || row.path || ""].join(":");
}

/* ------------------------------------------------------------ 子进程输出 */

/**
 * 从子进程的 stdout 里取出那条 JSON。
 *
 * 不能 `JSON.parse(stdout)` 整段解析：宿主 exec 拿到的 stdout 可能带着
 * node 的告警行、BOM，或末尾多一个换行/杂项——只要不全是一条干净的 JSON，
 * 整段解析就会失败，界面只能报一句「没有返回有效结果」，完全看不出原因。
 * 脚本约定只输出一行结果，所以从后往前找第一条能解析成对象的行即可。
 */
function parseOutput(stdout) {
  const text = String(stdout || "").replace(/^﻿/, "").trim();
  if (!text) return null;
  const tryParse = (line) => {
    try {
      const value = JSON.parse(line);
      return value && typeof value === "object" && !Array.isArray(value) ? value : null;
    } catch {
      return null;
    }
  };
  const whole = tryParse(text);
  if (whole) return whole;
  const lines = text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const hit = tryParse(lines[i]);
    if (hit) return hit;
  }
  return null;
}

/* ------------------------------------------------------------ 展示用 */

/** 项目覆盖了多少项；panel tab 的徽标数字。 */
function overrideCount(project) {
  const plugins = project.enabledPlugins ? Object.keys(project.enabledPlugins).length : 0;
  const mcp = Array.isArray(project.deniedMcpServers)
    ? project.deniedMcpServers.filter((entry) => entry && entry.serverName).length
    : 0;
  const skills = project.skillOverrides ? Object.keys(project.skillOverrides).length : 0;
  const approvals = (Array.isArray(project.enabledMcpjsonServers) ? project.enabledMcpjsonServers.length : 0)
    + (Array.isArray(project.disabledMcpjsonServers) ? project.disabledMcpjsonServers.length : 0)
    + (project.enableAllProjectMcpServers === true ? 1 : 0);
  return plugins + mcp + skills + approvals;
}

/** 项目态优先；inherit 时回落到全局态。 */
function effectiveState(projectState, globalState) {
  if (projectState && projectState !== "inherit") return projectState;
  return globalState || "unknown";
}

// ---- ccgui-plugin-shared/feedback.mjs ----
/**
 * 反馈渠道的纯函数层：正文归一化、Issue 链接拼装、请求体收敛、响应文案。
 *
 * 全部离线可测。网络与 UI 在 main.head.js 里，这一层只回答「发什么」和
 * 「回什么」，方便把隐私边界钉死在测试里：请求体只允许五个字段。
 */

/** 正文上限。再长就不是一条反馈，而是一篇文档了。 */
const TEXT_LIMIT = 1000;

/**
 * 收敛用户输入：去控制字符、统一换行、折叠连续空行与行尾空白、限长。
 * 保留大小写、中文、emoji 与**换行**——用户最常贴的就是报错日志，
 * 压成一行后堆栈就没法看了。
 *
 * @param {unknown} raw
 * @returns {string}
 */
function normaliseFeedbackText(raw) {
  return String(raw === undefined || raw === null ? "" : raw)
    // 先统一换行，再剥控制字符（保留 \n）。制表符换成空格——堆栈缩进有用。
    .replace(/\r\n?/g, "\n")
    .replace(/\t/g, " ")
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f�]/g, "")
    // 只去行尾空白与整段的首尾空白。**正文内行首缩进要留着**：
    // 报错堆栈靠它对齐，去掉后 `at fetchTrending` 就和日志正文混在一起了。
    .replace(/[ \t]+$/gm, "")
    .replace(/^[ \t]+/, "")
    // 三个以上连续换行压成两个（一段空行），既保留分段又不留大片空白。
    .replace(/\n{3,}/g, "\n\n")
    // 首尾空行去掉。
    .replace(/^\n+|\n+$/g, "")
    .slice(0, TEXT_LIMIT)
    .replace(/[ \t\n]+$/, "");
}

/**
 * GitHub 新建 Issue 的预填链接。
 *
 * 用预填而不是直接调 API：API 要 PAT，PAT 写进插件源码等于公开。预填链接
 * 只依赖用户浏览器里已有的登录态，插件一行网络代码都不用写。
 *
 * @param {{repo: string, pluginName: string, text: string, pluginVersion: string, hostVersion: string}} o
 * @returns {string}
 */
function buildIssueUrl(o) {
  const text = normaliseFeedbackText(o.text);
  const body = [
    text || "_（请在这里描述问题或建议）_",
    "",
    "---",
    "插件：" + String(o.pluginName || "") + " " + String(o.pluginVersion || ""),
    "CC GUI：" + String(o.hostVersion || ""),
  ].join("\n");
  const q = new URLSearchParams({
    title: "[反馈] " + String(o.pluginName || ""),
    body,
  });
  return "https://github.com/" + String(o.repo || "") + "/issues/new?" + q.toString();
}

/** 请求体允许的字段。白名单而非黑名单：漏传字段比误传路径好。 */
const PAYLOAD_FIELDS = ["text", "pluginId", "pluginVersion", "hostVersion", "ts"];

/**
 * 组装发往中转的请求体，只保留白名单字段。
 *
 * @param {object} o
 * @returns {{text: string, pluginId: string, pluginVersion: string, hostVersion: string, ts: number}}
 */
function buildFeedbackPayload(o) {
  const src = {
    text: normaliseFeedbackText(o.text),
    pluginId: String(o.pluginId || ""),
    pluginVersion: String(o.pluginVersion || ""),
    hostVersion: String(o.hostVersion || ""),
    ts: Number(o.now) || Date.now(),
  };
  const out = {};
  for (const k of PAYLOAD_FIELDS) out[k] = src[k];
  return out;
}

function parseJson(body) {
  if (typeof body !== "string" || !body) return null;
  try {
    const v = JSON.parse(body);
    return v && typeof v === "object" ? v : null;
  } catch {
    return null;
  }
}

/**
 * 把服务端给的额度字段收敛成 `number | null`。
 *
 * **别用 `Number.isFinite(Number(v))`**：`Number(null)` 与 `Number("")` 都是 0，
 * 于是「中转没带这个字段」会被读成「今天 0 条额度」，界面就对刚发送成功的
 * 用户说「今天的额度已用完」。这里只认真正的数字与非空数字字符串。
 *
 * @param {unknown} v
 * @returns {number|null}
 */
function quotaCount(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string") {
    if (!v.trim()) return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/**
 * 发送成功后更新界面上的剩余额度。
 *
 * 服务端回传的额度优先（顺手纠正「暂时连不上」）；没给就按本地旧值自减
 * 一条，旧值也没有就原样保留。纯函数，单测钉住「别把 null 读成 0」。
 *
 * @param {{remaining?: number, dailyLimit?: number, offline?: boolean}|null} prev
 * @param {unknown} fromServer 服务端回传的 remaining
 * @returns {object|null}
 */
function nextQuota(prev, fromServer) {
  const n = quotaCount(fromServer);
  const fallback = normalizeFallback(prev);
  if (n !== null) {
    return { remaining: n, dailyLimit: (prev && prev.dailyLimit) || 1, fallbackRemaining: fallback };
  }
  const prevRemaining = prev && typeof prev.remaining === "number" ? prev.remaining : null;
  if (prevRemaining === null) return prev;
  return {
    remaining: Math.max(0, prevRemaining - 1),
    dailyLimit: prev.dailyLimit || 1,
    fallbackRemaining: fallback,
  };
}

/** 兜底额度字段的收敛：不是数字就当未知（null），避免 NaN 漏到界面。 */
function normalizeFallback(prev) {
  const v = quotaCount(prev && prev.fallbackRemaining);
  return v === null ? null : Math.max(0, v);
}

/**
 * 把一次中转响应翻译成界面文案。
 *
 * 一条原则：**永远给出「你还能做什么」**。反馈发不出去不是用户的错，
 * 所以每条失败文案都要么说清原因，要么指向还能走的路（GitHub Issue）。
 * 泛泛一句「发送失败」等于让用户卡死在这里。
 *
 * @param {{status?: number, body?: string, error?: Error}} r
 * @returns {{ok: boolean, kind: string, message: string, remaining: number|null}}
 */
function describeFeedbackResult(r) {
  if (r && r.error) {
    const raw = String(r.error.message || r.error);
    if (/timed?\s*out|timeout|ETIMEDOUT/i.test(raw)) {
      return {
        ok: false,
        kind: "timeout",
        message: "发送超时。中转可能被网络挡住，可改用 GitHub Issue 反馈",
        remaining: null,
      };
    }
    if (/network:|permission|授权/i.test(raw)) {
      return { ok: false, kind: "denied", message: "网络权限未生效，请重新安装插件", remaining: null };
    }
    // DNS 污染、代理没开、防火墙——国内最常见的三种，用户能分不清，
    // 但「检查网络或代理」这句对他们是有用的动作。
    return {
      ok: false,
      kind: "network",
      message: "连不上反馈服务，请检查网络或代理，也可改用 GitHub Issue 反馈",
      remaining: null,
    };
  }

  const status = Number(r && r.status) || 0;
  const data = parseJson(r && r.body);
  const remaining = data ? quotaCount(data.remaining) : null;
  const code = data && typeof data.error === "string" ? data.error : "";

  if (status >= 200 && status < 300) {
    // 成功响应必须带 ok:true。只看状态码会把运营商劫持页、登录门户、
    // 代理错误页（都会返回 200）当成「已发送」——用户以为发出去了，
    // 实际什么都没有。
    if (!data || data.ok !== true) {
      return {
        ok: false,
        kind: "garbled",
        message: "反馈服务返回了无法识别的内容，可能被网络拦截，可改用 GitHub Issue 反馈",
        remaining: null,
      };
    }
    return { ok: true, kind: "sent", message: "反馈已发送，谢谢", remaining };
  }

  if (status === 429) {
    // kind 由 Worker 给出：
    //   burst    = 兜底池的 10 分钟窗口撞了（本插件仍在 48h 冷却里）
    //   cooldown = 本插件 48h 冷却中，且兜底池也空了
    // 分不清按 cooldown 说——让人等十分钟比让人白等一天更糟。
    const burst = data && data.kind === "burst";
    return {
      ok: false,
      kind: "rate_limited",
      message: burst
        ? "发得太快了，稍等几分钟再试，或改用 GitHub Issue 反馈"
        : "这个插件每 48 小时只能提交 1 条反馈，可稍后再来，或改用 GitHub Issue 反馈",
      // burst 时兜底池其实还有剩；剩余额度由服务端回传，没给才写 0。
      remaining: burst ? remaining : 0,
    };
  }

  if (status === 413) {
    return { ok: false, kind: "invalid", message: "反馈内容太长了，请缩短后重试", remaining };
  }

  if (status === 400) {
    // 400 的几种原因要分开说：empty_text 是用户没写，unknown_plugin 是
    // 版本错位，叫用户去「缩短内容」是把他引到错的方向。
    if (code === "unknown_plugin") {
      return {
        ok: false,
        kind: "invalid",
        message: "中转不认识这个插件版本，请更新插件，或改用 GitHub Issue 反馈",
        remaining,
      };
    }
    if (code === "empty_text") {
      return { ok: false, kind: "invalid", message: "反馈内容是空的，写点内容再发", remaining };
    }
    return { ok: false, kind: "invalid", message: "反馈内容不合要求，请缩短后重试", remaining };
  }

  if (status === 502 || status === 503 || status === 500) {
    return {
      ok: false,
      kind: "http",
      // 502 = 发不出邮件、503 = KV 不可用、500 = 中转内部错误。
      // 三种都是中转那边的事，用户唯一能做的是稍后再试或换 Issue。
      message: "中转暂时不可用，稍后再试，或改用 GitHub Issue 反馈",
      remaining,
    };
  }

  if (status === 0) {
    // 请求根本没拿到响应：和网络错误一样处理，别把 "HTTP 0" 甩给用户。
    return {
      ok: false,
      kind: "network",
      message: "连不上反馈服务，请检查网络或代理，也可改用 GitHub Issue 反馈",
      remaining: null,
    };
  }

  return {
    ok: false,
    kind: "http",
    message: "发送失败（HTTP " + status + "），可改用 GitHub Issue 反馈",
    remaining,
  };
}

/**
 * 额度提示文案。查不到额度时也要给一句话，不能空着。
 *
 * 额度口径是「本插件每 48 小时 1 条 + 每 IP 每天共享兜底 3 条」，所以
 * 要区分三种状态：
 *   - `{offline: true}`：请求失败（网络/代理/中转挂了）。说「额度有限」
 *     会把网络故障说成用户在刷屏，把他引到错误的方向。
 *   - remaining=1：本插件现在能发。
 *   - remaining=0：本插件在 48 小时冷却里；若 fallbackRemaining>0，仍可
 *     借共享兜底发出去，文案要说清，别让用户以为彻底没戏。
 *
 * @param {{remaining?: number, dailyLimit?: number, fallbackRemaining?: number, offline?: boolean}|null} quota
 * @returns {{remaining: number|null, message: string, canRetry?: boolean}}
 */
function describeQuota(quota) {
  if (quota && quota.offline) {
    return { remaining: null, message: "暂时连不上反馈服务，发送时再试", canRetry: true };
  }
  // Number(null) === 0、Number("") === 0：不显式挡掉，脏数据会被读成「0 条」，
  // 界面就说「今天的额度已用完」。先用「是不是数字」把它挡在这一层。
  const raw = quota ? quota.remaining : undefined;
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return { remaining: null, message: "额度有限，请勿刷屏", canRetry: true };
  }
  const remaining = Math.max(0, raw);
  const fallback = quotaCount(quota ? quota.fallbackRemaining : undefined);
  if (remaining > 0) {
    return { remaining, message: "每个插件每两天可提交 1 条反馈", canRetry: false };
  }
  if (fallback !== null && fallback > 0) {
    return {
      remaining: 0,
      message: "本插件额度已用，仍可借共享额度再发 " + fallback + " 条",
      canRetry: false,
    };
  }
  return { remaining: 0, message: "本插件的反馈额度已用完，48 小时后再来", canRetry: true };
}

// ---- ccgui-plugin-shared/feedback-net.mjs ----
/**
 * 反馈渠道的网络层：`send` 发一条反馈，`quota` 查今天还剩几条。
 *
 * 用工厂而不是两个裸函数，是为了让「插件身份」只能从一处来：`pluginId`
 * 同时决定请求体里的 pluginId 和 User-Agent 前缀，不可能出现「体里是 A、
 * UA 里是 B」的错位。宿主版本也只在这里读一次。
 *
 * 这一层只做「发什么、怎么发、回什么」的搬运；文案全部交给
 * describeFeedbackResult / describeQuota，隐私边界由 buildFeedbackPayload
 * 的白名单钉住。
 */

/**
 * 给 promise 加超时。超时抛 `Error("<label> timeout")`，
 * describeFeedbackResult 靠这个字符串识别超时。
 *
 * 名字带 `fbNet` 前缀：库文件会和 main.head.js 拼进同一作用域，
 * 那边已经有一个给工作区登记与解读用的顶层 withTimeout，重名不是覆盖
 * 而是整个模块语法错误（build.mjs 的顶层重名自检会直接拦住）。
 *
 * @template T
 * @param {Promise<T>} promise
 * @param {number} ms
 * @param {string} label
 * @returns {Promise<T>}
 */
function fbNetTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(label + " timeout")), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * 宿主版本。老版本宿主可能没有这一项，取不到就留空——不能因此发不出反馈。
 *
 * @param {object} ctx
 * @returns {string}
 */
function fbNetHostVersion(ctx) {
  try {
    return ctx && ctx.host && typeof ctx.host.appVersion === "string" ? ctx.host.appVersion : "";
  } catch {
    return "";
  }
}

/**
 * 建一整套反馈网络调用。
 *
 * @param {object} ctx 插件上下文（要用 ctx.bridge / ctx.version / ctx.host）
 * @param {{endpoint: string, pluginId: string, timeoutMs?: number}} opts
 *   endpoint 必须与 manifest 的 `network:<host>` 一致，否则宿主会拒。
 * @returns {{send: (text: string) => Promise<object>, quota: () => Promise<object|null>}}
 */
function createFeedbackNet(ctx, opts) {
  const endpoint = String(opts.endpoint || "").replace(/\/+$/, "");
  const pluginId = String(opts.pluginId || "");
  const timeoutMs = Number(opts.timeoutMs) || 15000;
  const userAgent = () => "ccgui-" + pluginId + "/" + ctx.version;

  /**
   * 发一条反馈。返回值就是 describeFeedbackResult 的结果，界面直接渲染。
   *
   * 不做连接层重试：反馈是 POST，重试会把同一条内容发两遍——用户看到
   * 「发送失败」再点一次，比静默重复更可控。
   *
   * @param {string} text
   * @returns {Promise<object>}
   */
  async function send(text) {
    const payload = buildFeedbackPayload({
      text,
      pluginId,
      pluginVersion: ctx.version,
      hostVersion: fbNetHostVersion(ctx),
    });
    try {
      const res = await fbNetTimeout(
        ctx.bridge.invoke("plugin_http_request", {
          method: "POST",
          url: endpoint + "/feedback",
          headers: { "Content-Type": "application/json", "User-Agent": userAgent() },
          body: JSON.stringify(payload),
        }),
        timeoutMs,
        "feedback",
      );
      return describeFeedbackResult({ status: Number(res && res.status) || 0, body: res && res.body });
    } catch (error) {
      return describeFeedbackResult({ error });
    }
  }

  /**
   * 查本插件当前的额度。失败时返回 `{offline: true}`——额度查不到不能挡住
   * 发反馈，但要让界面知道「是连不上」而不是「额度紧张」，两句话说给用户
   * 听的意思完全不同。
   *
   * 必须带 `?pluginId=`：冷却按插件区分，不带的话服务端只能回乐观值。
   *
   * @returns {Promise<{remaining: number, dailyLimit: number, fallbackRemaining?: number}|{offline: true}|null>}
   */
  async function quota() {
    try {
      const res = await fbNetTimeout(
        ctx.bridge.invoke("plugin_http_request", {
          method: "GET",
          url: endpoint + "/quota?pluginId=" + encodeURIComponent(pluginId),
          headers: { "User-Agent": userAgent() },
          body: null,
        }),
        timeoutMs,
        "quota",
      );
      const status = Number(res && res.status) || 0;
      if (!(status >= 200 && status < 300)) return { offline: true };
      const body = res && typeof res.body === "string" ? res.body : "";
      // 劫持页、登录门户都返回 200 + HTML：JSON.parse 会抛，被外层 catch 接住，
      // 与「请求失败」同样按连不上处理——不需要单独再判一次。
      const data = body ? JSON.parse(body) : null;
      // 用 quotaCount 而不是 Number.isFinite(Number(...))：后者把 null/"" 读成 0，
      // 界面会说「额度已用完」。
      const remaining = data ? quotaCount(data.remaining) : null;
      if (remaining === null) return null;
      const fallback = data ? quotaCount(data.fallbackRemaining) : null;
      const out = { remaining, dailyLimit: Number(data.dailyLimit) || 1 };
      if (fallback !== null) out.fallbackRemaining = Math.max(0, fallback);
      return out;
    } catch {
      return { offline: true };
    }
  }

  return { send, quota };
}

// ---- ccgui-plugin-shared/feedback-ui.mjs ----
/**
 * 反馈区的行为层：状态、提交、额度、Issue 链接全在这里，四个插件共用。
 *
 * 为什么分成「行为 + 渲染」两步而不是一个组件：
 * - 每日热点 / 工作志 / 斜杠面板有 CSS 文件，类名各有前缀（gt- / wl- / sp-）；
 * - CLI 安装检测整套 UI 用内联 style，根本没有 CSS 文件。
 *
 * 所以这里只输出「长得一样」的元素树，类名与样式类由调用方传进来；
 * 内联 style 的那个插件可以只用 useFeedbackForm、自己写渲染。
 *
 * 逻辑部分原本在四个插件里各抄一份，而重复的恰好是最容易写错的那几段：
 * sendingRef 挡双击、成功后只清「这次发出去的那段」、额度不能被 null 读成 0。
 * 这些行为现在由 test/feedback-ui.test.mjs 逐个钉住。
 *
 * 依赖 feedback.mjs 的纯函数。内联进 main.js 后两者在同一作用域；
 * 单测里通过这条 import 直接解析。build.mjs 会剥掉这行 import。
 */


/**
 * 反馈区的状态与动作。
 *
 * @param {{useState: Function, useRef: Function, useEffect: Function}} R React 子系统
 *   （插件里是 ctx.react，测试里是假 React 的 api）。
 * @param {object} opts
 * @param {string} opts.repo           Issue 落到哪个仓库（owner/name）。
 * @param {string} opts.pluginName     Issue 标题里的插件中文名。
 * @param {string} opts.pluginVersion  写进请求体与 Issue 的插件版本。
 * @param {string} [opts.hostVersion]  CC GUI 版本，取不到就留空。
 * @param {(text: string) => Promise<object>} opts.send
 * @param {() => Promise<object|null>} opts.quota
 * @returns {object} 状态 + 动作 + `render(h, styleOpts)`
 */
function useFeedbackForm(R, opts) {
  const textState = R.useState("");
  const text = textState[0];
  const setText = textState[1];
  // "" -> "sending" -> "sent"/"error"
  const sendState = R.useState("");
  const sendStatus = sendState[0];
  const setSendStatus = sendState[1];
  const resultState = R.useState(null);
  const result = resultState[0];
  const setResult = resultState[1];
  const quotaState = R.useState(null);
  const quota = quotaState[0];
  const setQuota = quotaState[1];
  // 「只在挂载时查一次额度」的标志。用 ref 而不是 state：它只在 effect
  // 里读写，不该触发重渲染。
  const quotaTried = R.useRef(false);
  // 同步的在途标志。canSend 是渲染时的闭包值，同一 tick 内两次触发都会
  // 读到旧的 sendStatus=""，只在状态里防不住双击。
  const sendingRef = R.useRef(false);

  // 查不到就保持 {canRetry:true}，UI 说明是「连不上」而不是「额度紧张」
  // ——两句话对用户的意思完全不同。
  async function loadQuota() {
    const q = await opts.quota();
    setQuota(q);
    return q;
  }

  R.useEffect(() => {
    if (quotaTried.current) return;
    quotaTried.current = true;
    void loadQuota();
    // 只在挂载时查一次；之后由「重试」按钮或发送结果更新。
  }, []);

  const trimmed = normaliseFeedbackText(text);
  const canSend = trimmed.length > 0 && sendStatus !== "sending";

  const issueUrl = buildIssueUrl({
    repo: opts.repo,
    pluginName: opts.pluginName,
    text: trimmed,
    pluginVersion: opts.pluginVersion,
    hostVersion: opts.hostVersion || "",
  });

  async function submit() {
    // sendingRef 是同步的：同一 tick 内两次触发都会读到 true，挡住双击。
    // sendStatus 要等重渲染才更新，靠它挡不住。
    if (!canSend || sendingRef.current) return;
    sendingRef.current = true;
    const submitted = trimmed;
    setSendStatus("sending");
    setResult(null);

    let r;
    try {
      r = await opts.send(submitted);
    } finally {
      sendingRef.current = false;
    }

    setSendStatus(r.ok ? "sent" : "error");
    setResult(r);
    // 失败时正文原样留着：用户重打一遍比什么都糟。
    if (!r.ok) return;

    // 只清掉「这次发出去的那段」。发送期间用户可能又敲了内容（那几个请求
    // 往返里 textarea 没禁用），直接清空会把他新写的也抹掉。
    setText((cur) => (cur === submitted ? "" : cur));

    // 额度优先用服务端回传的真实值。查额度时失败了也不要紧——成功响应里
    // 带了 remaining，正好顺手把「暂时连不上」纠正过来。没有回传就自减一格。
    setQuota((prev) => nextQuota(prev, r.remaining));
  }

  /** 正文变化。重新输入等于开了一条新反馈，上一条的回执（成功或失败）都该撤掉。 */
  function changeText(value) {
    setText(value);
    if (sendStatus !== "sending") {
      setSendStatus("");
      setResult(null);
    }
  }

  const quotaText = describeQuota(quota);
  const statusText =
    sendStatus === "sending" ? "发送中…" : result ? result.message : "";
  // 成功时正文被清空，按钮会变成不可点的死按钮。若文案还停在「发送反馈」，
  // 用户看到的就是「点了没反应」——回执必须落在按钮自己身上。
  const sendLabel =
    sendStatus === "sending" ? "发送中…" : sendStatus === "sent" ? "已发送" : "发送反馈";

  /**
   * 渲染成元素树。
   *
   * @param {Function} h createElement
   * @param {object} [style]
   * @param {string} [style.prefix]      类名前缀，如 "gt"；产出 `${prefix}-feedback-*`
   * @param {number} [style.rows]        正文框行数
   * @param {string} [style.variant]     "section"（带 section 外壳）或 "bare"
   * @param {object} [style.classes]     各插件的样式类：input / primaryBtn /
   *   secondaryBtn / hint / note / linkBtn。缺省为空。
   */
  function render(h, style) {
    const s = style || {};
    const prefix = s.prefix || "fb";
    const rows = s.rows || 5;
    const c = s.classes || {};
    // 统一样式钩子（行为稳定、可被任何插件套）与各插件自己的样式类
    // （决定长什么样）拼在一起。两者都要，缺了哪一半都不行。
    const cls = (name, extra) => {
      const own = prefix + "-feedback-" + name;
      return extra ? own + " " + extra : own;
    };
    const join = (a, b) => (a && b ? a + " " + b : a || b || "");

    // variant 决定外壳，三选一：
    //   "section" —— 自带标题 + 说明 + 外框卡片（默认）。六个插件的反馈区
    //               曾有「有标题有卡片 / 只有标题 / 两者都没有」三种形态，
    //               用户看到的就是「有些外面有反馈字样和外框，有些没有」。
    //   "bare"    —— 只出控件，外壳由调用方给（力扣套在自己的 settingSection 里）。
    //   不写      —— 同 "bare"，保留旧行为。
    const withShell = s.variant !== "bare";

    const body = [
      h("textarea", {
        className: cls("text", c.input),
        value: text,
        rows: rows,
        maxLength: TEXT_LIMIT,
        placeholder: "描述问题或建议…（最多 " + TEXT_LIMIT + " 字）",
        spellCheck: false,
        "aria-label": "反馈正文",
        onChange: (e) => changeText(e.target.value),
      }),
      h(
        "div",
        { className: cls("row") },
        h("span", { className: cls("count", c.hint) }, text.length + " / " + TEXT_LIMIT),
        h(
          "span",
          { className: cls("quota", c.hint) },
          quotaText.message,
          // 额度查不到 / 用完了都给一条重试路径，否则用户只能重开设置页。
          quotaText.canRetry
            ? h(
                "button",
                {
                  type: "button",
                  className: cls("quota-retry", c.linkBtn),
                  disabled: sendStatus === "sending",
                  onClick: () => void loadQuota(),
                },
                "重试",
              )
            : null,
        ),
      ),
      h(
        "div",
        { className: cls("actions") },
        h(
          "a",
          {
            className: join(
              cls("issue", c.secondaryBtn),
              // 正文为空时 Issue 链接仍可点，但看起来不该和「能发」时一样重。
              // 判断口径必须与 canSend 一致，所以这里用同一个 trimmed，
              // 不能让调用方自己再算一遍（那样两边迟早漂开）。
              trimmed ? "" : c.muted || "",
            ),
            href: issueUrl,
            target: "_blank",
            rel: "noreferrer noopener",
            title: "在浏览器里打开预填好的 Issue 页面",
          },
          "通过 GitHub 提 Issue",
        ),
        h(
          "button",
          {
            type: "button",
            className: cls("send", c.primaryBtn) + (sendStatus === "sent" ? " " + cls("sent") : ""),
            disabled: !canSend,
            onClick: () => void submit(),
          },
          sendLabel,
        ),
      ),
      statusText
        ? h(
            "p",
            {
              className:
                cls("status", c.note) +
                (sendStatus === "sent" ? " is-ok" : "") +
                (sendStatus === "error" ? " is-bad" : ""),
              role: "status",
              "aria-live": "polite",
            },
            statusText,
          )
        : null,
      h(
        "p",
        { className: c.hint || "" },
        "发送的内容只有这段文字、插件版本与 CC GUI 版本。不含会话、代码或本机路径。",
      ),
    ].filter(Boolean);

    if (withShell) {
      // 类名统一走 `prefix-feedback-*`：外壳也是共用视觉层的一部分，
      // 不能再让各插件用 `xx-section` 自己拼一套（wc 的 .wc-section-panel
      // 就是这么来的——类名写了、CSS 从没写，于是没有外框）。
      //
      // 外面这层 wrap 只做一件事：声明容器。反馈区的折叠断点是
      // `@container (max-width: 720px)`，而容器查询只对**容器内部的后代**生效——
      // sp / wc / cli 的页面根元素没有 container-type，它们的反馈区就永远
      // 不会折叠（截图里能看到前三格已经单列、后三格还是双列）。
      // 把容器就近放，六个插件折叠的时机就一致了，也不去动插件全局布局
      // （给页面根加 container-type 会改掉 fixed 定位的包含块）。
      return h(
        "div",
        { className: prefix + "-feedback-wrap" },
        h(
          "section",
          { className: prefix + "-feedback-section" + (c.section ? " " + c.section : "") },
          h(
            "div",
            { className: prefix + "-feedback-label" },
            h("h2", null, s.title || "反馈"),
            h("p", null, s.description || "遇到问题或想提建议，两种方式任选其一。"),
          ),
          h(
            "div",
            { className: prefix + "-feedback-panel" + (c.panel ? " " + c.panel : "") },
            body,
          ),
        ),
      );
    }
    return h("div", { className: prefix + "-feedback" }, body);
  }

  return {
    text,
    setText: changeText,
    sendStatus,
    result,
    quota,
    quotaText,
    canSend,
    submit,
    retryQuota: loadQuota,
    issueUrl,
    statusText,
    sendLabel,
    render,
  };
}

// ---- ccgui-plugin-shared/feedback-style.mjs ----
/**
 * 反馈区的**视觉层**——与 feedback-ui 的行为层配对，六个插件共用。
 *
 * 为什么必须有这一份：
 * feedback-ui 只统一了「结构和行为」，样式一直由各插件手抄。结果是同一个
 * 反馈区在六个插件里有六套外观：按钮高度 26 / 30 / 32 / 34 / 36px，
 * hover 有的有有的没有，输入框圆角 6 / 7 / 9px。用户抽查三个插件就能看出
 * 「不是一套东西」，而这恰恰是设置页最后一眼看到的地方。
 *
 * 更糟的是 cli-install-audit：它整套 UI 用内联 style，而**内联 style 写不出
 * `:hover` / `:focus`**，所以那个插件的反馈按钮移上去毫无反应——交互也不一样。
 *
 * 和 Dropdown 那次是同一个病：五份手抄 → 抽进共用包。这里也照做，
 * 只不过抽的是 CSS 文本而不是组件：各插件的 token 命名不同（--gt-* / --wl-*
 * / --lc-*），色值继续由调用方通过 vars 传进来，结构、尺寸、交互一律由本库定。
 *
 * ## 统一的基准（从每日热点的参照实现取值）
 *
 * | 项 | 值 | 说明 |
 * |---|---|---|
 * | 控件高 | 32px | 原来 26/30/32/34/36 五种，取中位数；wc 正好是这个 |
 * | 圆角 | 7px | 与各插件的按钮/输入框一致 |
 * | 字号 | 13px | 12px 在高分屏上偏小，13px 是三个插件的既有值 |
 * | 输入框最小高 | 96px | 五行正文的舒适高度 |
 * | 焦点环 | `outline: 2px` 内缩 1px | 与各插件既有写法一致 |
 *
 * ## 为什么 vars 一律带中性兜底
 *
 * 早先有插件写 `var(--color-background-primary-default, #232326)`，兜底是
 * **深色**，浅色主题下就成一块黑底。这里所有色值都由调用方传入；
 * 传空则退到 `currentColor` / `rgba(127,127,127,...)` 这类**与主题无关**的中性值，
 * 在深浅两色下都不会突兀。
 */

/** 反馈区产出的类名后缀。行为层加类名、校验层查 CSS，都以这一份为准。 */
const FEEDBACK_CLASS_SUFFIXES = Object.freeze([
  // 外壳：标题 + 说明 + 卡片。各插件曾有三种形态（有标题有卡片 / 有标题无卡片 /
  // 两者都没有），用户看到的就是「有些外面有反馈字样和外框，有些没有」。
  "section",
  "label",
  "panel",
  // 只有外壳才有的容器层：给 @container 提供就近的包含块（理由见 feedbackCss）。
  "wrap",
  "text",
  "row",
  "count",
  "quota",
  "quota-retry",
  "actions",
  "issue",
  "send",
  "sent",
  "status",
]);

/**
 * 深色主题下的卡片底色覆盖。
 *
 * 三路适配与开发指南 §5.8 一致：`.dark` 由宿主切换类名、
 * `html.dark` 兼容类名挂在 <html> 上的情况、`prefers-color-scheme`
 * 覆盖系统级深色但宿主没有显式类名的情况。
 *
 * 只覆盖卡片底色，不覆盖别处——"跟随宿主"的插件其余部分仍用宿主的色，
 * 这里只把它缺的那一层补上。
 */
function cardDarkRule(v, selector) {
  return `/* 深色主题：卡片底色单独给一个值，否则透明页面上会露出一块白板。 */
.dark ${selector}, html.dark ${selector} { background: ${v.cardDark}; }
@media (prefers-color-scheme: dark) {
  ${selector} { background: ${v.cardDark}; }
}`;
}

/** 中性兜底值：不依赖主题，深浅两色下都成立。 */
function neutralVars() {
  return {
    border: "rgba(127,127,127,.3)",
    surface: "transparent",
    // card 是外壳卡片的底色。与 surface 分开：输入框常要和卡片同底（透明），
    // 但卡片本身必须有底色，否则外框里透出页面底色，看起来像没有外框。
    card: "#ffffff",
    raised: "rgba(127,127,127,.08)",
    text: "inherit",
    muted: "rgba(127,127,127,.85)",
    accent: "#4c8dff",
    ok: "#37b24d",
    bad: "#e03131",
    radius: "7px",
    // 分节几何。默认值与 settingsCss() 的骨架**必须一致**——反馈区外壳就是
    // 设置页分节的复制品，两者数值一分叉就会出现「反馈卡片比上下几节宽/窄」。
    // 这组默认值在 test 里有交叉校验，改一处不改另一处会红。
    labelWidth: "260px",
    sectionPadding: "26px 0",
    sectionGap: "32px",
    panelGap: "18px",
    panelPadding: "18px",
    cardRadius: "12px",
    // 折叠成单列的宽度阈值。与设置页其余分节保持一致；
    // 各插件若自己的分节用别的值（wl 是 760），可以传自己的。
    breakpoint: "720px",
  };
}

/**
 * 生成一整套反馈区 CSS。
 *
 * @param {string} prefix 类名前缀，与 `form.render(h, { prefix })` 保持一致
 * @param {object} [vars] 各插件把自己的 token 映射进来；缺省走中性值
 * @param {string} [vars.border] 边框色
 * @param {string} [vars.surface] 控件底色（输入框、次要按钮）
 * @param {string} [vars.card] 外壳卡片底色。和 surface 分开：输入框常与卡片同底，
 *   但卡片自己必须有底色，否则外框里透出页面底色，看着就像没有外框。
 * @param {string} [vars.raised] hover 底色
 * @param {string} [vars.text] 正文色
 * @param {string} [vars.muted] 次要文字色
 * @param {string} [vars.accent] 强调色（焦点环、重试链接）
 * @param {string} [vars.ok] 成功色
 * @param {string} [vars.bad] 失败色
 * @param {string} [vars.radius] 圆角
 * @param {string} [vars.scope] 选择器前缀，如 `.gt-settings `；默认空
 * @param {string} [vars.labelWidth] 左侧标签栏宽度，默认 `260px`
 * @param {string} [vars.sectionPadding] 分节上下内边距，默认 `26px 0`
 * @param {string} [vars.sectionGap] 左右两栏间距，默认 `32px`
 * @param {string} [vars.panelGap] 卡片内元素间距，默认 `18px`
 * @param {string} [vars.panelPadding] 卡片内边距，默认 `18px`
 * @param {string} [vars.cardRadius] 卡片圆角，默认 `12px`
 * @param {string} [vars.cardDark] 深色主题下的卡片底色。给了它就会额外产出
 *   `.dark` / `html.dark` 两条覆盖规则（与开发指南 §5.8 的三路适配一致）。
 *   给"跟随宿主"的插件用：它们整页是透明的，卡片必须自己深浅各给一个值，
 *   否则深色宿主下会变成一块白板。
 * @param {string} [vars.breakpoint] 折成单列的宽度阈值，默认 `720px`
 * @returns {string} 可直接拼进注入 CSS 的文本
 */
function feedbackCss(prefix, vars) {
  const v = Object.assign(neutralVars(), vars || {});
  // 作用域可选：leetcode 这类整页样式会写 `.lc-settings .lc-feedback-text`
  // 避免影响同页其它区域；cli 这种全局注入则不需要。
  const s = prefix + "-feedback";
  const scope = v.scope ? v.scope.trim() + " " : "";
  const c = (name) => scope + "." + s + "-" + name;
  // 外壳：`.xx-feedback-section` 是网格容器，label 在左、panel 在右。
  // 这两个不挂 scope —— 它们本身就是分节容器，再嵌一层没有意义。
  const sc = "." + s + "-section";

  return `
/* ---------- 反馈区外壳 ----------
 * 与设置页其余分节同一套：260px 左标签、右侧卡片、顶部 1px 分隔线。
 * 这套结构原来是各插件手写的（gt/wl/lc 有，wc/sp/cli 没有），
 * 结果同一个「反馈」区块在不同插件里有的带标题和外框、有的一整片裸的。 */
${c("wrap")} { container-type: inline-size; }
${sc} {
  display: grid; grid-template-columns: ${v.labelWidth} minmax(0, 1fr); gap: ${v.sectionGap};
  padding: ${v.sectionPadding}; margin: 0; border-top: 1px solid ${v.border};
}
/* 与设置页其余分节同一条豁免：分节排在第一时不要顶部分隔线。 */
${sc}:first-of-type { border-top: 0; padding-top: 8px; }
${c("label")} { min-width: 0; }
${c("label")} h2 { margin: 0; font-size: 16px; font-weight: 600; line-height: 1.4; color: ${v.text}; }
${c("label")} p { margin: 6px 0 0; font-size: 13px; line-height: 1.55; color: ${v.muted}; }
${c("panel")} {
  display: flex; flex-direction: column; gap: ${v.panelGap};
  background: ${v.card}; border: 1px solid ${v.border};
  border-radius: ${v.cardRadius}; padding: ${v.panelPadding}; box-sizing: border-box;
}
${v.cardDark ? cardDarkRule(v, c("panel")) : ""}
/* 窄屏收成一列：260px 标签栏在设计宽度以下会把输入框挤成一条最小高度都撑不住。
 *
 * 媒体查询和容器查询各写一条，原因是宿主把插件塞进的不一定是整窗：
 *   - 设置页根元素带 container-type 的插件（gt / wl / lc）按**容器**宽度折叠，
 *     和页面里其余分节同一条断点，不会出现「上面那一节已经单列、反馈区还双列」；
 *   - 没带容器查询的插件（sp / wc / cli）退到按**视口**折叠。
 * 两条同时存在时谁窄谁生效，语义就是「任一维度不够宽就折」。
 *
 * 阈值取 720：gt / lc 的分节规则就是 720，工作志是 760（略宽一点，无妨）。 */
@media (max-width: ${v.breakpoint}) {
  ${sc} { grid-template-columns: minmax(0, 1fr); gap: 14px; padding: 20px 0; }
}
@container (max-width: ${v.breakpoint}) {
  ${sc} { grid-template-columns: minmax(0, 1fr); gap: 14px; padding: 20px 0; }
}
/* ---------- 反馈区控件 ----------
 * 六个插件共用这一套：尺寸、圆角、hover、焦点环全部一致。
 * 色值由调用方传入，这里只管结构与交互。 */
${c("text")} {
  width: 100%; min-height: 96px; box-sizing: border-box; resize: vertical;
  padding: 9px 12px; font: inherit; font-size: 13px; line-height: 1.6;
  border: 1px solid ${v.border}; border-radius: ${v.radius};
  background: ${v.surface}; color: ${v.text};
  transition: border-color 120ms ease;
}
${c("text")}::placeholder { color: ${v.muted}; }
${c("text")}:hover:not(:disabled) { border-color: ${v.accent}; }
${c("text")}:focus { outline: 2px solid ${v.accent}; outline-offset: -1px; }
${c("text")}:disabled { opacity: .55; cursor: not-allowed; }

${c("row")} {
  display: flex; align-items: baseline; justify-content: space-between;
  gap: 12px; margin-top: 6px; font-size: 12px; color: ${v.muted};
}
${c("count")} { font-variant-numeric: tabular-nums; flex: none; }
/* 额度用完时这句要能读懂，不要靠颜色区分——颜色在深浅色里不一致。 */
${c("quota")} { text-align: right; }

/* 额度区的「重试」：长得像链接但仍是按钮，键盘可达。 */
${c("quota-retry")} {
  margin-left: 6px; padding: 0; border: 0; background: none;
  font: inherit; font-size: 12px; color: ${v.accent};
  text-decoration: underline; text-underline-offset: 2px; cursor: pointer;
}
${c("quota-retry")}:hover:not(:disabled) { opacity: .8; }
${c("quota-retry")}:disabled { opacity: .5; cursor: not-allowed; }
${c("quota-retry")}:focus-visible { outline: 2px solid ${v.accent}; outline-offset: 2px; }

${c("actions")} { display: flex; align-items: center; gap: 8px; margin-top: 10px; flex-wrap: wrap; }

/* <a> 当按钮用没有 <button> 的默认盒模型，补上同样的外观，
 * 否则两个按钮在基线上对不齐。 */
${c("issue")} {
  display: inline-flex; align-items: center; justify-content: center;
  height: 32px; box-sizing: border-box; padding: 0 14px;
  border: 1px solid ${v.border}; border-radius: ${v.radius};
  background: ${v.surface}; color: ${v.text};
  font: inherit; font-size: 13px; line-height: 1; text-decoration: none;
  cursor: pointer; transition: background-color 120ms ease, border-color 120ms ease;
}
${c("issue")}:hover { background: ${v.raised}; border-color: ${v.accent}; }
${c("issue")}:focus-visible { outline: 2px solid ${v.accent}; outline-offset: 2px; }

${c("send")} {
  display: inline-flex; align-items: center; justify-content: center;
  height: 32px; box-sizing: border-box; padding: 0 14px;
  border: 1px solid ${v.accent}; border-radius: ${v.radius};
  background: ${v.accent}; color: #fff;
  font: inherit; font-size: 13px; font-weight: 600; line-height: 1; cursor: pointer;
  transition: opacity 120ms ease, background-color 120ms ease;
}
${c("send")}:hover:not(:disabled) { opacity: .88; }
${c("send")}:active:not(:disabled) { opacity: .78; }
${c("send")}:focus-visible { outline: 2px solid ${v.accent}; outline-offset: 2px; }
${c("send")}:disabled { opacity: .45; cursor: not-allowed; }

/* 成功回执：按钮从「主操作」变成「已完成」——保留描边而不是整块变绿，
 * 免得和「发送中」的忙碌态混淆；文字本身已改成「已发送」。
 * opacity:1 是必须的——:disabled 的 .45 会把它又糊成灰色，等于没改。 */
${c("sent")} {
  border-color: ${v.ok}; background: transparent; color: ${v.ok};
  opacity: 1; cursor: default;
}
${c("sent")}:hover:not(:disabled) { opacity: 1; background: transparent; }

${c("status")} { margin: 10px 0 0; font-size: 13px; line-height: 1.55; }
${c("status")}.is-ok { color: ${v.ok}; font-weight: 500; }
${c("status")}.is-bad { color: ${v.bad}; }
`.trim();
}

// ---- ccgui-plugin-shared/markdown-style.mjs ----
/**
 * Markdown 的**视觉层**——与 markdown-view 的结构层配对。
 *
 * 起因：`renderMarkdown()` 早在共用包里，类名 `${prefix}-md-*` 也统一了，
 * 但 CSS 一直由各插件手抄。到 2026-11-29 已经漂开：
 *
 * | | 每日热点 | 工作区配置 | 力扣 |
 * |---|---|---|---|
 * | h1 / h2 | 18 / 16.5px | 16 / 14px | 14px（只到 h3） |
 * | h4~h6 | 有 | 有 | **没有规则** |
 * | 表格 | 下边框 + 斑马纹 | 全边框 | **没有规则** |
 * | pre | 带边框 | 无边框 | 无边框 |
 * | blockquote / hr | 有 | 有 | **没有规则** |
 *
 * 同一份 `renderMarkdown` 产出的内容，在三个插件里字号、表格、引用块全不一样。
 * 和 feedback 第一轮「行为统一了、外观各抄一份」是同一个病，只是这次更隐蔽：
 * 结构层早就统一了，所以没人怀疑外观层。
 *
 * ## 为什么正文基准取 13px
 *
 * 三个插件的取值是 12 / 12.5 / 13。取 13：高分屏上 12px 偏小，
 * 且这张表最终是**报告正文**，不是辅助信息。需要更紧凑的调用方传 `fontSize`。
 *
 * ## 为什么表格用「横线 + 斑马纹」而不是全边框
 *
 * 全边框在窄面板里格子挤成一团（工作区配置就是）。横线加浅底在 400px
 * 宽度下仍然可读，而且和列表行是同一种节奏。
 */

/** Markdown 视觉层产出的类名后缀（`${prefix}-md-` 之后的部分）。 */
const MARKDOWN_CLASS_SUFFIXES = Object.freeze([
  "h1", "h2", "h3", "h4", "h5", "h6",
  "p", "list", "quote", "hr", "code", "pre", "table-wrap", "table",
]);

/** 中性兜底值：与 feedback-style 同一套语义，不依赖主题。 */
function neutralMarkdownVars() {
  return {
    border: "rgba(127,127,127,.3)",
    raised: "rgba(127,127,127,.08)",
    text: "inherit",
    muted: "rgba(127,127,127,.85)",
    accent: "#4c8dff",
    fontSize: "13px",
    // 等宽字体。三个插件的写法略有出入（有的带 Menlo，有的带 Liberation Mono），
    // 取并集——反正都是系统已有的，找不到就退到 monospace。
    mono:
      'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace',
  };
}

/**
 * 生成一整套 Markdown 样式。
 *
 * @param {string} prefix 与 `renderMarkdown(h, text, { prefix })` 保持一致
 * @param {object} [vars]
 * @param {string} [vars.border] 分隔线 / 表格线 / 引用条色
 * @param {string} [vars.raised] 行内代码 / 代码块 / 表头底色
 * @param {string} [vars.text] 正文色
 * @param {string} [vars.muted] 引用块文字色
 * @param {string} [vars.accent] 链接色
 * @param {string} [vars.fontSize] 正文字号，默认 13px
 * @param {string} [vars.mono] 等宽字体栈
 * @returns {string}
 */
function markdownCss(prefix, vars) {
  const v = Object.assign(neutralMarkdownVars(), vars || {});
  const c = (name) => "." + prefix + "-md-" + name;
  const fs = v.fontSize;

  return `
/* ---------- Markdown 正文 ----------
 * 字号基准：${fs}。各标题按同一比例缩放，别单独调某一个。 */
${c("p")} { margin: 0 0 10px; }
${c("p")}:last-child { margin-bottom: 0; }
${c("h1")}, ${c("h2")}, ${c("h3")}, ${c("h4")}, ${c("h5")}, ${c("h6")} {
  margin: 18px 0 8px; font-weight: 600; line-height: 1.35; color: ${v.text};
}
${c("h1")}:first-child, ${c("h2")}:first-child, ${c("h3")}:first-child { margin-top: 0; }
${c("h1")} { font-size: calc(${fs} + 5px); }
${c("h2")} { font-size: calc(${fs} + 3px); }
${c("h3")} { font-size: calc(${fs} + 1px); }
${c("h4")}, ${c("h5")}, ${c("h6")} { font-size: ${fs}; }

/* 列表：解析器在缩进变化时重开一个列表，层级靠行内 marginLeft 表达，
 * 所以这里只要「不重复给 padding」——给了会和行内缩进叠加。 */
${c("list")} { margin: 0 0 10px; padding-left: 20px; display: flex; flex-direction: column; gap: 4px; }
${c("list")} ${c("list")} { margin: 4px 0 0; }

${c("quote")} {
  margin: 0 0 10px; padding: 2px 0 2px 10px;
  border-left: 2px solid ${v.border}; color: ${v.muted};
}
${c("hr")} { margin: 14px 0; border: 0; border-top: 1px solid ${v.border}; }

${c("code")} {
  padding: 1px 5px; border-radius: 4px; background: ${v.raised};
  font-family: ${v.mono}; font-size: calc(${fs} - 1px);
}
${c("pre")} {
  margin: 0 0 10px; padding: 10px 12px; border-radius: 8px;
  background: ${v.raised}; border: 1px solid ${v.border}; overflow-x: auto;
}
${c("pre")} code {
  font-family: ${v.mono}; font-size: calc(${fs} - 1px); line-height: 1.6; white-space: pre;
}

/* 表格：横线 + 斑马纹，不用全边框——窄面板里全边框会把格子挤成一团。 */
${c("table-wrap")} {
  margin: 0 0 10px; overflow-x: auto;
  border: 1px solid ${v.border}; border-radius: 8px;
}
${c("table")} {
  width: 100%; min-width: 420px; border-collapse: collapse;
  font-size: calc(${fs} - .5px); line-height: 1.55;
}
${c("table")} th, ${c("table")} td {
  padding: 7px 10px; text-align: left; vertical-align: top;
  border-bottom: 1px solid ${v.border}; word-break: break-word;
}
${c("table")} th { background: ${v.raised}; font-weight: 600; white-space: nowrap; }
${c("table")} tbody tr:last-child td { border-bottom: 0; }
${c("table")} tbody tr:nth-child(even) td { background: ${v.raised}; }

/* 链接：正文里的链接必须是强调色，否则和普通文字分不出来。 */
${c("p")} a, ${c("list")} a, ${c("quote")} a, ${c("table")} a { color: ${v.accent}; }
`.trim();
}

// ---- ccgui-plugin-shared/toast-style.mjs ----
/**
 * 操作反馈提示（Toast）的视觉层。
 *
 * 六个插件里有四个各写一套：
 *
 * | 插件 | 形态 | 盒模型 |
 * |---|---|---|
 * | 工作志 | 单个提示，固定在**视口**底部居中 | `position: fixed` |
 * | 工作区配置 | 提示栈，贴在**面板**底部 | `position: absolute` |
 * | 力扣 | 提示栈，贴在**面板**底部 | `position: absolute` |
 * | 斜杠命令 | 行内小标签 | 不是同一个组件，不在本层 |
 *
 * 前三种的「盒子」部分（内边距、圆角、字号、边框、ok/err 两态）完全重复，
 * 只有定位方式不同。本层把这两件事拆开：
 *
 *   - `.xx-toast`                容器（纵向排列、间距）
 *   - `.xx-toast--fixed`         定位：视口底部居中（工作志）
 *   - `.xx-toast--panel`         定位：贴在父容器底部（工作区配置 / 力扣）
 *   - `.xx-toast-line`           提示条本体
 *   - `.xx-toast-line--ok/--err` 两种状态
 *
 * ## 一处必须修的隐患
 *
 * 工作区配置原来的写法是：
 *
 * ```css
 * background: var(--color-background-primary-default, #232326);
 * ```
 *
 * 兜底值是 `#232326`——**深色**。宿主没提供这个 token 时，浅色主题下就是
 * 一块黑底黑字。这和 dropdown 那次是同一个坑（见开发指南 §5.8）。
 * 本层的兜底一律是中性值，深色主题由 `darkSurface` 显式给。
 */

/** Toast 视觉层产出的类名后缀。 */
const TOAST_CLASS_SUFFIXES = Object.freeze([
  "toast",
  "toast--fixed",
  "toast--panel",
  "toast-line",
  "toast-line--ok",
  "toast-line--err",
]);

/** 中性兜底值：不依赖主题。 */
function neutralToastVars() {
  return {
    border: "rgba(127,127,127,.3)",
    surface: "#ffffff",
    text: "inherit",
    muted: "rgba(127,127,127,.85)",
    ok: "#2f9e44",
    bad: "#d9534f",
    // 两态描边。默认取正文边框色，调用方有更精确的值再传。
    okBorder: "rgba(47,158,68,.35)",
    badBorder: "rgba(217,83,79,.35)",
    radius: "8px",
    fontSize: "13px",
    // 面板内定位的内缩。力扣 / 工作区配置都是 12px。
    inset: "12px",
    // 视口底部定位的离底距离。
    bottom: "24px",
    // 视口定位的最大宽度（超出就换行，不撑满整窗）。
    maxWidth: "440px",
    zIndex: "10",
    // 深色主题下的提示条底色。给了才产出三路覆盖。
    darkSurface: "",
    // 类名映射。默认是 BEM 风格；插件沿用老类名时传进来。
    names: null,
  };
}

/** 深色主题下提示条底色的三路覆盖，与 feedback-style 的 cardDark 同构。 */
function darkSurfaceRule(v, selector) {
  return `/* 深色主题：提示条底色单独给一个值，否则深色宿主下是一块白板。
 * 三路与开发指南 §5.8 一致：宿主切 .dark / 类名挂在 <html> / 只有系统偏好。 */
.dark ${selector}, html.dark ${selector} { background: ${v.darkSurface}; }
@media (prefers-color-scheme: dark) {
  ${selector} { background: ${v.darkSurface}; }
}`;
}

/**
 * 生成 Toast CSS。
 *
 * @param {string} prefix 类名前缀
 * @param {object} [vars]
 * @param {string} [vars.border] 提示条边框色
 * @param {string} [vars.surface] 提示条底色（浅色），默认 #ffffff
 * @param {string} [vars.darkSurface] 提示条底色（深色）。给定后才产出深色覆盖。
 * @param {string} [vars.text] 正文色
 * @param {string} [vars.ok] 成功色
 * @param {string} [vars.bad] 失败色
 * @param {string} [vars.okBorder] 成功态描边色
 * @param {string} [vars.badBorder] 失败态描边色
 * @param {string} [vars.radius] 圆角，默认 8px
 * @param {string} [vars.fontSize] 字号，默认 13px
 * @param {string} [vars.inset] 面板内定位的内缩，默认 12px
 * @param {string} [vars.bottom] 视口定位的离底距离，默认 24px
 * @param {string} [vars.maxWidth] 视口定位的最大宽度，默认 440px
 * @param {string} [vars.zIndex] 层级，默认 10
 * @param {object} [vars.names] 类名映射（不带点），缺项走默认 `xx-toast*`
 * @returns {string}
 */
function toastCss(prefix, vars) {
  const v = Object.assign(neutralToastVars(), vars || {});
  // 类名映射。默认产出 BEM 风格（`.xx-toast` / `.xx-toast--fixed` /
  // `.xx-toast-line` / `.xx-toast-line--ok`）；插件若已有现成类名
  // （wc / lc 的两态是 `.wc-toast-ok` 而不是 `.wc-toast-line--ok`），
  // 传进来即可复用规则、不必改 DOM。
  const names = Object.assign(
    {
      base: prefix + "-toast",
      fixed: prefix + "-toast--fixed",
      panel: prefix + "-toast--panel",
      line: prefix + "-toast-line",
      ok: prefix + "-toast-line--ok",
      err: prefix + "-toast-line--err",
    },
    v.names || {},
  );
  const dot = (name) => "." + name;
  const keyframes = prefix + "-toast-in";

  return `
/* ---------- 操作反馈 ---------- */
${dot(names.base)} { display: flex; flex-direction: column; gap: 6px; pointer-events: none; }

/* 贴在父容器底部：面板内的操作（刷新、保存、复制）用它。 */
${dot(names.panel)} {
  position: absolute; left: ${v.inset}; right: ${v.inset}; bottom: ${v.inset};
  z-index: ${v.zIndex};
}

/* 固定在视口底部居中：页面级操作，滚到哪都看得见。 */
${dot(names.fixed)} {
  position: fixed; left: 50%; bottom: ${v.bottom}; transform: translateX(-50%);
  z-index: ${v.zIndex}; width: max-content;
  max-width: min(${v.maxWidth}, calc(100vw - 32px));
  box-sizing: border-box;
  animation: ${keyframes} .16s ease;
}
@keyframes ${keyframes} {
  from { opacity: 0; transform: translate(-50%, 6px); }
  to { opacity: 1; transform: translate(-50%, 0); }
}
@media (prefers-reduced-motion: reduce) {
  ${dot(names.fixed)} { animation: none; }
}

/* 提示条本体。底色必须不透明：半透明会叠在下面的列表文字上，读不清。 */
${dot(names.line)} {
  padding: 9px 12px; border-radius: ${v.radius};
  font-size: ${v.fontSize}; line-height: 1.45;
  border: 1px solid ${v.border};
  background: ${v.surface}; color: ${v.text};
}
${v.darkSurface ? darkSurfaceRule(v, dot(names.line)) : ""}

/* 两态用文字色 + 描边表达，不整块染色——和反馈区的成功回执同一套克制。
 * 描边色由调用方传 okBorder / badBorder，不用 color-mix：
 * 那需要给每个色值再套一层 alpha，而调用方手里本来就有 rgba。 */
${dot(names.ok)} { color: ${v.ok}; border-color: ${v.okBorder}; }
${dot(names.err)} { color: ${v.bad}; border-color: ${v.badBorder}; }
`.trim();
}

// ---- ccgui-plugin-shared/markdown.mjs ----
/**
 * 解读正文用的 Markdown 子集解析。纯函数，输出的是「节点描述」而不是
 * HTML —— 渲染端自己把它们变成元素，避免把模型的输出当 HTML 执行。
 *
 * 覆盖模型最常写的那几种：标题、段落、有序/无序列表（含缩进层级）、
 * GFM 表格、代码块、行内代码、粗体、斜体、删除线、链接、引用、分隔线。
 *
 * 流式输入的容错是硬要求：解读是一个字一个字推过来的，任何时刻都可能停在
 * `**粗`、`| a | b`（分隔行还没来）、``` 未闭合这种半截状态。所以：
 * - 未闭合的行内标记按原文输出，不吞字符；
 * - 未闭合的代码块一直吃到末尾；
 * - 没有分隔行的表格行当普通段落。
 */

/** 行内标记。顺序即优先级：`**` 必须先于 `*`，否则粗体会被切成两个斜体。
 * 这里存的是不带 g 的「模板」：带 g 的正则 lastIndex 是实例状态，而 parseInline
 * 会递归，内层一重置就会把外层循环卡在原地。每次调用自己造实例。 */
const INLINE_RE = /(\*\*[^*\n]+\*\*|__[^_\n]+__|`[^`\n]+`|~~[^~\n]+~~|\[[^\]\n]+\]\([^)\s]+\)|\*[^*\n]+\*)/;

/** 链接只放行 http(s)。其他协议（javascript:、file:）一律降级成文字。
 * 名字带 md 前缀：这个文件会被内联进 main.js 顶层作用域，和插件里的
 * safeHref（给仓库链接用）重名就会直接语法错误。 */
function safeMdHref(href) {
  return /^https?:\/\//i.test(href) ? href : "";
}

/**
 * 把一行切成行内节点。
 *
 * 强调类标记（strong/em/del）的内容会递归解析：模型很爱写
 * `**\`owner/repo\`**` 这种「粗体包代码」，不递归的话反引号会原样显示出来。
 * 强调标记本身不嵌套（`*a **b** c*` 会先命中内层的 `**b**`），这是有意的
 * 简化：解读正文里几乎不会出现，换来的是流式输入下不会卡死。递归只往
 * 「非强调」的行内标记里走，层数限死 2 层。
 *
 * 正则每次调用都要新造实例：带 g 的正则 lastIndex 是实例状态，递归共用一个
 * 就会被内层重置，外层 exec 原地打转。
 *
 * @param {string} text
 * @param {number} [depth]
 * @returns {Array<{t: string, v: string, href?: string, children?: Array<object>}>}
 */
function parseInline(text, depth = 0) {
  const src = String(text == null ? "" : text);
  const out = [];
  let last = 0;
  let m;
  // 递归解析强调内容时不能和外层共用同一个带 g 的正则实例。
  const re = new RegExp(INLINE_RE.source, "g");
  while ((m = re.exec(src))) {
    if (m.index > last) out.push({ t: "text", v: src.slice(last, m.index) });
    const tok = m[0];
    const wrap = (t) => {
      const inner = tok.slice(t === "em" ? 1 : 2, t === "em" ? -1 : -2);
      const node = { t: t, v: inner };
      if (depth < 2) node.children = parseInline(inner, depth + 1);
      return node;
    };
    if (tok.startsWith("**")) {
      out.push(wrap("strong"));
    } else if (tok.startsWith("__")) {
      out.push(wrap("strong"));
    } else if (tok.startsWith("`")) {
      out.push({ t: "code", v: tok.slice(1, -1) });
    } else if (tok.startsWith("~~")) {
      out.push(wrap("del"));
    } else if (tok.startsWith("[")) {
      const link = /^\[([^\]\n]+)\]\(([^)\s]+)\)$/.exec(tok);
      const href = link ? safeMdHref(link[2]) : "";
      if (link && href) out.push({ t: "link", v: link[1], href: href });
      else out.push({ t: "text", v: tok });
    } else {
      out.push(wrap("em"));
    }
    last = m.index + tok.length;
  }
  if (last < src.length) out.push({ t: "text", v: src.slice(last) });
  return out;
}

/* ---- 表格与列表的识别 ---- */

const FENCE_RE = /^\s*(```|~~~)\s*([^\s`]*)\s*$/;
const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.*)$/;
const HR_RE = /^\s{0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/;
const QUOTE_RE = /^\s{0,3}>\s?(.*)$/;
const UL_RE = /^(\s*)[-*+]\s+(.*)$/;
const OL_RE = /^(\s*)\d+[.)]\s+(.*)$/;
const TABLE_DIV_RE = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;

function hasPipe(line) {
  return String(line || "").indexOf("|") >= 0;
}

/** 表头行 + `|---|` 分隔行；只有表头行时不算表格。 */
function isTableStart(lines, i) {
  return i + 1 < lines.length && hasPipe(lines[i]) && hasPipe(lines[i + 1]) && TABLE_DIV_RE.test(lines[i + 1]);
}

function splitRow(raw) {
  let s = String(raw || "").trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|")) s = s.slice(0, -1);
  // 手写扫描而不是 split(/(?<!\\)\|/)：lookbehind 在老版本 Chromium 上不支持，
  // 宿主的内置内核版本不在我们控制范围内。`\|` 是单元格内的转义竖线。
  const cells = [];
  let buf = "";
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === "\\" && s[i + 1] === "|") {
      buf += "|";
      i += 1;
      continue;
    }
    if (ch === "|") {
      cells.push(buf.trim());
      buf = "";
      continue;
    }
    buf += ch;
  }
  cells.push(buf.trim());
  return cells;
}

function cellAlign(spec) {
  const s = String(spec || "").trim();
  const left = s.startsWith(":");
  const right = s.endsWith(":");
  if (left && right) return "center";
  if (right) return "right";
  if (left) return "left";
  return "";
}

/** 缩进换算成层级：两个空格或一个 Tab 算一级，最多 4 级（再深也没人看）。 */
function depthOf(indent) {
  const expanded = String(indent || "").replace(/\t/g, "  ").length;
  return Math.min(4, Math.floor(expanded / 2));
}

/** 块级元素是否从这里开始；段落收集到这些行就停。 */
function startsBlock(lines, i) {
  const line = lines[i];
  return (
    FENCE_RE.test(line) ||
    HEADING_RE.test(line) ||
    HR_RE.test(line) ||
    QUOTE_RE.test(line) ||
    UL_RE.test(line) ||
    OL_RE.test(line) ||
    isTableStart(lines, i)
  );
}

/**
 * @param {string} text 模型输出的 Markdown
 * @returns {Array<object>} 块节点数组，结构见文件头注释
 */
function parseMarkdown(text) {
  const lines = String(text == null ? "" : text).replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  let i = 0;
  let list = null;

  const flushList = () => {
    if (!list) return;
    out.push(list);
    list = null;
  };

  while (i < lines.length) {
    const line = lines[i];

    const fence = FENCE_RE.exec(line);
    if (fence) {
      flushList();
      const marker = fence[1];
      const lang = fence[2] || "";
      const buf = [];
      i += 1;
      // 闭合行只要以同样的围栏开头即可（```js 和 ``` 都算）
      while (i < lines.length && lines[i].trim().indexOf(marker) !== 0) {
        buf.push(lines[i]);
        i += 1;
      }
      // 未闭合时（流式中途）i 会停在末尾，代码原样输出，不丢内容
      if (i < lines.length) i += 1;
      out.push({ type: "code", lang: lang, text: buf.join("\n") });
      continue;
    }

    if (isTableStart(lines, i)) {
      flushList();
      const head = splitRow(line).map(parseInline);
      const align = splitRow(lines[i + 1]).map(cellAlign);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim() && hasPipe(lines[i]) && !startsBlock(lines, i)) {
        const cells = splitRow(lines[i]);
        // 列数按表头补齐/截断：模型偶尔少写一格，不能让整行错位
        const row = [];
        for (let c = 0; c < head.length; c += 1) row.push(parseInline(cells[c] == null ? "" : cells[c]));
        rows.push(row);
        i += 1;
      }
      out.push({ type: "table", align: align, head: head, rows: rows });
      continue;
    }

    const heading = HEADING_RE.exec(line);
    if (heading) {
      flushList();
      out.push({ type: "heading", level: Math.min(6, heading[1].length), inlines: parseInline(heading[2]) });
      i += 1;
      continue;
    }

    if (HR_RE.test(line)) {
      flushList();
      out.push({ type: "hr" });
      i += 1;
      continue;
    }

    if (QUOTE_RE.test(line)) {
      flushList();
      const buf = [];
      while (i < lines.length) {
        const q = QUOTE_RE.exec(lines[i]);
        if (!q) break;
        buf.push(q[1]);
        i += 1;
      }
      out.push({ type: "quote", inlines: parseInline(buf.join(" ")) });
      continue;
    }

    const ul = UL_RE.exec(line);
    const ol = OL_RE.exec(line);
    if (ul || ol) {
      const type = ul ? "ul" : "ol";
      // 有序/无序切换或缩进回退都要重开一个列表：混在一个 <ul> 里会全变成圆点
      if (!list || list.type !== type || list.depth !== depthOf((ul || ol)[1])) {
        flushList();
        list = { type: type, depth: depthOf((ul || ol)[1]), items: [] };
      }
      list.items.push({ inlines: parseInline((ul || ol)[2]), depth: depthOf((ul || ol)[1]) });
      i += 1;
      continue;
    }

    if (!line.trim()) {
      flushList();
      i += 1;
      continue;
    }

    flushList();
    const buf = [line];
    i += 1;
    while (i < lines.length && lines[i].trim() && !startsBlock(lines, i)) {
      buf.push(lines[i]);
      i += 1;
    }
    out.push({ type: "paragraph", inlines: parseInline(buf.join(" ")) });
  }

  flushList();
  return out;
}

// ---- ccgui-plugin-shared/markdown-view.mjs ----
/**
 * 把 markdown.mjs 的块节点渲染成元素。
 *
 * 解析与渲染分开的理由：worklog 与 github-trending 共用解析器，但渲染出来
 * 的类名与可交互节点不同——worklog 要把会话短 ID 变成可点的按钮，trending
 * 不需要。所以解析层是纯函数，渲染层接一个 `extraInline` 钩子。
 *
 * 全程不拼 HTML 字符串：模型输出属于不可信内容，只当文本处理。
 */


/**
 * 解析结果缓存。流式输出时每个 delta 都会重渲染整棵报告树，而解析要扫全文；
 * 内容没变（别处 set 触发的重渲染）就不该再解析一遍。
 */
const mdCache = new Map();
const MD_CACHE_LIMIT = 4;

/**
 * @param {string} text
 * @returns {Array<object>} 块节点；相同输入返回同一个数组引用
 */
function markdownBlocks(text) {
  const src = String(text || "");
  const hit = mdCache.get(src);
  if (hit) {
    // 命中后挪到队尾：Map 保持插入序，删第一个就是删最久没用的。
    mdCache.delete(src);
    mdCache.set(src, hit);
    return hit;
  }
  const blocks = parseMarkdown(src);
  mdCache.set(src, blocks);
  while (mdCache.size > MD_CACHE_LIMIT) mdCache.delete(mdCache.keys().next().value);
  return blocks;
}

/**
 * 行内节点 → 元素。
 *
 * @param {Function} h createElement
 * @param {Array<object>} inlines parseMarkdown 产出的行内节点
 * @param {string} keyBase
 * @param {string} codeClass 行内代码的类名（各插件前缀不同）
 * @param {(text: string, keyBase: string, h: Function) => Array|null} [textHook]
 *   纯文本节点的改写机会。返回数组就用它（可以拆成多个节点），返回 null
 *   就按普通文字输出。worklog 用它把会话短 ID 变成可点按钮。
 */
function inlineNodes(h, inlines, keyBase, codeClass, textHook) {
  return (inlines || []).map((n, i) => {
    const key = keyBase + "i" + i;
    if (n.children) {
      return h(n.t === "strong" ? "strong" : n.t === "em" ? "em" : "del", { key },
        inlineNodes(h, n.children, key + "_", codeClass, textHook));
    }
    if (n.t === "text" && typeof textHook === "function") {
      const got = textHook(n.v, key, h);
      if (got) return got;
    }
    if (n.t === "strong") return h("strong", { key }, n.v);
    if (n.t === "em") return h("em", { key }, n.v);
    if (n.t === "del") return h("del", { key }, n.v);
    if (n.t === "code") return h("code", { key, className: codeClass || "" }, n.v);
    if (n.t === "link") {
      return h("a", { key, href: n.href, target: "_blank", rel: "noreferrer noopener" }, n.v);
    }
    return n.v;
  });
}

/**
 * 渲染整份 Markdown。
 *
 * @param {Function} h createElement
 * @param {string} text
 * @param {object} [opts]
 * @param {string} [opts.prefix] 类名前缀，如 "wl"；产出 `${prefix}-md-*`
 * @param {(text: string, keyBase: string, h: Function) => Array|null} [opts.extraInline]
 *   纯文本节点的改写钩子。返回数组就用它（可以拆成多个节点），返回 null
 *   就走默认输出。worklog 用它把会话短 ID 变成可点按钮。
 * @returns {Array|null} 元素数组
 */
function renderMarkdown(h, text, opts) {
  const o = opts || {};
  const prefix = o.prefix || "md";
  const codeClass = prefix + "-md-code";
  const blocks = markdownBlocks(text);
  const inline = (inlines, keyBase) =>
    inlineNodes(h, inlines, keyBase, codeClass, o.extraInline);

  return blocks.map((b, i) => {
    const key = prefix + "md" + i;
    if (b.type === "heading") {
      return h("h" + b.level, { key, className: prefix + "-md-h" + b.level }, inline(b.inlines, key));
    }
    if (b.type === "paragraph") {
      return h("p", { key, className: prefix + "-md-p" }, inline(b.inlines, key));
    }
    if (b.type === "hr") return h("hr", { key, className: prefix + "-md-hr" });
    if (b.type === "quote") {
      return h("blockquote", { key, className: prefix + "-md-quote" }, inline(b.inlines, key));
    }
    if (b.type === "code") {
      return h(
        "pre",
        { key, className: prefix + "-md-pre" },
        h("code", { className: b.lang ? "language-" + b.lang : "" }, b.text),
      );
    }
    if (b.type === "ul" || b.type === "ol") {
      return h(
        b.type,
        {
          key,
          className: prefix + "-md-list",
          // 解析器在缩进变化时重开一个列表（混在一个 <ul> 里会全变圆点），
          // 所以层级信息落在块本身的 depth 上，渲染时按它缩进。
          style: b.depth ? { marginLeft: b.depth * 14 } : undefined,
        },
        b.items.map((item, j) =>
          h(
            "li",
            { key: key + "li" + j },
            inline(item.inlines, key + "li" + j),
          ),
        ),
      );
    }
    if (b.type === "table") {
      const cellStyle = (ci) => (b.align[ci] ? { textAlign: b.align[ci] } : undefined);
      return h(
        "div",
        { key, className: prefix + "-md-table-wrap" },
        h(
          "table",
          { className: prefix + "-md-table" },
          h(
            "thead",
            null,
            h(
              "tr",
              null,
              b.head.map((cell, ci) =>
                h("th", { key: key + "th" + ci, style: cellStyle(ci) }, inline(cell, key + "th" + ci)),
              ),
            ),
          ),
          h(
            "tbody",
            null,
            b.rows.map((row, ri) =>
              h(
                "tr",
                { key: key + "tr" + ri },
                row.map((cell, ci) =>
                  h(
                    "td",
                    { key: key + "td" + ci, style: cellStyle(ci) },
                    inline(cell, key + "td" + ri + "_" + ci),
                  ),
                ),
              ),
            ),
          ),
        ),
      );
    }
    return null;
  });
}

// ---- ccgui-plugin-shared/dropdown.mjs ----
/**
 * 自绘下拉菜单（不用原生 <select>）。
 *
 * 为什么必须自绘：Windows 下 <select> 会渲染成系统控件，和宿主完全不是一套外观。
 *
 * 为什么放进共用包：trending / worklog / leetcode 各写了一份，129 / 156 / 129 行，
 * 行为一致但细节已经漂开——trending 有 ✓ 勾选和 hover 同步焦点，worklog 用的是
 * 两套 keydown handler（菜单里方向键会失效），leetcode 用文本 "▾" 而不是 CSS 箭头。
 * 每写一个新插件就重抄一遍，所以「下拉还有问题」反复出现。
 *
 * 库只产出**结构和类名**，不产出 CSS：类名固定为 `${prefix}-dd-*`，
 * 配色由各插件自己的 token 决定（自建 token 与直接用宿主 token 两条路线并存，不强行统一）。
 * 类名清单见 DROPDOWN_CLASS_SUFFIXES，validate-core 据此检查插件有没有把 CSS 写全。
 */

/** 下拉会产出的全部类名后缀。改这里必须同步改三个插件的 CSS。 */
const DROPDOWN_CLASS_SUFFIXES = Object.freeze([
  "trigger",
  "value",
  "caret",
  "scrim",
  "menu",
  "group",
  "item",
  "label",
  "check",
  "empty",
]);

/**
 * 浮层开合与方向。
 *
 * 向上弹的判断放在打开前做一次：菜单开着时再测，会把菜单自身的高度算进去。
 */
function useDdPopover(R) {
  const openState = R.useState(false);
  const upState = R.useState(false);
  const triggerRef = R.useRef(null);

  /** 打开前估一下菜单高度：下方不够且上方更宽裕时向上弹，免得被视口裁掉。 */
  const openPopover = (estHeight) => {
    const el = triggerRef.current;
    let shouldUp = false;
    if (el && typeof el.getBoundingClientRect === "function" && typeof window !== "undefined") {
      const rect = el.getBoundingClientRect();
      const below = (window.innerHeight || 800) - rect.bottom;
      shouldUp = below < estHeight + 12 && rect.top > below;
    }
    upState[1](shouldUp);
    openState[1](true);
  };

  return {
    open: openState[0],
    setOpen: openState[1],
    up: upState[0],
    triggerRef,
    openPopover,
  };
}

/**
 * 造一个 Dropdown 组件。
 *
 * `getR` 是**取 React 的函数**而不是 React 本身：插件的 `appCtx` 要等 activate
 * 才赋值，顶层写 `createDropdown(appCtx.react, ...)` 拿到的是 null。
 *
 * 选项形状：`{ value, label, disabled?, title?, group? }`
 *   - `disabled` 可以是布尔值，也可以是 `isDisabled(item)` 回调——语义一样，
 *     回调那种是给「禁用条件依赖选中值或外部状态」的调用方用的。
 *   - `title` 会落到选项的 title 属性上，用于「仅名称 / 仅手动」这类
 *     不看说明就看不懂的取值。
 *   - `group` 相同的连续选项前面会插一条分组标题。
 *
 * @param {() => object} getR  返回 { useState, useRef, useEffect, createElement }
 * @param {{ prefix: string }} opts  prefix 决定类名，如 "gt" → gt-dd-trigger
 */
function createDropdown(getR, opts) {
  const prefix = (opts && opts.prefix) || "dd";
  const base = prefix + "-dd";
  const cls = (name) => base + "-" + name;

  return function Dropdown(props) {
    const R = getR();
    const h = R.createElement;
    const { open, setOpen, up, triggerRef, openPopover } = useDdPopover(R);
    const focusState = R.useState(-1);
    const focusIdx = focusState[0];
    const setFocusIdx = focusState[1];
    const itemRefs = R.useRef([]);

    const items = Array.isArray(props.items) ? props.items : [];
    const value = props.value == null ? "" : String(props.value);
    const selectedIdx = items.findIndex((it) => String(it.value) === value);
    const selected = selectedIdx >= 0 ? items[selectedIdx] : null;
    const placeholder = props.placeholder || "请选择";

    /**
     * 统一的禁用判断。
     *
     * 组件里每个用到「这一项能不能选」的地方都走它，不要有的地方读
     * `item.disabled`、有的地方调回调——两套判断迟早分叉，表现是
     * 「灰着但能点」或「能点但方向键跳过去了」。
     */
    const disabledOf = (item) => {
      if (!item) return true;
      if (typeof props.isDisabled === "function") return Boolean(props.isDisabled(item));
      return Boolean(item.disabled);
    };

    R.useEffect(() => {
      if (!open) return;
      const el = itemRefs.current[focusIdx];
      if (el && typeof el.focus === "function") el.focus();
    }, [open, focusIdx]);

    const openMenu = () => {
      if (props.disabled || items.length === 0) return;
      let i = selectedIdx;
      if (i < 0) i = items.findIndex((it) => !disabledOf(it));
      setFocusIdx(i < 0 ? 0 : i);
      openPopover(Math.min(260, items.length * 32 + 8));
    };

    const choose = (item) => {
      if (!item || disabledOf(item)) return;
      setOpen(false);
      if (String(item.value) !== value) props.onChange(item.value);
    };

    const move = (step) => {
      if (!items.length) return;
      let i = focusIdx;
      for (let n = 0; n < items.length; n += 1) {
        i = (i + step + items.length) % items.length;
        if (!disabledOf(items[i])) break;
      }
      setFocusIdx(i);
    };

    /**
     * 键盘处理挂在**容器**上，不是 trigger 上。
     *
     * 菜单一打开，useEffect 会把焦点移到 option 上（option 带 tabIndex=-1），
     * 此后按键事件从 option 冒泡到容器。只挂在 trigger 上的话，打开之后方向键、
     * Enter 确认、Esc 关闭全部失灵——只剩鼠标能用。
     *
     * 容器与 trigger 不能各挂一个：同一事件会冒泡两遍，Enter 会触发两次 onChange。
     * 所以只有一个 handler，靠 ev.target 的 className 认来源。
     */
    const onKeyDown = (ev) => {
      if (props.disabled) return;
      // 按 className 认来源，不用 triggerRef.current：ref 在假宿主/替身里
      // 未必被赋值，一旦为 null 判断就会恒假，空格键静默失效。
      const t = ev && ev.target;
      const onTrigger = Boolean(
        t && typeof t.className === "string" && t.className.split(/\s+/).includes(cls("trigger")),
      );
      if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
        ev.preventDefault();
        if (!open) openMenu();
        else move(ev.key === "ArrowDown" ? 1 : -1);
      } else if (ev.key === "Enter") {
        ev.preventDefault();
        if (open) choose(items[focusIdx]);
        else openMenu();
      } else if (ev.key === " ") {
        // 空格只在 trigger 上当「打开」：菜单项里按空格同理会冒泡到这里，
        // 但那是可滚动列表，别为了这个吃掉滚动键。
        if (onTrigger) {
          ev.preventDefault();
          if (open) choose(items[focusIdx]);
          else openMenu();
        }
      } else if (ev.key === "Escape" && open) {
        ev.preventDefault();
        setOpen(false);
        // 焦点回到触发器：菜单关上后焦点若还留在已卸载的 option 上，
        // 浏览器会把焦点丢回 body，接着按 Tab 就得从头走一遍整页。
        const el = triggerRef.current;
        if (el && typeof el.focus === "function") el.focus();
      } else if (ev.key === "Tab" && open) {
        // 焦点会离开这个组件；scrim 是 fixed 全屏，不关掉会留下一层看不见的
        // 遮罩继续吞点击。
        setOpen(false);
      }
    };

    const noItems = items.length === 0;

    return h(
      "div",
      {
        // className 透传：调用方常靠它做布局（`.lc-settings .lc-dd { width:100% }`）。
        className:
          base +
          (props.className ? " " + props.className : "") +
          (open ? " is-open" : "") +
          (up ? " is-up" : ""),
        onKeyDown,
      },
      h(
        "button",
        {
          type: "button",
          className: cls("trigger"),
          ref: triggerRef,
          // 没有选项时也禁用：点开一个空菜单只会让人以为坏了。
          disabled: props.disabled || noItems,
          "aria-haspopup": "listbox",
          "aria-expanded": open,
          onClick: () => (open ? setOpen(false) : openMenu()),
        },
        h(
          "span",
          { className: cls("value") + (selected ? "" : " is-empty") },
          selected ? selected.label : noItems ? props.emptyText || "没有可选项" : placeholder,
        ),
        h("span", { className: cls("caret"), "aria-hidden": "true" }),
      ),
      open ? h("div", { className: cls("scrim"), onClick: () => setOpen(false) }) : null,
      open
        ? h(
            "div",
            { className: cls("menu"), role: "listbox" },
            items.length
              ? items.reduce((rows, item, i) => {
                  // 分组标题：只在组名变化时插一条，且不参与键盘焦点。
                  // 不用「值相同的项必然相邻」这种假设——按出现顺序判断，
                  // 调用方把同组项隔开就插两条标题，那是调用方的问题，不猜。
                  const prevGroup = i > 0 ? items[i - 1].group : undefined;
                  if (item.group && item.group !== prevGroup) {
                    rows.push(
                      h("div", { key: "g:" + item.group + ":" + i, className: cls("group") }, item.group),
                    );
                  }
                  const dis = disabledOf(item);
                  rows.push(
                    h(
                      "div",
                      {
                        // value 可能重复（不同分组的同名项），带上下标才唯一。
                        key: String(item.value) + ":" + i,
                        ref: (el) => {
                          itemRefs.current[i] = el;
                        },
                        className:
                          cls("item") +
                          (i === focusIdx ? " is-active" : "") +
                          (dis ? " is-disabled" : ""),
                        role: "option",
                        "aria-selected": String(item.value) === value,
                        "aria-disabled": dis ? true : undefined,
                        // 「仅名称 / 仅手动」这类取值，不看说明判断不了，
                        // 悬停必须给出完整含义。
                        title: item.title || undefined,
                        tabIndex: -1,
                        onClick: () => choose(item),
                        onMouseEnter: () => {
                          if (!dis) setFocusIdx(i);
                        },
                      },
                      h("span", { className: cls("label") }, item.label),
                      h("span", { className: cls("check"), "aria-hidden": "true" }, "✓"),
                    ),
                  );
                  return rows;
                }, [])
              : h("div", { className: cls("empty") }, props.emptyText || "没有可选项"),
          )
        : null,
    );
  };
}

// ---- ccgui-plugin-shared/segmented.mjs ----
/**
 * 分段控件（segmented control）：一排互斥按钮，选一个值。
 *
 * 为什么不和 Dropdown 合并成一个组件：**语义不同**。分段控件是「能从列表里
 * 一眼看出有几个选项」的场合用的，所以平铺；下拉是「选项多到摆不开」才用。
 * 每日热点的注释写得很清楚——视图切换是最高频操作，收进下拉等于每次都多一次
 * 点击，而且入口一藏起来用户根本不知道还有别的视图。
 *
 * 抽之前四个插件各写一份，行为和可访问性已经漂开：
 *
 * | 插件 | 类名 | role / aria | 禁用 | 焦点环 |
 * |---|---|---|---|---|
 * | 每日热点 | `gt-seg-item` + `is-on` | `role=group` + `aria-label` + `aria-pressed` | — | 有 |
 * | 力扣 | `lc-seg-item` + `is-active` | **完全没有** | — | **没有** |
 * | 工作志 | 裸 `<button>` + `on` | **完全没有** | 有 | **没有** |
 * | 工作区配置 | `wc-btn` + `wc-on` | `aria-pressed`（只有一处有 `aria-label`） | 有 | **没有** |
 *
 * 也就是说三个插件的分段控件在屏幕阅读器里是一排没有组名、没有选中态的按钮。
 * 这是缺陷，不是风格差异。
 *
 * ## 与 Dropdown 一样：只产出结构与类名，不产出 CSS
 *
 * 视觉形态有两种且都是有意的——
 *
 *   - **分离式**（gt / lc / wl）：容器 `padding: 2px; gap: 2px`，每项自带圆角
 *   - **连体式**（wc）：容器 `overflow: hidden`，相邻项之间一条 1px 分隔线
 *
 * 连体式是 iOS 分段控件的经典形态，工作区配置用它是为了在最窄的面板里省下
 * 每个按钮的左右内边距；强行统一会改变用户看得见的界面。所以类名统一、样式归插件，
 * 类名清单见 SEGMENTED_CLASS_SUFFIXES，validate-core 据此检查插件有没有写全 CSS。
 *
 * ## 键盘：只用原生 Tab，不做方向键
 *
 * 这里用的是 toggle button 模式（`role="group"` + `aria-pressed`），不是
 * listbox / tablist，规范允许 Tab 逐个聚焦，方向键不是必须。原生 `<button>`
 * 自带 Tab 聚焦与 Enter / Space 激活，一行都不用写。加方向键需要 roving tabindex
 * 与 ref 管理，收益配不上复杂度——四个插件现状也都没有。
 */

/** 分段控件会产出的全部类名后缀。 */
const SEGMENTED_CLASS_SUFFIXES = Object.freeze(["seg", "seg-item"]);

/**
 * 造一个 Segmented 组件。
 *
 * `getR` 是**取 React 的函数**而不是 React 本身——插件的 `appCtx` 要等 activate
 * 才赋值，顶层写 `createSegmented(appCtx.react, ...)` 拿到的是 null。
 *
 * 选项形状：`{ value, label, disabled?, title? }`
 *   - `value` 与 Dropdown 一致，方便两处共用同一份数据。
 *   - `disabled` 可以是布尔值，也可以用 `isDisabled(option)` 回调——语义一样，
 *     回调那种是给「禁用条件依赖选中值或外部状态」的调用方用的（技能四态里
 *     「跟随」会因团队层已禁用而变灰）。
 *   - `title` 落到按钮的 title 属性。分段按钮只有两三个字，光看字判断不了
 *     后果，悬停要给完整说明。
 *
 * 默认**点当前项不重发 onChange**：分段控件是单选语义（radio），重选没有意义；
 * 而调用方那边通常是一次写盘或网络请求，重发等于白跑一趟。
 * 少数「再点一次回到默认」的交互（工作区配置的记忆页：点「仅正文」两下回分栏）
 * 传 `allowReselect: true` 打开。
 *
 * @param {() => object} getR  返回 { createElement }
 * @param {{ prefix: string }} opts  prefix 决定类名，如 "gt" → gt-seg / gt-seg-item
 */
function createSegmented(getR, opts) {
  const prefix = (opts && opts.prefix) || "seg";
  const base = prefix + "-seg";

  return function Segmented(props) {
    const R = getR();
    const h = R.createElement;

    const options = Array.isArray(props.options) ? props.options : [];
    const value = props.value == null ? "" : String(props.value);

    /**
     * 统一的禁用判断。每个用到「这一项能不能点」的地方都走它，
     * 不要有的地方读 `option.disabled`、有的地方调回调——两套判断迟早分叉。
     */
    const disabledOf = (option) => {
      if (!option) return true;
      if (typeof props.isDisabled === "function") return Boolean(props.isDisabled(option));
      return Boolean(option.disabled);
    };

    return h(
      "div",
      {
        // className 透传：调用方常靠它做布局（`.wl-range .wl-seg` 的宽度约束）。
        className: base + (props.className ? " " + props.className : ""),
        // 组名必须有：没有 aria-label 的 role=group 在屏幕阅读器里会被跳过，
        // 用户听到的只是几颗孤立的按钮。
        role: "group",
        "aria-label": props.ariaLabel || undefined,
      },
      options.map((option) => {
        const on = String(option.value) === value;
        const disabled = Boolean(props.disabled) || disabledOf(option);
        return h(
          "button",
          {
            key: String(option.value),
            type: "button",
            className: base + "-item" + (on ? " is-on" : ""),
            disabled,
            title: option.title || undefined,
            // 选中态的两条通道：`is-on` 给 CSS，`aria-pressed` 给读屏。
            // 只写视觉的话，读屏用户完全听不出当前停在哪个视图上。
            "aria-pressed": on ? "true" : "false",
            onClick: () => {
              if (disabled) return;
              // 点当前项默认不重发 onChange：调用方那边通常是一次网络请求或写盘。
              // `allowReselect` 给「再点一次回到默认」的交互留口子。
              if (!props.allowReselect && String(option.value) === value) return;
              props.onChange(option.value);
            },
          },
          option.label,
        );
      }),
    );
  };
}


const SCAN_SOURCE = "/* 三态模型：项目级配置只表达「跟随全局 / 启用 / 禁用」，不碰全局文件。\n * 纯函数，浏览器与 node 都能跑；写操作一律返回新对象。 */\n\nconst PROJECT_SETTINGS_REL = \".claude/settings.local.json\";\nconst SHARED_SETTINGS_REL = \".claude/settings.json\";\n\nconst TRI_STATES = [\"inherit\", \"on\", \"off\"];\n// MCP 只有 denylist 可写：项目级能禁用，不能解除全局的禁用。\nconst MCP_STATES = [\"inherit\", \"off\"];\n// 技能官方是四态（code.claude.com/docs/en/skills）：\n//   on                  名称和描述都给 Claude\n//   name-only           只给名称，省掉描述\n//   user-invocable-only 对 Claude 隐藏，只留 / 菜单手动调用\n//   off                 两边都隐藏\n// 后两者不是「禁用」，早先按 on 处理会在用户点「启用」时把原值改写掉。\nconst SKILL_VALUES = [\"on\", \"name-only\", \"user-invocable-only\", \"off\"];\nconst SKILL_STATES = [\"inherit\"].concat(SKILL_VALUES);\n\nconst has = (obj, key) =>\n  obj !== null && typeof obj === \"object\" && Object.prototype.hasOwnProperty.call(obj, key);\n\n/** settings 是 JSON 文档，深拷贝用 JSON 往返即可；不依赖 structuredClone。 */\nfunction cloneSettings(settings) {\n  return settings && typeof settings === \"object\" ? JSON.parse(JSON.stringify(settings)) : {};\n}\n\n/** 空键不落盘：面板把某栏全部改回「跟随全局」时，文件里不该留下空对象。 */\nfunction prune(settings) {\n  const next = cloneSettings(settings);\n  if (next.enabledPlugins && Object.keys(next.enabledPlugins).length === 0) delete next.enabledPlugins;\n  if (Array.isArray(next.deniedMcpServers) && next.deniedMcpServers.length === 0) delete next.deniedMcpServers;\n  if (next.skillOverrides && Object.keys(next.skillOverrides).length === 0) delete next.skillOverrides;\n  // 项目 .mcp.json 的逐个审批名单，Claude Code 也写在这份文件里。\n  if (Array.isArray(next.enabledMcpjsonServers) && next.enabledMcpjsonServers.length === 0) delete next.enabledMcpjsonServers;\n  if (Array.isArray(next.disabledMcpjsonServers) && next.disabledMcpjsonServers.length === 0) delete next.disabledMcpjsonServers;\n  return next;\n}\n\nfunction assertState(state, allowed, kind) {\n  if (!allowed.includes(state)) {\n    throw new Error(`${kind} 不支持的状态：${state}（允许 ${allowed.join(\" / \")}）`);\n  }\n}\n\n/* ------------------------------------------------------------ plugin */\n\nfunction getPluginState(project, id) {\n  if (!has(project.enabledPlugins, id)) return \"inherit\";\n  return project.enabledPlugins[id] === false ? \"off\" : \"on\";\n}\n\nfunction setPluginState(project, id, state) {\n  assertState(state, TRI_STATES, \"plugin\");\n  const next = cloneSettings(project);\n  if (state === \"inherit\") {\n    if (has(next.enabledPlugins, id)) delete next.enabledPlugins[id];\n  } else {\n    next.enabledPlugins = { ...(next.enabledPlugins || {}), [id]: state === \"on\" };\n  }\n  return prune(next);\n}\n\n/* ------------------------------------------------------------ mcp */\n\nfunction getMcpState(project, serverName) {\n  const list = project.deniedMcpServers;\n  if (!Array.isArray(list)) return \"inherit\";\n  return list.some((entry) => entry && entry.serverName === serverName) ? \"off\" : \"inherit\";\n}\n\n/** 只增删 serverName 条目；serverCommand / serverUrl 条目原样保留。 */\nfunction setMcpState(project, serverName, state) {\n  if (state === \"on\") {\n    throw new Error(\"MCP 项目级无法显式启用：全局已禁用时不受项目控制，请改用 inherit\");\n  }\n  assertState(state, MCP_STATES, \"mcp\");\n  const next = cloneSettings(project);\n  const list = Array.isArray(next.deniedMcpServers) ? next.deniedMcpServers.slice() : [];\n  const filtered = list.filter((entry) => !(entry && entry.serverName === serverName));\n  if (state === \"off\") filtered.push({ serverName });\n  next.deniedMcpServers = filtered;\n  return prune(next);\n}\n\n/* ------------------------------------------------------------ skill */\n\nfunction getSkillState(project, name) {\n  if (!has(project.skillOverrides, name)) return \"inherit\";\n  const value = project.skillOverrides[name];\n  // 未知取值原样返回，交给界面显示成「其它」并只读；猜成 on 会误导，\n  // 而且后续任何一次写入都会把它覆盖掉。\n  return SKILL_VALUES.includes(value) ? value : \"unknown\";\n}\n\nfunction setSkillState(project, name, state) {\n  // 只拒绝面板自己不认识的值；unknown 是读取态，不是可写状态。\n  assertState(state, SKILL_STATES, \"skill\");\n  const next = cloneSettings(project);\n  if (state === \"inherit\") {\n    if (has(next.skillOverrides, name)) delete next.skillOverrides[name];\n  } else {\n    next.skillOverrides = { ...(next.skillOverrides || {}), [name]: state };\n  }\n  return prune(next);\n}\n\n/* ------------------------------------------------------------ 项目 .mcp.json 审批 */\n\n// Claude Code 把项目 .mcp.json 里 server 的审批结果写在 .claude/settings.local.json\n// （和本插件同一个文件），三个键：\n//   enableAllProjectMcpServers: true   全部批准，不再弹窗\n//   enabledMcpjsonServers: [name…]     逐个批准\n//   disabledMcpjsonServers: [name…]    逐个拒绝；优先级高于前两者\n// 未出现在任何名单里且没开「全部批准」时，server 是待审批状态：不连、界面上不该显示成生效。\n//\n// 还有一层别处管不到：工作区没被信任时（~/.claude.json 的 projects[ws]\n// .hasTrustDialogAccepted 不为 true），**批准一律不生效**，仍然停在待审批；\n// 拒绝不受影响。这条是 2026-11-24 用 claude 2.1.319 实测确认的。\n\nfunction getMcpApproval(project, serverName) {\n  const disabled = Array.isArray(project.disabledMcpjsonServers) ? project.disabledMcpjsonServers : [];\n  if (disabled.includes(serverName)) return \"rejected\";\n  const enabled = Array.isArray(project.enabledMcpjsonServers) ? project.enabledMcpjsonServers : [];\n  if (enabled.includes(serverName)) return \"approved\";\n  if (project.enableAllProjectMcpServers === true) return \"approved\";\n  return \"pending\";\n}\n\n/**\n * 只改这一个 server 的审批结果，不动「全部批准」这个总开关。\n *\n * 传 \"pending\" 表示从两个名单里都移除。注意：如果 enableAllProjectMcpServers\n * 已是 true，移除后仍然是 approved——这是 Claude Code 的语义，不是这里能改的，\n * 所以界面要据此提示。返回里带上生效结果，调用方可直接显示。\n */\nfunction setMcpApproval(project, serverName, state) {\n  assertState(state, [\"approved\", \"rejected\", \"pending\"], \"mcp 审批\");\n  const next = cloneSettings(project);\n  const pick = (list) => (Array.isArray(list) ? list.filter((n) => n !== serverName) : []);\n  const enabled = pick(next.enabledMcpjsonServers);\n  const disabled = pick(next.disabledMcpjsonServers);\n  if (state === \"approved\") enabled.push(serverName);\n  else if (state === \"rejected\") disabled.push(serverName);\n  if (enabled.length) next.enabledMcpjsonServers = enabled;\n  else delete next.enabledMcpjsonServers;\n  if (disabled.length) next.disabledMcpjsonServers = disabled;\n  else delete next.disabledMcpjsonServers;\n  // 总开关开着时「待审批」无法靠单个名单实现，如实回报，让界面说明原因。\n  const blockedByAll = state === \"pending\" && next.enableAllProjectMcpServers === true;\n  return { settings: prune(next), effective: blockedByAll ? \"approved\" : state };\n}\n\n/**\n * server 到底连没连上，以及卡在哪一层。返回 null 表示确实会连接。\n *\n * 五道闸按 Claude Code 的判定顺序排列（2026-11-24 用 2.1.319 实测）：\n *   global-denied   ~/.claude/settings.json 的 deniedMcpServers（对象格式才生效）\n *   project-denied  本项目 deniedMcpServers\n *   rejected        项目 .mcp.json 的拒绝，任何情况下都生效\n *   pending         还没批准\n *   untrusted       批准了，但工作区没被信任 —— 批准不生效，仍停在待审批\n *   runtime-disabled /mcp 里手动关掉的（~/.claude.json 项目条目的 disabledMcpServers）\n */\nfunction mcpBlockReason({ globalDenied, projectDenied, approval, trusted, runtimeDisabled }) {\n  if (globalDenied) return \"global-denied\";\n  if (projectDenied) return \"project-denied\";\n  if (approval === \"rejected\") return \"rejected\";\n  if (approval === \"pending\") return \"pending\";\n  // 未信任时 Claude Code 连「已批准」都不认，这是最容易漏的一层：\n  // 面板写批准、文件里也确实写着批准，实际却还是待审批。\n  // 只挡批准这一侧——没有审批可挡的 server（user/local/plugin 来源）不受影响，\n  // 否则 !undefined 会把它们全部误判成未信任。\n  if (approval === \"approved\" && !trusted) return \"untrusted\";\n  // /mcp 的手动开关（disabledMcpServers）同样录在 ~/.claude.json 的项目条目里，\n  // 未信任时 Claude Code 根本不看它，这里也就不能据此说「被关了」。\n  if (runtimeDisabled && trusted) return \"runtime-disabled\";\n  return null;\n}\n\n/* ------------------------------------------------------------ 命令名 */\n\n/**\n * `.claude/commands/` 下的命令名。命令是技能的旧格式，写同一个 skillOverrides，\n * 但命名规则不同：命令文件没有 `name` frontmatter 字段，名字只能由路径推导——\n * 文件名去扩展名，子目录用 `:` 连接。\n *\n *   release.md                 → release\n *   frontend/component.md      → frontend:component\n *   a/b/deep.md                → a:b:deep\n *\n * 这是 Claude Code 认的键名（2026-11-30 用 2.1.319 实测：冒号形式能关掉嵌套命令，\n * 只写文件名则无效）。用错键名，开关会「看着生效、实际什么也没改」。\n */\nfunction commandNameFromRel(rel) {\n  const parts = String(rel || \"\").replace(/\\\\/g, \"/\").split(\"/\").filter(Boolean);\n  const last = (parts.pop() || \"\").replace(/\\.md$/i, \"\");\n  return parts.concat(last).join(\":\");\n}\n\n/* ------------------------------------------------------------ 行标识 */\n\n/**\n * 列表行的 React key。\n *\n * 必须带上 `rel`：同名命令可以同时存在于个人目录与多个嵌套子项目\n * （apps/a、apps/b 各有 deploy.md），它们的 kind / id / source / path 之外\n * 前缀完全相同，只拼前三段会撞 key——React 复用节点后两行的开关状态会串。\n * `rel` 是文件在工作区内的唯一相对路径；个人与插件来源为空，退回绝对路径。\n */\nfunction rowKey(row) {\n  return [row.kind, row.id, row.source || \"\", row.rel || row.path || \"\"].join(\":\");\n}\n\n/* ------------------------------------------------------------ 子进程输出 */\n\n/**\n * 从子进程的 stdout 里取出那条 JSON。\n *\n * 不能 `JSON.parse(stdout)` 整段解析：宿主 exec 拿到的 stdout 可能带着\n * node 的告警行、BOM，或末尾多一个换行/杂项——只要不全是一条干净的 JSON，\n * 整段解析就会失败，界面只能报一句「没有返回有效结果」，完全看不出原因。\n * 脚本约定只输出一行结果，所以从后往前找第一条能解析成对象的行即可。\n */\nfunction parseOutput(stdout) {\n  const text = String(stdout || \"\").replace(/^﻿/, \"\").trim();\n  if (!text) return null;\n  const tryParse = (line) => {\n    try {\n      const value = JSON.parse(line);\n      return value && typeof value === \"object\" && !Array.isArray(value) ? value : null;\n    } catch {\n      return null;\n    }\n  };\n  const whole = tryParse(text);\n  if (whole) return whole;\n  const lines = text.split(/\\r?\\n/).map((s) => s.trim()).filter(Boolean);\n  for (let i = lines.length - 1; i >= 0; i--) {\n    const hit = tryParse(lines[i]);\n    if (hit) return hit;\n  }\n  return null;\n}\n\n/* ------------------------------------------------------------ 展示用 */\n\n/** 项目覆盖了多少项；panel tab 的徽标数字。 */\nfunction overrideCount(project) {\n  const plugins = project.enabledPlugins ? Object.keys(project.enabledPlugins).length : 0;\n  const mcp = Array.isArray(project.deniedMcpServers)\n    ? project.deniedMcpServers.filter((entry) => entry && entry.serverName).length\n    : 0;\n  const skills = project.skillOverrides ? Object.keys(project.skillOverrides).length : 0;\n  const approvals = (Array.isArray(project.enabledMcpjsonServers) ? project.enabledMcpjsonServers.length : 0)\n    + (Array.isArray(project.disabledMcpjsonServers) ? project.disabledMcpjsonServers.length : 0)\n    + (project.enableAllProjectMcpServers === true ? 1 : 0);\n  return plugins + mcp + skills + approvals;\n}\n\n/** 项目态优先；inherit 时回落到全局态。 */\nfunction effectiveState(projectState, globalState) {\n  if (projectState && projectState !== \"inherit\") return projectState;\n  return globalState || \"unknown\";\n}\n\n/* 子进程：读写项目级 Claude Code 配置。\n *\n * 插件本体拿不到文件系统，只能把这份脚本落盘后经 exec:node 执行。\n * 构建时 scripts/build.mjs 会把 src/lib/model.mjs 的源码内联进来，\n * 所以这里唯一允许的兄弟 import 是 model；其余只能用 node 内置模块。\n *\n * 用法：\n *   node config-io.mjs scan <workspace>\n *   node config-io.mjs set  <workspace> <plugin|mcp|skill> <id> <inherit|on|off>\n *   node config-io.mjs probe <workspace> <serverName>   ← 会真的启动 server\n * 输出：单行 JSON，ok=false 时附带 error。\n */\n\nimport fs from \"node:fs\";\nimport os from \"node:os\";\nimport path from \"node:path\";\nimport { spawnSync } from \"node:child_process\";\n\nconst HOME = process.env.USERPROFILE || process.env.HOME || os.homedir();\n// 设了 CLAUDE_CONFIG_DIR 时，Claude Code 会把 settings.json、.claude.json、\n// plugins/、projects/ 全部搬进这个目录（官方文档：该页所有 ~/.claude 路径都改到这里）。\n// 硬编码 ~/.claude 会读到一片空，面板显示成「什么都没配」。实测 2.1.319 确实如此。\n// 注意 .claude.json 只在设了这个变量时才跟着走，默认仍在 HOME 根上。\nconst CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR\n  ? path.resolve(process.env.CLAUDE_CONFIG_DIR)\n  : path.join(HOME, \".claude\");\nconst CLAUDE_DIR = CONFIG_DIR;\nconst CLAUDE_JSON = process.env.CLAUDE_CONFIG_DIR\n  ? path.join(CONFIG_DIR, \".claude.json\")\n  : path.join(HOME, \".claude.json\");\n\nfunction readJson(file) {\n  try {\n    let text = fs.readFileSync(file, \"utf8\");\n    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);\n    return JSON.parse(text);\n  } catch {\n    return null;\n  }\n}\n\n/**\n * 严格读取：把「文件不存在」和「存在但解析失败」分开。\n *\n * 写入前必须用这个。settings.local.json 里可能同时住着用户手写的 permissions、\n * hooks、env 等键；一旦解析失败就被当成空对象写回，等于整份配置被清空。\n * 这种情况要么报错停止，要么提示用户自己修，绝不能静默覆盖。\n */\nfunction readJsonStrict(file) {\n  let text;\n  try {\n    text = fs.readFileSync(file, \"utf8\");\n  } catch (err) {\n    if (err && err.code === \"ENOENT\") return { value: null, error: null };\n    return { value: null, error: \"读取失败：\" + ((err && err.message) || err) };\n  }\n  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);\n  // 空文件按「还没配置」处理，写回时自然变成一份新配置。\n  if (!text.trim()) return { value: null, error: null };\n  try {\n    const value = JSON.parse(text);\n    if (value === null || typeof value !== \"object\" || Array.isArray(value)) {\n      return { value: null, error: \"顶层不是 JSON 对象\" };\n    }\n    return { value, error: null };\n  } catch (err) {\n    return { value: null, error: String((err && err.message) || err) };\n  }\n}\n\n/** 写之前读；文件坏了就抛错，宁可这次操作失败也不吞掉用户的其它配置。 */\nfunction readForWrite(file) {\n  const { value, error } = readJsonStrict(file);\n  if (error) {\n    throw new Error(\"项目配置不是合法 JSON，为避免覆盖已停止写入：\" + file + \"（\" + error + \"）\");\n  }\n  return value || {};\n}\n\nfunction writeJsonAtomic(file, data) {\n  fs.mkdirSync(path.dirname(file), { recursive: true });\n  const tmp = file + \".tmp-\" + process.pid;\n  const body = JSON.stringify(data, null, 2) + \"\\n\";\n  fs.writeFileSync(tmp, body, \"utf8\");\n  fs.renameSync(tmp, file);\n}\n\nconst norm = (p) => String(p || \"\").replace(/\\\\/g, \"/\").replace(/\\/+$/, \"\").toLowerCase();\n\n/** 相对工作区的路径，用于在界面上指出技能/命令文件在哪。根目录下的只给文件名。 */\nfunction describeRel(ws, file) {\n  const rel = path.relative(ws, file).replace(/\\\\/g, \"/\");\n  // 文件不在工作区里（个人 / 插件来源）就没有可展示的相对路径。\n  // 跨盘符时 path.relative 会原样返回绝对路径，同样要挡掉，否则界面上\n  // 个人技能会显示成一条以 `C:/Users/...` 开头的「相对路径」。\n  if (!rel || rel.startsWith(\"..\") || path.isAbsolute(rel)) return \"\";\n  return rel;\n}\n\nfunction findProjectEntry(config, ws) {\n  const projects = (config && config.projects) || {};\n  const target = norm(ws);\n  const key = Object.keys(projects).find((k) => norm(k) === target);\n  return key ? projects[key] : null;\n}\n\nfunction listSkillDirs(root, source, plugin) {\n  const out = [];\n  let entries = [];\n  try {\n    entries = fs.readdirSync(root, { withFileTypes: true });\n  } catch {\n    return out;\n  }\n  for (const entry of entries) {\n    if (!entry.isDirectory()) continue;\n    const md = path.join(root, entry.name, \"SKILL.md\");\n    if (!fs.existsSync(md)) continue;\n    const meta = readSkillMeta(md);\n    // 技能名优先取 frontmatter 的 name，目录名只是回落（官方文档明确）。\n    // 用目录名当键时，一旦两者不一致，写进 skillOverrides 的键就对不上\n    // Claude Code 认的那个名字，开关看起来生效、实际什么也没改。\n    out.push({\n      name: meta.name || entry.name,\n      dirName: entry.name,\n      source,\n      plugin: plugin || null,\n      path: md,\n      description: meta.description,\n    });\n  }\n  return out;\n}\n\n// 目录里嵌套项目的数量上限。用 20 层挡住符号链接成环；再深的仓库结构\n// 也不该为了列技能把整棵树走一遍。\nconst NEST_MAX_DEPTH = 20;\nconst NEST_SKIP_DIRS = new Set([\n  \"node_modules\", \".git\", \"dist\", \"build\", \"out\", \"target\",\n  \"vendor\", \"__pycache__\", \".venv\", \"venv\", \".next\", \".turbo\", \"coverage\",\n]);\nconst NEST_MAX_ENTRIES = 5000;\n\n/**\n * 找出工作区里嵌套的 `.claude` 目录。官方支持子目录里的技能\n * （`apps/web/.claude/skills/x/SKILL.md`），命令同理。\n *\n * 只走项目内部的目录，跳过 node_modules / dist 这类不可能放技能的地方——\n * 否则一个前端仓库就要 stat 上万次。\n */\nfunction findNestedClaudeDirs(ws, maxDepth) {\n  const dirs = [];\n  const skip = NEST_SKIP_DIRS;\n  let seen = 0;\n\n  const walk = (dir, depth) => {\n    if (depth > maxDepth || seen > NEST_MAX_ENTRIES) return;\n    let entries;\n    try {\n      entries = fs.readdirSync(dir, { withFileTypes: true });\n    } catch {\n      return;\n    }\n    for (const entry of entries) {\n      if (seen++ > NEST_MAX_ENTRIES) return;\n      if (!entry.isDirectory() || skip.has(entry.name)) continue;\n      const full = path.join(dir, entry.name);\n      if (entry.name === \".claude\") {\n        dirs.push(full);\n        // .claude 内部不再往下找。\n        continue;\n      }\n      // 跟随符号链接会成环；只走真实目录。\n      if (entry.isSymbolicLink()) continue;\n      walk(full, depth + 1);\n    }\n  };\n\n  walk(ws, 0);\n  return dirs;\n}\n\n/**\n * 命令文件：`.claude/commands/**\\/*.md`。\n *\n * 命令是技能的旧格式，Claude Code 已经把两者并到一起，写同一个 `skillOverrides`。\n * 但命名规则不同：命令文件没有 `name` frontmatter 字段，只能取路径——\n * 文件名去扩展名，子目录用 `:` 连起来（`commands/frontend/component.md` → `frontend:component`）。\n * 用别的键写进去 Claude Code 不认，开关就会「看着生效、实际无效」。\n * 2026-11-30 用 2.1.319 实测确认：键名必须是带冒号的完整路径。\n */\nfunction listCommandFiles(root, source, plugin) {\n  const out = [];\n  const walk = (dir, relParts, depth) => {\n    if (depth > NEST_MAX_DEPTH) return;\n    let entries;\n    try {\n      entries = fs.readdirSync(dir, { withFileTypes: true });\n    } catch {\n      return;\n    }\n    for (const entry of entries) {\n      const rel = relParts.concat(entry.name).join(\"/\");\n      const full = path.join(dir, entry.name);\n      if (entry.isDirectory()) {\n        if (NEST_SKIP_DIRS.has(entry.name) || entry.isSymbolicLink()) continue;\n        walk(full, relParts.concat(entry.name), depth + 1);\n      } else if (/\\.md$/i.test(entry.name)) {\n        // 命令名由路径决定，frontmatter 里没有 name；description 照常读。\n        out.push({\n          name: commandNameFromRel(rel),\n          source,\n          plugin: plugin || null,\n          path: full,\n          description: readSkillMeta(full).description,\n        });\n      }\n    }\n  };\n  walk(root, [], 0);\n  return out;\n}\n\nfunction installedPlugins() {\n  const raw = readJson(path.join(CLAUDE_DIR, \"plugins\", \"installed_plugins.json\"));\n  const map = {};\n  const plugins = (raw && raw.plugins) || {};\n  for (const [id, list] of Object.entries(plugins)) {\n    if (!Array.isArray(list) || list.length === 0) continue;\n    const pick = list.find((e) => e && e.scope === \"user\") || list[0];\n    map[id] = {\n      installPath: pick && pick.installPath ? pick.installPath : \"\",\n      scopes: list.map((e) => e && e.scope).filter(Boolean),\n      // 版本信息就在这份文件里，不需要联网。有的插件（按 git commit 分发的那种）\n      // 版本号就是一串 sha，照样原样显示，不猜它是「1.0.0」。\n      version: pick && typeof pick.version === \"string\" ? pick.version : \"\",\n      installedAt: pick && typeof pick.installedAt === \"string\" ? pick.installedAt : \"\",\n      lastUpdated: pick && typeof pick.lastUpdated === \"string\" ? pick.lastUpdated : \"\",\n    };\n  }\n  return map;\n}\n\n/**\n * 每个已配置 marketplace 的 git 本地状态。\n *\n * 直接读 `.git/` 下的元数据文件，**不起 git 子进程**：实测单次 git 约 140ms，\n * 8 个市场各跑 3 条命令会让扫描从 0.2s 涨到 2~3s，而这份信息只是展示用。\n * 读文件这条路 8 个市场合计约 5ms。\n *   .git/HEAD               → 本地当前分支（或 detached 的 commit）\n *   .git/refs/heads/<ref>   → 本地 commit；新克隆可能压在 packed-refs 里\n *   .git/FETCH_HEAD         → 最近一次 fetch 下来的远端 commit\n *\n * 能给出「有没有拉取过远端」「本地/远端各自是哪个 commit」。\n * **给不出「落后几个提交」**——那要遍历 git 提交图，非起子进程不可，\n * 代价与收益不成比例。界面据此显示「已拉取过 / 未拉取过」，不冒充知道新旧。\n */\nfunction readGitHead(dir) {\n  const gitDir = path.join(dir, \".git\");\n  const read = (rel) => {\n    try {\n      return fs.readFileSync(path.join(gitDir, rel), \"utf8\").trim();\n    } catch {\n      return \"\";\n    }\n  };\n  const headRaw = read(\"HEAD\");\n  if (!headRaw) return null;\n  let local = \"\";\n  if (headRaw.startsWith(\"ref: \")) {\n    const ref = headRaw.slice(5).trim();\n    local = read(ref);\n    if (!local) {\n      // 新克隆的仓库 ref 会被压进 packed-refs，格式是 \"<sha> <ref>\"。\n      const packed = read(\"packed-refs\");\n      for (const line of packed.split(/\\r?\\n/)) {\n        if (line.startsWith(\"#\") || !line.trim()) continue;\n        const parts = line.trim().split(/\\s+/);\n        if (parts[1] === ref) { local = parts[0]; break; }\n      }\n    }\n  } else {\n    local = headRaw; // detached HEAD，内容就是 commit\n  }\n  // FETCH_HEAD 每行形如 \"<sha>\\t\\t<url>\\t<branch>\"。\n  const fetchLine = read(\"FETCH_HEAD\").split(/\\r?\\n/).find((l) => l.trim()) || \"\";\n  const remote = fetchLine.split(/\\s+/)[0] || \"\";\n  return {\n    local: local ? local.slice(0, 12) : \"\",\n    remote: remote ? remote.slice(0, 12) : \"\",\n    fetched: Boolean(remote),\n    // 本地与远端同位 → 极可能是最新的。只两者都读得到时才下这个结论。\n    synced: Boolean(local && remote && local.slice(0, 40) === remote.slice(0, 40)),\n  };\n}\n\nfunction marketplacePrices() {\n  const base = path.join(CLAUDE_DIR, \"plugins\", \"marketplaces\");\n  const out = new Map();\n  let names = [];\n  try {\n    names = fs.readdirSync(base, { withFileTypes: true })\n      .filter((e) => e.isDirectory())\n      .map((e) => e.name);\n  } catch {\n    return out;\n  }\n  for (const name of names) {\n    const info = readGitHead(path.join(base, name));\n    if (info) out.set(name, info);\n  }\n  return out;\n}\n\n/* ---------------- 技能 / 命令的收集 ----------------\n *\n * scan 要的是「每个来源各一条」用于展示，readDoc 要的是「全部可读路径」用于白名单。\n * 两者必须用同一份收集逻辑：各写一份的话，界面列出来的文件和能点开预览的文件\n * 迟早对不上，用户就会遇到「列表里有、点开说不存在」。 */\n\nfunction pluginPairs(installed) {\n  return Object.entries(installed)\n    .filter(([, info]) => info && info.installPath)\n    .map(([id, info]) => {\n      const at = id.lastIndexOf(\"@\");\n      return { pluginName: at > 0 ? id.slice(0, at) : id, installPath: info.installPath };\n    });\n}\n\nfunction dedupeByPath(entries) {\n  const seen = new Set();\n  return entries.filter((e) => {\n    const key = path.resolve(e.path).toLowerCase();\n    if (seen.has(key)) return false;\n    seen.add(key);\n    return true;\n  });\n}\n\nfunction collectSkillEntries(ws, installed, nestedClaudeDirs) {\n  const out = [];\n  out.push(...listSkillDirs(path.join(CLAUDE_DIR, \"skills\"), \"personal\"));\n  out.push(...listSkillDirs(path.join(ws, \".claude\", \"skills\"), \"project\"));\n  for (const dir of nestedClaudeDirs) {\n    out.push(...listSkillDirs(path.join(dir, \"skills\"), \"project\"));\n  }\n  for (const { pluginName, installPath } of pluginPairs(installed)) {\n    out.push(...listSkillDirs(path.join(installPath, \"skills\"), \"plugin\", pluginName));\n  }\n  // 同名技能可能从多个嵌套目录冒出来；按绝对路径去重，免得同一份文件被列两次。\n  return dedupeByPath(out);\n}\n\nfunction collectCommandEntries(ws, installed, nestedClaudeDirs) {\n  const out = [];\n  out.push(...listCommandFiles(path.join(CLAUDE_DIR, \"commands\"), \"personal\"));\n  out.push(...listCommandFiles(path.join(ws, \".claude\", \"commands\"), \"project\"));\n  for (const dir of nestedClaudeDirs) {\n    out.push(...listCommandFiles(path.join(dir, \"commands\"), \"project\"));\n  }\n  for (const { pluginName, installPath } of pluginPairs(installed)) {\n    out.push(...listCommandFiles(path.join(installPath, \"commands\"), \"plugin\", pluginName));\n  }\n  return dedupeByPath(out);\n}\n\n/** readDoc 的白名单：当前工作区里所有技能与命令文件。 */\nfunction scanDocSources(ws) {\n  const installed = installedPlugins();\n  const nested = findNestedClaudeDirs(ws, NEST_MAX_DEPTH);\n  return [\n    ...collectSkillEntries(ws, installed, nested).map((s) => ({ ...s, kind: \"skill\" })),\n    ...collectCommandEntries(ws, installed, nested).map((c) => ({ ...c, kind: \"command\" })),\n  ];\n}\n\n/** 插件 .mcp.json 有两种写法：{ mcpServers: { name: cfg } } 和扁平的 { name: cfg }。 */\nfunction pluginServers(cfg) {\n  if (!cfg || typeof cfg !== \"object\") return {};\n  const wrapped = cfg.mcpServers || cfg.servers;\n  if (wrapped && typeof wrapped === \"object\") return wrapped;\n  const out = {};\n  for (const [key, value] of Object.entries(cfg)) {\n    if (value && typeof value === \"object\"\n      && (\"command\" in value || \"url\" in value || \"type\" in value)) {\n      out[key] = value;\n    }\n  }\n  return out;\n}\n\n/** 插件描述：优先 .claude-plugin/plugin.json，其次根目录的 plugin.json / manifest.json。 */\nfunction pluginDescription(dir) {\n  if (!dir) return \"\";\n  for (const rel of [\".claude-plugin/plugin.json\", \"plugin.json\", \"manifest.json\"]) {\n    const cfg = readJson(path.join(dir, rel));\n    if (cfg && typeof cfg.description === \"string\" && cfg.description.trim()) {\n      return cfg.description.trim();\n    }\n  }\n  return \"\";\n}\n\n/** SKILL.md frontmatter 里的 name 与 description；只读前 50 行。 */\nfunction readSkillMeta(file) {\n  const meta = { name: \"\", description: \"\" };\n  try {\n    const lines = fs.readFileSync(file, \"utf8\").split(/\\r?\\n/).slice(0, 50);\n    if (!lines.length || lines[0].trim() !== \"---\") return meta;\n    let collecting = false;\n    const block = [];\n    for (let i = 1; i < lines.length; i++) {\n      const line = lines[i];\n      if (line.trim() === \"---\") break;\n      if (collecting) {\n        if (/^\\s+\\S/.test(line)) { block.push(line.trim()); continue; }\n        collecting = false;\n      }\n      const nameMatch = /^name:\\s*(.*)$/.exec(line);\n      if (nameMatch && !meta.name) {\n        meta.name = nameMatch[1].replace(/^[\"']|[\"']$/g, \"\").trim();\n        continue;\n      }\n      const match = /^description:\\s*(.*)$/.exec(line);\n      if (match) {\n        const value = match[1].trim();\n        if (/^[|>][-+]?$/.test(value)) { collecting = true; continue; }\n        meta.description = value.replace(/^[\"']|[\"']$/g, \"\").trim();\n      }\n    }\n    if (collecting || block.length) meta.description = meta.description || block.join(\" \").trim();\n    return meta;\n  } catch {\n    return meta;\n  }\n}\n\nfunction mcpDescription(cfg) {\n  if (!cfg || typeof cfg !== \"object\") return \"\";\n  if (typeof cfg.url === \"string\") return cfg.url;\n  if (typeof cfg.command === \"string\") {\n    const args = Array.isArray(cfg.args) ? \" \" + cfg.args.join(\" \") : \"\";\n    return (cfg.command + args).trim();\n  }\n  return \"\";\n}\n\nfunction scan(ws) {\n  const globalSettings = readJson(path.join(CLAUDE_DIR, \"settings.json\")) || {};\n  const globalConfig = readJson(CLAUDE_JSON) || {};\n  const localPath = path.join(ws, PROJECT_SETTINGS_REL);\n  const sharedPath = path.join(ws, SHARED_SETTINGS_REL);\n  // 坏掉的文件不能被当成「没有配置」：那样界面会显示成全部跟随全局，\n  // 用户再点一下就覆盖掉了。这里如实读，坏的单独报出来。\n  const localRead = readJsonStrict(localPath);\n  const local = localRead.value || {};\n  const shared = readJson(sharedPath) || {};\n\n  // 项目层：local 压过 shared；面板只写 local。\n  const projectLayer = Object.assign({}, shared, local);\n  for (const key of [\"enabledPlugins\", \"skillOverrides\"]) {\n    if (shared[key] || local[key]) {\n      projectLayer[key] = Object.assign({}, shared[key] || {}, local[key] || {});\n    }\n  }\n  if (Array.isArray(shared.deniedMcpServers) || Array.isArray(local.deniedMcpServers)) {\n    projectLayer.deniedMcpServers = [\n      ...(Array.isArray(shared.deniedMcpServers) ? shared.deniedMcpServers : []),\n      ...(Array.isArray(local.deniedMcpServers) ? local.deniedMcpServers : []),\n    ];\n  }\n\n  /* ---------------- plugins ---------------- */\n\n  const installed = installedPlugins();\n  const pluginIds = new Set(Object.keys(globalSettings.enabledPlugins || {}));\n  for (const id of Object.keys(installed)) pluginIds.add(id);\n\n  const plugins = [];\n  // 所有市场状态一次算完，插件多时不会重复 spawn git。\n  const markets = marketplacePrices();\n  for (const id of [...pluginIds].sort()) {\n    const at = id.lastIndexOf(\"@\");\n    const name = at > 0 ? id.slice(0, at) : id;\n    const marketplace = at > 0 ? id.slice(at + 1) : \"\";\n    const enabled = globalSettings.enabledPlugins && globalSettings.enabledPlugins[id];\n    const globalState = enabled === false ? \"off\" : enabled === true ? \"on\" : \"unknown\";\n    const projectState = getPluginState(projectLayer, id);\n    const info = installed[id];\n    plugins.push({\n      kind: \"plugin\",\n      id,\n      name,\n      marketplace,\n      installed: Boolean(info),\n      installPath: info ? info.installPath : \"\",\n      description: info ? pluginDescription(info.installPath) : \"\",\n      version: info ? info.version : \"\",\n      installedAt: info ? info.installedAt : \"\",\n      lastUpdated: info ? info.lastUpdated : \"\",\n      // 市场缓存的 git 状态（只读）。null 表示该市场不是 git 仓库或读不到。\n      // 它只说明「有没有拉取过远端、本地/远端各是哪个 commit」，不代表有没有新版。\n      market: installed[id] ? (markets.get(marketplace) || null) : null,\n      globalState,\n      projectState,\n      // 面板只能写 local；shared 是被仓库共享的团队配置，单独列出以便界面说明「跟随」会落到哪一层。\n      localState: getPluginState(local, id),\n      sharedState: getPluginState(shared, id),\n      effectiveState: effectiveState(projectState, globalState),\n    });\n  }\n\n  /* ---------------- mcp ---------------- */\n\n  const userMcp = globalConfig.mcpServers || {};\n  const globalConfigProject = findProjectEntry(globalConfig, ws) || {};\n  const localMcp = globalConfigProject.mcpServers || {};\n  const projectMcp = (readJson(path.join(ws, \".mcp.json\")) || {}).mcpServers || {};\n\n  // 插件自带的 MCP：plugin 包里的 .mcp.json，同样能被 deniedMcpServers 拦住。\n  const pluginMcp = {};\n  for (const [id, info] of Object.entries(installed)) {\n    if (!info.installPath) continue;\n    const cfg = readJson(path.join(info.installPath, \".mcp.json\"));\n    const at = id.lastIndexOf(\"@\");\n    const pluginName = at > 0 ? id.slice(0, at) : id;\n    for (const [name, value] of Object.entries(pluginServers(cfg))) {\n      if (!(name in pluginMcp)) pluginMcp[name] = { plugin: pluginName, config: value };\n    }\n  }\n\n  const mcpNames = new Set([\n    ...Object.keys(userMcp),\n    ...Object.keys(localMcp),\n    ...Object.keys(projectMcp),\n    ...Object.keys(pluginMcp),\n  ]);\n\n  const globalDenied = Array.isArray(globalSettings.deniedMcpServers)\n    ? globalSettings.deniedMcpServers\n    : [];\n\n  // 项目 .mcp.json 的审批结果同样写在 settings.local.json；团队层与全局层也可能\n  // 设过。布尔开关按 local > shared > 全局 取值，两个名单取并集——拒绝优先，\n  // 所以并集不会把某一层的拒绝「合并掉」。\n  const approvalLayer = (() => {\n    const out = {};\n    for (const layer of [globalSettings, shared, local]) {\n      if (layer.enableAllProjectMcpServers !== undefined) {\n        out.enableAllProjectMcpServers = layer.enableAllProjectMcpServers;\n      }\n      for (const key of [\"enabledMcpjsonServers\", \"disabledMcpjsonServers\"]) {\n        if (Array.isArray(layer[key])) {\n          out[key] = [...new Set([...(out[key] || []), ...layer[key]])];\n        }\n      }\n    }\n    return out;\n  })();\n\n  // 工作区信任与 /mcp 的手动开关都住在 ~/.claude.json 的项目条目里，\n  // 不在任何 settings 文件，所以前面几条读取路径都碰不到。\n  // hasTrustDialogAccepted 只有显式 true 才算信任；未设置、false 都按未信任处理。\n  const workspaceTrusted = globalConfigProject.hasTrustDialogAccepted === true;\n  // /mcp 里关掉的 server，键名是 disabledMcpServers（没有 Mcpjson）。\n  const runtimeDisabledInProject = Array.isArray(globalConfigProject.disabledMcpServers)\n    ? globalConfigProject.disabledMcpServers\n    : [];\n\n  const mcp = [...mcpNames].sort().map((name) => {\n    const scopes = [];\n    if (localMcp[name]) scopes.push(\"local\");\n    if (projectMcp[name]) scopes.push(\"project\");\n    if (userMcp[name]) scopes.push(\"user\");\n    if (pluginMcp[name]) scopes.push(\"plugin\");\n    const deniedGlobally = globalDenied.some((e) => e && e.serverName === name);\n    // local > project > user > plugin 是 Claude Code 的生效顺序\n    const scope = scopes[0] || \"user\";\n    const pluginEntry = pluginMcp[name];\n    const config = localMcp[name] || projectMcp[name] || userMcp[name]\n      || (pluginEntry && pluginEntry.config) || null;\n    const projectState = getMcpState(projectLayer, name);\n    const globalState = deniedGlobally ? \"off\" : \"on\";\n    // 审批只对来自项目 .mcp.json 的定义有意义；user/local/plugin 来源不弹这个窗。\n    const approval = projectMcp[name] ? getMcpApproval(approvalLayer, name) : null;\n    const projectDenied = getMcpState(projectLayer, name) === \"off\";\n    const blocked = projectMcp[name]\n      ? mcpBlockReason({\n          globalDenied: deniedGlobally,\n          projectDenied,\n          approval,\n          trusted: workspaceTrusted,\n          runtimeDisabled: runtimeDisabledInProject.includes(name),\n        })\n      : mcpBlockReason({ globalDenied: deniedGlobally, projectDenied, approval: null });\n    return {\n      kind: \"mcp\",\n      id: name,\n      name,\n      scope,\n      scopes,\n      plugin: pluginEntry ? pluginEntry.plugin : null,\n      description: mcpDescription(config),\n      globalState,\n      projectState,\n      localState: getMcpState(local, name),\n      sharedState: getMcpState(shared, name),\n      canEnable: !deniedGlobally,\n      projectDefined: Boolean(projectMcp[name]),\n      approval,\n      allApproved: approvalLayer.enableAllProjectMcpServers === true,\n      // null = 会连上；其余是卡住的原因，界面要照实说出来。\n      blocked,\n      effectiveState: blocked ? \"off\" : effectiveState(projectState, \"on\"),\n    };\n  });\n\n  /* ---------------- skills ---------------- */\n\n  // 嵌套 .claude：官方支持子目录里的技能与命令（monorepo 常见）。\n  // 根目录的 .claude 在 collectXxxEntries 里先扫，这里只补子目录，按路径去重。\n  const nestedClaudeDirs = findNestedClaudeDirs(ws, NEST_MAX_DEPTH);\n  const uniqueSkills = collectSkillEntries(ws, installed, nestedClaudeDirs);\n\n  const globalOverrides = globalSettings.skillOverrides || {};\n  const seen = new Map();\n  const skillRows = uniqueSkills.map((s) => {\n    // 全局层同样是四态，压成 on/off 会让「仅名称」看起来像完整启用。\n    const globalState = Object.prototype.hasOwnProperty.call(globalOverrides, s.name)\n      ? getSkillState(globalSettings, s.name)\n      : \"on\";\n    const projectState = getSkillState(projectLayer, s.name);\n    const row = {\n      kind: \"skill\",\n      id: s.name,\n      name: s.name,\n      // 目录名与 frontmatter 不一致时，界面上要能看出文件在哪。\n      dirName: s.dirName,\n      source: s.source,\n      plugin: s.plugin,\n      description: s.description || \"\",\n      // 嵌套 .claude 里的技能，让用户看得出它在哪个子项目里。\n      rel: describeRel(ws, s.path),\n      // 绝对路径：正文预览按它定位文件（readDoc 会拿它跟白名单比对）。\n      path: s.path,\n      globalState,\n      projectState,\n      localState: getSkillState(local, s.name),\n      sharedState: getSkillState(shared, s.name),\n      effectiveState: effectiveState(projectState, globalState),\n      controllable: s.source !== \"plugin\",\n    };\n    const key = s.name;\n    if (!seen.has(key)) seen.set(key, []);\n    seen.get(key).push(s.source);\n    return row;\n  });\n\n  /* ---------------- commands ---------------- */\n  // 命令与技能共用 skillOverrides（官方已把旧 .claude/commands 并入 skills），\n  // 所以状态读写完全复用同一套函数；差别只在「名字怎么来」和展示。\n  const uniqueCommands = collectCommandEntries(ws, installed, nestedClaudeDirs);\n\n  const commandRows = uniqueCommands.map((c) => {\n    const globalState = Object.prototype.hasOwnProperty.call(globalOverrides, c.name)\n      ? getSkillState(globalSettings, c.name)\n      : \"on\";\n    const projectState = getSkillState(projectLayer, c.name);\n    return {\n      kind: \"command\",\n      id: c.name,\n      name: c.name,\n      // 文件名就是命令名，另给相对路径方便定位。\n      rel: describeRel(ws, c.path),\n      path: c.path,\n      source: c.source,\n      plugin: c.plugin,\n      description: c.description || \"\",\n      globalState,\n      projectState,\n      localState: getSkillState(local, c.name),\n      sharedState: getSkillState(shared, c.name),\n      effectiveState: effectiveState(projectState, globalState),\n      controllable: c.source !== \"plugin\",\n    };\n  });\n\n  for (const row of skillRows) {\n    const sources = seen.get(row.name) || [];\n    row.shadowed = row.source === \"personal\" && sources.includes(\"project\");\n    if (row.controllable && sources.length > 1) {\n      row.effectiveSource = sources.includes(\"personal\") ? \"personal\" : \"project\";\n    } else if (!row.controllable) {\n      row.effectiveSource = \"plugin\";\n    } else {\n      row.effectiveSource = row.source;\n    }\n  }\n\n  /* ---------------- diagnostics ---------------- */\n\n  // 面板只列「当前存在的资源」，所以 local 里指向已消失资源的键会完全没有入口。\n  // 这里把它们找出来：stale 项可以一键清掉，其余只提示原因。\n  const diagnostics = [];\n  const seenDiag = new Set();\n  // 同名技能可能被多个来源列出（个人版与项目版、或多个插件共用 installPath），\n  // 诊断只该报一次。\n  const diag = (level, kind, id, name, message, fixable) => {\n    const key = level + \":\" + kind + \":\" + id;\n    if (seenDiag.has(key)) return;\n    seenDiag.add(key);\n    diagnostics.push({ level, kind, id, name, message, fixable: Boolean(fixable) });\n  };\n\n  // 配置文件坏了必须最优先报：这时列表里的一切都是「读不到」而不是「没设置」，\n  // 而且任何一次写入都会被拒绝（见 readForWrite）。\n  if (localRead.error) {\n    diag(\"error\", \"file\", PROJECT_SETTINGS_REL, \"settings.local.json\",\n      \"项目配置不是合法 JSON（\" + localRead.error + \"），面板不会写入，请先手动修复\", false);\n  }\n\n  const knownPlugins = new Set(plugins.map((p) => p.id));\n  for (const id of Object.keys(local.enabledPlugins || {})) {\n    if (!knownPlugins.has(id)) diag(\"stale\", \"plugin\", id, id, \"插件已不存在，本地仍保留开关\", true);\n  }\n  for (const p of plugins) {\n    if (!p.installed && p.globalState === \"on\") {\n      diag(\"warn\", \"plugin\", p.id, p.name, \"全局启用但本机未安装\", false);\n    }\n  }\n\n  const knownSkills = new Set(skillRows.map((r) => r.name).concat(commandRows.map((r) => r.name)));\n  for (const name of Object.keys(local.skillOverrides || {})) {\n    // 旧版本用目录名当键，遇到 frontmatter 改了 name 的技能就会留下一条\n    // Claude Code 根本不认的键；按残留报出来，用户才知道该清掉。\n    if (!knownSkills.has(name)) diag(\"stale\", \"skill\", name, name, \"技能或命令已不存在，本地仍保留开关\", true);\n  }\n  for (const r of skillRows) {\n    if (r.shadowed) diag(\"info\", \"skill\", r.id, r.name, \"项目版本被同名个人技能遮蔽\", false);\n  }\n  // 命令与技能写的是同一个 skillOverrides 键，所以「插件不可控」这类判定必须\n  // 两边合并成一条：同一项资源不该因为从哪个入口看而给出两种诊断。\n  const skillNames = new Set(skillRows.map((r) => r.name));\n  const commandNames = new Set(commandRows.map((r) => r.name));\n  const pluginLocked = [...skillRows, ...commandRows]\n    .filter((r) => r.controllable === false)\n    .filter((r) => Object.prototype.hasOwnProperty.call(local.skillOverrides || {}, r.name));\n  for (const r of pluginLocked) {\n    const what = skillNames.has(r.name) && commandNames.has(r.name) ? \"技能或命令\" : \"技能\";\n    diag(\"warn\", \"skill\", r.name, r.name, \"插件提供的\" + what + \"不受本地开关控制\", false);\n  }\n  // 同名命令与技能共用一个 skillOverrides 键：改任一边，两边一起变。\n  // 不提示的话，用户在「命令」里关掉 deploy，会觉得「技能」里的 deploy 也莫名关了。\n  for (const r of commandRows) {\n    if (skillNames.has(r.name)) {\n      diag(\"info\", \"command\", r.id, r.name, \"与同名技能共用一个开关，改动会同时影响两者\", false);\n    }\n  }\n\n  const knownMcp = new Set(mcpNames);\n  for (const entry of Array.isArray(local.deniedMcpServers) ? local.deniedMcpServers : []) {\n    if (entry && entry.serverName && !knownMcp.has(entry.serverName)) {\n      diag(\"stale\", \"mcp\", entry.serverName, entry.serverName, \"MCP 已不存在，本地仍保留禁用\", true);\n    }\n  }\n  for (const row of mcp) {\n    if (row.sharedState === \"off\") {\n      diag(\"warn\", \"mcp\", row.id, row.name, \"团队配置已禁用，本地无法解除\", false);\n    }\n    // 待审批是「看起来配了、其实没连」，比报错更难发现，必须单独提示。\n    if (row.approval === \"pending\") {\n      diag(\"warn\", \"mcp\", row.id, row.name, \"项目 .mcp.json 里定义但尚未批准，本次会话不会连接\", false);\n    }\n    // 批准了却没被信任，是比待审批更隐蔽的一种「假绿点」：文件里明明写着批准。\n    if (row.blocked === \"untrusted\") {\n      diag(\"warn\", \"mcp\", row.id, row.name,\n        \"已批准，但工作区尚未被信任，Claude Code 仍按待审批处理；在终端里运行一次 claude 并接受信任对话框\", false);\n    }\n    if (row.blocked === \"runtime-disabled\") {\n      diag(\"warn\", \"mcp\", row.id, row.name, \"在 /mcp 里被手动关闭了；要恢复请在 /mcp 里重新启用\", false);\n    }\n  }\n  if (!workspaceTrusted && mcp.some((r) => r.projectDefined)) {\n    // 一个工作区里可能有好几个 .mcp.json server，逐条说会刷屏，这里汇总一条。\n    diag(\"info\", \"workspace\", ws, \"工作区\",\n      \"本项目尚未被信任：.mcp.json 里 server 的批准不会生效（拒绝仍然生效）\", false);\n  }\n  // 审批名单和 deniedMcpServers 一样会留残留：.mcp.json 里删掉的 server\n  // 仍占着批准/拒绝名单，列表里看不到，重装同名 server 时会突然被自动拒绝。\n  const projectMcpNames = new Set(Object.keys(projectMcp));\n  for (const key of [\"enabledMcpjsonServers\", \"disabledMcpjsonServers\"]) {\n    for (const name of Array.isArray(local[key]) ? local[key] : []) {\n      if (!projectMcpNames.has(name)) {\n        diag(\"stale\", \"mcpApproval\", name, name,\n          \"项目 .mcp.json 里已没有这个 server，本地仍保留\" + (key === \"enabledMcpjsonServers\" ? \"批准\" : \"拒绝\") + \"记录\",\n          true);\n      }\n    }\n  }\n\n  return {\n    ok: true,\n    workspace: ws,\n    files: { local: localPath, shared: sharedPath },\n    pluginCount: plugins.length,\n    plugins,\n    mcp,\n    skills: skillRows,\n    commands: commandRows,\n    diagnostics,\n    // 界面要拿它解释「为什么批准了还没连上」。\n    workspaceTrusted,\n  };\n}\n\n/* ---------------- 记忆文件（只读） ---------------- */\n\n// Claude Code 按工作区路径生成会话目录名：非字母数字一律变 -。\n// D:\\projects\\notes\\cc-wrapped → D--projects-notes-cc-wrapped\nfunction memorySlug(ws) {\n  return path.resolve(ws).replace(/[^a-zA-Z0-9]/g, \"-\");\n}\n\n/**\n * auto memory 的实际落点。默认推导之外还有三种改写，按覆盖关系依次裁决，\n * 不是并列关系：\n *\n *   1. autoMemoryDirectory   显式指定后完全取代默认推导（绝对路径或 ~/ 开头）\n *   2. CLAUDE_CODE_PROJECT_DIR_NAME  把 <project> 换成固定名，路径变成\n *                              <config dir>/projects/<name>/memory（v2.1.234+）\n *   3. 默认                   <config dir>/projects/<slug>/memory\n *\n * autoMemoryDirectory 的读取顺序与 Claude Code 的 settings 优先级一致：\n * 项目 local > 项目 shared > user。项目层的值受 workspace trust 约束，且\n * blockReadsOutsideWorkingDirectories 开启时仓库指定的目录不被读取——这两种\n * 情况下我们不能假装知道落点，只能如实标出来。\n *\n * 只解析、不创建。界面要能说清「记忆到底存在哪」，否则启用自定义目录后，\n * 面板会对着空目录说「没有记忆」。\n */\nfunction settingsScopes(ws) {\n  return [\n    { scope: \"local\", file: path.join(ws, PROJECT_SETTINGS_REL) },\n    { scope: \"shared\", file: path.join(ws, SHARED_SETTINGS_REL) },\n    { scope: \"user\", file: path.join(CLAUDE_DIR, \"settings.json\") },\n  ];\n}\n\n/** 按 settings 优先级取第一个出现的单值键；返回 { value, scope } 或 null。 */\nfunction pickSetting(ws, key) {\n  for (const { scope, file } of settingsScopes(ws)) {\n    const settings = readJson(file);\n    if (settings && Object.prototype.hasOwnProperty.call(settings, key)) {\n      return { value: settings[key], scope };\n    }\n  }\n  return null;\n}\n\n/** 工作区是否被信任：`~/.claude.json` 的 projects[ws].hasTrustDialogAccepted。 */\nfunction workspaceTrusted(ws) {\n  const config = readJson(CLAUDE_JSON) || {};\n  const entry = findProjectEntry(config, ws);\n  return Boolean(entry && entry.hasTrustDialogAccepted === true);\n}\n\nfunction resolveAutoMemory(ws) {\n  const picked = pickSetting(ws, \"autoMemoryDirectory\");\n  const custom = picked && typeof picked.value === \"string\" ? picked.value.trim() : \"\";\n\n  if (custom) {\n    const isTilde = custom === \"~\" || custom.startsWith(\"~/\") || custom.startsWith(\"~\\\\\");\n    const dir = isTilde ? path.join(HOME, custom.slice(1)) : custom;\n    // 官方要求是绝对路径或 ~/ 开头。写成相对路径时 Claude Code 的行为没有文档，\n    // 这里按相对当前工作区解释，但把 valid 标成 false，界面一并说明。\n    const absolute = path.isAbsolute(dir);\n    // 项目层指定的目录受 workspace trust 约束；blockReadsOutsideWorkingDirectories\n    // 开启时仓库指定的目录一律不读。两种都按「不采用」处理并回落默认推导——\n    // 这不是猜测，官方明确说了不生效。\n    const perms = pickSetting(ws, \"permissions\");\n    const blockReads = Boolean(\n      perms && perms.value && typeof perms.value === \"object\"\n      && perms.value.blockReadsOutsideWorkingDirectories === true,\n    );\n    const trusted = workspaceTrusted(ws);\n    const ignoredBy = picked.scope !== \"user\" && !trusted\n      ? \"untrusted\"\n      : picked.scope !== \"user\" && blockReads\n        ? \"blocked-reads\"\n        : \"\";\n    if (ignoredBy) {\n      return {\n        dir: path.join(CLAUDE_DIR, \"projects\", memorySlug(ws), \"memory\"),\n        origin: \"autoMemoryDirectory-ignored\",\n        configured: custom,\n        valid: absolute,\n        scope: picked.scope,\n        ignoredBy,\n        explicit: false,\n      };\n    }\n    return {\n      dir: absolute ? path.resolve(dir) : path.resolve(ws, dir),\n      origin: \"autoMemoryDirectory\",\n      configured: custom,\n      valid: absolute,\n      scope: picked.scope,\n      ignoredBy: \"\",\n      explicit: true,\n    };\n  }\n\n  const fixedName = String(process.env.CLAUDE_CODE_PROJECT_DIR_NAME || \"\").trim();\n  if (fixedName) {\n    return {\n      dir: path.join(CLAUDE_DIR, \"projects\", fixedName, \"memory\"),\n      origin: \"project-dir-name\",\n      configured: fixedName,\n      valid: true,\n      scope: \"env\",\n      ignoredBy: \"\",\n      explicit: true,\n    };\n  }\n\n  return {\n    dir: path.join(CLAUDE_DIR, \"projects\", memorySlug(ws), \"memory\"),\n    origin: \"slug\",\n    configured: memorySlug(ws),\n    valid: true,\n    scope: \"derive\",\n    ignoredBy: \"\",\n    explicit: false,\n  };\n}\n\n/**\n * 自动记忆是否被关掉。关了之后 Claude 既不读也不写，目录里就算有文件也不生效，\n * 面板必须说出来——否则用户会以为记忆坏了。\n * 优先级：环境变量 > 项目 local/shared 的 autoMemoryEnabled > user settings。\n */\nfunction autoMemoryEnabled(ws) {\n  if (process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY === \"1\") return false;\n  const picked = pickSetting(ws, \"autoMemoryEnabled\");\n  return picked ? picked.value !== false : true;\n}\n\n// subagent 持久记忆的三个 scope（subagent frontmatter 写 memory: user|project|local）。\n// 它们在官方文档里明确属于 auto memory：结构同样是 MEMORY.md + topic 文件，\n// 同样受 autoMemoryEnabled / CLAUDE_CODE_DISABLE_AUTO_MEMORY 控制。\n//   user     ~/.claude/agent-memory/<agent>/\n//   project  <repo>/.claude/agent-memory/<agent>/\n//   local    <repo>/.claude/agent-memory-local/<agent>/\nconst AGENT_MEMORY_DIRS = [\n  { root: \"user\", rel: [\"agent-memory\"] },\n  { root: \"project\", rel: [\".claude\", \"agent-memory\"] },\n  { root: \"local\", rel: [\".claude\", \"agent-memory-local\"] },\n];\nconst AGENT_MEMORY_MAX_AGENTS = 40;\n\n/**\n * `~/.claude/memory/**\\/*.md` —— 社区约定的「全局记忆」目录。\n *\n * 它**不是**官方加载路径：Claude Code 只自动加载 `~/.claude/projects/<slug>/memory/`\n * （见 anthropics/claude-code#62026，用户报告这个目录「看着像官方的却没人读」）。\n * 社区普遍在这里放跨项目的偏好与约定，靠 `~/.claude/CLAUDE.md` 里写一条\n * 「session 开始读 memory/」来手动喂给模型。\n *\n * 形态和自动记忆一样（`MEMORY.md` 索引 + 主题文件），所以照常列出、可预览；\n * 来源单独标成 `legacy`，界面上必须说清它不是自动生效的那套。\n * 子目录（`personal/`、`domain/x/`、`tools/` 等）是各工具自己的分法，一并列出。\n */\nconst LEGACY_MEMORY_MAX_FILES = 300;\n\nfunction listLegacyMemory(push) {\n  const root = path.join(CLAUDE_DIR, \"memory\");\n  let count = 0;\n  const walk = (dir, depth) => {\n    if (depth > 6 || count >= LEGACY_MEMORY_MAX_FILES) return;\n    let entries;\n    try {\n      entries = fs.readdirSync(dir, { withFileTypes: true });\n    } catch {\n      return;\n    }\n    for (const entry of entries) {\n      if (count >= LEGACY_MEMORY_MAX_FILES) return;\n      const full = path.join(dir, entry.name);\n      if (entry.isDirectory()) {\n        if (entry.isSymbolicLink()) continue;\n        walk(full, depth + 1);\n      } else if (entry.isFile() && entry.name.endsWith(\".md\")) {\n        // 展示路径相对 CLAUDE_DIR（`memory/...`），用户一眼看出它不在当前工作区。\n        push(\"legacy\", CLAUDE_DIR, full);\n        count += 1;\n      }\n    }\n  };\n  walk(root, 0);\n}\n\n/**\n * 扫 `.claude/rules/*.md`。\n *\n * 两层的目录位置并不对称，容易搞错：\n *   项目  <ws>/.claude/rules/\n *   用户  <config dir>/rules/        ← 注意：不是 <config dir>/.claude/rules\n *\n * 官方语义：用户级规则所有项目生效，但**优先级低于项目级**，同名冲突时项目赢。\n * `root` 决定展示路径相对谁，这样 `~/.claude/rules/x.md` 显示成 `rules/x.md`，\n * 和工作区里的 `.claude/rules/x.md` 一眼能分开。\n */\nfunction listRuleFiles(rulesDir, root, source, push) {\n  let entries = [];\n  try {\n    entries = fs.readdirSync(rulesDir, { withFileTypes: true });\n  } catch {\n    // 没有 rules 目录是常态\n    return;\n  }\n  for (const entry of entries) {\n    if (entry.isFile() && entry.name.endsWith(\".md\")) {\n      push(source, root, path.join(rulesDir, entry.name));\n    }\n  }\n}\n\n/** 枚举 subagent 记忆目录；每个 agent 一个子目录，只取名字用于展示。 */\nfunction listAgentMemory(ws) {\n  const out = [];\n  const wsAbs = path.resolve(ws);\n  for (const { root, rel } of AGENT_MEMORY_DIRS) {\n    const base = root === \"user\"\n      ? path.join(CLAUDE_DIR, ...rel)\n      : path.join(wsAbs, ...rel);\n    let entries = [];\n    try {\n      entries = fs.readdirSync(base, { withFileTypes: true });\n    } catch {\n      // 没启用 subagent 记忆是常态\n      continue;\n    }\n    const agents = entries\n      .filter((e) => e.isDirectory())\n      .map((e) => e.name)\n      .sort()\n      .slice(0, AGENT_MEMORY_MAX_AGENTS);\n    for (const agent of agents) {\n      const dir = path.join(base, agent);\n      let files = [];\n      try {\n        files = fs.readdirSync(dir, { withFileTypes: true });\n      } catch {\n        continue;\n      }\n      const count = files.filter((e) => e.isFile() && e.name.endsWith(\".md\")).length;\n      out.push({\n        scope: root,\n        agent,\n        dir,\n        // 相对工作区（项目内）/ 相对 HOME（user scope），都兜不住就给绝对路径\n        rel: (() => {\n          const fromRoot = path.relative(root === \"user\" ? HOME : wsAbs, dir).replace(/\\\\/g, \"/\");\n          return fromRoot && !fromRoot.startsWith(\"..\") ? fromRoot : dir.replace(/\\\\/g, \"/\");\n        })(),\n        count,\n      });\n    }\n  }\n  return out;\n}\n\n/** 从 frontmatter / 一级标题里取展示用的标题与描述。只读文件开头。 */\n/**\n * 记忆文件的标题 / 描述 / 作用范围。\n *\n * `paths` 只对 rules 有意义（官方：`.claude/rules/*.md` 的 frontmatter 支持\n * 按路径限定生效范围），其余来源读到空数组。它决定这条规则是「全局生效」\n * 还是「只在某些目录下生效」——界面上要能看出来，否则用户不知道自己写的\n * 规则为什么在别的目录不生效。\n */\nfunction readMemoryMeta(file) {\n  const base = path.basename(file, \".md\");\n  try {\n    const head = fs.readFileSync(file, \"utf8\").slice(0, 8192);\n    let description = \"\";\n    let paths = [];\n    const fm = /^---\\r?\\n([\\s\\S]*?)\\r?\\n---/.exec(head);\n    if (fm) {\n      const line = /^description:\\s*(.+)$/m.exec(fm[1]);\n      if (line) description = line[1].trim().replace(/^[\"']|[\"']$/g, \"\");\n      paths = parseFrontmatterPaths(fm[1]);\n    }\n    const h1 = /^#\\s+(.+)$/m.exec(head);\n    return { title: h1 ? h1[1].trim() : base, description, paths };\n  } catch {\n    return { title: base, description: \"\", paths: [] };\n  }\n}\n\n/** `paths:` 支持两种写法：行内数组 `[a, b]` 与块状列表（每行 `- a`）。 */\nfunction parseFrontmatterPaths(block) {\n  const inline = /^paths:\\s*\\[(.*)\\]\\s*$/m.exec(block);\n  if (inline) {\n    return inline[1].split(\",\").map((s) => s.trim().replace(/^[\"']|[\"']$/g, \"\")).filter(Boolean);\n  }\n  // 块状：paths: 之后逐行 `- xxx`，遇到非缩进行就停。\n  const lines = block.split(/\\r?\\n/);\n  const start = lines.findIndex((l) => /^paths:\\s*$/.test(l));\n  if (start < 0) return [];\n  const out = [];\n  for (let i = start + 1; i < lines.length; i++) {\n    const item = /^\\s*-\\s*(.+)$/.exec(lines[i]);\n    if (item) {\n      out.push(item[1].trim().replace(/^[\"']|[\"']$/g, \"\"));\n      continue;\n    }\n    if (!/^\\s*$/.test(lines[i])) break;\n  }\n  return out;\n}\n\n/**\n * 收集当前工作区相关的全部记忆文件，只读不改。\n *\n * 四类来源：\n *   auto     auto memory 目录（默认 <config dir>/projects/<slug>/memory，可被\n *            autoMemoryDirectory 或 CLAUDE_CODE_PROJECT_DIR_NAME 改写，见\n *            resolveAutoMemory）\n *   agent    subagent 的持久记忆目录，按 scope 分 user / project / local\n *   project  <ws>/CLAUDE.md、<ws>/.claude/CLAUDE.md，以及上级目录链上的 CLAUDE.md\n *   user     <config dir>/CLAUDE.md\n *\n * 返回的 path 是绝对路径，随后 memoryRead 会重新收集一遍并只认这个白名单，\n * 所以外部无法借这个动作读任意文件。\n */\nfunction collectMemory(ws) {\n  const files = [];\n  const seen = new Set();\n\n  const push = (source, root, file, agent) => {\n    const abs = path.resolve(file);\n    if (seen.has(abs)) return;\n    let st;\n    try {\n      st = fs.statSync(abs);\n    } catch {\n      return;\n    }\n    if (!st.isFile()) return;\n    seen.add(abs);\n    const meta = readMemoryMeta(abs);\n    // 展示路径：在 root 之内就相对 root，否则相对 HOME（避免三个同名\n    // CLAUDE.md 排在一起分不清是工作区里的还是全局的）。\n    let rel = path.relative(root, abs).replace(/\\\\/g, \"/\");\n    if (!rel || rel.startsWith(\"..\")) {\n      const fromHome = path.relative(HOME, abs).replace(/\\\\/g, \"/\");\n      // 配了 CLAUDE_CONFIG_DIR 时全局文件不在 HOME 下，相对路径会是一串 ..，\n      // 这时直接给绝对路径，用户复制去编辑器才打得开。\n      rel = fromHome.startsWith(\"..\") ? abs.replace(/\\\\/g, \"/\") : \"~/\" + fromHome;\n    }\n    files.push({\n      source,\n      name: path.basename(abs),\n      rel,\n      path: abs,\n      title: meta.title,\n      description: meta.description,\n      // 只有 rules 会带：空的表示全局生效。\n      paths: meta.paths,\n      size: st.size,\n      mtime: st.mtimeMs,\n      // 仅 subagent 记忆有；界面用它区分「哪个 agent 的记忆」\n      agent: agent || \"\",\n    });\n  };\n\n  // 项目记忆：Claude Code 会从工作区向上逐级读取 CLAUDE.md。\n  // 层级限死，避免磁盘根目录上的杂项被算进来。\n  let dir = path.resolve(ws);\n  for (let depth = 0; depth < 12; depth++) {\n    push(\"project\", dir, path.join(dir, \"CLAUDE.md\"));\n    push(\"project\", dir, path.join(dir, \".claude\", \"CLAUDE.md\"));\n    const parent = path.dirname(dir);\n    if (parent === dir) break;\n    dir = parent;\n  }\n  // 规则目录（官方：CLAUDE.md 的拆分形式，一个主题一个文件）。\n  // 两层都要扫：项目级压过用户级，冲突时项目赢——只扫项目那层等于把\n  // 「所有项目都生效」的那批规则藏起来了。注意两层的目录位置不对称。\n  listRuleFiles(path.join(path.resolve(ws), \".claude\", \"rules\"), path.resolve(ws), \"project\", push);\n  listRuleFiles(path.join(CLAUDE_DIR, \"rules\"), CLAUDE_DIR, \"user-rule\", push);\n\n  push(\"user\", CLAUDE_DIR, path.join(CLAUDE_DIR, \"CLAUDE.md\"));\n\n  // 社区约定的全局记忆目录：不是官方加载路径，但确实存在、社区在写。\n  listLegacyMemory(push);\n\n  // 主会话 auto memory。落点由 resolveAutoMemory 裁决，可能已被\n  // autoMemoryDirectory / CLAUDE_CODE_PROJECT_DIR_NAME 改到别处。\n  const auto = resolveAutoMemory(ws);\n  const autoDir = auto.dir;\n  try {\n    for (const entry of fs.readdirSync(autoDir, { withFileTypes: true })) {\n      if (entry.isFile() && entry.name.endsWith(\".md\")) {\n        push(\"auto\", autoDir, path.join(autoDir, entry.name));\n      }\n    }\n  } catch {\n    // 这个工作区还没有自动记忆，目录不存在是正常的\n  }\n\n  // subagent 持久记忆：每个 agent 一个目录，同样收录 MEMORY.md 与 topic 文件。\n  // 它们由 subagent 通过 Read/Write/Edit 写入，和主会话 auto memory 是两套目录。\n  const agents = listAgentMemory(ws);\n  for (const agent of agents) {\n    const source = \"agent-\" + agent.scope;\n    let entries = [];\n    try {\n      entries = fs.readdirSync(agent.dir, { withFileTypes: true });\n    } catch {\n      continue;\n    }\n    for (const entry of entries) {\n      if (entry.isFile() && entry.name.endsWith(\".md\")) {\n        push(source, agent.dir, path.join(agent.dir, entry.name), agent.agent);\n      }\n    }\n  }\n\n  // 自动记忆里 MEMORY.md 是索引，排最前；其余按修改时间倒序。\n  // user-rule 排在 project 之后：生效时项目规则压过它，展示顺序跟着优先级走。\n  const order = {\n    auto: 0,\n    \"agent-project\": 1,\n    \"agent-local\": 2,\n    \"agent-user\": 3,\n    legacy: 4,\n    project: 5,\n    \"user-rule\": 6,\n    user: 7,\n  };\n  files.sort((a, b) => {\n    if (order[a.source] !== order[b.source]) return order[a.source] - order[b.source];\n    if (a.source === \"auto\") {\n      if (a.name === \"MEMORY.md\") return -1;\n      if (b.name === \"MEMORY.md\") return 1;\n      return b.mtime - a.mtime;\n    }\n    // subagent 目录里 MEMORY.md 也排最前，其次同一 agent 聚在一起\n    if (a.source.startsWith(\"agent-\")) {\n      if (a.agent !== b.agent) return String(a.agent).localeCompare(String(b.agent));\n      if (a.name === \"MEMORY.md\") return -1;\n      if (b.name === \"MEMORY.md\") return 1;\n      return b.mtime - a.mtime;\n    }\n    // 社区全局记忆：索引排最前，其余按相对路径（子目录自然聚在一起）。\n    if (a.source === \"legacy\") {\n      if (a.name === \"MEMORY.md\") return -1;\n      if (b.name === \"MEMORY.md\") return 1;\n      return a.rel.localeCompare(b.rel);\n    }\n    return a.rel.localeCompare(b.rel);\n  });\n\n  return {\n    ok: true,\n    workspace: path.resolve(ws),\n    slug: memorySlug(ws),\n    autoDir,\n    // 「记忆实际存在哪」是这页最常被问的问题：来源与是否显式覆盖都带出去，\n    // 否则改用 autoMemoryDirectory 之后，面板会对着空目录说「没有记忆」。\n    autoMemory: {\n      origin: auto.origin,\n      configured: auto.configured,\n      valid: auto.valid,\n      scope: auto.scope,\n      ignoredBy: auto.ignoredBy,\n      enabled: autoMemoryEnabled(ws),\n    },\n    agents,\n    autoExists: files.some((f) => f.source === \"auto\"),\n    files,\n  };\n}\n\nconst MEMORY_READ_LIMIT = 512 * 1024;\n\n/** 按字符累加字节截断：直接切 Buffer 会把多字节字符拦腰截断，末尾变成乱码替换符。 */\nfunction truncateUtf8(raw, limit) {\n  if (Buffer.byteLength(raw, \"utf8\") <= limit) return { content: raw, truncated: false };\n  let used = 0;\n  let cut = 0;\n  for (const ch of raw) {\n    const size = Buffer.byteLength(ch, \"utf8\");\n    if (used + size > limit) break;\n    used += size;\n    cut += ch.length;\n  }\n  return { content: raw.slice(0, cut), truncated: true };\n}\n\nfunction readMemory(ws, target) {\n  const list = collectMemory(ws);\n  const file = list.files.find((f) => f.path === path.resolve(String(target || \"\")));\n  if (!file) throw new Error(\"记忆文件不存在，或不在可读范围内\");\n  const raw = fs.readFileSync(file.path, \"utf8\");\n  // 字节数与列表里的 size 用同一口径（stat 的 size 就是 UTF-8 字节数）；\n  // 用 raw.length 会按 UTF-16 计数，中文文件在列表和正文里显示成两个数字。\n  const { content, truncated } = truncateUtf8(raw, MEMORY_READ_LIMIT);\n  return {\n    ok: true,\n    file: {\n      source: file.source,\n      name: file.name,\n      rel: file.rel,\n      path: file.path,\n      title: file.title,\n      agent: file.agent,\n      // 只有 rules 会带：详情区据此显示作用范围。\n      paths: file.paths || [],\n      size: file.size,\n      truncated,\n      content,\n    },\n  };\n}\n\n/* ---------------- 技能 / 命令正文（只读） ---------------- */\n\n/**\n * 只读预览某个技能或命令的 Markdown 正文。\n *\n * 和 memoryRead 一样走白名单：重新扫一遍当前工作区，只认这次列出来的文件路径。\n * 不能让界面传任意路径来读——那等于给插件开了一个读全盘的接口。\n */\nfunction readDoc(ws, target) {\n  const wanted = path.resolve(String(target || \"\"));\n  const hit = scanDocSources(ws).find((f) => path.resolve(f.path) === wanted);\n  if (!hit) throw new Error(\"技能或命令不存在，或不在可读范围内\");\n  const raw = fs.readFileSync(hit.path, \"utf8\");\n  const { content, truncated } = truncateUtf8(raw, MEMORY_READ_LIMIT);\n  return {\n    ok: true,\n    doc: {\n      kind: hit.kind,\n      name: hit.name,\n      source: hit.source,\n      plugin: hit.plugin || \"\",\n      rel: describeRel(ws, hit.path),\n      path: hit.path,\n      size: Buffer.byteLength(raw, \"utf8\"),\n      truncated,\n      content,\n    },\n  };\n}\n\n/**\n * 诊断区的「清理残留」对所有类型都传 state=inherit，审批也一样：\n * inherit 在这里就是「把这两个名单里的这一条删掉」，等价于回到待审批。\n * 统一在这里转一次，清理路径就不用为审批开特例。\n */\nfunction approvalStateForCleanup(state) {\n  return state === \"inherit\" ? \"pending\" : state;\n}\n\nfunction set(ws, kind, id, state) {\n  const localPath = path.join(ws, PROJECT_SETTINGS_REL);\n  const current = readForWrite(localPath);\n  let next;\n  let effective;\n  if (kind === \"plugin\") next = setPluginState(current, id, state);\n  else if (kind === \"mcp\") next = setMcpState(current, id, state);\n  else if (kind === \"skill\") next = setSkillState(current, id, state);\n  // 命令与技能写同一个键，只是入口不同；行为完全一致。\n  else if (kind === \"command\") next = setSkillState(current, id, state);\n  else if (kind === \"mcpApproval\") {\n    const out = setMcpApproval(current, id, approvalStateForCleanup(state));\n    next = out.settings;\n    effective = out.effective;\n  } else throw new Error(\"未知类型：\" + kind);\n  writeJsonAtomic(localPath, next);\n  return { ok: true, file: localPath, settings: next, effective };\n}\n\n/** 一次写完多条：同类型共用一个文件，避免每行起一次子进程。 */\nfunction setMany(ws, opsJson) {\n  let ops;\n  try {\n    ops = JSON.parse(opsJson);\n  } catch {\n    throw new Error(\"批量操作的参数不是合法 JSON\");\n  }\n  if (!Array.isArray(ops) || ops.length === 0) throw new Error(\"批量操作为空\");\n  if (ops.length > 500) throw new Error(\"单次批量操作不能超过 500 项\");\n\n  const localPath = path.join(ws, PROJECT_SETTINGS_REL);\n  let next = readForWrite(localPath);\n  let applied = 0;\n  for (const op of ops) {\n    if (!op || typeof op !== \"object\") continue;\n    const { kind, id, state } = op;\n    if (kind === \"plugin\") next = setPluginState(next, id, state);\n    else if (kind === \"mcp\") next = setMcpState(next, id, state);\n    else if (kind === \"skill\") next = setSkillState(next, id, state);\n    else if (kind === \"command\") next = setSkillState(next, id, state);\n    else if (kind === \"mcpApproval\") {\n      next = setMcpApproval(next, id, approvalStateForCleanup(state)).settings;\n    }\n    else throw new Error(\"未知类型：\" + kind);\n    applied += 1;\n  }\n  writeJsonAtomic(localPath, next);\n  return { ok: true, file: localPath, applied, settings: next };\n}\n\n/* ---------------- MCP 连接自检（会真的启动 server） ---------------- */\n\n// scan 是「按配置推演会不会连上」，这里补的是「让 Claude Code 真的试一次」。\n// 两者会不一致，而这正是它存在的理由：推演讲不清的失败原因（命令不存在、\n// 启动即崩、握手超时）只有实际连一次才知道。\n//\n// 代价必须记住：**它真的会拉起 server 进程**，所以只能由用户手动触发，\n// 绝不能塞进刷新流程。\n/** server 名要交给 shell，先挡住能改变命令结构或越界的字符。 */\nfunction assertServerName(name) {\n  // 允许常见的 server 命名（含 scoped 包的 @ / : 与路径分隔），但不允许空白、\n  // 引号、分号、重定向、$ 和反引号——任何一个都能改写命令行。\n  if (typeof name !== \"string\" || !/^[A-Za-z0-9._:@/-]+$/.test(name)) {\n    throw new Error(\"server 名含有无法安全传给命令行的字符：\" + String(name));\n  }\n  // 单独的 . / .. 会被当成路径，虽然这里只是拼命令，仍一并挡掉。\n  if (name === \".\" || name === \"..\") throw new Error(\"server 名不合法：\" + name);\n  // 首字符是 `-` 会被 CLI 当成选项解析：`claude mcp get -x` 里的 `-x` 不是\n  // server 名。中间与末尾的 `-` 是正常写法（my-server），只挡开头。\n  if (name.startsWith(\"-\")) throw new Error(\"server 名不能以 - 开头（会被当成命令行选项）：\" + name);\n}\n\n/** 把 `claude mcp get` 的输出翻成状态。纯函数，便于单测覆盖各分支。 */\nfunction parseProbeOutput(out) {\n  const lines = String(out || \"\").split(/\\r?\\n/);\n  const statusLine = lines.find((line) => /^\\s*Status:/.test(line)) || \"\";\n  const issueLine = lines.find((line) => /^\\s*Issue:/.test(line)) || \"\";\n  const detail = issueLine.replace(/^\\s*Issue:\\s*/, \"\").trim();\n\n  // 状态符号是 Claude Code 的输出契约；文字兜底一层，免得换了符号就全成 unknown。\n  let status = \"unknown\";\n  if (/^\\s*Status:\\s*✔/.test(statusLine) || /Connected/i.test(statusLine)) status = \"connected\";\n  else if (/^\\s*Status:\\s*✘/.test(statusLine) || /Failed to connect/i.test(statusLine)) status = \"failed\";\n  else if (/^\\s*Status:\\s*⏸/.test(statusLine) || /Pending approval/i.test(statusLine)) status = \"pending\";\n  else if (/^\\s*Status:\\s*⊘/.test(statusLine) || /Disabled for this project/i.test(statusLine)) status = \"disabled\";\n  // 整行都没有 Status 说明命令没跑起来（找不到 CLI 时就是这样）。\n  else if (!statusLine) status = \"no-cli\";\n\n  return { status, detail: detail || (status === \"no-cli\" ? \"找不到 claude 命令或输出无法解析\" : \"\") };\n}\n\nfunction probeMcp(ws, name) {\n  assertServerName(name);\n  const started = Date.now();\n  const r = spawnSync(\"claude mcp get \" + name, {\n    cwd: ws,\n    encoding: \"utf8\",\n    timeout: 60000,\n    windowsHide: true,\n    // Windows 上 claude 是 .cmd 包装，不起 shell 找不到可执行文件。\n    shell: true,\n  });\n  const elapsedMs = Date.now() - started;\n\n  if (r.error) {\n    const code = r.error.code || \"\";\n    if (code === \"ENOENT\") {\n      return { ok: true, name, status: \"no-cli\", detail: \"找不到 claude 命令\", elapsedMs };\n    }\n    if (code === \"ETIMEDOUT\") {\n      return { ok: true, name, status: \"timeout\", detail: \"60 秒内没有返回\", elapsedMs };\n    }\n    return { ok: true, name, status: \"error\", detail: String(r.error.message || code), elapsedMs };\n  }\n\n  const parsed = parseProbeOutput(String(r.stdout || \"\") + \"\\n\" + String(r.stderr || \"\"));\n  return { ok: true, name, status: parsed.status, detail: parsed.detail, elapsedMs };\n}\n\n/* ---------------- 输出 ----------------\n *\n * 结果默认走 stdout。但宿主的 exec 在 stdout 较大时**会破坏内容**（实测 MatrixHub\n * 70KB 的输出被截出一段结构错误但语法合法的 JSON：`workspace` 的值变成 files.local\n * 的路径，中间 `\",\"files\":{\"local\":\"` 整段消失），解析出来就是「没有返回有效结果」。\n * 所以调用方可以传 `--out <file>`：脚本把完整结果写进文件，stdout 只回一个\n * `{ok:true,out:\"<file>\"}` 小标记。文件路径由插件数据目录提供，不经过 stdout。 */\nfunction emit(result, outFile) {\n  if (outFile) {\n    fs.mkdirSync(path.dirname(outFile), { recursive: true });\n    fs.writeFileSync(outFile, JSON.stringify(result), \"utf8\");\n    process.stdout.write(JSON.stringify({ ok: result.ok !== false, out: outFile }));\n    return;\n  }\n  process.stdout.write(JSON.stringify(result));\n}\n\n/** 把 `--out <file>` 从参数里摘出来，剩下的按位置参数处理。 */\nfunction splitOut(argv) {\n  const args = [];\n  let out = \"\";\n  for (let i = 0; i < argv.length; i++) {\n    if (argv[i] === \"--out\") {\n      out = argv[++i] || \"\";\n    } else if (argv[i].startsWith(\"--out=\")) {\n      out = argv[i].slice(\"--out=\".length);\n    } else {\n      args.push(argv[i]);\n    }\n  }\n  return { args, out };\n}\n\nfunction main() {\n  const { args, out } = splitOut(process.argv.slice(2));\n  const argv = args;\n  const action = argv[0];\n  const ws = argv[1];\n  if (action === \"setMany\") {\n    if (!ws) throw new Error(\"用法：config-io.mjs setMany <workspace> <json>\");\n    if (!fs.existsSync(ws)) throw new Error(\"工作区不存在：\" + ws);\n    emit(setMany(ws, argv[2] || \"[]\"), out);\n    return;\n  }\n  if (action === \"probe\") {\n    if (!ws) throw new Error(\"用法：config-io.mjs probe <workspace> <serverName>\");\n    if (!fs.existsSync(ws)) throw new Error(\"工作区不存在：\" + ws);\n    emit(probeMcp(ws, argv[2]), out);\n    return;\n  }\n  const [, , kind, id, state] = argv;\n  if (!action || !ws) throw new Error(\"用法：config-io.mjs scan <workspace> | set <workspace> <kind> <id> <state> | memory <workspace> | memoryRead <workspace> <file> | probe <workspace> <serverName>\");\n  if (!fs.existsSync(ws)) throw new Error(\"工作区不存在：\" + ws);\n  let result = null;\n  if (action === \"scan\") result = scan(ws);\n  else if (action === \"set\") result = set(ws, kind, id, state);\n  else if (action === \"memory\") result = collectMemory(ws);\n  else if (action === \"memoryRead\") result = readMemory(ws, argv[2]);\n  else if (action === \"doc\") result = readDoc(ws, argv[2]);\n  if (!result) throw new Error(\"未知动作：\" + action);\n  emit(result, out);\n}\n\ntry {\n  main();\n} catch (err) {\n  // 出错时同样走 emit：--out 模式下必须把错误写进文件，否则界面只能拿到\n  // 那个小标记，看不到真正的失败原因。\n  const fail = { ok: false, error: String((err && err.message) || err) };\n  try {\n    const { out } = splitOut(process.argv.slice(2));\n    emit(fail, out);\n  } catch {\n    process.stdout.write(JSON.stringify(fail));\n  }\n  process.exitCode = 1;\n}\n";

const CSS = `
.wc-root { height: 100%; min-height: 0; position: relative; display: flex; flex-direction: column; color: inherit; background: transparent; font-size: 13px; line-height: 1.5; overflow: hidden; }
.wc-head { flex: none; display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 10px 12px; border-bottom: 1px solid rgba(127,127,127,.16); }
.wc-title { font-size: 13px; font-weight: 600; }
.wc-center .wc-title { font-size: 16px; }
.wc-refresh { font: inherit; font-size: 12px; padding: 3px 10px; border-radius: 7px; border: 1px solid rgba(127,127,127,.35); background: transparent; color: inherit; cursor: pointer; }
.wc-refresh:disabled { opacity: .55; cursor: default; }
.wc-scroll { flex: 1; min-height: 0; overflow-y: auto; overscroll-behavior: contain; padding: 12px 12px 20px; box-sizing: border-box; }
.wc-center .wc-scroll { width: 100%; max-width: none; padding: 0 32px 36px; box-sizing: border-box; }
.wc-page-fixed { flex: none; padding: 0 32px; }
.wc-page-head { flex: none; display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 18px 32px 14px; }
.wc-page-head-main { display: flex; align-items: center; gap: 12px; min-width: 0; }
.wc-page-head-actions { flex: none; display: flex; align-items: center; gap: 6px; }
.wc-page-title { font-size: 22px; font-weight: 600; letter-spacing: -.01em; white-space: nowrap; }
/* 收起态：整条压扁成一行，标题右边挂概览 chips，把纵向空间还给列表 */
.wc-head-collapsed { padding: 10px 32px; border-bottom: 1px solid rgba(127,127,127,.16); }
/* 分隔线贴着标题走，留白放到线下方——收起后页头只剩一条标题行，
   原本由统计区撑开的呼吸空间要补回来，否则列表直接顶着分隔线。 */
.wc-head-collapsed + .wc-page-fixed + .wc-center-scroll { padding-top: 22px; }
.wc-head-collapsed .wc-page-title { font-size: 15px; }
.wc-head-chips { display: flex; align-items: center; gap: 6px; min-width: 0; overflow: hidden; }
.wc-chip { flex: none; padding: 2px 9px; border-radius: 999px; background: rgba(127,127,127,.09); font-size: 11.5px; line-height: 18px; opacity: .85; white-space: nowrap; }
.wc-chip-accent { background: rgba(79,140,255,.15); opacity: 1; }
.wc-chip-warn { background: rgba(217,83,79,.14); color: #c92a2a; opacity: 1; }
.wc-icon-btn { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 26px; height: 26px; padding: 0; border: 1px solid transparent; border-radius: 7px; background: transparent; color: inherit; cursor: pointer; opacity: .6; }
.wc-icon-btn:hover { opacity: 1; background: rgba(127,127,127,.09); }
.wc-caret-glyph { display: block; width: 0; height: 0; border-left: 4px solid transparent; border-right: 4px solid transparent; border-top: 5px solid currentColor; transition: transform .15s ease; }
.wc-caret-glyph.wc-up { transform: rotate(180deg); }
.wc-page-sub { margin: 0 0 18px; font-size: 12px; opacity: .6; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wc-toolbar { display: flex; gap: 10px; margin: 0 0 18px; }
.wc-detail-bar { display: flex; gap: 10px; }
.wc-toolbar-row { margin: 0 0 18px; }
.wc-search { flex: 1; min-width: 0; font: inherit; font-size: 13px; padding: 7px 11px; border: 1px solid rgba(127,127,127,.22); border-radius: 8px; background: rgba(127,127,127,.04); color: inherit; outline: none; }
.wc-search:focus { border-color: rgba(79,140,255,.5); }
.wc-filter { flex: none; font: inherit; font-size: 12px; padding: 7px 12px; border: 1px solid rgba(127,127,127,.22); border-radius: 8px; background: transparent; color: inherit; cursor: pointer; }
.wc-filter.wc-on { background: rgba(79,140,255,.14); border-color: rgba(79,140,255,.4); font-weight: 600; }
.wc-center .wc-row { padding: 12px 0; }
.wc-center .wc-name { font-size: 14px; }
.wc-center .wc-meta { font-size: 11.5px; }
.wc-center .wc-sec h3 { font-size: 13px; }
.wc-center .wc-card { padding: 0 14px; }
.wc-center .wc-stat-num { font-size: 26px; }
.wc-center-layout { display: grid; grid-template-columns: 200px minmax(0, 1fr); gap: 24px; align-items: start; }
/* 导航收起后折成一条图标栏：仍能一键切类别，否则收起等于把导航弄丢。 */
.wc-center-layout.wc-layout-nav-collapsed { grid-template-columns: 46px minmax(0, 1fr); gap: 14px; }
.wc-nav-rail { position: sticky; top: 0; display: flex; flex-direction: column; align-items: stretch; gap: 3px; }
.wc-rail-toggle { display: flex; align-items: center; justify-content: center; height: 24px; padding: 0; border: 0; border-radius: 6px; background: transparent; color: inherit; cursor: pointer; opacity: .5; }
.wc-rail-toggle:hover { opacity: 1; background: rgba(127,127,127,.09); }
.wc-rail-caret { display: block; width: 0; height: 0; border-top: 4px solid transparent; border-bottom: 4px solid transparent; border-left: 5px solid currentColor; }
.wc-rail-item { font: inherit; font-size: 11px; line-height: 1.2; padding: 8px 0; border: 0; border-radius: 8px; background: transparent; color: inherit; cursor: pointer; opacity: .62; }
.wc-rail-item:hover { background: rgba(127,127,127,.08); opacity: 1; }
.wc-rail-item.wc-on { background: rgba(79,140,255,.14); opacity: 1; font-weight: 600; }
/* 展开态用「向左收」的箭头，和窄栏里的「向右展」配对，不沿用顶部那对上下箭头。 */
.wc-nav-head .wc-caret-glyph { border-top: 5px solid transparent; border-bottom: 5px solid transparent; border-right: 5px solid currentColor; border-left: 0; }
.wc-nav-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; padding: 0 4px 4px 12px; }
.wc-nav-head-title { font-size: 11px; letter-spacing: .04em; opacity: .45; }
.wc-nav { display: flex; flex-direction: column; gap: 2px; position: sticky; top: 0; }
.wc-nav-item { display: flex; align-items: center; justify-content: space-between; gap: 8px; font: inherit; font-size: 13px; text-align: left; padding: 9px 12px; border: 0; border-radius: 9px; background: transparent; color: inherit; cursor: pointer; }
.wc-nav-item:hover { background: rgba(127,127,127,.06); }
.wc-nav-item.wc-on { background: rgba(79,140,255,.12); font-weight: 600; }
.wc-nav-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wc-nav-counts { flex: none; display: inline-flex; align-items: center; gap: 5px; font-size: 11px; font-weight: 400; }
.wc-nav-num { opacity: .5; }
.wc-nav-badge { padding: 0 5px; border-radius: 999px; background: rgba(79,140,255,.18); color: inherit; font-size: 10.5px; line-height: 16px; }
.wc-nav-item:not(.wc-on) .wc-nav-badge { background: rgba(79,140,255,.12); opacity: .8; }
.wc-detail { min-width: 0; }
.wc-detail .wc-sec { margin: 0; }
/* 记忆属于「看」而不是「改」，和三类开关之间拉一条分隔线，避免误读成一个开关类别 */
.wc-nav-sep { height: 1px; margin: 8px 6px; background: rgba(127,127,127,.16); }
.wc-mem { display: flex; flex-direction: column; gap: 10px; }
.wc-mem-head { display: flex; align-items: center; gap: 10px; }
.wc-mem-modes { margin-left: 4px; }
.wc-mem-count { font-size: 12px; font-weight: 600; }
.wc-mem-dir { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11px; opacity: .45; }
.wc-mem-head .wc-seg { flex: none; }
.wc-mem-grid { display: grid; grid-template-columns: minmax(0, 292px) minmax(0, 1fr); gap: 24px; align-items: start; }
.wc-mem-list { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.wc-mem-item { display: flex; flex-direction: column; gap: 2px; font: inherit; text-align: left; padding: 8px 10px; border: 0; border-radius: 9px; background: transparent; color: inherit; cursor: pointer; }
.wc-mem-item:hover { background: rgba(127,127,127,.06); }
.wc-mem-item.wc-on { background: rgba(79,140,255,.12); }
.wc-mem-line1 { display: flex; align-items: center; gap: 6px; min-width: 0; }
.wc-mem-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12.5px; }
.wc-mem-meta { font-size: 10.5px; opacity: .45; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wc-mem-tag { flex: none; padding: 0 6px; border-radius: 999px; font-size: 10.5px; line-height: 16px; background: rgba(127,127,127,.1); opacity: .8; }
.wc-mem-tag-auto { background: rgba(79,140,255,.16); opacity: 1; }
.wc-mem-tag-project { background: rgba(46,160,67,.16); opacity: 1; }
/* subagent 记忆在语义上是 auto memory 的延伸：同色系、不同深浅，靠标签文字区分 scope。 */
.wc-mem-tag-agent-project { background: rgba(79,140,255,.10); opacity: 1; }
.wc-mem-tag-agent-local { background: rgba(150,120,255,.14); opacity: 1; }
.wc-mem-tag-agent-user { background: rgba(79,140,255,.10); opacity: 1; }
/* 社区约定的全局记忆：用虚边框区分——它不是 Claude Code 自动加载的那套。 */
.wc-mem-tag-legacy { background: rgba(230,150,40,.12); opacity: 1; border: 1px dashed rgba(230,150,40,.45); }
/* 用户规则：官方路径，但优先级低于项目规则，用另一种底色区分。 */
.wc-mem-tag-user-rule { background: rgba(120,140,200,.16); opacity: 1; }
/* 自动记忆落点被设置改写时露出来：默认推导下不占位，避免每屏都多一行噪音。 */
.wc-mem-origin { flex: none; font-size: 10.5px; opacity: .55; padding: 0 6px; border-radius: 999px; border: 1px dashed rgba(127,127,127,.4); white-space: nowrap; }
.wc-mem-origin-bad { color: #c92a2a; border-color: rgba(201,42,42,.5); }
/* 子代理名字：等宽、弱化，和标题区分开又不抢主体。 */
.wc-mem-agent { flex: none; max-width: 120px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 10.5px; opacity: .6; }
/* 列表和正文是两件事，拉一条细线分开；正文再限制行宽，超宽屏上一行不至于太长。 */
.wc-mem-detail { min-width: 0; padding-left: 24px; border-left: 1px solid rgba(127,127,127,.12); }
.wc-mem-body { min-width: 0; max-width: 720px; display: flex; flex-direction: column; gap: 6px; }
.wc-mem-body-head { display: flex; align-items: center; gap: 8px; min-width: 0; }
.wc-mem-body-title { font-size: 14px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wc-mem-body-meta { margin-left: auto; flex: none; font-size: 11px; opacity: .45; }
.wc-mem-path { margin: 0; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 10.5px; opacity: .55; word-break: break-all; user-select: text; }
/* 规则的 paths 作用范围：紧跟在路径下面，不抢正文的视觉位置。 */
.wc-mem-scope { margin: 3px 0 0; font-size: 10.5px; opacity: .6; }
.wc-mem-warn { margin: 0; font-size: 11px; color: #c92a2a; }
.wc-mem-md { min-width: 0; padding: 14px 16px; border: 1px solid rgba(127,127,127,.14); border-radius: 10px; font-size: 12.5px; line-height: 1.65; user-select: text; }
.wc-mem-md > :first-child { margin-top: 0; }
.wc-mem-md > :last-child { margin-bottom: 0; }
/* 记忆页两栏各自滚动：正文再长，左侧文件列表也停在原地。
   .wc-scroll-fixed 由中央视图在「记忆」类别下挂到滚动容器上。 */
.wc-center-scroll.wc-scroll-fixed { overflow: hidden; display: flex; flex-direction: column; }
.wc-scroll-fixed .wc-body { flex: 1; min-height: 0; }
.wc-scroll-fixed .wc-center-layout { height: 100%; align-items: stretch; }
.wc-scroll-fixed .wc-detail { min-height: 0; display: flex; flex-direction: column; }
.wc-scroll-fixed .wc-mem { flex: 1; min-height: 0; }
.wc-scroll-fixed .wc-mem-grid { flex: 1; min-height: 0; align-items: stretch; }
.wc-scroll-fixed .wc-mem-list, .wc-scroll-fixed .wc-mem-detail { overflow-y: auto; overscroll-behavior: contain; }
.wc-scroll-fixed .wc-mem-detail { padding-right: 8px; }
.wc-mem-grid.wc-mem-grid-single { grid-template-columns: minmax(0, 1fr); }
.wc-mem-grid-single .wc-mem-detail { padding-left: 0; border-left: 0; }
.wc-mem-grid-single .wc-mem-body { max-width: 900px; }
/* 只留列表时把它放宽一点：一行能放下完整文件名和日期。 */
.wc-mem-grid.wc-mem-grid-listonly { grid-template-columns: minmax(0, 1fr); }
.wc-mem-grid-listonly .wc-mem-list { max-width: 520px; }
/* 记忆正文的 Markdown 排版来自共用层。这个插件整页用中性 rgba 而非 token 体系，
 * 所以色值直接给中性值；字号比报告正文小一档（记忆是辅助阅读）。 */
${markdownCss("wc", {
  border: "rgba(127,127,127,.3)",
  raised: "rgba(127,127,127,.09)",
  muted: "rgba(127,127,127,.85)",
  accent: "#4c8dff",
  fontSize: "12px",
})}
.wc-mem-md a { color: #4c8dff; text-decoration: none; }
.wc-mem-md a:hover { text-decoration: underline; }
@media (max-width: 880px) {
  /* 上下堆叠时左分隔线没有任何意义，换成顶部细线。 */
  .wc-mem-grid { grid-template-columns: 1fr; }
  .wc-mem-detail { padding-left: 0; padding-top: 10px; border-left: 0; border-top: 1px solid rgba(127,127,127,.12); }
  .wc-mem-body { max-width: none; }
  /* 窄屏一列排下来，各自滚动会把两段都压得很矮，退回整页滚动。 */
  .wc-center-scroll.wc-scroll-fixed { display: block; overflow-y: auto; }
  .wc-scroll-fixed .wc-center-layout { height: auto; }
  .wc-scroll-fixed .wc-mem { height: auto; }
  .wc-scroll-fixed .wc-mem-grid { flex: none; height: auto; }
  .wc-scroll-fixed .wc-mem-list, .wc-scroll-fixed .wc-mem-detail { overflow: visible; padding-right: 0; }
}
/* 窄屏：导航翻到顶部做横向滚动条，详情独占一行 */
@media (max-width: 880px) {
  .wc-center-layout { grid-template-columns: 1fr; gap: 14px; }
  /* 窄屏导航变成顶部横条，收起后的窄栏也退回一行，但入口必须留着，否则收不回来。 */
  .wc-center-layout.wc-layout-nav-collapsed { grid-template-columns: 1fr; }
  .wc-nav-head { padding: 0 2px; }
  .wc-nav-head-title { display: none; }
  .wc-nav-rail { width: 100%; height: 30px; }
  .wc-rail-caret { border-top: 0; border-left: 4px solid transparent; border-right: 4px solid transparent; border-bottom: 5px solid currentColor; }
  .wc-nav { position: static; flex-direction: row; overflow-x: auto; padding-bottom: 2px; }
  .wc-nav-item { flex: none; padding: 6px 10px; font-size: 12px; }
  .wc-nav-sep { align-self: center; width: 1px; height: 16px; margin: 0 4px; }
}
.wc-path { margin: 0 0 12px; font-size: 11px; opacity: .6; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wc-sec { margin: 14px 0; }
.wc-sec-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin: 0 0 6px 2px; }
.wc-sec-head h3 { margin: 0; font-size: 12px; font-weight: 600; opacity: .7; }
/* 容器查询挂在 tabbar 上而不是页面根：根上有一个 position:fixed 的全屏遮罩
   （.wc-dd-scrim），加 container-type 会把它变成包含块，遮罩就只盖住侧栏了。 */
.wc-tabbar { flex: none; padding: 10px 12px 0; container-type: inline-size; }
.wc-tabbar .wc-tabs { margin: 0; }
.wc-tabs { display: flex; gap: 4px; margin: 0 0 10px; padding: 3px; background: rgba(127,127,127,.06); border-radius: 9px; }
.wc-compact .wc-tabs { margin: 0; }
.wc-tab { flex: 1; min-width: 0; font: inherit; font-size: 12px; padding: 6px 4px; border: 0; border-radius: 7px; background: transparent; color: inherit; cursor: pointer; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.wc-tab.wc-on { background: rgba(127,127,127,.16); font-weight: 600; }
/* 侧栏拖窄后四个页签放不下「插件（11）」这种标签：整段被省略号吃掉反而更难认。
   窄于阈值时只留类别名，条数收起来——条数在中央视图和导航里都还看得到。
   阈值按**容器宽度**算（container-type: inline-size 量的是内容盒，已扣掉
   tabbar 左右各 12px 的 padding）：实测外层 330px（容器 306px）时四个标签
   带条数刚好放得下，326px 起就溢出，所以取 310 留几像素余量。 */
@container (max-width: 310px) {
  .wc-tab-count { display: none; }
}
/* 再窄一点连字号也收：四个两字标签各占 1/4，12px 在 220px 宽下就贴边了。 */
@container (max-width: 240px) {
  .wc-tab { font-size: 11px; padding: 6px 2px; }
}
.wc-card { background: rgba(127,127,127,.055); border: 1px solid rgba(127,127,127,.14); border-radius: 10px; padding: 0 12px; }
.wc-compact .wc-card { padding: 0 10px; }
.wc-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 10px 0; border-bottom: 1px solid rgba(127,127,127,.12); }
.wc-row:last-child { border-bottom: 0; }
.wc-main { flex: 1; min-width: 0; }
.wc-name { font-size: 13px; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wc-meta { margin-top: 1px; font-size: 11px; opacity: .55; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wc-desc { margin-top: 2px; font-size: 11.5px; opacity: .68; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; word-break: break-word; }
/* 分段控件：结构与 ARIA 来自共用包 ccgui-plugin-shared/segmented，
   类名固定 wc-seg / wc-seg-item，选中态是 is-on。
   这里是**连体式**（overflow: hidden + 相邻分隔线），与其余三个插件的分离式不同——
   本插件面板最窄，每项省掉左右内边距才能放下五档技能。形态差异是有意的，
   所以共用层只统一结构与类名，样式仍归本文件。 */
.wc-seg { display: flex; flex: none; border: 1px solid rgba(127,127,127,.26); border-radius: 7px; overflow: hidden; background: rgba(127,127,127,.05); }
.wc-seg-item { font: inherit; font-size: 12px; padding: 5px 10px; border: 0; background: transparent; color: inherit; cursor: pointer; white-space: nowrap; }
.wc-seg-item + .wc-seg-item { border-left: 1px solid rgba(127,127,127,.22); }
.wc-seg-item.is-on { background: rgba(79,140,255,.16); font-weight: 600; }
.wc-seg-item:disabled { opacity: .38; cursor: default; }
.wc-seg-item:focus-visible { outline: 2px solid rgba(79,140,255,.55); outline-offset: -2px; }
/* 侧栏窄：技能四态改成下拉，省下的宽度全给名字。
   结构与类名来自共用包 ccgui-plugin-shared/dropdown，类名固定 wc-dd-*；
   配色归本插件，沿用本文件通篇的 rgba(127,127,127,.x) 中性写法。 */
.wc-dd { position: relative; --wc-pop: #ffffff; --wc-pop-line: rgba(127,127,127,.24); --wc-pop-shadow: 0 8px 24px rgba(0,0,0,.18); }
.dark .wc-dd, html.dark .wc-dd { --wc-pop: #17191c; --wc-pop-line: rgba(255,255,255,.14); --wc-pop-shadow: 0 8px 24px rgba(0,0,0,.5); }
.wc-dd-trigger { display: inline-flex; align-items: center; gap: 5px; max-width: 96px; font: inherit; font-size: 12px; padding: 4px 6px; border: 1px solid rgba(127,127,127,.26); border-radius: 7px; background: rgba(127,127,127,.05); color: inherit; cursor: pointer; }
.wc-dd-trigger:disabled { opacity: .38; cursor: default; }
.wc-dd.is-open .wc-dd-trigger { border-color: rgba(79,140,255,.55); }
.wc-dd-value { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wc-dd-value.is-empty { opacity: .55; }
.wc-dd-caret { flex: none; width: 0; height: 0; border-left: 3px solid transparent; border-right: 3px solid transparent; border-top: 4px solid currentColor; opacity: .55; }
.wc-dd.is-open .wc-dd-caret { transform: rotate(180deg); }
/* 菜单必须是浮层（绝对定位）：行内展开会撑高这一行，整块列表跟着跳动。
   底色用本文件自己的 --wc-pop，不再写 var(--color-background-primary-default, #232326)
   ——那个宿主变量的兜底值是深色，宿主没给值时浅色主题下菜单就是一块黑底。 */
.wc-dd-scrim { position: fixed; inset: 0; z-index: 40; }
.wc-dd-menu { position: absolute; right: 0; top: calc(100% + 4px); z-index: 41; min-width: 112px; max-height: 260px; overflow-y: auto; display: flex; flex-direction: column; gap: 1px; padding: 4px; border-radius: 8px; background: var(--wc-pop); border: 1px solid var(--wc-pop-line); box-shadow: var(--wc-pop-shadow); }
.wc-dd.is-up .wc-dd-menu { top: auto; bottom: calc(100% + 4px); }
.wc-dd-group { padding: 4px 9px 2px; font-size: 10.5px; font-weight: 600; opacity: .55; user-select: none; white-space: nowrap; }
.wc-dd-item { display: flex; align-items: center; gap: 6px; font-size: 11.5px; padding: 4px 9px; border-radius: 5px; cursor: pointer; outline: none; white-space: nowrap; }
.wc-dd-item.is-active { background: rgba(127,127,127,.16); }
.wc-dd-item.is-disabled { opacity: .38; cursor: default; }
.wc-dd-item.is-disabled.is-active { background: transparent; }
.wc-dd-label { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wc-dd-check { flex: none; font-size: 11px; color: #4f8cff; opacity: 0; }
.wc-dd-item[aria-selected="true"] .wc-dd-check { opacity: 1; }
.wc-dd-empty { padding: 6px 9px; font-size: 11.5px; opacity: .55; }
.wc-seg-unknown { padding: 0; }
/* 未知取值那格只有一个 span，不是按钮，分隔线规则不适用 */
.wc-seg-unknown .wc-seg-item { display: inline-block; }
/* 项目 .mcp.json 的审批：和「禁用」并排的第二根轴 */
.wc-row-actions { flex: none; display: flex; flex-direction: column; align-items: flex-end; gap: 4px; }
.wc-approval { display: flex; align-items: center; gap: 5px; }
.wc-appr-dot { font-size: 10.5px; line-height: 16px; padding: 0 7px; border-radius: 999px; background: rgba(127,127,127,.12); opacity: .8; white-space: nowrap; }
.wc-appr-pending { background: rgba(230,150,40,.18); color: #b26a00; opacity: 1; }
.wc-appr-approved { background: rgba(46,160,67,.16); opacity: 1; }
.wc-appr-rejected { background: rgba(217,83,79,.16); color: #c92a2a; opacity: 1; }
.wc-appr-btn { font: inherit; font-size: 10.5px; padding: 1px 6px; border: 1px solid rgba(127,127,127,.24); border-radius: 6px; background: transparent; color: inherit; cursor: pointer; opacity: .6; white-space: nowrap; }
.wc-appr-btn:hover { opacity: 1; }
.wc-appr-btn:disabled { opacity: .3; cursor: default; }
.wc-badge { flex: none; font-size: 11px; padding: 4px 9px; border-radius: 10px; background: rgba(127,127,127,.14); opacity: .8; }
/* MCP 连接自检：和审批同一种朴素长相，只靠文字区分结果 */
.wc-probe { display: flex; align-items: center; gap: 5px; }
.wc-probe-dot { font-size: 10.5px; line-height: 16px; padding: 0 7px; border-radius: 999px; background: rgba(127,127,127,.12); opacity: .8; white-space: nowrap; cursor: default; }
/* 插件展开后的版本信息：键值表 + 更新命令。只在中央视图展开态出现。 */
.wc-facts { margin: 8px 0 4px; padding: 10px 12px; border-radius: 9px; background: rgba(127,127,127,.05); }
.wc-fact-list { display: grid; grid-template-columns: auto 1fr; gap: 4px 14px; margin: 0 0 10px; }
.wc-fact { display: contents; }
.wc-fact dt { font-size: 11.5px; opacity: .55; }
.wc-fact dd { margin: 0; font-size: 12px; }
.wc-fact-note { margin: 0 0 6px; font-size: 11.5px; opacity: .6; }
.wc-cmd { display: inline-block; margin: 0 0 8px; padding: 4px 8px; border-radius: 6px; background: rgba(127,127,127,.12); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11.5px; user-select: text; }
/* 技能 / 命令正文预览。和记忆正文同一套排版，只是高度收一点，别把列表顶太远。 */
.wc-doc { margin: 8px 0 4px; padding: 10px 12px; border-radius: 9px; background: rgba(127,127,127,.05); }
.wc-doc-path { margin: 0 0 8px; font-size: 11px; opacity: .5; user-select: text; word-break: break-all; }
.wc-doc-warn { margin: 0 0 8px; font-size: 11.5px; opacity: .7; }
.wc-doc-empty { margin: 8px 0 4px; font-size: 12px; opacity: .55; }
.wc-doc-md { max-height: 360px; overflow-y: auto; }
.wc-probe-connected { color: #2f9e44; opacity: 1; }
.wc-probe-failed, .wc-probe-error, .wc-probe-timeout { color: #d9534f; opacity: 1; }
.wc-probe-btn { font: inherit; font-size: 10.5px; padding: 1px 6px; border: 1px solid rgba(127,127,127,.24); border-radius: 6px; background: transparent; color: inherit; cursor: pointer; opacity: .6; white-space: nowrap; }
.wc-probe-btn:hover { opacity: 1; }
.wc-empty { margin: 10px 0; font-size: 12px; opacity: .5; }
.wc-err { margin: 8px 0; color: #d9534f; white-space: pre-wrap; }
.wc-note { margin: 8px 0; color: #2f9e44; }
.wc-tip { margin: 18px 0 0; padding-top: 10px; border-top: 1px solid rgba(127,127,127,.14); font-size: 11px; opacity: .65; }
.wc-glyph { display: inline-flex; align-items: center; gap: 4px; width: auto; height: auto; color: inherit; }
.wc-glyph-text { font-size: 11px; font-weight: 500; }
.wc-fold { margin-top: 8px; }
.wc-fold-head { font: inherit; font-size: 12px; width: 100%; text-align: left; padding: 7px 10px; border: 1px solid rgba(127,127,127,.14); border-radius: 9px; background: rgba(127,127,127,.04); color: inherit; cursor: pointer; opacity: .7; }
.wc-fold-head:hover { opacity: 1; }
.wc-pick { display: flex; flex-direction: column; align-items: flex-start; gap: 1px; width: 100%; text-align: left; font: inherit; padding: 9px 0; border: 0; border-bottom: 1px solid rgba(127,127,127,.12); background: transparent; color: inherit; cursor: pointer; }
.wc-pick:last-child { border-bottom: 0; }
.wc-pick:hover { opacity: .8; }
.wc-dot { display: inline-block; width: 6px; height: 6px; border-radius: 50%; margin-right: 6px; vertical-align: middle; background: rgba(127,127,127,.4); }
.wc-dot.on { background: #37b24d; }
.wc-dot.name-only, .wc-dot.user-invocable-only { background: #f59f00; }
.wc-dot.off { background: rgba(127,127,127,.45); }
/* 列数写死过 3：加了第 4 类（命令）后第四张卡会掉到第二行、孤零零占一列。
   用 auto-fit 让列数跟着类别数走，以后再增类别也不用改这里。 */
.wc-stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 12px; margin: 0 0 18px; }
.wc-stat { padding: 12px 14px; border: 1px solid rgba(127,127,127,.14); border-radius: 10px; background: rgba(127,127,127,.04); }
.wc-stat-num { font-size: 22px; font-weight: 600; line-height: 1.2; }
.wc-stat-label { margin-top: 2px; font-size: 12px; opacity: .6; }
/* 操作反馈：盒子与两态来自共用层。原来底色兜底是 var(--color-background-primary-default, #232326)
 * ——兜底值是深色，宿主不给 token 时浅色主题下就是一块黑底。共用层统一成中性值。 */
${toastCss("wc", {
  border: "rgba(127,127,127,.24)",
  surface: "#ffffff",
  darkSurface: "#17191c",
  text: "inherit",
  ok: "var(--color-text-success, #2f9e44)",
  bad: "var(--color-text-error-primary, #d9534f)",
  fontSize: "12px",
  zIndex: "10",
  names: { ok: "wc-toast-ok", err: "wc-toast-err" },
})}
/* 提示栈贴在面板底部，父容器是定位上下文。 */
.wc-settings { padding: 4px 0; font-size: 13px; }
.wc-check { display: flex; align-items: center; gap: 8px; cursor: pointer; }
.wc-check input { width: 15px; height: 15px; }
.wc-settings-note { margin: 8px 0 0; font-size: 12px; opacity: .6; }
.wc-bulk { display: flex; align-items: center; gap: 8px; margin: 0 0 12px; flex-wrap: wrap; }
.wc-bulk-btn { font: inherit; font-size: 12px; padding: 6px 11px; border: 1px solid rgba(127,127,127,.22); border-radius: 8px; background: transparent; color: inherit; cursor: pointer; white-space: nowrap; }
.wc-bulk-btn:hover:not(:disabled) { background: rgba(127,127,127,.06); }
.wc-bulk-btn:disabled { opacity: .4; cursor: default; }
.wc-bulk-btn.wc-danger { border-color: rgba(217,83,79,.5); color: #c92a2a; }
.wc-bulk-confirm { padding: 8px 11px; border: 1px solid rgba(217,83,79,.35); border-radius: 9px; background: rgba(217,83,79,.06); }
.wc-bulk-text { flex: 1; min-width: 0; font-size: 12px; }

/* ---------- 诊断 ---------- */
.wc-diag { margin: 0 0 18px; padding: 12px 14px; border: 1px solid rgba(217,83,79,.28); border-radius: 10px; background: rgba(217,83,79,.05); }
.wc-diag-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 8px; }
.wc-diag-title { font-size: 12px; font-weight: 600; }
.wc-diag-list { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 5px; }
.wc-diag-item { display: flex; gap: 8px; align-items: baseline; font-size: 12px; }
.wc-diag-name { flex: none; font-weight: 500; }
.wc-diag-msg { opacity: .65; }
.wc-diag-info { opacity: .75; }
.wc-diag-stale .wc-diag-msg { color: #c92a2a; opacity: .85; }
.wc-diag-error .wc-diag-msg { color: #c92a2a; opacity: .9; }
.wc-diag-mini { width: 100%; box-sizing: border-box; text-align: left; font: inherit; font-size: 11.5px; margin: 0 0 10px; padding: 7px 10px; border: 1px solid rgba(217,83,79,.28); border-radius: 8px; background: rgba(217,83,79,.05); color: inherit; cursor: pointer; }
.wc-diag-mini:hover { background: rgba(217,83,79,.09); }

/* ---------- 生效链路 ---------- */
.wc-item { border-bottom: 1px solid rgba(127,127,127,.12); }
.wc-item:last-child { border-bottom: 0; }
.wc-item > .wc-row { border-bottom: 0; }
.wc-main-click { cursor: pointer; }
.wc-main-click:hover { opacity: .85; }
.wc-caret { float: right; margin-left: 8px; font-size: 10px; opacity: .45; }
.wc-flow { padding: 0 0 12px; }
.wc-flow-chain { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.wc-flow-step { display: inline-flex; flex-direction: column; gap: 1px; padding: 6px 10px; border: 1px solid rgba(127,127,127,.18); border-radius: 8px; background: rgba(127,127,127,.04); }
.wc-flow-label { font-size: 10px; opacity: .55; }
.wc-flow-value { font-size: 12px; font-weight: 500; }
.wc-flow-strong { border-color: rgba(79,140,255,.4); background: rgba(79,140,255,.1); }
.wc-flow-arrow { font-size: 11px; opacity: .4; }
.wc-flow-note { margin: 8px 0 0; font-size: 11.5px; line-height: 1.5; opacity: .62; }

/* ---------- 反馈（行为来自 feedback-ui，外观来自共用视觉层 feedback-style） ----------
 * 原来这里手抄了 20 行：圆角 9px、按钮 32px、字号 12px，和别的插件都对不上
 * （工作志 34px、每日热点 36px、斜杠面板 26px）。现在尺寸与交互统一由
 * feedbackCss 生成，这里只映射色值。 */
${feedbackCss("wc", {
  border: "rgba(127,127,127,.22)",
  // 外框卡片。本插件整页跟随宿主、反馈区外面没有别的卡片垫底，
  // 所以卡片自己深浅各给一个值（与 gt / wl / lc 同色），六张卡片才一致。
  // 只写白底会在深色宿主下变成一块白板；只写半透明灰则会和另外三个插件分叉。
  card: "#ffffff",
  cardDark: "#17191c",
  // 输入框与卡片同底（透明，由卡片出底色）。
  surface: "transparent",
  raised: "rgba(127,127,127,.08)",
  text: "inherit",
  muted: "rgba(127,127,127,.8)",
  accent: "#4c8dff",
  ok: "#37b24d",
  bad: "#e03131",
  radius: "7px",
})}
.wc-fb-hint { font-size: 12px; opacity: .6; }
`;

export default function activate(ctx) {
  const { createElement: h, useEffect, useState, useRef } = ctx.react;

  const store = { ws: "", manual: false, data: null, loading: false, error: "", note: "", busy: "", activeKind: "plugin", query: "", onlyOverridden: false, settings: {}, showDesc: false, headCollapsed: true, navCollapsed: false, mem: null, memFile: null, memLoading: false, memFileLoading: false, memError: "", probes: {}, docs: {} };
  const subs = new Set();

  // 反馈网络层来自共用库：endpoint 与 pluginId 都只从常量来，
  // 请求体里的 pluginId 与 User-Agent 不可能错位。
  let feedbackNet = null;
  function getFeedbackNet() {
    if (!feedbackNet) {
      feedbackNet = createFeedbackNet(ctx, {
        endpoint: FEEDBACK_ENDPOINT,
        pluginId: PLUGIN_ID,
        timeoutMs: FEEDBACK_TIMEOUT_MS,
      });
    }
    return feedbackNet;
  }

  function hostAppVersion() {
    try {
      return ctx && ctx.host && typeof ctx.host.appVersion === "string" ? ctx.host.appVersion : "";
    } catch {
      return "";
    }
  }

  function set(patch) {
    Object.assign(store, patch);
    for (const fn of subs) fn();
  }

  // 设置可能在用户已经点过开关之后才读回来；以用户那次操作为准。
  let settingsTouched = false;

  async function saveSettings(patch) {
    settingsTouched = true;
    // 默认收起：列表优先。只有用户明确展开过（存了 false）才恢复展开。
    const next = Object.assign({ showDesc: false, headCollapsed: true, navCollapsed: false }, store.settings, patch);
    set({
      settings: next,
      showDesc: Boolean(next.showDesc),
      headCollapsed: Boolean(next.headCollapsed),
      navCollapsed: Boolean(next.navCollapsed),
    });
    try {
      await ctx.storage.set(SETTINGS_KEY, next);
    } catch {
      // 宿主拒绝持久化时保留本次会话内的状态
    }
  }

  void (async () => {
    try {
      const saved = await ctx.storage.get(SETTINGS_KEY);
      if (settingsTouched || !saved || typeof saved !== "object") return;
      set({
        settings: saved,
        showDesc: Boolean(saved.showDesc),
        // 旧版本没存过这个键时按默认值（收起）处理，Boolean(undefined) 会误判成展开。
        headCollapsed: saved.headCollapsed !== false,
        navCollapsed: saved.navCollapsed === true,
      });
    } catch {
      // 没有保存过设置时沿用默认值
    }
  })();

  function useStore() {
    const [, force] = useState(0);
    useEffect(() => {
      const fn = () => force((x) => x + 1);
      subs.add(fn);
      return () => { subs.delete(fn); };
    }, []);
    return store;
  }

  const joinPath = (dir, rel) =>
    String(dir).replace(/\\/g, "/").replace(/\/+$/, "") + "/" + rel;

  // 脚本内容没变时不再重写：每次切状态都写一遍磁盘没有必要，
  // 也会让「插件数据目录被外部同步」这类场景出现无谓冲突。
  let scriptReady = false;

  async function ensureScript() {
    if (scriptReady) return;
    const existing = await ctx.documentStorage.readText(SCRIPT_REL);
    if (existing && existing.content === SCAN_SOURCE) {
      scriptReady = true;
      return;
    }
    await ctx.documentStorage.writeTextAtomic(
      SCRIPT_REL,
      SCAN_SOURCE,
      existing ? existing.version : null,
    );
    scriptReady = true;
  }

  let resultSeq = 0;

  async function runIo(args, timeoutMs) {
    await ensureScript();
    const loc = await ctx.documentStorage.getLocation();
    // 结果一律通过文件回传：宿主的 exec 在大 stdout 上会破坏内容（实测 70KB 的
    // scan 输出被截出一段语法合法但结构错误的 JSON），stdout 只留一个小标记。
    //
    // 文件名必须每次唯一：中央页签在轮询、用户还可能同时点刷新，共用同一个
    // 文件时后一次会先删掉前一次刚写好的结果，两边都读到空。用完即删。
    const outRel = RESULT_PREFIX + (++resultSeq) + "-" + Date.now() + ".json";
    const outAbs = joinPath(loc.path, outRel);
    const res = await ctx.bridge.invoke("plugin_exec_run", {
      bin: "node",
      args: [joinPath(loc.path, SCRIPT_REL)].concat(args, ["--out", outAbs]),
      timeoutMs: timeoutMs || IO_TIMEOUT_MS,
    });
    const stdout = String((res && res.stdout) || "");
    const stderr = String((res && res.stderr) || "").trim();
    const marker = parseOutput(stdout);

    // 优先读文件：完整结果在这里，不受 stdout 体积限制。
    let parsed = null;
    try {
      const doc = await ctx.documentStorage.readText(outRel);
      if (doc && typeof doc.content === "string" && doc.content) {
        parsed = parseOutput(doc.content);
      }
    } catch {
      parsed = null;
    } finally {
      // 读到就删：这些文件每轮刷新都会产生一个，留着只会越积越多。
      try { await ctx.documentStorage.remove(outRel); } catch { /* ignore */ }
    }
    // 文件读不到时退回 stdout：`{ok:false,error}` 这类小结果脚本会直接打出来，
    // 不带 out 字段。带 out 的标记本身没有内容，不能拿来当结果。
    if (!parsed && marker && marker.out === undefined) parsed = marker;

    if (!parsed) {
      // 把退出码与两路的开头都带出来，否则用户和我们只能对着黑盒猜。
      const code = res && res.code !== undefined ? res.code : (res && res.exitCode);
      const head = (text) => (text ? String(text).trim().slice(0, 200).replace(/\s+/g, " ") : "");
      const bits = [];
      if (code !== undefined && code !== null) bits.push("退出码 " + code);
      if (head(stdout)) bits.push("stdout: " + head(stdout));
      if (head(stderr)) bits.push("stderr: " + head(stderr));
      if (!bits.length) bits.push("没有任何输出");
      throw new Error("配置脚本没有返回有效结果（" + bits.join("；") + "）");
    }
    if (!parsed.ok) throw new Error(parsed.error || "配置脚本执行失败");
    return parsed;
  }

  // 每次扫描递增；只有最后一次发出的请求才允许写回结果。
  // 否则快速切工作区时，先发的慢请求会把后发的结果盖掉。
  let scanSeq = 0;

  async function refresh(ws) {
    if (!ws) return;
    const seq = ++scanSeq;
    // 自检结果只对「扫描时的配置」成立；重新扫描就得作废，
    // 否则改完审批后旧结论会一直挂在行上。
    // 正文预览不在这里清：它读的是文件内容，和本次扫描结果无关，
    // 每次刷新都作废会让展开过的行重新读一遍盘。
    set({ loading: true, error: "", probes: {} });
    try {
      const data = await runIo(["scan", ws], SCAN_TIMEOUT_MS);
      if (seq !== scanSeq) return;
      set({ data, loading: false });
    } catch (err) {
      if (seq !== scanSeq) return;
      set({ loading: false, data: null, error: String((err && err.message) || err) });
    }
  }

  /**
   * 宿主当前会话的工作区。
   * CC GUI 的工作区是「当前会话所在目录」：切会话标签就等于换工作区，
   * 同一工作区下的多个会话共用同一个目录。拿不到时返回空串。
   */
  async function hostWorkspace() {
    try {
      if (!ctx.workspace || typeof ctx.workspace.getMetadata !== "function") return "";
      const meta = await ctx.workspace.getMetadata();
      return meta && typeof meta.path === "string" ? meta.path.trim() : "";
    } catch {
      return "";
    }
  }

  // 宿主不会主动通知工作区变化，只能轮询比对。记下上一次看到的宿主工作区，
  // 只有它真的换了才跟着切换——否则用户手动选的工作区会被每轮轮询拉回去。
  let lastHostWs = "";
  let hostSyncBusy = false;
  /**
   * 用户手动选工作区时，宿主当时停在哪个工作区。
   *
   * 轮询只靠 `ws !== lastHostWs` 判断「宿主变了」，而 lastHostWs 初值是空串，
   * 激活后第一轮必然判定为「变了」。如果这期间用户已经手动选了目录，就会被
   * 静默覆盖回宿主目录，`manual` 这个标记形同不存在。
   *
   * 正确的判据是「宿主相对用户选择时的那个工作区变了」：manualBase 在手动
   * 选择的那一刻钉住，轮询看到宿主离开它就说明真的切了会话，此时才接管。
   */
  let manualBase = "";

  async function syncHostWorkspace() {
    if (hostSyncBusy) return;
    hostSyncBusy = true;
    try {
      const ws = await hostWorkspace();
      // 空值可能只是宿主还没准备好，不能据此清空当前视图。
      if (!ws || ws === lastHostWs) return;
      lastHostWs = ws;
      // 宿主换到了用户手动选的那个，说明切会话过来了，手动状态结束。
      if (ws === store.ws) {
        if (store.manual) {
          manualBase = "";
          set({ manual: false });
        }
        return;
      }
      // 手动选择仍有效：宿主还没离开用户选它时的那个工作区。
      // 这时轮询不接管——等宿主的 workspacePath prop 或真正的会话切换。
      if (store.manual) {
        if (!manualBase) {
          // 用户手动选择时宿主可能还没就绪，基线未知。用此刻看到的值补上，
          // 本轮不接管（否则就是拿它丢掉用户刚做的选择）。下一轮起判据才成立，
          // 宿主真换了会话时照样能接管。
          manualBase = ws;
          return;
        }
        if (ws === manualBase) return;
      }
      manualBase = "";
      set({
        ws, manual: false, data: null, error: "", note: "",
        probes: {},
      });
      resetMemory();
      await refresh(ws);
    } finally {
      hostSyncBusy = false;
    }
  }

  /** 让 Claude Code 真的连一次这个 server。会启动进程，所以只能手动触发。 */
  async function probeOne(row) {
    if (!store.ws) return;
    const key = row.id;
    const prev = store.probes[key];
    if (prev && prev.status === "loading") return;
    // 钉住发起时的那一轮扫描。自检最长 70 秒，期间用户可能刷新或切了工作区，
    // 回来时结论属于旧配置——写回新行上会挂着上一次的「可用/不可用」。
    const myScan = scanSeq;
    const myWs = store.ws;
    set({ probes: Object.assign({}, store.probes, { [key]: { status: "loading" } }) });
    const write = (value) => {
      if (myScan !== scanSeq) return;
      if (myWs !== store.ws) return;
      set({ probes: Object.assign({}, store.probes, { [key]: value }) });
    };
    try {
      const res = await runIo(["probe", store.ws, row.id], PROBE_TIMEOUT_MS);
      write({ status: res.status, detail: res.detail || "", elapsedMs: res.elapsedMs || 0 });
    } catch (err) {
      // 自检失败不等于 server 连不上（可能是脚本本身跑不起来），分开说。
      write({ status: "error", detail: String((err && err.message) || err), elapsedMs: 0 });
    }
  }

  async function apply(row, next) {
    if (!store.ws) return;
    const key = row.kind + ":" + row.id;
    set({ busy: key, error: "", note: "" });
    try {
      await runIo(["set", store.ws, row.kind, row.id, next]);
      await refresh(store.ws);
      set({ note: "已保存。插件改动点 /reload-plugins 生效，MCP / 技能 / 命令下次会话生效。" });
    } catch (err) {
      set({ error: String((err && err.message) || err) });
    } finally {
      set({ busy: "" });
    }
  }

  /** 项目 .mcp.json 的审批是另一根轴，走单独的写命令，不碰 deniedMcpServers。 */
  async function applyApproval(row, next) {
    if (!store.ws) return;
    const key = "mcpApproval:" + row.id;
    set({ busy: key, error: "", note: "" });
    try {
      const res = await runIo(["set", store.ws, "mcpApproval", row.id, next]);
      await refresh(store.ws);
      // 总开关开着时「待批准」写不进去，如实说明，别让用户以为点成功了。
      if (next === "pending" && res.effective === "approved") {
        set({ note: "已从逐个名单移除，但本项目开着「全部批准 .mcp.json」，实际仍是批准的。" });
      } else {
        set({ note: "审批已改为「" + (APPROVAL_WORD[next] || next) + "」，下次会话生效。" });
      }
    } catch (err) {
      set({ error: String((err && err.message) || err) });
    } finally {
      set({ busy: "" });
    }
  }

  /** 批量写：一次子进程落盘全部改动，再刷新一次。 */
  async function applyMany(ops, label) {
    if (!store.ws || !ops.length) return;
    set({ busy: "many", error: "", note: "" });
    try {
      const res = await runIo(["setMany", store.ws, JSON.stringify(ops)]);
      await refresh(store.ws);
      set({ note: label + "：" + (res.applied || ops.length) + " 项已保存。" });
    } catch (err) {
      set({ error: String((err && err.message) || err) });
    } finally {
      set({ busy: "" });
    }
  }

  /* ------------------------------------------------------------ 记忆（只读） */

  // 记忆文件分三类来源，全部只读：定位与读取都在 config-io 里做，
  // 这里只负责把结果放进 store。写入路径一概没有——自动记忆的增删
  // 归 Claude 自己维护，插件动它只会破坏索引与正文的一致性。
  let memSeq = 0;

  /**
   * 换工作区时作废记忆面板的在途请求。
   *
   * 光把 `mem` 置 null 不够：旧工作区的扫描回来时 `seq === memSeq` 仍成立，
   * 会把上一个工作区的文件列表写进新工作区，右侧还能点开读别人的 MEMORY。
   * 若旧请求一直不回来，`memLoading` 又恒为 true，界面会永久停在「读取中…」。
   * 三处切换工作区的路径都必须走这里，别再各写一遍 set。
   */
  function resetMemory(extra) {
    memSeq += 1;
    set(Object.assign({ mem: null, memFile: null, memLoading: false, memFileLoading: false, memError: "" }, extra || null));
  }

  async function loadMemory() {
    const ws = store.ws;
    if (!ws) return;
    const seq = ++memSeq;
    set({ memLoading: true, memError: "" });
    try {
      const res = await runIo(["memory", ws]);
      if (seq !== memSeq) return;
      // 列表变了之后旧的选中项可能已不存在，顺手清掉，避免右侧还挂着已删文件。
      const stillThere = store.memFile
        && (res.files || []).some((f) => f.path === store.memFile.path);
      set({
        mem: res,
        memLoading: false,
        memFile: stillThere ? store.memFile : null,
      });
    } catch (err) {
      if (seq !== memSeq) return;
      set({ memLoading: false, memError: String((err && err.message) || err) });
    }
  }

  /**
   * 预览缓存的键。
   *
   * 不能用 `rel`：它只是「工作区内的相对路径」，个人与插件来源本来就没有，
   * 84 个条目会共用同一个空串槽位。绝对路径才是每份文件唯一的标识，且它
   * 同时是 readDoc 的入参——键与请求参数一致，不会出现「键说 A、请求读 B」。
   */
  function docKey(row) {
    return String(row.path || "") + "|" + String(row.kind || "");
  }

  async function loadDoc(row) {
    const ws = store.ws;
    if (!ws || !row) return;
    // 个人与插件来源不在工作区里，但它们在白名单内、后端读得到。
    // 只有完全没有 path 的条目（理论上不存在）才不该发请求。
    const target = row.path || "";
    if (!target) return;
    const key = docKey(row);
    if (store.docs[key]) return;
    set({ docs: Object.assign({}, store.docs, { [key]: { loading: true } }) });
    try {
      const res = await runIo(["doc", ws, target]);
      set({ docs: Object.assign({}, store.docs, { [key]: { loading: false, doc: res.doc } }) });
    } catch (err) {
      set({
        docs: Object.assign({}, store.docs, {
          [key]: { loading: false, error: String((err && err.message) || err) },
        }),
      });
    }
  }

  async function openMemoryFile(file) {
    const ws = store.ws;
    if (!ws || !file) return;
    // 和 loadMemory 共用 memSeq：先点大文件、后点小文件时，小文件的正文先回来，
    // 大文件的响应再把它覆盖掉——表现为「左边高亮 B，右边正文是 A」。
    // 换工作区也要能作废这一条（resetMemory 会递增 seq）。
    const seq = ++memSeq;
    set({ memFileLoading: true, memError: "" });
    try {
      const res = await runIo(["memoryRead", ws, file.path]);
      if (seq !== memSeq) return;
      set({ memFile: res.file, memFileLoading: false });
    } catch (err) {
      if (seq !== memSeq) return;
      set({ memFileLoading: false, memError: String((err && err.message) || err) });
    }
  }

  /* ------------------------------------------------------------ UI */

  // 保存提示用浮层，不参与布局，避免插入/移除时把列表顶来顶去。
  function useAutoClearNote(note) {
    useEffect(() => {
      if (!note) return;
      const timer = setTimeout(() => set({ note: "" }), 3200);
      return () => clearTimeout(timer);
    }, [note]);
  }

  function Toast({ note, error }) {
    if (!note && !error) return null;
    return h("div", { className: "wc-toast wc-toast--panel" },
      error ? h("div", { className: "wc-toast-line wc-toast-err" }, error) : null,
      note ? h("div", { className: "wc-toast-line wc-toast-ok" }, note) : null
    );
  }

  // 面板页签条很窄，多个插件并排时只容得下图形；名称交给 svg 的 <title>。
  function Glyph(props) {
    return h("svg", {
      width: 14,
      height: 14,
      viewBox: "0 0 24 24",
      fill: "none",
      stroke: "currentColor",
      strokeWidth: 1.9,
      strokeLinecap: "round",
      strokeLinejoin: "round",
      className: props && props.className,
      "aria-hidden": true,
    },
      props && props.title ? h("title", { key: "t" }, props.title) : null,
      h("path", { key: "lines", d: "M4 8h16M4 16h16" }),
      h("circle", { key: "a", cx: 9, cy: 8, r: 2.4, fill: "currentColor", stroke: "none" }),
      h("circle", { key: "b", cx: 15, cy: 16, r: 2.4, fill: "currentColor", stroke: "none" })
    );
  }

  function PanelGlyph(props) {
    return h("span", {
      className: "wc-glyph" + (props && props.className ? " " + props.className : ""),
      "aria-hidden": true,
    },
      h(Glyph, { title: "工作区配置" }),
      h("span", { className: "wc-glyph-text" }, "配置")
    );
  }

  function GlyphOnly(props) {
    return h(Glyph, {
      className: props && props.className,
      title: "工作区配置",
    });
  }

  function view(row) {
    const busy = store.busy === row.kind + ":" + row.id;
    let allowOn = true;
    if (row.kind === "plugin") allowOn = Boolean(row.installed);
    else if (row.kind === "mcp") allowOn = Boolean(row.canEnable);
    // 自检结果按 server 名存，只有 MCP 行有。
    const probe = row.kind === "mcp" ? store.probes[row.id] || null : null;
    return Object.assign({}, row, { busy, allowOn, probe });
  }

  // sharedState / localState 由 scan 分别给出：前者是仓库里的 .claude/settings.json（团队层），
  // 后者是面板真正能写的 .claude/settings.local.json。projectState 是二者合并后的结果。
  const teamTouched = (row) => Boolean(row.sharedState && row.sharedState !== "inherit");

  /** 团队层的显式值；侧栏空间有限，只在 compact 时省略括号说明。 */
  function teamNote(row, compact) {
    if (!teamTouched(row)) return "";
    const word = row.sharedState === "off" ? "团队禁用" : "团队启用";
    // MCP 的 deniedMcpServers 跨层 union，团队禁用的条目在本地没有任何办法解除。
    if (row.kind === "mcp" && row.sharedState === "off" && !compact) {
      return word + "（本地不可解除）";
    }
    return word;
  }

  /**
   * 版本的显示形态。有的插件按 git commit 分发、版本号本身就是一串 sha，
   * 原样显示但缩到 7 位，再长就会把整行撑开。
   */
  function versionLabel(row) {
    const v = String(row.version || "").trim();
    if (!v) return "";
    return /^[0-9a-f]{12,}$/i.test(v) ? "v" + v.slice(0, 7) : "v" + v;
  }

  /**
   * 市场缓存的本地状态。
   *
   * 只说读得到的事实：「没拉取过远端」还是「本地与最近一次拉取同位」。
   * **不**说「有新版本」——那需要联网比对市场清单，本面板不做；而且即使
   * 本地落后，也可能只是别人的 README 改了一行。
   */
  function marketLabel(row) {
    const m = row.market;
    if (!m) return "";
    if (!m.fetched) return "未拉取过远端";
    if (m.synced) return "已同步（" + m.remote + "）";
    if (m.local && m.remote) return "本地 " + m.local + " · 远端 " + m.remote;
    return "已拉取过远端";
  }

  function metaOf(row, compact) {
    const team = teamNote(row, compact);
    if (row.kind === "plugin") {
      const g = row.globalState === "on" ? "全局启用" : row.globalState === "off" ? "全局禁用" : "全局未记录";
      return ["插件", row.marketplace || "未知市场", versionLabel(row), g, team, row.installed ? "" : "未安装"]
        .filter(Boolean).join(" · ");
    }
    if (row.kind === "mcp") {
      const g = row.globalState === "off" ? "全局已禁用" : "全局可用";
      const src = row.scope === "plugin"
        ? "继承自插件 " + (row.plugin || "内置")
        : "继承 " + row.scope;
      // 审批只对项目 .mcp.json 定义的 server 存在；其余来源没有这一步。
      const appr = row.projectDefined
        ? (row.allApproved && row.approval === "approved" ? "全部批准" : APPROVAL_WORD[row.approval] || "")
        : "";
      // 卡住的层单独标出来：审批说「已批准」而圆点是灰的，不给理由就是矛盾。
      const stuck = row.blocked && !["rejected", "pending"].includes(row.blocked)
        ? BLOCK_WORD[row.blocked] || ""
        : "";
      return ["MCP", src, g, team, appr, stuck].filter(Boolean).join(" · ");
    }
    if (row.kind === "command") {
      const src = row.source === "plugin"
        ? "插件 " + (row.plugin || "")
        : row.source === "personal" ? "个人命令" : "项目命令";
      const g = row.globalState === "off" ? "全局禁用" : "全局可用";
      // 命令名就是文件路径推导出来的，相对路径能让用户直接找到 .md。
      return ["命令", src, g, team, row.rel || ""].filter(Boolean).join(" · ");
    }
    const src = row.source === "plugin"
      ? "插件 " + (row.plugin || "")
      : row.source === "personal" ? "个人" : "项目";
    const g = row.globalState === "off" ? "全局禁用" : "全局可用";
    // 目录名和技能名不一致时点出来：用户按名字找不到对应目录会以为面板写错了。
    const dir = row.dirName && row.dirName !== row.name ? "目录 " + row.dirName : "";
    // 嵌套子项目里的技能：只给目录名不够——apps/a 与 apps/b 可能各有一个同名技能，
    // 两行会完全一样，用户分不清该关哪个。锚定到 SKILL.md 的相对路径才能定位。
    const where = row.rel && row.rel.includes("/") && !row.rel.startsWith(".claude/")
      ? row.rel
      : "";
    return ["技能", src, g, team, dir, where, row.shadowed ? "同名个人版优先" : ""]
      .filter(Boolean).join(" · ");
  }

  // 技能的取值有四种（on / name-only / user-invocable-only / off），
  // 最后两个不是「禁用」，压成开/关会在用户点「启用」时把原值改掉。
  const SKILL_WORD = {
    on: "启用",
    "name-only": "仅名称",
    "user-invocable-only": "仅手动",
    off: "禁用",
    unknown: "其它",
    inherit: "跟随",
  };
  const SKILL_TIP = {
    on: "名称和描述都给 Claude，也在 / 菜单里",
    "name-only": "只把名称给 Claude，省掉描述；仍在 / 菜单里",
    "user-invocable-only": "对 Claude 隐藏，只能在 / 菜单手动调用",
    off: "对 Claude 和 / 菜单都隐藏",
    unknown: "是本插件不认识的取值；为避免改坏，这里只显示、不写入",
  };

  const APPROVAL_WORD = {
    pending: "待批准",
    approved: "已批准",
    rejected: "已拒绝",
  };
  const APPROVAL_TIP = {
    pending: "项目 .mcp.json 里定义了它，但还没在 Claude Code 里批准；本次会话不会连接。",
    approved: "已批准，Claude Code 会连接它。",
    rejected: "已在项目里拒绝，优先于「全部批准」；改动后新会话生效。",
  };

  /**
   * 卡住的原因。审批只是其中一层：被禁用、/mcp 关掉、工作区没信任
   * 都会让一个「已批准」的 server 实际连不上，绿点必须为这些情况变灰。
   */
  const BLOCK_WORD = {
    "global-denied": "全局禁用",
    "project-denied": "项目禁用",
    rejected: "已拒绝",
    pending: "待批准",
    untrusted: "工作区未信任",
    "runtime-disabled": "/mcp 已关闭",
  };
  const BLOCK_TIP = {
    "global-denied": "全局 settings.json 的 deniedMcpServers 已禁止它，项目级无法解除。",
    "project-denied": "项目配置的 deniedMcpServers 禁用了它；点上面的开关恢复跟随即可。",
    rejected: "项目 .mcp.json 的审批结果是拒绝；改成已批准后才会连接。",
    pending: "还没批准；点旁边的按钮批准后才会连接。",
    untrusted:
      "已批准，但当前工作区尚未被 Claude Code 信任，批准不生效。在终端里运行一次 claude 并接受信任对话框；拒绝不受此限制。",
    "runtime-disabled":
      "在 /mcp 里被手动关了（记在 ~/.claude.json 的项目条目里）。这个开关不在本面板的写入范围内，请到 /mcp 里重新启用。",
  };

  /**
   * 项目 .mcp.json 定义的 server 还要单独走一道审批，和「禁用」是两码事：
   * 禁用写在 deniedMcpServers，审批写在 enabled/disabledMcpjsonServers。
   * 两者都成立才算真的连上，所以分开摆在同一个行里。
   */
  function ApprovalSeg({ row, compact }) {
    if (!row.projectDefined) return null;
    const busyKey = "mcpApproval:" + row.id;
    const busy = store.busy === busyKey;
    const state = row.approval || "pending";
    // 工作区没信任时，「批准」按下去也不会生效，按钮要提前说明，别让人白点。
    const trustBlocked = !(store.data && store.data.workspaceTrusted) && state !== "rejected";
    const cycle = state === "approved" ? "rejected" : "approved";
    // 总开关开着时，单个「待批准」做不到：只能批准或拒绝，界面要说清楚。
    const lockPending = row.allApproved && state === "approved";
    const stuck = row.blocked && row.blocked !== "rejected" && row.blocked !== "pending";
    return h("div", { className: "wc-approval" },
      h("span", {
        className: "wc-appr-dot wc-appr-" + state,
        title: APPROVAL_TIP[state]
          + (lockPending ? "（当前项目开了「全部批准」，无法单独回到待批准）" : "")
          + (trustBlocked ? "（工作区未信任，批准不会生效）" : ""),
      }, APPROVAL_WORD[state] || state),
      stuck
        ? h("span", {
            className: "wc-appr-dot wc-appr-pending",
            title: BLOCK_TIP[row.blocked] || "",
          }, BLOCK_WORD[row.blocked] || row.blocked)
        : null,
      h("button", {
        type: "button",
        className: "wc-appr-btn",
        disabled: busy,
        title: "切成「" + (APPROVAL_WORD[cycle] || cycle) + "」",
        onClick: () => {
          if (busy) return;
          void applyApproval(row, cycle);
        },
      }, busy ? "…" : (compact ? "" : "改为" + (APPROVAL_WORD[cycle] || cycle)))
    );
  }

  /* ------------------------------------------------------------ MCP 连接自检 */

  // 上面那套 blocked 是「照配置推演」，这里补的是「让 Claude Code 真连一次」。
  // 推演讲不出命令不存在、启动即崩这类问题，只有实际握手才知道。
  const PROBE_WORD = {
    connected: "已连上",
    failed: "连不上",
    pending: "未批准",
    disabled: "/mcp 已关闭",
    timeout: "超时",
    "no-cli": "无 CLI",
    error: "自检失败",
  };
  // 自检结论和推演结论可能不一致，这本身就是要显示出来的信息。
  const probeHint = (probe) => {
    if (!probe) return "";
    if (probe.status === "failed") return "Claude Code 尝试连接时失败" + (probe.detail ? "：" + probe.detail : "");
    if (probe.status === "connected") return "Claude Code 已成功建立连接";
    if (probe.status === "pending") return "Claude Code 认为它还没被批准，不会连接";
    if (probe.status === "disabled") return "Claude Code 认为它在本项目被 /mcp 关掉了";
    if (probe.status === "no-cli") return "本机找不到 claude 命令，无法实际检测";
    if (probe.status === "timeout") return "自检超时，server 可能启动很慢或卡住";
    return probe.detail || "自检没有得到可用结果";
  };

  function ProbeSeg({ row }) {
    const probe = row.probe;
    const loading = Boolean(probe && probe.status === "loading");
    if (loading) {
      return h("div", { className: "wc-probe" },
        h("span", { className: "wc-probe-dot" }, "检测中…")
      );
    }
    return h("div", { className: "wc-probe" },
      probe
        ? h("span", {
            className: "wc-probe-dot wc-probe-" + probe.status,
            title: probeHint(probe) + (probe.elapsedMs ? "（耗时 " + probe.elapsedMs + " ms）" : ""),
          }, PROBE_WORD[probe.status] || probe.status)
        : null,
      h("button", {
        type: "button",
        className: "wc-probe-btn",
        title: "让 Claude Code 真的连接一次试试。注意：这会启动该 server 的进程。",
        onClick: () => { void probeOne(row); },
      }, probe ? "重测" : "检测")
    );
  }

  /**
   * 侧栏用的下拉。实现在共用包 `ccgui-plugin-shared/dropdown`，构建期内联。
   *
   * 原来这里有一份 66 行的自绘实现，是三个插件之外的第**四**份手抄：
   * 它没有任何 onKeyDown，纯鼠标才能操作；浮层底色还写着
   * `var(--color-background-primary-default, #232326)`，兜底是深色，
   * 浅色主题下菜单是一块黑底。这两条都是接共用库时一并修掉的。
   *
   * 本插件原来有、共用库补上的能力：分组（技能五档按组显示）、
   * 按值禁用（isDisabled 回调）、选项 tooltip（"仅名称 / 仅手动"不看说明判断不了）。
   */
  const SkillSelect = createDropdown(() => ctx.react, { prefix: "wc" });
  /** 分段控件。与 SkillSelect 同一位置创建：两者都依赖 activate 之后才有的 ctx.react。 */
  const Segmented = createSegmented(() => ctx.react, { prefix: "wc" });

  function Seg({ row, compact }) {
    const team = teamTouched(row);
    // 选中态必须落在 local：面板只写 settings.local.json，落在合并结果上会让点击「跟随」后按钮弹回。
    const active = row.localState !== undefined ? row.localState : row.projectState;
    const followLabel = compact
      ? (team ? "跟随团队" : "跟随")
      : (team ? "跟随团队配置" : "跟随全局");
    const followTitle = team
      ? (row.kind === "mcp" && row.sharedState === "off"
          ? "团队配置已禁用；MCP 的禁用名单跨层合并，本地无法解除"
          : "清除本地覆盖后，生效值来自团队配置 .claude/settings.json")
      : "不写项目配置，沿用全局";
    // 团队层已禁用 MCP 时，本地写什么都不会生效，「跟随」按钮保持可见但禁用，避免点了没反应。
    const followDead = row.kind === "mcp" && row.sharedState === "off";
    const opts = row.kind === "mcp"
      ? [[followLabel, "inherit"], [compact ? "关闭" : "项目禁用", "off"]]
      : row.kind === "skill" || row.kind === "command"
        ? [
            [followLabel, "inherit"],
            [SKILL_WORD.on, "on"],
            [SKILL_WORD["name-only"], "name-only"],
            [SKILL_WORD["user-invocable-only"], "user-invocable-only"],
            [SKILL_WORD.off, "off"],
          ]
        : [
            [followLabel, "inherit"],
            [compact ? "开" : "启用", "on"],
            [compact ? "关" : "禁用", "off"],
          ];
    // 不认识的取值只展示，不给按钮——任何点击都会覆盖掉原有设置。
    if ((row.kind === "skill" || row.kind === "command") && active === "unknown") {
      return h("div", { className: "wc-seg wc-seg-unknown" },
        h("span", { className: "wc-seg-item is-on", title: SKILL_TIP.unknown }, "其它取值")
      );
    }
    const disabledFor = (value) =>
      row.busy || (value === "on" && !row.allowOn) || (value === "inherit" && followDead);
    // 侧栏只有一行的宽度：技能有五档，摆成一排按钮会把名字挤没。
    // 这里必须是自绘下拉——原生 <select> 会露出 Windows 系统控件的外观，
    // 在宿主的界面里非常突兀。
    if (compact && opts.length > 3) {
      const current = opts.some(([, value]) => value === active) ? active : "inherit";
      // 共用库的选项形状是 { value, label, title }，本插件的数据是 [label, value] 二元组；
      // 转换放在这里，别把业务数据改成库的形状。
      const items = opts.map(([label, value]) => ({
        value,
        label,
        title:
          value === "inherit"
            ? followTitle
            : value === "on" && !row.allowOn
              ? "当前无法启用"
              : SKILL_TIP[value] || undefined,
      }));
      return h(SkillSelect, {
        items,
        value: current,
        placeholder: row.kind === "command" ? "命令可见性" : "技能可见性",
        // 禁用条件依赖选项值，所以走回调而不是逐项写 disabled。
        isDisabled: (it) => disabledFor(it.value),
        // 忙碌时整个下拉禁用（apply 期间再点会覆盖正在进行的写盘）。
        disabled: Boolean(row.busy),
        title: (row.kind === "command" ? "命令可见性：" : "技能可见性：") + (SKILL_TIP[active] || ""),
        onChange: (value) => {
          if (!row.busy && value !== current) void apply(row, value);
        },
      });
    }
    return h(Segmented, {
      ariaLabel: "本层设置",
      value: active,
      onChange: (value) => {
        if (row.busy || active === value) return;
        void apply(row, value);
      },
      isDisabled: (option) => disabledFor(option.value),
      options: opts.map(([label, value]) => ({
        value,
        label,
        title: value === "on" && !row.allowOn
          ? "当前无法启用"
          : value === "inherit" ? followTitle : (SKILL_TIP[value] || undefined),
      })),
    });
  }

  function effectiveLabel(row) {
    if (row.effectiveState === "on") return "生效：开";
    if (row.effectiveState === "name-only") return "生效：仅名称";
    if (row.effectiveState === "user-invocable-only") return "生效：仅手动调用";
    if (row.effectiveState === "off") {
      // 灰点要说得出是哪一层挡住的，否则用户会以为开关坏了。
      if (row.blocked && BLOCK_WORD[row.blocked]) return "生效：关（" + BLOCK_WORD[row.blocked] + "）";
      return "生效：关";
    }
    return "生效：未知";
  }

  /* ------------------------------------------------------------ 生效链路 */

  const LAYER_WORD = {
    team: { inherit: "未设置", on: "启用", "name-only": "仅名称", "user-invocable-only": "仅手动", off: "禁用", unknown: "其它" },
    local: { inherit: "跟随", on: "启用", "name-only": "仅名称", "user-invocable-only": "仅手动", off: "禁用", unknown: "其它" },
    effective: { on: "开", "name-only": "仅名称", "user-invocable-only": "仅手动", off: "关", unknown: "未知" },
  };

  function flowSteps(row) {
    const globalWord = row.kind === "mcp"
      ? (row.globalState === "off" ? "禁用" : "可用")
      : (LAYER_WORD.local[row.globalState] || "未记录");
    const steps = [
      { label: "全局", value: globalWord },
      { label: "团队配置", value: LAYER_WORD.team[row.sharedState || "inherit"] },
      { label: "本地", value: LAYER_WORD.local[row.localState || "inherit"] },
      { label: "最终", value: LAYER_WORD.effective[row.effectiveState] || "未知", strong: true },
    ];
    // 项目 .mcp.json 的 server 还多一道审批，不写进链路用户会以为「本地已启用」就够了。
    if (row.kind === "mcp" && row.projectDefined) {
      steps.splice(3, 0, {
        label: "审批",
        value: (row.allApproved && row.approval === "approved" ? "全部批准" : APPROVAL_WORD[row.approval]) || "未知",
      });
    }
    return steps;
  }

  function flowNote(row) {
    if (row.kind === "mcp" && row.blocked === "untrusted") {
      return "已批准，但当前工作区还没被 Claude Code 信任，批准不生效，仍按待审批处理。"
        + "在终端里运行一次 claude 并接受信任对话框即可；拒绝不受这条限制。";
    }
    if (row.kind === "mcp" && row.blocked === "runtime-disabled") {
      return "在 /mcp 里被手动关闭了，记录在 ~/.claude.json 的项目条目里，不在本面板的写入范围。"
        + "要恢复请到 /mcp 里重新启用。";
    }
    if (row.kind === "mcp" && row.approval === "pending") {
      return "项目 .mcp.json 里定义了它，但还没批准，本次会话不会连接；点上方「待批准」旁的按钮改为已批准后，下次会话生效。";
    }
    if (row.kind === "mcp" && row.approval === "rejected") {
      return "已在项目里拒绝这个 server。拒绝优先于「全部批准」，改成已批准后才会连接。";
    }
    if (row.kind === "mcp" && row.sharedState === "off") {
      return "团队配置里禁用了它。MCP 的禁用名单跨层合并，本地无法解除；要恢复请修改仓库的 .claude/settings.json。";
    }
    if ((row.localState || "inherit") !== "inherit") {
      return row.kind === "mcp"
        ? "本地写入的禁用优先于全局。"
        : "本地覆盖优先于团队配置与全局。";
    }
    if ((row.sharedState || "inherit") !== "inherit") {
      return "本地没有覆盖，沿用团队配置的值。";
    }
    return "本地与团队配置都未设置，沿用全局。";
  }

  function Flow({ row }) {
    const chain = [];
    flowSteps(row).forEach((step, i) => {
      if (i > 0) chain.push(h("span", { key: "a" + i, className: "wc-flow-arrow" }, "→"));
      chain.push(h("span", {
        key: "s" + i,
        className: "wc-flow-step" + (step.strong ? " wc-flow-strong" : ""),
      },
        h("span", { className: "wc-flow-label" }, step.label),
        h("span", { className: "wc-flow-value" }, step.value)
      ));
    });
    return h("div", { className: "wc-flow" },
      h("div", { className: "wc-flow-chain" }, chain),
      h("p", { className: "wc-flow-note" }, flowNote(row)),
      row.kind === "plugin" ? h(PluginFacts, { row }) : null
    );
  }

  /**
   * 插件的版本与市场状态。只在展开时出现，侧栏那点空间放不下。
   *
   * 市场状态只说读得到的事实：「有没有拉取过远端」「本地/远端各是哪个 commit」。
   * 算不出落后几个提交，也**不判断有没有新版本**——那需要联网比对市场清单。
   */
  function PluginFacts({ row }) {
    if (!row.installed) return null;
    const facts = [
      ["版本", versionLabel(row) || "未记录"],
      ["安装时间", formatIsoTime(row.installedAt) || "未记录"],
      ["最后更新", formatIsoTime(row.lastUpdated) || "未记录"],
      ["市场", row.marketplace || "未知"],
      ["市场缓存", marketLabel(row) || "不适用"],
    ];
    const updateCmd = "claude plugin update " + row.id;
    return h("div", { className: "wc-facts" },
      h("dl", { className: "wc-fact-list" },
        facts.map(([k, v]) => h("div", { className: "wc-fact", key: k },
          h("dt", null, k),
          h("dd", null, v)
        ))
      ),
      h("p", { className: "wc-fact-note" },
        "更新需要在终端里执行（本面板不执行，它改的是全局安装）："),
      h("code", { className: "wc-cmd", title: "选中即可复制" }, updateCmd),
      h("p", { className: "wc-fact-note" },
        "是否有新版本要联网比对市场清单，本面板不查；市场状态只反映本地缓存与最近一次拉取。")
    );
  }

  /**
   * 技能 / 命令正文预览。只读，和记忆浏览同一个原则：文件由用户维护，
   * 面板只负责看见它，不负责改它。
   *
   * 按需加载：展开才发一次 doc 请求，不然一页几十个技能会把子进程打满。
   * 结果缓存在 store.docs 里，同一行反复展开不重复读盘。
   */
  function DocPreview({ row }) {
    // 订阅 store：loadDoc 完成后靠 set() 通知重渲染。只靠父组件重渲染是
    // 隐式依赖——任何无关的 set() 都会顺带刷新，看着能用但说不清为什么。
    useStore();
    const key = docKey(row);
    useEffect(() => {
      if (!row.path) return;
      if (store.docs[key]) return;
      void loadDoc(row);
    }, [key]);
    const now = store.docs[key];
    if (!row.path) return h("p", { className: "wc-doc-empty" }, "这个条目没有可读的正文路径。");
    if (!now || now.loading) return h("p", { className: "wc-doc-empty" }, "读取中…");
    if (now.error) return h("p", { className: "wc-doc-empty" }, "读不到：" + now.error);
    if (!now.doc) return h("p", { className: "wc-doc-empty" }, "读取中…");
    const doc = now.doc;
    return h("div", { className: "wc-doc" },
      h("p", { className: "wc-doc-path", title: "只读；修改请用编辑器打开此文件" }, doc.path),
      doc.truncated ? h("p", { className: "wc-doc-warn" }, "文件较大，只显示前 512 KB。") : null,
      h("div", { className: "wc-doc-md wc-md" }, renderMarkdown(h, doc.content || "", { prefix: "wc" }))
    );
  }

  function Row({ row, compact, showDesc }) {
    const v = view(row);
    const [open, setOpen] = useState(false);
    const locked = (row.kind === "skill" || row.kind === "command") && row.controllable === false;
    // 侧栏要简洁：链路展开只在中央视图提供。
    const expandable = !compact;
    return h("div", { className: "wc-item" },
      h("div", { className: "wc-row" },
        h("div", {
          className: "wc-main" + (expandable ? " wc-main-click" : ""),
          onClick: expandable ? () => setOpen((x) => !x) : undefined,
          role: expandable ? "button" : undefined,
          tabIndex: expandable ? 0 : undefined,
          "aria-expanded": expandable ? open : undefined,
          onKeyDown: expandable
            ? (e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  setOpen((x) => !x);
                }
              }
            : undefined,
        },
          h("div", { className: "wc-name" },
            h("span", {
              // 中间两态用黄点：既不是完全开着，也不是关掉，绿/灰都不准确。
              className: "wc-dot " + (row.effectiveState === "on" ? "on" : row.effectiveState === "off" ? "off" : "name-only"),
              title: effectiveLabel(row),
              "aria-label": effectiveLabel(row),
            }),
            row.name,
            expandable ? h("span", { className: "wc-caret" }, open ? "▾" : "▸") : null
          ),
          h("div", { className: "wc-meta" }, metaOf(row, compact)),
          // 非项目来源的 server 被 /mcp 关掉时，这一行没有审批控件，
          // 不额外标一句的话，灰点就完全没解释。
          row.kind === "mcp" && !row.projectDefined && row.blocked === "runtime-disabled"
            ? h("div", { className: "wc-desc", title: BLOCK_TIP["runtime-disabled"] }, "在 /mcp 里被关闭")
            : null,
          showDesc && row.description
            ? h("div", { className: "wc-desc", title: row.description }, row.description)
            : null
        ),
        locked
          ? h("span", {
              className: "wc-badge",
              title: (row.kind === "command"
                ? "这个命令随插件加载，不能单独关闭；要禁用它，请在「插件」里关闭 "
                : "这个技能随插件加载，不能单独关闭；要禁用它，请在「插件」里关闭 ")
                + (row.plugin || "所属插件"),
            }, "随插件")
        : row.kind === "mcp" && row.projectDefined
          ? h("div", { className: "wc-row-actions" },
              h(Seg, { row: v, compact }),
              h(ApprovalSeg, { row: v, compact }),
              // 侧栏放不下三行控件，自检只给中央视图。
              compact ? null : h(ProbeSeg, { row: v })
            )
          : h("div", { className: "wc-row-actions" },
              h(Seg, { row: v, compact }),
              row.kind === "mcp" && !compact ? h(ProbeSeg, { row: v }) : null
            )
      ),
      open && expandable ? h(Flow, { row }) : null,
      open && expandable && (row.kind === "skill" || row.kind === "command")
        ? h(DocPreview, { row })
        : null
    );
  }

  // 批量操作只写 local，所以「已覆盖」也只能按 localState 统计；
  // 团队层的值会在点「跟随」后重新生效，不该算成用户可清除的覆盖。
  const locallyOverridden = (row) => row.localState !== undefined
    ? row.localState !== "inherit"
    : row.projectState !== "inherit";

  function BulkBar({ rows, filtered, busy }) {
    const [confirming, setConfirming] = useState("");
    const overridden = rows.filter(locallyOverridden);

    if (!confirming) {
      return h("div", { className: "wc-bulk" },
        h("button", {
          type: "button",
          className: "wc-bulk-btn",
          disabled: busy || filtered.length === 0,
          title: "把当前筛选出的项全部设为项目禁用",
          onClick: () => setConfirming("disable"),
        }, "批量禁用（" + filtered.length + "）"),
        h("button", {
          type: "button",
          className: "wc-bulk-btn",
          disabled: busy || overridden.length === 0,
          title: "清空本类别在当前项目的全部覆盖",
          onClick: () => setConfirming("reset"),
        }, "全部恢复跟随（" + overridden.length + "）")
      );
    }

    const isReset = confirming === "reset";
    const count = isReset ? overridden.length : filtered.filter((r) => r.controllable !== false).length;
    return h("div", { className: "wc-bulk wc-bulk-confirm" },
      h("span", { className: "wc-bulk-text" },
        isReset
          ? "把本类别 " + count + " 项恢复为跟随全局？"
          : "把当前筛选的 " + count + " 项设为项目禁用？"),
      h("button", {
        type: "button",
        className: "wc-bulk-btn wc-danger",
        disabled: busy,
        onClick: () => {
          const ops = isReset
            ? overridden.map((row) => ({ kind: row.kind, id: row.id, state: "inherit" }))
            : filtered
                .filter((r) => r.controllable !== false)
                .map((row) => ({ kind: row.kind, id: row.id, state: "off" }));
          setConfirming("");
          void applyMany(ops, isReset ? "已恢复跟随" : "已批量禁用");
        },
      }, "确认"),
      h("button", {
        type: "button",
        className: "wc-bulk-btn",
        onClick: () => setConfirming(""),
      }, "取消")
    );
  }

  /* ------------------------------------------------------------ 诊断 */

  // 残留键在列表里根本不会出现（scan 只列现存资源），所以清理入口必须放在诊断区。
  function Diagnostics({ data }) {
    const [confirming, setConfirming] = useState(false);
    const list = data.diagnostics || [];
    // 一切正常就整块不渲染：占一行绿色回执只会挤占列表空间。
    if (list.length === 0) return null;
    const fixable = list.filter((d) => d.fixable);
    const clean = () => {
      setConfirming(false);
      void applyMany(
        fixable.map((d) => ({ kind: d.kind, id: d.id, state: "inherit" })),
        "已清理残留",
      );
    };
    return h("div", { className: "wc-diag" },
      h("div", { className: "wc-diag-head" },
        h("span", { className: "wc-diag-title" },
          "诊断 · " + list.length + (fixable.length ? "（" + fixable.length + " 项可清理）" : "")),
        fixable.length === 0
          ? null
          : confirming
            ? h("span", { style: { display: "flex", gap: 8 } },
                h("button", { type: "button", className: "wc-bulk-btn wc-danger", onClick: clean }, "确认清理"),
                h("button", { type: "button", className: "wc-bulk-btn", onClick: () => setConfirming(false) }, "取消"))
            : h("button", { type: "button", className: "wc-bulk-btn", onClick: () => setConfirming(true) },
                "清理残留（" + fixable.length + "）")
      ),
      h("ul", { className: "wc-diag-list" },
        list.slice(0, 8).map((d, i) => h("li", {
          key: i + ":" + d.kind + ":" + d.id,
          className: "wc-diag-item wc-diag-" + d.level,
        },
          h("span", { className: "wc-diag-name" }, d.name),
          h("span", { className: "wc-diag-msg" }, d.message)
        )),
        list.length > 8
          ? h("li", { className: "wc-diag-item wc-diag-info" },
              h("span", { className: "wc-diag-msg" }, "还有 " + (list.length - 8) + " 条…"))
          : null
      )
    );
  }

  function Stats({ data }) {
    const groups = [
      { label: "插件", rows: data.plugins || [] },
      { label: "MCP", rows: data.mcp || [] },
      { label: "技能", rows: data.skills || [] },
      { label: "命令", rows: data.commands || [] },
    ];
    return h("div", { className: "wc-stats" },
      groups.map((g) => {
        const covered = g.rows.filter(locallyOverridden).length;
        return h("div", { className: "wc-stat", key: g.label },
          h("div", { className: "wc-stat-num" }, g.rows.length),
          h("div", { className: "wc-stat-label" },
            g.label + (covered ? " · 本地覆盖 " + covered : " · 本地未覆盖"))
        );
      })
    );
  }

  // rowKey 定义在 src/lib/model.mjs：单测与 UI 必须用同一份实现，
  // 否则测试复现一遍算法就成了假绿（手抄的副本不会跟着改）。
  // 同名命令可同时存在于个人目录与多个嵌套子项目，只拼 kind/id/source 会撞 key，
  // React 复用节点后两行的开关状态会串——所以必须带 rel。

  // 开 > 关 > 跟随全局（生效开在前、生效关在后）> 由插件控制 / 继承自插件；同级按名称。
  function sortRows(rows) {
    const rank = (row) => {
      if (row.controllable === false) return 4;
      if (row.projectState === "on") return 0;
      if (row.projectState === "off") return 1;
      // 纯插件来源的 MCP 归到最后一档；若已被项目关闭，仍按「关」排前面。
      if (row.kind === "mcp" && row.scope === "plugin") return 4;
      return row.effectiveState === "on" ? 2 : 3;
    };
    return rows.slice().sort(
      (a, b) => rank(a) - rank(b) || String(a.name).localeCompare(String(b.name)),
    );
  }

  function Section({ title, rows, empty, compact, hideTitle, foldLocked, showDesc, action }) {
    const [foldOpen, setFoldOpen] = useState(false);
    const sorted = sortRows(rows);
    const main = foldLocked ? sorted.filter((row) => row.controllable !== false) : sorted;
    const locked = foldLocked ? sorted.filter((row) => row.controllable === false) : [];
    return h("section", { className: "wc-sec" },
      hideTitle && !action
        ? null
        : h("div", { className: "wc-sec-head" },
            hideTitle ? h("span", null) : h("h3", null, title),
            action || null
          ),
      h("div", { className: "wc-card" },
        main.length === 0
          ? h("p", { className: "wc-empty" }, empty)
          : main.map((row) => h(Row, { key: rowKey(row), row, compact, showDesc }))
      ),
      locked.length > 0
        ? h("div", { className: "wc-fold" },
            h("button", {
              type: "button",
              className: "wc-fold-head",
              onClick: () => setFoldOpen((v) => !v),
            }, (foldOpen ? "▾ " : "▸ ") + "由插件提供（" + locked.length + "）"),
            foldOpen
              ? h("div", { className: "wc-card", style: { marginTop: 6 } },
                  locked.map((row) => h(Row, { key: rowKey(row), row, compact, showDesc })))
              : null
          )
        : null
    );
  }

  // 记忆文件：只读浏览。自动记忆里「CONTEXT.md」这种入口与正文混在一起，
  // 所以列表统一给出来源标签，正文用共用库的 Markdown 渲染（纯节点，不拼 HTML）。
  const MEM_SOURCE_LABEL = {
    auto: "自动记忆",
    "agent-project": "子代理·项目",
    "agent-local": "子代理·本地",
    "agent-user": "子代理·全局",
    // 社区约定的 ~/.claude/memory/：不是官方加载路径，标签上就要说清。
    legacy: "全局记忆（非官方）",
    project: "项目",
    // 官方路径，但优先级低于项目规则——标签上要能看出这是「所有项目都生效」的那份。
    "user-rule": "用户规则",
    user: "个人全局",
  };
  const MEM_SOURCE_TIP = {
    legacy: "~/.claude/memory/ 是社区约定，Claude Code 不会在会话开始时自动加载；"
      + "需要自己在 CLAUDE.md 里写一条规则让它去读，或手动 @ 引入相应文件。",
    "user-rule": "~/.claude/rules/ 对所有项目生效；同名冲突时项目级 .claude/rules/ 会压过它。",
  };
  // 来源顺序与 config-io 的排序一致；用于说明文案里列举「查了哪几处」。
  const MEM_AUTO_ORIGIN_LABEL = {
    slug: "按工作区路径派生",
    "project-dir-name": "由 CLAUDE_CODE_PROJECT_DIR_NAME 指定",
    autoMemoryDirectory: "由 settings.json 的 autoMemoryDirectory 指定",
    "autoMemoryDirectory-ignored": "autoMemoryDirectory 未生效，已回落默认目录",
  };
  const MEM_IGNORED_REASON = {
    untrusted: "工作区未信任，项目设置里的 autoMemoryDirectory 不被采纳",
    "blocked-reads": "permissions.blockReadsOutsideWorkingDirectories 开启，仓库指定的记忆目录不被读取",
  };

  function formatTime(ms) {
    const d = new Date(Number(ms) || 0);
    if (!isFinite(d.getTime())) return "";
    const pad = (n) => (n < 10 ? "0" + n : String(n));
    return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate())
      + " " + pad(d.getHours()) + ":" + pad(d.getMinutes());
  }

  /**
   * installed_plugins.json 里的 ISO 时间串 → 可读文案。
   *
   * 不能直接 `formatTime(Date.parse(x))`：formatTime 内部是 `Number(ms) || 0`，
   * NaN 会被折成 0，于是缺字段时显示成「1970-01-01 08:00」，`|| "未记录"`
   * 那个兜底永远不触发。日期解析失败要在这里挡掉。
   */
  function formatIsoTime(iso) {
    if (typeof iso !== "string" || !iso.trim()) return "";
    const ms = Date.parse(iso);
    return Number.isFinite(ms) ? formatTime(ms) : "";
  }

  // 列表里只留日期：带时分就会在窄列里被省略号吃掉，反而不如不给。
  function formatDate(ms) {
    return formatTime(ms).slice(0, 10);
  }

  function formatSize(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return n + " B";
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
    return (n / (1024 * 1024)).toFixed(1) + " MB";
  }

  /**
   * 记忆浏览：只读。
   *
   * 视图模式是三选一（分栏 / 仅列表 / 仅正文），不是一个模式两个来回切的按钮：
   * 来回切的时候按钮文案会变、当前处在什么状态要靠记，很难用。
   * 首次进入和读完之后的界面结构也保持一致——都是同一条头 + 同一个模式开关，
   * 不会因为「还没读过」换一套样子。
   */
  function MemoryView({ s, onPick, onRefresh }) {
    const mem = s.mem;
    const current = s.memFile;
    // split 是默认；另外两个模式各自独占整宽。
    const [view, setView] = useState("split");
    const mode = (view === "list" || view === "body") ? view : "split";
    const pickMode = (next) => setView(mode === next ? "split" : next);

    // 首次进来、还在读：头部与模式开关都照常渲染，只有内容区换成提示。
    // 这样「读完了」只是内容出现，界面不会整个换一套。
    const files = mem ? (mem.files || []) : [];
    const loading = s.memLoading || (!mem && !s.memError);
    const fileItem = (f) => h("button", {
      key: f.path,
      type: "button",
      className: "wc-mem-item" + (current && current.path === f.path ? " wc-on" : ""),
      title: f.path,
      onClick: () => onPick(f),
    },
      h("span", { className: "wc-mem-line1" },
        h("span", { className: "wc-mem-name" }, f.title || f.name),
        f.agent
          ? h("span", { className: "wc-mem-agent", title: "子代理：" + f.agent }, f.agent)
          : null,
        h("span", {
          className: "wc-mem-tag wc-mem-tag-" + f.source,
          title: MEM_SOURCE_TIP[f.source] || undefined,
        }, MEM_SOURCE_LABEL[f.source] || f.source)
      ),
      h("span", { className: "wc-mem-meta" },
        f.rel + " · " + formatSize(f.size) + " · " + formatDate(f.mtime)
        // rules 的 paths：有值表示只在某些目录生效，空表示全局。不写出来，
        // 用户会以为自己写的规则在别的目录也该生效。
        + (f.paths && f.paths.length ? " · 仅限 " + f.paths.join(" / ") : ""))
    );

    const body = !current
      ? h("p", { className: "wc-empty" },
          !mem
            ? (loading ? "读取中…" : "还没有读取。")
            : (files.length === 0 ? "这个工作区还没有任何记忆文件。" : "从左侧选择一个文件查看内容。"))
      : h("div", { className: "wc-mem-body" },
          h("div", { className: "wc-mem-body-head" },
            h("span", { className: "wc-mem-body-title" }, current.title || current.name),
            h("span", {
              className: "wc-mem-tag wc-mem-tag-" + current.source,
              title: MEM_SOURCE_TIP[current.source] || undefined,
            },
              MEM_SOURCE_LABEL[current.source] || current.source),
            current.agent
              ? h("span", { className: "wc-mem-agent" }, current.agent)
              : null,
            h("span", { className: "wc-mem-body-meta" },
              formatSize(current.size) + " · " + formatTime(current.mtime))
          ),
          // 路径要能选中复制：用户经常需要拿它去编辑器里改，插件不提供编辑。
          h("p", { className: "wc-mem-path", title: "只读；修改请用编辑器打开此文件" }, current.path),
          current.paths && current.paths.length
            ? h("p", { className: "wc-mem-scope", title: "frontmatter 的 paths 限定这条规则只在匹配的目录下生效" },
                "作用范围：" + current.paths.join(" / "))
            : null,
          current.truncated
            ? h("p", { className: "wc-mem-warn" }, "文件较大，只显示前 512 KB。")
            : null,
          h("div", { className: "wc-mem-md wc-md" }, renderMarkdown(h, current.content || "", { prefix: "wc" }))
        );

    const modeBtn = (key, label, disabled, title) => ({
      value: key,
      label,
      disabled: Boolean(disabled),
      title,
    });

    const showList = mode !== "body";
    const showBody = mode !== "list";

    return h("div", { className: "wc-mem" },
      h("div", { className: "wc-mem-head" },
        h("span", { className: "wc-mem-count" },
          mem ? files.length + " 个记忆文件 · 只读" : "记忆文件 · 只读"),
        h("span", { className: "wc-mem-dir", title: mem ? mem.autoDir : undefined },
          mem ? mem.slug : "读取中…"),
        // 自动记忆的落点可能被设置改写：默认推导之外还有 autoMemoryDirectory
        // 与 CLAUDE_CODE_PROJECT_DIR_NAME 两种覆盖。不写出来，用户会对着空目录
        // 以为「没有记忆」，实际是扫错了地方。
        mem && mem.autoMemory && mem.autoMemory.origin !== "slug"
          ? h("span", {
              className: "wc-mem-origin" + (mem.autoMemory.valid && !mem.autoMemory.ignoredBy ? "" : " wc-mem-origin-bad"),
              title: (() => {
                const am = mem.autoMemory;
                if (am.ignoredBy) {
                  return (MEM_IGNORED_REASON[am.ignoredBy] || "autoMemoryDirectory 未生效")
                    + "；当前读取的是默认目录：" + mem.autoDir;
                }
                if (!am.valid) {
                  return "autoMemoryDirectory 不是绝对路径（官方要求绝对路径或以 ~/ 开头），"
                    + "实际落点未经确认；面板按相对工作区解释为：" + mem.autoDir;
                }
                return "自动记忆目录：" + mem.autoDir;
              })(),
            }, MEM_AUTO_ORIGIN_LABEL[mem.autoMemory.origin] || mem.autoMemory.origin)
          : null,
        // 关了 auto memory 时 Claude 既不读也不写，目录里有文件也不生效。
        // 不提示的话，用户会以为记忆功能坏了。
        mem && mem.autoMemory && mem.autoMemory.enabled === false
          ? h("span", {
              className: "wc-mem-origin wc-mem-origin-bad",
              title: "autoMemoryEnabled=false 或 CLAUDE_CODE_DISABLE_AUTO_MEMORY=1：Claude 不会读取也不会写入这些记忆",
            }, "自动记忆已关闭")
          : null,
        h(Segmented, {
          className: "wc-mem-modes",
          ariaLabel: "显示方式",
          value: mode,
          onChange: pickMode,
          // 记忆页是三选一但允许「再点一次回到分栏」：pickMode 里点当前项会切回 split。
          // 共用层默认不重发 onChange，这里必须显式打开。
          allowReselect: true,
          options: [
            modeBtn("split", "分栏", !mem, "列表和正文各占一半"),
            modeBtn("list", "仅列表", !mem, "只显示文件列表，正文让出宽度"),
            modeBtn("body", "仅正文", !mem || !current, "只显示正文，文件列表让出宽度"),
          ],
        }),
        h("button", {
          type: "button",
          className: "wc-refresh",
          disabled: s.memLoading,
          onClick: onRefresh,
        }, s.memLoading ? "读取中…" : "重新读取")
      ),
      s.memError ? h("p", { className: "wc-err" }, s.memError) : null,
      h("div", {
        className: "wc-mem-grid"
          + (mode === "list" ? " wc-mem-grid-listonly" : "")
          + (mode === "body" ? " wc-mem-grid-single" : ""),
      },
        showList
          ? h("div", { className: "wc-mem-list" },
              loading
                ? h("p", { className: "wc-empty" }, "读取记忆文件…")
                : files.length === 0
                  ? h("p", { className: "wc-empty" }, "没有找到记忆文件")
                  : files.map(fileItem)
            )
          : null,
        showBody
          ? h("div", { className: "wc-mem-detail" },
              s.memFileLoading ? h("p", { className: "wc-empty" }, "读取中…") : body
            )
          : null
      ),
      h("p", { className: "wc-tip" },
        "只读。自动记忆由 Claude 自己维护，插件不提供增删改；需要修改请用编辑器打开上面的路径。")
    );
  }

  // 状态与提交逻辑在共用库 feedback-ui（四插件同一套），这里只把它接到
  // 本插件的网络层与 wc-* 样式上。
  function FeedbackSection() {
    const form = useFeedbackForm(ctx.react, {
      repo: FEEDBACK_REPO,
      pluginName: FEEDBACK_PLUGIN_NAME,
      pluginVersion: ctx.version,
      hostVersion: hostAppVersion(),
      send: (text) => getFeedbackNet().send(text),
      quota: () => getFeedbackNet().quota(),
    });
    return form.render(h, {
      prefix: "wc",
      variant: "section",
      rows: 5,
      classes: {
        // 样式全部来自 wc-feedback-*（共用视觉层生成）；这里只补一条说明文字。
        input: "",
        primaryBtn: "",
        secondaryBtn: "",
        hint: "wc-fb-hint",
        note: "",
        linkBtn: "",
        muted: "",
      },
    });
  }

  function SettingsSection() {
    const s = useStore();
    return h("div", { className: "wc-settings" },
      h("label", { className: "wc-check" },
        h("input", {
          type: "checkbox",
          checked: Boolean(s.showDesc),
          onChange: (e) => { void saveSettings({ showDesc: e.target.checked }); },
        }),
        "在列表中显示描述"
      ),
      h("p", { className: "wc-settings-note" },
        "描述只在中央「工作区配置」里显示，右侧面板始终简洁。"),
      h(FeedbackSection, null)
    );
  }

  // 顶部区（统计 + 诊断 + 工具栏）可整体收起，把纵向空间还给列表。
  // 收起后仍留一条紧凑条：标题、条数、覆盖数、诊断数都还在，双击或点按钮展开。
  function CenterHeader({ data, s, groups, active }) {
    const collapsed = Boolean(s.headCollapsed);
    const overridden = (data.plugins || []).concat(data.mcp || [], data.skills || [], data.commands || [])
      .filter(locallyOverridden).length;
    const diagCount = (data.diagnostics || []).length;
    const toggle = () => { void saveSettings({ headCollapsed: !collapsed }); };

    return h("div", { className: "wc-page-head" + (collapsed ? " wc-head-collapsed" : "") },
      h("div", { className: "wc-page-head-main" },
        h("div", { className: "wc-page-title" }, "工作区配置"),
        collapsed
          ? h("span", { className: "wc-head-chips" },
              h("span", { className: "wc-chip" },
                (data.plugins || []).length + " 插件 · " + (data.mcp || []).length + " MCP · "
                  + (data.skills || []).length + " 技能 · " + (data.commands || []).length + " 命令"),
              // 记忆数只有读过一次才有值，没读过就不显示，免得写个「记忆 0」误导。
              s.mem
                ? h("span", { className: "wc-chip" }, "记忆 " + (s.mem.files || []).length)
                : null,
              overridden > 0
                ? h("span", { className: "wc-chip wc-chip-accent" }, "覆盖 " + overridden)
                : null,
              diagCount > 0
                ? h("span", { className: "wc-chip wc-chip-warn" }, "诊断 " + diagCount)
                : null
            )
          : null
      ),
      h("div", { className: "wc-page-head-actions" },
        h("button", {
          type: "button",
          className: "wc-icon-btn",
          title: collapsed ? "展开统计与筛选" : "收起统计与筛选，给列表更多空间",
          "aria-expanded": collapsed ? "false" : "true",
          onClick: toggle,
        }, h("span", { className: "wc-caret-glyph" + (collapsed ? "" : " wc-up") })),
        h("button", {
          type: "button",
          className: "wc-refresh",
          disabled: s.loading,
          onClick: () => {
            if (!s.ws) return;
            void refresh(s.ws);
            // 记忆已经读过一次的话跟着刷新，省得用户再点一次。
            if (s.mem) void loadMemory();
          },
        }, s.loading ? "读取中…" : "刷新")
      )
    );
  }

  function Body({ mode, part }) {
    const s = useStore();
    if (!s.data) {
      if (part === "list" || part === "tabs") return null;
      return h("div", { className: "wc-body" },
        s.loading
          ? h("p", { className: "wc-empty" }, "读取中…")
          : h("p", { className: "wc-empty" }, "打开一个工作区后自动读取。")
      );
    }
    const data = s.data;
    const groups = [
      { key: "plugin", title: "插件", rail: "插件", rows: data.plugins || [], empty: "没有可管理的插件", fold: false },
      { key: "mcp", title: "MCP", rail: "MCP", rows: data.mcp || [], empty: "没有继承到 MCP 服务器", fold: false },
      { key: "skill", title: "技能", rail: "技能", rows: data.skills || [], empty: "没有发现技能", fold: true },
      { key: "command", title: "命令", rail: "命令", rows: data.commands || [], empty: "没有发现自定义命令", fold: true },
    ];
    const tip = h("p", { className: "wc-tip" },
      "只写项目级 .claude/settings.local.json；全局配置不受影响。");

    const active = groups.some((g) => g.key === s.activeKind) ? s.activeKind : "plugin";
    const current = groups.find((g) => g.key === active);
    const memActive = s.activeKind === "memory";

    if (mode === "center") {
      // 头部拆成两段：标题栏（CenterHeader）常驻，统计/诊断/工具栏随「收起」隐藏。
      if (part === "head" && !s.headCollapsed) {
        return h("div", { className: "wc-body" },
          h("p", { className: "wc-page-sub", title: data.workspace },
            "工作区：" + data.workspace + " · 只影响当前工作区，全局配置由 CC Switch 管理。"),
          h(Stats, { data }),
          h(Diagnostics, { data }),
          // 记忆是只读浏览，没有「当前类别」也没有本地覆盖的概念，工具栏整块不出。
          memActive ? null : h("div", { className: "wc-detail-bar wc-toolbar-row" },
            h("input", {
              className: "wc-search",
              type: "search",
              placeholder: "搜索当前类别：" + current.title,
              value: s.query || "",
              onChange: (e) => set({ query: e.target.value }),
            }),
            h("button", {
              type: "button",
              className: "wc-filter" + (s.onlyOverridden ? " wc-on" : ""),
              title: "只显示在 settings.local.json 里被本机改过的项",
              onClick: () => set({ onlyOverridden: !s.onlyOverridden }),
            }, "只看本地覆盖")
          )
        );
      }
      if (part === "head") return null;
      const q = String(s.query || "").trim().toLowerCase();
      const only = Boolean(s.onlyOverridden);
      // 搜索与筛选只作用于当前类别：一次只看一类，不存在「搜了三个列表」的歧义。
      const visible = memActive ? [] : current.rows.filter((row) =>
        (!q || String(row.name).toLowerCase().includes(q)) &&
        (!only || locallyOverridden(row))
      );
      const navItem = (g) => {
        const covered = g.rows.filter(locallyOverridden).length;
        return h("button", {
          key: g.key,
          type: "button",
          className: "wc-nav-item" + (active === g.key && !memActive ? " wc-on" : ""),
          "aria-current": active === g.key && !memActive ? "true" : undefined,
          onClick: () => {
            // 换类别时清掉上一个类别留下的搜索词，避免「切过去一片空白」。
            set({ activeKind: g.key, query: "" });
          },
        },
          h("span", { className: "wc-nav-name" }, g.title),
          h("span", { className: "wc-nav-counts" },
            h("span", { className: "wc-nav-num" }, g.rows.length),
            covered > 0
              ? h("span", { className: "wc-nav-badge", title: "在本项目被改过的项数" }, covered)
              : null
          )
        );
      };
      const memCount = s.mem ? (s.mem.files || []).length : 0;
      const memNav = h("button", {
        key: "memory",
        type: "button",
        className: "wc-nav-item" + (memActive ? " wc-on" : ""),
        "aria-current": memActive ? "true" : undefined,
        onClick: () => {
          set({ activeKind: "memory", query: "" });
          // 进这个类别才读一次：记忆文件与配置无关，不该拖慢每次扫描。
          if (!s.mem && !s.memLoading) void loadMemory();
        },
      },
        h("span", { className: "wc-nav-name" }, "记忆"),
        h("span", { className: "wc-nav-counts" },
          h("span", { className: "wc-nav-num" }, s.mem ? memCount : "—")
        )
      );
      // 左侧导航 + 右侧详情：导航常驻，右侧只渲染当前类别。
      // 导航可以折成图标栏，把宽度让给详情；但折叠后仍要能切类别，
      // 否则收起就等于把导航弄丢了（用户反馈过）。
      const navCollapsed = Boolean(s.navCollapsed);
      const railItem = (key, label, isOn, onClick) => h("button", {
        key: key,
        type: "button",
        className: "wc-rail-item" + (isOn ? " wc-on" : ""),
        title: label,
        "aria-current": isOn ? "true" : undefined,
        onClick: onClick,
      }, label);
      return h("div", { className: "wc-body" },
        h("div", { className: "wc-center-layout" + (navCollapsed ? " wc-layout-nav-collapsed" : "") },
          navCollapsed
            ? h("div", { className: "wc-nav-rail", role: "navigation", "aria-label": "配置类别" },
                h("button", {
                  type: "button",
                  className: "wc-rail-toggle",
                  title: "展开类别导航",
                  "aria-label": "展开类别导航",
                  "aria-expanded": "false",
                  onClick: () => { void saveSettings({ navCollapsed: false }); },
                }, h("span", { className: "wc-rail-caret" })),
                groups.map((g) => railItem(g.key, g.rail, active === g.key && !memActive, () => {
                  set({ activeKind: g.key, query: "" });
                })),
                h("div", { className: "wc-nav-sep", "aria-hidden": "true" }),
                railItem("memory", "记忆", memActive, () => {
                  set({ activeKind: "memory", query: "" });
                  if (!s.mem && !s.memLoading) void loadMemory();
                })
              )
            : h("nav", { className: "wc-nav", "aria-label": "配置类别" },
                h("div", { className: "wc-nav-head" },
                  h("span", { className: "wc-nav-head-title" }, "类别"),
                  h("button", {
                    type: "button",
                    className: "wc-icon-btn",
                    title: "收起类别导航，给详情更多宽度",
                    "aria-expanded": "true",
                    onClick: () => { void saveSettings({ navCollapsed: true }); },
                  }, h("span", { className: "wc-caret-glyph" }))
                ),
                groups.map(navItem),
                h("div", { className: "wc-nav-sep", "aria-hidden": "true" }),
                memNav
              ),
          h("div", { className: "wc-detail" },
            memActive
              ? h(MemoryView, { s, onPick: openMemoryFile, onRefresh: () => { void loadMemory(); } })
              : h(Section, {
                  title: current.title + "（" + current.rows.length + "）",
                  rows: visible,
                  empty: q || only ? "没有匹配的项" : current.empty,
                  compact: false,
                  foldLocked: current.fold,
                  showDesc: s.showDesc,
                  action: h(BulkBar, {
                    rows: current.rows,
                    filtered: visible,
                    busy: s.busy === "many",
                  }),
                })
          )
        ),
        tip
      );
    }

    // 页内页签条固定在滚动区外：列表再长也不会把切换器顶走。
    if (part === "tabs") {
      return h("div", { className: "wc-tabbar" },
        h("div", { className: "wc-tabs" },
          groups.map((g) => h("button", {
            key: g.key,
            type: "button",
            className: "wc-tab" + (active === g.key ? " wc-on" : ""),
            // 条数在窄侧栏里会被容器查询隐藏，title 保证它不丢。
            title: g.title + "（" + g.rows.length + "）",
            onClick: () => set({ activeKind: g.key }),
          },
            g.title,
            h("span", { className: "wc-tab-count" }, "（" + g.rows.length + "）")
          ))
        )
      );
    }

    return h("div", { className: "wc-body" },
      h("p", { className: "wc-path", title: data.workspace }, "工作区：" + data.workspace),
      h(Section, {
        title: current.title,
        rows: current.rows,
        empty: current.empty,
        compact: true,
        hideTitle: true,
        foldLocked: current.fold,
        showDesc: false,
      }),
      tip
    );
  }

  function Head({ s, onRefresh }) {
    return h("div", { className: "wc-head" },
      h("div", { className: "wc-title" }, "工作区配置"),
      h("button", {
        type: "button",
        className: "wc-refresh",
        disabled: s.loading,
        onClick: onRefresh,
      }, s.loading ? "读取中…" : "刷新")
    );
  }

  function Panel({ workspacePath }) {
    const s = useStore();
    useAutoClearNote(s.note);
    const scrollRef = useRef(null);
    useEffect(() => {
      const fromProps = workspacePath || "";
      if (!fromProps) {
        // 宿主没通过 prop 传工作区时主动问一次；此时保留已有结果，不清空。
        void syncHostWorkspace();
        return;
      }
      if (fromProps === store.ws) {
        if (store.manual) {
          manualBase = "";
          set({ manual: false });
        }
        return;
      }
      // 宿主主动传来了新工作区：这算一次真正的会话切换，手动选择到此为止。
      manualBase = "";
      // 换工作区时记忆列表必须一起作废，否则会显示上一个工作区的文件。
      set({ ws: fromProps, manual: false, data: null, error: "", note: "", probes: {}, docs: {} });
      resetMemory();
      void refresh(fromProps);
    }, [workspacePath]);
    // 切页内页签时回到顶部：换了类别还停在上一类的滚动位置，
    // 看上去就像「点了没反应」。
    useEffect(() => {
      const el = scrollRef.current;
      if (el && typeof el.scrollTop === "number") el.scrollTop = 0;
    }, [s.activeKind]);
    return h("div", { className: "wc-root wc-compact" },
      h(Head, { s, onRefresh: () => refresh(workspacePath || s.ws) }),
      // 页内页签放在滚动区之外：列表多长都不影响切换。
      h(Body, { mode: "panel", part: "tabs" }),
      h("div", { className: "wc-scroll", ref: scrollRef },
        s.data && (s.data.diagnostics || []).length > 0
          ? h("button", {
              type: "button",
              className: "wc-diag-mini",
              onClick: () => { ctx.ui.openCenterTab(TAB_KEY); },
            }, "诊断 " + s.data.diagnostics.length + " 项 · 打开中央面板清理")
          : null,
        h(Body, { mode: "panel" })
      ),
      h(Toast, { note: s.note, error: s.error })
    );
  }

  function Center() {
    const s = useStore();
    useAutoClearNote(s.note);
    const [spaces, setSpaces] = useState(null);
    const [pickError, setPickError] = useState("");

    useEffect(() => {
      // 宿主可能已经给了工作区，但插件刚打开时还没同步过，先问一次。
      if (!s.ws) void syncHostWorkspace();
      if (s.ws) return;
      let alive = true;
      (async () => {
        try {
          const rows = ctx.workspaces && typeof ctx.workspaces.list === "function"
            ? await ctx.workspaces.list()
            : [];
          if (alive) setSpaces(Array.isArray(rows) ? rows : []);
        } catch (err) {
          if (alive) setPickError(String((err && err.message) || err));
        }
      })();
      return () => { alive = false; };
    }, [s.ws]);

    if (!s.ws) {
      return h("div", { className: "wc-root wc-center" },
        h(Head, { s, onRefresh: () => {} }),
        h("div", { className: "wc-scroll" },
          h("p", { className: "wc-empty" }, "选择一个工作区："),
          spaces === null
            ? h("p", { className: "wc-empty" }, "读取中…")
            : spaces.length === 0
              ? h("p", { className: "wc-empty" }, "没有已登记的工作区；先在侧栏打开一个目录。")
              : h("div", { className: "wc-card" },
                  spaces.map((row) => h("button", {
                    key: row.id || row.path,
                    type: "button",
                    className: "wc-pick",
                    onClick: () => {
                      if (!row.path) return;
                      // 手动选的工作区在宿主换会话之前一直保留，否则轮询会把它拉回去。
                      // 基线钉在这里：轮询只有发现宿主离开这个值才判定「切了会话」。
                      manualBase = lastHostWs;
                      set({ ws: row.path, manual: true, data: null, error: "", note: "", probes: {}, docs: {} });
                      resetMemory();
                      void refresh(row.path);
                    },
                  },
                    h("span", { className: "wc-name" }, row.path),
                    h("span", { className: "wc-meta" }, row.kind || "")
                  ))),
          pickError ? h("p", { className: "wc-err" }, pickError) : null
        )
      );
    }

    return h("div", { className: "wc-root wc-center" },
      s.data
        ? h(CenterHeader, { data: s.data, s })
        : h("div", { className: "wc-page-head" },
            h("div", { className: "wc-page-title" }, "工作区配置"),
            h("button", {
              type: "button",
              className: "wc-refresh",
              disabled: s.loading,
              onClick: () => { if (s.ws) void refresh(s.ws); },
            }, s.loading ? "读取中…" : "刷新")
          ),
      h("div", { className: "wc-page-fixed" },
        h(Body, { mode: "center", part: "head" })
      ),
      // 记忆页要在内部两栏各自滚动，所以这一层本身不能滚。
      h("div", { className: "wc-scroll wc-center-scroll" + (s.activeKind === "memory" ? " wc-scroll-fixed" : "") },
        h(Body, { mode: "center", part: "list" })
      ),
      h(Toast, { note: s.note, error: s.error })
    );
  }

  ctx.theme.injectCss(CSS);

  // 插件打开时先同步一次，别让用户先看到空列表再等下一个轮询。
  void syncHostWorkspace();
  const hostTimer = setInterval(() => {
    // 后台窗口没必要轮询：这时用户不在看，切回来时 visibilitychange 会补一次。
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    void syncHostWorkspace();
  }, HOST_WORKSPACE_POLL_MS);
  const visibilityHandler = () => {
    if (typeof document !== "undefined" && document.visibilityState === "visible") {
      void syncHostWorkspace();
    }
  };
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("visibilitychange", visibilityHandler);
  }

  const disposers = [
    ctx.ui.registerPanelTab({
      key: TAB_KEY,
      label: () => "工作区配置",
      icon: PanelGlyph,
      component: Panel,
      order: 60,
    }),
    ctx.ui.registerCenterTab({
      key: TAB_KEY,
      title: () => "工作区配置",
      icon: GlyphOnly,
      component: Center,
      order: 60,
    }),
    ctx.ui.registerSidebarNav({
      key: PLUGIN_ID,
      label: () => "工作区配置",
      icon: GlyphOnly,
      order: 60,
      onOpen: () => { ctx.ui.openCenterTab(TAB_KEY); },
    }),
    ctx.ui.registerCommand({
      key: PLUGIN_ID,
      title: () => "工作区配置：打开当前工作区配置",
      keywords: () => ["工作区", "配置", "workspace", "config", "mcp", "plugin", "skill"],
      run: () => { ctx.ui.openCenterTab(TAB_KEY); },
    }),
    ctx.ui.registerSettingsSection({
      key: "settings",
      label: () => "工作区配置",
      icon: GlyphOnly,
      component: SettingsSection,
    }),
  ];

  return () => {
    clearInterval(hostTimer);
    if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
      document.removeEventListener("visibilitychange", visibilityHandler);
    }
    for (const dispose of disposers) {
      try { dispose(); } catch { /* 宿主可能已回收 */ }
    }
    subs.clear();
  };
}
