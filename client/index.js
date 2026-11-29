/**
 * dsh-remote-ide — client half: SSH 主机设置卡片（设置页 → 「SSH 连接」）。
 *
 * 官方 client 插件形态（window.__ModuleLoader__.load({id, factory(require)})，
 * factory 自包含，require 只解析 web 模块映射：react 等；**不使用 JSX**——
 * web 端 ModuleLoader 直接执行 bundle，JSX 需自行转 createElement）。
 * - 注册 settings.section slot（id 'ssh-hosts'）——DSH 设置页的自定义区块；
 * - 主机 CRUD / 测试连接 / 远端目录浏览 / 占位工作区创建全部经 Typert
 *   remote（ctx.remote.ssh-remote.<method>，host 半 SshRemoteService 实现）；
 * - 工作区选择器填充官方 ui-workspace 的三个 directory-flow 洞（0.2.2 起含
 *   workspace.picker Factory 洞），本机目录选择经 ctx.uiWorkspace.pickDirectory；
 * - 样式只用 --dsw-alias-* design token，不引入额外 UI 库。
 *
 * 与 src/typert.ts 的端点参数名（wire）必须一一对应：
 *   listHosts() / saveHost(id, patch) / deleteHost(id) /
 *   testConnection(hostId, cfg) / listRemoteDir(hostId, path) /
 *   mkdirRemote(hostId, path) / removeRemote(hostId, path) /
 *   createPlaceholder(hostId, remotePath) / listPlaceholders()
 */
window.__ModuleLoader__.load({
  id: 'dsh-cloud-workspaces', // must equal the package name (loader contract)
  factory(require) {
    const React = require('react')
    const { useState, useEffect, useCallback, useRef } = React
    const h = React.createElement

    // ------------------------------------------------------------ typert

    const REMOTE_PACKAGE = 'dsh-remote-ide' // typert descriptor prefix — protocol constant, keep in sync with src/typert.ts
    const REMOTE_NAMESPACE = 'ssh-remote'

    // 0.1.7 typert 客户端契约：
    //  - 参数/uplink/context 必须是 strict codec（gateway requireStrictInputs）；
    //    strict codec 需要 typeSymbol + create() 工厂（registry validateCodec），
    //    typeSymbol 按 `<package>#<schemaName>` 解析到 contribution.schemas。
    //  - 结果 codec 不作 strict 要求，src-json 即可（值原样回传）。
    // 这里全部用透传 schema（~standard.validate 原样放行）：真实校验在 host
    // 半的 service 里（与 host contribution 的 SRC_JSON 对齐）。
    const PASSTHROUGH_SCHEMA = {
      '~standard': { version: 1, vendor: 'schemastery', validate: (value) => ({ value }) },
    }
    function paramCodec(name) {
      return { mode: 'strict', typeSymbol: REMOTE_PACKAGE + '#' + name, create: () => PASSTHROUGH_SCHEMA }
    }
    function desc(method, params, resultType) {
      return {
        id: REMOTE_PACKAGE + '#' + REMOTE_NAMESPACE + '/' + method,
        service: REMOTE_NAMESPACE,
        namespace: REMOTE_NAMESPACE,
        method,
        invocation: { kind: 'direct' },
        parameters: params.map((name) => ({
          name, wire: name, source: 'json',
          codec: paramCodec(name),
        })),
        result: { mode: 'src-json' },
      }
    }
    const PARAM_NAMES = ['id', 'patch', 'hostId', 'cfg', 'path', 'remotePath', 'update', 'remotePort', 'remoteHost', 'localPort', 'open', 'afterSeq']
    const CLIENT_TYPERT_REMOTE = {
      package: REMOTE_PACKAGE,
      schemas: PARAM_NAMES.map((name) => ({ name, create: () => PASSTHROUGH_SCHEMA })),
      descriptors: [
        desc('listHosts', [], 'ListHostsResult'),
        desc('saveHost', ['id', 'patch'], 'SaveHostResult'),
        desc('deleteHost', ['id'], 'DeleteHostResult'),
        desc('testConnection', ['hostId', 'cfg'], 'TestConnectionResult'),
        desc('listRemoteDir', ['hostId', 'path'], 'ListRemoteDirResult'),
        desc('mkdirRemote', ['hostId', 'path'], 'MkdirRemoteResult'),
        desc('removeRemote', ['hostId', 'path'], 'RemoveRemoteResult'),
        desc('createPlaceholder', ['hostId', 'remotePath'], 'CreatePlaceholderResult'),
        desc('listPlaceholders', [], 'ListPlaceholdersResult'),
        desc('importHosts', ['update'], 'ImportHostsResult'),
        desc('refreshLoginEnv', ['hostId'], 'RefreshLoginEnvResult'),
        // 端口转发（ssh_port_forward 工具共用同一张表）
        desc('listPortForwards', [], 'ListPortForwardsResult'),
        desc('openPortForward', ['hostId', 'remotePort', 'remoteHost', 'localPort', 'open'], 'OpenPortForwardResult'),
        desc('closePortForward', ['id'], 'ClosePortForwardResult'),
        desc('awaitPortForwardOpen', ['afterSeq'], 'AwaitPortForwardOpenResult'),
        desc('listRemotePorts', ['hostId'], 'ListRemotePortsResult'),
      ],
    }

    function unwrap(res, fallback) {
      if (res && typeof res === 'object' && res.ok === true) return res.value
      return fallback
    }
    function resError(res, fallback) {
      const e = res && typeof res === 'object' ? res.error : null
      return (e && typeof e === 'object' && typeof e.message === 'string' && e.message) || fallback
    }
    /** typert 调用超时保护：宿主侧挂起时给出可见错误，而不是无限转圈（卡退观感）。 */
    function withTimeout(promise, ms, label) {
      const guarded = Promise.resolve(promise)
      guarded.catch(() => {}) // 落败方的 rejection 不作为 unhandled 抛出
      let timer
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(label + ' 超时（请检查服务器是否可达）')), ms)
      })
      return Promise.race([guarded, timeout]).finally(() => clearTimeout(timer))
    }

    /**
     * 由显示名/主机派生唯一 id：同名主机此前会撞上同一 id 互相覆盖
     * （用户数据静默丢失）。已存在时追加数字后缀。
     */
    function slugId(base) {
      const slug = String(base || 'host').replace(/[^A-Za-z0-9._-]/g, '-').replace(/^[-.]+|[-.]+$/g, '') || 'host'
      const existing = store.getSnapshot().hosts
      if (!existing[slug]) return slug
      let n = 2
      while (existing[slug + '-' + n]) n += 1
      return slug + '-' + n
    }

    // ------------------------------------------------- 占位路径美化（标签）
    // 占位 cwd 形如 <home>\.dsh\remote\<hostId>\<base64url(remotePath)>；侧栏
    // 文件树头部与文档预览头的 PathLabel、工作区列表的 basename 回退会把它
    // 原样摆上界面（又长又不可读）。以下两件事都是**纯装饰性**的，不动任何
    // 路由键：
    //  ① MutationObserver 把 PathLabel 文本改写为 hostId:/远端/路径 —— 支持
    //     编码段下的嵌套尾巴（文件预览头是 <占位根>\g15.sh 形态，v0.7.1）；
    //  ② 工作区 title 仍是自动派生 basename 时，经官方 workspaces.rename
    //     起个可读名（用户手动改过名的不碰，每个工作区只做一次）。
    const PLACEHOLDER_PATH_RE = /[\/\\]\.dsh[\/\\]remote[\/\\]([^\/\\]+)[\/\\]([A-Za-z0-9_-]{4,})((?:[\/\\][^\/\\]+)*)[\/\\]?$/

    function decodeBase64Url(segment) {
      const b64 = segment.replace(/-/g, '+').replace(/_/g, '/')
      const pad = (4 - (b64.length % 4)) % 4
      const binary = atob(b64 + '='.repeat(pad))
      const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0))
      return new TextDecoder().decode(bytes)
    }

    /**
     * 占位符形状的本地路径 → 可读标签信息；不是占位路径（或解码不出合法
     * POSIX 绝对路径）返回 null。支持编码段下的嵌套尾巴（目录/文件），tail
     * 的分隔符统一为 "/"（文件预览头是 <占位根>\sub\g15.sh 形态）。纯函数，
     * host/client/测试三处共用语义。
     */
    function placeholderLabelFor(path) {
      if (typeof path !== 'string') return null
      const match = PLACEHOLDER_PATH_RE.exec(path)
      if (match === null) return null
      let remotePath
      try { remotePath = decodeBase64Url(match[2]) } catch { return null }
      if (!remotePath.startsWith('/') || remotePath.indexOf('\0') !== -1) return null
      const tail = match[3] === ''
        ? ''
        : match[3].split(/[\/\\]+/).filter(Boolean).join('/')
      if (tail !== '') remotePath = remotePath + '/' + tail
      const cut = remotePath.lastIndexOf('/')
      const name = remotePath.slice(cut + 1)
      return {
        hostId: match[1],
        remotePath,
        directory: match[1] + ':' + remotePath.slice(0, cut + 1),
        name,
        title: match[1] + ' · ' + name,
      }
    }

    /**
     * ① PathLabel 文本改写：官方 PathLabel 是纯展示组件（pathPartsOf →
     * 弱化目录 + 强调文件名 + title 悬停），无插槽无钩子；唯一稳妥的注入
     * 点是 DOM 层——观察 span[data-path-label]，title 呈占位形状时把两个
     * 内层 span 改写为 hostId:目录 / 远端名。React 重渲会重置文本，观察
     * 器随之重写（幂等：已是自己写的内容则跳过）。
     */
    function startPrettyPathLabels() {
      if (typeof MutationObserver === 'undefined' || !document.body) return () => {}
      const rewrite = (el) => {
        if (el.textContent === el.__dcwText) return // 已是本插件写的内容
        const pretty = placeholderLabelFor(el.getAttribute('title') || '')
        if (pretty === null) return
        el.__dcwText = pretty.directory + pretty.name
        el.setAttribute('title', pretty.directory + pretty.name)
        const spans = el.querySelectorAll(':scope > span > span')
        if (spans.length >= 2) {
          spans[0].textContent = pretty.directory
          spans[1].textContent = pretty.name
        } else if (spans.length === 1) {
          spans[0].textContent = pretty.directory + pretty.name
        }
      }
      const sweep = () => {
        for (const el of document.querySelectorAll('span[data-path-label]')) rewrite(el)
        ensureTerminalQuoteButtons()
      }
      sweep()
      const observer = new MutationObserver(() => sweep())
      observer.observe(document.body, { childList: true, subtree: true, characterData: true })
      return () => observer.disconnect()
    }

    /** 终端浮钮标记属性（去重用）。 */
    const TERMINAL_QUOTE_BTN = 'data-dcw-quote-btn'

    /** 按钮文案闪现（非 React 元素的轻量反馈）。 */
    function flashButtonLabel(btn, message) {
      const previous = btn.textContent
      btn.textContent = message
      setTimeout(() => { btn.textContent = previous }, 1500)
    }

    /**
     * 终端浮钮「引用到对话」：xterm 的选区在 canvas 内部、无 DOM 选中可读，
     * 且终端包没有动作插槽——往 .xterm（position:relative）注入一枚小浮钮，
     * 点击读取**剪贴板**（用户先在终端选中并复制：Ctrl+Shift+C / 右键复制，
     * 覆盖一切复制路径），作为带出处的终端输出引用块加入主会话草稿。
     */
    function ensureTerminalQuoteButtons() {
      if (typeof document === 'undefined' || document.body === null || activeCtx === null) return
      for (const term of document.querySelectorAll('.xterm')) {
        if (term.querySelector(`[${TERMINAL_QUOTE_BTN}]`) !== null) continue
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.textContent = '引用到对话'
        btn.setAttribute(TERMINAL_QUOTE_BTN, '')
        btn.title = '把剪贴板内容作为终端输出引用加入对话（先在终端选中并复制：Ctrl+Shift+C 或右键复制）'
        Object.assign(btn.style, {
          position: 'absolute', top: '6px', right: '14px', zIndex: '30',
          padding: '2px 10px', borderRadius: '8px', cursor: 'pointer',
          fontSize: '11px', lineHeight: '18px',
          border: '1px solid var(--dsw-alias-border-l2, rgba(0,0,0,0.12))',
          background: 'color-mix(in srgb, var(--dsw-alias-bg-base, #fff) 85%, transparent)',
          color: 'var(--dsw-alias-label-secondary, #6e6e73)', opacity: '0.6',
        })
        btn.addEventListener('mouseenter', () => { btn.style.opacity = '1' })
        btn.addEventListener('mouseleave', () => { btn.style.opacity = '0.6' })
        btn.addEventListener('click', async () => {
          let text = ''
          try { text = String(await navigator.clipboard.readText() || '') } catch { text = '' }
          const block = quoteBlockFor('终端', text.trim())
          if (block === null) { flashButtonLabel(btn, '剪贴板为空'); return }
          if (!insertDraftText(activeCtx, block)) flashButtonLabel(btn, '未找到活动会话')
          else flashButtonLabel(btn, '已加入对话 ✓')
        })
        term.appendChild(btn)
      }
    }

    /** 主会话 cwd（@ 相对路径基准；失败返回 undefined）。 */
    const mainCwdOf = () => {
      try {
        const row = mainSessionRow(activeCtx.get('sessions'))
        return row === undefined ? undefined : row.cwd
      } catch { return undefined }
    }

    /**
     * 预览头动作（官方 sidebar.right.tab.document.actions 插槽，props 带
     * absolutePath）：「@ 引用此文件」插工作区相对路径（composer 扫描自动
     * 渲染成 chip）；「引用选中段」抓 window.getSelection 做围栏引用块。
     */
    function DocumentQuoteActions({ absolutePath }) {
      const [flash, setFlash] = useState('')
      useEffect(() => {
        if (flash === '') return
        const timer = setTimeout(() => setFlash(''), 1600)
        return () => clearTimeout(timer)
      }, [flash])
      if (typeof absolutePath !== 'string' || absolutePath === '') return null
      const name = absolutePath.split(/[\/\\]/).pop()
      const insert = (payload, emptyHint) => {
        if (payload === null) { setFlash(emptyHint); return }
        setFlash(insertDraftText(activeCtx, payload) ? '已加入对话 ✓' : '未找到活动会话')
      }
      return h('span', { className: 'dri-quote-actions' },
        flash === '' ? null : h('span', { className: 'dri-quote-flash' }, flash),
        h('button', {
          className: 'dri-btn dri-btn-mini', type: 'button',
          title: `把 ${name} 作为 @ 文件引用加入对话输入框`,
          onClick: () => insert(relativeReferenceFor(mainCwdOf(), absolutePath), '路径无效'),
        }, '@ 引用此文件'),
        h('button', {
          className: 'dri-btn dri-btn-mini', type: 'button',
          title: '把预览中选中的文本作为引用块加入对话（先拖选一段）',
          onClick: () => {
            const selection = typeof window.getSelection === 'function'
              ? String(window.getSelection().toString()) : ''
            insert(quoteBlockFor(name, selection), '先选中一段文本')
          },
        }, '引用选中段'))
    }

    /**
     * ② 工作区自动起名：官方列表行的显示优先级是 title ?? basename(cwd)。
     * 占位工作区创建时官方只拿到本地路径，basename 是 base64url 段——对它
     * 自动 rename 为「主机 · 远端名」。仅当 title 缺省/等于该 basename 时
     * 执行（用户自定义名绝不覆盖），且每个 workspaceId 只做一次（localStorage
     * 记账；rename 失败也不重试）。
     */
    function startAutoWorkspaceTitles(ctx) {
      let workspaces
      try { workspaces = ctx.get('workspaces') } catch { return undefined }
      if (!workspaces || typeof workspaces.rename !== 'function'
        || !workspaces.list || typeof workspaces.list.getSnapshot !== 'function') return undefined
      const STORAGE_KEY = 'dsh.cloudWorkspaces.autoTitled'
      let done = new Set()
      try { done = new Set(JSON.parse(window.localStorage.getItem(STORAGE_KEY) || '[]')) } catch { done = new Set() }
      const applyTitles = () => {
        let snap
        try { snap = workspaces.list.getSnapshot() } catch { return }
        for (const item of (snap && snap.items) || []) {
          if (!item || item.workspaceId === undefined || done.has(item.workspaceId)) continue
          const pretty = placeholderLabelFor(item.path || '')
          if (pretty === null) continue
          const base = String(item.path || '').split(/[\/\\]/).pop()
          if (item.title !== undefined && item.title !== '' && item.title !== base) continue // 用户自定义过
          done.add(item.workspaceId)
          try { window.localStorage.setItem(STORAGE_KEY, JSON.stringify([...done])) } catch { /* 仅内存去重 */ }
          Promise.resolve(workspaces.rename(item.workspaceId, pretty.title))
            .catch((error) => console.error('[dsh-remote-ide] workspace auto-title failed:', error))
        }
      }
      applyTitles()
      const unsubscribe = workspaces.list.subscribe(() => applyTitles())
      return () => { if (typeof unsubscribe === 'function') unsubscribe() }
    }

    // ------------------------------------------------- 快捷加内容到对话
    // 官方 composer 的会话寻址面：sessions.scope(id).get('conversation')
    // .input.for(actx) → shell（insertText/setDraft/notify/focus，均在
    // ui-conversation 内部）。主会话 = retainedBy.mainView > 0 的行（与官方
    // workspace UI 同款判定）。插入用纯文本追加（span=草稿末尾 + draftRev
    // CAS），@path 文本会被 composer 的扫描自动渲染成 chip。

    /** 主会话行（无主视图会话返回 undefined）。 */
    function mainSessionRow(sessions) {
      const byId = sessions && sessions.list && sessions.list.getSnapshot
        ? sessions.list.getSnapshot().byId : undefined
      const rows = Object.values(byId || {})
      return rows.find((row) => row && ((row.retainedBy && row.retainedBy.mainView) ?? 0) > 0)
    }

    /**
     * 把文本追加到主会话 composer 草稿末尾（不动已有内容/chip），成功后
     * 焦点交还输入框。返回是否成功（失败仅 console 留痕，绝不抛出）。
     */
    function insertDraftText(ctx, text) {
      try {
        const sessions = ctx.get('sessions')
        const row = mainSessionRow(sessions)
        if (!sessions || !row) {
          console.warn('[dsh-remote-ide] quote-to-conversation: no main session')
          return false
        }
        const actx = sessions.scope(row.id)
        const conversation = actx === undefined ? undefined : actx.get('conversation')
        const input = conversation === undefined ? undefined : conversation.input
        if (input === undefined || typeof input.for !== 'function') {
          console.warn('[dsh-remote-ide] quote-to-conversation: conversation input unavailable')
          return false
        }
        const shell = input.for(actx)
        if (shell === undefined || typeof shell.insertText !== 'function') return false
        const snapshot = shell.snapshot
        const draft = (snapshot && typeof snapshot.draft === 'string') ? snapshot.draft : ''
        const at = draft.length
        const prefix = draft === '' || draft.endsWith('\n') ? '' : '\n'
        const payload = prefix + text
        let ok = false
        try {
          ok = shell.insertText(payload, { start: at, end: at, draftRev: snapshot.draftRev }) === true
        } catch { ok = false }
        if (!ok && typeof shell.setDraft === 'function') {
          // rev 竞态兜底：整草稿重设（可能拍平已有 chip，仅极端时序发生）。
          shell.setDraft(draft + payload)
          ok = true
        }
        if (ok && typeof shell.focus === 'function') shell.focus()
        return ok
      } catch (error) {
        console.error('[dsh-remote-ide] quote-to-conversation failed:', error)
        return false
      }
    }

    /** 纯 POSIX 风格 relative（不依赖 node:path；盘符大小写不敏感）。 */
    function posixRelative(from, to) {
      if (from === to) return ''
      const a = from.split('/').filter((s) => s !== '')
      const b = to.split('/').filter((s) => s !== '')
      const same = (x, y) => x.toLowerCase() === y.toLowerCase()
      let i = 0
      while (i < a.length && i < b.length && same(a[i], b[i])) i += 1
      if (i === 0 && /^[a-z]:$/i.test(a[0] ?? '') && !same(a[0], b[0] ?? '')) return null
      const up = a.length - i
      return (up > 0 ? Array(up).fill('..') : []).concat(b.slice(i)).join('/')
    }

    /** 绝对路径 → @ 引用文本：cwd 内取相对（正斜杠），否则远端可读形态。 */
    function relativeReferenceFor(cwd, absolutePath) {
      if (typeof absolutePath !== 'string' || absolutePath === '') return null
      if (typeof cwd === 'string' && cwd !== '') {
        const rel = posixRelative(cwd.replace(/\\/g, '/'), absolutePath.replace(/\\/g, '/'))
        if (rel !== null && rel !== '' && !rel.startsWith('../')) return '@' + rel + ' '
      }
      const pretty = placeholderLabelFor(absolutePath)
      return '@' + (pretty !== null ? pretty.remotePath : absolutePath.replace(/\\/g, '/')) + ' '
    }

    /** 选中文本 → 带出处的围栏引用块（超长截断；空文本返回 null）。 */
    const QUOTE_MAX_CHARS = 4000
    function quoteBlockFor(source, text) {
      const body = String(text ?? '').replace(/\s+$/, '')
      if (body === '') return null
      const clipped = body.length > QUOTE_MAX_CHARS
        ? body.slice(0, QUOTE_MAX_CHARS) + `\n…（已截断，原文 ${body.length} 字符）` : body
      const langMatch = /\.(ts|tsx|js|jsx|py|sh|bash|zsh|json|ya?ml|toml|md|c|h|cpp|rs|go|java|sql)$/i.exec(source)
      const lang = langMatch === null ? '' : langMatch[1].toLowerCase()
      return `引用 \`${source}\`：\n\`\`\`${lang}\n${clipped}\n\`\`\`\n`
    }

    // --------------------------------------------------------------- store

    function createStore() {
      let snap = {
        status: 'loading', // loading | ready | error
        hosts: {}, // id → redacted host
        secrets: {}, // id → password set flag
        error: null,
        placeholders: [],
      }
      const subs = new Set()
      return {
        getSnapshot: () => snap,
        subscribe(fn) { subs.add(fn); return () => { subs.delete(fn) } },
        set(patch) { snap = { ...snap, ...patch }; for (const fn of subs) fn() },
      }
    }
    const store = createStore()

    // ---------------------------------------------------------------- css

    const CSS = `
      .dri-section { padding: 4px 6px 24px; color: var(--dsw-alias-label-primary, #1d1d1f); }
      .dri-section h2 { font-size: 20px; margin: 0 0 6px; font-weight: 700; letter-spacing: -0.01em; }
      .dri-intro { margin: 0 0 20px; font-size: 13px; color: var(--dsw-alias-label-secondary, #6e6e73); line-height: 1.6; }
      .dri-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 16px; }
      .dri-error { color: var(--dsw-alias-state-error-primary, #d70015); font-size: 13px; margin: 0 0 12px; }
      .dri-empty { border: 1.5px dashed var(--dsw-alias-border-l2, #d2d2d7); border-radius: 16px; padding: 40px 20px;
        text-align: center; color: var(--dsw-alias-label-tertiary, #86868b); font-size: 13px; line-height: 1.7; }
      .dri-cards { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 10px; }
      .dri-card { border: 1px solid var(--dsw-alias-border-l1, rgba(0,0,0,0.07)); border-radius: 16px; padding: 14px 16px;
        background: color-mix(in srgb, var(--dsw-alias-bg-layer-1, #fff) 88%, transparent);
        box-shadow: 0 1px 3px rgba(0,0,0,0.04), 0 6px 20px rgba(0,0,0,0.04);
        transition: transform 0.15s ease, box-shadow 0.15s ease; }
      .dri-card:hover { transform: translateY(-1px); box-shadow: 0 2px 6px rgba(0,0,0,0.05), 0 10px 28px rgba(0,0,0,0.07); }
      .dri-cardHead { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
      .dri-cardTitle { font-size: 14px; font-weight: 600; letter-spacing: -0.005em; }
      .dri-cardSub { font-size: 12px; color: var(--dsw-alias-label-tertiary, #86868b); margin-top: 3px; font-family: var(--dsw-font-family, ui-monospace, SFMono-Regular, monospace); }
      .dri-pill { display: inline-flex; align-items: center; gap: 5px; font-size: 11px; padding: 2px 10px; border-radius: 999px;
        background: color-mix(in srgb, var(--dsw-alias-label-secondary, #6e6e73) 8%, transparent);
        color: var(--dsw-alias-label-secondary, #6e6e73); font-weight: 500; }
      .dri-pill::before { content: ''; width: 6px; height: 6px; border-radius: 50%;
        background: currentColor; opacity: 0.6; }
      .dri-pill-ok { background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #1d9d6e) 12%, transparent);
        color: var(--dsw-alias-state-success-primary, #1d9d6e); }
      .dri-actions { display: flex; gap: 8px; align-items: center; }
      .dri-btn { font-size: 12px; padding: 5px 14px; border-radius: 10px; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,0.12));
        background: color-mix(in srgb, var(--dsw-alias-bg-base, #fff) 92%, transparent); color: var(--dsw-alias-label-primary, #1d1d1f);
        cursor: pointer; font-weight: 500; transition: background 0.15s ease, transform 0.1s ease; }
      .dri-btn:hover { background: var(--dsw-alias-interactive-bg-hover, #f5f5f7); }
      .dri-btn:active { transform: scale(0.97); }
      .dri-btn-primary { background: var(--dsw-alias-button-primary-fill, #0071e3); border-color: transparent;
        color: var(--dsw-alias-label-primary-foreground, #fff); box-shadow: 0 1px 2px rgba(0,0,0,0.15); }
      .dri-btn-primary:hover { background: var(--dsw-alias-button-primary-hover, #0077ed); }
      .dri-btn-danger { color: var(--dsw-alias-state-error-primary, #d70015); border-color: transparent; background: transparent; }
      .dri-btn-danger:hover { background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #d70015) 8%, transparent); }
      .dri-btn:disabled { opacity: 0.5; cursor: default; transform: none; }
      .dri-testResult { margin-top: 12px; font-size: 12px; padding: 9px 12px; border-radius: 12px; display: flex;
        justify-content: space-between; align-items: center; gap: 8px; }
      .dri-testOk { background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #1d9d6e) 10%, transparent);
        color: var(--dsw-alias-state-success-primary, #1d9d6e); }
      .dri-testFail { background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #d70015) 9%, transparent);
        color: var(--dsw-alias-state-error-primary, #d70015); }
      .dri-close { border: none; background: transparent; cursor: pointer; color: inherit; font-size: 14px; padding: 2px 4px;
        border-radius: 6px; opacity: 0.7; }
      .dri-close:hover { opacity: 1; background: rgba(0,0,0,0.05); }
      .dri-form { display: flex; flex-direction: column; gap: 14px; margin-top: 16px;
        border: 1px solid var(--dsw-alias-border-l1, rgba(0,0,0,0.07)); border-radius: 16px; padding: 18px;
        background: color-mix(in srgb, var(--dsw-alias-bg-layer-1, #fff) 88%, transparent);
        box-shadow: 0 6px 20px rgba(0,0,0,0.04); }
      .dri-field { display: flex; flex-direction: column; gap: 5px; }
      .dri-field label { font-size: 12px; color: var(--dsw-alias-label-secondary, #6e6e73); font-weight: 500; }
      .dri-field input, .dri-field select { font-size: 13px; padding: 8px 12px; border-radius: 10px;
        border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,0.12));
        background: var(--dsw-alias-bg-base, #fff); color: var(--dsw-alias-label-primary, #1d1d1f);
        transition: border-color 0.15s ease, box-shadow 0.15s ease; outline: none; }
      .dri-field input:focus, .dri-field select:focus { border-color: var(--dsw-alias-brand-primary, #0071e3);
        box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-brand-primary, #0071e3) 18%, transparent); }
      .dri-pwWrap { position: relative; display: flex; align-items: center; }
      .dri-pwWrap input { width: 100%; padding-right: 34px; }
      .dri-eye { position: absolute; right: 6px; display: inline-flex; align-items: center; justify-content: center;
        width: 24px; height: 24px; border: none; background: transparent; cursor: pointer; border-radius: 6px;
        color: var(--dsw-alias-label-tertiary, #86868b); padding: 0; transition: color 0.15s ease, background 0.15s ease; }
      .dri-eye:hover { color: var(--dsw-alias-label-primary, #1d1d1f); background: var(--dsw-alias-interactive-bg-hover, #f5f5f7); }
      .dri-field .dri-hint { font-size: 11px; color: var(--dsw-alias-label-tertiary, #86868b); }
      .dri-formActions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 4px; }
      .dri-grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
      .dri-dirBrowser { margin-top: 16px; border: 1px solid var(--dsw-alias-border-l1, rgba(0,0,0,0.07)); border-radius: 16px; padding: 18px;
        background: color-mix(in srgb, var(--dsw-alias-bg-layer-1, #fff) 88%, transparent);
        box-shadow: 0 6px 20px rgba(0,0,0,0.04); }
      .dri-dirPath { font-family: var(--dsw-font-family, ui-monospace, monospace); font-size: 12px; color: var(--dsw-alias-label-secondary, #6e6e73);
        margin: 10px 0; word-break: break-all; }
      .dri-dirList { max-height: 240px; overflow: auto; border: 1px solid var(--dsw-alias-border-l1, rgba(0,0,0,0.06)); border-radius: 12px;
        padding: 4px; }
      .dri-dirRow { display: flex; justify-content: space-between; align-items: center; padding: 7px 10px; font-size: 13px;
        border-radius: 8px; cursor: pointer; transition: background 0.12s ease; }
      .dri-dirRow:hover { background: var(--dsw-alias-interactive-bg-hover, #f5f5f7); }
      .dri-dirRow .dri-dirSize { color: var(--dsw-alias-label-tertiary, #999); font-size: 12px; }
      .dri-dirIcon { display: inline-flex; align-items: center; justify-content: center; width: 20px; margin-right: 6px;
        color: var(--dsw-alias-label-tertiary, #86868b); font-size: 12px; }
      .dri-dirDel { border: none; background: transparent; color: var(--dsw-alias-label-tertiary, #86868b); cursor: pointer;
        font-size: 14px; padding: 0 4px; border-radius: 6px; opacity: 0; transition: opacity 0.12s ease, color 0.12s ease, background 0.12s ease; }
      .dri-dirRow:hover .dri-dirDel { opacity: 1; }
      .dri-dirDel:hover { color: var(--dsw-alias-state-error-primary, #d70015); background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #d70015) 8%, transparent); }
      .dri-newDir { font-size: 13px; padding: 6px 12px; border-radius: 10px; flex: 1;
        border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,0.12)); background: var(--dsw-alias-bg-base, #fff);
        color: var(--dsw-alias-label-primary, #1d1d1f); outline: none; transition: border-color 0.15s ease, box-shadow 0.15s ease; }
      .dri-newDir:focus { border-color: var(--dsw-alias-brand-primary, #0071e3);
        box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-brand-primary, #0071e3) 18%, transparent); }
      .dri-dirActions { margin-top: 12px; display: flex; align-items: center; gap: 10px; }
      .dri-created { margin-top: 12px; font-size: 12px; padding: 10px 12px; border-radius: 12px;
        background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #1d9d6e) 10%, transparent);
        color: var(--dsw-alias-state-success-primary, #1d9d6e); word-break: break-all; line-height: 1.7; }
      .dri-wsRow { font-size: 12px; padding: 6px 0; border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(0,0,0,0.05)); }
      .dri-wsRow code { font-family: var(--dsw-font-family, ui-monospace, monospace); }
      .dri-code { font-family: var(--dsw-font-family, ui-monospace, monospace); }
      .dri-hint { font-size: 12px; color: var(--dsw-alias-label-tertiary, #86868b); }
      .dri-subtitle { font-size: 14px; font-weight: 600; margin: 28px 0 4px; letter-spacing: -0.005em; }
      .dri-pickerOverlay { position: fixed; inset: 0; z-index: 1000; display: flex; align-items: center; justify-content: center;
        background: rgba(0,0,0,0.35); backdrop-filter: blur(2px); }
      .dri-picker { width: min(520px, calc(100vw - 48px)); max-height: min(560px, calc(100vh - 64px)); overflow: auto;
        border-radius: 24px; padding: 20px 22px 16px; color: var(--dsw-alias-label-primary, #1d1d1f);
        background: color-mix(in srgb, var(--dsw-alias-bg-layer-1, #fff) 92%, transparent);
        box-shadow: 0 2px 8px rgba(0,0,0,0.08), 0 24px 60px rgba(0,0,0,0.22); }
      .dri-pickerHead { display: flex; align-items: center; justify-content: space-between; margin-bottom: 12px; }
      .dri-tabs { display: flex; gap: 8px; }
      .dri-pickerBody { display: flex; flex-direction: column; gap: 4px; }
      .dri-pickLocal { font-size: 14px; padding: 12px 18px; border-radius: 14px; align-self: flex-start; }
      .dri-pickerFoot { margin-top: 10px; padding-top: 10px; border-top: 1px solid var(--dsw-alias-border-l1, rgba(0,0,0,0.05)); }
      .dri-quote-actions { display: inline-flex; align-items: center; gap: 6px; margin-left: 8px; }
      .dri-quote-flash { font-size: 11px; color: var(--dsw-alias-state-success-primary, #1d9d6e); }
      .dri-btn-mini { font-size: 11px; padding: 3px 10px; border-radius: 8px; }
    `

    // ---------------------------------------------------------- component

    /** 主机行：名称/地址/认证 + 测试/预热/编辑/删除。 */
    function HostRow({ host, hasSecret, onTest, onWarmup, onEdit, onDelete }) {
      const [testing, setTesting] = useState(false)
      const [warming, setWarming] = useState(false)
      const [result, setResult] = useState(null) // { ok, message } | null
      const run = useCallback(async () => {
        setTesting(true); setResult(null)
        try {
          const res = await onTest()
          const value = unwrap(res, null)
          setResult(value && value.ok
            ? { ok: true, message: '连接成功（' + value.latencyMs + 'ms）' }
            : { ok: false, message: (value && value.error) || resError(res, '连接失败') })
        } catch (error) {
          setResult({ ok: false, message: String((error && error.message) || error) })
        }
        setTesting(false)
      }, [onTest])
      const warmup = useCallback(async () => {
        setWarming(true); setResult(null)
        try {
          const res = await onWarmup()
          const value = unwrap(res, null)
          setResult(value && value.remotePath
            ? { ok: true, message: '终端环境已预热（' + value.varCount + ' 个变量）——下次打开终端 ~1 秒' }
            : { ok: false, message: resError(res, '预热失败') })
        } catch (error) {
          setResult({ ok: false, message: String((error && error.message) || error) })
        }
        setWarming(false)
      }, [onWarmup])
      const authLabel = host.authType === 'password' ? (hasSecret ? '密码已保存' : '密码') : '密钥'
      const children = [
        h('div', { className: 'dri-cardHead' },
          h('div', null,
            h('div', { className: 'dri-cardTitle' }, host.name || host.id),
            h('div', { className: 'dri-cardSub' }, host.user + '@' + host.host + ':' + host.port)),
          h('div', { className: 'dri-actions' },
            h('span', { className: 'dri-pill' }, authLabel),
            h('button', { className: 'dri-btn', disabled: testing || warming, onClick: run }, testing ? '测试中…' : '测试'),
            h('button', { className: 'dri-btn', disabled: testing || warming, title: '捕获登录环境快照（慢启动主机只需一次，之后终端秒开）', onClick: warmup }, warming ? '预热中…' : '预热终端环境'),
            h('button', { className: 'dri-btn', onClick: onEdit }, '编辑'),
            h('button', { className: 'dri-btn dri-btn-danger', onClick: onDelete }, '删除'))),
      ]
      if (result) {
        children.push(h('div', { className: 'dri-testResult ' + (result.ok ? 'dri-testOk' : 'dri-testFail') },
          h('span', null, result.message),
          h('button', { className: 'dri-close', onClick: () => setResult(null), 'aria-label': '关闭' }, '×')))
      }
      return h('li', { className: 'dri-card' }, ...children)
    }

    /** 主机表单（添加/编辑）。 */
    function HostForm({ initial, onCancel, onSave }) {
      const [form, setForm] = useState(initial || {
        name: '', host: '', port: '22', user: '', authType: 'key', privateKeyPath: '', password: '',
        proxyEnabled: false, proxyHost: '', proxyPort: '8080', proxyUsername: '', proxyPassword: '',
      })
      const [error, setError] = useState(null)
      const [showPw, setShowPw] = useState(false)
      const set = (key) => (e) => setForm({ ...form, [key]: e.target.value })
      const submit = () => {
        if (!form.host.trim()) { setError('主机名/IP 必填'); return }
        if (!form.user.trim()) { setError('登录用户必填'); return }
        const port = Number.parseInt(form.port, 10)
        if (!Number.isInteger(port) || port < 1 || port > 65535) { setError('端口须为 1–65535'); return }
        if (form.authType === 'key' && !form.privateKeyPath.trim()) {
          setError('请填写私钥路径，或改用密码认证'); return
        }
        let httpProxy
        if (form.proxyEnabled) {
          const proxyPort = Number.parseInt(form.proxyPort, 10)
          if (!form.proxyHost.trim()) { setError('启用代理时代理地址必填'); return }
          if (!Number.isInteger(proxyPort) || proxyPort < 1 || proxyPort > 65535) { setError('代理端口须为 1–65535'); return }
          httpProxy = {
            host: form.proxyHost.trim(),
            port: proxyPort,
            username: form.proxyUsername.trim() || undefined,
            password: form.proxyPassword || undefined,
          }
        } else if (initial && initial.proxyEnabled) {
          httpProxy = null // 取消勾选 = 显式清除已存代理
        }
        onSave({
          name: form.name.trim() || undefined,
          host: form.host.trim(),
          port,
          user: form.user.trim(),
          authType: form.authType,
          privateKeyPath: form.authType === 'key' ? form.privateKeyPath.trim() : undefined,
          password: form.authType === 'password' ? form.password : undefined,
          httpProxy,
        })
      }
      // 小眼睛：显示/隐藏密码（纯 SVG，无 emoji）。
      const eyeIcon = h('svg', {
        width: 15, height: 15, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
      }, showPw
        ? h('g', null,
            h('path', { d: 'M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94' }),
            h('path', { d: 'M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19' }),
            h('line', { x1: 1, y1: 1, x2: 23, y2: 23 }))
        : h('g', null,
            h('path', { d: 'M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8Z' }),
            h('circle', { cx: 12, cy: 12, r: 3 })))
      const passwordInput = h('div', { className: 'dri-pwWrap' },
        h('input', {
          type: showPw ? 'text' : 'password',
          value: form.password, onChange: set('password'), placeholder: '••••••••',
          autoComplete: 'new-password',
        }),
        h('button', {
          type: 'button', className: 'dri-eye', onClick: () => setShowPw(!showPw),
          'aria-label': showPw ? '隐藏密码' : '显示密码', title: showPw ? '隐藏密码' : '显示密码',
        }, eyeIcon))
      const field = (label, child) => h('div', { className: 'dri-field' }, h('label', null, label), child)
      return h('div', { className: 'dri-form', role: 'form' },
        error ? h('p', { className: 'dri-error', role: 'alert' }, error) : null,
        h('div', { className: 'dri-grid2' },
          field('显示名', h('input', { value: form.name, onChange: set('name'), placeholder: '例如 web-1 生产机' })),
          field('主机名 / IP *', h('input', { value: form.host, onChange: set('host'), placeholder: '1.2.3.4 或 host.example.com' })),
          field('端口', h('input', { value: form.port, onChange: set('port'), placeholder: '22' })),
          field('登录用户 *', h('input', { value: form.user, onChange: set('user'), placeholder: 'root' }))),
        field('认证方式', h('select', { value: form.authType, onChange: set('authType') },
          h('option', { value: 'key' }, '密钥认证（私钥路径；留空走 ssh-agent）'),
          h('option', { value: 'password' }, '密码认证（账号密码登录）'))),
        form.authType === 'key'
          ? field('私钥路径', h('input', { value: form.privateKeyPath, onChange: set('privateKeyPath'), placeholder: 'C:\\Users\\you\\.ssh\\id_ed25519 或 ~/.ssh/id_ed25519' }))
          : field('密码' + (initial ? '（留空保持已保存）' : ''), passwordInput),
        h('label', { className: 'dri-field', style: { display: 'flex', alignItems: 'center', gap: '8px', flexDirection: 'row', cursor: 'pointer' } },
          h('input', { type: 'checkbox', checked: form.proxyEnabled, onChange: (e) => setForm({ ...form, proxyEnabled: e.target.checked }) }),
          h('span', null, '通过 HTTP 代理连接（CONNECT 隧道，适用于需经代理出网的目标）')),
        form.proxyEnabled
          ? h('div', { className: 'dri-grid2' },
              field('代理地址 *', h('input', { value: form.proxyHost, onChange: set('proxyHost'), placeholder: 'proxy.example.com' })),
              field('代理端口', h('input', { value: form.proxyPort, onChange: set('proxyPort'), placeholder: '8080' })),
              field('代理用户名（可选）', h('input', { value: form.proxyUsername, onChange: set('proxyUsername'), placeholder: '留空 = 匿名代理' })),
              field('代理密码' + (initial && initial.proxyEnabled ? '（留空保持已保存）' : '（可选）'), h('input', { type: 'password', value: form.proxyPassword, onChange: set('proxyPassword'), autoComplete: 'new-password', placeholder: '••••••••' })))
          : null,
        h('div', { className: 'dri-formActions' },
          h('button', { className: 'dri-btn', onClick: onCancel }, '取消'),
          h('button', { className: 'dri-btn dri-btn-primary', onClick: submit }, '保存')))
    }

    /** 设置页区块：主机列表 + 添加/编辑 + 远端目录 → 工作区。 */
    /**
     * 端口转发区块（设置卡内，不经 agent）：把服务器上正在监听的网页服务
     * （TensorBoard / Jupyter / 开发服务器）映射到本机 http://127.0.0.1:<端口>，
     * 并在右侧边栏浏览器里打开。端口未必是默认值——「扫描监听端口」在服务器上
     * 跑一次 ss，列出来直接点。
     */
    /** apply() 注入给 PortForwardsBlock 的动作集合（模块级，供闭包读取；未 apply 时为 null）。 */
    let forwardDeps = null

    function PortForwardsBlock({ hosts }) {
      const { svc, openInSidebarBrowser } = forwardDeps
      const [forwards, setForwards] = useState([])
      const [hostId, setHostId] = useState(hosts.length === 1 ? hosts[0].id : (hosts[0] ? hosts[0].id : ''))
      const [port, setPort] = useState('')
      const [remoteHost, setRemoteHost] = useState('127.0.0.1')
      const [ports, setPorts] = useState(null) // null = 未扫描；[] = 没有监听
      const [busy, setBusy] = useState('')
      const [error, setError] = useState('')
      useEffect(() => {
        if (!hostId && hosts.length) setHostId(hosts[0].id)
      }, [hosts, hostId])
      useEffect(() => {
        let alive = true
        svc().listPortForwards().then((res) => { if (alive) setForwards(unwrap(res, { forwards: [] }).forwards || []) }, () => {})
        return () => { alive = false }
      }, [])

      const pickPort = (p) => {
        setPort(String(p.port))
        setRemoteHost(p.connectHost || '127.0.0.1')
      }
      const run = async (label, fn) => {
        if (busy) return
        setBusy(label); setError('')
        try { await fn() } catch (e) { setError(String((e && e.message) || e)) }
        setBusy('')
      }
      const scan = () => run('scan', async () => {
        const res = await withTimeout(svc().listRemotePorts(hostId), 40_000, '扫描监听端口')
        const value = unwrap(res, null)
        if (!value) throw new Error(resError(res, '扫描失败'))
        setPorts(value.ports || [])
      })
      const forward = () => run('forward', async () => {
        const number = Number.parseInt(port, 10)
        if (!hostId) throw new Error('请选择主机')
        if (!Number.isInteger(number) || number < 1 || number > 65535) throw new Error('端口须为 1–65535')
        const res = await withTimeout(svc().openPortForward(hostId, number, remoteHost.trim() || '127.0.0.1', undefined, true), 30_000, '建立转发')
        const record = unwrap(res, null)
        if (!record) throw new Error(resError(res, '建立转发失败'))
        setForwards(unwrap(await svc().listPortForwards(), { forwards: [] }).forwards || [])
        // open=true 已经通过长轮询送到页面；这里直接再开一次，侧边栏浏览器立刻出现。
        openInSidebarBrowser(record.url)
      })
      const close = (id) => run('close', async () => {
        await svc().closePortForward(id)
        setForwards(unwrap(await svc().listPortForwards(), { forwards: [] }).forwards || [])
      })

      const hostLabel = (host) => (host.name || host.id) + '（' + host.user + '@' + host.host + '）'
      const selected = hosts.find((x) => x.id === hostId)
      return h('div', { className: 'dri-dirBrowser', id: 'dri-port-forwards' },
        h('div', { className: 'dri-subtitle', style: { margin: '0 0 4px' } }, '端口转发'),
        h('p', { className: 'dri-hint', style: { margin: '0 0 12px', lineHeight: 1.7 } },
          '先在侧边栏终端里把服务起好（例如 tensorboard --logdir … --port 6006），再把它的端口转发到本机，点「打开」在右侧边栏浏览器里查看。端口不固定——点「扫描监听端口」列出服务器上正在监听的端口。'),
        h('div', { className: 'dri-field' }, h('label', null, 'SSH 主机'),
          h('select', { value: hostId, 'aria-label': '端口转发主机', onChange: (e) => { setHostId(e.target.value); setPorts(null) } },
            hosts.map((host) => h('option', { key: host.id, value: host.id }, hostLabel(host))))),
        h('div', { className: 'dri-dirActions', style: { marginTop: 10 } },
          h('input', { className: 'dri-newDir', value: port, placeholder: '端口，如 6006', 'aria-label': '远端端口', inputMode: 'numeric',
            onChange: (e) => setPort(e.target.value.replace(/\D/g, '')),
            onKeyDown: (e) => { if (e.key === 'Enter') { e.preventDefault(); void forward() } } }),
          h('input', { className: 'dri-newDir', style: { maxWidth: 150 }, value: remoteHost, placeholder: '127.0.0.1', 'aria-label': '远端地址', title: '服务监听地址（从服务器看）。一般保持 127.0.0.1',
            onChange: (e) => setRemoteHost(e.target.value) }),
          h('button', { className: 'dri-btn dri-btn-primary', disabled: !!busy || !port, title: '转发并在右侧边栏浏览器打开', onClick: forward }, busy === 'forward' ? '转发中…' : '转发并打开'),
          h('button', { className: 'dri-btn', disabled: !!busy || !hostId, title: '在服务器上运行 ss -ltnp，列出正在监听的 TCP 端口', onClick: scan }, busy === 'scan' ? '扫描中…' : '扫描监听端口')),
        error ? h('p', { className: 'dri-error', role: 'alert', style: { margin: '8px 0 0' } }, error) : null,
        ports !== null
          ? (ports.length === 0
              ? h('p', { className: 'dri-hint', style: { margin: '8px 0 0' } }, selected ? hostLabel(selected) + ' 上没有发现监听中的 TCP 端口（或没有 ss/netstat）。' : '没有发现监听中的 TCP 端口。')
              : h('div', { className: 'dri-hint', style: { margin: '10px 0 0' } },
                  h('div', null, '监听中的端口（点击填入）：'),
                  h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 6 } },
                    ports.map((p) => h('button', { key: p.port, className: 'dri-btn dri-btn-mini', title: '绑定在 ' + p.addresses.join(', ') + '；点击填入端口 ' + p.port, onClick: () => pickPort(p) },
                      String(p.port), p.process ? h('span', { className: 'dri-hint' }, ' ' + p.process) : null)))))
          : null,
        forwards.length > 0
          ? h('div', { style: { marginTop: 12 } },
              h('div', { className: 'dri-hint', style: { marginBottom: 4 } }, '当前转发（随 dsh 退出而关闭）：'),
              forwards.map((f) => h('div', { key: f.id, className: 'dri-wsRow', style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
                h('code', { className: 'dri-code' }, f.alias + ' ' + f.remoteHost + ':' + f.remotePort + ' → ' + f.url),
                f.lastError ? h('span', { className: 'dri-error', title: f.lastError }, '通道错误') : null,
                h('span', { style: { flex: 1 } }),
                h('button', { className: 'dri-btn dri-btn-mini', onClick: () => openInSidebarBrowser(f.url) }, '打开'),
                h('button', { className: 'dri-btn dri-btn-mini dri-btn-danger', disabled: !!busy, onClick: () => close(f.id) }, '关闭'))))
          : null)
    }

    function SshHostsSection(props) {
      const { useSshHosts, load, saveHost, deleteHost, testConnection, importHosts, listRemoteDir, mkdirRemote, removeRemote, createPlaceholder, reloadPlaceholders } = props
      const state = useSshHosts((snap) => snap)
      const [editing, setEditing] = useState(null)
      const [pendingDelete, setPendingDelete] = useState(null)
      const [syncing, setSyncing] = useState(false)
      const [notice, setNotice] = useState('')

      useEffect(() => { void load() }, [load])
      useEffect(() => {
        if (!notice) return
        const timer = setTimeout(() => setNotice(''), 12000)
        return () => clearTimeout(timer)
      }, [notice])

      if (state.status === 'error') {
        return h('div', { className: 'dri-section' },
          h('p', { className: 'dri-error', role: 'alert' }, state.error),
          h('button', { className: 'dri-btn', onClick: load }, '重试'))
      }
      const hosts = Object.values(state.hosts)

      // 从 DSH 所在机器的 ~/.ssh/config 导入/同步：新增 Host 块，并按文件刷新
      // 已导入的主机（端口/用户/密钥/ProxyJump/HTTP 代理），手动添加的不动。
      const syncFromSshConfig = async () => {
        if (syncing || !importHosts) return
        setSyncing(true)
        try {
          const res = await importHosts(true)
          const value = unwrap(res, null)
          if (!value) setNotice('同步失败：' + resError(res, '无法读取 ~/.ssh/config'))
          else {
            const parts = []
            if (value.added) parts.push(`新增 ${value.added} 台`)
            if (value.updated) parts.push(`更新 ${value.updated} 台`)
            if (!value.added && !value.updated) parts.push('已是最新')
            parts.push(`（共解析 ${value.parsed} 个 Host 块）`)
            if (value.updatedNames && value.updatedNames.length) parts.push('更新：' + value.updatedNames.join(', '))
            setNotice(parts.join(' '))
            await load()
          }
        } catch (error) {
          setNotice('同步失败：' + String((error && error.message) || error))
        }
        setSyncing(false)
      }

      return h('div', { className: 'dri-section' },
        h('h2', null, 'SSH 连接'),
        h('p', { className: 'dri-intro' },
          '配置远程开发主机。之后在「添加工作区」里选「云端（SSH）」即可把服务器目录绑定为工作区——该会话的文件 / 搜索 / 编辑 / 终端全部在该主机上执行，和本地一样（无需选择任何特殊模式）。'),
        h('div', { className: 'dri-head' },
          state.error ? h('p', { className: 'dri-error', role: 'alert' }, state.error) : null,
          h('span', null),
          h('button', { className: 'dri-btn', disabled: syncing || !importHosts, onClick: syncFromSshConfig, title: '读取 DSH 所在机器的 ~/.ssh/config：新增 Host，并按文件刷新已导入的主机（含 ncat/connect HTTP 代理与 ProxyJump）' },
            syncing ? '同步中…' : '从 ~/.ssh/config 导入 / 同步'),
          h('button', { className: 'dri-btn dri-btn-primary', onClick: () => setEditing({ mode: 'create' }) }, '+ 添加主机')),
        notice ? h('p', { className: 'dri-hint', role: 'status', style: { marginTop: 6 } }, notice) : null,

        hosts.length === 0
          ? h('div', { className: 'dri-empty' }, '还没有配置主机。', h('br', null), '点击「+ 添加主机」开始。')
          : h('ul', { className: 'dri-cards' }, hosts.map((host) => h(HostRow, {
              key: host.id, host, hasSecret: !!state.secrets[host.id],
              onTest: () => testConnection(host),
              onWarmup: () => withTimeout(svc().refreshLoginEnv(host.id), 240_000, '预热终端环境（慢启动主机首次可能需要一两分钟）'),
              onEdit: () => setEditing({ mode: 'edit', host }),
              onDelete: () => setPendingDelete(host.id),
            }))),

        hosts.length > 0 ? h(PortForwardsBlock, { key: 'forwards', hosts }) : null,

        editing ? h(HostForm, {
          initial: editing.mode === 'edit' ? {
            name: editing.host.name || '', host: editing.host.host, port: String(editing.host.port),
            user: editing.host.user, authType: editing.host.authType || 'key',
            privateKeyPath: editing.host.privateKeyPath || '', password: '',
            proxyEnabled: !!editing.host.httpProxy,
            proxyHost: editing.host.httpProxy?.host || '',
            proxyPort: editing.host.httpProxy ? String(editing.host.httpProxy.port || 8080) : '8080',
            proxyUsername: editing.host.httpProxy?.username || '',
            proxyPassword: '',
          } : null,
          onCancel: () => setEditing(null),
          onSave: async (patch) => {
            const id = editing.mode === 'edit' ? editing.host.id : slugId(patch.name || patch.host)
            let res
            try {
              res = await saveHost(id, patch)
            } catch (error) {
              res = { ok: false, error: { message: String((error && error.message) || error) } }
            }
            if (!res || res.ok !== true) store.set({ error: resError(res, '保存失败') })
            else { setEditing(null); await load() }
          },
        }) : null,

        pendingDelete ? h('div', { className: 'dri-testResult dri-testFail', role: 'alert' },
          h('span', null, '删除主机「' + (state.hosts[pendingDelete] ? (state.hosts[pendingDelete].name || pendingDelete) : pendingDelete) + '」？仅移除本机配置，远端不受影响。'),
          h('span', null,
            h('button', { className: 'dri-btn', onClick: () => setPendingDelete(null) }, '取消'),
            ' ',
            h('button', { className: 'dri-btn dri-btn-danger', onClick: async () => {
              try {
                await deleteHost(pendingDelete); setPendingDelete(null); await load()
              } catch (error) {
                store.set({ error: String((error && error.message) || error) })
              }
            } }, '确认删除'))) : null,

        h('h2', { className: 'dri-subtitle' }, '远端工作区'),
        h('p', { className: 'dri-intro' },
          '选择一个已配置主机，浏览远端目录并绑定为 DSH 工作区；绑定后到「选择工作区」里选返回的本地路径即可。'),

        h(DirBrowserSection, {
          hosts,
          placeholders: state.placeholders,
          listRemoteDir, mkdirRemote, removeRemote, createPlaceholder, reloadPlaceholders,
        }),
      )
    }

    /** 远端目录浏览器：浏览 / 新建 / 删除 / 绑定工作区。 */
    function DirBrowserSection({ hosts, placeholders, listRemoteDir, mkdirRemote, removeRemote, createPlaceholder, reloadPlaceholders }) {
      const [browser, setBrowser] = useState(null) // { hostId, path, entries, loading }
      const [created, setCreated] = useState(null)
      const [newDir, setNewDir] = useState('')
      const seq = useRef(0) // 浏览请求序号：乱序返回不覆盖最新目录

      const fail = (res, fallback) => { store.set({ error: resError(res, fallback) }) }

      const browseTo = async (hostId, nextPath) => {
        const my = ++seq.current
        setBrowser({ hostId, path: nextPath, entries: [], loading: true })
        let res
        try {
          res = await withTimeout(listRemoteDir(hostId, nextPath), 20_000, '读取远端目录')
        } catch (error) {
          res = { ok: false, error: { message: String((error && error.message) || error) } }
        }
        if (my !== seq.current) return
        setBrowser({ hostId, path: nextPath, entries: unwrap(res, []) || [], loading: false })
        if (!res || res.ok !== true) fail(res, '读取远端目录失败')
      }

      const createDir = async () => {
        const name = newDir.trim()
        if (!name || !browser) return
        const next = (browser.path === '/' ? '' : browser.path) + '/' + name
        try {
          const res = await withTimeout(mkdirRemote(browser.hostId, next), 20_000, '新建文件夹')
          if (!res || res.ok !== true) fail(res, '新建文件夹失败')
          else { setNewDir(''); await browseTo(browser.hostId, browser.path) }
        } catch (error) {
          store.set({ error: String((error && error.message) || error) })
        }
      }

      const doRemove = async (hostId, fullPath) => {
        if (!window.confirm('删除远端 ' + fullPath + '？\n（仅删除空目录或文件，非空目录请先清空）')) return
        try {
          const res = await withTimeout(removeRemote(hostId, fullPath), 20_000, '删除')
          if (!res || res.ok !== true) fail(res, '删除失败')
          else if (browser) await browseTo(hostId, browser.path)
        } catch (error) {
          store.set({ error: String((error && error.message) || error) })
        }
      }

      const bindWorkspace = async () => {
        try {
          const res = await withTimeout(createPlaceholder(browser.hostId, browser.path), 30_000, '创建工作区')
          const value = unwrap(res, null)
          if (value) { setCreated({ localPath: value.localPath }); await reloadPlaceholders() }
          else fail(res, '创建工作区失败')
        } catch (error) {
          store.set({ error: String((error && error.message) || error) })
        }
      }

      if (hosts.length === 0) return null

      const dirRows = []
      if (browser) {
        if (browser.path !== '/') {
          dirRows.push(h('div', { key: '..', className: 'dri-dirRow', onClick: () => {
            const parent = browser.path.split('/').slice(0, -1).join('/') || '/'
            void browseTo(browser.hostId, parent)
          } }, h('span', null, '..')))
        }
        for (const e of browser.entries || []) {
          if (e.type === 'dir') {
            dirRows.push(h('div', { key: e.name, className: 'dri-dirRow', onClick: () => {
              const next = (browser.path === '/' ? '' : browser.path) + '/' + e.name
              void browseTo(browser.hostId, next)
            } },
              h('span', null, h('span', { className: 'dri-dirIcon' }, '›'), e.name),
              h('button', { className: 'dri-dirDel', 'aria-label': '删除 ' + e.name, onClick: (ev) => {
                ev.stopPropagation()
                void doRemove(browser.hostId, (browser.path === '/' ? '' : browser.path) + '/' + e.name)
              } }, '×')))
          } else {
            dirRows.push(h('div', { key: e.name, className: 'dri-dirRow', style: { cursor: 'default' } },
              h('span', null, h('span', { className: 'dri-dirIcon', style: { opacity: 0.35 } }, '·'), e.name),
              h('span', { className: 'dri-dirSize' }, String(e.size))))
          }
        }
        if (browser.loading) dirRows.push(h('div', { key: 'loading', className: 'dri-dirRow', style: { cursor: 'default' } }, '加载中…'))
      }

      return h('div', { className: 'dri-dirBrowser' },
        h('div', { className: 'dri-field', style: { marginBottom: 8 } },
          h('label', null, '主机'),
          h('select', { value: browser ? browser.hostId : '', onChange: (e) => {
            const hostId = e.target.value
            if (hostId) void browseTo(hostId, '/')
            else setBrowser(null)
          } },
            h('option', { value: '' }, '选择主机…'),
            hosts.map((host) => h('option', { key: host.id, value: host.id }, host.name || host.id)))),
        browser ? h('div', null,
          h('div', { className: 'dri-dirActions', style: { marginTop: 8 } },
            h('input', {
              className: 'dri-newDir', defaultValue: '', placeholder: '输入远端路径直接跳转，如 /xupeng/cdl', 'aria-label': '远端路径',
              onKeyDown: (e) => {
                if (e.key !== 'Enter') return
                e.preventDefault()
                const raw = e.target.value.trim()
                if (!raw || !browser) return
                const abs = raw.startsWith('/') ? raw : '/' + raw
                void browseTo(browser.hostId, abs)
              },
            }),
            h('button', { className: 'dri-btn', onClick: () => browser && void browseTo(browser.hostId, browser.path), title: '重新读取当前目录' }, '↻')),
          h('div', { className: 'dri-dirPath' }, '当前目录：' + browser.path),
          h('div', { className: 'dri-dirList' }, ...dirRows),
          h('div', { className: 'dri-dirActions' },
            h('button', { className: 'dri-btn dri-btn-primary', onClick: bindWorkspace }, '将当前目录绑定为工作区'),
            h('span', { className: 'dri-hint' }, browser.loading ? '连接中…' : ((browser.entries || []).length + ' 项'))),
          h('div', { className: 'dri-dirActions', style: { borderTop: '1px solid var(--dsw-alias-border-l1, rgba(0,0,0,0.05))', paddingTop: 12 } },
            h('input', {
              className: 'dri-newDir', value: newDir, placeholder: '新建文件夹名称…',
              onChange: (e) => setNewDir(e.target.value),
              onKeyDown: (e) => { if (e.key === 'Enter') { e.preventDefault(); void createDir() } },
            }),
            h('button', { className: 'dri-btn', disabled: !newDir.trim(), onClick: createDir }, '新建文件夹'),
            h('span', { className: 'dri-hint' }, '删除按钮在目录行右侧')),
          created ? h('div', { className: 'dri-created' },
            '工作区已创建，本地占位路径：', h('br', null),
            h('code', { className: 'dri-code' }, created.localPath),
            h('br', null), '它已出现在 DSH「选择工作区」列表中（会话即在该主机该目录运行）。') : null,
          placeholders.length > 0 ? h('div', { style: { marginTop: 12 } },
            h('div', { className: 'dri-hint', style: { marginBottom: 4 } }, '已绑定：'),
            placeholders.map((w) => h('div', { key: w.localPath, className: 'dri-wsRow' },
              h('code', { className: 'dri-code' }, w.hostId),
              ' → ',
              h('code', { className: 'dri-code' }, w.remotePath)))) : null,
        ) : null,
      )
    }

    // -------------------------------------------------------------- apply

    /** 订阅模块 store 的极简 hook（避免依赖 useSyncExternalStore 的版本差异）。 */
    function useStore() {
      const [, force] = useState(0)
      useEffect(() => store.subscribe(() => force((n) => n + 1)), [])
      return store.getSnapshot()
    }

    /**
     * 工作区选择器：填充官方 ui-workspace 的 directory-flow 洞（本机 / 云端
     * 双 tab）。官方拥有「添加工作区」触发与收养（onPicked(path) 交给
     * createWorkspace），本组件只负责「选目录」这一段交互：
     *   本机 tab → 宿主原生系统目录对话框（ctx.workspaces.pickDirectory）
     *   云端 tab → SSH 主机 + 远端目录浏览 → 创建占位工作区 → onPicked(占位路径)
     * pickerDeps 由 apply() 注入（closure 捕获 typert 动作与 workspaces 面）。
     */
    function WorkspacePicker(props) {
      const { open, busy, onPicked, onCancel, onError } = props
      const state = useStore()
      const [tab, setTab] = useState('cloud')
      const [localBusy, setLocalBusy] = useState(false)
      const [browser, setBrowser] = useState(null)
      const [pathInput, setPathInput] = useState('')
      const [filter, setFilter] = useState('')
      const [newDir, setNewDir] = useState('')
      const [creating, setCreating] = useState(false)
      const [addingHost, setAddingHost] = useState(false)
      const seq = useRef(0) // 浏览请求序号：乱序返回不覆盖最新目录

      useEffect(() => {
        if (open && pickerDeps) void pickerDeps.load()
      }, [open])

      useEffect(() => {
        if (!open) return
        const onKey = (e) => { if (e.key === 'Escape' && !busy && !creating) onCancel && onCancel() }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [open, busy, creating])

      if (!open) return null
      const hostList = Object.values(state.hosts || {})
      const deps = pickerDeps || {}

      const pickLocal = async () => {
        if (!deps.pickDirectory) { onError && onError('本机目录选择服务不可用'); return }
        setLocalBusy(true)
        try {
          const path = await deps.pickDirectory()
          if (path) onPicked(path)
        } catch (error) {
          onError && onError(String((error && error.message) || error))
        }
        setLocalBusy(false)
      }

      const browseTo = async (hostId, nextPath) => {
        const my = ++seq.current
        setPathInput(nextPath)
        setFilter('')
        setBrowser({ hostId, path: nextPath, entries: [], loading: true })
        try {
          const res = await withTimeout(deps.listRemoteDir(hostId, nextPath), 20_000, '读取远端目录')
          if (my !== seq.current) return
          const value = unwrap(res, null)
          if (!Array.isArray(value)) {
            // 到达了主机但结果形状不对 / 业务失败：把原因留在面板里，而不是只弹一下。
            setBrowser({ hostId, path: nextPath, entries: [], loading: false, error: resError(res, '读取远端目录失败：返回了非列表结果') })
            return
          }
          setBrowser({ hostId, path: nextPath, entries: value, loading: false })
        } catch (error) {
          if (my !== seq.current) return
          const message = String((error && error.message) || error)
          setBrowser({ hostId, path: nextPath, entries: [], loading: false, error: message })
          onError && onError(message)
        }
      }

      /** 把输入框里的路径规范成绝对 POSIX 路径（~ 不展开，交给远端 shell 语义之外的手动输入）。 */
      const normalizeRemotePath = (raw) => {
        const trimmed = String(raw || '').trim()
        if (trimmed === '') return '/'
        const withSlash = trimmed.startsWith('/') ? trimmed : '/' + trimmed
        const parts = []
        for (const seg of withSlash.split('/')) {
          if (seg === '' || seg === '.') continue
          if (seg === '..') parts.pop()
          else parts.push(seg)
        }
        return '/' + parts.join('/')
      }
      const jumpToInput = () => {
        if (!browser) return
        void browseTo(browser.hostId, normalizeRemotePath(pathInput))
      }

      const createDir = async () => {
        const name = newDir.trim()
        if (!name || !browser) return
        const next = (browser.path === '/' ? '' : browser.path) + '/' + name
        try {
          const res = await withTimeout(deps.mkdirRemote(browser.hostId, next), 20_000, '新建文件夹')
          if (!res || res.ok !== true) onError && onError(resError(res, '新建文件夹失败'))
          else { setNewDir(''); await browseTo(browser.hostId, browser.path) }
        } catch (error) {
          onError && onError(String((error && error.message) || error))
        }
      }

      const useRemoteDir = async () => {
        if (!browser || creating) return
        setCreating(true)
        try {
          const res = await withTimeout(deps.createPlaceholder(browser.hostId, browser.path), 30_000, '创建工作区')
          const value = unwrap(res, null)
          if (value) onPicked(value.localPath)
          else onError && onError(resError(res, '创建云端工作区失败'))
        } catch (error) {
          onError && onError(String((error && error.message) || error))
        }
        setCreating(false)
      }

      const dirRows = []
      const filterText = filter.trim().toLowerCase()
      if (browser) {
        if (browser.path !== '/') {
          dirRows.push(h('div', { key: '..', className: 'dri-dirRow', onClick: () => {
            const parent = browser.path.split('/').slice(0, -1).join('/') || '/'
            void browseTo(browser.hostId, parent)
          } }, h('span', null, '..')))
        }
        const dirs = (browser.entries || []).filter((e) => e.type === 'dir')
        const shown = filterText ? dirs.filter((e) => e.name.toLowerCase().includes(filterText)) : dirs
        for (const e of shown) {
          dirRows.push(h('div', { key: e.name, className: 'dri-dirRow', onClick: () => {
            const next = (browser.path === '/' ? '' : browser.path) + '/' + e.name
            void browseTo(browser.hostId, next)
          } },
            h('span', null, h('span', { className: 'dri-dirIcon' }, '›'), e.name)))
        }
        if (browser.loading) dirRows.push(h('div', { key: 'loading', className: 'dri-dirRow', style: { cursor: 'default' } }, '连接中…'))
        else if (!browser.error && shown.length === 0) dirRows.push(h('div', { key: 'empty', className: 'dri-dirRow', style: { cursor: 'default' } }, dirs.length === 0 ? '（此目录下没有子目录）' : '（没有匹配的目录）'))
      }

      const tabBtn = (id, label) => h('button', {
        className: 'dri-btn' + (tab === id ? ' dri-btn-primary' : ''),
        onClick: () => setTab(id),
      }, label)

      const hostSelect = h('div', { className: 'dri-field' },
        h('label', null, 'SSH 主机'),
        h('select', { value: browser ? browser.hostId : '', onChange: (e) => {
          const hostId = e.target.value
          if (hostId) void browseTo(hostId, '/')
          else setBrowser(null)
        } },
          h('option', { value: '' }, '选择主机…'),
          hostList.map((host) => h('option', { key: host.id, value: host.id }, (host.name || host.id) + '（' + host.user + '@' + host.host + '）'))),
        hostList.length === 0 ? h('span', { className: 'dri-hint' }, '还没有主机。') : null,
        h('button', { className: 'dri-btn', style: { alignSelf: 'flex-start', marginTop: 6 }, onClick: () => setAddingHost(!addingHost) },
          addingHost ? '收起' : '+ 添加主机'),
        h('button', { className: 'dri-btn', style: { alignSelf: 'flex-start', marginTop: 6 }, title: '读取 DSH 所在机器的 ~/.ssh/config：新增 Host 并按文件刷新已导入主机（含代理）', onClick: async () => {
          if (!deps.importHosts) return
          try {
            const res = await deps.importHosts(true)
            const value = unwrap(res, null)
            if (value) { if (deps.load) await deps.load(); onError && onError(value.added || value.updated ? `已从 ~/.ssh/config 同步：新增 ${value.added}，更新 ${value.updated}` : '~/.ssh/config 没有变化') }
            else onError && onError(resError(res, '同步 ~/.ssh/config 失败'))
          } catch (error) {
            onError && onError(String((error && error.message) || error))
          }
        } }, '从 ~/.ssh/config 导入 / 同步'),
      )

      return h('div', { className: 'dri-pickerOverlay', role: 'dialog', 'aria-label': '选择工作区' },
        h('div', { className: 'dri-picker' },
          h('div', { className: 'dri-pickerHead' },
            h('div', { className: 'dri-tabs' }, tabBtn('local', '本机'), tabBtn('cloud', '云端（SSH）')),
            h('button', { className: 'dri-close', onClick: onCancel, 'aria-label': '取消' }, '×')),

          tab === 'local'
            ? h('div', { className: 'dri-pickerBody' },
                h('p', { className: 'dri-intro' }, '选择 DSH 所在电脑上的一个文件夹作为工作区。'),
                h('button', { className: 'dri-btn dri-btn-primary dri-pickLocal', disabled: localBusy || busy, onClick: pickLocal },
                  localBusy ? '等待系统对话框…' : '选择文件夹…'),
                h('p', { className: 'dri-hint', style: { marginTop: 10 } }, '将打开系统文件夹选择对话框。'))
            : h('div', { className: 'dri-pickerBody' },
                h('p', { className: 'dri-intro' }, '连接一台 SSH 服务器，把服务器上的目录作为工作区——之后的会话里，文件 / 搜索 / 编辑 / 终端都直接在该服务器上执行，和本地一样。'),
                addingHost
                  ? h(HostForm, {
                      initial: null,
                      onCancel: () => setAddingHost(false),
                      onSave: async (patch) => {
                        const id = slugId(patch.name || patch.host)
                        const res = await deps.saveHost(id, patch)
                        if (!res || res.ok !== true) { onError && onError(resError(res, '保存失败')); return }
                        setAddingHost(false)
                        await deps.load()
                      },
                    })
                  : hostSelect,
                browser ? h('div', null,
                  h('div', { className: 'dri-dirActions', style: { marginTop: 8 } },
                    h('input', {
                      className: 'dri-newDir', value: pathInput, placeholder: '输入远端路径直接跳转，如 /xupeng/cdl', 'aria-label': '远端路径',
                      onChange: (e) => setPathInput(e.target.value),
                      onKeyDown: (e) => { if (e.key === 'Enter') { e.preventDefault(); jumpToInput() } },
                    }),
                    h('button', { className: 'dri-btn', onClick: jumpToInput }, '跳转'),
                    h('button', { className: 'dri-btn', title: '重新读取当前目录', onClick: () => browser && void browseTo(browser.hostId, browser.path) }, '↻')),
                  h('div', { className: 'dri-dirActions', style: { marginTop: 6 } },
                    h('input', {
                      className: 'dri-newDir', value: filter, placeholder: '过滤当前目录…', 'aria-label': '过滤目录',
                      onChange: (e) => setFilter(e.target.value),
                    }),
                    h('span', { className: 'dri-hint' }, `${(browser.entries || []).filter((e) => e.type === 'dir').length} 个子目录`)),
                  h('div', { className: 'dri-dirPath' }, browser.path),
                  browser.error ? h('p', { className: 'dri-error', role: 'alert', style: { margin: '4px 0' } }, browser.error) : null,
                  h('div', { className: 'dri-dirList', style: { maxHeight: 200 } }, ...dirRows),
                  h('div', { className: 'dri-dirActions' },
                    h('input', {
                      className: 'dri-newDir', value: newDir, placeholder: '新建文件夹名称…',
                      onChange: (e) => setNewDir(e.target.value),
                      onKeyDown: (e) => { if (e.key === 'Enter') { e.preventDefault(); void createDir() } },
                    }),
                    h('button', { className: 'dri-btn', disabled: !newDir.trim(), onClick: createDir }, '新建文件夹')),
                  h('div', { className: 'dri-formActions', style: { marginTop: 12 } },
                    h('button', { className: 'dri-btn dri-btn-primary', disabled: busy || creating, onClick: useRemoteDir },
                      busy || creating ? '正在创建…' : '使用「' + browser.path + '」作为工作区')))
                  : null),

          h('div', { className: 'dri-pickerFoot' },
            h('span', { className: 'dri-hint' }, '选择后会创建工作区并开始使用。')),
        ),
      )
    }

    /** apply() 注入给 WorkspacePicker 的动作集合（模块级，供闭包读取）。 */
    let pickerDeps = null

    /** apply() 的 ctx（模块级，供 DOM 注入的终端浮钮等非 React 场景读取）。 */
    let activeCtx = null

    function apply(ctx) {
      try {
        applyInner(ctx)
      } catch (error) {
        // apply 抛错会让整个 client 模块加载失败（选择器/设置卡全挂）——
        // 必须在 console 留下可辨识的现场。
        console.error('[dsh-remote-ide] client apply failed:', error)
      }
    }

    function applyInner(ctx) {
      activeCtx = ctx
      const styleEl = document.createElement('style')
      styleEl.dataset.pluginCss = 'dsh-remote-ide/client'
      styleEl.textContent = CSS
      document.head.appendChild(styleEl)
      ctx.effect(() => () => { styleEl.remove() }, 'dsh-remote-ide: settings css')

      let mounted = false
      // namespace 服务 remote.ssh-remote：用 ctx.get 读取（无 inject 要求——
      // 直接 ctx.remote['ssh-remote'] 属性访问会被 cordis 的 inject 检查拒绝）。
      // 缺失（host 半未加载/未就绪）时给出可见错误，绝不 undefined.method 崩溃。
      const svc = () => {
        const s = ctx.get('remote.ssh-remote')
        if (!s) throw new Error('SSH 远程服务未就绪（插件 host 半未加载），请刷新页面重试')
        return s
      }

      const refresh = async () => {
        if (!mounted) return
        try {
          const s = svc()
          const [hostsRes, phRes] = await Promise.all([
            s.listHosts(),
            s.listPlaceholders(),
          ])
          const value = unwrap(hostsRes, null)
          if (value) store.set({ status: 'ready', hosts: value.hosts || {}, secrets: value.secrets || {}, error: null })
          else store.set({ status: 'error', error: resError(hostsRes, '无法读取主机配置') })
          store.set({ placeholders: unwrap(phRes, []) || [] })
        } catch (error) {
          store.set({ status: 'error', error: String((error && error.message) || error) })
        }
      }

      ctx.effect(async () => {
        try {
          const disposer = await ctx.remote.$mount(CLIENT_TYPERT_REMOTE)
          mounted = true
          await refresh()
          return disposer
        } catch (error) {
          // 挂载失败不再表现为「永远加载中」：把错误亮在区块顶上（0.1.7 真机排障）。
          store.set({ status: 'error', error: '客户端远程挂载失败: ' + String((error && error.message) || error) })
          throw error
        }
      }, 'dsh-remote-ide: typert mount')

      // SSH 端口转发 → 右侧边栏浏览器：host 半没有插件可用的推送事件（转发事件是核心
      // 白名单），所以用一条长轮询端点收「新开的转发」。首个调用用 -1 只取游标，
      // 页面刷新不会重放旧宣告；失败（host 半未升级/网关超时）退避重试，绝不抛出。
      /** 在右侧边栏「浏览器」页里打开 URL（设置卡「端口转发」区块与长轮询共用）。 */
      const openInSidebarBrowser = (url) => {
        let sidebarRight
        try { sidebarRight = ctx.get('sidebarRight') } catch { sidebarRight = undefined }
        if (!sidebarRight || typeof sidebarRight.openTab !== 'function') {
          console.warn('[dsh-remote-ide] sidebarRight unavailable — open', url, 'in the right sidebar Browser manually')
          return
        }
        try {
          // 与官方浏览器面板自己开新页的调用完全一致（kind 'browser'，params.url 为初始地址）。
          sidebarRight.openTab('browser', { params: { url }, revealIfOpened: false })
        } catch (error) {
          // 无在屏会话时 openTab 抛错（快捷键同款「请先打开一个会话」）。
          console.warn('[dsh-remote-ide] sidebar browser open failed:', error && error.message, '— url:', url)
        }
      }
      forwardDeps = { svc, openInSidebarBrowser }
      ctx.effect(() => {
        const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
        let stopped = false
        let cursor = -1
        const run = async () => {
          while (!stopped) {
            let result
            try {
              result = unwrap(await withTimeout(svc().awaitPortForwardOpen(cursor), 35_000, 'await port forwards'), null)
            } catch {
              await sleep(8_000)
              continue
            }
            if (!result || typeof result.cursor !== 'number') { await sleep(8_000); continue }
            cursor = result.cursor
            for (const forward of result.forwards || []) {
              if (forward && forward.open === true && typeof forward.url === 'string') openInSidebarBrowser(forward.url)
            }
          }
        }
        void run()
        return () => { stopped = true }
      }, 'dsh-remote-ide: port forward → sidebar browser')

      const load = () => refresh()
      const reloadPlaceholders = async () => {
        if (!mounted) return
        try {
          store.set({ placeholders: unwrap(await svc().listPlaceholders(), []) || [] })
        } catch { /* 主机列表刷新时的附带数据，失败不阻断主流程 */ }
      }
      const saveHost = (id, patch) => svc().saveHost(id, patch)
      const deleteHost = (id) => svc().deleteHost(id)
      const testConnection = (host) => svc().testConnection(host.id, {
        host: host.host, port: host.port, user: host.user,
        authType: host.authType || 'key', privateKeyPath: host.privateKeyPath,
      })
      const listRemoteDir = (hostId, path) => svc().listRemoteDir(hostId, path)
      const mkdirRemote = (hostId, path) => svc().mkdirRemote(hostId, path)
      const removeRemote = (hostId, path) => svc().removeRemote(hostId, path)
      const createPlaceholder = (hostId, remotePath) => svc().createPlaceholder(hostId, remotePath)
      const importHosts = (update) => svc().importHosts(update)

      ctx.effect(() => {
        const disposers = [ctx.remote.$on('settings/document-updated', () => { void refresh() })]
        return () => { for (const dispose of disposers) dispose() }
      }, 'dsh-remote-ide: settings refresh')

      const injected = () => ({
        hooks: { sshHosts: { getSnapshot: store.getSnapshot, subscribe: store.subscribe } },
        load, reloadPlaceholders, saveHost, deleteHost, testConnection, importHosts,
        listRemoteDir, mkdirRemote, removeRemote, createPlaceholder,
      })

      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'ssh-hosts',
        order: 40,
        label: () => 'SSH 连接',
        locale: 'settings.ssh',
        inject: injected,
      }, SshHostsSection))

      // 工作区选择器：填充官方 ui-workspace 的 directory-flow 洞（conversation hero
      // + sidebar 的「添加工作区」入口只在洞被占用时出现；onPicked(路径) 交给官方
      // createWorkspace 收养）。0.2.2 起官方有三个洞——第三洞
      // workspace.picker.directoryFlow 挂在可复用的 workspace.picker Factory 上
      //（其它插件的面也用它选工作区）；官方目录选择器包三洞同占，本插件同样
      // 三洞同占（同一组件、同一 priority:-100 遮蔽官方本机选择器）。
      // 0.1.7 排障：选择器注册失败绝不拖垮设置卡——独立 try/catch + 显式
      // console 留痕（F12 一眼可辨）。
      try {
        const workspaces = () => {
          try { return ctx.get('workspaces') } catch { return undefined }
        }
        pickerDeps = {
          load,
          saveHost,
          importHosts,
          listRemoteDir,
          mkdirRemote,
          createPlaceholder,
          pickDirectory: async () => {
            // 0.2.2：本机目录选择（宿主原生对话框）从 workspaces 面迁到了
            // uiWorkspace 服务（ui-workspace 的 UiWorkspace.pickDirectory）；
            // 旧 workspaces 面与 remote.directoryPicker 原始 RPC 作兜底。
            let uiWorkspace
            try { uiWorkspace = ctx.get('uiWorkspace') } catch { uiWorkspace = undefined }
            if (uiWorkspace && typeof uiWorkspace.pickDirectory === 'function') return uiWorkspace.pickDirectory()
            const legacy = workspaces()
            if (legacy && typeof legacy.pickDirectory === 'function') return legacy.pickDirectory()
            let picker
            try { picker = ctx.get('remote.directoryPicker') } catch { picker = undefined }
            if (picker && typeof picker.pick === 'function') {
              const result = await picker.pick()
              if (result && result.ok === true) return result.value ?? null
              throw new Error((result && result.error && result.error.message) || 'directory picker failed')
            }
            return null
          },
        }
        ctx.slots.inject('conversation.hero.workspace.directoryFlow', () =>
          ctx.slots.inject('sidebar.workspaces.directoryFlow', () =>
            ctx.slots.inject('workspace.picker.directoryFlow', function* () {
              yield ctx.slots.register({ name: 'conversation.hero.workspace.directoryFlow', id: 'dsh-remote-ide', priority: -100 }, WorkspacePicker)
              yield ctx.slots.register({ name: 'sidebar.workspaces.directoryFlow', id: 'dsh-remote-ide', priority: -100 }, WorkspacePicker)
              yield ctx.slots.register({ name: 'workspace.picker.directoryFlow', id: 'dsh-remote-ide', priority: -100 }, WorkspacePicker)
            })))
      } catch (error) {
        console.error('[dsh-remote-ide] workspace picker registration failed:', error)
      }

      // 本插件渲染错误的可观测性：带上前缀，浏览器 console 一眼可辨。
      ctx.effect(() => {
        const onError = (event) => {
          const message = event && event.error ? String(event.error && event.error.stack || event.error) : String(event && event.message)
          console.error('[dsh-remote-ide] window error:', message)
        }
        window.addEventListener('error', onError)
        return () => window.removeEventListener('error', onError)
      }, 'dsh-remote-ide: window error log')

      // 占位路径美化（纯装饰）：①PathLabel 文本改写 ②工作区自动起名。
      // 各自独立失败隔离——任何一步异常都不拖垮设置卡与选择器。
      try {
        ctx.effect(() => startPrettyPathLabels(), 'dsh-remote-ide: pretty path labels')
      } catch (error) {
        console.error('[dsh-remote-ide] pretty path labels failed to start:', error)
      }
      try {
        ctx.effect(() => startAutoWorkspaceTitles(ctx) || (() => {}), 'dsh-remote-ide: workspace auto titles')
      } catch (error) {
        console.error('[dsh-remote-ide] workspace auto titles failed to start:', error)
      }

      // 快捷加内容到对话：预览头动作插槽（官方 sidebar.right.tab.document.actions，
      // props 带 absolutePath）。终端浮钮经上面的 MutationObserver sweep 注入。
      // 注册失败不影响其他功能。
      try {
        ctx.slots.inject('sidebar.right.tab.document.actions', () => ctx.slots.register({
          name: 'sidebar.right.tab.document.actions',
          id: 'dsh-cloud-workspaces',
          order: 50,
        }, DocumentQuoteActions))
      } catch (error) {
        console.error('[dsh-remote-ide] document quote actions registration failed:', error)
      }
    }

    // 'workspaces' / 'uiWorkspace' 面不经 exports.inject 声明（loader 解析不了会连累
    // 整个 client 加载）；运行时面走 package.json dsh.client.inject 声明的
    // dsh-client-runtime，apply 内 ctx.get(...) 防御式获取。
    // __test：纯函数面，供离线冒烟测试（node smoke-plugins.mjs）使用。
    return { apply, inject: ['slots', 'connection', 'remote'], __test: { placeholderLabelFor, relativeReferenceFor, quoteBlockFor } }
  },
})
