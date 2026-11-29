/**
 * ssh_* 工具输出边界回归测试 —— 真机（用户会话）抓到的 bug：
 * ① ssh_list 输出的 SshHostSummary 携带 `description: undefined` /
 *    `environment: undefined` own-keys → lossless-JSON 校验拒绝；
 * ② 修掉 ① 后下一层暴露：createdAt/updatedAt 未在 output schema 声明，
 *    additionalProperties:false 拒绝。输出必须与 schema 声明严格对齐。
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { sshExecTool, sshListTool, sshLsTool, sshPortForwardTool } from '../src/tools'
import type { SshRuntime } from '../src/ssh-service'
import { PortForwardManager } from '../src/port-forward'

/** 轻量镜像 lossless-JSON 断言（同 dsh-session walkJsonValue 语义）。 */
function assertLosslessJson(value: unknown, ancestors: Set<unknown> = new Set()): void {
  if (value === undefined) throw new TypeError('undefined is not lossless JSON')
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || Object.is(value, -0)) throw new TypeError('non-finite number')
    return
  }
  if (typeof value !== 'object') throw new TypeError(`${typeof value} is not lossless JSON`)
  if (ancestors.has(value)) throw new TypeError('cyclic value')
  ancestors.add(value)
  if (Array.isArray(value)) {
    for (const item of value) assertLosslessJson(item, ancestors)
    return
  }
  for (const key of Object.keys(value)) {
    assertLosslessJson((value as Record<string, unknown>)[key], ancestors)
  }
}

/** SshRuntime stub：只实现工具消费的引擎面。 */
function stubRuntime(engine: Record<string, unknown> = {}): SshRuntime {
  return {
    engine: {
      status: () => ({ alias: 'server', state: 'connected', home: '/root' }),
      list: () => [],
      exec: async () => ({ success: true, exitCode: 0, timedOut: false, stdout: '', stderr: '', durationMs: 1 }),
      ...engine,
    },
  } as unknown as SshRuntime
}

/** 引擎返回的两台主机：完整 store 摘要形状（含 schema 未声明的时间戳字段）。 */
function hostsFromStore(): Array<Record<string, unknown>> {
  return [
    {
      alias: 'server', host: '192.168.45.200', port: 22, user: 'root',
      auth: 'password', keyReady: true, proxyJump: [],
      description: undefined, environment: undefined, tags: [],
      createdAt: 1788056122468, updatedAt: 1788056122468,
    },
    {
      alias: 'wsl-e2e', host: '127.0.0.1', port: 2223, user: 'root',
      auth: 'password', keyReady: true, proxyJump: [],
      description: 'local wsl', environment: undefined, tags: ['e2e'],
      createdAt: 1788056122468, updatedAt: 1788056122468,
    },
  ]
}

describe('ssh_list 输出边界', () => {
  it('undefined 字段剥离、有值字段保留（lossless 回归）', async () => {
    const tool = sshListTool(stubRuntime({ list: () => hostsFromStore() }))
    const output = await tool.execute({})
    assertLosslessJson(output)
    expect(output.hosts).toHaveLength(2)
    // server 主机的 description/environment 为 undefined → own-key 剥离；
    // wsl-e2e 的 description 有值 → 保留。
    expect(Object.hasOwn(output.hosts[0], 'description')).toBe(false)
    expect(Object.hasOwn(output.hosts[0], 'environment')).toBe(false)
    expect((output.hosts[1] as Record<string, unknown>).description).toBe('local wsl')
  })

  it('输出字段与 schema 声明严格一致（createdAt/updatedAt 泄漏回归）', async () => {
    const tool = sshListTool(stubRuntime({ list: () => hostsFromStore() }))
    const output = await tool.execute({})
    const schema = tool.output.schema as unknown as {
      properties: { hosts: { items: { properties: Record<string, unknown> } }, total: unknown }
    }
    const hostDeclared = new Set(Object.keys(schema.properties.hosts.items.properties))
    for (const host of output.hosts) {
      for (const key of Object.keys(host)) {
        expect(hostDeclared.has(key)).toBe(true)
      }
    }
    const rootDeclared = new Set(Object.keys(schema.properties))
    for (const key of Object.keys(output)) {
      expect(rootDeclared.has(key)).toBe(true)
    }
    expect(Object.hasOwn(output.hosts[0], 'createdAt')).toBe(false)
  })

  it('空 store 输出 total=0；render 提示去设置面板添加', async () => {
    const tool = sshListTool(stubRuntime())
    const output = await tool.execute({})
    assertLosslessJson(output)
    expect(output.total).toBe(0)
    const rendered = tool.output.render({}, output as never)
    expect(rendered[0]?.text).toContain('no hosts configured')
    expect(rendered[0]?.text).toContain('设置')
  })

  it('ssh_list sync=true：先按 ~/.ssh/config 刷新主机（update）再列出；不 sync 的非空库调用不导入', async () => {
    let syncCalls = 0
    let hosts = hostsFromStore().slice(0, 1)
    const runtime = stubRuntime({ list: () => hosts })
    ;(runtime as unknown as { importSshConfig: (update: boolean) => void }).importSshConfig = (update) => {
      syncCalls += 1
      expect(update).toBe(true)
      hosts = hostsFromStore()
    }
    const tool = sshListTool(runtime)
    const output = await tool.execute({ sync: true })
    expect(syncCalls).toBe(1)
    expect(output.total).toBe(2)
    await tool.execute({})
    expect(syncCalls).toBe(1)
  })

  it('空 store 且 runtime 提供 importSshConfig 时自动从 ~/.ssh/config 导入一次；非空不再导入', async () => {
    let calls = 0
    let hosts: Array<Record<string, unknown>> = []
    const runtime = stubRuntime({ list: () => hosts })
    ;(runtime as unknown as { importSshConfig: () => void }).importSshConfig = () => {
      calls += 1
      hosts = hostsFromStore()
    }
    const tool = sshListTool(runtime)
    const output = await tool.execute({})
    expect(calls).toBe(1)
    expect(output.total).toBe(2)
    await tool.execute({})
    expect(calls).toBe(1)
  })

  it('导入抛错不影响 ssh_list（退回空列表提示）', async () => {
    const runtime = stubRuntime()
    ;(runtime as unknown as { importSshConfig: () => void }).importSshConfig = () => {
      throw new Error('boom')
    }
    const output = await sshListTool(runtime).execute({})
    expect(output.total).toBe(0)
  })

  it('render：过滤无匹配但 store 有主机时不再说 no hosts configured', () => {
    const tool = sshListTool(stubRuntime())
    const rendered = tool.output.render({ query: 'nomatch' }, { hosts: [], total: 2 } as never)
    expect(rendered[0]?.text).toContain('no hosts match query')
    expect(rendered[0]?.text).toContain('2 host(s)')
    expect(rendered[0]?.text).not.toContain('no hosts configured')
  })
})

describe('ssh_ls 输出边界', () => {
  it('engine.ls 的条目带 mode：输出字段必须在 schema 中声明（mode 泄漏回归）', async () => {
    // engine.ls 对每个条目都设置 stat mode（工作区选择器复用该字段）。
    const entries = [
      { name: 'src', type: 'dir', size: 4096, mtimeMs: 1788056122468, mode: 0o40755 },
      { name: 'README.md', type: 'file', size: 12, mtimeMs: 1788056122468, mode: 0o100644 },
    ]
    const tool = sshLsTool(stubRuntime({ ls: async () => entries }))
    const output = await tool.execute({ path: '/x' })
    assertLosslessJson(output)
    const schema = tool.output.schema as unknown as {
      properties: { entries: { items: { properties: Record<string, unknown> } } }
    }
    const declared = new Set(Object.keys(schema.properties.entries.items.properties))
    expect(declared.has('mode')).toBe(true)
    for (const entry of output.entries) {
      for (const key of Object.keys(entry)) {
        expect(declared.has(key)).toBe(true)
      }
    }
  })

  it('符号链接条目带 symlink：schema 声明该字段，渲染标出 l>（类型仍是跟随后的）', async () => {
    // engine.ls 跟随软链接报 type，同时用 symlink 说明条目本身是链接。
    const entries = [
      { name: 'public', type: 'dir', size: 4096, mtimeMs: 1788056122468, mode: 0o40755, symlink: true },
      { name: 'latest.log', type: 'file', size: 12, mtimeMs: 1788056122468, mode: 0o100644, symlink: true },
      { name: 'README.md', type: 'file', size: 12, mtimeMs: 1788056122468, mode: 0o100644 },
      { name: 'gone', type: 'other', size: 1, mtimeMs: 1788056122468, mode: 0o120777, symlink: true },
    ]
    const tool = sshLsTool(stubRuntime({ ls: async () => entries }))
    const output = await tool.execute({ path: '/x' })
    assertLosslessJson(output)
    const schema = tool.output.schema as unknown as {
      properties: { entries: { items: { properties: Record<string, unknown> } } }
    }
    const declared = new Set(Object.keys(schema.properties.entries.items.properties))
    expect(declared.has('symlink')).toBe(true)
    for (const entry of output.entries) {
      for (const key of Object.keys(entry)) {
        expect(declared.has(key)).toBe(true)
      }
    }

    const rendered = tool.output.render({ path: '/x' }, output)
    expect(rendered[0]?.text).toContain('l>d\t4096\tpublic')
    expect(rendered[0]?.text).toContain('l>-\t12\tlatest.log')
    expect(rendered[0]?.text).toContain('l>?\t1\tgone')
    expect(rendered[0]?.text).toContain('-\t12\tREADME.md')
  })
})

describe('ssh_exec 输出边界', () => {
  it('exitCode 为 null（通道异常退出）时输出无 undefined own-key', async () => {
    const exec = vi.fn(async () => ({
      success: false, exitCode: null, timedOut: false, stdout: '', stderr: '', durationMs: 3, error: 'channel error',
    }))
    const tool = sshExecTool(stubRuntime({ exec }), undefined)
    const output = await tool.execute({ command: 'true' })
    assertLosslessJson(output)
    expect(output.kind).toBe('foreground')
    expect(Object.hasOwn(output, 'exitCode')).toBe(false)
    expect(output.error).toBe('channel error')
  })
})

describe('ssh_exec run_in_background', () => {
  it('后台分支：注册 spec（kind ssh）返回 {kind:background, jobId}，不跑前台 exec', async () => {
    const exec = vi.fn()
    const started: unknown[] = []
    const jobs = { start: (s: { label: string }) => { started.push(s); return 'ssh-2' } }
    const tool = sshExecTool(stubRuntime({ exec }), jobs as never)
    const out = await tool.execute({ command: 'sleep 100', run_in_background: true }, { agent: undefined })
    expect(out).toEqual({ kind: 'background', jobId: 'ssh-2' })
    expect(exec).not.toHaveBeenCalled()
    expect(started[0]).toMatchObject({ kind: 'ssh', label: 'sleep 100' })
    // 无归属 agent = 无主 job（spec 不带 owner 键）。
    expect(Object.hasOwn(started[0] as object, 'owner')).toBe(false)
  })

  it('归属会话：owner = exec.agent.id（0.2.x JobSpec.owner 是 SessionId，不是 agent 本体）', async () => {
    const started: unknown[] = []
    const jobs = { start: (s: unknown) => { started.push(s); return 'ssh-4' } }
    const tool = sshExecTool(stubRuntime(), jobs as never)
    await tool.execute({ command: 'sleep 100', run_in_background: true }, { agent: { id: 'session-42' as never } })
    expect(started[0]).toMatchObject({ owner: 'session-42' })
  })

  it('render：background 结果渲染 started 文案', () => {
    const tool = sshExecTool(stubRuntime(), undefined)
    const rendered = tool.output.render({}, { kind: 'background', jobId: 'ssh-3' } as never)
    expect(rendered[0]?.text).toContain('started background job ssh-3')
  })
})

describe('ssh_port_forward', () => {
  const managers: PortForwardManager[] = []
  const makeTool = (engine: Record<string, unknown> = {}) => {
    const forwards = new PortForwardManager({ forwardOut: async () => { throw new Error('unused') } })
    managers.push(forwards)
    return { forwards, tool: sshPortForwardTool(stubRuntime(engine), forwards) }
  }
  afterEach(() => { for (const manager of managers.splice(0)) manager.dispose() })

  it('open/list/close 输出字段与 schema 严格一致且 lossless（additionalProperties:false 回归）', async () => {
    const { tool, forwards } = makeTool()
    const schema = tool.output.schema as unknown as { properties: Record<string, { items?: { properties: Record<string, unknown> }; properties?: Record<string, unknown> }> }
    const rootDeclared = new Set(Object.keys(schema.properties))
    const forwardDeclared = new Set(Object.keys(schema.properties.forward!.properties!))
    const opened = await tool.execute({ action: 'open', remotePort: 6006 })
    assertLosslessJson(opened)
    expect(opened.forward?.alias).toBe('server')
    expect(opened.forward?.open).toBe(true)
    expect(opened.forward?.url).toBe(`http://127.0.0.1:${opened.forward?.localPort}`)
    for (const key of Object.keys(opened)) expect(rootDeclared.has(key)).toBe(true)
    for (const key of Object.keys(opened.forward!)) expect(forwardDeclared.has(key)).toBe(true)
    const listed = await tool.execute({ action: 'list' })
    assertLosslessJson(listed)
    for (const key of Object.keys(listed)) expect(rootDeclared.has(key)).toBe(true)
    const closed = await tool.execute({ action: 'close', id: opened.forward!.id })
    assertLosslessJson(closed)
    expect(closed).toEqual({ action: 'close', closed: true })
    expect(forwards.list()).toEqual([])
  })

  it('缺 remotePort / close 缺 id 给出可操作的错误；openInSidebar=false 不宣告', async () => {
    const { tool } = makeTool()
    await expect(tool.execute({ action: 'open' })).rejects.toThrow('remotePort is required')
    await expect(tool.execute({ action: 'close' })).rejects.toThrow('id is required')
    const quiet = await tool.execute({ action: 'open', remotePort: 8888, remoteHost: 'localhost', openInSidebar: false })
    expect(quiet.forward?.open).toBe(false)
    expect(quiet.forward?.remoteHost).toBe('localhost')
  })

  it('ports：经 execUtility 列出监听端口，输出与 schema 一致', async () => {
    const { tool } = makeTool({ execUtility: async (_alias: string, _command: string) => ({ success: true, exitCode: 0, timedOut: false, stdout: 'LISTEN 0 128 *:6006 *:* users:(("tensorboard",pid=9,fd=5))', stderr: '', durationMs: 1 }) })
    const out = await tool.execute({ action: 'ports' })
    assertLosslessJson(out)
    expect(out.ports).toEqual([{ port: 6006, addresses: ['0.0.0.0'], connectHost: '127.0.0.1', process: 'tensorboard' }])
    const text = tool.output.render({ action: 'ports' }, out as never)[0] as { text: string }
    expect(text.text).toContain('6006 | 0.0.0.0 | tensorboard')
    expect((tool.output.render({ action: 'ports' }, { action: 'ports', ports: [] } as never)[0] as { text: string }).text).toContain('no listening TCP ports')
  })

  it('render：open 文案给出 URL 与侧边栏浏览器兜底路径；list/close 文案', async () => {
    const { tool } = makeTool()
    const opened = await tool.execute({ action: 'open', remotePort: 6006 })
    const text = tool.output.render({ action: 'open' }, opened as never)[0] as { text: string }
    expect(text.text).toContain('port forward ready: server 127.0.0.1:6006 → http://127.0.0.1:')
    expect(text.text).toContain('Browser')
    expect((tool.output.render({ action: 'list' }, await tool.execute({ action: 'list' }) as never)[0] as { text: string }).text).toContain(opened.forward!.id)
    expect((tool.output.render({ action: 'close', id: 'pf-1' }, { action: 'close', closed: true } as never)[0] as { text: string }).text).toBe('port forward pf-1 closed')
    expect((tool.output.render({ action: 'list' }, { action: 'list', forwards: [] } as never)[0] as { text: string }).text).toContain('no port forwards')
  })
})
