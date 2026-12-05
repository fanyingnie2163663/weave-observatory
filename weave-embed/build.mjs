#!/usr/bin/env node
/*
 * weave-embed/build.mjs
 * 把 Weave（Silk Edition）原型打包成可嵌入 DSH 会话视图的自包含 iframe 运行时。
 *
 * 输入（只读）：根目录 app.js / data.js；v2/index.html / styles.css / theme.css /
 *              live.css / edition.js
 * 输入（本目录）：src/weave-app.js（由 tools/make-weave-app.mjs 从 app.js 生成）、
 *              src/live-adapter.js、src/embed.css、src/preview-shell.html
 * 输出：dist/weave.html           完全自包含的运行时页面（被 iframe srcdoc 承载）
 *      dist/weave-runtime.mjs     导出 WEAVE_HTML / EMBED_VERSION 的 ESM 模块
 *      dist/preview.html          独立验收页（父视图夹具，内置演示数据并模拟直播）
 *
 * 纯 Node 标准库，无第三方依赖。用法：node weave-embed/build.mjs
 */
import { readFileSync, writeFileSync, mkdirSync, statSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import vm from "node:vm";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const V2 = path.join(ROOT, "v2");
const SRC = path.join(HERE, "src");
const DIST = path.join(HERE, "dist");
const TMP = path.join(HERE, "tmp");
const SHOTS = path.join(HERE, "_shots");

const APP_JS_PATH = path.join(ROOT, "app.js");
const WEAVE_APP_PATH = path.join(SRC, "weave-app.js");
const EDITION_JS_PATH = path.join(V2, "edition.js");

function builtinTransformEdition(rawSource) {
  let src = rawSource.replace(/\r\n/g, "\n");
  const lines = (arr) => arr.join("\n");
  src = replaceOnce(
    src,
    lines(["(function () {", '  "use strict";']),
    lines([
      "(function () {",
      '  "use strict";',
      "",
      "  /* [EMBED] iframe sandbox 下 localStorage 不可用：用内存桩替代，禁止任何持久化 */",
      "  var __WEAVE_STORE__ = {",
      "    getItem: function () { return null; },",
      "    setItem: function () {},",
      "    removeItem: function () {}",
      "  };",
    ]),
    "storage-stub"
  );
  src = src.replace(/window\.localStorage/g, "__WEAVE_STORE__");
  src = src.replace(/\blocalStorage\b/g, "__WEAVE_STORE__");
  src = src.replace(/\bEND\b/g, "__weaveEnd()");
  src = src.split("var __weaveEnd() = (DATA.meta && DATA.meta.duration) || 700;").join(
    "function __weaveEnd() { return (DATA.meta && DATA.meta.duration) || 700; }"
  );
  if (!/function __weaveEnd\(\) \{ return \(DATA\.meta/.test(src)) {
    throw new Error("[end-dynamic] __weaveEnd 注入失败");
  }
  src = replaceOnce(
    src,
    "    if (TOKEN_SEGMENTS[agent.id]) return TOKEN_SEGMENTS[agent.id];",
    "    if (TOKEN_SEGMENTS[agent.id] && TOKEN_SEGMENTS[agent.id].length === (agent.work || []).length) return TOKEN_SEGMENTS[agent.id];",
    "token-segments"
  );
  src = replaceOnce(
    src,
    lines(["  function ensureSeals() {", "    if (sealAssignments) return;"]),
    lines([
      "  function ensureSeals() {",
      "    /* [EMBED] 数据热更新：为新出现的成员补充朱印 */",
      "    if (sealAssignments) {",
      "      (DATA.agents || []).forEach(function (a) {",
      "        if (sealAssignments[a.id]) return;",
      '        var ch = a.seal || (a.roleCn ? a.roleCn.charAt(0) : "");',
      "        if (!ch) ch = String.fromCharCode(0x4e00 + (((DATA.agents || []).length * 37) % 180));",
      "        sealAssignments[a.id] = ch;",
      "      });",
      "      return;",
      "    }",
    ]),
    "seals"
  );
  src = replaceOnce(
    src,
    lines([
      "    var PAIRS = EDGE_PAIRS;",
      "    var messages = (DATA.messages || []).slice().sort(function (a, b) { return a.t - b.t; });",
    ]),
    lines([
      "    var PAIRS = EDGE_PAIRS;",
      "    var messages = [];",
      "    /* [EMBED] 消息引用随数据热更新 */",
      "    function syncMessageRefs() {",
      "      messages = (DATA.messages || []).slice().sort(function (a, b) { return a.t - b.t; });",
      "    }",
      "    syncMessageRefs();",
    ]),
    "edge-messages"
  );
  src = replaceOnce(
    src,
    lines([
      "    function buildHits() {",
      '      layer.querySelectorAll(".edge-hit").forEach(function (n) { n.remove(); });',
    ]),
    lines([
      "    function buildHits() {",
      "      /* [EMBED] 数据热更新：刷新边/消息引用后重建命中层 */",
      "      syncMessageRefs();",
      "      PAIRS = EDGE_PAIRS;",
      '      layer.querySelectorAll(".edge-hit").forEach(function (n) { n.remove(); });',
    ]),
    "build-hits-head"
  );
  src = replaceOnce(
    src,
    lines(["      syncTimelineState();", "      requestAnimationFrame(syncHits);"]),
    lines(["      syncTimelineState();", "      syncHits.__raf = requestAnimationFrame(syncHits);"]),
    "sync-hits-loop"
  );
  src = replaceOnce(
    src,
    lines(["      requestAnimationFrame(syncHits);", "    }", "", "    buildHits();", '    var stage = document.getElementById("stage");']),
    lines([
      "      if (syncHits.__raf) cancelAnimationFrame(syncHits.__raf);",
      "      syncHits.__raf = requestAnimationFrame(syncHits);",
      "    }",
      "",
      "    buildHits();",
      "    /* [EMBED] 数据热更新后重建丝线 hover 命中层 */",
      "    window.WEAVE_EDGE_HOVER_REBUILD = buildHits;",
      '    var stage = document.getElementById("stage");',
    ]),
    "build-hits-tail"
  );
  src = replaceOnce(
    src,
    lines([
      "    var blocker = DATA.blocker;",
      '    var labels = document.getElementById("laneLabels");',
      '    var rows = document.getElementById("laneRows");',
      "    if (!blocker || !labels || !rows) return;",
    ]),
    lines([
      "    /* [EMBED] blocker 支持随数据热更新（初始可以为空） */",
      '    var labels = document.getElementById("laneLabels");',
      '    var rows = document.getElementById("laneRows");',
      "    if (!labels || !rows) return;",
      '    var blocker = DATA.blocker || { from: Infinity, to: Infinity, title: "", detail: "" };',
    ]),
    "blocker-head"
  );
  src = replaceOnce(src, "    var duration = blocker.to - blocker.from;", "    var duration = 0;", "blocker-duration");
  src = replaceOnce(
    src,
    lines(["    function syncBlocker() {", "      var state = window.WEAVE_DEBUG && window.WEAVE_DEBUG.state;"]),
    lines([
      "    function syncBlocker() {",
      "      /* [EMBED] 每帧读取最新 blocker，并同步重算时间窗长度 */",
      '      blocker = DATA.blocker || { from: Infinity, to: Infinity, title: "", detail: "" };',
      "      duration = blocker.to - blocker.from;",
      "      var state = window.WEAVE_DEBUG && window.WEAVE_DEBUG.state;",
    ]),
    "blocker-sync-head"
  );
  src = replaceOnce(
    src,
    lines(["    requestAnimationFrame(syncBlocker);", "  }", "", "  /* ---------------------------------------------------------- boot */"]),
    lines([
      "    requestAnimationFrame(syncBlocker);",
      "",
      "    /* [EMBED] app.js reload 会清空泳道容器，重建后把阻塞轨道补回去 */",
      "    window.WEAVE_EDITION_BLOCKER_RESTORE = function () {",
      "      if (!label.isConnected) labels.insertBefore(label, labels.firstChild);",
      "      if (!row.isConnected) rows.insertBefore(row, rows.firstChild);",
      "      label.hidden = true;",
      "      row.hidden = true;",
      '      requestAnimationFrame(function () { window.dispatchEvent(new Event("resize")); });',
      "    };",
      "  }",
      "",
      "  /* ---------------------------------------------------------- boot */",
    ]),
    "blocker-restore"
  );
  src = replaceOnce(
    src,
    lines(["    apply(open, false);", "", '    document.addEventListener("keydown", function (e) {']),
    lines([
      "    /* [EMBED] 数据热更新：重建紧凑进度条刻度并立即刷新 */",
      "    window.WEAVE_EDITION_WEAVE_REFRESH = function () {",
      "      if (!ticks) return;",
      '      ticks.innerHTML = "";',
      "      (DATA.tasks || []).forEach(function (task) {",
      '        var i = document.createElement("i");',
      '        i.style.left = (task.start / __weaveEnd() * 100).toFixed(3) + "%";',
      '        i.style.setProperty("--c", agentColor(task.owner));',
      "        ticks.appendChild(i);",
      "      });",
      "      lastT = -1;",
      "      if (window.WEAVE_EDITION_RESET_BANDS) window.WEAVE_EDITION_RESET_BANDS();",
      "      updateCompact(true);",
      "    };",
      "",
      "    apply(open, false);",
      "",
      '    document.addEventListener("keydown", function (e) {',
    ]),
    "weave-refresh"
  );
  src = replaceOnce(
    src,
    lines(["    var lastBandSel = null;", "    function renderSelectedBands(selected) {"]),
    lines([
      "    var lastBandSel = null;",
      "    /* [EMBED] 数据热更新时允许重置选中织带（lastBandSel 属于本作用域） */",
      "    window.WEAVE_EDITION_RESET_BANDS = function () { lastBandSel = null; };",
      "    function renderSelectedBands(selected) {",
    ]),
    "band-reset"
  );
  src = replaceOnce(
    src,
    lines([
      '  if (document.readyState === "loading") {',
      '    document.addEventListener("DOMContentLoaded", function () {',
      "      // 等 app.js 完成首轮构建",
      "      requestAnimationFrame(function () { requestAnimationFrame(decorate); });",
      "    });",
      "  } else {",
      "    requestAnimationFrame(function () { requestAnimationFrame(decorate); });",
      "  }",
      "})();",
    ]),
    lines([
      "  /* [EMBED] 增强层延迟到 app.js 首次 init 完成后启动（数据热更新时由 refresh 重挂装饰） */",
      "  var __editionBooted = false;",
      "  function bootEdition() {",
      "    if (__editionBooted) return;",
      "    __editionBooted = true;",
      "    requestAnimationFrame(function () { requestAnimationFrame(decorate); });",
      "  }",
      "",
      "  function refreshData() {",
      "    if (!__editionBooted) return;",
      "    readEdgePairs();",
      "    ensureSeals();",
      "    tagLaneLabels();",
      "    decorateNodes();",
      "    decorateInspector();",
      "    decorateTokenLabels();",
      "    generateTokensReset();",
      "    if (window.WEAVE_EDGE_HOVER_REBUILD) window.WEAVE_EDGE_HOVER_REBUILD();",
      "    if (window.WEAVE_EDITION_BLOCKER_RESTORE) window.WEAVE_EDITION_BLOCKER_RESTORE();",
      "    if (window.WEAVE_EDITION_WEAVE_REFRESH) window.WEAVE_EDITION_WEAVE_REFRESH();",
      '    requestAnimationFrame(function () { window.dispatchEvent(new Event("resize")); });',
      "  }",
      "",
      "  /* [EMBED] 让动态生成的 token 模型随数据重建（演示数据中的固定模型不受影响） */",
      "  function generateTokensReset() {",
      "    Object.keys(generatedTokens).forEach(function (k) { delete generatedTokens[k]; });",
      "  }",
      "",
      "  window.WEAVE_EDITION = { boot: bootEdition, refresh: refreshData, decorate: decorate };",
      "})();",
    ]),
    "boot-gate"
  );
  return src;
}

const toolsMakePath = path.join(HERE, "tools", "make-weave-app.mjs");
const toolsEdPath = path.join(HERE, "tools", "transform-edition.mjs");
const transformAppSource = existsSync(toolsMakePath)
  ? (await import(pathToFileURL(toolsMakePath).href)).transformAppSource
  : () => readFileSync(WEAVE_APP_PATH, "utf8");
const transformEditionSource = existsSync(toolsEdPath)
  ? (await import(pathToFileURL(toolsEdPath).href)).transformEditionSource
  : builtinTransformEdition;

const EMBED_VERSION = "1.0.0";
const BUILT_AT = new Date().toISOString();
const NEUTRAL_DATA = {
  meta: {
    runId: "—",
    project: "—",
    branch: "—",
    goal: "等待会话数据",
    shortGoal: "等待会话数据",
    startedAt: "--:--",
    duration: 700,
    playbackSeconds: 80,
    simulated: false
  },
  agents: [],
  tasks: [],
  events: [],
  messages: [],
  blocker: null
};

const checks = [];
function check(name, ok, detail) {
  checks.push({ name: name, ok: !!ok, detail: detail || "" });
  if (!ok) throw new Error("构建校验失败：" + name + (detail ? "（" + detail + "）" : ""));
}

function readText(file) {
  return readFileSync(file, "utf8").replace(/\r\n/g, "\n");
}
function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}
function kb(bytes) {
  return (bytes / 1024).toFixed(1) + " KB";
}
function replaceOnce(src, from, to, label) {
  const count = src.split(from).length - 1;
  if (count !== 1) throw new Error("[" + label + "] 锚点匹配 " + count + " 次（期望 1 次）");
  return src.replace(from, function () { return to; });
}
function assertNoScriptClose(label, code) {
  if (code.indexOf("</script") >= 0) {
    throw new Error("[" + label + "] 内联脚本中出现 </script>，会提前截断，需转义或改写");
  }
}
function toJsString(text) {
  return JSON.stringify(text)
    .replace(/<\/script/gi, "<\\/script")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/* ------------------------------------------------------------------ 读取 */
const appRaw = readText(APP_JS_PATH);
const dataRaw = readText(path.join(ROOT, "data.js"));
const indexRaw = readText(path.join(V2, "index.html"));
const stylesCss = readText(path.join(V2, "styles.css"));
const themeCss = readText(path.join(V2, "theme.css"));
const liveCss = readText(path.join(V2, "live.css"));
const editionRaw = readText(EDITION_JS_PATH);
const adapterJs = readText(path.join(SRC, "live-adapter.js"));
const embedCss = readText(path.join(SRC, "embed.css"));
const previewShell = readText(path.join(SRC, "preview-shell.html"));

/* 1) 生成 weave-app.js（最小改动副本）并写回 src/，保证与根目录 app.js 一致 */
const weaveAppJs = transformAppSource(appRaw);
assertNoScriptClose("weave-app", weaveAppJs);
mkdirSync(SRC, { recursive: true });
writeFileSync(WEAVE_APP_PATH, weaveAppJs, "utf8");
check("weave-app.js 生成", weaveAppJs.length > 1000, weaveAppJs.length + " chars");

/* 2) 增强层转换 */
const editionJs = transformEditionSource(editionRaw);
assertNoScriptClose("edition", editionJs);
check("edition.js 转换", editionJs.indexOf("window.WEAVE_EDITION") > 0);
check("edition.js 无 localStorage", editionJs.indexOf("localStorage") < 0);
check("edition.js END 动态化", editionJs.indexOf("function __weaveEnd()") > 0);

/* 3) 组装自包含 HTML */
let html = indexRaw;

/* 3.1 去掉读 localStorage 的主题引导脚本 */
const themeBootScript = [
  "<script>",
  "  (function () {",
  "    try {",
  '      var saved = localStorage.getItem("weave.v2.theme");',
  '      var theme = (saved === "dark" || saved === "light") ? saved : "light";',
  '      document.documentElement.setAttribute("data-theme", theme);',
  '      var meta = document.querySelector(\'meta[name="theme-color"]\');',
  '      if (meta) meta.setAttribute("content", theme === "dark" ? "#14110d" : "#f1ead9");',
  "    } catch (e) {}",
  "  })();",
  "</script>",
].join("\n");
html = replaceOnce(
  html,
  themeBootScript,
  [
    "<script>",
    "  /* [EMBED] 主题由父视图通过 weave:theme 控制；不读取 localStorage（sandbox 下不可用） */",
    '  document.documentElement.setAttribute("data-theme", "light");',
    "</script>",
  ].join("\n"),
  "theme-boot"
);

/* 3.2 外链样式 -> 内联样式（v2 三份 CSS + 嵌入覆盖层） */
const styleLinks = [
  '<link rel="stylesheet" href="styles.css">',
  '<link rel="stylesheet" href="theme.css">',
  '<link rel="stylesheet" href="live.css">',
].join("\n");
const inlinedCss = [
  "/* ---- v2/styles.css ---- */",
  stylesCss,
  "/* ---- v2/theme.css ---- */",
  themeCss,
  "/* ---- v2/live.css ---- */",
  liveCss,
  "/* ---- weave-embed/src/embed.css ---- */",
  embedCss,
].join("\n");
html = replaceOnce(html, styleLinks, '<style id="weave-inline-styles">\n' + inlinedCss + "\n</style>", "style-links");

/* 3.3 body 加启动态类 + 中性占位 */
const placeholder = [
  "<!-- [EMBED] 首次 weave:init 之前只显示中性占位 -->",
  '<div class="weave-placeholder" id="weavePlaceholder" role="status" aria-live="polite">',
  '  <span class="wp-mark" aria-hidden="true"></span>',
  '  <span class="wp-title">Weave</span>',
  '  <span class="wp-sub">等待会话数据…</span>',
  '  <button class="wp-history" type="button">读取本地历史数据</button>',
  '  <span class="wp-history-status" hidden></span>',
  "</div>",
].join("\n");
html = replaceOnce(html, "<body>", '<body class="weave-booting">\n' + placeholder, "body");

/* 3.4 外层脚本：中性数据 + 版本 + weave-app + edition + live-adapter */
const scriptStart = '<script src="../data.js"></script>';
const scriptEnd = '<script src="edition.js"></script>';
const startIdx = html.indexOf(scriptStart);
const endIdx = html.indexOf(scriptEnd);
if (startIdx < 0 || endIdx < 0) throw new Error("[scripts] 未找到原型脚本引用");
const neutralJson = JSON.stringify(NEUTRAL_DATA);
const runtimeScripts = [
  "<script>",
  "/* [EMBED] 中性占位数据：真实 WEAVE_DATA 只在第一次 weave:init 时注入 */",
  "window.WEAVE_DATA = " + neutralJson + ";",
  'window.WEAVE_EMBED_VERSION = "' + EMBED_VERSION + '";',
  "window.WEAVE_EMBED_BUILT_AT = " + JSON.stringify(BUILT_AT) + ";",
  "</script>",
  '<script id="weave-app">',
  "/* ---- weave-embed/src/weave-app.js（从根目录 app.js 生成） ---- */",
  weaveAppJs,
  "</script>",
  '<script id="weave-edition">',
  "/* ---- weave-embed/src/edition.patched.js（v2/edition.js 的嵌入转换结果） ---- */",
  editionJs,
  "</script>",
  '<script id="weave-live-adapter">',
  "/* ---- weave-embed/src/live-adapter.js ---- */",
  adapterJs,
  "</script>",
].join("\n");
html = html.slice(0, startIdx) + runtimeScripts + html.slice(endIdx + scriptEnd.length);
check("HTML 结构完整", html.indexOf("</body>") > 0 && html.indexOf("</html>") > 0);

/* 4) 自包含校验 */
const logical = html.replace(/http:\/\/www\.w3\.org\/2000\/svg/g, "");
check("无 http(s) 网络引用", !/https?:\/\//.test(logical), (logical.match(/https?:\/\//g) || []).join(", "));
check("无 <link rel=stylesheet> 外链", !/<link[^>]*rel\s*=\s*["']stylesheet/i.test(html));
const linkTags = html.match(/<link\b[^>]*>/gi) || [];
check("仅允许 data: 的 <link>", linkTags.every(function (tag) { return /\bhref\s*=\s*["']data:/i.test(tag); }), linkTags.join(" | "));
check("无 <script src=", !/<script[^>]*\bsrc\s*=/i.test(html));
check("无 file:// 引用", !/file:\/\//i.test(html));
const codeOnly = html
  .replace(/<!--[\s\S]*?-->/g, "")
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/(^|[^:])\/\/[^\n]*/g, "$1");
check("无 localStorage 依赖（忽略注释）", !/\blocalStorage\b/.test(codeOnly), "代码中出现 localStorage 引用");
check("无 @import", !/@import/i.test(html));
check("含 WeaveLive API", html.indexOf("window.WeaveLive") > 0);
check("含中性占位", html.indexOf('id="weavePlaceholder"') > 0);
check("含 inline style", /<style id="weave-inline-styles">/.test(html));
check("含 svg sprite", html.indexOf('class="sprite"') > 0);

const htmlSha = sha256(html);
const htmlBytes = Buffer.byteLength(html, "utf8");

/* 5) 写出 dist/weave.html */
mkdirSync(DIST, { recursive: true });
const weaveHtmlPath = path.join(DIST, "weave.html");
writeFileSync(weaveHtmlPath, html, "utf8");

/* 6) 写出 dist/weave-runtime.mjs */
const buildMeta = {
  version: EMBED_VERSION,
  builtAt: BUILT_AT,
  htmlBytes: htmlBytes,
  htmlSha256: htmlSha,
  sourceAppSha256: sha256(appRaw),
  sourceDataSha256: sha256(dataRaw),
  sourceEditionSha256: sha256(editionRaw),
};
const runtimeMjs = [
  "/* 自动生成：weave-embed/build.mjs —— 不要手改。 */",
  "/* Weave（Silk Edition）自包含 iframe 运行时：把 WEAVE_HTML 交给 <iframe sandbox=\"allow-scripts\" srcdoc=...> 即可。 */",
  'export const EMBED_VERSION = "' + EMBED_VERSION + '";',
  "export const WEAVE_BUILD = " + JSON.stringify(buildMeta, null, 2) + ";",
  "export const WEAVE_HTML = " + toJsString(html) + ";",
  "export default WEAVE_HTML;",
  "",
].join("\n");
const runtimePath = path.join(DIST, "weave-runtime.mjs");
writeFileSync(runtimePath, runtimeMjs, "utf8");

/* 7) 演示数据：在隔离 vm 中执行根目录 data.js，取出 window.WEAVE_DATA */
const sandbox = { window: {} };
vm.runInNewContext(dataRaw, sandbox, { filename: "data.js", timeout: 3000 });
const demoData = sandbox.window && sandbox.window.WEAVE_DATA;
check("演示数据可解析", !!(demoData && demoData.meta && Array.isArray(demoData.agents)), "data.js window.WEAVE_DATA");
check("演示数据字段完整", ["meta", "agents", "tasks", "events", "messages", "blocker"].every(function (k) { return k in demoData; }));

/* 8) 写出 dist/preview.html（父视图夹具） */
let preview = previewShell;
const htmlLiteral = toJsString(html);
const baseDataLiteral = JSON.stringify(demoData)
  .replace(/<\/script/gi, "<\\/script")
  .replace(/\u2028/g, "\\u2028")
  .replace(/\u2029/g, "\\u2029");
preview = preview.replace(/__WEAVE_HTML_JSON__/g, function () { return htmlLiteral; });
preview = preview.replace(/__BASE_DATA_JSON__/g, function () { return baseDataLiteral; });
preview = preview.replace(/__VERSION__/g, function () { return EMBED_VERSION; });
preview = preview.replace(/__BUILT_AT__/g, function () { return BUILT_AT; });
check("preview 模板变量全部替换", !/__(WEAVE_HTML_JSON|BASE_DATA_JSON|VERSION|BUILT_AT)__/.test(preview));
check("preview 含 sandbox iframe", /sandbox="allow-scripts"/.test(preview));
const previewPath = path.join(DIST, "preview.html");
writeFileSync(previewPath, preview, "utf8");

/* 9) 运行时自检：动态 import dist/weave-runtime.mjs，确认 WEAVE_HTML 完整 */
const moduleUrl = pathToFileURL(runtimePath).href + "?v=" + Date.now();
const mod = await import(moduleUrl);
check("runtime import 成功", !!(mod && typeof mod.WEAVE_HTML === "string"));
check("runtime WEAVE_HTML 与 weave.html 完全一致", mod.WEAVE_HTML === html, "len " + mod.WEAVE_HTML.length + " vs " + html.length);
check("runtime EMBED_VERSION 一致", mod.EMBED_VERSION === EMBED_VERSION);
check("runtime WEAVE_HTML 首尾完整", mod.WEAVE_HTML.indexOf("<!DOCTYPE html>") === 0 && mod.WEAVE_HTML.trimEnd().endsWith("</html>"));
check("runtime WEAVE_HTML 含全部内联脚本", ["weave-app", "weave-edition", "weave-live-adapter"].every(function (id) { return mod.WEAVE_HTML.indexOf('id="' + id + '"') > 0; }));

/* 10) 构建报告 */
mkdirSync(TMP, { recursive: true });
mkdirSync(SHOTS, { recursive: true });
const report = {
  name: "weave-embed",
  version: EMBED_VERSION,
  builtAt: BUILT_AT,
  distributor: "weave-embed",
  sources: {
    "app.js": { bytes: Buffer.byteLength(appRaw, "utf8"), sha256: sha256(appRaw) },
    "data.js": { bytes: Buffer.byteLength(dataRaw, "utf8"), sha256: sha256(dataRaw) },
    "v2/index.html": { bytes: Buffer.byteLength(indexRaw, "utf8"), sha256: sha256(indexRaw) },
    "v2/styles.css": { bytes: Buffer.byteLength(stylesCss, "utf8"), sha256: sha256(stylesCss) },
    "v2/theme.css": { bytes: Buffer.byteLength(themeCss, "utf8"), sha256: sha256(themeCss) },
    "v2/live.css": { bytes: Buffer.byteLength(liveCss, "utf8"), sha256: sha256(liveCss) },
    "v2/edition.js": { bytes: Buffer.byteLength(editionRaw, "utf8"), sha256: sha256(editionRaw) },
  },
  outputs: {
    "dist/weave.html": { bytes: htmlBytes, sha256: htmlSha },
    "dist/weave-runtime.mjs": { bytes: Buffer.byteLength(runtimeMjs, "utf8"), sha256: sha256(runtimeMjs) },
    "dist/preview.html": { bytes: Buffer.byteLength(preview, "utf8"), sha256: sha256(preview) },
  },
  checks: checks,
};
writeFileSync(path.join(TMP, "build-report.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
writeFileSync(path.join(HERE, "tmp", "edition.patched.js"), editionJs, "utf8");

/* 11) 控制台摘要 */
console.log("[build] weave-embed v" + EMBED_VERSION + " @ " + BUILT_AT);
console.log("[build] dist/weave.html          " + kb(htmlBytes) + "  sha256=" + htmlSha.slice(0, 16) + "…");
console.log("[build] dist/weave-runtime.mjs    " + kb(Buffer.byteLength(runtimeMjs, "utf8")));
console.log("[build] dist/preview.html         " + kb(Buffer.byteLength(preview, "utf8")));
console.log("[build] 校验 " + checks.length + "/" + checks.length + " 通过：");
for (const c of checks) console.log("        " + (c.ok ? "PASS" : "FAIL") + "  " + c.name + (c.ok || !c.detail ? "" : "  (" + c.detail + ")"));
