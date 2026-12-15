/**
 * Stand-in for `@deepseek-ai/dsh-client-ui-primitives` in the M6 server-side render check: the real
 * package is a browser `__ModuleLoader__` bundle, while the cards under test only need `Tag` and
 * `Switch` to render their own children.
 */
import type { ReactNode } from 'react'

export function Tag({ children }: { children?: ReactNode }): ReactNode {
  return <span className="tag-stub">{children}</span>
}

export function Switch({ checked, label }: { checked?: boolean; label?: string }): ReactNode {
  return <input className="switch-stub" type="checkbox" readOnly checked={checked ?? false} aria-label={label} />
}
