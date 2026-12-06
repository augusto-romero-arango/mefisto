// Typecheck de los gates TDD internos (MEF-ADR-0059 decision 3): `tsc` del toolchain fijado sobre
// el tsconfig del worktree. El toolchain vive en `node_modules/` de la raiz del repo (no se
// versiona); si falta se instala, y si no se puede el gate queda no disponible, nunca verde.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { RunCommand } from './mefisto-test-run.mts'

/** Las mismas versiones que `docs/desarrollo-del-plugin.md` y `typescript.yml`; un test lo vigila. */
export const TOOLCHAIN = { typescript: '7.0.2', typesNode: '22.20.5' } as const

export type TypecheckResult = { status: 'pass' | 'fail' | 'unavailable'; output: string }

export interface TypecheckRequest {
  /** Checkout principal: su `node_modules/` es ancestro de `.mefisto/worktrees/*`. */
  repoRoot: string
  worktree: string
  run: RunCommand
}

export function toolchainInstallArgs(): string[] {
  return ['install', '--no-save', '--no-package-lock', `typescript@${TOOLCHAIN.typescript}`, `@types/node@${TOOLCHAIN.typesNode}`]
}

function installedVersion(repoRoot: string, name: string): string | null {
  try {
    const manifest = JSON.parse(readFileSync(join(repoRoot, 'node_modules', name, 'package.json'), 'utf8')) as { version?: unknown }
    return typeof manifest.version === 'string' ? manifest.version : null
  } catch {
    return null
  }
}

function toolchainReady(repoRoot: string): boolean {
  return (
    installedVersion(repoRoot, 'typescript') === TOOLCHAIN.typescript && installedVersion(repoRoot, join('@types', 'node')) === TOOLCHAIN.typesNode
  )
}

export function typecheck(request: TypecheckRequest): TypecheckResult {
  const { repoRoot, worktree, run } = request
  if (!toolchainReady(repoRoot)) {
    const args = toolchainInstallArgs()
    const install = run('npm', args, { cwd: repoRoot })
    if (install.status !== 0 || !toolchainReady(repoRoot)) {
      return {
        status: 'unavailable',
        output: `No se pudo instalar el toolchain de tipos en ${repoRoot} (npm ${args.join(' ')}).\n${install.stdout}${install.stderr}`,
      }
    }
  }
  const nodeModules = join(repoRoot, 'node_modules')
  // --typeRoots: los tipos de Node se resuelven aunque el worktree no cuelgue de la raiz.
  const result = run(
    process.execPath,
    [join(nodeModules, 'typescript', 'bin', 'tsc'), '-p', join(worktree, 'src', 'internal', 'tsconfig.json'), '--typeRoots', join(nodeModules, '@types')],
    { cwd: worktree },
  )
  return { status: result.status === 0 ? 'pass' : 'fail', output: `${result.stdout}${result.stderr}` }
}
