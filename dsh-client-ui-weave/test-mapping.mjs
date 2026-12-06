#!/usr/bin/env node
/**
 * dsh-client-ui-weave/test-mapping.mjs — mapping.mjs 单元测试（无第三方依赖）
 *
 * 覆盖：
 *   - P1-3：meta.running / agents[0].running 的真实运行态推导，任务 status/ready 透传
 *   - P2-5：工具调用事件摘要化（文件 / 命令 / 脚本 / 搜索 / 兜底 / 非 JSON 降级）
 *   - P2-6：主代理显示名收敛，完整标题保留在 meta.goal / shortGoal / title
 *
 * 用法（仓库根目录）：node dsh-client-ui-weave/test-mapping.mjs [--verbose]
 */
import { buildWeaveData } from './src/mapping.mjs'

const T0 = 1_764_200_000_000
const FULL_TITLE = '支付网关幂等层重构，消除重复扣款与并发重试覆盖'
const VERBOSE = process.argv.includes('--verbose')
const checks = []
function check(name, ok, detail) {
  checks.push({ name: String(name), ok: ok === true, detail: detail === undefined ? '' : String(detail) })
}

function baseList() {
  return {
    byId: {
      'session-unit': { id: 'session-unit', displayTitle: FULL_TITLE, updatedAt: T0 + 9000 },
      'child-1': {
        id: 'child-1', displayTitle: 'Forge', parentId: 'session-unit', origin: 'subagent',
        createdAt: T0 + 500, updatedAt: T0 + 8000, running: false,
      },
    },
    projectionsBySession: {},
  }
}

function build(weave, mutate) {
  const list = baseList()
  if (typeof mutate === 'function') mutate(list)
  return buildWeaveData({ sessionId: 'session-unit', list: list, weave: weave, now: T0 + 9000 })
}

const FINISHED_TURNS = [{ turn: 1, startTime: T0, endTime: T0 + 8000 }]
const RUNNING_TURNS = [{ turn: 1, startTime: T0, endTime: T0 + 8000 }, { turn: 2, startTime: T0 + 8100 }]

/* ------------------------------------------------------------------ P1-3 */
const idle = build({ turns: FINISHED_TURNS, events: [] })
check('P1-3 静止会话 meta.running=false', idle.meta.running === false, JSON.stringify(idle.meta.running))
check('P1-3 静止会话主代理 running=false', idle.agents[0].running === false, JSON.stringify(idle.agents[0].running))
check('P1-3 meta.live 保持向后兼容', idle.meta.live === true, JSON.stringify(idle.meta.live))

const runningTurn = build({ turns: RUNNING_TURNS, events: [] })
check('P1-3 未结束 turn → meta.running=true', runningTurn.meta.running === true, JSON.stringify(runningTurn.meta.running))
check('P1-3 未结束 turn → 主代理 running=true', runningTurn.agents[0].running === true, JSON.stringify(runningTurn.agents[0].running))

const runningCatalog = build({ turns: FINISHED_TURNS, events: [] }, function (list) {
  list.byId['child-1'].running = true
  list.projectionsBySession['session-unit'] = {
    state: 'ready',
    values: { subagentCatalog: [{ id: 'child-1', label: 'Forge', mode: 'continuable', activity: 'running' }] },
  }
})
check('P1-3 子代理 summary.running → meta.running=true', runningCatalog.meta.running === true, JSON.stringify(runningCatalog.meta.running))

const runningTiming = build({ turns: FINISHED_TURNS, events: [] }, function (list) {
  list.projectionsBySession['session-unit'] = {
    state: 'ready',
    values: { subagentCatalog: [{ id: 'child-1', label: 'Forge', mode: 'continuable' }] },
  }
  list.projectionsBySession['child-1'] = { state: 'ready', values: { subagentTiming: { active: { since: T0 + 1000 } } } }
})
check('P1-3 子代理 active timing → meta.running=true', runningTiming.meta.running === true, JSON.stringify(runningTiming.meta.running))

const rootRunning = build({ turns: FINISHED_TURNS, events: [] }, function (list) {
  list.byId['session-unit'].running = true
})
check('P1-3 根会话 running → meta.running=true', rootRunning.meta.running === true, JSON.stringify(rootRunning.meta.running))

const taskData = build({ turns: FINISHED_TURNS, events: [] }, function (list) {
  list.projectionsBySession['session-unit'] = {
    state: 'ready',
    values: {
      agentTeam: {
        enabled: true,
        tasks: [
          { id: 'task-a', subject: '事故取证', status: 'completed', ownerId: 'child-1', ready: true },
          { id: 'task-b', subject: '幂等实现', status: 'in_progress', ownerId: 'child-1', ready: false, blockedBy: ['task-a'] },
        ],
      },
    },
  }
})
check('P1-3 任务真实 status 透传',
  taskData.tasks.length === 2 && taskData.tasks[0].status === 'completed' && taskData.tasks[1].status === 'in_progress',
  JSON.stringify(taskData.tasks.map(function (task) { return task.status })))
check('P1-3 任务 ready 透传', taskData.tasks[1].ready === false, JSON.stringify(taskData.tasks[1].ready))
check('P1-3 任务 blockedBy 映射为任务编号', JSON.stringify(taskData.tasks[1].deps) === JSON.stringify(['T1']), JSON.stringify(taskData.tasks[1].deps))

/* ------------------------------------------------------------------ P2-5 */
const callSpecs = [
  { name: 'ops_read_files', args: { files: [{ path: 'F:/work/weave-embed/src/weave-app.js' }] }, expect: '读取 weave-app.js' },
  { name: 'ops_edit_file', args: { file_path: 'v2/edition.js' }, expect: '编辑 v2/edition.js' },
  { name: 'ops_bash', args: { command: 'git status --porcelain\nsecond line ignored', description: 'show status' }, expect: '命令 git status --porcelain' },
  { name: 'run_code', args: { code: '// plan: read mapping\nconst x = 1' }, expect: '脚本 plan: read mapping' },
  { name: 'run_code', args: { code: 'const y = 2', description: '校验运行时导出' }, expect: '脚本 校验运行时导出' },
  { name: 'ops_grep', args: { pattern: 'blockerActive', path: 'weave-embed/src' }, expect: '搜索 blockerActive' },
  { name: 'ops_glob', args: { pattern: ['**/*.mjs'] }, expect: '搜索 **/*.mjs' },
  { name: 'team_task_update', args: { task: 'task-b' }, expect: 'team_task_update task-b' },
  { name: 'ops_bash', args: 'not-json-payload', expect: 'ops_bash(not-json-payload)' },
  { name: 'unknown_tool', args: { count: 3 }, expect: 'unknown_tool count' },
  { name: 'ops_bash', args: { command: '   \n\n', description: '空命令兜底' }, expect: 'ops_bash 空命令兜底' }
]
const callEvents = callSpecs.map(function (spec, index) {
  return {
    kind: 'call', callId: 'c' + index, name: spec.name, failed: false,
    args: typeof spec.args === 'string' ? spec.args : JSON.stringify(spec.args),
    time: T0 + 1000 + index * 20, endTime: T0 + 1005 + index * 20,
  }
})
const callData = build({ turns: FINISHED_TURNS, events: callEvents })
const callTexts = callData.events.map(function (event) { return event.text })
callSpecs.forEach(function (spec, index) {
  check('P2-5 ' + spec.name + ' 摘要', callTexts[index] === spec.expect, JSON.stringify(callTexts[index]))
})
check('P2-5 摘要事件仍为 tool 类型',
  callData.events.length === callSpecs.length && callData.events.every(function (event) { return event.type === 'tool' }),
  JSON.stringify(callData.events.map(function (event) { return event.type })))
check('P2-5 摘要不会撑破 180 字上限',
  callData.events.every(function (event) { return String(event.text).length <= 180 }),
  JSON.stringify(callData.events.map(function (event) { return String(event.text).length })))

/* ------------------------------------------------------------------ P2-6 */
check('P2-6 主代理显示名为固定称谓', callData.agents[0].name === '主代理', JSON.stringify(callData.agents[0].name))
check('P2-6 主代理 title 保留完整会话标题', callData.agents[0].title === FULL_TITLE, JSON.stringify(callData.agents[0].title))
check('P2-6 meta.goal 保留完整会话标题', callData.meta.goal === FULL_TITLE, JSON.stringify(callData.meta.goal))
const expectedShortGoal = FULL_TITLE.length > 12 ? FULL_TITLE.slice(0, 11) + '…' : FULL_TITLE
check('P2-6 meta.shortGoal 保持短标题', callData.meta.shortGoal === expectedShortGoal, JSON.stringify(callData.meta.shortGoal))

/* -------------------------------------------------------------------- 输出 */
const failed = checks.filter(function (item) { return item.ok !== true })
for (const item of checks) {
  if (item.ok !== true || VERBOSE) {
    console.log((item.ok === true ? '[PASS] ' : '[FAIL] ') + item.name + (item.detail ? ' — ' + item.detail : ''))
  }
}
console.log('')
console.log('[test-mapping] ' + (checks.length - failed.length) + '/' + checks.length + ' 通过' + (failed.length === 0 ? ' · 全部通过' : ' · 失败 ' + failed.length))
if (failed.length > 0) process.exitCode = 1
