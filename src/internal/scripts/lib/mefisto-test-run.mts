// Corre tests del plugin para los gates TDD internos (MEF-ADR-0059 decisiones 3 y 7): una lista de
// archivos o la suite completa, con un caso por test, y el lock que serializa la suite completa
// entre corridas paralelas.

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

import type { CommandOptions, CommandResult } from '../../../../scripts/lib/cli.mts'
import { SUITE_GLOBS } from './mefisto-test-paths.mts'
import { DONE_LINE } from './mefisto-test-results-reporter.mts'
import type { TestCase } from './mefisto-test-results-reporter.mts'

export type { FailureKind, TestCase, TestOutcome } from './mefisto-test-results-reporter.mts'

export type RunCommand = (command: string, args: string[], options?: CommandOptions) => CommandResult

export interface TestRun {
  status: number | null
  cases: TestCase[]
  /** Salida legible (spec) y stderr de node, para el log del stage. */
  output: string
  /** `false` si node termino sin cerrar el reporte: la corrida no prueba nada. */
  complete: boolean
}

export interface TestRunRequest {
  root: string
  /** Rutas relativas a `root` o globs de `node --test`. */
  files: readonly string[]
  /** JSONL de casos; queda como evidencia de la corrida. */
  resultsFile: string
  run: RunCommand
  env?: NodeJS.ProcessEnv
}

/** Limites de rendimiento de los tests de assets y neutralidad que fija CI (`typescript.yml`). */
export const CI_PERF_ENV: Readonly<Record<string, string>> = { MEFISTO_ASSETS_PERF_LIMIT: '90', MEFISTO_NEUTRALITY_PERF_LIMIT: '180' }

// Como URL: una ruta absoluta de Windows (`D:\...`) no es un especificador de modulo valido.
const REPORTER = pathToFileURL(join(import.meta.dirname, 'mefisto-test-results-reporter.mts')).href

// Con NODE_TEST_CONTEXT heredado de un `node --test` padre, el hijo reporta al padre e ignora los reporters.
function withoutTestContext(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { NODE_TEST_CONTEXT: _ignored, ...rest } = env
  return rest
}

export function runTests(request: TestRunRequest): TestRun {
  if (request.files.length === 0) return { status: 0, cases: [], output: '', complete: true }
  mkdirSync(dirname(request.resultsFile), { recursive: true })
  rmSync(request.resultsFile, { force: true })
  const result = request.run(
    process.execPath,
    [
      '--test',
      '--test-reporter=spec',
      '--test-reporter-destination=stdout',
      `--test-reporter=${REPORTER}`,
      `--test-reporter-destination=${request.resultsFile}`,
      ...request.files,
    ],
    { cwd: request.root, env: withoutTestContext(request.env ?? process.env) },
  )
  const lines = existsSync(request.resultsFile)
    ? readFileSync(request.resultsFile, 'utf8')
        .split('\n')
        .filter((line) => line !== '')
    : []
  const complete = lines.at(-1) === DONE_LINE
  const cases = lines.filter((line) => line !== DONE_LINE).map((line) => JSON.parse(line) as TestCase)
  return { status: result.status, cases, output: `${result.stdout}${result.stderr}`, complete }
}

/** Suite completa con los globs de `docs/desarrollo-del-plugin.md` y los limites de CI. */
export function runSuite(request: Omit<TestRunRequest, 'files'>): TestRun {
  return runTests({ ...request, files: SUITE_GLOBS, env: { ...CI_PERF_ENV, ...(request.env ?? process.env) } })
}

/** Re-corre cada archivo solo (descarta contencion y flakiness de la suite en paralelo). */
export function rerunIsolated(
  request: Omit<TestRunRequest, 'files' | 'resultsFile'> & { resultsDir: string },
  files: readonly string[],
): Map<string, TestRun> {
  const { resultsDir, ...rest } = request
  return new Map(
    files.map((file, index) => [file, runTests({ ...rest, files: [file], resultsFile: join(resultsDir, `${index + 1}-${basename(file)}.jsonl`) })]),
  )
}

/** Archivos con algun test rojo, ordenados: node corre los archivos en paralelo. */
export function failingFiles(run: TestRun): string[] {
  return [...new Set(run.cases.filter((each) => each.outcome === 'fail').map((each) => each.file))].sort()
}

export interface LockOptions {
  pollMs?: number
  isAlive?: (pid: number) => boolean
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function ownerOf(lock: string): number | null {
  try {
    const pid = Number.parseInt(readFileSync(join(lock, 'owner'), 'utf8'), 10)
    return Number.isInteger(pid) && pid > 0 ? pid : null
  } catch {
    return null
  }
}

/**
 * Corre `fn` con el lock `lock` (un directorio: `mkdir` es atomico). Espera mientras otro proceso
 * vivo lo tenga y toma el de un proceso que ya no existe.
 */
export async function withFileLock<T>(lock: string, fn: () => Promise<T>, options: LockOptions = {}): Promise<T> {
  const pollMs = options.pollMs ?? 1000
  const isAlive = options.isAlive ?? processAlive
  mkdirSync(dirname(lock), { recursive: true })
  for (;;) {
    try {
      mkdirSync(lock)
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    // Sin `owner` el otro proceso acaba de crear el lock y aun no lo escribe: se espera.
    const owner = ownerOf(lock)
    if (owner !== null && !isAlive(owner)) {
      rmSync(lock, { recursive: true, force: true })
      continue
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs))
  }
  writeFileSync(join(lock, 'owner'), `${process.pid}\n`)
  try {
    return await fn()
  } finally {
    rmSync(lock, { recursive: true, force: true })
  }
}
