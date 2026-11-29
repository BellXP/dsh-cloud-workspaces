/**
 * SSH 端口转发（无子进程 `-L`）：回环监听器 + 每 socket 一条 direct-tcpip 通道。
 * 用真实回环 echo 服务冒充「服务器上的服务」，forwardOut 桩直接 net.connect 过去，
 * 端到端验证字节双向流通、连接计数、关停与长轮询唤醒。
 */

import * as net from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { LISTENING_PORTS_COMMAND, parseListeningPorts, PortForwardManager } from '../src/port-forward'

describe('parseListeningPorts（ss -ltnp 输出）', () => {
  // 真机 dmtp-debug 的形状：登录 banner、IPv4/IPv6/通配地址、带与不带进程名。
  const sample = [
    'Using user ma-user',
    'State  Recv-Q Send-Q Local Address:Port  Peer Address:Port Process',
    'LISTEN 0      128    127.0.0.1:9627      0.0.0.0:*',
    'LISTEN 0      5      [::]:8888           [::]:*      users:(("jupyter-lab",pid=456,fd=7))',
    'LISTEN 0      128    0.0.0.0:8888        0.0.0.0:*',
    'LISTEN 0      128    *:6040              *:*          users:(("python3",pid=12,fd=3),("python3",pid=12,fd=4))',
    'LISTEN 0      128    172.16.39.228:2222  0.0.0.0:*    users:(("sshd",pid=1,fd=3))',
    '',
  ].join('\r\n')

  it('按端口聚合地址、取首个进程名、端口升序；非 LISTEN 行忽略', () => {
    expect(parseListeningPorts(sample)).toEqual([
      { port: 2222, addresses: ['172.16.39.228'], connectHost: '172.16.39.228', process: 'sshd' },
      { port: 6040, addresses: ['0.0.0.0'], connectHost: '127.0.0.1', process: 'python3' },
      { port: 8888, addresses: ['[::]', '0.0.0.0'], connectHost: '127.0.0.1', process: 'jupyter-lab' },
      { port: 9627, addresses: ['127.0.0.1'], connectHost: '127.0.0.1' },
    ])
  })

  it('空输出 / 无 ss 的主机 → 空列表', () => {
    expect(parseListeningPorts('')).toEqual([])
    expect(parseListeningPorts('bash: ss: command not found')).toEqual([])
    expect(parseListeningPorts('LISTEN 0 128 127.0.0.1:6006 0.0.0.0:* users:(("tensorboard",pid=9,fd=5))')).toEqual([
      { port: 6006, addresses: ['127.0.0.1'], connectHost: '127.0.0.1', process: 'tensorboard' },
    ])
    expect(LISTENING_PORTS_COMMAND).toContain('ss -ltnp')
  })
})

/** 回环 echo 服务（冒充远端 127.0.0.1:port 上的服务）。 */
async function startEcho(): Promise<{ port: number; close: () => void }> {
  const sockets = new Set<net.Socket>()
  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.pipe(socket)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    port: (server.address() as net.AddressInfo).port,
    close: () => { for (const socket of sockets) socket.destroy(); server.close() },
  }
}

/** 一次回环请求/响应。 */
function exchange(port: number, payload: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => socket.write(payload))
    let received = ''
    socket.on('data', (chunk) => {
      received += chunk.toString()
      if (received === payload) { socket.end(); resolve(received) }
    })
    socket.on('error', reject)
  })
}

const managers: PortForwardManager[] = []
type ForwardOut = (alias: string, host: string, port: number) => Promise<import('node:stream').Duplex>
function managerWith(forwardOut: ForwardOut, hostExists = () => true) {
  const manager = new PortForwardManager({ forwardOut }, hostExists)
  managers.push(manager)
  return manager
}
afterEach(() => { for (const manager of managers.splice(0)) manager.dispose() })

describe('PortForwardManager', () => {
  it('转发真实字节：本地端口 → remoteHost:remotePort，双向流通并计数', async () => {
    const echo = await startEcho()
    try {
      const calls: Array<[string, string, number]> = []
      const manager = managerWith(async (alias, host, port) => {
        calls.push([alias, host, port])
        return net.connect(port, host)
      })
      const record = await manager.open({ alias: 'node', remoteHost: '127.0.0.1', remotePort: echo.port, open: true })
      // echo 自己占着 remotePort，所以这里必然回退到空闲端口（见下一个用例的默认端口号断言）
      expect(record.localPort).toBeGreaterThan(0)
      expect(record.localPort).not.toBe(echo.port)
      expect(record.url).toBe(`http://127.0.0.1:${record.localPort}`)
      expect(await exchange(record.localPort, 'hello tensorboard')).toBe('hello tensorboard')
      expect(await exchange(record.localPort, 'second')).toBe('second')
      expect(calls).toEqual([['node', '127.0.0.1', echo.port], ['node', '127.0.0.1', echo.port]])
      expect(manager.get(record.id)?.connections).toBe(2)
      expect(Object.hasOwn(manager.get(record.id)!, 'lastError')).toBe(false)
    } finally {
      echo.close()
    }
  })

  it('同一目标重复 open 复用一个转发并重新宣告；不同目标各建一个', async () => {
    const manager = managerWith(async () => { throw new Error('unused') })
    const first = await manager.open({ alias: 'node', remoteHost: '127.0.0.1', remotePort: 6006 })
    expect(first.open).toBe(false)
    const again = await manager.open({ alias: 'node', remoteHost: '127.0.0.1', remotePort: 6006, open: true })
    expect(again.id).toBe(first.id)
    expect(again.open).toBe(true)
    expect(again.seq).toBeGreaterThan(first.seq)
    const other = await manager.open({ alias: 'node', remoteHost: '127.0.0.1', remotePort: 8888 })
    expect(other.id).not.toBe(first.id)
    expect(manager.list().map(f => f.remotePort)).toEqual([6006, 8888])
  })

  it('默认沿用远端端口号（空闲时）；被占且未显式指定时回退到任意空闲端口；显式指定被占则报错', async () => {
    // 先探一个当前空闲的端口号
    const probe = net.createServer()
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
    const free = (probe.address() as net.AddressInfo).port
    await new Promise<void>((resolve) => probe.close(() => resolve()))
    const manager = managerWith(async () => { throw new Error('unused') })
    const kept = await manager.open({ alias: 'node', remoteHost: '127.0.0.1', remotePort: free })
    expect(kept.localPort).toBe(free)
    manager.close(kept.id)

    const echo = await startEcho()
    try {
      const fallback = await manager.open({ alias: 'node', remoteHost: '127.0.0.1', remotePort: echo.port })
      expect(fallback.localPort).not.toBe(echo.port)
      expect(fallback.localPort).toBeGreaterThan(0)
      await expect(manager.open({ alias: 'node', remoteHost: '127.0.0.1', remotePort: 1, localPort: echo.port }))
        .rejects.toThrow('cannot listen on 127.0.0.1')
    } finally {
      echo.close()
    }
  })

  it('通道被拒：socket 被关闭、lastError 记录原因、监听器继续服务', async () => {
    let refuse = true
    const manager = managerWith(async () => {
      if (refuse) throw new Error('port forwarding was refused')
      const { PassThrough } = await import('node:stream')
      return new PassThrough()
    })
    const record = await manager.open({ alias: 'node', remoteHost: '127.0.0.1', remotePort: 6006 })
    await expect(exchange(record.localPort, 'x')).rejects.toBeInstanceOf(Error)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(manager.get(record.id)?.lastError).toBe('port forwarding was refused')
    expect(manager.get(record.id)?.connections).toBe(0)
    refuse = false
    expect(manager.list()).toHaveLength(1)
  })

  it('参数校验：未知主机 / 非法端口 / 空主机名', async () => {
    const manager = managerWith(async () => { throw new Error('unused') }, (alias) => alias === 'node')
    await expect(manager.open({ alias: 'ghost', remoteHost: '127.0.0.1', remotePort: 6006 })).rejects.toThrow('host not found: ghost')
    await expect(manager.open({ alias: 'node', remoteHost: '127.0.0.1', remotePort: 70000 })).rejects.toThrow('remotePort must be')
    await expect(manager.open({ alias: 'node', remoteHost: '  ', remotePort: 6006 })).rejects.toThrow('remoteHost must be')
    await expect(manager.open({ alias: 'node', remoteHost: 'a b', remotePort: 6006 })).rejects.toThrow('remoteHost must be')
    expect(manager.list()).toEqual([])
  })

  it('close 关闭监听器与在途 socket；dispose 关闭全部', async () => {
    const manager = managerWith(async (_alias, host, port) => net.connect(port, host))
    const echo = await startEcho()
    try {
      const a = await manager.open({ alias: 'node', remoteHost: '127.0.0.1', remotePort: 6006 })
      const b = await manager.open({ alias: 'node', remoteHost: '127.0.0.1', remotePort: 8888, localPort: 0 })
      // forwardOut 桩连到 echo，socket 保持打开
      const held = net.connect(a.localPort, '127.0.0.1')
      await new Promise((resolve) => held.on('connect', resolve))
      expect(manager.close(a.id)).toBe(true)
      expect(manager.close(a.id)).toBe(false)
      expect(manager.list().map(f => f.id)).toEqual([b.id])
      manager.dispose()
      expect(manager.list()).toEqual([])
    } finally {
      echo.close()
    }
  })

  it('长轮询：负游标立即返回；无新转发时挂起到超时；新转发立即唤醒', async () => {
    const manager = managerWith(async () => { throw new Error('unused') })
    expect(await manager.awaitAnnounced({ afterSeq: -1, timeoutMs: 1000 })).toEqual({ forwards: [], cursor: 0 })

    const started = Date.now()
    const idle = await manager.awaitAnnounced({ afterSeq: 0, timeoutMs: 60 })
    expect(idle.forwards).toEqual([])
    expect(Date.now() - started).toBeGreaterThanOrEqual(50)

    const waiting = manager.awaitAnnounced({ afterSeq: 0, timeoutMs: 5000 })
    const opened = await manager.open({ alias: 'node', remoteHost: '127.0.0.1', remotePort: 6006, open: true })
    const woken = Date.now() - started
    const result = await waiting
    expect(result.forwards.map(f => f.id)).toEqual([opened.id])
    expect(woken).toBeLessThan(3000)
    // 超时后再无重复投递
    expect((await manager.awaitAnnounced({ afterSeq: result.cursor, timeoutMs: 10 })).forwards).toEqual([])
  })
})
