// Rutas de test del plugin, la frontera de lo ejecutable entre tooling y TDD, y los tests que
// cubren un cambio (MEF-ADR-0059 decisiones 1 y 3). Las rutas son relativas a la raiz del repo,
// con `/`.

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, normalize, relative, sep } from 'node:path'

/** Raices de la suite de `node --test` (MEF-ADR-0057 seccion 8): cada una con su carpeta `tests/`. */
export const TEST_ROOTS: readonly string[] = ['scripts/tests/', '.claude/scripts/tests/', 'src/published/scripts/tests/', 'src/runtime/tests/']

/** Globs de la suite completa, en el orden de `docs/desarrollo-del-plugin.md`. */
export const SUITE_GLOBS: readonly string[] = ['.claude/scripts/**/*.test.mts', 'scripts/**/*.test.mts', 'src/**/*.test.mts']

/** Corre siempre en el verde dirigido: integridad de skills, agentes y assets. */
export const GUARDS_TEST = 'scripts/tests/guards.test.mts'

const EXECUTABLE = /\.(mts|ts|tsx|mjs|js|cjs|cts)$/
const MOD_TEST = /\.test\.(mts|ts)$/
const FIXTURES = /(^|\/)fixtures\//
const RUNNABLE = /\.test\.mts$/
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*)['"]([^'"]+)['"]/g

const posix = (path: string): string => path.split(sep).join('/')

/** Archivos de test: la especificacion que el implementer nunca toca (MEF-ADR-0060 decision 4). */
export function isTestFile(path: string): boolean {
  return MOD_TEST.test(path) && !FIXTURES.test(path)
}

/** Tests, sus helpers y fixtures. */
export function isTestPath(path: string): boolean {
  return TEST_ROOTS.some((root) => path.startsWith(root)) || MOD_TEST.test(path) || (path.startsWith('src/') && FIXTURES.test(path))
}

/** Lo que corre `node --test` con los globs de la suite: los tests de mods usan otro runner. */
export function isRunnableTestFile(path: string): boolean {
  return RUNNABLE.test(path) && TEST_ROOTS.some((root) => path.startsWith(root))
}

/** Codigo ejecutable: entra por TDD, nunca por `/mefisto-tooling`. */
export function isExecutablePath(path: string): boolean {
  return EXECUTABLE.test(path) || path.startsWith('src/internal/githooks/')
}

/** Rutas relativas a `root` que importa `file`, solo los especificadores relativos. */
function importsOf(root: string, file: string): string[] {
  let text: string
  try {
    text = readFileSync(join(root, file), 'utf8')
  } catch {
    return []
  }
  const imports: string[] = []
  for (const match of text.matchAll(SPECIFIER)) {
    const specifier = match[1] ?? ''
    if (!specifier.startsWith('.')) continue
    imports.push(posix(relative(root, normalize(join(root, dirname(file), specifier)))))
  }
  return imports
}

/** Modulos que `file` alcanza por imports relativos, directos o no; incluye a `file`. */
function reachableModules(root: string, file: string, importsCache: Map<string, string[]>): Set<string> {
  const reached = new Set<string>([file])
  const pending = [file]
  while (pending.length > 0) {
    const current = pending.pop() ?? ''
    let imports = importsCache.get(current)
    if (imports === undefined) {
      imports = importsOf(root, current)
      importsCache.set(current, imports)
    }
    for (const imported of imports) {
      if (reached.has(imported) || !EXECUTABLE.test(imported)) continue
      reached.add(imported)
      pending.push(imported)
    }
  }
  return reached
}

/**
 * Tests ejecutables que cubren `changed`: los que cambiaron y los que importan un modulo cambiado,
 * directamente o a traves de otros modulos. Un helper de test cambiado trae a los tests que lo
 * importan. `testFiles` es el universo de tests del repo; el resultado conserva su orden.
 */
export function relatedTests(root: string, changed: readonly string[], testFiles: readonly string[]): string[] {
  const modules = new Set(changed.filter((path) => EXECUTABLE.test(path)))
  const importsCache = new Map<string, string[]>()
  return testFiles.filter((file) => {
    if (!existsSync(join(root, file))) return false
    for (const reached of reachableModules(root, file, importsCache)) if (modules.has(reached)) return true
    return false
  })
}

function walk(root: string, dir: string, found: string[]): void {
  let entries
  try {
    entries = readdirSync(join(root, dir), { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const path = `${dir}${entry.name}`
    if (entry.isDirectory()) {
      if (entry.name !== 'fixtures' && entry.name !== 'node_modules') walk(root, `${path}/`, found)
    } else if (isRunnableTestFile(path)) {
      found.push(path)
    }
  }
}

/** Los archivos que corre la suite, ordenados; los de `fixtures/` son datos de otros tests. */
export function listTestFiles(root: string): string[] {
  const found: string[] = []
  for (const testRoot of TEST_ROOTS) walk(root, testRoot, found)
  return found.sort()
}

/** Verde dirigido (MEF-ADR-0059 decision 3): tests tocados, los que alcanzan lo cambiado y guards. */
export function directedTests(root: string, changed: readonly string[]): string[] {
  const related = relatedTests(root, changed, listTestFiles(root))
  return related.includes(GUARDS_TEST) ? related : [...related, GUARDS_TEST]
}

const MODULE_MENTION = /[\w.@/-]+\.(?:mts|ts|tsx|mjs|js|cjs|cts)\b/g

/** Modulos y tests existentes que nombra `text`, como el "Impacto en archivos" de un issue. */
export function modulesNamedIn(root: string, text: string): string[] {
  const found = new Set<string>()
  for (const match of text.matchAll(MODULE_MENTION)) {
    const path = match[0].replace(/^\.?\//, '')
    if (existsSync(join(root, path))) found.add(path)
  }
  return [...found].sort()
}

/** Tests existentes que alcanzan lo que nombra el issue: los que el test-writer revisa en la fase roja. */
export function inheritedTests(root: string, issueText: string): string[] {
  return relatedTests(root, modulesNamedIn(root, issueText), listTestFiles(root))
}
