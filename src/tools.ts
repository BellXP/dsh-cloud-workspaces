/**
 * Remote-development agent tools: the model's hands on the connected Linux
 * server (ssh_list / ssh_exec / ssh_ls / ssh_read / ssh_write / ssh_workspace).
 * Registered globally by the host half; cloud-workspace sessions additionally
 * get same-name shadow tools (session-tools) routed by the session cwd.
 *
 * The tools consume the shared SshRuntime (ctx.ssh, host plane): one engine
 * serves the tools and the legacy preset-scoped adapters (fs-ssh /
 * subprocess-ssh), so a connection established by one is visible to the others.
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { JobRegistry } from '@deepseek-ai/dsh-jobs'
import type { ExecResult, RemoteDirEntry, SshHostSummary } from './protocol'
import type { SshRuntime } from './ssh-service'
import { jobOwnerOf, startRemoteJob, type JobExecLike } from './job-runner'
import { LISTENING_PORTS_COMMAND, parseListeningPorts } from './port-forward'
import type { PortForwardManager, PortForwardRecord } from './port-forward'
import { createPlaceholderDir, listPlaceholders } from './workspace'
import { jsonSafe } from './jsonsafe'

/** One text content block (the only render shape these tools emit). */
function text(value: string): ContentBlock[] {
  return [{ type: 'text', text: value }]
}

/** `dmtp-debug 127.0.0.1:6006 → http://127.0.0.1:6006`. */
function renderForward(forward: PortForwardRecord): string {
  return `${forward.alias} ${forward.remoteHost}:${forward.remotePort} → ${forward.url}  (id ${forward.id})`
}

/** Host row subset the output schema models (the engine reports more). */
type HostRow = Pick<SshHostSummary,
  'alias' | 'host' | 'port' | 'user' | 'auth' | 'keyReady' | 'proxyJump' | 'tags' | 'description' | 'environment'>

/** Host table render shared by list surfaces. */
function renderHosts(hosts: readonly HostRow[]): string {
  if (hosts.length === 0) return 'no hosts configured — run ssh_list and ask the user to add one in the panel, or add via ssh_config'
  const rows = hosts.map(host => [
    host.alias,
    host.host,
    String(host.port),
    host.user,
    host.auth,
    host.environment ?? '-',
    (host.tags.length > 0 ? host.tags.join(',') : '-'),
    host.description ?? '',
  ].join(' | '))
  return ['alias | host | port | user | auth | environment | tags | description', '--- | --- | --- | --- | --- | --- | --- | ---', ...rows].join('\n')
}

/** Render one exec result (mirrors the bash-tool exit-code convention). */
function renderExec(result: { success: boolean; exitCode?: number | null; timedOut: boolean; stdout: string; stderr: string; durationMs: number; error?: string }): string {
  const marker = result.timedOut
    ? '[timed out]'
    : `[exit code: ${result.exitCode ?? 'null'}]`
  const parts = [marker]
  if (result.stdout !== '') parts.push('stdout:\n' + result.stdout)
  if (result.stderr !== '') parts.push('stderr:\n' + result.stderr)
  if (result.error !== undefined) parts.push('error: ' + result.error)
  parts.push(`duration: ${result.durationMs} ms`)
  return parts.join('\n')
}

/** Render one directory listing (`l>d`: a symlink to a directory, `l>-`: to a file, `l>?`: dangling). */
function renderEntries(entries: RemoteDirEntry[]): string {
  if (entries.length === 0) return '(empty directory)'
  const kind = (e: RemoteDirEntry): string => {
    const target = e.type === 'dir' ? 'd' : e.type === 'file' ? '-' : '?'
    return e.symlink === true ? `l>${target}` : target
  }
  const rows = entries.map(e => [
    kind(e),
    String(e.size),
    e.name,
  ].join('\t'))
  return ['type\tsize\tname', ...rows].join('\n')
}

/** Resolve the target alias: explicit wins, else the active connection. */
function resolveAlias(runtime: SshRuntime, alias: string | undefined): string {
  const explicit = alias?.trim()
  if (explicit !== undefined && explicit !== '') return explicit
  const active = runtime.engine.status().alias
  if (active !== '') return active
  throw new Error('no alias given and no active connection — pick one from ssh_list')
}

/** The host-list tool. */
export function sshListTool(runtime: SshRuntime) {
  return defineTool({
    name: 'ssh_list',
    description: 'List configured SSH hosts (alias, host, user, auth, environment, tags, description). Use ssh_exec etc. with the alias. ' +
      'Triggers: SSH, remote server, server IP/hostname, connect/login, check server/status, deploy, upload/download, jump host.',
    parameters: {
      query: { type: 'string', description: 'Optional fuzzy match against alias, description, host, and tags.' },
      sync: { type: 'boolean', description: 'Re-read ~/.ssh/config on the DSH host first: new Host blocks are added, existing ssh-config-imported hosts are refreshed in place (port, user, IdentityFile, ProxyJump and the HTTP proxy from a ncat/nc/connect ProxyCommand follow the file). Manually added hosts are untouched.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          hosts: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                alias: { type: 'string', required: true },
                host: { type: 'string', required: true },
                port: { type: 'integer', required: true },
                user: { type: 'string', required: true },
                auth: { type: 'string', enum: ['key', 'password'], required: true },
                keyReady: { type: 'boolean', required: true },
                proxyJump: { type: 'array', items: { type: 'string' }, required: true },
                description: { type: 'string' },
                environment: { type: 'string' },
                tags: { type: 'array', items: { type: 'string' }, required: true },
              },
            },
          },
          total: { type: 'integer', required: true, description: 'All configured hosts count (before query filter).' },
        },
      },
      render: (args, value) => {
        if (value.hosts.length === 0) {
          const query = (args as { query?: string }).query?.trim() ?? ''
          if (value.total > 0 && query !== '') {
            return text(`no hosts match query "${query}" — call ssh_list without query to see all ${value.total} host(s)`)
          }
          return text('no hosts configured — ask the user to add one in the DSH settings panel (设置 → SSH 连接), or place an entry in ~/.ssh/config on the DSH host: ssh_list imports it automatically while the store is empty')
        }
        return text(renderHosts(value.hosts))
      },
    },
    async execute(args: { query?: string; sync?: boolean }) {
      // Explicit sync: ~/.ssh/config changed since the last import.
      if (args.sync === true && typeof runtime.importSshConfig === 'function') {
        try {
          runtime.importSshConfig(true)
        } catch {
          /* fall through to the listing */
        }
      }
      // Empty store + an ~/.ssh/config on the DSH host: import it once, so the
      // agent-facing flow works without the settings card — the empty-list hint
      // above promises exactly this. Imported entries carry translated proxy
      // settings (ncat/nc/connect HTTP proxies, ProxyJump), see store.ts.
      if (runtime.engine.list().length === 0 && typeof runtime.importSshConfig === 'function') {
        try {
          runtime.importSshConfig()
        } catch {
          /* leave the empty-list hint in place */
        }
      }
      // createdAt/updatedAt 对模型无价值且 output schema 未声明
      // （additionalProperties: false 会拒绝）——显式剥离。
      const hosts = runtime.engine.list(args.query).map((host) => ({
        alias: host.alias,
        host: host.host,
        port: host.port,
        user: host.user,
        auth: host.auth,
        keyReady: host.keyReady,
        proxyJump: host.proxyJump,
        description: host.description,
        environment: host.environment,
        tags: host.tags,
      }))
      return {
        hosts: jsonSafe(hosts),
        total: runtime.engine.list().length,
      }
    },
  })
}

/** Run a shell command on the remote server (foreground or background job). */
export function sshExecTool(runtime: SshRuntime, jobs: JobRegistry | undefined) {
  return defineTool({
    name: 'ssh_exec',
    description: 'Run a shell command on the remote Linux server over SSH and return stdout/stderr/exit code. ' +
      'This is the model\'s shell on the server: use it for building, installing toolchains (apt/npm/pip), running tests, ' +
      'inspecting processes, and any other server-side work. The server is Linux; POSIX shell syntax applies. ' +
      'For long-running commands (installs, builds, test suites) pass run_in_background:true — no timeout applies; ' +
      'poll with job_output / job_list and stop with job_kill. ' +
      'Triggers: run a command on the server, deploy, build, test on remote, install packages, check server state.',
    parameters: {
      command: { type: 'string', description: 'The shell command to run (POSIX sh).', required: true },
      alias: { type: 'string', description: 'Host alias from ssh_list. Defaults to the active connection.' },
      timeoutMs: { type: 'integer', description: 'Optional timeout in milliseconds (default 60000; ignored when run_in_background).' },
      run_in_background: { type: 'boolean', description: 'Start the command as a background job; no timeout applies. Poll with job_output / job_list, stop with job_kill.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          kind: { type: 'string', enum: ['foreground', 'background'], required: true },
          jobId: { type: 'string' },
          success: { type: 'boolean' },
          exitCode: { type: 'integer' },
          timedOut: { type: 'boolean' },
          stdout: { type: 'string' },
          stderr: { type: 'string' },
          durationMs: { type: 'integer' },
          error: { type: 'string' },
        },
      },
      render: (_args, value) => {
        const v = value as { kind?: string; jobId?: string }
        if (v.kind === 'background') return text(`started background job ${String(v.jobId)} — poll with job_output`)
        return text(renderExec(value as Parameters<typeof renderExec>[0]))
      },
    },
    async execute(args: { command: string; alias?: string; timeoutMs?: number; run_in_background?: boolean }, exec?: JobExecLike) {
      const alias = resolveAlias(runtime, args.alias)
      if (args.run_in_background === true) {
        // 后台无 cwd 参数（连接默认目录=远端 home）；owner = 归属会话 id。
        return jsonSafe(startRemoteJob({ engine: runtime.engine, jobs }, {
          hostId: alias,
          command: args.command,
          ...jobOwnerOf(exec),
        }))
      }
      const result = await runtime.engine.exec(alias, args.command, { timeoutMs: args.timeoutMs })
      // The output schema models exitCode as optional (undefined when the
      // channel died without one); the engine reports null for that case.
      // jsonSafe strips the undefined own-key — lossless-JSON validation
      // rejects explicit undefined values.
      return jsonSafe({ kind: 'foreground' as const, ...result, exitCode: result.exitCode ?? undefined })
    },
  })
}

/** List a remote directory. */
export function sshLsTool(runtime: SshRuntime) {
  return defineTool({
    name: 'ssh_ls',
    description: 'List a directory on the remote server (entries sorted: directories first, then files, alphabetically). ' +
      'Use before reading or writing files to locate paths. Triggers: browse the server, list remote directory, find files on the server.',
    parameters: {
      path: { type: 'string', description: 'Remote directory path, e.g. /home/user or /var/www.', required: true },
      alias: { type: 'string', description: 'Host alias from ssh_list. Defaults to the active connection.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', required: true },
          entries: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string', required: true },
                type: { type: 'string', enum: ['dir', 'file', 'other'], required: true },
                size: { type: 'integer', required: true },
                mtimeMs: { type: 'integer', required: true },
                // Raw stat mode (engine.ls always sets it); optional in the
                // shared entry type, so the schema keeps it optional too.
                mode: { type: 'integer' },
                // The entry is a symbolic link; type/size/mode already describe
                // what it points at.
                symlink: { type: 'boolean' },
              },
            },
          },
        },
      },
      render: (_args, value) => text(`${value.path}:\n${renderEntries(value.entries)}`),
    },
    async execute(args: { path: string; alias?: string }) {
      const alias = resolveAlias(runtime, args.alias)
      return jsonSafe({ path: args.path, entries: await runtime.engine.ls(alias, args.path) })
    },
  })
}

/** Read a remote file (text, capped at 2 MiB). */
export function sshReadTool(runtime: SshRuntime) {
  return defineTool({
    name: 'ssh_read',
    description: 'Read a text file on the remote server over SFTP and return its content (cap: 2 MiB; binary files are refused). ' +
      'Use to inspect server-side code, configs, and logs. Triggers: read a file on the server, view remote config, cat a remote file.',
    parameters: {
      path: { type: 'string', description: 'Remote file path.', required: true },
      alias: { type: 'string', description: 'Host alias from ssh_list. Defaults to the active connection.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', required: true },
          content: { type: 'string', required: true },
          truncated: { type: 'boolean', required: true },
          size: { type: 'integer', required: true },
          mtimeMs: { type: 'integer', required: true },
        },
      },
      render: (_args, value) => text(value.truncated
        ? `${value.path} (${value.size} bytes, truncated to 2 MiB):\n${value.content}`
        : `${value.path} (${value.size} bytes):\n${value.content}`),
    },
    async execute(args: { path: string; alias?: string }) {
      const alias = resolveAlias(runtime, args.alias)
      const file = await runtime.engine.readFile(alias, args.path)
      return jsonSafe({ path: args.path, ...file })
    },
  })
}

/** Write a remote file (text over SFTP). */
export function sshWriteTool(runtime: SshRuntime) {
  return defineTool({
    name: 'ssh_write',
    description: 'Write text content to a file on the remote server over SFTP (overwrites; missing parent directories are created automatically). ' +
      'Use for editing server-side code and configs. Triggers: edit a file on the server, save remote file, deploy a config.',
    parameters: {
      path: { type: 'string', description: 'Remote file path.', required: true },
      content: { type: 'string', description: 'Full file content to write.', required: true },
      alias: { type: 'string', description: 'Host alias from ssh_list. Defaults to the active connection.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', required: true },
          size: { type: 'integer', required: true },
          mtimeMs: { type: 'integer', required: true },
        },
      },
      render: (_args, value) => text(`wrote ${value.path} (${value.size} bytes)`),
    },
    async execute(args: { path: string; content: string; alias?: string }) {
      const alias = resolveAlias(runtime, args.alias)
      const stat = await runtime.engine.writeFile(alias, args.path, args.content)
      return jsonSafe({ path: args.path, ...stat })
    },
  })
}

/** Create or list placeholder workspaces (a remote dir mapped to a local dir). */
export function sshWorkspaceTool(runtime: SshRuntime) {
  return defineTool({
    name: 'ssh_workspace',
    description: 'Bind a remote directory as a DSH workspace: create a local placeholder directory (~/.dsh/remote/<host>/<encoded>) ' +
      'the user can pick in the "select workspace" dialog; sessions started there run entirely on that host and directory ' +
      '(file tools, search, editor and terminals all target it). Also lists existing placeholder workspaces. ' +
      'Triggers: use a server directory as workspace, work on /path/on/server, which workspace, set up remote workspace.',
    parameters: {
      action: { type: 'string', enum: ['create', 'register', 'list'], description: 'create = bind a remote dir (placeholder only); register = bind AND add it to the DSH workspace list so it shows in the sidebar; list = show existing bindings.', required: true },
      host: { type: 'string', description: 'Host alias from ssh_list (required for create/register).' },
      path: { type: 'string', description: 'Absolute remote directory path, e.g. /home/user/project (required for create/register).' },
      title: { type: 'string', description: 'Optional workspace title for register (default "<host> / <dirname>").' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: { type: 'string', required: true },
          localPath: { type: 'string' },
          host: { type: 'string' },
          remotePath: { type: 'string' },
          title: { type: 'string' },
          registered: { type: 'boolean' },
          workspaces: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                host: { type: 'string', required: true },
                remotePath: { type: 'string', required: true },
                localPath: { type: 'string', required: true },
              },
            },
          },
          hint: { type: 'string' },
        },
      },
      render: (_args, value) => {
        if (value.action === 'list') {
          if (value.workspaces === undefined || value.workspaces.length === 0) {
            return text('no placeholder workspaces yet — call create with a host and an absolute remote path')
          }
          return text(['host | remotePath | localPath', '--- | --- | ---',
            ...value.workspaces.map(w => `${w.host} | ${w.remotePath} | ${w.localPath}`)].join('\n'))
        }
        return text(`placeholder workspace ready:\n  host: ${value.host}\n  remote: ${value.remotePath}\n  local: ${value.localPath}\n${value.action === 'register' ? `  workspace list: ${value.registered ? `added as "${value.title}"` : 'NOT added (workspace registry unavailable) — pick the local path in "select workspace" instead'}\n` : ''}${value.hint ?? ''}`)
      },
    },
    async execute(args: { action: 'create' | 'register' | 'list'; host?: string; path?: string; title?: string }) {
      if (args.action === 'list') {
        const workspaces = await listPlaceholders()
        return jsonSafe({
          action: 'list' as const,
          workspaces: workspaces.map(w => ({ host: w.hostId, remotePath: w.remotePath, localPath: w.localPath })),
        })
      }
      const alias = resolveAlias(runtime, args.host)
      // Host must exist; connect eagerly so a typo fails here instead of at
      // the next session.
      await runtime.getConnectionFor(alias)
      const remotePath = args.path?.trim() ?? ''
      if (remotePath === '' || !remotePath.startsWith('/')) {
        throw new Error('path must be an absolute remote directory path (e.g. /home/user/project)')
      }
      const created = await createPlaceholderDir({ hostId: alias, remotePath })
      const base = {
        localPath: created.localPath,
        host: created.hostId,
        remotePath: created.remotePath,
        hint: 'In the DSH UI use "select workspace" on this local path (or start a new session with it) — the session will run on the remote directory.',
      }
      if (args.action === 'register') {
        const dirname = remotePath.split('/').filter(Boolean).pop() || 'root'
        const title = args.title?.trim() || `${alias} / ${dirname}`
        const registered = typeof runtime.registerWorkspace === 'function'
          ? await runtime.registerWorkspace(created.localPath, title)
          : false
        return jsonSafe({ action: 'register' as const, ...base, title, registered })
      }
      return jsonSafe({ action: 'create' as const, ...base })
    },
  })
}

/** Forward a service on the remote server to a loopback port on the DSH machine (SSH `-L`). */
export function sshPortForwardTool(runtime: SshRuntime, forwards: PortForwardManager) {
  const forwardSchema = {
    type: 'object',
    additionalProperties: false,
    properties: {
      id: { type: 'string', required: true },
      seq: { type: 'integer', required: true, description: 'Announcement order; changes whenever the forward is (re)announced.' },
      alias: { type: 'string', required: true },
      remoteHost: { type: 'string', required: true },
      remotePort: { type: 'integer', required: true },
      localPort: { type: 'integer', required: true },
      url: { type: 'string', required: true, description: 'Loopback URL on the DSH machine (what the user opens).' },
      open: { type: 'boolean', required: true, description: 'The page loads this URL in the right-sidebar Browser tab.' },
      createdAt: { type: 'integer', required: true },
      connections: { type: 'integer', required: true },
      lastError: { type: 'string', description: 'Most recent channel failure; absent while the forward serves cleanly.' },
    },
  } as const
  return defineTool({
    name: 'ssh_port_forward',
    description: 'Forward a TCP service listening on the remote server to http://127.0.0.1:<port> on the DSH machine ' +
      '(SSH local port forwarding, like `ssh -L`): the service becomes reachable from the user\'s browser and from the ' +
      'right-sidebar Browser tab. open = create (and, unless openInSidebar=false, load its URL in the sidebar Browser); ' +
      'list = show forwards; close = stop one by id; ports = list the TCP ports the server is listening on right now (with process names), to find the port a service took. Forwards live until closed or the Host restarts. ' +
      'Typical: TensorBoard (6006), Jupyter (8888), a dev server. Start the service yourself with ssh_exec (run_in_background:true) first. ' +
      'Triggers: tensorboard, jupyter, open/show/preview a web page or port from the server, port forward, tunnel.',
    parameters: {
      action: { type: 'string', enum: ['open', 'list', 'close', 'ports'], description: 'open = forward a remote port; list = show forwards; close = stop one (needs id); ports = list ports the server listens on.', required: true },
      remotePort: { type: 'integer', description: 'Port the service listens on, as seen from the server (open).' },
      remoteHost: { type: 'string', description: 'Host the service listens on, as seen from the server. Default 127.0.0.1 (a service on the node itself).' },
      localPort: { type: 'integer', description: 'Loopback port on the DSH machine. Default: the same number, or any free port when that one is taken.' },
      openInSidebar: { type: 'boolean', description: 'Also load the forwarded URL in the right-sidebar Browser tab (default true).' },
      id: { type: 'string', description: 'Forward id from open/list (close).' },
      alias: { type: 'string', description: 'Host alias from ssh_list. Defaults to the active connection.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: { type: 'string', enum: ['open', 'list', 'close', 'ports'], required: true },
          ports: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                port: { type: 'integer', required: true },
                addresses: { type: 'array', items: { type: 'string' }, required: true },
                connectHost: { type: 'string', required: true, description: 'remoteHost to pass to open for this port.' },
                process: { type: 'string' },
              },
            },
          },
          forward: forwardSchema,
          forwards: { type: 'array', items: forwardSchema },
          closed: { type: 'boolean', description: 'close: whether the id matched a forward.' },
        },
      },
      render: (_args, value) => {
        if (value.action === 'ports') {
          if (value.ports === undefined || value.ports.length === 0) return text('no listening TCP ports reported (the server has no ss/netstat, or nothing is listening)')
          return text(['port | bound to | process', '--- | --- | ---',
            ...value.ports.map(p => `${p.port} | ${p.addresses.join(', ')} | ${p.process ?? '-'}`)].join('\n'))
        }
        if (value.action === 'list') {
          if (value.forwards === undefined || value.forwards.length === 0) return text('no port forwards — call open with a remotePort')
          return text(['id | alias | remote → local url | connections', '--- | --- | --- | ---',
            ...value.forwards.map(f => `${f.id} | ${renderForward(f)} | ${f.connections}${f.lastError === undefined ? '' : `  [error: ${f.lastError}]`}`)].join('\n'))
        }
        if (value.action === 'close') {
          return text(value.closed === true ? `port forward ${String((_args as { id?: string }).id)} closed` : `no port forward with id ${String((_args as { id?: string }).id)}`)
        }
        const forward = value.forward
        if (forward === undefined) return text('port forward was not created')
        return text([
          `port forward ready: ${renderForward(forward)}`,
          forward.open
            ? `opening ${forward.url} in the right-sidebar Browser tab. Tell the user it is ready there; if the tab does not appear, they can open the right sidebar "+" → 浏览器 and enter ${forward.url} (or open it in a system browser).`
            : `open ${forward.url} in a browser (right sidebar "+" → 浏览器, or a system browser).`,
        ].join('\n'))
      },
    },
    async execute(args: { action: 'open' | 'list' | 'close' | 'ports'; remotePort?: number; remoteHost?: string; localPort?: number; openInSidebar?: boolean; id?: string; alias?: string }) {
      if (args.action === 'list') {
        return jsonSafe({ action: 'list' as const, forwards: forwards.list() })
      }
      if (args.action === 'ports') {
        const alias = resolveAlias(runtime, args.alias)
        const result = await runtime.engine.execUtility(alias, LISTENING_PORTS_COMMAND, 20_000)
        return jsonSafe({ action: 'ports' as const, ports: parseListeningPorts(result.stdout) })
      }
      if (args.action === 'close') {
        const id = args.id?.trim() ?? ''
        if (id === '') throw new Error('id is required to close a port forward (see list)')
        return jsonSafe({ action: 'close' as const, closed: forwards.close(id) })
      }
      const alias = resolveAlias(runtime, args.alias)
      const remotePort = args.remotePort
      if (remotePort === undefined) throw new Error('remotePort is required to open a port forward')
      const forward = await forwards.open({
        alias,
        remoteHost: args.remoteHost === undefined || args.remoteHost.trim() === '' ? '127.0.0.1' : args.remoteHost,
        remotePort,
        localPort: args.localPort,
        open: args.openInSidebar !== false,
      })
      return jsonSafe({ action: 'open' as const, forward })
    },
  })
}
