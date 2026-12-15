/**
 * mcpServers documents dsh never reads but a Claude Code user expects it to:
 * `$DSH_HOME/mcp.json` and a project's `.mcp.json`. dsh mounts MCP servers
 * only from loader rows, so a server that lives in either file is silently
 * dead — the panel surfaces it with an import hint (DESIGN.md §7). Pure
 * helpers: the service owns the I/O, the smoke test owns these.
 */

import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { convertMcpImport } from './import-mcp.ts'
import type { UnmanagedMcp } from './types.ts'

/** One place a list request looks for an unmanaged document. */
export interface UnmanagedCandidate {
  readonly layer: UnmanagedMcp['layer']
  readonly file: string
}

/** The candidates for one list request: the home file, plus the project's when one is selected. */
export function unmanagedCandidates(home: string, projectRoot: string | undefined): UnmanagedCandidate[] {
  return [
    { layer: 'home', file: join(home, 'mcp.json') },
    ...(projectRoot === undefined ? [] : [{ layer: 'project' as const, file: join(projectRoot, '.mcp.json') }]),
  ]
}

/** The one candidate a layer names; undefined for an unknown layer. */
export function candidateOfLayer(candidates: readonly UnmanagedCandidate[], layer: UnmanagedMcp['layer']): UnmanagedCandidate | undefined {
  return candidates.find(candidate => candidate.layer === layer)
}

/**
 * Server names a document would import as (slugged the way the import
 * converter slugs them); a document the converter rejects reads as empty.
 */
export function importableServerNames(text: string): string[] {
  let preview
  try {
    preview = convertMcpImport(text)
  } catch {
    return []
  }
  return preview.entries.map(entry => entry.config.serverName)
}

/** Content hash a dismissal is keyed by, so an edited document surfaces again. */
export function contentKey(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

/** Parse the dismissal record (`{ file: contentKey }`); anything else reads as empty. */
export function readDismissed(text: string | undefined): Readonly<Record<string, string>> {
  if (text === undefined) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return {}
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
  const out: Record<string, string> = {}
  for (const [file, key] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof key === 'string') out[file] = key
  }
  return out
}

/**
 * The hint one candidate yields: its still-unowned server names, or undefined
 * when the document has none or the user dismissed this exact content.
 */
export function unmanagedHint(
  candidate: UnmanagedCandidate,
  text: string,
  taken: ReadonlySet<string>,
  dismissed: Readonly<Record<string, string>>,
): UnmanagedMcp | undefined {
  if (dismissed[candidate.file] === contentKey(text)) return undefined
  const serverNames = importableServerNames(text).filter(name => !taken.has(name))
  return serverNames.length === 0 ? undefined : { layer: candidate.layer, file: candidate.file, serverNames }
}

/** Serialize a dismissal record; the one file's entry is set or, with `undefined`, dropped. */
export function withDismissed(
  dismissed: Readonly<Record<string, string>>,
  file: string,
  key: string | undefined,
): Record<string, string> {
  const next: Record<string, string> = {}
  for (const [entry, value] of Object.entries(dismissed)) {
    if (entry !== file) next[entry] = value
  }
  if (key !== undefined) next[file] = key
  return next
}
