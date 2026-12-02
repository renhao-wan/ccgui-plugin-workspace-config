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

/*__LIB_SOURCE__*/

/*__SCAN_SOURCE__*/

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
