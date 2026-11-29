/**
 * SSH local port forwarding without a child process: a loopback TCP listener
 * per forward whose every socket is piped into a `direct-tcpip` channel on the
 * engine's pooled connection (`SshEngine.forwardOut`). The equivalent of
 * `ssh -L 127.0.0.1:<local>:<remoteHost>:<remotePort> <alias>`, owned by the
 * Host: forwards live and die with it, and survive connection drops because
 * each socket opens its own channel through `ensureConnection`.
 *
 * Use: a service listening on the remote node's loopback (TensorBoard, a dev
 * server, Jupyter) becomes `http://127.0.0.1:<localPort>` on the DSH machine,
 * which the web GUI's right-sidebar Browser tab can load.
 */

import * as net from 'node:net'
import type { Duplex } from 'node:stream'

/** What a consumer needs to open channels; the engine satisfies it. */
export interface ForwardOutSource {
  forwardOut(alias: string, host: string, port: number): Promise<Duplex>
}

/** Requested forward. */
export interface PortForwardSpec {
  readonly alias: string
  /** Target as seen from the remote host (a service on the node itself: 127.0.0.1). */
  readonly remoteHost: string
  readonly remotePort: number
  /** Loopback port on the DSH machine; omitted = same number as remotePort, else any free port. */
  readonly localPort?: number
  /** Announce the forward to the page so it opens in the sidebar Browser. */
  readonly open?: boolean
}

/** Wire view of one forward. */
export interface PortForwardRecord {
  readonly id: string
  readonly seq: number
  readonly alias: string
  readonly remoteHost: string
  readonly remotePort: number
  readonly localPort: number
  readonly url: string
  /** Open in the page's sidebar Browser when announced. */
  readonly open: boolean
  readonly createdAt: number
  /** Live sockets since open. */
  readonly connections: number
  /** Most recent channel/listener failure, for a listener that accepted but could not serve. */
  readonly lastError?: string
}

/** The owner's copy: fields move as the forward serves. */
type Mutable<T> = { -readonly [K in keyof T]: T[K] }


interface Listener {
  readonly record: Mutable<PortForwardRecord>
  readonly server: net.Server
  readonly sockets: Set<net.Socket>
}

export interface AwaitOptions {
  /** Resolve as soon as a forward with a greater seq exists; negative = report the cursor only. */
  readonly afterSeq: number
  /** Hold the call this long when nothing newer exists (ms). */
  readonly timeoutMs: number
}

/** `ss -ltnp` on the server (process names for the caller's own processes), with fallbacks. */
export const LISTENING_PORTS_COMMAND = 'ss -ltnpH 2>/dev/null || ss -ltn 2>/dev/null || netstat -ltnp 2>/dev/null || true'

/** A TCP port the remote host listens on, as `ss -ltn` reports it. */
export interface ListeningPort {
  readonly port: number
  /** Addresses it is bound to (`*`/`0.0.0.0`/`[::]` = every interface). */
  readonly addresses: string[]
  /** Where on that host a forward should connect: loopback when the port is reachable there. */
  readonly connectHost: string
  /** Process name from `ss -ltnp` (only for the caller's own processes). */
  readonly process?: string
}

/**
 * Parse `ss -ltnp` / `ss -ltn` output into one row per port, lowest port first.
 * Lines that are not LISTEN rows (a login banner, headers, netstat) are ignored.
 */
export function parseListeningPorts(stdout: string): ListeningPort[] {
  const byPort = new Map<number, { addresses: string[]; process?: string }>()
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim()
    if (!/^LISTEN\b/i.test(line)) continue
    const fields = line.split(/\s+/)
    const local = fields[3]
    const match = local === undefined ? undefined : /^(.*):(\d+)$/.exec(local)
    if (match === null || match === undefined) continue
    const port = Number(match[2])
    const address = match[1] === '*' ? '0.0.0.0' : match[1]
    const entry = byPort.get(port) ?? { addresses: [] }
    if (!entry.addresses.includes(address)) entry.addresses.push(address)
    const process = /users:\(\("([^"]+)"/.exec(line)?.[1]
    if (process !== undefined && entry.process === undefined) entry.process = process
    byPort.set(port, entry)
  }
  return [...byPort.entries()].sort(([a], [b]) => a - b).map(([port, entry]) => {
    const everywhere = entry.addresses.some((address) => address === '0.0.0.0' || address === '[::]')
    const loopback = entry.addresses.find((address) => address === '127.0.0.1' || address === '[::1]')
    return {
      port,
      addresses: entry.addresses,
      connectHost: everywhere || loopback !== undefined ? '127.0.0.1' : entry.addresses[0],
      ...(entry.process === undefined ? {} : { process: entry.process }),
    }
  })
}

function parsePort(value: unknown, label: string): number {
  const port = typeof value === 'number' ? value : Number(value)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${label} must be an integer in 1..65535`)
  }
  return port
}

function parseHost(value: unknown): string {
  const host = typeof value === 'string' ? value.trim() : ''
  if (host === '' || /\s/.test(host)) throw new Error('remoteHost must be a host name or IP as seen from the server')
  return host
}

export class PortForwardManager {
  private readonly listeners = new Map<string, Listener>()
  private seq = 0
  private readonly waiters = new Set<() => void>()

  constructor(
    private readonly source: ForwardOutSource,
    private readonly hostExists: (alias: string) => boolean = () => true,
  ) {}

  /** All forwards, oldest first. */
  list(): PortForwardRecord[] {
    return [...this.listeners.values()].map((listener) => ({ ...listener.record }))
  }

  get(id: string): PortForwardRecord | undefined {
    const listener = this.listeners.get(id)
    return listener === undefined ? undefined : { ...listener.record }
  }

  /**
   * Open a forward. The same (alias, remoteHost, remotePort) is one forward:
   * asking again returns the existing one (upgrading `open`), so repeated
   * calls never pile up listeners.
   */
  async open(spec: PortForwardSpec): Promise<PortForwardRecord> {
    const alias = spec.alias.trim()
    const remoteHost = parseHost(spec.remoteHost)
    const remotePort = parsePort(spec.remotePort, 'remotePort')
    if (alias === '') throw new Error('host is required')
    if (!this.hostExists(alias)) throw new Error(`host not found: ${alias}`)
    // 0 = any free port; omitted = the remote port number, else any free port.
    const explicitLocal = spec.localPort === undefined ? undefined
      : spec.localPort === 0 ? 0
        : parsePort(spec.localPort, 'localPort')

    const existing = this.findByTarget(alias, remoteHost, remotePort)
    if (existing !== undefined) {
      if (spec.open === true) existing.record.open = true
      existing.record.seq = ++this.seq
      this.notify()
      return { ...existing.record }
    }

    const record: Mutable<PortForwardRecord> = {
      id: `pf-${++this.seq}`,
      seq: this.seq,
      alias,
      remoteHost,
      remotePort,
      localPort: 0,
      url: '',
      open: spec.open === true,
      createdAt: Date.now(),
      connections: 0,
    }
    const server = net.createServer()
    const listener: Listener = { record, server, sockets: new Set() }
    // A listener error after open (rare: resource exhaustion) must stay
    // observable instead of crashing the Host.
    server.on('error', (error) => { record.lastError = error.message })
    try {
      await listen(server, explicitLocal ?? remotePort, explicitLocal === undefined)
    } catch (error) {
      throw new Error(`cannot listen on 127.0.0.1: ${error instanceof Error ? error.message : String(error)}`)
    }
    // A fallback after EADDRINUSE is a clean outcome: drop that probe's error.
    delete record.lastError
    record.localPort = (server.address() as net.AddressInfo).port
    record.url = `http://127.0.0.1:${record.localPort}`
    server.on('connection', (socket) => this.serve(listener, socket))
    this.listeners.set(record.id, listener)
    this.notify()
    return { ...record }
  }

  /** Close one forward; false when its id is unknown. */
  close(id: string): boolean {
    const listener = this.listeners.get(id)
    if (listener === undefined) return false
    this.listeners.delete(id)
    this.teardown(listener)
    return true
  }

  /** Close every forward (plugin unload). */
  dispose(): void {
    for (const listener of this.listeners.values()) this.teardown(listener)
    this.listeners.clear()
    this.notify()
  }

  /**
   * Long poll for the page: forwards with seq greater than `afterSeq`, or the
   * call holds until one appears or `timeoutMs` passes. A negative `afterSeq`
   * returns at once with nothing but the current cursor, so a freshly loaded
   * page does not reopen forwards announced before it.
   */
  async awaitAnnounced(options: AwaitOptions): Promise<{ forwards: PortForwardRecord[]; cursor: number }> {
    const cursor = this.seq
    if (options.afterSeq < 0) return { forwards: [], cursor }
    const newer = () => this.list().filter((forward) => forward.seq > options.afterSeq)
    const pending = newer()
    if (pending.length > 0) return { forwards: pending, cursor }
    await new Promise<void>((resolve) => {
      // notify() clears the set before running waiters; a timeout removes its own.
      let waiter: () => void
      const timer = setTimeout(() => {
        this.waiters.delete(waiter)
        resolve()
      }, Math.max(0, options.timeoutMs))
      waiter = () => {
        clearTimeout(timer)
        resolve()
      }
      this.waiters.add(waiter)
    })
    return { forwards: newer(), cursor: this.seq }
  }

  // ------------------------------------------------------------- internal

  private findByTarget(alias: string, remoteHost: string, remotePort: number): Listener | undefined {
    for (const listener of this.listeners.values()) {
      const { record } = listener
      if (record.alias === alias && record.remoteHost === remoteHost && record.remotePort === remotePort) return listener
    }
    return undefined
  }

  private serve(listener: Listener, socket: net.Socket): void {
    listener.sockets.add(socket)
    let upstream: Duplex | undefined
    // Errors on an idle client socket have no consumer until the channel
    // opens; keep them from becoming unhandled 'error' events.
    socket.on('error', () => {})
    socket.on('close', () => {
      listener.sockets.delete(socket)
      upstream?.destroy()
    })
    this.source.forwardOut(listener.record.alias, listener.record.remoteHost, listener.record.remotePort).then(
      (stream) => {
        upstream = stream
        if (socket.destroyed) {
          stream.destroy()
          return
        }
        listener.record.connections += 1
        stream.on('error', (error) => {
          listener.record.lastError = error.message
          socket.destroy()
        })
        stream.pipe(socket)
        socket.pipe(stream)
      },
      (error: unknown) => {
        listener.record.lastError = error instanceof Error ? error.message : String(error)
        socket.destroy()
      },
    )
  }

  private teardown(listener: Listener): void {
    for (const socket of listener.sockets) socket.destroy()
    listener.sockets.clear()
    listener.server.close()
  }

  private notify(): void {
    const waiters = [...this.waiters]
    this.waiters.clear()
    for (const waiter of waiters) waiter()
  }
}

/** Bind to loopback only. A preferred port falls back to an ephemeral one when `fallback` allows. */
function listen(server: net.Server, port: number, fallback: boolean): Promise<void> {
  return new Promise((resolve, reject) => {
    const attempt = (candidate: number, allowFallback: boolean): void => {
      const onError = (error: NodeJS.ErrnoException): void => {
        server.off('listening', onListening)
        if (allowFallback && error.code === 'EADDRINUSE') {
          attempt(0, false)
          return
        }
        reject(error)
      }
      const onListening = (): void => {
        server.off('error', onError)
        resolve()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(candidate, '127.0.0.1')
    }
    attempt(port, fallback)
  })
}
