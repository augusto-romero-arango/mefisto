// Gates del pipeline TDD interno que no lanzan procesos (MEF-ADR-0059 decision 3): deciden sobre
// los casos de `mefisto-test-run.mts` y las rutas cambiadas. Misma forma que los del consumidor
// (`scripts/lib/pipeline/tdd-gates.mts`), con resultados por test en vez de codigos de salida.

import { isTestFile, isTestPath } from './mefisto-test-paths.mts'
import type { TestCase, TestRun } from './mefisto-test-run.mts'

export type RedVerdict =
  | { kind: 'red-confirmed'; red: TestCase[] }
  | { kind: 'continue-no-red' }
  | { kind: 'abort'; reason: 'incomplete' | 'no-tests' | 'load' | 'all-green'; detail: string[] }

/**
 * Stage 1: al menos un test falla por asercion o por stub. Un archivo que no carga no es rojo:
 * sus tests no llegaron a correr. `noRed` es la senal de `tipo:refactor` con tests de caracterizacion.
 */
export function redGate(run: TestRun, options: { noRed: boolean }): RedVerdict {
  if (!run.complete) return { kind: 'abort', reason: 'incomplete', detail: [] }
  if (run.cases.length === 0) return { kind: 'abort', reason: 'no-tests', detail: [] }
  const unloaded = [...new Set(run.cases.filter((each) => each.failure === 'load').map((each) => each.file))]
  if (unloaded.length > 0) return { kind: 'abort', reason: 'load', detail: unloaded }
  const red = run.cases.filter((each) => each.failure === 'assertion' || each.failure === 'error')
  if (red.length > 0) return { kind: 'red-confirmed', red }
  return options.noRed ? { kind: 'continue-no-red' } : { kind: 'abort', reason: 'all-green', detail: [] }
}

export type GreenVerdict =
  | { kind: 'passed' }
  | { kind: 'red'; failing: TestCase[]; regressions: TestCase[] }
  | { kind: 'blocked'; report: string; failing: TestCase[] }
  | { kind: 'preexisting'; failing: TestCase[] }
  | { kind: 'incomplete' }

const failingOf = (run: TestRun): TestCase[] => run.cases.filter((each) => each.outcome === 'fail' || each.outcome === 'cancelled')

/** Identidad de un test: `archivo :: nombre`. */
export const caseIdentity = (testCase: TestCase): string => `${testCase.file} :: ${testCase.name}`

/**
 * Verde dirigido. Con tests en rojo, el reporte de bloqueo del implementer los lleva al reviewer;
 * sin reporte, si todos los rojos son de archivos de test que la corrida no toco (`changed`), son
 * preexistentes y tambien van al reviewer. Con `redAfterRedPhase` (identidades), un rojo no tocado
 * que pasaba tras la fase roja es una regresion: el veredicto es rojo aunque haya reporte, porque
 * solo el implementer puede corregir produccion. En verde un reporte no cuenta: los tests mandan.
 */
export function greenGate(
  run: TestRun,
  options: { report?: string | null; changed?: readonly string[]; redAfterRedPhase?: readonly string[] } = {},
): GreenVerdict {
  if (!run.complete || run.cases.length === 0) return { kind: 'incomplete' }
  const failing = failingOf(run)
  if (failing.length === 0) return { kind: 'passed' }
  const untouched = options.changed === undefined ? [] : untouchedRed(run, options.changed)
  const before = options.redAfterRedPhase === undefined ? null : new Set(options.redAfterRedPhase)
  const regressions = before === null ? [] : untouched.filter((each) => !before.has(caseIdentity(each)))
  if (regressions.length > 0) return { kind: 'red', failing, regressions }
  if (options.report !== undefined && options.report !== null) return { kind: 'blocked', report: options.report, failing }
  if (options.changed !== undefined && untouched.length === failing.length) return { kind: 'preexisting', failing }
  return { kind: 'red', failing, regressions }
}

/** Rojos de archivos de test fuera de `changed`: tests que la corrida no toco. */
export function untouchedRed(run: TestRun, changed: readonly string[]): TestCase[] {
  const touched = new Set(changed)
  return failingOf(run).filter((each) => !touched.has(each.file))
}

/**
 * Stage 2: ningun archivo de test cambia entre el commit de la fase roja y HEAD. Los helpers y
 * fixtures de test si pueden cambiar: se devuelven para la auditoria del reviewer (MEF-ADR-0060).
 */
export function testsUntouchedGate(changed: readonly string[]): { ok: true; helpers: string[] } | { ok: false; touched: string[]; helpers: string[] } {
  const touched = changed.filter(isTestFile)
  const helpers = changed.filter((path) => isTestPath(path) && !isTestFile(path))
  return touched.length === 0 ? { ok: true, helpers } : { ok: false, touched, helpers }
}

export type TestLossVerdict = { kind: 'ok' } | { kind: 'abort'; before: number; after: number; removed: number; missing: string[] }

/** Stage 3: el numero de tests de los archivos del issue no baja mas que los retirados declarados. */
export function testLossGate(before: TestRun, after: TestRun, removed: number): TestLossVerdict {
  if (after.cases.length >= before.cases.length - removed) return { kind: 'ok' }
  const present = new Set(after.cases.map(caseIdentity))
  return {
    kind: 'abort',
    before: before.cases.length,
    after: after.cases.length,
    removed,
    missing: before.cases.map(caseIdentity).filter((each) => !present.has(each)),
  }
}

/** Rojos de la suite completa que siguen en la re-corrida aislada de su archivo. */
export function suiteSurvivors(reruns: ReadonlyMap<string, TestRun>): TestCase[] {
  return [...reruns].flatMap(([file, run]) =>
    run.complete
      ? run.cases.filter((each) => each.outcome === 'fail')
      : [{ file, name: file, outcome: 'fail' as const, failure: 'load' as const, message: 'la corrida aislada no termino' }],
  )
}

/**
 * Separa los rojos que tambien fallan en `origin/main` (preexistentes: aviso en el PR) de los que
 * solo fallan en la rama (regresiones: abortan). `main` tiene la corrida de cada archivo en main;
 * un archivo que no existe alli no tiene entrada.
 */
export function classifyPreexisting(survivors: readonly TestCase[], main: ReadonlyMap<string, TestRun>): { preexisting: TestCase[]; regressions: TestCase[] } {
  const preexisting: TestCase[] = []
  const regressions: TestCase[] = []
  for (const survivor of survivors) {
    const run = main.get(survivor.file)
    const redOnMain =
      run !== undefined &&
      run.complete &&
      run.cases.some((each) => each.outcome === 'fail' && (each.failure === 'load' || each.name === survivor.name))
    ;(redOnMain ? preexisting : regressions).push(survivor)
  }
  return { preexisting, regressions }
}

