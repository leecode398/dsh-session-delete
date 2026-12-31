/**
 * 会话三点/右键菜单：原位二次确认 → 永久删除（不进入回收站）的客户端行为测试。
 * 运行：node test/menu.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const React = require('react')
const TestRenderer = require('react-test-renderer')
const { act } = TestRenderer
globalThis.IS_REACT_ACT_ENVIRONMENT = true
const source = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')

global.window = { __ModuleLoader__: { load() {} } }
const injectedCss = []
global.document = {
  createElement: () => ({ textContent: '', id: '', remove() {} }),
  head: { appendChild(el) { injectedCss.push(el.textContent) } },
}

/** 每次重新执行 client.js，得到独立闭包，避免测试间共享插件状态。 */
function loadModule() {
  let definition = null
  global.window = { __ModuleLoader__: { load: (value) => { definition = value } } }
  new Function(source)()
  assert.ok(definition, 'client.js 未通过 __ModuleLoader__.load 注册')
  return definition.factory((name) => {
    if (name === 'react') return React
    throw new Error(`未预期的 require: ${name}`)
  })
}

const originalFetch = global.fetch
const ok = (body) => ({ status: 200, body: { ok: true, ...body } })
const fail = (status, message, code = 'ERROR') => ({ status, body: { error: { code, message } } })
function clickEvent() {
  return { preventDefault() {}, stopPropagation() {} }
}

function createHarness(options = {}) {
  const state = {
    archivedIds: [...(options.archivedIds ?? [])],
    currentId: options.currentId ?? 'session-current',
    refreshCalls: 0,
    startSessionCalls: 0,
    requests: [],
    responses: [...(options.responses ?? [])],
    notifications: [],
    injectedSlots: [],
    registeredSlots: [],
    contribution: undefined,
  }

  const slots = {
    inject(name, callback) {
      state.injectedSlots.push(name)
      if (options.menuAvailable === false && name === 'sidebar.workspaces.session.menu.item') return () => {}
      callback()
      return () => {}
    },
    register(entry, component) {
      state.registeredSlots.push({ ...entry, component })
      return () => {}
    },
  }

  const workspaceList = {
    getSnapshot: () => ({ archivedSessionIds: state.archivedIds, items: [], pinnedSessionIds: [] }),
    subscribe: () => () => {},
  }

  const sessions = {
    list: {
      getSnapshot: () => ({
        ids: [state.currentId, 'session-other'],
        byId: {
          [state.currentId]: { id: state.currentId, retainedBy: { mainView: 1 } },
          'session-other': { id: 'session-other', retainedBy: {} },
        },
        phase: 'ready',
        projectionsBySession: {},
      }),
    },
    async refresh() {
      state.refreshCalls += 1
    },
  }

  const uiWorkspace = {
    startSession() {
      state.startSessionCalls += 1
    },
  }

  const menus = {
    notify(...args) {
      state.notifications.push(args)
    },
  }

  const ctx = {
    slots,
    workspaces: { list: workspaceList },
    sessions,
    effect(fn) {
      fn()
      return () => {}
    },
    get(name) {
      if (name === 'uiWorkspace') return uiWorkspace
      if (name === 'contextMenus') return menus
      if (name === 'sessions') return sessions
      return undefined
    },
  }

  global.fetch = async (url, init = {}) => {
    const response = state.responses.shift()
    assert.ok(response, `未预期的请求: ${url}`)
    state.requests.push({
      url,
      method: init.method,
      headers: init.headers,
      body: typeof init.body === 'string' ? JSON.parse(init.body) : init.body,
    })
    return {
      ok: response.status >= 200 && response.status < 300,
      status: response.status,
      async json() {
        return response.body ?? {}
      },
    }
  }

  const mod = loadModule()
  mod.apply(ctx)
  state.contribution = state.registeredSlots.find((entry) => entry.name === 'sidebar.workspaces.session.menu.item')
  state.css = injectedCss[injectedCss.length - 1]
  return { state, mod, ctx }
}

async function mountMenu(mod, sessionId, displayTitle) {
  const setOpenCalls = []
  const useMenuOpenState = () => [true, (value) => { setOpenCalls.push(value) }]
  let root
  await act(async () => {
    root = TestRenderer.create(React.createElement(mod.SessionMenuDeleteAction, {
      sessionId,
      displayTitle,
      useMenuOpenState,
    }))
  })
  const button = () => root.root.findByProps({ role: 'menuitem' })
  const label = () => root.root.findByProps({ className: 'sd-menu-delete-label' }).children.join('')
  const click = async () => {
    await act(async () => {
      await button().props.onClick(clickEvent())
    })
  }
  return { root, button, label, click, setOpenCalls }
}

const failed = []
const test = (name, fn) =>
  Promise.resolve()
    .then(fn)
    .then(() => console.log(`  ✓ ${name}`))
    .catch((error) => {
      failed.push(name)
      console.error(`  ✗ ${name}\n    ${error?.stack ?? error}`)
    })

await test('注册原生会话菜单插槽：独立贡献、危险样式图标、旧宿主缺槽位时设置页仍可用', () => {
  const { state, mod } = createHarness({ archivedIds: ['session-other'] })
  assert.deepEqual(mod.inject, ['slots', 'workspaces'], '保留原有客户端硬依赖')
  assert.deepEqual(state.injectedSlots, [
    'settings.section', 'settings.section.icon', 'sidebar.workspaces.session.menu.item',
  ])
  assert.ok(state.registeredSlots.some((entry) =>
    entry.name === 'settings.section' && entry.id === 'session-delete'), '原设置页入口仍在')
  assert.ok(state.contribution, '应注册 sidebar.workspaces.session.menu.item')
  assert.equal(state.contribution.id, 'session-delete.delete')
  assert.equal(state.contribution.order, 700)
  assert.equal(state.contribution.component, mod.SessionMenuDeleteAction)
  assert.ok(!state.registeredSlots.some((entry) => entry.name === 'contextMenu.icon'), '不再依赖 contextMenus 动作/图标')

  const oldHost = createHarness({ menuAvailable: false })
  assert.ok(oldHost.state.registeredSlots.some((entry) => entry.name === 'settings.section'), '旧宿主设置页照常注册')
  assert.equal(oldHost.state.contribution, undefined)
})

await test('菜单排序：删除按钮通过 flex order 排在原生页脚（归档会话）之后的最底部', () => {
  const { state } = createHarness({ archivedIds: ['session-other'] })
  const css = state.css.replace(/\s+/g, ' ')
  const rule = (selector) => {
    const start = css.indexOf(selector + ' {')
    assert.ok(start >= 0, `缺少规则: ${selector}`)
    return css.slice(start, css.indexOf('}', start) + 1)
  }
  assert.match(
    rule('[data-context-menu]:has(.sd-menu-delete-wrap) > div[role="presentation"]:has(.sd-menu-delete-wrap)'),
    /display:\s*contents/,
    '内容区必须扁平化，原生项、footer 与删除按钮才能参与同一列排序',
  )
  assert.match(
    rule('[data-context-menu]:has(.sd-menu-delete-wrap) > div[role="presentation"]:not(:has(.sd-menu-delete-wrap))'),
    /order:\s*1/,
    '宿主 footer（归档会话）排第二',
  )
  assert.match(
    rule('[data-context-menu]:has(.sd-menu-delete-wrap) .sd-menu-delete-wrap'),
    /order:\s*2/,
    '删除按钮排在最底部',
  )
})

await test('第一次点击：按钮原地变成「确认删除」，菜单不关闭、请求不发送；第二次才调用永久删除接口', async () => {
  const { state, mod } = createHarness({
    currentId: 'session-current',
    responses: [ok({
      id: 'session-current',
      permanent: true,
      cascade: {
        deleted: [{ id: 'session-child', entry: null }],
        skippedRunning: ['session-busy-child'],
        failed: [],
      },
    })],
  })
  const menu = await mountMenu(mod, 'session-current', '待删测试会话')
  assert.equal(menu.label(), '删除会话')
  assert.equal(menu.button().props.disabled, false)

  await menu.click()
  assert.equal(menu.label(), '确认删除', '第一次点击必须原地改成确认文案')
  assert.ok(menu.button().props.className.includes('is-armed'), '确认态有高亮样式')
  assert.equal(state.requests.length, 0, '第一次点击不得发删除请求')
  assert.deepEqual(menu.setOpenCalls, [], '第一次点击不得关闭弹窗')

  await menu.click()
  assert.equal(state.requests.length, 1)
  assert.equal(state.requests[0].url, '/api/session-delete/delete-permanent')
  assert.equal(state.requests[0].method, 'POST')
  assert.equal(state.requests[0].headers['content-type'], 'application/json')
  assert.equal(state.requests[0].headers['x-dsh-plugin'], 'session-delete')
  assert.deepEqual(state.requests[0].body, { id: 'session-current' }, '默认级联由服务端处理，客户端只传 id')
  assert.equal(state.refreshCalls, 1)
  assert.equal(state.startSessionCalls, 1, '删除当前会话后切到同工作区空白会话')
  assert.deepEqual(menu.setOpenCalls, [false], '第二次点击确认后关闭弹窗')

  assert.equal(state.notifications.length, 1)
  const [text, success] = state.notifications[0]
  assert.equal(success, true)
  assert.ok(text.includes('已彻底删除「待删测试会话」'), text)
  assert.ok(text.includes('未进入回收站'), text)
  assert.ok(text.includes('连带删除 1 个子代理会话'), text)
  assert.ok(text.includes('1 个运行中的子代理已跳过'), text)
  assert.equal(state.notifications[0].length, 2, '永久删除不提供撤销动作')
  await act(async () => { menu.root.unmount() })
})

await test('已归档会话文案：先「删除归档会话」，点击后变「确认删除」；非当前会话不误切空白', async () => {
  const { state, mod } = createHarness({
    currentId: 'session-current',
    archivedIds: ['session-other'],
    responses: [ok({
      id: 'session-other',
      permanent: true,
      cascade: { deleted: [], skippedRunning: [], failed: [] },
    })],
  })
  const menu = await mountMenu(mod, 'session-other', '归档会话')
  assert.equal(menu.label(), '删除归档会话')
  await menu.click()
  assert.equal(menu.label(), '确认删除')
  assert.equal(state.requests.length, 0)
  await menu.click()
  assert.equal(state.requests[0].url, '/api/session-delete/delete-permanent')
  assert.deepEqual(state.requests[0].body, { id: 'session-other' })
  assert.equal(state.startSessionCalls, 0)
  assert.equal(state.refreshCalls, 1)
  const [text, success] = state.notifications[0]
  assert.equal(success, true)
  assert.ok(text.includes('已彻底删除「归档会话」'), text)
  assert.ok(text.includes('未进入回收站'), text)
  assert.equal(state.notifications[0].length, 2)
  await act(async () => { menu.root.unmount() })
})

await test('运行中会话仍受保护：二次确认后显示服务端原因，不刷新、不切换、不提供撤销', async () => {
  const message = '会话正在运行（模型或子代理未结束），请稍后再试'
  const { state, mod } = createHarness({
    currentId: 'session-current',
    responses: [fail(409, message, 'RUNNING')],
  })
  const menu = await mountMenu(mod, 'session-current', '运行中的会话')
  await menu.click()
  assert.equal(menu.label(), '确认删除')
  await menu.click()
  assert.equal(state.requests.length, 1)
  assert.equal(state.requests[0].url, '/api/session-delete/delete-permanent')
  assert.equal(state.refreshCalls, 0)
  assert.equal(state.startSessionCalls, 0)
  assert.deepEqual(menu.setOpenCalls, [false], '失败后也关闭确认菜单，错误通过提示条反馈')
  const [text, success] = state.notifications[0]
  assert.equal(success, false)
  assert.ok(text.startsWith('删除失败：'), text)
  assert.ok(text.includes(message), text)
  assert.equal(state.notifications[0].length, 2)
  await act(async () => { menu.root.unmount() })
})

await test('级联部分失败且无回收站条目：成功提示带失败数量，不显示撤销', async () => {
  const { state, mod } = createHarness({
    currentId: 'session-current',
    responses: [ok({
      id: 'session-other',
      permanent: true,
      cascade: {
        deleted: [],
        skippedRunning: [],
        failed: [{ id: 'session-child', message: 'disk busy' }],
      },
    })],
  })
  const menu = await mountMenu(mod, 'session-other', '归档会话')
  await menu.click()
  await menu.click()
  const [text, success] = state.notifications[0]
  assert.equal(success, true)
  assert.ok(text.includes('1 个子代理会话删除失败'), text)
  assert.equal(state.notifications[0].length, 2)
  await act(async () => { menu.root.unmount() })
})

await test('永久删除请求网络异常：提示具体错误，不抛出未处理拒绝，仍关闭确认菜单', async () => {
  const { state, mod } = createHarness({ currentId: 'session-current' })
  global.fetch = async (url, init = {}) => {
    state.requests.push({
      url,
      method: init.method,
      headers: init.headers,
      body: typeof init.body === 'string' ? JSON.parse(init.body) : init.body,
    })
    throw new Error('network down')
  }
  const menu = await mountMenu(mod, 'session-current', '待删测试会话')
  await menu.click()
  await menu.click()
  assert.equal(state.startSessionCalls, 0)
  assert.equal(state.refreshCalls, 0)
  assert.deepEqual(menu.setOpenCalls, [false])
  assert.equal(state.notifications[0][1], false)
  assert.ok(state.notifications[0][0].includes('network down'), state.notifications[0][0])
  await act(async () => { menu.root.unmount() })
})

global.fetch = originalFetch

if (failed.length) {
  console.error(`\nFAILED: ${failed.join(', ')}`)
  process.exit(1)
}
console.log('\n会话菜单测试全部通过')
