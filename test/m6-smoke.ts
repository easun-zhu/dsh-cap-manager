/**
 * M6 smoke probes (run with: node --experimental-strip-types test/m6-smoke.ts).
 * Verifies the tar extractor, the marketplace subtree download (with an
 * injected fetcher — no network), manifest mcpServers conversion, and the
 * marketplace index parsing against a real snapshot fixture.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, isAbsolute, join } from 'node:path'
import { gzipSync } from 'fflate'
import { extractTar, parseMarketIndex, CcMarket, isExactPin } from '../src/cc-market.ts'
import type { MarketEntry } from '../src/cc-market.ts'
import { CcPluginStore, viewToPlain } from '../src/cc-store.ts'
import { convertMcpImport } from '../src/import-mcp.ts'
import { storedPayload } from '../src/config-view.ts'
import { ServerMounts, resolveStatus, rowError, type ConnectionStatusLike, type McpClientModuleLike } from '../src/status-tracker.ts'
import type { Context } from '@deepseek-ai/cordis'
import { build } from 'esbuild'
import { zh } from '../src/client/locales.ts'
import type { CapabilitiesActions } from '../src/client/CapabilitiesPage.tsx'
import type { McpServerEntry, SkillEntry } from '../src/types.ts'

let failures = 0
function check(label: string, condition: boolean, detail?: unknown): void {
  if (condition) {
    console.log(`ok - ${label}`)
  } else {
    failures += 1
    console.log(`FAIL - ${label}`, detail ?? '')
  }
}
function throws(label: string, work: () => unknown): void {
  try {
    work()
    failures += 1
    console.log(`FAIL - ${label} (no throw)`)
  } catch {
    console.log(`ok - ${label}`)
  }
}

/** Poll until the predicate holds or the budget runs out (constructor-side async work). */
async function waitFor(predicate: () => boolean | Promise<boolean>, ms = 3000): Promise<boolean> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (await predicate()) return true
    await new Promise(resolve => { setTimeout(resolve, 10) })
  }
  return await predicate()
}

interface FakeCtx {
  get(key: string): unknown
  /** Like Cordis: runs the effect now and returns its disposer. */
  effect(execute: () => () => void): () => void
  plugin(): never
  inject(deps: string[], callback: (scoped: FakeCtx) => unknown): unknown
  logger: { warn(): void }
}

/**
 * Structural host ctx for the store. `inject` models Cordis: the callback
 * runs only once every dep is provided — here only `skills`, when a registry is given.
 */
function fakeContext(registry?: unknown): FakeCtx {
  const ctx: FakeCtx = {
    get: key => key === 'skills' ? registry : undefined,
    effect: execute => execute(),
    plugin: () => { throw new Error('no runtime in smoke test') },
    inject: (deps, callback) => deps.every(dep => ctx.get(dep) !== undefined) ? callback(ctx) : undefined,
    logger: { warn: () => undefined },
  }
  return ctx
}

interface ListedSkill { name: string; source: string; rank: number; provider: string }
interface FakeProvider { name: string; list(options: unknown): Promise<ListedSkill[]> }
/** A ctx.skills registry stand-in that captures the provider the store registers. */
function skillRegistryCapturing(into: { provider?: FakeProvider }) {
  return {
    registerProvider(create: (control: { invalidate(): void; signal: AbortSignal }) => FakeProvider) {
      into.provider = create({ invalidate: () => undefined, signal: new AbortController().signal })
      return () => undefined
    },
  }
}

// ---- tar builder + extractTar ----
function tarEntry(name: string, data: string, typeflag = '0'): Buffer[] {
  const bytes = Buffer.from(data, 'utf8')
  const header = Buffer.alloc(512)
  header.write(name.slice(0, 100), 0, 100, 'utf8')
  header.write('0000644\0', 100, 8)
  header.write('0000000\0', 108, 8)
  header.write('0000000\0', 116, 8)
  header.write(`${bytes.length.toString(8).padStart(11, '0')}\0`, 124, 12)
  header.write('00000000000\0', 136, 12)
  header.write('        ', 148, 8)
  header.write(typeflag, 156, 1)
  header.write('ustar\0', 257, 6)
  header.write('00', 263, 2)
  let checksum = 0
  for (const byte of header) checksum += byte
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8)
  const pad = Buffer.alloc((512 - (bytes.length % 512)) % 512)
  return [header, bytes, pad]
}

const longName = `${'l'.repeat(120)}/deep.txt`
const tar = Buffer.concat([
  ...tarEntry('root/dir/', '', '5'),
  ...tarEntry('root/a.txt', 'alpha'),
  ...tarEntry('root/link', 'root/a.txt', '2'),
  ...tarEntry('__MACOSX/root/junk', 'junk'),
  ...tarEntry('root/./b.txt', 'beta'),
  ...tarEntry('././@LongLink', longName, 'L'),
  ...tarEntry('placeholder-will-be-overridden', 'deep content'),
  ...tarEntry('root/pax', '27 path=root/from-pax.txt\n', 'x'),
  ...tarEntry('placeholder-2', 'pax content'),
])
const extracted = extractTar(new Uint8Array(tar))
check('regular file extracted', extracted.get('root/a.txt')?.toString() === 'alpha')
check('directories and symlinks skipped', ![...extracted.keys()].some(path => path.endsWith('/') || path === 'root/link'))
check('__MACOSX junk dropped', ![...extracted.keys()].some(path => path.includes('__MACOSX')))
check("'./' segments normalize away", extracted.get('root/b.txt')?.toString() === 'beta')
check('GNU longname overrides the next header', extracted.get(longName) === undefined ? false : extracted.get(longName)?.toString() === 'deep content', [...extracted.keys()])
check('pax path override applies', extracted.get('root/from-pax.txt')?.toString() === 'pax content')
throws('traversal path rejected', () => extractTar(new Uint8Array(Buffer.concat([...tarEntry('root/../escape.txt', 'x')]))))

// ---- marketplace subtree download (injected fetcher) ----
const subtreeTar = gzipSync(new Uint8Array(Buffer.concat([
  ...tarEntry('repo-deadbeef/pkg/.claude-plugin/plugin.json', '{"name":"demo","version":"1.2.3"}'),
  ...tarEntry('repo-deadbeef/pkg/skills/demo/SKILL.md', '---\nname: demo\ndescription: d\n---\nbody'),
  ...tarEntry('repo-deadbeef/outside.txt', 'not part of the plugin'),
])))
const gitEntry: MarketEntry = {
  name: 'demo',
  source: { source: 'git-subdir', url: 'https://github.com/acme/repo.git', path: 'pkg', sha: 'deadbeef' },
}
const market1 = new CcMarket('/unused/market.json', async url => {
  if (url !== 'https://codeload.github.com/acme/repo/tar.gz/deadbeef') throw new Error(`unexpected url ${url}`)
  return subtreeTar
})
const fetched = await market1.fetchPluginFiles(gitEntry, 'market@pin-1')
check('git-subdir keeps only the subtree',
  [...fetched.files.keys()].sort().join('|') === '.claude-plugin/plugin.json|skills/demo/SKILL.md'
  && fetched.files.get('.claude-plugin/plugin.json')?.toString().includes('"demo"'), [...fetched.files.keys()])
check('git-subdir pin is the sha', fetched.pin === 'deadbeef')

const marketTarball = gzipSync(new Uint8Array(Buffer.concat([
  ...tarEntry('claude-plugins-official-main/plugins/tiny/.claude-plugin/plugin.json', '{"name":"tiny"}'),
  ...tarEntry('claude-plugins-official-main/external_plugins/other/x.txt', 'x'),
])))
const pathEntry: MarketEntry = { name: 'tiny', source: './plugins/tiny' }
const market2 = new CcMarket('/unused/market.json', async url => {
  if (url !== 'https://codeload.github.com/anthropics/claude-plugins-official/tar.gz/refs/heads/main') {
    throw new Error(`unexpected url ${url}`)
  }
  return marketTarball
})
const fetched2 = await market2.fetchPluginFiles(pathEntry, 'market@pin-2')
check('in-repo path source strips the tarball root and prefix',
  [...fetched2.files.keys()].join('|') === '.claude-plugin/plugin.json' && fetched2.pin === 'market@pin-2')

// ---- manifest mcpServers → converter → plain mount record ----
const manifestServers = {
  github: { command: 'npx', args: ['-y', 'server-github'], env: { GITHUB_TOKEN: '${GITHUB_TOKEN}' } },
  docs: { type: 'http', url: 'https://mcp.example.com/mcp', headers: { Authorization: 'Bearer ${env:DOCS_TOKEN}' } },
}
const preview = convertMcpImport(JSON.stringify({ mcpServers: manifestServers }))
check('manifest mcpServers convert 1:1', preview.entries.length === 2 && preview.errors.length === 0, preview.errors)
const githubView = preview.entries.find(entry => entry.name === 'github')?.config
const githubPlain = githubView === undefined ? undefined : viewToPlain(githubView)
check('env reference rides as a !!js marker', (githubPlain?.env as Record<string, unknown>)?.GITHUB_TOKEN !== undefined
  && JSON.stringify((githubPlain?.env as Record<string, unknown>).GITHUB_TOKEN).includes('__jsExpr'), githubPlain?.env)
const docsView = preview.entries.find(entry => entry.name === 'docs')?.config
const docsPlain = docsView === undefined ? undefined : viewToPlain(docsView)
check('http header template rides as a !!js marker', JSON.stringify((docsPlain?.headers as Record<string, unknown>)?.Authorization).includes('process.env.DOCS_TOKEN'), docsPlain?.headers)

// ---- marketplace index parsing against the real snapshot ----
const root = dirname(fileURLToPath(import.meta.url))
const snapshotBytes = new Uint8Array(await readFile(join(root, 'market-remote.json')))
const entries = parseMarketIndex(snapshotBytes)
check('snapshot parses to 315 entries', entries.length === 315, entries.length)
const names = new Set(entries.map(entry => entry.name))
check('entry names are unique and present (chrome-devtools-mcp included)',
  names.size === entries.length && names.has('chrome-devtools-mcp') && names.has('frontend-design'))

// ---- refresh pin precision (HEAD sha via the API, timestamp fallback) ----
check('pin shapes: entry sha / market@HEAD are exact, timestamps are not',
  isExactPin('deadbeefdeadbeefdeadbeefdeadbeefdeadbeef')
  && isExactPin('market@deadbeefdeadbeefdeadbeefdeadbeefdeadbeef')
  && !isExactPin('market@2026-10-29T02:40:00.000Z'))

const indexJson = JSON.stringify({ plugins: [{ name: 'demo', source: './plugins/demo' }] })
const headJson = JSON.stringify({ sha: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef' })
const tempDir = await mkdtemp(join(tmpdir(), 'cc-market-'))
try {
  const withHead = new CcMarket(join(tempDir, 'a', 'market.json'), async url => {
    if (url.includes('api.github.com')) return new TextEncoder().encode(headJson)
    return new TextEncoder().encode(indexJson)
  })
  const pinned = await withHead.list(true)
  check('refresh pins the marketplace HEAD sha', pinned.pin === `market@deadbeefdeadbeefdeadbeefdeadbeefdeadbeef`, pinned.pin)

  const noHead = new CcMarket(join(tempDir, 'b', 'market.json'), async url => {
    if (url.includes('api.github.com')) throw new Error('rate limited')
    return new TextEncoder().encode(indexJson)
  })
  const fallback = await noHead.list(true)
  check('HEAD failure falls back to a timestamp pin', fallback.pin.startsWith('market@20') && !isExactPin(fallback.pin), fallback.pin)

  // a failed forced refresh serves the stale cache instead of erroring
  const once = new CcMarket(join(tempDir, 'c', 'market.json'), async url => {
    if (url.includes('api.github.com')) return new TextEncoder().encode(headJson)
    return new TextEncoder().encode(indexJson)
  })
  await once.list(true)
  const offline = new CcMarket(join(tempDir, 'c', 'market.json'), async () => { throw new Error('offline') })
  const stale = await offline.list(true)
  check('forced refresh offline serves the stale cache', stale.pin === pinned.pin && stale.entries.length === 1)
} finally {
  await rm(tempDir, { recursive: true, force: true })
}

// ---- listServerRows: read-only MCP rows of enabled plugins ----
const storeDir = await mkdtemp(join(tmpdir(), 'cc-store-'))
try {
  const pluginFiles = new Map<string, Buffer>([
    ['.claude-plugin/plugin.json', Buffer.from(JSON.stringify({
      name: 'demo', version: '1.0.0',
      mcpServers: {
        demohttp: { type: 'http', url: 'https://mcp.example.com/mcp', headers: { 'X-Api-Token': 'secret' } },
      },
    }))],
    ['skills/demo/SKILL.md', Buffer.from('---\nname: demo\ndescription: d\n---\nbody')],
  ])
  // Structural ctx: a capturing skills registry, and ctx.plugin always fails so
  // mounts land in mountErrors — exactly the surfaced-as-failed path the rows carry.
  const captured: { provider?: FakeProvider } = {}
  const fakeCtx = fakeContext(skillRegistryCapturing(captured))
  const store = new CcPluginStore(fakeCtx as never, {
    async fetchPluginFiles() { return { files: pluginFiles, pin: 'deadbeef' } },
  }, { baseDir: storeDir, reservedNames: () => [], onChanged: () => undefined })
  await new Promise(resolve => { setTimeout(resolve, 20) }) // let the constructor's load() settle
  await store.install({ name: 'demo' } as MarketEntry, 'market@pin-1')
  check('cc skills reach the ctx.skills provider through inject',
    captured.provider?.name === 'cc-plugins' && (await captured.provider.list({})).some(skill =>
      skill.name === 'demo' && skill.source === 'claude-plugin' && skill.rank === 550), captured.provider)
  const demoSkill = ((await captured.provider!.list({})) as Array<{ name: string; path?: string; resourceBase?: { kind: string; path: string } }>).find(skill => skill.name === 'demo')
  check('provider entries carry the instruction file path and resource base (open-folder button, relative resources)',
    isAbsolute(demoSkill?.path ?? '') && (demoSkill?.path ?? '').endsWith(join('skills', 'demo', 'SKILL.md'))
      && demoSkill?.resourceBase?.kind === 'directory' && demoSkill.resourceBase.path === dirname(demoSkill.path ?? ''), demoSkill)
  const rows = await store.listServerRows()
  check('plugin server row carries owning plugin + masked view',
    rows.length === 1 && rows[0].plugin === 'demo' && rows[0].serverName === 'demohttp'
      && rows[0].view?.transport === 'streamable-http' && rows[0].view?.url === 'https://mcp.example.com/mcp'
      && rows[0].view?.headers?.['X-Api-Token'] === null, rows)
  check('unmountable plugin server surfaces as failed with its error',
    rows[0]?.status === 'failed' && rows[0]?.error !== undefined, rows[0])
  await store.setEnabled('demo', false)
  check('disabled plugins contribute no rows', (await store.listServerRows()).length === 0)
  await store.close()
} finally {
  await rm(storeDir, { recursive: true, force: true })
}

// ---- plugin-root .mcp.json: wrapped and bare forms, plus registry self-heal ----
const storeDir2 = await mkdtemp(join(tmpdir(), 'cc-store-dotmcp-'))
try {
  // The two official layouts that recorded no servers before .mcp.json was read:
  // context7 (mcpServers wrapper, Claude Code's `type: http`) and playwright (bare map).
  const wrappedFiles = new Map<string, Buffer>([
    ['.claude-plugin/plugin.json', Buffer.from('{"name":"ctx7","description":"d"}')],
    ['.mcp.json', Buffer.from(JSON.stringify({ mcpServers: { ctx7: { type: 'http', url: 'https://mcp.example.com/mcp' } } }))],
  ])
  const bareFiles = new Map<string, Buffer>([
    ['.claude-plugin/plugin.json', Buffer.from('{"name":"pw","description":"d"}')],
    ['.mcp.json', Buffer.from(JSON.stringify({ pw: { command: 'npx', args: ['@playwright/mcp@latest'] } }))],
  ])
  const byName = new Map([['ctx7', wrappedFiles], ['pw', bareFiles]])
  const fakeCtx = fakeContext()
  const store = new CcPluginStore(fakeCtx as never, {
    async fetchPluginFiles(entry: MarketEntry) { return { files: byName.get(entry.name) as Map<string, Buffer>, pin: 'market@pin' } },
  }, { baseDir: storeDir2, reservedNames: () => [], onChanged: () => undefined })
  await new Promise(resolve => { setTimeout(resolve, 20) })
  const ctx7 = await store.install({ name: 'ctx7' } as MarketEntry, 'market@pin')
  const pw = await store.install({ name: 'pw' } as MarketEntry, 'market@pin')
  check('install records servers from a wrapped .mcp.json', ctx7.servers.join() === 'ctx7', ctx7)
  check('install records servers from a bare .mcp.json', pw.servers.join() === 'pw', pw)
  const rows = await store.listServerRows()
  const ctx7Row = rows.find(row => row.serverName === 'ctx7')
  const pwRow = rows.find(row => row.serverName === 'pw')
  check('.mcp.json servers become MCP rows with the right transport',
    rows.length === 2 && ctx7Row?.view?.transport === 'streamable-http'
      && pwRow?.view?.transport === 'stdio' && pwRow?.view?.command === 'npx', rows)
  await store.close()

  // A registry written by the older build: serverNames empty although .mcp.json is on disk.
  const registryPath = join(storeDir2, 'registry.json')
  type RegistryOnDisk = { plugins: { name: string; serverNames: string[] }[] }
  const stale = JSON.parse(await readFile(registryPath, 'utf8')) as RegistryOnDisk
  for (const plugin of stale.plugins) plugin.serverNames = []
  await writeFile(registryPath, JSON.stringify(stale))
  const healed = new CcPluginStore(fakeCtx as never, {
    async fetchPluginFiles() { throw new Error('load path never downloads') },
  }, { baseDir: storeDir2, reservedNames: () => [], onChanged: () => undefined })
  const settled = await waitFor(async () => (JSON.parse(await readFile(registryPath, 'utf8')) as RegistryOnDisk).plugins.every(plugin => plugin.serverNames.length === 1))
  check('load heals serverNames from the manifests on disk',
    settled && healed.installedByName('ctx7')?.serverNames.join() === 'ctx7' && healed.installedByName('pw')?.serverNames.join() === 'pw',
    healed.installed())
  check('healed plugins list as MCP rows', (await healed.listServerRows()).length === 2)
  await healed.close()
} finally {
  await rm(storeDir2, { recursive: true, force: true })
}

// ---- storedPayload: a save keeps what another writer (the connectors manager) put on the row ----
{
  // A row the connectors manager wrote: `oauth` and the mcp-client tuning keys are not the editor's.
  const existing = {
    serverName: 'ctx7', transport: 'streamable-http', url: 'https://mcp.example.com/mcp',
    oauth: { clientId: 'abc', scope: ['read'] }, reconnect: { maxAttempts: 5 }, toolLoading: 'on-demand',
    startupTimeoutMs: 20000, headers: { Authorization: 'Bearer secret' },
  }
  const edited = storedPayload({
    transport: 'streamable-http', serverName: 'ctx7', url: 'https://mcp.example.com/v2', headers: { Authorization: null },
  }, existing)
  check('same-transport save keeps oauth / reconnect / toolLoading / startupTimeoutMs',
    JSON.stringify(edited.oauth) === JSON.stringify(existing.oauth) && edited.reconnect === existing.reconnect
      && edited.toolLoading === 'on-demand' && edited.startupTimeoutMs === 20000, edited)
  check('same-transport save applies the edit and resolves masked secrets from the row',
    edited.url === 'https://mcp.example.com/v2' && (edited.headers as Record<string, unknown>).Authorization === 'Bearer secret', edited)
  const switched = storedPayload({ transport: 'stdio', serverName: 'ctx7', command: 'npx', args: ['x'] }, existing)
  check('transport switch rebuilds the config without http-only leftovers',
    !('oauth' in switched) && !('url' in switched) && !('headers' in switched) && switched.command === 'npx', switched)
  const cleared = storedPayload({ transport: 'stdio', serverName: 's', command: 'node' }, { transport: 'stdio', serverName: 's', command: 'node', args: ['a'], cwd: '/x' })
  check('editor-owned keys the view no longer carries are dropped', !('args' in cleared) && !('cwd' in cleared), cleared)
}

// ---- live connection status of plugin-mounted servers (0.3.0 McpClientHost path) ----
{
  interface FakeHandle { current(): ConnectionStatusLike; onChange?(callback: () => void): () => void }
  let live: ConnectionStatusLike = { state: 'connecting', attempt: 0 }
  let changeListener: (() => void) | undefined
  let resolveReady: (handle: FakeHandle) => void = () => undefined
  const mountedConfigs: unknown[] = []
  const hostModule = {
    McpClientHost: class {
      constructor(ctx: { provided: string[] }) { ctx.provided.push('mcpClientHost') }
      mount(config: unknown) {
        mountedConfigs.push(config)
        return {
          ready: new Promise<FakeHandle>(resolve => { resolveReady = resolve }),
          dispose: async () => undefined,
        }
      }
    },
  }
  const provided: string[] = []
  const ctx = {
    reflect: { provide: () => undefined },
    provided,
    plugin: () => { throw new Error('must mount through the host') },
  }
  let readyCalls = 0
  let changeCalls = 0
  const mounts = new ServerMounts(ctx as unknown as Context, hostModule)
  const mount = mounts.mount({ serverName: 'ctx7' }, () => { readyCalls += 1 }, () => { changeCalls += 1 })
  check('mounts through the 0.3.0 host, registering it once on the context',
    mountedConfigs.length === 1 && provided.length === 1 && (mountedConfigs[0] as { serverName: string }).serverName === 'ctx7')
  check('a host instance still activating reads as connecting', resolveStatus(true, mount.facts(0)) === 'connecting' && rowError(mount.facts(0)) === undefined)

  resolveReady({
    current: () => live,
    onChange: callback => { changeListener = callback; return () => undefined },
  })
  await Promise.resolve()
  check('activation reports readiness once', readyCalls === 1 && changeCalls === 0)

  live = { state: 'reconnecting', attempt: 3, maxAttempts: 10, lastError: 'HTTP 401 Unauthorized' }
  check('a reconnecting row says so instead of connecting', resolveStatus(true, mount.facts(0)) === 'reconnecting')
  check('the retry position and last error form the diagnostic line', rowError(mount.facts(0)) === 'retry 3/10 · HTTP 401 Unauthorized', rowError(mount.facts(0)))
  changeListener?.()
  check('every status transition reaches the change hook', changeCalls === 1)

  live = { state: 'failed', reason: 'gave-up', lastError: 'HTTP 401 Unauthorized' }
  check('gave up → failed with the last error', resolveStatus(true, mount.facts(0)) === 'failed' && rowError(mount.facts(0)) === 'HTTP 401 Unauthorized')
  live = { state: 'waiting-authorization', reason: 'rejected', lastError: 'MCP OAuth requires authorization: rejected' }
  check('OAuth-gated → authorization required', resolveStatus(true, mount.facts(0)) === 'authorization')
  live = { state: 'waiting-credentials', lastError: 'missing TOKEN' }
  check('missing template value → credentials required', resolveStatus(true, mount.facts(0)) === 'credentials')
  live = { state: 'connected', toolCount: 4, connectedAt: 0 }
  check('connected with tools', resolveStatus(true, mount.facts(0)) === 'connected' && rowError(mount.facts(0)) === undefined)
  check('a disabled row stays disabled whatever the connection says', resolveStatus(false, mount.facts(0)) === 'disabled')

  // Without a host (0.2.x) servers mount as bare fibers and only the fiber state is observable.
  const fibers: unknown[] = []
  const bareCtx = { plugin: (module: object, config: unknown) => { fibers.push(config); return { state: 2, dispose: async () => undefined } } }
  const bare = new ServerMounts(bareCtx as unknown as Context, {} as McpClientModuleLike)
  const fiber = bare.mount({ serverName: 'x' }, () => undefined, () => undefined)
  check('no host published → bare ctx.plugin mount, active + 0 tools still reads as connecting',
    fibers.length === 1 && resolveStatus(true, fiber.facts(0)) === 'connecting')
  check('a context that cannot register the service falls back to bare fibers',
    new ServerMounts({ plugin: () => ({ state: 2, dispose: async () => undefined }) } as unknown as Context, hostModule)
      .mount({}, () => undefined, () => undefined).connection() === undefined)
}

// ---- the cards really render the hand-edit / open-folder controls (server-side render of the real components) ----
{
  // Bundled under the repo's node_modules so its externalized `react` resolves from there.
  const out = join(root, '..', 'node_modules', '.cache', `cap-ssr-cards-${process.pid}.mjs`)
  await mkdir(dirname(out), { recursive: true })
  await build({
    entryPoints: [join(root, 'ssr-cards.tsx')], outfile: out, bundle: true, platform: 'node', format: 'esm',
    // The real primitives package is a browser `__ModuleLoader__` bundle; the cards only need Tag and Switch.
    alias: { '@deepseek-ai/dsh-client-ui-primitives': join(root, 'ssr-primitives-stub.tsx') },
    loader: { '.css': 'empty' }, external: ['react', 'react-dom'], jsx: 'automatic', logLevel: 'silent',
    define: { __CAP_VERSION__: '"test"' },
  })
  const { McpCard, SkillCard } = await import(pathToFileURL(out).href) as typeof import('../src/client/CapabilitiesPage.tsx')
  await rm(out, { force: true })
  const { renderToStaticMarkup } = await import('react-dom/server')
  const { createElement } = await import('react')
  const t = (key: string, params?: Record<string, unknown>): string => {
    let text: string = (zh as Record<string, string>)[key] ?? key
    for (const [name, value] of Object.entries(params ?? {})) text = text.replaceAll(`{${name}}`, String(value))
    return text
  }
  const noop = (): void => undefined
  const actions = {} as CapabilitiesActions
  const runAction = async () => true
  const render = (component: Parameters<typeof createElement>[0], props: Record<string, unknown>): string =>
    renderToStaticMarkup(createElement(component, props))

  const skillRow = (extra: Partial<SkillEntry>): SkillEntry => ({
    name: 'frontend-design', description: 'd', source: 'claude-plugin', scope: 'plugin', path: 'C:/x/skills/frontend-design/SKILL.md',
    modelInvocable: true, userInvocable: true, writable: false, ...extra,
  })
  const html = render(SkillCard, { t, row: skillRow({}), actions, runAction, onNotice: noop, onOpen: noop })
  check('a read-only CC-plugin skill card renders no per-skill open-folder button (the toolbar scope menu replaced it)', !html.includes('打开文件夹'), html.slice(0, 200))
  const writableHtml = render(SkillCard, { t, row: skillRow({ scope: 'user', source: 'user-dsh', writable: true }), actions, runAction, onNotice: noop, onOpen: noop })
  check('a writable skill card keeps edit/export and carries no open-folder button',
    !writableHtml.includes('打开文件夹') && writableHtml.includes('>编辑<') && writableHtml.includes('下载'), writableHtml.slice(0, 200))
  const brokenHtml = render(SkillCard, { t, row: skillRow({ error: 'bad front matter' }), actions, runAction, onNotice: noop, onOpen: noop })
  check('a broken skill renders neither open-folder nor edit buttons', !brokenHtml.includes('打开文件夹') && !brokenHtml.includes('>编辑<'))

  const mcpRow = (extra: Partial<McpServerEntry>): McpServerEntry => ({
    id: 'cc/x/y', serverName: 'y', scope: 'plugin', transport: 'stdio', summary: '', enabled: true, status: 'stopped', managed: false, ...extra,
  })
  const card = (row: McpServerEntry): string => render(McpCard, { t, row, projectRoot: 'C:/p', actions, runAction, onNotice: noop, onOpen: noop })
  check('a managed (profile) MCP card renders the open-folder button for its scope',
    card(mcpRow({ id: 'mcp-a', scope: 'profile', managed: true })).includes('打开文件夹') && card(mcpRow({ id: 'mcp-a', scope: 'profile', managed: true })).includes('MCP 配置所在的文件夹'))
  check('a read-only CC-plugin MCP card renders no open-folder button', !card(mcpRow({})).includes('打开文件夹'))
}

if (failures > 0) {
  console.log(`\n${String(failures)} FAILURES`)
  process.exitCode = 1
} else {
  console.log('\nall m6 checks passed')
}
