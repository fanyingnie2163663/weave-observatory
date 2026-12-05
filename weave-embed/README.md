# Weave Embed · 自包含 iframe 运行时

> 把 **Weave（Silk Edition）** 多智能体观测台原型，转换为可被 DSH 会话视图插件嵌入的
> **自包含 iframe 运行时**：父视图通过 `srcdoc` 承载 `WEAVE_HTML`，用 `postMessage` 注入
> `WEAVE_DATA`、主题与直播状态；iframe 内不访问网络、不读 `localStorage`、首次 init 前只显示中性占位。

- 版本：`1.0.0`（`EMBED_VERSION`）
- 最近一次构建：`2026-11-26T00:39:47.692Z`（本地 08:39:47）
- 状态：构建 / Node 自测 / 浏览器预览验收通过；DSH 会话视图内实机渲染由父代理集成验证。

---

## 1. 交付物

| 路径 | 说明 |
|---|---|
| `build.mjs` | 构建脚本（Node ESM，纯标准库）。读取根目录 `app.js`/`data.js` 与 `v2/*`，生成 `dist/*` |
| `src/live-adapter.js` | iframe 内 postMessage 协议适配层（会被内联进 `dist/weave.html`） |
| `src/weave-app.js` | `app.js` 的最小改动副本（由 `tools/make-weave-app.mjs` 生成，改动处均标注 `[EMBED]`） |
| `src/embed.css` | 嵌入态覆盖样式（中性占位、隐藏原型主题/直播开关、直播状态条） |
| `src/preview-shell.html` | `dist/preview.html` 的父视图夹具模板 |
| `tools/make-weave-app.mjs` | 从根目录 `app.js` 生成 `src/weave-app.js`（5 处 `[EMBED]` 改动） |
| `tools/transform-edition.mjs` | 把 `v2/edition.js` 转成嵌入可用版本（去 localStorage、数据热更新、延迟 boot） |
| `dist/weave.html` | **完全自包含**运行时页面（iframe srcdoc 用） |
| `dist/weave-runtime.mjs` | `export const WEAVE_HTML` / `export const EMBED_VERSION`，供父插件 `import` |
| `dist/preview.html` | 独立验收页（不依赖 DSH）：内联 `WEAVE_HTML` + 演示数据，每 2 秒模拟一次 `weave:update` |
| `tmp/verify-runtime.mjs` | Node 自测：解析 `weave-runtime.mjs`，校验 `WEAVE_HTML` 完整性与自包含约束 |
| `tmp/build-report.json` | 构建报告（输入 sha256、输出尺寸/sha256、25 项校验） |
| `tmp/verify-report.json` | 自测报告（19 项校验） |
| `_shots/` | 验收截图 |

> 只写 `weave-embed/`，根目录与 `v2/` 原型保持只读，未做任何修改。
> `src/weave-app.js`、`dist/*` 都是生成物：改根目录 `app.js` 或 `v2/` 后重新构建即可。

---

## 2. 构建与自测

```bash
# 1) 构建（会顺带重新生成 src/weave-app.js）
node weave-embed/build.mjs

# 2) Node 自测：确认 dist/weave-runtime.mjs 里的 WEAVE_HTML 完整
node weave-embed/tmp/verify-runtime.mjs

# 3)（可选）只重新生成 weave-app.js
node weave-embed/tools/make-weave-app.mjs
```

构建流程：

1. 读根目录 `app.js` → 经 `tools/make-weave-app.mjs` 做 5 处 `[EMBED]` 改动 → 写回 `src/weave-app.js`；
2. 读 `v2/edition.js` → `tools/transform-edition.mjs` 转换（localStorage 换内存桩、`END` 动态化、数据热更新钩子、boot 改为外部触发）；
3. 读 `v2/index.html`，删掉外链 CSS / 脚本 / localStorage 主题引导，内联：
   `v2/styles.css + v2/theme.css + v2/live.css + src/embed.css + weave-app.js + edition(转换) + live-adapter.js`；
4. 校验 25 项自包含/结构约束后写 `dist/weave.html`、`dist/weave-runtime.mjs`；
5. 在隔离 `node:vm` 中执行根目录 `data.js` 取演示数据，生成 `dist/preview.html`；
6. 动态 `import` 刚生成的 `dist/weave-runtime.mjs`，断言 `WEAVE_HTML` 与 `dist/weave.html` 逐字节一致。

### 2.1 构建结果（本次）

| 产物 | 体积 | sha256（前 16 位） |
|---|---|---|
| `dist/weave.html` | **232,766 bytes** / 226,696 chars | `9588cddbd07679b9…` |
| `dist/weave-runtime.mjs` | **243,777 bytes** | `5bfb61606a343fd6…` |
| `dist/preview.html` | **268,987 bytes** | `366b828ea9ce949b…` |

自包含校验（全部通过，详见 `tmp/build-report.json`）：

- `无 http(s) 网络引用`：剔除 SVG 命名空间串 `http://www.w3.org/2000/svg` 后，全文无 `http://`/`https://`；
- `无 <link rel=stylesheet>`、`无 <script src=`、`无 @import`、`无 file://`；
- 唯一 `<link>` 是 `data:image/svg+xml` favicon（允许）；
- 代码中（忽略注释）**无 `localStorage` 依赖**；
- 含 `window.WeaveLive`、中性占位 `#weavePlaceholder`、内联样式表、SVG sprite。

自测（`node weave-embed/tmp/verify-runtime.mjs`，19/19 通过）：

- `WEAVE_HTML` 以 `<!DOCTYPE html>` 开头、以 `</html>` 结尾；
- 与 `dist/weave.html` 逐字节一致（232,766 B）且 sha256 与 `WEAVE_BUILD.htmlSha256` 一致；
- 内联三块脚本齐全：`#weave-app` / `#weave-edition` / `#weave-live-adapter`；
- 提取产物回写一致（`tmp/weave-extracted.html`）。

---

## 3. 预览（独立验收页，不依赖 DSH）

在仓库根目录起本地静态服务后访问：

```
http://127.0.0.1:7100/weave-embed/dist/preview.html
```

也可以直接打开构建产物 `weave-embed/dist/preview.html`。页面行为：

- 左/上：`<iframe sandbox="allow-scripts" srcdoc={WEAVE_HTML}>`（**不含** `allow-same-origin`，
  用于证明 iframe 在禁用 localStorage 的 sandbox 下正常工作）；
- 右/下：消息日志（父→子 `->`、子→父 `<-`、系统 `..`），便于观察协议；
- 控件：纸本/夜色主题、直播 on/回看 off、立即推进、暂停模拟、重新开始、清空日志；
- 时序：收到 `weave:ready` 后发 `weave:init`（t=40s、theme=light、live=true），之后每 2 秒发一次
  `weave:update`（+40 虚拟秒，直到 700s）；update 的 `data` 是「只包含已发生部分」的演示数据快照
  （work 段裁剪到当前时刻、events/messages 过滤到当前时刻、meta.duration = 当前时刻）。

---

## 4. 在父插件中嵌入

```js
import { WEAVE_HTML, EMBED_VERSION } from "./weave-runtime.mjs";

const iframe = document.createElement("iframe");
iframe.setAttribute("sandbox", "allow-scripts");   // 不要加 allow-same-origin
iframe.style.cssText = "width:100%;height:100%;border:0;display:block;background:#f1ead9";
iframe.srcdoc = WEAVE_HTML;                          // 完全自包含，无网络请求
host.appendChild(iframe);

// 1) 等子视图就绪（子视图加载后会主动发 weave:ready）
window.addEventListener("message", (ev) => {
  if (ev.source !== iframe.contentWindow) return;
  const msg = ev.data;
  if (msg?.type === "weave:ready") {
    iframe.contentWindow.postMessage({
      type: "weave:init",
      data: weaveData,          // WEAVE_DATA，见第 6 节
      theme: "light",           // 跟随 DSH：light | dark
      live: true                // 默认直播跟随
    }, "*");
  } else if (msg?.type === "weave:event") {
    // select-agent / seek / mode / error
  }
});

// 2) 数据更新（节流后的整份快照）
iframe.contentWindow.postMessage({ type: "weave:update", data: weaveData, live: true }, "*");

// 3) 主题切换（DSH html[data-theme] 变化时）
iframe.contentWindow.postMessage({ type: "weave:theme", theme: "dark" }, "*");

// 4) 销毁（父视图卸载时）
iframe.contentWindow.postMessage({ type: "weave:dispose" }, "*");
```

要点：

- **必须** `sandbox="allow-scripts"`（srcdoc 内联脚本、无 localStorage 依赖）；不需要也不建议
  `allow-same-origin`（iframe 与父视图保持不透明源隔离，CSS/JS 不会污染 DSH）。
- 父视图收到 `weave:ready` 后再发 `weave:init`；之后只发 `weave:update`。
- `data` 为**整份快照**（不是增量）。运行时每次 update 会完整重算派生状态并重渲染，不残留旧数据闭包。
- 建议父侧对 update 做 250ms 级节流；`WEAVE_DATA` 控制在 ~1–2 MB 内（全量 postMessage + 重建 DOM）。

---

## 5. postMessage 协议

### 5.1 父 → 子

| type | 字段 | 语义 |
|---|---|---|
| `weave:init` | `data`（WEAVE_DATA）、`theme`（`light`/`dark`）、`live`（boolean） | 首次数据注入；应用主题与直播模式；隐藏中性占位。重复发送 = 重新初始化（会尝试 seek 0） |
| `weave:update` | `data`、`live` | 数据整份刷新：重算 AGENTS/END/布局/选中/播放头/token 等并重渲染。live=true 时自动追到最新（暂停在 t=duration）；live=false 时保留用户回看位置 |
| `weave:theme` | `theme` | 设置 `document.documentElement.dataset.theme`；隐藏并禁用原型自带主题开关（跟随 DSH） |
| `weave:dispose` | — | 移除监听、停掉直播状态条、回到中性占位（“视图已释放”） |

### 5.2 子 → 父

| type | 字段 | 语义 |
|---|---|---|
| `weave:ready` | `version`、`capabilities` | 子视图脚本就绪（父侧以此作为发 `init` 的握手信号） |
| `weave:event` | `event`、`payload` | 尽力而为的交互事件，见下 |

`weave:event` 的 `event` 取值：

| event | payload | 触发 |
|---|---|---|
| `select-agent` | `{ agentId }` | 点击图谱节点 / 任务 / 事件流导致选中变化 |
| `seek` | `{ t, duration, live, source? }` | 拖动/点击时间轴、事件流跳转、方向键、回到最新 |
| `mode` | `{ live, t?, duration? }` | init/update 的 live 变化（含首次）、回到最新 |
| `error` | `{ scope, message, stack? }` | 初始化/更新/主题/live/未捕获异常等（尽力转发，便于父侧上报） |

语义约定：

- **live=true**：每个 update 后 `t = meta.duration` 且 `playing=false`（不自动播放）；用户回看后，
  下一次 update 会再次追到最新（真实 DSH 直播语义）。
- **live=false**：update 只刷新数据，保留用户当前 `t`（被新 `duration` 截断到范围内）。
- **theme**：由父视图唯一控制；原型的日/月主题开关在嵌入态被隐藏且不响应。
- **首次 init 前**：只显示中性占位（纸色背景 + Weave 标记 + “等待会话数据…”），不渲染任何会话数据。

---

## 6. WEAVE_DATA 要求

参考根目录 `data.js`（演示数据，7 任务 / 36 事件 / 18 消息 / 5 智能体 / 1 次阻塞）。

```js
{
  meta: {
    runId: "A7F3",                 // 运行编号（顶栏 docket）
    project: "pay-gateway",        // 项目名
    branch: "fix/idempotency-layer",
    goal: "重构支付网关幂等层，消除重复扣款",   // 大标题
    shortGoal: "支付网关 · 幂等层重构",        // 顶栏短目标
    startedAt: "09:14",            // 启动时刻文本
    duration: 700,                 // 虚拟总时长（秒，> 0；直播时随进度增长）
    playbackSeconds: 80,           // 1x 回放耗时（秒，> 0；嵌入态不自动播放，仅用于比例/提示）
    simulated: false               // true 时原型会显示“模拟运行”徽标（嵌入态该徽标被隐藏）
  },
  agents: [{
    id: "atlas", name: "Atlas", roleCn: "编排者", roleEn: "LEAD",
    icon: "compass",               // sprite id：compass/search/code/shield/pen/users/target/...
    color: "#E7EFFA", model: "reasoner · 64k",
    work: [                        // 活跃区间（泳道段），至少 1 段，s < e 且落在 [0, duration]
      { s: 0, e: 20, label: "目标拆解", activity: "拆解目标与依赖", task: null }
    ]
  }],
  tasks: [{ id: "T1", title: "事故取证与日志分析", owner: "scout", start: 20, end: 150, deps: [] }],
  events: [{ t: 20, type: "delegate", actor: "atlas", target: "scout", text: "……", tag: "T1" }],
  messages: [{ t: 20, from: "atlas", to: "scout", travel: 26, tone: "delegate" }],
  blocker: { from: 430, to: 578, title: "并发竞态阻塞", detail: "……" }   // 无阻塞传 null
}
```

字段约束/约定：

- `meta.duration > 0`、`meta.playbackSeconds > 0`（缺失时运行时回退 700 / 80）；
- `agents[].work` 必须存在且按时间升序；`work[].task` 可为 `null`；
- `agent.id` 唯一；`tasks[].owner`、`events[].actor/target`、`messages[].from/to` 必须能对上 agent id，
  否则该任务/事件/消息会被跳过（或显示原始 id）；
- `tasks[].id` 建议 `T1`、`T2`…（原型按数字部分排序；其他前缀也能显示，但排序可能不符合预期）；
- `events[].type` ∈ `delegate | message | tool | decision | artifact | insight | alert`（筛选器与图标按此映射）；
- `messages[].travel` 为消息粒子飞行时长（虚拟秒）；`tone` ∈ `delegate | info | warn | alert | good`（仅用于粒子色调）；
- `blocker` 可为 `null`；有值时泳道会在回放经过 `from` 后出现独立阻塞行，`to` 后标记已解除；
- 智能体数量自适应 1–13；6 位以上改为环形布局，≥8 位展开织带内部滚动。

---

## 7. 实现要点（最小改动说明）

`src/weave-app.js` 相对根目录 `app.js` 只有 5 处 `[EMBED]` 改动（生成脚本里有断言，锚点不唯一会构建失败）：

1. 把一次性数据索引改为可重入 `indexData(nextData)`：AGENTS / agentById / END / RATE / EVENTS /
   MESSAGES / TASKS / BLOCKER / LEAD / EDGE_DEFS 全部集中重算，`setData` 时整体重跑，**不残留旧 DATA 闭包**；
2. 数据未就绪时不自动启动（不再监听 DOMContentLoaded），由 `WeaveLive.setData` 首次注入后 `init()`；
3. 暴露 `window.WeaveLive = { setData, setTheme, setLive, seek, getState }`；
4. 新增 `reload(nextData)`：重算索引 → 重建节点/丝线/粒子/泳道/任务/筛选/事件流等全部动态 DOM → 重渲染，
   并调用增强层 `window.WEAVE_EDITION.refresh()`；
5. 主题跟随父视图（`setTheme`），隐藏/禁用原型主题开关。

`v2/edition.js` 的转换（`tools/transform-edition.mjs`，不落盘修改原文件）：

- `localStorage` → 内存桩（sandbox 下不持久化、不抛错）；
- `END` → `__weaveEnd()`（随 `WEAVE_DATA.meta.duration` 动态计算，直播时长增长后比例仍正确）；
- 数据热更新钩子：朱印补充、丝线 hover 命中层重建、紧凑进度条刻度重建、阻塞轨道重建；
- boot 改为 `window.WEAVE_EDITION.boot()`（由 app 首次 init 完成后调用），避免初始空数据下挂载；
- 原型自身的“直播/回看”模拟模块保留但开关在嵌入态隐藏（直播语义由父视图 + `live` 字段控制）。

---

## 8. 已知限制 / 未做项

- **Token 为本地模拟**：未接真实 `usage`；原型 `TOKEN_SEGMENTS` 对演示 agent id 固定，未知 agent 按
  work 时长哈希生成。真实 token 需要父侧映射进 `WEAVE_DATA` 或后续扩展 schema。
- **原型硬编码的演示语义仍在**：阻塞高亮固定在 `lens` 这个 id；`T4/T5` 任务与阻塞窗口有特判；
  等待文案 `WAIT_NOTES/WAIT_ACTIVITY` 按演示 id 兜底。真实数据里这些 id 不存在时会落到通用文案/无高亮。
- **阻塞详情弹层的“发现/上报/解除”文案是原型静态内容**；阻塞时间窗与解除状态会随数据更新。
- 新 agent 的朱印按 `roleCn` 首字补充，极端情况下可能与已有朱印重复（未做全局去重）。
- `weave:dispose` 会移除监听、隐藏视图、回到占位，但 app.js 的 requestAnimationFrame 循环不会显式停表；
  正常嵌入时父视图会直接移除 iframe，因此未做进一步清理。**父侧务必真的移除 iframe**。
- 更新是全量快照 + 全量重渲染：适合 2s/1s 级更新；更高频率需要增量或父侧节流（建议 250ms）。
- 演示页/原型中的键盘快捷键（Space、方向键、R、F、G、?、1/2/4、拖动时间轴、点击节点/任务/事件）
  在 iframe 内保留；主题开关与直播开关被隐藏。
- 桌面（1920×1001 / 1534×878）、临界宽度（1101–1180px）、中等宽度（1000×720）、矮停靠窗口（932×353）及移动端（390×844）均已验证。
- **DSH 会话视图内**的实际挂载/布局由父代理的 client 插件集成验证；本目录只负责 iframe 运行时与独立预览。

---

## 9. 验收记录（2026-11-26）

### 9.1 构建 / Node 自测

| 项目 | 结果 |
|---|---|
| `node weave-embed/build.mjs` | 成功，25/25 校验通过；产物见 2.1 |
| `node weave-embed/tmp/verify-runtime.mjs` | **19/19 通过**；`WEAVE_HTML` 与 `dist/weave.html` 逐字节一致 |
| 自包含 | 无 http(s) 网络引用（SVG 命名空间除外）、无外链 CSS/JS、无 `@import`、代码无 `localStorage` |
| 报告文件 | `tmp/build-report.json`、`tmp/verify-report.json` |

### 9.2 浏览器实机验收

浏览器：Chromium（视口 1920×1001）；页面：`weave-embed/dist/preview.html`。
iframe 为 `about:srcdoc` 的 OOPIF，通过 CDP 附加到该 frame 读取状态。

| 验收点 | 结果 |
|---|---|
| 控制台 / 运行错误 | `window.__WEAVE_ERRORS__ = []`（0 条）；父视图日志无 `!!` 错误项 |
| 首帧 | `weave:ready` → 父发 `weave:init`，占位隐藏（`weavePlaceholder[hidden]`），body 含 `weave-ready` |
| 图谱渲染 | `#nodeLayer .node` = 5（终态）；节点朱印（研/实/审/撰/编）由增强层注入 |
| 泳道渲染 | 展开后 `#laneRows .seg` = 17、`#laneLabels .lane-label` = 5（+阻塞行），阻塞带显示“已解除 · 02:28” |
| 事件流渲染 | 终态 `#feedList .feed-item` = 36（与 36 条事件一致）；任务索引 7/7 |
| weave:update 推进 | 从 init 的 `duration=40` 按 +40s/2s 推进；终态 `t=700=duration`、5 agents、36 events、进度 100%、播放头 100%、Token 1.70M |
| live 跟随 | live=true 时每次 update 后 `t = duration` 且 `playing=false`（暂停在最新）；回看后收到 `mode` 事件 |
| live=false 保留位置 | 关闭直播后：`t=160` 而 `duration` 继续增长到 280（位置保留）；重新开启后下一帧 `t=duration=360` |
| 主题切换 | `weave:theme light/dark` 生效：`data-theme` 由 light→dark，body 背景 `rgb(20,17,13)`；原型主题开关 `display:none` |
| 协议事件 | 父日志实收 `select-agent {agentId:"forge"}`、`select-agent {agentId:"atlas"}`、`seek {t:690,duration:700,live:true}`、`mode {live:...}` |
| 回看 UI | 回看时 iframe 内出现“回看中 / 回到最新”状态条（ac7 截图） |
| 中性占位 | 直接打开 `dist/weave.html`（无父视图）：占位可见、`#app visibility:hidden`、无数据渲染（ac8 截图） |

截图（`weave-embed/_shots/`）：

- [ac5-preview-light-midrun.png](../weave-embed/_shots/ac5-preview-light-midrun.png) — 预览页 · 纸本 · 完成态（含消息日志）
- [ac6-runtime-graph-lanes-feed.png](../weave-embed/_shots/ac6-runtime-graph-lanes-feed.png) — 运行时主体：图谱 + 紧凑时间轴 + 检视器 + 事件流
- [ac7-runtime-lanes-expanded-selected.png](../weave-embed/_shots/ac7-runtime-lanes-expanded-selected.png) — 展开织带（5 泳道 + 阻塞行）、选中 Forge、回看至 11:30（“回看中/回到最新”）
- [ac4-preview-dark-live.png](../weave-embed/_shots/ac4-preview-dark-live.png) — 预览页 · 夜色主题 · 直播
- [ac8-runtime-neutral-placeholder.png](../weave-embed/_shots/ac8-runtime-neutral-placeholder.png) — 首次 init 前的中性占位

### 9.3 未修改声明

- 本轮验收完成后**未再重建 `dist/`**（父代理已将该版本内联进 `dsh-client-ui-weave/lib/client.js`）。
- 未修改根目录 `app.js`/`data.js`/`index.html`/`styles.css`，未修改 `v2/` 任何文件；
  未安装 npm 依赖；未重启 DSH。
