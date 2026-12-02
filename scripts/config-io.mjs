#!/usr/bin/env node
/* 子进程：读写项目级 Claude Code 配置。
 *
 * 插件本体拿不到文件系统，只能把这份脚本落盘后经 exec:node 执行。
 * 构建时 scripts/build.mjs 会把 src/lib/model.mjs 的源码内联进来，
 * 所以这里唯一允许的兄弟 import 是 model；其余只能用 node 内置模块。
 *
 * 用法：
 *   node config-io.mjs scan <workspace>
 *   node config-io.mjs set  <workspace> <plugin|mcp|skill> <id> <inherit|on|off>
 *   node config-io.mjs probe <workspace> <serverName>   ← 会真的启动 server
 * 输出：单行 JSON，ok=false 时附带 error。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  PROJECT_SETTINGS_REL,
  SHARED_SETTINGS_REL,
  getPluginState,
  setPluginState,
  getMcpState,
  setMcpState,
  getMcpApproval,
  setMcpApproval,
  mcpBlockReason,
  getSkillState,
  setSkillState,
  commandNameFromRel,
  effectiveState,
} from "../src/lib/model.mjs";

const HOME = process.env.USERPROFILE || process.env.HOME || os.homedir();
// 设了 CLAUDE_CONFIG_DIR 时，Claude Code 会把 settings.json、.claude.json、
// plugins/、projects/ 全部搬进这个目录（官方文档：该页所有 ~/.claude 路径都改到这里）。
// 硬编码 ~/.claude 会读到一片空，面板显示成「什么都没配」。实测 2.1.319 确实如此。
// 注意 .claude.json 只在设了这个变量时才跟着走，默认仍在 HOME 根上。
const CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR
  ? path.resolve(process.env.CLAUDE_CONFIG_DIR)
  : path.join(HOME, ".claude");
const CLAUDE_DIR = CONFIG_DIR;
const CLAUDE_JSON = process.env.CLAUDE_CONFIG_DIR
  ? path.join(CONFIG_DIR, ".claude.json")
  : path.join(HOME, ".claude.json");

function readJson(file) {
  try {
    let text = fs.readFileSync(file, "utf8");
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * 严格读取：把「文件不存在」和「存在但解析失败」分开。
 *
 * 写入前必须用这个。settings.local.json 里可能同时住着用户手写的 permissions、
 * hooks、env 等键；一旦解析失败就被当成空对象写回，等于整份配置被清空。
 * 这种情况要么报错停止，要么提示用户自己修，绝不能静默覆盖。
 */
function readJsonStrict(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") return { value: null, error: null };
    return { value: null, error: "读取失败：" + ((err && err.message) || err) };
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  // 空文件按「还没配置」处理，写回时自然变成一份新配置。
  if (!text.trim()) return { value: null, error: null };
  try {
    const value = JSON.parse(text);
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      return { value: null, error: "顶层不是 JSON 对象" };
    }
    return { value, error: null };
  } catch (err) {
    return { value: null, error: String((err && err.message) || err) };
  }
}

/** 写之前读；文件坏了就抛错，宁可这次操作失败也不吞掉用户的其它配置。 */
function readForWrite(file) {
  const { value, error } = readJsonStrict(file);
  if (error) {
    throw new Error("项目配置不是合法 JSON，为避免覆盖已停止写入：" + file + "（" + error + "）");
  }
  return value || {};
}

function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + ".tmp-" + process.pid;
  const body = JSON.stringify(data, null, 2) + "\n";
  fs.writeFileSync(tmp, body, "utf8");
  fs.renameSync(tmp, file);
}

const norm = (p) => String(p || "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();

/** 相对工作区的路径，用于在界面上指出技能/命令文件在哪。根目录下的只给文件名。 */
function describeRel(ws, file) {
  const rel = path.relative(ws, file).replace(/\\/g, "/");
  // 文件不在工作区里（个人 / 插件来源）就没有可展示的相对路径。
  // 跨盘符时 path.relative 会原样返回绝对路径，同样要挡掉，否则界面上
  // 个人技能会显示成一条以 `C:/Users/...` 开头的「相对路径」。
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return "";
  return rel;
}

function findProjectEntry(config, ws) {
  const projects = (config && config.projects) || {};
  const target = norm(ws);
  const key = Object.keys(projects).find((k) => norm(k) === target);
  return key ? projects[key] : null;
}

function listSkillDirs(root, source, plugin) {
  const out = [];
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const md = path.join(root, entry.name, "SKILL.md");
    if (!fs.existsSync(md)) continue;
    const meta = readSkillMeta(md);
    // 技能名优先取 frontmatter 的 name，目录名只是回落（官方文档明确）。
    // 用目录名当键时，一旦两者不一致，写进 skillOverrides 的键就对不上
    // Claude Code 认的那个名字，开关看起来生效、实际什么也没改。
    out.push({
      name: meta.name || entry.name,
      dirName: entry.name,
      source,
      plugin: plugin || null,
      path: md,
      description: meta.description,
    });
  }
  return out;
}

// 目录里嵌套项目的数量上限。用 20 层挡住符号链接成环；再深的仓库结构
// 也不该为了列技能把整棵树走一遍。
const NEST_MAX_DEPTH = 20;
const NEST_SKIP_DIRS = new Set([
  "node_modules", ".git", "dist", "build", "out", "target",
  "vendor", "__pycache__", ".venv", "venv", ".next", ".turbo", "coverage",
]);
const NEST_MAX_ENTRIES = 5000;

/**
 * 找出工作区里嵌套的 `.claude` 目录。官方支持子目录里的技能
 * （`apps/web/.claude/skills/x/SKILL.md`），命令同理。
 *
 * 只走项目内部的目录，跳过 node_modules / dist 这类不可能放技能的地方——
 * 否则一个前端仓库就要 stat 上万次。
 */
function findNestedClaudeDirs(ws, maxDepth) {
  const dirs = [];
  const skip = NEST_SKIP_DIRS;
  let seen = 0;

  const walk = (dir, depth) => {
    if (depth > maxDepth || seen > NEST_MAX_ENTRIES) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (seen++ > NEST_MAX_ENTRIES) return;
      if (!entry.isDirectory() || skip.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.name === ".claude") {
        dirs.push(full);
        // .claude 内部不再往下找。
        continue;
      }
      // 跟随符号链接会成环；只走真实目录。
      if (entry.isSymbolicLink()) continue;
      walk(full, depth + 1);
    }
  };

  walk(ws, 0);
  return dirs;
}

/**
 * 命令文件：`.claude/commands/**\/*.md`。
 *
 * 命令是技能的旧格式，Claude Code 已经把两者并到一起，写同一个 `skillOverrides`。
 * 但命名规则不同：命令文件没有 `name` frontmatter 字段，只能取路径——
 * 文件名去扩展名，子目录用 `:` 连起来（`commands/frontend/component.md` → `frontend:component`）。
 * 用别的键写进去 Claude Code 不认，开关就会「看着生效、实际无效」。
 * 2026-11-30 用 2.1.319 实测确认：键名必须是带冒号的完整路径。
 */
function listCommandFiles(root, source, plugin) {
  const out = [];
  const walk = (dir, relParts, depth) => {
    if (depth > NEST_MAX_DEPTH) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const rel = relParts.concat(entry.name).join("/");
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (NEST_SKIP_DIRS.has(entry.name) || entry.isSymbolicLink()) continue;
        walk(full, relParts.concat(entry.name), depth + 1);
      } else if (/\.md$/i.test(entry.name)) {
        // 命令名由路径决定，frontmatter 里没有 name；description 照常读。
        out.push({
          name: commandNameFromRel(rel),
          source,
          plugin: plugin || null,
          path: full,
          description: readSkillMeta(full).description,
        });
      }
    }
  };
  walk(root, [], 0);
  return out;
}

function installedPlugins() {
  const raw = readJson(path.join(CLAUDE_DIR, "plugins", "installed_plugins.json"));
  const map = {};
  const plugins = (raw && raw.plugins) || {};
  for (const [id, list] of Object.entries(plugins)) {
    if (!Array.isArray(list) || list.length === 0) continue;
    const pick = list.find((e) => e && e.scope === "user") || list[0];
    map[id] = {
      installPath: pick && pick.installPath ? pick.installPath : "",
      scopes: list.map((e) => e && e.scope).filter(Boolean),
      // 版本信息就在这份文件里，不需要联网。有的插件（按 git commit 分发的那种）
      // 版本号就是一串 sha，照样原样显示，不猜它是「1.0.0」。
      version: pick && typeof pick.version === "string" ? pick.version : "",
      installedAt: pick && typeof pick.installedAt === "string" ? pick.installedAt : "",
      lastUpdated: pick && typeof pick.lastUpdated === "string" ? pick.lastUpdated : "",
    };
  }
  return map;
}

/**
 * 每个已配置 marketplace 的 git 本地状态。
 *
 * 直接读 `.git/` 下的元数据文件，**不起 git 子进程**：实测单次 git 约 140ms，
 * 8 个市场各跑 3 条命令会让扫描从 0.2s 涨到 2~3s，而这份信息只是展示用。
 * 读文件这条路 8 个市场合计约 5ms。
 *   .git/HEAD               → 本地当前分支（或 detached 的 commit）
 *   .git/refs/heads/<ref>   → 本地 commit；新克隆可能压在 packed-refs 里
 *   .git/FETCH_HEAD         → 最近一次 fetch 下来的远端 commit
 *
 * 能给出「有没有拉取过远端」「本地/远端各自是哪个 commit」。
 * **给不出「落后几个提交」**——那要遍历 git 提交图，非起子进程不可，
 * 代价与收益不成比例。界面据此显示「已拉取过 / 未拉取过」，不冒充知道新旧。
 */
function readGitHead(dir) {
  const gitDir = path.join(dir, ".git");
  const read = (rel) => {
    try {
      return fs.readFileSync(path.join(gitDir, rel), "utf8").trim();
    } catch {
      return "";
    }
  };
  const headRaw = read("HEAD");
  if (!headRaw) return null;
  let local = "";
  if (headRaw.startsWith("ref: ")) {
    const ref = headRaw.slice(5).trim();
    local = read(ref);
    if (!local) {
      // 新克隆的仓库 ref 会被压进 packed-refs，格式是 "<sha> <ref>"。
      const packed = read("packed-refs");
      for (const line of packed.split(/\r?\n/)) {
        if (line.startsWith("#") || !line.trim()) continue;
        const parts = line.trim().split(/\s+/);
        if (parts[1] === ref) { local = parts[0]; break; }
      }
    }
  } else {
    local = headRaw; // detached HEAD，内容就是 commit
  }
  // FETCH_HEAD 每行形如 "<sha>\t\t<url>\t<branch>"。
  const fetchLine = read("FETCH_HEAD").split(/\r?\n/).find((l) => l.trim()) || "";
  const remote = fetchLine.split(/\s+/)[0] || "";
  return {
    local: local ? local.slice(0, 12) : "",
    remote: remote ? remote.slice(0, 12) : "",
    fetched: Boolean(remote),
    // 本地与远端同位 → 极可能是最新的。只两者都读得到时才下这个结论。
    synced: Boolean(local && remote && local.slice(0, 40) === remote.slice(0, 40)),
  };
}

function marketplacePrices() {
  const base = path.join(CLAUDE_DIR, "plugins", "marketplaces");
  const out = new Map();
  let names = [];
  try {
    names = fs.readdirSync(base, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  } catch {
    return out;
  }
  for (const name of names) {
    const info = readGitHead(path.join(base, name));
    if (info) out.set(name, info);
  }
  return out;
}

/* ---------------- 技能 / 命令的收集 ----------------
 *
 * scan 要的是「每个来源各一条」用于展示，readDoc 要的是「全部可读路径」用于白名单。
 * 两者必须用同一份收集逻辑：各写一份的话，界面列出来的文件和能点开预览的文件
 * 迟早对不上，用户就会遇到「列表里有、点开说不存在」。 */

function pluginPairs(installed) {
  return Object.entries(installed)
    .filter(([, info]) => info && info.installPath)
    .map(([id, info]) => {
      const at = id.lastIndexOf("@");
      return { pluginName: at > 0 ? id.slice(0, at) : id, installPath: info.installPath };
    });
}

function dedupeByPath(entries) {
  const seen = new Set();
  return entries.filter((e) => {
    const key = path.resolve(e.path).toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function collectSkillEntries(ws, installed, nestedClaudeDirs) {
  const out = [];
  out.push(...listSkillDirs(path.join(CLAUDE_DIR, "skills"), "personal"));
  out.push(...listSkillDirs(path.join(ws, ".claude", "skills"), "project"));
  for (const dir of nestedClaudeDirs) {
    out.push(...listSkillDirs(path.join(dir, "skills"), "project"));
  }
  for (const { pluginName, installPath } of pluginPairs(installed)) {
    out.push(...listSkillDirs(path.join(installPath, "skills"), "plugin", pluginName));
  }
  // 同名技能可能从多个嵌套目录冒出来；按绝对路径去重，免得同一份文件被列两次。
  return dedupeByPath(out);
}

function collectCommandEntries(ws, installed, nestedClaudeDirs) {
  const out = [];
  out.push(...listCommandFiles(path.join(CLAUDE_DIR, "commands"), "personal"));
  out.push(...listCommandFiles(path.join(ws, ".claude", "commands"), "project"));
  for (const dir of nestedClaudeDirs) {
    out.push(...listCommandFiles(path.join(dir, "commands"), "project"));
  }
  for (const { pluginName, installPath } of pluginPairs(installed)) {
    out.push(...listCommandFiles(path.join(installPath, "commands"), "plugin", pluginName));
  }
  return dedupeByPath(out);
}

/** readDoc 的白名单：当前工作区里所有技能与命令文件。 */
function scanDocSources(ws) {
  const installed = installedPlugins();
  const nested = findNestedClaudeDirs(ws, NEST_MAX_DEPTH);
  return [
    ...collectSkillEntries(ws, installed, nested).map((s) => ({ ...s, kind: "skill" })),
    ...collectCommandEntries(ws, installed, nested).map((c) => ({ ...c, kind: "command" })),
  ];
}

/** 插件 .mcp.json 有两种写法：{ mcpServers: { name: cfg } } 和扁平的 { name: cfg }。 */
function pluginServers(cfg) {
  if (!cfg || typeof cfg !== "object") return {};
  const wrapped = cfg.mcpServers || cfg.servers;
  if (wrapped && typeof wrapped === "object") return wrapped;
  const out = {};
  for (const [key, value] of Object.entries(cfg)) {
    if (value && typeof value === "object"
      && ("command" in value || "url" in value || "type" in value)) {
      out[key] = value;
    }
  }
  return out;
}

/** 插件描述：优先 .claude-plugin/plugin.json，其次根目录的 plugin.json / manifest.json。 */
function pluginDescription(dir) {
  if (!dir) return "";
  for (const rel of [".claude-plugin/plugin.json", "plugin.json", "manifest.json"]) {
    const cfg = readJson(path.join(dir, rel));
    if (cfg && typeof cfg.description === "string" && cfg.description.trim()) {
      return cfg.description.trim();
    }
  }
  return "";
}

/** SKILL.md frontmatter 里的 name 与 description；只读前 50 行。 */
function readSkillMeta(file) {
  const meta = { name: "", description: "" };
  try {
    const lines = fs.readFileSync(file, "utf8").split(/\r?\n/).slice(0, 50);
    if (!lines.length || lines[0].trim() !== "---") return meta;
    let collecting = false;
    const block = [];
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i];
      if (line.trim() === "---") break;
      if (collecting) {
        if (/^\s+\S/.test(line)) { block.push(line.trim()); continue; }
        collecting = false;
      }
      const nameMatch = /^name:\s*(.*)$/.exec(line);
      if (nameMatch && !meta.name) {
        meta.name = nameMatch[1].replace(/^["']|["']$/g, "").trim();
        continue;
      }
      const match = /^description:\s*(.*)$/.exec(line);
      if (match) {
        const value = match[1].trim();
        if (/^[|>][-+]?$/.test(value)) { collecting = true; continue; }
        meta.description = value.replace(/^["']|["']$/g, "").trim();
      }
    }
    if (collecting || block.length) meta.description = meta.description || block.join(" ").trim();
    return meta;
  } catch {
    return meta;
  }
}

function mcpDescription(cfg) {
  if (!cfg || typeof cfg !== "object") return "";
  if (typeof cfg.url === "string") return cfg.url;
  if (typeof cfg.command === "string") {
    const args = Array.isArray(cfg.args) ? " " + cfg.args.join(" ") : "";
    return (cfg.command + args).trim();
  }
  return "";
}

function scan(ws) {
  const globalSettings = readJson(path.join(CLAUDE_DIR, "settings.json")) || {};
  const globalConfig = readJson(CLAUDE_JSON) || {};
  const localPath = path.join(ws, PROJECT_SETTINGS_REL);
  const sharedPath = path.join(ws, SHARED_SETTINGS_REL);
  // 坏掉的文件不能被当成「没有配置」：那样界面会显示成全部跟随全局，
  // 用户再点一下就覆盖掉了。这里如实读，坏的单独报出来。
  const localRead = readJsonStrict(localPath);
  const local = localRead.value || {};
  const shared = readJson(sharedPath) || {};

  // 项目层：local 压过 shared；面板只写 local。
  const projectLayer = Object.assign({}, shared, local);
  for (const key of ["enabledPlugins", "skillOverrides"]) {
    if (shared[key] || local[key]) {
      projectLayer[key] = Object.assign({}, shared[key] || {}, local[key] || {});
    }
  }
  if (Array.isArray(shared.deniedMcpServers) || Array.isArray(local.deniedMcpServers)) {
    projectLayer.deniedMcpServers = [
      ...(Array.isArray(shared.deniedMcpServers) ? shared.deniedMcpServers : []),
      ...(Array.isArray(local.deniedMcpServers) ? local.deniedMcpServers : []),
    ];
  }

  /* ---------------- plugins ---------------- */

  const installed = installedPlugins();
  const pluginIds = new Set(Object.keys(globalSettings.enabledPlugins || {}));
  for (const id of Object.keys(installed)) pluginIds.add(id);

  const plugins = [];
  // 所有市场状态一次算完，插件多时不会重复 spawn git。
  const markets = marketplacePrices();
  for (const id of [...pluginIds].sort()) {
    const at = id.lastIndexOf("@");
    const name = at > 0 ? id.slice(0, at) : id;
    const marketplace = at > 0 ? id.slice(at + 1) : "";
    const enabled = globalSettings.enabledPlugins && globalSettings.enabledPlugins[id];
    const globalState = enabled === false ? "off" : enabled === true ? "on" : "unknown";
    const projectState = getPluginState(projectLayer, id);
    const info = installed[id];
    plugins.push({
      kind: "plugin",
      id,
      name,
      marketplace,
      installed: Boolean(info),
      installPath: info ? info.installPath : "",
      description: info ? pluginDescription(info.installPath) : "",
      version: info ? info.version : "",
      installedAt: info ? info.installedAt : "",
      lastUpdated: info ? info.lastUpdated : "",
      // 市场缓存的 git 状态（只读）。null 表示该市场不是 git 仓库或读不到。
      // 它只说明「有没有拉取过远端、本地/远端各是哪个 commit」，不代表有没有新版。
      market: installed[id] ? (markets.get(marketplace) || null) : null,
      globalState,
      projectState,
      // 面板只能写 local；shared 是被仓库共享的团队配置，单独列出以便界面说明「跟随」会落到哪一层。
      localState: getPluginState(local, id),
      sharedState: getPluginState(shared, id),
      effectiveState: effectiveState(projectState, globalState),
    });
  }

  /* ---------------- mcp ---------------- */

  const userMcp = globalConfig.mcpServers || {};
  const globalConfigProject = findProjectEntry(globalConfig, ws) || {};
  const localMcp = globalConfigProject.mcpServers || {};
  const projectMcp = (readJson(path.join(ws, ".mcp.json")) || {}).mcpServers || {};

  // 插件自带的 MCP：plugin 包里的 .mcp.json，同样能被 deniedMcpServers 拦住。
  const pluginMcp = {};
  for (const [id, info] of Object.entries(installed)) {
    if (!info.installPath) continue;
    const cfg = readJson(path.join(info.installPath, ".mcp.json"));
    const at = id.lastIndexOf("@");
    const pluginName = at > 0 ? id.slice(0, at) : id;
    for (const [name, value] of Object.entries(pluginServers(cfg))) {
      if (!(name in pluginMcp)) pluginMcp[name] = { plugin: pluginName, config: value };
    }
  }

  const mcpNames = new Set([
    ...Object.keys(userMcp),
    ...Object.keys(localMcp),
    ...Object.keys(projectMcp),
    ...Object.keys(pluginMcp),
  ]);

  const globalDenied = Array.isArray(globalSettings.deniedMcpServers)
    ? globalSettings.deniedMcpServers
    : [];

  // 项目 .mcp.json 的审批结果同样写在 settings.local.json；团队层与全局层也可能
  // 设过。布尔开关按 local > shared > 全局 取值，两个名单取并集——拒绝优先，
  // 所以并集不会把某一层的拒绝「合并掉」。
  const approvalLayer = (() => {
    const out = {};
    for (const layer of [globalSettings, shared, local]) {
      if (layer.enableAllProjectMcpServers !== undefined) {
        out.enableAllProjectMcpServers = layer.enableAllProjectMcpServers;
      }
      for (const key of ["enabledMcpjsonServers", "disabledMcpjsonServers"]) {
        if (Array.isArray(layer[key])) {
          out[key] = [...new Set([...(out[key] || []), ...layer[key]])];
        }
      }
    }
    return out;
  })();

  // 工作区信任与 /mcp 的手动开关都住在 ~/.claude.json 的项目条目里，
  // 不在任何 settings 文件，所以前面几条读取路径都碰不到。
  // hasTrustDialogAccepted 只有显式 true 才算信任；未设置、false 都按未信任处理。
  const workspaceTrusted = globalConfigProject.hasTrustDialogAccepted === true;
  // /mcp 里关掉的 server，键名是 disabledMcpServers（没有 Mcpjson）。
  const runtimeDisabledInProject = Array.isArray(globalConfigProject.disabledMcpServers)
    ? globalConfigProject.disabledMcpServers
    : [];

  const mcp = [...mcpNames].sort().map((name) => {
    const scopes = [];
    if (localMcp[name]) scopes.push("local");
    if (projectMcp[name]) scopes.push("project");
    if (userMcp[name]) scopes.push("user");
    if (pluginMcp[name]) scopes.push("plugin");
    const deniedGlobally = globalDenied.some((e) => e && e.serverName === name);
    // local > project > user > plugin 是 Claude Code 的生效顺序
    const scope = scopes[0] || "user";
    const pluginEntry = pluginMcp[name];
    const config = localMcp[name] || projectMcp[name] || userMcp[name]
      || (pluginEntry && pluginEntry.config) || null;
    const projectState = getMcpState(projectLayer, name);
    const globalState = deniedGlobally ? "off" : "on";
    // 审批只对来自项目 .mcp.json 的定义有意义；user/local/plugin 来源不弹这个窗。
    const approval = projectMcp[name] ? getMcpApproval(approvalLayer, name) : null;
    const projectDenied = getMcpState(projectLayer, name) === "off";
    const blocked = projectMcp[name]
      ? mcpBlockReason({
          globalDenied: deniedGlobally,
          projectDenied,
          approval,
          trusted: workspaceTrusted,
          runtimeDisabled: runtimeDisabledInProject.includes(name),
        })
      : mcpBlockReason({ globalDenied: deniedGlobally, projectDenied, approval: null });
    return {
      kind: "mcp",
      id: name,
      name,
      scope,
      scopes,
      plugin: pluginEntry ? pluginEntry.plugin : null,
      description: mcpDescription(config),
      globalState,
      projectState,
      localState: getMcpState(local, name),
      sharedState: getMcpState(shared, name),
      canEnable: !deniedGlobally,
      projectDefined: Boolean(projectMcp[name]),
      approval,
      allApproved: approvalLayer.enableAllProjectMcpServers === true,
      // null = 会连上；其余是卡住的原因，界面要照实说出来。
      blocked,
      effectiveState: blocked ? "off" : effectiveState(projectState, "on"),
    };
  });

  /* ---------------- skills ---------------- */

  // 嵌套 .claude：官方支持子目录里的技能与命令（monorepo 常见）。
  // 根目录的 .claude 在 collectXxxEntries 里先扫，这里只补子目录，按路径去重。
  const nestedClaudeDirs = findNestedClaudeDirs(ws, NEST_MAX_DEPTH);
  const uniqueSkills = collectSkillEntries(ws, installed, nestedClaudeDirs);

  const globalOverrides = globalSettings.skillOverrides || {};
  const seen = new Map();
  const skillRows = uniqueSkills.map((s) => {
    // 全局层同样是四态，压成 on/off 会让「仅名称」看起来像完整启用。
    const globalState = Object.prototype.hasOwnProperty.call(globalOverrides, s.name)
      ? getSkillState(globalSettings, s.name)
      : "on";
    const projectState = getSkillState(projectLayer, s.name);
    const row = {
      kind: "skill",
      id: s.name,
      name: s.name,
      // 目录名与 frontmatter 不一致时，界面上要能看出文件在哪。
      dirName: s.dirName,
      source: s.source,
      plugin: s.plugin,
      description: s.description || "",
      // 嵌套 .claude 里的技能，让用户看得出它在哪个子项目里。
      rel: describeRel(ws, s.path),
      // 绝对路径：正文预览按它定位文件（readDoc 会拿它跟白名单比对）。
      path: s.path,
      globalState,
      projectState,
      localState: getSkillState(local, s.name),
      sharedState: getSkillState(shared, s.name),
      effectiveState: effectiveState(projectState, globalState),
      controllable: s.source !== "plugin",
    };
    const key = s.name;
    if (!seen.has(key)) seen.set(key, []);
    seen.get(key).push(s.source);
    return row;
  });

  /* ---------------- commands ---------------- */
  // 命令与技能共用 skillOverrides（官方已把旧 .claude/commands 并入 skills），
  // 所以状态读写完全复用同一套函数；差别只在「名字怎么来」和展示。
  const uniqueCommands = collectCommandEntries(ws, installed, nestedClaudeDirs);

  const commandRows = uniqueCommands.map((c) => {
    const globalState = Object.prototype.hasOwnProperty.call(globalOverrides, c.name)
      ? getSkillState(globalSettings, c.name)
      : "on";
    const projectState = getSkillState(projectLayer, c.name);
    return {
      kind: "command",
      id: c.name,
      name: c.name,
      // 文件名就是命令名，另给相对路径方便定位。
      rel: describeRel(ws, c.path),
      path: c.path,
      source: c.source,
      plugin: c.plugin,
      description: c.description || "",
      globalState,
      projectState,
      localState: getSkillState(local, c.name),
      sharedState: getSkillState(shared, c.name),
      effectiveState: effectiveState(projectState, globalState),
      controllable: c.source !== "plugin",
    };
  });

  for (const row of skillRows) {
    const sources = seen.get(row.name) || [];
    row.shadowed = row.source === "personal" && sources.includes("project");
    if (row.controllable && sources.length > 1) {
      row.effectiveSource = sources.includes("personal") ? "personal" : "project";
    } else if (!row.controllable) {
      row.effectiveSource = "plugin";
    } else {
      row.effectiveSource = row.source;
    }
  }

  /* ---------------- diagnostics ---------------- */

  // 面板只列「当前存在的资源」，所以 local 里指向已消失资源的键会完全没有入口。
  // 这里把它们找出来：stale 项可以一键清掉，其余只提示原因。
  const diagnostics = [];
  const seenDiag = new Set();
  // 同名技能可能被多个来源列出（个人版与项目版、或多个插件共用 installPath），
  // 诊断只该报一次。
  const diag = (level, kind, id, name, message, fixable) => {
    const key = level + ":" + kind + ":" + id;
    if (seenDiag.has(key)) return;
    seenDiag.add(key);
    diagnostics.push({ level, kind, id, name, message, fixable: Boolean(fixable) });
  };

  // 配置文件坏了必须最优先报：这时列表里的一切都是「读不到」而不是「没设置」，
  // 而且任何一次写入都会被拒绝（见 readForWrite）。
  if (localRead.error) {
    diag("error", "file", PROJECT_SETTINGS_REL, "settings.local.json",
      "项目配置不是合法 JSON（" + localRead.error + "），面板不会写入，请先手动修复", false);
  }

  const knownPlugins = new Set(plugins.map((p) => p.id));
  for (const id of Object.keys(local.enabledPlugins || {})) {
    if (!knownPlugins.has(id)) diag("stale", "plugin", id, id, "插件已不存在，本地仍保留开关", true);
  }
  for (const p of plugins) {
    if (!p.installed && p.globalState === "on") {
      diag("warn", "plugin", p.id, p.name, "全局启用但本机未安装", false);
    }
  }

  const knownSkills = new Set(skillRows.map((r) => r.name).concat(commandRows.map((r) => r.name)));
  for (const name of Object.keys(local.skillOverrides || {})) {
    // 旧版本用目录名当键，遇到 frontmatter 改了 name 的技能就会留下一条
    // Claude Code 根本不认的键；按残留报出来，用户才知道该清掉。
    if (!knownSkills.has(name)) diag("stale", "skill", name, name, "技能或命令已不存在，本地仍保留开关", true);
  }
  for (const r of skillRows) {
    if (r.shadowed) diag("info", "skill", r.id, r.name, "项目版本被同名个人技能遮蔽", false);
  }
  // 命令与技能写的是同一个 skillOverrides 键，所以「插件不可控」这类判定必须
  // 两边合并成一条：同一项资源不该因为从哪个入口看而给出两种诊断。
  const skillNames = new Set(skillRows.map((r) => r.name));
  const commandNames = new Set(commandRows.map((r) => r.name));
  const pluginLocked = [...skillRows, ...commandRows]
    .filter((r) => r.controllable === false)
    .filter((r) => Object.prototype.hasOwnProperty.call(local.skillOverrides || {}, r.name));
  for (const r of pluginLocked) {
    const what = skillNames.has(r.name) && commandNames.has(r.name) ? "技能或命令" : "技能";
    diag("warn", "skill", r.name, r.name, "插件提供的" + what + "不受本地开关控制", false);
  }
  // 同名命令与技能共用一个 skillOverrides 键：改任一边，两边一起变。
  // 不提示的话，用户在「命令」里关掉 deploy，会觉得「技能」里的 deploy 也莫名关了。
  for (const r of commandRows) {
    if (skillNames.has(r.name)) {
      diag("info", "command", r.id, r.name, "与同名技能共用一个开关，改动会同时影响两者", false);
    }
  }

  const knownMcp = new Set(mcpNames);
  for (const entry of Array.isArray(local.deniedMcpServers) ? local.deniedMcpServers : []) {
    if (entry && entry.serverName && !knownMcp.has(entry.serverName)) {
      diag("stale", "mcp", entry.serverName, entry.serverName, "MCP 已不存在，本地仍保留禁用", true);
    }
  }
  for (const row of mcp) {
    if (row.sharedState === "off") {
      diag("warn", "mcp", row.id, row.name, "团队配置已禁用，本地无法解除", false);
    }
    // 待审批是「看起来配了、其实没连」，比报错更难发现，必须单独提示。
    if (row.approval === "pending") {
      diag("warn", "mcp", row.id, row.name, "项目 .mcp.json 里定义但尚未批准，本次会话不会连接", false);
    }
    // 批准了却没被信任，是比待审批更隐蔽的一种「假绿点」：文件里明明写着批准。
    if (row.blocked === "untrusted") {
      diag("warn", "mcp", row.id, row.name,
        "已批准，但工作区尚未被信任，Claude Code 仍按待审批处理；在终端里运行一次 claude 并接受信任对话框", false);
    }
    if (row.blocked === "runtime-disabled") {
      diag("warn", "mcp", row.id, row.name, "在 /mcp 里被手动关闭了；要恢复请在 /mcp 里重新启用", false);
    }
  }
  if (!workspaceTrusted && mcp.some((r) => r.projectDefined)) {
    // 一个工作区里可能有好几个 .mcp.json server，逐条说会刷屏，这里汇总一条。
    diag("info", "workspace", ws, "工作区",
      "本项目尚未被信任：.mcp.json 里 server 的批准不会生效（拒绝仍然生效）", false);
  }
  // 审批名单和 deniedMcpServers 一样会留残留：.mcp.json 里删掉的 server
  // 仍占着批准/拒绝名单，列表里看不到，重装同名 server 时会突然被自动拒绝。
  const projectMcpNames = new Set(Object.keys(projectMcp));
  for (const key of ["enabledMcpjsonServers", "disabledMcpjsonServers"]) {
    for (const name of Array.isArray(local[key]) ? local[key] : []) {
      if (!projectMcpNames.has(name)) {
        diag("stale", "mcpApproval", name, name,
          "项目 .mcp.json 里已没有这个 server，本地仍保留" + (key === "enabledMcpjsonServers" ? "批准" : "拒绝") + "记录",
          true);
      }
    }
  }

  return {
    ok: true,
    workspace: ws,
    files: { local: localPath, shared: sharedPath },
    pluginCount: plugins.length,
    plugins,
    mcp,
    skills: skillRows,
    commands: commandRows,
    diagnostics,
    // 界面要拿它解释「为什么批准了还没连上」。
    workspaceTrusted,
  };
}

/* ---------------- 记忆文件（只读） ---------------- */

// Claude Code 按工作区路径生成会话目录名：非字母数字一律变 -。
// D:\projects\notes\cc-wrapped → D--projects-notes-cc-wrapped
function memorySlug(ws) {
  return path.resolve(ws).replace(/[^a-zA-Z0-9]/g, "-");
}

/**
 * auto memory 的实际落点。默认推导之外还有三种改写，按覆盖关系依次裁决，
 * 不是并列关系：
 *
 *   1. autoMemoryDirectory   显式指定后完全取代默认推导（绝对路径或 ~/ 开头）
 *   2. CLAUDE_CODE_PROJECT_DIR_NAME  把 <project> 换成固定名，路径变成
 *                              <config dir>/projects/<name>/memory（v2.1.234+）
 *   3. 默认                   <config dir>/projects/<slug>/memory
 *
 * autoMemoryDirectory 的读取顺序与 Claude Code 的 settings 优先级一致：
 * 项目 local > 项目 shared > user。项目层的值受 workspace trust 约束，且
 * blockReadsOutsideWorkingDirectories 开启时仓库指定的目录不被读取——这两种
 * 情况下我们不能假装知道落点，只能如实标出来。
 *
 * 只解析、不创建。界面要能说清「记忆到底存在哪」，否则启用自定义目录后，
 * 面板会对着空目录说「没有记忆」。
 */
function settingsScopes(ws) {
  return [
    { scope: "local", file: path.join(ws, PROJECT_SETTINGS_REL) },
    { scope: "shared", file: path.join(ws, SHARED_SETTINGS_REL) },
    { scope: "user", file: path.join(CLAUDE_DIR, "settings.json") },
  ];
}

/** 按 settings 优先级取第一个出现的单值键；返回 { value, scope } 或 null。 */
function pickSetting(ws, key) {
  for (const { scope, file } of settingsScopes(ws)) {
    const settings = readJson(file);
    if (settings && Object.prototype.hasOwnProperty.call(settings, key)) {
      return { value: settings[key], scope };
    }
  }
  return null;
}

/** 工作区是否被信任：`~/.claude.json` 的 projects[ws].hasTrustDialogAccepted。 */
function workspaceTrusted(ws) {
  const config = readJson(CLAUDE_JSON) || {};
  const entry = findProjectEntry(config, ws);
  return Boolean(entry && entry.hasTrustDialogAccepted === true);
}

function resolveAutoMemory(ws) {
  const picked = pickSetting(ws, "autoMemoryDirectory");
  const custom = picked && typeof picked.value === "string" ? picked.value.trim() : "";

  if (custom) {
    const isTilde = custom === "~" || custom.startsWith("~/") || custom.startsWith("~\\");
    const dir = isTilde ? path.join(HOME, custom.slice(1)) : custom;
    // 官方要求是绝对路径或 ~/ 开头。写成相对路径时 Claude Code 的行为没有文档，
    // 这里按相对当前工作区解释，但把 valid 标成 false，界面一并说明。
    const absolute = path.isAbsolute(dir);
    // 项目层指定的目录受 workspace trust 约束；blockReadsOutsideWorkingDirectories
    // 开启时仓库指定的目录一律不读。两种都按「不采用」处理并回落默认推导——
    // 这不是猜测，官方明确说了不生效。
    const perms = pickSetting(ws, "permissions");
    const blockReads = Boolean(
      perms && perms.value && typeof perms.value === "object"
      && perms.value.blockReadsOutsideWorkingDirectories === true,
    );
    const trusted = workspaceTrusted(ws);
    const ignoredBy = picked.scope !== "user" && !trusted
      ? "untrusted"
      : picked.scope !== "user" && blockReads
        ? "blocked-reads"
        : "";
    if (ignoredBy) {
      return {
        dir: path.join(CLAUDE_DIR, "projects", memorySlug(ws), "memory"),
        origin: "autoMemoryDirectory-ignored",
        configured: custom,
        valid: absolute,
        scope: picked.scope,
        ignoredBy,
        explicit: false,
      };
    }
    return {
      dir: absolute ? path.resolve(dir) : path.resolve(ws, dir),
      origin: "autoMemoryDirectory",
      configured: custom,
      valid: absolute,
      scope: picked.scope,
      ignoredBy: "",
      explicit: true,
    };
  }

  const fixedName = String(process.env.CLAUDE_CODE_PROJECT_DIR_NAME || "").trim();
  if (fixedName) {
    return {
      dir: path.join(CLAUDE_DIR, "projects", fixedName, "memory"),
      origin: "project-dir-name",
      configured: fixedName,
      valid: true,
      scope: "env",
      ignoredBy: "",
      explicit: true,
    };
  }

  return {
    dir: path.join(CLAUDE_DIR, "projects", memorySlug(ws), "memory"),
    origin: "slug",
    configured: memorySlug(ws),
    valid: true,
    scope: "derive",
    ignoredBy: "",
    explicit: false,
  };
}

/**
 * 自动记忆是否被关掉。关了之后 Claude 既不读也不写，目录里就算有文件也不生效，
 * 面板必须说出来——否则用户会以为记忆坏了。
 * 优先级：环境变量 > 项目 local/shared 的 autoMemoryEnabled > user settings。
 */
function autoMemoryEnabled(ws) {
  if (process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY === "1") return false;
  const picked = pickSetting(ws, "autoMemoryEnabled");
  return picked ? picked.value !== false : true;
}

// subagent 持久记忆的三个 scope（subagent frontmatter 写 memory: user|project|local）。
// 它们在官方文档里明确属于 auto memory：结构同样是 MEMORY.md + topic 文件，
// 同样受 autoMemoryEnabled / CLAUDE_CODE_DISABLE_AUTO_MEMORY 控制。
//   user     ~/.claude/agent-memory/<agent>/
//   project  <repo>/.claude/agent-memory/<agent>/
//   local    <repo>/.claude/agent-memory-local/<agent>/
const AGENT_MEMORY_DIRS = [
  { root: "user", rel: ["agent-memory"] },
  { root: "project", rel: [".claude", "agent-memory"] },
  { root: "local", rel: [".claude", "agent-memory-local"] },
];
const AGENT_MEMORY_MAX_AGENTS = 40;

/**
 * `~/.claude/memory/**\/*.md` —— 社区约定的「全局记忆」目录。
 *
 * 它**不是**官方加载路径：Claude Code 只自动加载 `~/.claude/projects/<slug>/memory/`
 * （见 anthropics/claude-code#62026，用户报告这个目录「看着像官方的却没人读」）。
 * 社区普遍在这里放跨项目的偏好与约定，靠 `~/.claude/CLAUDE.md` 里写一条
 * 「session 开始读 memory/」来手动喂给模型。
 *
 * 形态和自动记忆一样（`MEMORY.md` 索引 + 主题文件），所以照常列出、可预览；
 * 来源单独标成 `legacy`，界面上必须说清它不是自动生效的那套。
 * 子目录（`personal/`、`domain/x/`、`tools/` 等）是各工具自己的分法，一并列出。
 */
const LEGACY_MEMORY_MAX_FILES = 300;

function listLegacyMemory(push) {
  const root = path.join(CLAUDE_DIR, "memory");
  let count = 0;
  const walk = (dir, depth) => {
    if (depth > 6 || count >= LEGACY_MEMORY_MAX_FILES) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (count >= LEGACY_MEMORY_MAX_FILES) return;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.isSymbolicLink()) continue;
        walk(full, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith(".md")) {
        // 展示路径相对 CLAUDE_DIR（`memory/...`），用户一眼看出它不在当前工作区。
        push("legacy", CLAUDE_DIR, full);
        count += 1;
      }
    }
  };
  walk(root, 0);
}

/**
 * 扫 `.claude/rules/*.md`。
 *
 * 两层的目录位置并不对称，容易搞错：
 *   项目  <ws>/.claude/rules/
 *   用户  <config dir>/rules/        ← 注意：不是 <config dir>/.claude/rules
 *
 * 官方语义：用户级规则所有项目生效，但**优先级低于项目级**，同名冲突时项目赢。
 * `root` 决定展示路径相对谁，这样 `~/.claude/rules/x.md` 显示成 `rules/x.md`，
 * 和工作区里的 `.claude/rules/x.md` 一眼能分开。
 */
function listRuleFiles(rulesDir, root, source, push) {
  let entries = [];
  try {
    entries = fs.readdirSync(rulesDir, { withFileTypes: true });
  } catch {
    // 没有 rules 目录是常态
    return;
  }
  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith(".md")) {
      push(source, root, path.join(rulesDir, entry.name));
    }
  }
}

/** 枚举 subagent 记忆目录；每个 agent 一个子目录，只取名字用于展示。 */
function listAgentMemory(ws) {
  const out = [];
  const wsAbs = path.resolve(ws);
  for (const { root, rel } of AGENT_MEMORY_DIRS) {
    const base = root === "user"
      ? path.join(CLAUDE_DIR, ...rel)
      : path.join(wsAbs, ...rel);
    let entries = [];
    try {
      entries = fs.readdirSync(base, { withFileTypes: true });
    } catch {
      // 没启用 subagent 记忆是常态
      continue;
    }
    const agents = entries
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort()
      .slice(0, AGENT_MEMORY_MAX_AGENTS);
    for (const agent of agents) {
      const dir = path.join(base, agent);
      let files = [];
      try {
        files = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      const count = files.filter((e) => e.isFile() && e.name.endsWith(".md")).length;
      out.push({
        scope: root,
        agent,
        dir,
        // 相对工作区（项目内）/ 相对 HOME（user scope），都兜不住就给绝对路径
        rel: (() => {
          const fromRoot = path.relative(root === "user" ? HOME : wsAbs, dir).replace(/\\/g, "/");
          return fromRoot && !fromRoot.startsWith("..") ? fromRoot : dir.replace(/\\/g, "/");
        })(),
        count,
      });
    }
  }
  return out;
}

/** 从 frontmatter / 一级标题里取展示用的标题与描述。只读文件开头。 */
/**
 * 记忆文件的标题 / 描述 / 作用范围。
 *
 * `paths` 只对 rules 有意义（官方：`.claude/rules/*.md` 的 frontmatter 支持
 * 按路径限定生效范围），其余来源读到空数组。它决定这条规则是「全局生效」
 * 还是「只在某些目录下生效」——界面上要能看出来，否则用户不知道自己写的
 * 规则为什么在别的目录不生效。
 */
function readMemoryMeta(file) {
  const base = path.basename(file, ".md");
  try {
    const head = fs.readFileSync(file, "utf8").slice(0, 8192);
    let description = "";
    let paths = [];
    const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(head);
    if (fm) {
      const line = /^description:\s*(.+)$/m.exec(fm[1]);
      if (line) description = line[1].trim().replace(/^["']|["']$/g, "");
      paths = parseFrontmatterPaths(fm[1]);
    }
    const h1 = /^#\s+(.+)$/m.exec(head);
    return { title: h1 ? h1[1].trim() : base, description, paths };
  } catch {
    return { title: base, description: "", paths: [] };
  }
}

/** `paths:` 支持两种写法：行内数组 `[a, b]` 与块状列表（每行 `- a`）。 */
function parseFrontmatterPaths(block) {
  const inline = /^paths:\s*\[(.*)\]\s*$/m.exec(block);
  if (inline) {
    return inline[1].split(",").map((s) => s.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
  }
  // 块状：paths: 之后逐行 `- xxx`，遇到非缩进行就停。
  const lines = block.split(/\r?\n/);
  const start = lines.findIndex((l) => /^paths:\s*$/.test(l));
  if (start < 0) return [];
  const out = [];
  for (let i = start + 1; i < lines.length; i++) {
    const item = /^\s*-\s*(.+)$/.exec(lines[i]);
    if (item) {
      out.push(item[1].trim().replace(/^["']|["']$/g, ""));
      continue;
    }
    if (!/^\s*$/.test(lines[i])) break;
  }
  return out;
}

/**
 * 收集当前工作区相关的全部记忆文件，只读不改。
 *
 * 四类来源：
 *   auto     auto memory 目录（默认 <config dir>/projects/<slug>/memory，可被
 *            autoMemoryDirectory 或 CLAUDE_CODE_PROJECT_DIR_NAME 改写，见
 *            resolveAutoMemory）
 *   agent    subagent 的持久记忆目录，按 scope 分 user / project / local
 *   project  <ws>/CLAUDE.md、<ws>/.claude/CLAUDE.md，以及上级目录链上的 CLAUDE.md
 *   user     <config dir>/CLAUDE.md
 *
 * 返回的 path 是绝对路径，随后 memoryRead 会重新收集一遍并只认这个白名单，
 * 所以外部无法借这个动作读任意文件。
 */
function collectMemory(ws) {
  const files = [];
  const seen = new Set();

  const push = (source, root, file, agent) => {
    const abs = path.resolve(file);
    if (seen.has(abs)) return;
    let st;
    try {
      st = fs.statSync(abs);
    } catch {
      return;
    }
    if (!st.isFile()) return;
    seen.add(abs);
    const meta = readMemoryMeta(abs);
    // 展示路径：在 root 之内就相对 root，否则相对 HOME（避免三个同名
    // CLAUDE.md 排在一起分不清是工作区里的还是全局的）。
    let rel = path.relative(root, abs).replace(/\\/g, "/");
    if (!rel || rel.startsWith("..")) {
      const fromHome = path.relative(HOME, abs).replace(/\\/g, "/");
      // 配了 CLAUDE_CONFIG_DIR 时全局文件不在 HOME 下，相对路径会是一串 ..，
      // 这时直接给绝对路径，用户复制去编辑器才打得开。
      rel = fromHome.startsWith("..") ? abs.replace(/\\/g, "/") : "~/" + fromHome;
    }
    files.push({
      source,
      name: path.basename(abs),
      rel,
      path: abs,
      title: meta.title,
      description: meta.description,
      // 只有 rules 会带：空的表示全局生效。
      paths: meta.paths,
      size: st.size,
      mtime: st.mtimeMs,
      // 仅 subagent 记忆有；界面用它区分「哪个 agent 的记忆」
      agent: agent || "",
    });
  };

  // 项目记忆：Claude Code 会从工作区向上逐级读取 CLAUDE.md。
  // 层级限死，避免磁盘根目录上的杂项被算进来。
  let dir = path.resolve(ws);
  for (let depth = 0; depth < 12; depth++) {
    push("project", dir, path.join(dir, "CLAUDE.md"));
    push("project", dir, path.join(dir, ".claude", "CLAUDE.md"));
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  // 规则目录（官方：CLAUDE.md 的拆分形式，一个主题一个文件）。
  // 两层都要扫：项目级压过用户级，冲突时项目赢——只扫项目那层等于把
  // 「所有项目都生效」的那批规则藏起来了。注意两层的目录位置不对称。
  listRuleFiles(path.join(path.resolve(ws), ".claude", "rules"), path.resolve(ws), "project", push);
  listRuleFiles(path.join(CLAUDE_DIR, "rules"), CLAUDE_DIR, "user-rule", push);

  push("user", CLAUDE_DIR, path.join(CLAUDE_DIR, "CLAUDE.md"));

  // 社区约定的全局记忆目录：不是官方加载路径，但确实存在、社区在写。
  listLegacyMemory(push);

  // 主会话 auto memory。落点由 resolveAutoMemory 裁决，可能已被
  // autoMemoryDirectory / CLAUDE_CODE_PROJECT_DIR_NAME 改到别处。
  const auto = resolveAutoMemory(ws);
  const autoDir = auto.dir;
  try {
    for (const entry of fs.readdirSync(autoDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".md")) {
        push("auto", autoDir, path.join(autoDir, entry.name));
      }
    }
  } catch {
    // 这个工作区还没有自动记忆，目录不存在是正常的
  }

  // subagent 持久记忆：每个 agent 一个目录，同样收录 MEMORY.md 与 topic 文件。
  // 它们由 subagent 通过 Read/Write/Edit 写入，和主会话 auto memory 是两套目录。
  const agents = listAgentMemory(ws);
  for (const agent of agents) {
    const source = "agent-" + agent.scope;
    let entries = [];
    try {
      entries = fs.readdirSync(agent.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith(".md")) {
        push(source, agent.dir, path.join(agent.dir, entry.name), agent.agent);
      }
    }
  }

  // 自动记忆里 MEMORY.md 是索引，排最前；其余按修改时间倒序。
  // user-rule 排在 project 之后：生效时项目规则压过它，展示顺序跟着优先级走。
  const order = {
    auto: 0,
    "agent-project": 1,
    "agent-local": 2,
    "agent-user": 3,
    legacy: 4,
    project: 5,
    "user-rule": 6,
    user: 7,
  };
  files.sort((a, b) => {
    if (order[a.source] !== order[b.source]) return order[a.source] - order[b.source];
    if (a.source === "auto") {
      if (a.name === "MEMORY.md") return -1;
      if (b.name === "MEMORY.md") return 1;
      return b.mtime - a.mtime;
    }
    // subagent 目录里 MEMORY.md 也排最前，其次同一 agent 聚在一起
    if (a.source.startsWith("agent-")) {
      if (a.agent !== b.agent) return String(a.agent).localeCompare(String(b.agent));
      if (a.name === "MEMORY.md") return -1;
      if (b.name === "MEMORY.md") return 1;
      return b.mtime - a.mtime;
    }
    // 社区全局记忆：索引排最前，其余按相对路径（子目录自然聚在一起）。
    if (a.source === "legacy") {
      if (a.name === "MEMORY.md") return -1;
      if (b.name === "MEMORY.md") return 1;
      return a.rel.localeCompare(b.rel);
    }
    return a.rel.localeCompare(b.rel);
  });

  return {
    ok: true,
    workspace: path.resolve(ws),
    slug: memorySlug(ws),
    autoDir,
    // 「记忆实际存在哪」是这页最常被问的问题：来源与是否显式覆盖都带出去，
    // 否则改用 autoMemoryDirectory 之后，面板会对着空目录说「没有记忆」。
    autoMemory: {
      origin: auto.origin,
      configured: auto.configured,
      valid: auto.valid,
      scope: auto.scope,
      ignoredBy: auto.ignoredBy,
      enabled: autoMemoryEnabled(ws),
    },
    agents,
    autoExists: files.some((f) => f.source === "auto"),
    files,
  };
}

const MEMORY_READ_LIMIT = 512 * 1024;

/** 按字符累加字节截断：直接切 Buffer 会把多字节字符拦腰截断，末尾变成乱码替换符。 */
function truncateUtf8(raw, limit) {
  if (Buffer.byteLength(raw, "utf8") <= limit) return { content: raw, truncated: false };
  let used = 0;
  let cut = 0;
  for (const ch of raw) {
    const size = Buffer.byteLength(ch, "utf8");
    if (used + size > limit) break;
    used += size;
    cut += ch.length;
  }
  return { content: raw.slice(0, cut), truncated: true };
}

function readMemory(ws, target) {
  const list = collectMemory(ws);
  const file = list.files.find((f) => f.path === path.resolve(String(target || "")));
  if (!file) throw new Error("记忆文件不存在，或不在可读范围内");
  const raw = fs.readFileSync(file.path, "utf8");
  // 字节数与列表里的 size 用同一口径（stat 的 size 就是 UTF-8 字节数）；
  // 用 raw.length 会按 UTF-16 计数，中文文件在列表和正文里显示成两个数字。
  const { content, truncated } = truncateUtf8(raw, MEMORY_READ_LIMIT);
  return {
    ok: true,
    file: {
      source: file.source,
      name: file.name,
      rel: file.rel,
      path: file.path,
      title: file.title,
      agent: file.agent,
      // 只有 rules 会带：详情区据此显示作用范围。
      paths: file.paths || [],
      size: file.size,
      truncated,
      content,
    },
  };
}

/* ---------------- 技能 / 命令正文（只读） ---------------- */

/**
 * 只读预览某个技能或命令的 Markdown 正文。
 *
 * 和 memoryRead 一样走白名单：重新扫一遍当前工作区，只认这次列出来的文件路径。
 * 不能让界面传任意路径来读——那等于给插件开了一个读全盘的接口。
 */
function readDoc(ws, target) {
  const wanted = path.resolve(String(target || ""));
  const hit = scanDocSources(ws).find((f) => path.resolve(f.path) === wanted);
  if (!hit) throw new Error("技能或命令不存在，或不在可读范围内");
  const raw = fs.readFileSync(hit.path, "utf8");
  const { content, truncated } = truncateUtf8(raw, MEMORY_READ_LIMIT);
  return {
    ok: true,
    doc: {
      kind: hit.kind,
      name: hit.name,
      source: hit.source,
      plugin: hit.plugin || "",
      rel: describeRel(ws, hit.path),
      path: hit.path,
      size: Buffer.byteLength(raw, "utf8"),
      truncated,
      content,
    },
  };
}

/**
 * 诊断区的「清理残留」对所有类型都传 state=inherit，审批也一样：
 * inherit 在这里就是「把这两个名单里的这一条删掉」，等价于回到待审批。
 * 统一在这里转一次，清理路径就不用为审批开特例。
 */
function approvalStateForCleanup(state) {
  return state === "inherit" ? "pending" : state;
}

function set(ws, kind, id, state) {
  const localPath = path.join(ws, PROJECT_SETTINGS_REL);
  const current = readForWrite(localPath);
  let next;
  let effective;
  if (kind === "plugin") next = setPluginState(current, id, state);
  else if (kind === "mcp") next = setMcpState(current, id, state);
  else if (kind === "skill") next = setSkillState(current, id, state);
  // 命令与技能写同一个键，只是入口不同；行为完全一致。
  else if (kind === "command") next = setSkillState(current, id, state);
  else if (kind === "mcpApproval") {
    const out = setMcpApproval(current, id, approvalStateForCleanup(state));
    next = out.settings;
    effective = out.effective;
  } else throw new Error("未知类型：" + kind);
  writeJsonAtomic(localPath, next);
  return { ok: true, file: localPath, settings: next, effective };
}

/** 一次写完多条：同类型共用一个文件，避免每行起一次子进程。 */
function setMany(ws, opsJson) {
  let ops;
  try {
    ops = JSON.parse(opsJson);
  } catch {
    throw new Error("批量操作的参数不是合法 JSON");
  }
  if (!Array.isArray(ops) || ops.length === 0) throw new Error("批量操作为空");
  if (ops.length > 500) throw new Error("单次批量操作不能超过 500 项");

  const localPath = path.join(ws, PROJECT_SETTINGS_REL);
  let next = readForWrite(localPath);
  let applied = 0;
  for (const op of ops) {
    if (!op || typeof op !== "object") continue;
    const { kind, id, state } = op;
    if (kind === "plugin") next = setPluginState(next, id, state);
    else if (kind === "mcp") next = setMcpState(next, id, state);
    else if (kind === "skill") next = setSkillState(next, id, state);
    else if (kind === "command") next = setSkillState(next, id, state);
    else if (kind === "mcpApproval") {
      next = setMcpApproval(next, id, approvalStateForCleanup(state)).settings;
    }
    else throw new Error("未知类型：" + kind);
    applied += 1;
  }
  writeJsonAtomic(localPath, next);
  return { ok: true, file: localPath, applied, settings: next };
}

/* ---------------- MCP 连接自检（会真的启动 server） ---------------- */

// scan 是「按配置推演会不会连上」，这里补的是「让 Claude Code 真的试一次」。
// 两者会不一致，而这正是它存在的理由：推演讲不清的失败原因（命令不存在、
// 启动即崩、握手超时）只有实际连一次才知道。
//
// 代价必须记住：**它真的会拉起 server 进程**，所以只能由用户手动触发，
// 绝不能塞进刷新流程。
/** server 名要交给 shell，先挡住能改变命令结构或越界的字符。 */
function assertServerName(name) {
  // 允许常见的 server 命名（含 scoped 包的 @ / : 与路径分隔），但不允许空白、
  // 引号、分号、重定向、$ 和反引号——任何一个都能改写命令行。
  if (typeof name !== "string" || !/^[A-Za-z0-9._:@/-]+$/.test(name)) {
    throw new Error("server 名含有无法安全传给命令行的字符：" + String(name));
  }
  // 单独的 . / .. 会被当成路径，虽然这里只是拼命令，仍一并挡掉。
  if (name === "." || name === "..") throw new Error("server 名不合法：" + name);
  // 首字符是 `-` 会被 CLI 当成选项解析：`claude mcp get -x` 里的 `-x` 不是
  // server 名。中间与末尾的 `-` 是正常写法（my-server），只挡开头。
  if (name.startsWith("-")) throw new Error("server 名不能以 - 开头（会被当成命令行选项）：" + name);
}

/** 把 `claude mcp get` 的输出翻成状态。纯函数，便于单测覆盖各分支。 */
function parseProbeOutput(out) {
  const lines = String(out || "").split(/\r?\n/);
  const statusLine = lines.find((line) => /^\s*Status:/.test(line)) || "";
  const issueLine = lines.find((line) => /^\s*Issue:/.test(line)) || "";
  const detail = issueLine.replace(/^\s*Issue:\s*/, "").trim();

  // 状态符号是 Claude Code 的输出契约；文字兜底一层，免得换了符号就全成 unknown。
  let status = "unknown";
  if (/^\s*Status:\s*✔/.test(statusLine) || /Connected/i.test(statusLine)) status = "connected";
  else if (/^\s*Status:\s*✘/.test(statusLine) || /Failed to connect/i.test(statusLine)) status = "failed";
  else if (/^\s*Status:\s*⏸/.test(statusLine) || /Pending approval/i.test(statusLine)) status = "pending";
  else if (/^\s*Status:\s*⊘/.test(statusLine) || /Disabled for this project/i.test(statusLine)) status = "disabled";
  // 整行都没有 Status 说明命令没跑起来（找不到 CLI 时就是这样）。
  else if (!statusLine) status = "no-cli";

  return { status, detail: detail || (status === "no-cli" ? "找不到 claude 命令或输出无法解析" : "") };
}

function probeMcp(ws, name) {
  assertServerName(name);
  const started = Date.now();
  const r = spawnSync("claude mcp get " + name, {
    cwd: ws,
    encoding: "utf8",
    timeout: 60000,
    windowsHide: true,
    // Windows 上 claude 是 .cmd 包装，不起 shell 找不到可执行文件。
    shell: true,
  });
  const elapsedMs = Date.now() - started;

  if (r.error) {
    const code = r.error.code || "";
    if (code === "ENOENT") {
      return { ok: true, name, status: "no-cli", detail: "找不到 claude 命令", elapsedMs };
    }
    if (code === "ETIMEDOUT") {
      return { ok: true, name, status: "timeout", detail: "60 秒内没有返回", elapsedMs };
    }
    return { ok: true, name, status: "error", detail: String(r.error.message || code), elapsedMs };
  }

  const parsed = parseProbeOutput(String(r.stdout || "") + "\n" + String(r.stderr || ""));
  return { ok: true, name, status: parsed.status, detail: parsed.detail, elapsedMs };
}

/* ---------------- 输出 ----------------
 *
 * 结果默认走 stdout。但宿主的 exec 在 stdout 较大时**会破坏内容**（实测 MatrixHub
 * 70KB 的输出被截出一段结构错误但语法合法的 JSON：`workspace` 的值变成 files.local
 * 的路径，中间 `","files":{"local":"` 整段消失），解析出来就是「没有返回有效结果」。
 * 所以调用方可以传 `--out <file>`：脚本把完整结果写进文件，stdout 只回一个
 * `{ok:true,out:"<file>"}` 小标记。文件路径由插件数据目录提供，不经过 stdout。 */
function emit(result, outFile) {
  if (outFile) {
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, JSON.stringify(result), "utf8");
    process.stdout.write(JSON.stringify({ ok: result.ok !== false, out: outFile }));
    return;
  }
  process.stdout.write(JSON.stringify(result));
}

/** 把 `--out <file>` 从参数里摘出来，剩下的按位置参数处理。 */
function splitOut(argv) {
  const args = [];
  let out = "";
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--out") {
      out = argv[++i] || "";
    } else if (argv[i].startsWith("--out=")) {
      out = argv[i].slice("--out=".length);
    } else {
      args.push(argv[i]);
    }
  }
  return { args, out };
}

function main() {
  const { args, out } = splitOut(process.argv.slice(2));
  const argv = args;
  const action = argv[0];
  const ws = argv[1];
  if (action === "setMany") {
    if (!ws) throw new Error("用法：config-io.mjs setMany <workspace> <json>");
    if (!fs.existsSync(ws)) throw new Error("工作区不存在：" + ws);
    emit(setMany(ws, argv[2] || "[]"), out);
    return;
  }
  if (action === "probe") {
    if (!ws) throw new Error("用法：config-io.mjs probe <workspace> <serverName>");
    if (!fs.existsSync(ws)) throw new Error("工作区不存在：" + ws);
    emit(probeMcp(ws, argv[2]), out);
    return;
  }
  const [, , kind, id, state] = argv;
  if (!action || !ws) throw new Error("用法：config-io.mjs scan <workspace> | set <workspace> <kind> <id> <state> | memory <workspace> | memoryRead <workspace> <file> | probe <workspace> <serverName>");
  if (!fs.existsSync(ws)) throw new Error("工作区不存在：" + ws);
  let result = null;
  if (action === "scan") result = scan(ws);
  else if (action === "set") result = set(ws, kind, id, state);
  else if (action === "memory") result = collectMemory(ws);
  else if (action === "memoryRead") result = readMemory(ws, argv[2]);
  else if (action === "doc") result = readDoc(ws, argv[2]);
  if (!result) throw new Error("未知动作：" + action);
  emit(result, out);
}

try {
  main();
} catch (err) {
  // 出错时同样走 emit：--out 模式下必须把错误写进文件，否则界面只能拿到
  // 那个小标记，看不到真正的失败原因。
  const fail = { ok: false, error: String((err && err.message) || err) };
  try {
    const { out } = splitOut(process.argv.slice(2));
    emit(fail, out);
  } catch {
    process.stdout.write(JSON.stringify(fail));
  }
  process.exitCode = 1;
}
