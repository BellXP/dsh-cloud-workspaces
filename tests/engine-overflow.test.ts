/**
 * Overflow SSH connections: when the server refuses a channel open on the
 * pooled connection (sshd `MaxSessions`), the agent-facing opens (exec,
 * openChannel, openShellChannel) retry on a second connection of the same
 * host. Programmable fake ssh2, no network (see engine-resilience.test.ts).
 */
import { describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SshEngine } from '../src/engine'
import { HostStore } from '../src/store'

const fake = vi.hoisted(() => {
  type Handler = (...args: unknown[]) => void
  class Emitter {
    private listeners = new Map<string, Handler[]>()
    on(event: string, cb: Handler) { this.listeners.set(event, [...(this.listeners.get(event) ?? []), cb]); return this }
    once(event: string, cb: Handler) {
      const wrapper: Handler = (...args) => { this.off(event, wrapper); cb(...args) }
      return this.on(event, wrapper)
    }
    off(event: string, cb: Handler) { this.listeners.set(event, (this.listeners.get(event) ?? []).filter((h) => h !== cb)) }
    emit(event: string, ...args: unknown[]) { for (const cb of [...(this.listeners.get(event) ?? [])]) cb(...args); return this }
  }

  class FakeChannel extends Emitter {
    stderr = new Emitter()
    written = ''
    write(data: string) { this.written += data }
    close() { this.emit('close', 0) }
  }

  type ExecCallback = (err: unknown, stream?: FakeChannel) => void

  class FakeClient extends Emitter {
    static instances: FakeClient[] = []
    /** Every instance refuses every channel open (the "server is full" case). */
    static refuseAll = false
    /** Shell channels (`bash -l`) stay open until closed, like a real session. */
    static keepShellsOpen = false
    channels: FakeChannel[] = []
    ended = false
    /** Per-instance exec override (checked before the default behaviour). */
    execHook: ((command: string, cb: ExecCallback) => void) | undefined
    constructor() { super(); FakeClient.instances.push(this) }
    connect() { setImmediate(() => this.emit('ready')); return this }
    end() { this.ended = true }
    /** Default exec: answer at once and close (the HOME probe needs this). */
    exec(command: string, cb: ExecCallback) {
      if (this.execHook !== undefined) { this.execHook(command, cb); return this }
      if (FakeClient.refuseAll) { refuse(cb); return this }
      const channel = new FakeChannel()
      this.channels.push(channel)
      queueMicrotask(() => {
        cb(null, channel)
        channel.emit('data', Buffer.from('/home/root\n'))
        if (!(FakeClient.keepShellsOpen && command === 'bash -l')) channel.emit('close', 0)
      })
      return this
    }
  }

  /** ssh2's report of a server-side channel-open refusal. */
  function refuse(cb: ExecCallback): void {
    queueMicrotask(() => cb(Object.assign(new Error('(SSH) Channel open failure: open failed'), { reason: 1 })))
  }
  return { FakeClient, FakeChannel, refuse }
})

vi.mock('ssh2', () => ({ Client: fake.FakeClient }))

function newEngine(): SshEngine {
  fake.FakeClient.instances = []
  fake.FakeClient.refuseAll = false
  fake.FakeClient.keepShellsOpen = false
  const storeFile = join(tmpdir(), `dsh-remote-ide-overflow-${process.pid}-${Math.random()}.json`)
  const store = new HostStore(storeFile)
  store.upsert({ alias: 'dev', host: '10.0.0.1', user: 'root', auth: { kind: 'password', password: 'secret' } })
  return new SshEngine(store, { idleTimeoutMs: 20 })
}

/** Refuse every channel open on one connection (after it finished connecting). */
function refuseOn(client: fake.FakeClient): void {
  client.execHook = (_command, cb) => fake.refuse(cb)
}

describe('SshEngine: overflow connections on a refused channel open', () => {
  it('no refusal: exec and a shell session both use the single pooled connection', async () => {
    const engine = newEngine()
    const result = await engine.exec('dev', 'echo hi')
    expect(result.success).toBe(true)
    expect(result.exitCode).toBe(0)
    await engine.openShellSession('dev')
    expect(fake.FakeClient.instances).toHaveLength(1)
    expect(fake.FakeClient.instances[0]!.channels).toHaveLength(2)
    engine.dispose()
  })

  it('a refused channel open retries on a second connection of the same host', async () => {
    const engine = newEngine()
    await engine.connect('dev') // HOME probe through the default exec
    const primary = fake.FakeClient.instances[0]!
    refuseOn(primary)
    const openedOnPrimary = primary.channels.length

    const result = await engine.exec('dev', 'echo hi')
    expect(result.success).toBe(true)
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe('/home/root\n')
    expect(fake.FakeClient.instances).toHaveLength(2)
    const overflow = fake.FakeClient.instances[1]!
    expect(overflow.ended).toBe(false)
    expect(overflow.channels).toHaveLength(1)
    expect(primary.channels).toHaveLength(openedOnPrimary) // nothing opened on the refusing connection

    await engine.openShellSession('dev')
    expect(fake.FakeClient.instances).toHaveLength(2) // the overflow connection is reused
    expect(overflow.channels).toHaveLength(2)
    expect(primary.channels).toHaveLength(openedOnPrimary)
    engine.dispose()
    expect(overflow.ended).toBe(true)
    expect(primary.ended).toBe(true)
  })

  it('every connection refusing: the channel-open failure reaches the caller', async () => {
    const engine = newEngine()
    await engine.connect('dev')
    fake.FakeClient.refuseAll = true
    try {
      const result = await engine.exec('dev', 'echo hi')
      expect(result.success).toBe(false)
      expect(result.exitCode).toBeNull()
      expect(result.error?.startsWith('(SSH) Channel open failure')).toBe(true)
      expect(fake.FakeClient.instances).toHaveLength(3) // primary + two overflow attempts
      await expect(engine.openShellChannel('dev')).rejects.toThrow(/^\(SSH\) Channel open failure/)
      await expect(engine.openChannel('dev', 'echo hi')).rejects.toThrow(/^\(SSH\) Channel open failure/)
      expect(fake.FakeClient.instances).toHaveLength(3) // the two overflow records are reused
    } finally {
      fake.FakeClient.refuseAll = false
    }
    engine.dispose()
    expect(fake.FakeClient.instances.every(client => client.ended)).toBe(true)
  })

  it('a non-refusal exec error is not retried and no overflow connection is opened', async () => {
    const engine = newEngine()
    await engine.connect('dev')
    fake.FakeClient.instances[0]!.execHook = (_command, cb) => {
      queueMicrotask(() => cb(new Error('boom')))
    }
    const result = await engine.exec('dev', 'echo hi')
    expect(result.success).toBe(false)
    expect(result.error).toBe('boom')
    expect(fake.FakeClient.instances).toHaveLength(1)
    engine.dispose()
  })

  it('sweep drops an idle overflow connection and keeps the primary', async () => {
    const engine = newEngine()
    await engine.connect('dev')
    const primary = fake.FakeClient.instances[0]!
    refuseOn(primary)
    expect((await engine.exec('dev', 'echo hi')).success).toBe(true)
    const overflow = fake.FakeClient.instances[1]!
    const sweep = (engine as unknown as { sweep: () => void }).sweep.bind(engine)

    sweep() // still within idleTimeoutMs: nothing is dropped
    expect(overflow.ended).toBe(false)
    await new Promise(resolve => setTimeout(resolve, 40))
    sweep()
    expect(overflow.ended).toBe(true)
    expect(primary.ended).toBe(false) // the active workspace connection
    expect((engine as unknown as { overflow: Map<string, unknown[]> }).overflow.size).toBe(0)

    // the next refused open reconnects instead of reusing the dropped record
    expect((await engine.exec('dev', 'echo hi')).success).toBe(true)
    expect(fake.FakeClient.instances).toHaveLength(3)
    expect(fake.FakeClient.instances[2]!.ended).toBe(false)
    engine.dispose()
    expect(fake.FakeClient.instances[2]!.ended).toBe(true)
  })

  it('removeHost ends the overflow connections of that host', async () => {
    const engine = newEngine()
    await engine.connect('dev')
    refuseOn(fake.FakeClient.instances[0]!)
    expect((await engine.exec('dev', 'echo hi')).success).toBe(true)
    expect(fake.FakeClient.instances).toHaveLength(2)
    const overflow = fake.FakeClient.instances[1]!
    expect(overflow.ended).toBe(false)
    engine.removeHost('dev')
    expect(overflow.ended).toBe(true)
    expect((engine as unknown as { overflow: Map<string, unknown[]> }).overflow.size).toBe(0)
  })

  it('a live shell on an overflow connection survives the idle sweep until it closes', async () => {
    const engine = newEngine()
    fake.FakeClient.keepShellsOpen = true
    await engine.connect('dev')
    refuseOn(fake.FakeClient.instances[0]!)
    const shell = await engine.openShellSession('dev')
    expect(fake.FakeClient.instances).toHaveLength(2)
    const overflow = fake.FakeClient.instances[1]!
    const sweep = (engine as unknown as { sweep: () => void }).sweep.bind(engine)

    await new Promise(resolve => setTimeout(resolve, 40))
    sweep()
    expect(overflow.ended).toBe(false) // the shell channel keeps the record in flight

    await shell.dispose() // closes the channel
    await new Promise(resolve => setTimeout(resolve, 40))
    sweep()
    expect(overflow.ended).toBe(true)
    engine.dispose()
  })

  it('a refusal on the first overflow connection retries on the second', async () => {
    const engine = newEngine()
    await engine.connect('dev')
    refuseOn(fake.FakeClient.instances[0]!)
    expect((await engine.exec('dev', 'echo hi')).success).toBe(true)
    expect(fake.FakeClient.instances).toHaveLength(2)
    refuseOn(fake.FakeClient.instances[1]!)

    expect((await engine.exec('dev', 'echo hi')).success).toBe(true)
    expect(fake.FakeClient.instances).toHaveLength(3)
    const second = fake.FakeClient.instances[2]!
    expect(second.channels).toHaveLength(1)
    expect(second.ended).toBe(false)
    // the second overflow connection is reused afterwards
    expect((await engine.exec('dev', 'echo hi')).success).toBe(true)
    expect(fake.FakeClient.instances).toHaveLength(3)
    engine.dispose()
  })
})
