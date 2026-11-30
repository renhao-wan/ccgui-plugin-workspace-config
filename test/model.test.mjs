import test from "node:test";
import assert from "node:assert/strict";
import {
  getPluginState,
  setPluginState,
  getMcpState,
  setMcpState,
  getSkillState,
  setSkillState,
  getMcpApproval,
  setMcpApproval,
  mcpBlockReason,
  commandNameFromRel,
  rowKey,
  parseOutput,
  overrideCount,
  effectiveState,
  prune,
} from "../src/lib/model.mjs";

test("plugin 三态：inherit 不写键，off/on 写布尔值", () => {
  assert.equal(getPluginState({}, "a@m"), "inherit");

  const off = setPluginState({}, "a@m", "off");
  assert.deepEqual(off.enabledPlugins, { "a@m": false });
  assert.equal(getPluginState(off, "a@m"), "off");

  const on = setPluginState(off, "a@m", "on");
  assert.deepEqual(on.enabledPlugins, { "a@m": true });
  assert.equal(getPluginState(on, "a@m"), "on");
});

test("plugin 改回 inherit 会删除条目并清掉空对象", () => {
  const off = setPluginState({}, "a@m", "off");
  const back = setPluginState(off, "a@m", "inherit");
  assert.deepEqual(back, {});
  assert.equal("enabledPlugins" in back, false);
});

test("plugin 只删目标条目，保留同键下的其它插件", () => {
  const both = setPluginState(setPluginState({}, "a@m", "off"), "b@m", "on");
  const next = setPluginState(both, "a@m", "inherit");
  assert.deepEqual(next.enabledPlugins, { "b@m": true });
});

test("mcp 只有 inherit/off；on 直接拒绝", () => {
  assert.equal(getMcpState({}, "tavily"), "inherit");

  const off = setMcpState({}, "tavily", "off");
  assert.deepEqual(off.deniedMcpServers, [{ serverName: "tavily" }]);
  assert.equal(getMcpState(off, "tavily"), "off");

  assert.throws(() => setMcpState(off, "tavily", "on"), /无法显式启用/);

  const back = setMcpState(off, "tavily", "inherit");
  assert.deepEqual(back, {});
});

test("mcp 只增删 serverName 条目，保留 command/url 条目", () => {
  const project = {
    deniedMcpServers: [{ serverCommand: ["rm", "-rf"] }, { serverName: "tavily" }],
  };
  const next = setMcpState(project, "tavily", "inherit");
  assert.deepEqual(next.deniedMcpServers, [{ serverCommand: ["rm", "-rf"] }]);
});

test("skill 三态：on 写字符串 on，off 写 off，inherit 删除", () => {
  assert.equal(getSkillState({}, "deploy"), "inherit");

  const on = setSkillState({}, "deploy", "on");
  assert.deepEqual(on.skillOverrides, { deploy: "on" });
  assert.equal(getSkillState(on, "deploy"), "on");

  const off = setSkillState(on, "deploy", "off");
  assert.deepEqual(off.skillOverrides, { deploy: "off" });
  assert.equal(getSkillState(off, "deploy"), "off");

  assert.deepEqual(setSkillState(off, "deploy", "inherit"), {});
});

test("skill 四态原样读出，不被折成 on", () => {
  const project = { skillOverrides: { a: "name-only", b: "user-invocable-only" } };
  assert.equal(getSkillState(project, "a"), "name-only");
  assert.equal(getSkillState(project, "b"), "user-invocable-only");
});

test("skill 四态写入往返，互不覆盖", () => {
  let project = {};
  for (const state of ["on", "name-only", "user-invocable-only", "off"]) {
    project = setSkillState(project, "s", state);
    assert.equal(project.skillOverrides.s, state);
    assert.equal(getSkillState(project, "s"), state);
  }
  // 点「启用」不再把 name-only 改写掉——这是此前的真实缺陷。
  const named = setSkillState({}, "s", "name-only");
  assert.equal(getSkillState(setSkillState(named, "s", "on"), "s"), "on");
  assert.deepEqual(setSkillState({ skillOverrides: { s: "name-only" } }, "s", "inherit"), {});
});

test("skill 未知取值读成 unknown，且不能被当作可写状态", () => {
  assert.equal(getSkillState({ skillOverrides: { s: "bogus" } }, "s"), "unknown");
  assert.throws(() => setSkillState({}, "s", "unknown"), /不支持的状态/);
  assert.throws(() => setSkillState({}, "s", "bogus"), /不支持的状态/);
});

test("mcp 审批：拒绝 > 逐个批准 > 全部批准 > 待审批", () => {
  assert.equal(getMcpApproval({}, "x"), "pending");
  assert.equal(getMcpApproval({ enableAllProjectMcpServers: true }, "x"), "approved");
  assert.equal(getMcpApproval({ enabledMcpjsonServers: ["x"] }, "x"), "approved");
  assert.equal(getMcpApproval({ disabledMcpjsonServers: ["x"] }, "x"), "rejected");
  // 同一名字同时出现在两个名单里，拒绝优先。
  assert.equal(getMcpApproval({ enabledMcpjsonServers: ["x"], disabledMcpjsonServers: ["x"] }, "x"), "rejected");
  // 名单里没有的名字不受别的名字影响。
  assert.equal(getMcpApproval({ enabledMcpjsonServers: ["y"] }, "x"), "pending");
});

test("mcp 审批写入：互斥且清理空数组", () => {
  let project = {};
  project = setMcpApproval(project, "x", "approved").settings;
  assert.deepEqual(project.enabledMcpjsonServers, ["x"]);

  project = setMcpApproval(project, "x", "rejected").settings;
  assert.deepEqual(project.disabledMcpjsonServers, ["x"]);
  assert.equal("enabledMcpjsonServers" in project, false);

  project = setMcpApproval(project, "x", "pending").settings;
  assert.deepEqual(project, {});

  // 只动目标名字。
  const mixed = setMcpApproval({ enabledMcpjsonServers: ["y"] }, "x", "rejected").settings;
  assert.deepEqual(mixed.enabledMcpjsonServers, ["y"]);
  assert.deepEqual(mixed.disabledMcpjsonServers, ["x"]);
});

test("mcp 审批：总开关开着时 pending 无法实现，如实回报", () => {
  const res = setMcpApproval({ enableAllProjectMcpServers: true }, "x", "pending");
  assert.equal(res.effective, "approved");
  assert.equal(res.settings.enableAllProjectMcpServers, true);
  // 总开关本身不被这条写入改动。
  const ok = setMcpApproval({ enableAllProjectMcpServers: true }, "x", "rejected");
  assert.equal(ok.effective, "rejected");
  assert.equal(ok.settings.enableAllProjectMcpServers, true);
  assert.deepEqual(ok.settings.disabledMcpjsonServers, ["x"]);
  assert.throws(() => setMcpApproval({}, "x", "inherit"), /不支持的状态/);
});

test("overrideCount 计入审批条目与总开关", () => {
  assert.equal(overrideCount({ enabledMcpjsonServers: ["a", "b"] }), 2);
  assert.equal(overrideCount({ disabledMcpjsonServers: ["a"] }), 1);
  assert.equal(overrideCount({ enableAllProjectMcpServers: true }), 1);
});

test("mcpBlockReason：五道闸按 Claude Code 的判定顺序", () => {
  const ok = { globalDenied: false, projectDenied: false, approval: "approved", trusted: true, runtimeDisabled: false };
  assert.equal(mcpBlockReason(ok), null);

  // 禁用压过审批：批准了也不连；全局禁用又压过项目禁用。
  assert.equal(mcpBlockReason({ ...ok, projectDenied: true }), "project-denied");
  assert.equal(mcpBlockReason({ ...ok, globalDenied: true }), "global-denied");
  assert.equal(mcpBlockReason({ ...ok, globalDenied: true, projectDenied: true }), "global-denied");

  assert.equal(mcpBlockReason({ ...ok, approval: "rejected" }), "rejected");
  assert.equal(mcpBlockReason({ ...ok, approval: "pending" }), "pending");

  // 信任只挡「批准」这一侧：未信任时批准不生效，但拒绝照旧。
  assert.equal(mcpBlockReason({ ...ok, trusted: false }), "untrusted");
  assert.equal(mcpBlockReason({ ...ok, trusted: false, approval: "rejected" }), "rejected");
  assert.equal(mcpBlockReason({ ...ok, trusted: false, approval: "pending" }), "pending");
  // 没有审批可言的 server（user/local/plugin 来源）不该被信任层误伤。
  assert.equal(mcpBlockReason({ ...ok, trusted: false, approval: null }), null);
  assert.equal(mcpBlockReason({ ...ok, trusted: false, approval: undefined }), null);

  // /mcp 的手动开关排在审批之后，且同样只有信任后才生效。
  assert.equal(mcpBlockReason({ ...ok, runtimeDisabled: true }), "runtime-disabled");
  assert.equal(mcpBlockReason({ ...ok, runtimeDisabled: true, approval: "pending" }), "pending");
  assert.equal(mcpBlockReason({ ...ok, runtimeDisabled: true, trusted: false }), "untrusted");
  assert.equal(mcpBlockReason({ ...ok, runtimeDisabled: true, trusted: false, approval: null }), null);
});

test("未管理的键原样保留", () => {
  const project = { permissions: { allow: ["Bash(ls)"] }, env: { A: "1" } };
  const next = setPluginState(project, "a@m", "off");
  assert.deepEqual(next.permissions, project.permissions);
  assert.deepEqual(next.env, project.env);
});

test("overrideCount 数插件/禁用 MCP/技能/审批四类键", () => {
  const project = {
    enabledPlugins: { "a@m": false },
    deniedMcpServers: [{ serverName: "tavily" }, { serverUrl: "https://x" }],
    skillOverrides: { deploy: "off" },
    permissions: { allow: [] },
  };
  assert.equal(overrideCount(project), 3);
});

test("effectiveState：项目态优先，inherit 回落全局", () => {
  assert.equal(effectiveState("off", "on"), "off");
  assert.equal(effectiveState("inherit", "off"), "off");
  assert.equal(effectiveState("inherit", undefined), "unknown");
});

test("命令名由路径推导：文件名去扩展名，子目录用冒号", () => {
  assert.equal(commandNameFromRel("release.md"), "release");
  // 嵌套子目录是 Claude Code 的命名空间形式，2.1.319 实测确认键名就是这个。
  assert.equal(commandNameFromRel("frontend/component.md"), "frontend:component");
  assert.equal(commandNameFromRel("a/b/deep.md"), "a:b:deep");
  // Windows 风格的反斜杠也要归一。
  assert.equal(commandNameFromRel("frontend\\component.md"), "frontend:component");
  // 扩展名大小写不敏感，非 .md 的尾部也不该被切掉中间的点。
  assert.equal(commandNameFromRel("deploy.MD"), "deploy");
  assert.equal(commandNameFromRel("v1.2/ship.md"), "v1.2:ship");
});

test("命令与技能共用 skillOverrides：写入同一键", () => {
  // 命令只是入口不同，底层写入函数与技能一致。
  const off = setSkillState({}, "frontend:component", "off");
  assert.deepEqual(off.skillOverrides, { "frontend:component": "off" });
  // 带冒号的键必须原样保留，不能被拆开或改写成路径。
  const scan = getSkillState(off, "frontend:component");
  assert.equal(scan, "off");
  assert.deepEqual(setSkillState(off, "frontend:component", "inherit"), {});
});

test("rowKey：同名命令/技能在不同子项目里必须得到不同的 key", () => {
  // apps/a 与 apps/b 各有一个 deploy.md：kind/id/source 全同，只有 rel 不同。
  // 漏了 rel 会让 React 复用节点，两行的开关状态会串。
  const a = { kind: "command", id: "deploy", source: "project", rel: "apps/a/.claude/commands/deploy.md" };
  const b = { kind: "command", id: "deploy", source: "project", rel: "apps/b/.claude/commands/deploy.md" };
  assert.notEqual(rowKey(a), rowKey(b));
  // 同一行重复调用要稳定（effect/重渲染不能换 key）。
  assert.equal(rowKey(a), rowKey({ ...a }));
  // 个人/插件来源没有 rel，退回绝对路径，避免与工作区内的同名项撞车。
  const personal = { kind: "command", id: "deploy", source: "personal", path: "C:/Users/u/.claude/commands/deploy.md" };
  const project = { kind: "command", id: "deploy", source: "project", path: "/ws/.claude/commands/deploy.md" };
  assert.notEqual(rowKey(personal), rowKey(project));
});

test("parseOutput：容忍 BOM、告警行与末尾杂项，只认那条 JSON", () => {
  // 干净输出。
  assert.deepEqual(parseOutput('{"ok":true}'), { ok: true });
  // Windows 下带 BOM：整段 JSON.parse 会失败，这正是界面上报
  // 「配置脚本没有返回有效结果」却没有任何附加信息的一类成因。
  assert.deepEqual(parseOutput("﻿" + '{"ok":true}'), { ok: true });
  // 前面混进一行 node 告警：只解析整段会失败，要能挑出最后那条。
  assert.deepEqual(parseOutput('(node:1) ExperimentalWarning: something\n{"ok":true,"n":1}'),
    { ok: true, n: 1 });
  // 结果的下一行还有杂项（比如执行器追加的提示）。
  assert.deepEqual(parseOutput('{"ok":true}\nDone in 1.2s'), { ok: true });
  // 前后都给点和 JSON 无关的行。
  assert.deepEqual(parseOutput('warn\n{"ok":true}\ntrailing'), { ok: true });
  // 空输出、坏 JSON、数组都不算有效结果。
  assert.equal(parseOutput(""), null);
  assert.equal(parseOutput("not json"), null);
  assert.equal(parseOutput("[1,2,3]"), null);
  assert.equal(parseOutput("null"), null);
  // 多行时取最后一条能解析的对象（脚本约定结果在最后）。
  assert.deepEqual(parseOutput('{"old":1}\n{"ok":true}'), { ok: true });
});

test("prune 不修改入参", () => {
  const project = { enabledPlugins: {} };
  const out = prune(project);
  assert.deepEqual(project, { enabledPlugins: {} });
  assert.deepEqual(out, {});
});
