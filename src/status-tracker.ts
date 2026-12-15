/**
 * Adapter deriving per-server live status: loader fiber states plus the
 * `mcp__<serverName>__*` tool population from the tools registry.
 *
 * Upstream API references for this plugin concentrate here (DESIGN.md §11):
 * ctx.loader.entries() fiber states and ctx.tools.getAll() (named definitions() before 0.3.0-rc). Cordis
 * `Fiber.state` is the numeric FiberState enum (PENDING=0 … UNLOADING=5), so
 * both numeric and (defensively) legacy-string states map to one name; the
 * startup error lives in the fiber's private `_error`, read structurally.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { McpStatus } from './types.ts'

/** Structural view of a Cordis fiber as reachable from loader entries or ctx.plugin(). */
export interface FiberLike {
  readonly state?: number | string
  readonly _error?: unknown
}

/** Structural view of one loader entry row. */
interface LoaderEntryLike {
  readonly id: string
  readonly fiber?: FiberLike
}

/** Structural view of the loader registry service. */
interface LoaderLike {
  entries(): readonly LoaderEntryLike[]
}

/** Structural view of one registered tool definition. */
interface ToolDefinitionLike {
  readonly name: string
}

/**
 * Structural view of the tools registry service. The listing method was
 * renamed `definitions` → `getAll` in 0.3.0-rc; both shapes are accepted and
 * the caller uses whichever the running runtime exposes.
 */
interface ToolsLike {
  getAll?(scope?: unknown): readonly ToolDefinitionLike[]
  definitions?(scope?: unknown): readonly ToolDefinitionLike[]
}

/**
 * Registered tool definitions through whichever listing API the runtime
 * exposes: `getAll` (0.3.0-rc+), else `definitions` (0.2.x). Undefined when
 * neither exists (0.2.1-rc.x) or the root registry is momentarily unavailable
 * (0.3.0 `getAll` throws while its root unloads).
 */
function listToolDefinitions(tools: ToolsLike): readonly ToolDefinitionLike[] | undefined {
  const list = typeof tools.getAll === 'function' ? tools.getAll
    : typeof tools.definitions === 'function' ? tools.definitions
    : undefined
  if (list === undefined) return undefined
  try {
    return list.call(tools)
  } catch {
    return undefined
  }
}

/** Live facts for one MCP server, before status resolution. */
export interface RowFacts {
  readonly fiberState: string | undefined
  readonly fiberError: string | undefined
  /** Registered tool count; undefined when the runtime exposes no tool listing. */
  readonly toolCount: number | undefined
  /** The 0.3.0 connection status of a plugin-mounted instance; undefined for loader rows and on 0.2.x. */
  readonly connection?: ConnectionStatusLike
}

/** Structural view of the connection status `@deepseek-ai/dsh-mcp-client` publishes per mounted instance (0.3.0). */
export interface ConnectionStatusLike {
  readonly state: 'closed' | 'connecting' | 'connected' | 'reconnecting' | 'failed' | 'waiting-authorization' | 'waiting-credentials'
  readonly lastError?: string
  readonly attempt?: number
  readonly maxAttempts?: number
}

interface StatusHandleLike {
  current(): ConnectionStatusLike
  onChange?(callback: (status: ConnectionStatusLike) => void): () => void
}

/** Structural view of the 0.3.0 `McpClientHost` service: `mount()` returns an instance whose readiness yields that status handle. */
export interface McpClientHostLike {
  mount(config: unknown): { ready: Promise<StatusHandleLike>; dispose(): Promise<unknown> }
}

/** Structural view of the mcp-client module namespace; 0.2.x publishes no `McpClientHost`. */
export interface McpClientModuleLike {
  readonly McpClientHost?: new (ctx: Context) => McpClientHostLike
}

interface DisposableFiber extends FiberLike {
  dispose(): Promise<unknown>
}

/**
 * Mounts servers under one context through the 0.3.0 `McpClientHost`, whose instances
 * hand out their connection status; without that host (0.2.x, or a context that cannot
 * register the service) servers mount as bare fibers and only their state is observable.
 */
export class ServerMounts {
  private host: McpClientHostLike | undefined
  private resolved = false
  private readonly ctx: Context
  private readonly module: McpClientModuleLike

  constructor(ctx: Context, module: McpClientModuleLike) {
    this.ctx = ctx
    this.module = module
  }

  /** Mount one parsed config; `onReady` fires once the instance activated, `onChange` on every later status transition. */
  mount(config: unknown, onReady: () => void, onChange: () => void): ServerMount {
    const host = this.resolveHost()
    if (host !== undefined) {
      const instance = host.mount(config)
      return new ServerMount(instance, undefined, instance.ready, onReady, onChange)
    }
    const fiber = (this.ctx as unknown as { plugin(module: object, config: unknown): DisposableFiber }).plugin(this.module as object, config)
    return new ServerMount(fiber, fiber, Promise.resolve(undefined), onReady, onChange)
  }

  private resolveHost(): McpClientHostLike | undefined {
    if (this.resolved) return this.host
    this.resolved = true
    const Host = this.module.McpClientHost
    if (Host !== undefined) {
      try {
        this.host = new Host(this.ctx)
      } catch {
        /* a context without `reflect` (tests) keeps bare fibers */
      }
    }
    return this.host
  }
}

/** One mounted server: its disposable (fiber or host instance) and, once known, its connection status. */
export class ServerMount {
  private status: StatusHandleLike | undefined
  private readonly disposable: { dispose(): Promise<unknown> }
  /** The bare fiber (0.2.x path) whose state stands in for a connection status; absent for host instances. */
  private readonly fiber: DisposableFiber | undefined

  constructor(
    disposable: { dispose(): Promise<unknown> },
    fiber: DisposableFiber | undefined,
    ready: Promise<StatusHandleLike | undefined>,
    onReady: () => void,
    onChange: () => void,
  ) {
    this.disposable = disposable
    this.fiber = fiber
    void ready.then(handle => {
      if (handle === undefined) return
      this.status = handle
      handle.onChange?.(() => onChange())
      onReady()
    }, () => undefined /* the caller's own activation failure surfaces as a mount error */)
  }

  /** The live connection status, once the 0.3.0 host handed it over. */
  connection(): ConnectionStatusLike | undefined {
    return this.status?.current()
  }

  facts(toolCount: number | undefined): RowFacts {
    const connection = this.connection()
    if (connection !== undefined) return { fiberState: undefined, fiberError: undefined, toolCount, connection }
    // Bare fibers report their own state; a host instance that is still activating reads as loading.
    const fiberState = this.fiber === undefined ? 'loading' : stateName(this.fiber.state)
    const fiberError = this.fiber === undefined ? undefined : errorMessage(this.fiber._error)
    return { fiberState, fiberError, toolCount }
  }

  dispose(): Promise<unknown> {
    return this.disposable.dispose()
  }
}

/** Normalize a cordis FiberState (numeric enum or string) to one name. */
function stateName(state: number | string | undefined): string | undefined {
  switch (state) {
    case 0: case 'pending': return 'pending'
    case 1: case 'loading': return 'loading'
    case 2: case 'active': return 'active'
    case 3: case 'failed': return 'failed'
    case 4: case 'disposed': return 'disposed'
    case 5: case 'unloading': return 'unloading'
    default: return typeof state === 'string' ? state : undefined
  }
}

/** Count registered `mcp__<serverName>__*` tools for the given names; undefined when the runtime's tools service has no listing API (0.2.1-rc.x). */
export function collectToolCounts(ctx: Context, serverNames: readonly string[]): Map<string, number> | undefined {
  const tools = ctx.get('tools') as ToolsLike | undefined
  if (tools === undefined) return undefined
  const definitions = listToolDefinitions(tools)
  if (definitions === undefined) return undefined
  const counts = new Map<string, number>(serverNames.map(name => [name, 0]))
  for (const definition of definitions) {
    const match = /^mcp__([A-Za-z0-9_-]{1,32})__/.exec(definition.name)
    if (match === null) continue
    const current = counts.get(match[1])
    if (current !== undefined) counts.set(match[1], current + 1)
  }
  return counts
}

/** Collect fiber state and tool counts for the given server ids and names. */
export function collectRowFacts(ctx: Context, rows: readonly { id: string; serverName: string }[]): Map<string, RowFacts> {
  const facts = new Map<string, RowFacts>()

  const loader = ctx.get('loader') as LoaderLike | undefined
  const states = new Map<string, { state: string | undefined; error: string | undefined }>()
  if (loader !== undefined) {
    for (const entry of loader.entries()) {
      states.set(entry.id, {
        state: stateName(entry.fiber?.state),
        error: errorMessage(entry.fiber?._error),
      })
    }
  }

  const toolCounts = collectToolCounts(ctx, rows.map(row => row.serverName))
  for (const row of rows) {
    const state = states.get(row.id)
    facts.set(row.id, {
      fiberState: state?.state,
      fiberError: state?.error,
      toolCount: toolCounts?.get(row.serverName),
    })
  }
  return facts
}

/** Resolve the display status of one row from its facts and enabled flag. */
export function resolveStatus(enabled: boolean, facts: RowFacts | undefined): McpStatus {
  if (!enabled) return 'disabled'
  if (facts === undefined) return 'stopped'
  // The 0.3.0 connection status is authoritative: with failOnStartupError off the fiber stays
  // active while the client reconnects or has given up, which no fiber state shows.
  switch (facts.connection?.state) {
    case 'connected': return 'connected'
    case 'connecting': return 'connecting'
    case 'reconnecting': return 'reconnecting'
    case 'failed': return 'failed'
    case 'waiting-authorization': return 'authorization'
    case 'waiting-credentials': return 'credentials'
    case 'closed': return 'stopped'
    default: break
  }
  // Without a connection status (loader rows, 0.2.x) the fiber state and tool count decide.
  switch (facts.fiberState) {
    case 'active': return facts.toolCount === undefined || facts.toolCount > 0 ? 'connected' : 'connecting'
    case 'failed': return 'failed'
    case 'loading': case 'pending': return 'connecting'
    case 'disposed': case 'unloading': return 'stopped'
    default: return facts.toolCount !== undefined && facts.toolCount > 0 ? 'connected' : 'stopped'
  }
}

/** The diagnostic line of one row: the connection's last error (with its retry position) first, else the fiber's startup error. */
export function rowError(facts: RowFacts | undefined): string | undefined {
  if (facts === undefined) return undefined
  const live = facts.connection
    if (live === undefined) return facts.fiberError
    const detail = live.lastError ?? ''
    if (live.state === 'reconnecting' && live.attempt !== undefined && live.maxAttempts !== undefined) {
      return `retry ${live.attempt}/${live.maxAttempts}${detail === '' ? '' : ` · ${detail}`}`
    }
    return detail === '' ? facts.fiberError : detail
}

function errorMessage(error: unknown): string | undefined {
  if (error instanceof Error) return error.message
  if (typeof error === 'string' && error !== '') return error
  return undefined
}
