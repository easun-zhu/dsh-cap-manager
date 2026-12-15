/**
 * The MCP layer files behind the editor: one per file-backed scope — the
 * global and profile `cordis.patch.yml` loader patches (DESIGN.md §4) and a
 * project's `.dsh/mcp.yml` (§5.3). "Open the file" writes a commented scaffold
 * first when the layer has never been written, so the editor lands on a valid
 * document instead of a missing path.
 */

import { mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'

/** The scopes whose MCP servers live in exactly one editable file. */
export type FileScope = 'global' | 'profile' | 'project'

const PATCH_SCAFFOLD = [
  '# dsh loader patch for this layer. Each list item is an `- insert:` list of rows;',
  '# the manager adds one row per MCP server, and dsh recomposes the profile when the file changes.',
  '#   - insert:',
  "#       - id: mcp-my-server",
  "#         name: '@deepseek-ai/dsh-mcp-client'",
  '#         config:',
  '#           serverName: my-server',
  '#           transport: stdio',
  '#           command: npx',
  "#           args: ['-y', '@modelcontextprotocol/server-everything']",
  '[]',
  '',
].join('\n')

const PROJECT_SCAFFOLD = [
  '# Managed by dsh-cap-manager; hand edits are picked up live.',
  '# One entry per server; `enabled: false` keeps it in the file unmounted.',
  '#   my-server:',
  '#     transport: stdio',
  '#     command: npx',
  "#     args: ['-y', '@modelcontextprotocol/server-everything']",
  'mcpServers: {}',
  '',
].join('\n')

/** A valid, commented first document for one scope's file. */
export function layerFileScaffold(scope: FileScope): string {
  return scope === 'project' ? PROJECT_SCAFFOLD : PATCH_SCAFFOLD
}

/**
 * Make sure `file` exists as a valid document for `scope`: an absent file is
 * created with the scaffold (and its directory), an existing one is left alone.
 */
export async function ensureLayerFile(file: string, scope: FileScope): Promise<'present' | 'created'> {
  try {
    await readFile(file, 'utf8')
    return 'present'
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  await mkdir(dirname(file), { recursive: true })
  await writeFileAtomic(file, layerFileScaffold(scope), { mode: 0o600 })
  return 'created'
}

/** Name of the layer file, for notices. */
export function layerFileName(scope: FileScope): string {
  return scope === 'project' ? '.dsh/mcp.yml' : 'cordis.patch.yml'
}
