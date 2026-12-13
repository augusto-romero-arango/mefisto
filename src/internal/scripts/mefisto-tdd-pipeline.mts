// Pipeline INTERNO TDD para el codigo del propio plugin (MEF-ADR-0059).
//
// Uso:
//   mefisto-tdd-pipeline.mts 42
//   mefisto-tdd-pipeline.mts 42 --from-stage 2
//   mefisto-tdd-pipeline.mts 42 --models 'test-writer=<modelo>,implementer=<modelo>,reviewer=<modelo>'
//   mefisto-tdd-pipeline.mts 42 --timeouts 'implementer=3600'
//   mefisto-tdd-pipeline.mts 42 --variant experimento-a    sin PR, rama local
//
// Ciclo: issue -> worktree -> test-writer (rojo) -> implementer (verde) -> reviewer (refactor)
// -> sync con main -> suite completa -> PR -> limpieza. Los gates de cada stage (typecheck, rojo,
// tests intactos, verde dirigido, perdida de tests) corren aqui, fuera del watchdog del agente.
// Un gate que falla da un turno correctivo y, si persiste, escala o degrada la corrida a PR draft
// `bloqueado` (MEF-ADR-0060).
// Mismo entorno que mefisto-tooling-pipeline.mts.

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { capture, commandExists, isEntryPoint } from '../../../scripts/lib/cli.mts'
import { runLogged } from '../../../scripts/lib/pipeline/pipeline-log.mts'
import { readOrNull, removedTests } from '../../../scripts/lib/pipeline/tdd-gates.mts'
import { FINAL_STAGE, runInternalPipeline } from './lib/mefisto-internal-pipeline.mts'
import type { Check, InternalPipelineDeps, InternalPipelineSpec, StageContext, StageReport } from './lib/mefisto-internal-pipeline.mts'
import { caseIdentity, classifyPreexisting, greenGate, redGate, suiteSurvivors, testLossGate, testsUntouchedGate, untouchedRed } from './lib/mefisto-tdd-gates.mts'
import {
  BLOCKAGE_REPORT,
  NO_RED_SIGNAL,
  REFACTOR_SIGNAL,
  tddCorrectionPrompt,
  tddPullRequestBody,
  tddRedAmendmentPrompt,
  tddStage1Prompt,
  tddStage2Prompt,
  tddStage3Prompt,
} from './lib/mefisto-tdd-texts.mts'
import { directedTests, inheritedTests, isRunnableTestFile, isTestPath } from './lib/mefisto-test-paths.mts'
import { failingFiles, rerunIsolated, runSuite, runTests, withFileLock } from './lib/mefisto-test-run.mts'
import type { RunCommand, TestCase, TestRun, TestRunRequest } from './lib/mefisto-test-run.mts'
import { WRITER_CHANGE_PATHS } from './lib/mefisto-tooling-records.mts'
import { typecheck } from './lib/mefisto-typecheck.mts'
import type { TypecheckRequest, TypecheckResult } from './lib/mefisto-typecheck.mts'

/** Lo que los gates ejecutan; los tests sustituyen el typecheck (no hay toolchain en un sandbox). */
export interface TddGateDeps {
  typecheck: (request: TypecheckRequest) => TypecheckResult
  runTests: (request: TestRunRequest) => TestRun
  run: RunCommand
}

export type MefistoTddDeps = InternalPipelineDeps & { gates?: Partial<TddGateDeps> }

const NO_REPORT: StageReport = { seconds: '', holdSeconds: 0, resumed: false, summary: '' }

/** HEAD de la fase roja (o de su ultima enmienda), para retomar y restaurar los tests. */
const RED_HEAD_FILE = '.mefisto/pipeline/tdd-red-head'

/** Tests preexistentes que la fase roja dejo en rojo sin que el test-writer los tocara. */
const PREEXISTING_RED_FILE = '.mefisto/pipeline/preexisting-red-warning.md'
/** Identidades de esos mismos tests: el verde del stage 2 separa con ellas un rojo heredado de una regresion. */
const PREEXISTING_RED_IDS_FILE = '.mefisto/pipeline/preexisting-red.json'

/** Reporte que escribe el pipeline cuando solo quedan en rojo tests que la corrida no toco. */
function preexistingBlockageReport(failing: readonly string[]): string {
  return `## Bloqueo: tests preexistentes en rojo

Reporte del pipeline: tras el implementer solo quedan en rojo tests de archivos que esta corrida no toco. Hipotesis: afirman el comportamiento que el issue cambia y el test-writer no los actualizo, o el cambio los rompio.

${failing.join('\n')}
`
}

/** Reporte que escribe el pipeline cuando el implementer no logra el verde ni reporta un bloqueo. */
function unreportedBlockageReport(failing: readonly string[]): string {
  return `## Bloqueo: el implementer no logro el verde

Reporte del pipeline: tras el turno correctivo del implementer siguen en rojo estos tests y el implementer no dejo reporte de bloqueo.

${failing.join('\n')}
`
}

/** Nombre de cada gate en la tabla de turnos correctivos del PR; la clave nombra el turno en logs y metricas. */
const GATE_LABELS: Readonly<Record<string, string>> = {
  typecheck: 'Typecheck',
  rojo: 'Rojo',
  verde: 'Verde dirigido',
  enmienda: 'Enmienda del rojo',
  perdida: 'Perdida de tests',
  suite: 'Suite completa',
}

const TASKS = {
  typecheck: (role: string): string =>
    role === 'test-writer'
      ? 'Corrige los errores de tipos de tus tests y stubs: los stubs llevan su firma tipada definitiva. No implementes.'
      : 'Corrige los errores de tipos sin cambiar lo que especifican los tests.',
  rojo: 'Deja la fase roja como la exige el gate: tests nuevos que fallen por una asercion o por un stub que lanza, con los archivos de test cargando. No implementes.',
  rojoRefactor: `Deja la fase roja como la exige el gate: tests nuevos que fallen por una asercion o por un stub, o, si son de caracterizacion y deben pasar en verde, la senal ${NO_RED_SIGNAL}. No implementes.`,
  verde: `Haz pasar los tests en rojo. Si diagnosticas que un test esta mal planteado, no gastes el turno: escribe ${BLOCKAGE_REPORT} con tu hipotesis.`,
  verdeReviewer: `Deja el verde dirigido: resuelve los tests en rojo segun las reglas de tu stage y, si habia un bloqueo heredado, completa la seccion "## Resolucion del reviewer" de ${BLOCKAGE_REPORT}.`,
  perdida: `Restaura los tests que retiraste o, si retirarlos es correcto, declara cuantos con la linea REMOVED_TESTS=<n> en ${REFACTOR_SIGNAL} y explica por que en tu resumen.`,
  suite: 'Corrige las regresiones: tests que pasan en origin/main y fallan en la rama. Corre solo esos archivos.',
}

const OUTPUT_TAIL_LINES = 40

const lines = (text: string): string[] => text.split('\n').filter((line) => line.length > 0)
const tail = (text: string): string => lines(text).slice(-OUTPUT_TAIL_LINES).join('\n')
const caseLine = (testCase: TestCase): string =>
  `${testCase.file} :: ${testCase.name}${testCase.message === undefined ? '' : ` -- ${testCase.message}`}`
const caseBullets = (cases: readonly TestCase[]): string => cases.map((each) => `- ${caseLine(each)}`).join('\n')

export function createTddPipeline(overrides: Partial<TddGateDeps> = {}): InternalPipelineSpec {
  const gateDeps: TddGateDeps = { typecheck, runTests, run: capture, ...overrides }
  const gates: string[] = []
  let reviewerTests: string[] = []
  let preexisting: string[] = []
  let blockageResolved: string | null = null
  let restoredTests: string[] = []
  let helpers: string[] = []

  const seconds = (ctx: StageContext, startedMs: number): number => Math.round((ctx.now().getTime() - startedMs) / 1000)
  const record = (ctx: StageContext, line: string): void => {
    gates.push(`- ${line}`)
    ctx.eventLine(`[gate] ${line}`)
    ctx.log.success(line)
  }

  type Turn = { gate: keyof typeof GATE_LABELS; stage: string; role: string; task: string }

  /** Un gate con su turno correctivo del motor (MEF-ADR-0060); registra la linea si pasa. */
  const corrected = async (ctx: StageContext, turn: Turn, check: () => Check | Promise<Check>, afterCorrection?: () => void): Promise<Check> => {
    const result = await ctx.corrected({ ...turn, label: GATE_LABELS[turn.gate] ?? turn.gate }, check, afterCorrection)
    if (result.ok) record(ctx, result.line)
    return result
  }

  /** Turno correctivo que el pipeline re-evalua por su cuenta; false si no quedaba presupuesto. */
  const correct = (ctx: StageContext, turn: Turn, evidence: string): Promise<boolean> =>
    ctx.runCorrection(
      turn.gate,
      turn.stage,
      turn.role,
      tddCorrectionPrompt({
        projectName: ctx.projectName,
        issue: ctx.issue,
        issueContext: ctx.issueContext,
        timeout: ctx.timeoutOf(turn.role),
        role: turn.role,
        stage: turn.stage,
        gate: GATE_LABELS[turn.gate] ?? turn.gate,
        evidence,
        task: turn.task,
      }),
    )

  /** Rutas cambiadas desde `sha`, commiteadas o no, mas las nuevas sin seguimiento. */
  const changedSince = (ctx: StageContext, sha: string): string[] => [
    ...new Set([...lines(ctx.worktreeGit(['diff', '--name-only', sha])), ...lines(ctx.worktreeGit(['ls-files', '--others', '--exclude-standard']))]),
  ]
  const issueTestFiles = (ctx: StageContext): string[] =>
    changedSince(ctx, ctx.snapshot).filter((path) => isRunnableTestFile(path) && existsSync(join(ctx.worktree, path)))

  const testRun = (ctx: StageContext, label: string, files: readonly string[]): TestRun =>
    gateDeps.runTests({
      root: ctx.worktree,
      files,
      resultsFile: join(ctx.logDir, `mefisto-tdd-tests-${label}-${ctx.timestamp}-issue-${ctx.issueLogTag}.jsonl`),
      run: gateDeps.run,
    })

  const typecheckGate = async (ctx: StageContext, stage: string, role: string): Promise<void> => {
    const result = await corrected(ctx, { gate: 'typecheck', stage, role, task: TASKS.typecheck(role) }, () => {
      const started = ctx.now().getTime()
      const outcome = gateDeps.typecheck({ repoRoot: ctx.repoRoot, worktree: ctx.worktree, run: gateDeps.run })
      if (outcome.status === 'unavailable') ctx.abort(`Gate de typecheck no disponible (stage ${stage}):\n${tail(outcome.output)}`)
      return outcome.status === 'fail'
        ? { ok: false, evidence: tail(outcome.output) }
        : { ok: true, line: `Typecheck (stage ${stage}): pasa (${seconds(ctx, started)} s)` }
    })
    if (!result.ok) ctx.degrade(`Stage ${stage}: el typecheck no pasa.\n${result.evidence}`)
  }

  /** Revierte `paths` a como estaban en `sha` (o los borra si no existian) y hace commit. */
  const restorePaths = (ctx: StageContext, sha: string, paths: readonly string[], message: string): void => {
    for (const path of paths) {
      if (ctx.run('git', ['-C', ctx.worktree, 'cat-file', '-e', `${sha}:${path}`]).status === 0) ctx.worktreeGit(['checkout', sha, '--', path])
      else rmSync(join(ctx.worktree, path), { force: true })
    }
    ctx.worktreeGit(['add', '-A', '--', ...paths])
    if (ctx.run('git', ['-C', ctx.worktree, 'diff', '--cached', '--quiet']).status !== 0) ctx.worktreeGit(['commit', '-q', '-m', message])
  }

  const redCheck = (ctx: StageContext, isRefactor: boolean): Check => {
    const started = ctx.now().getTime()
    const run = testRun(ctx, 'rojo', issueTestFiles(ctx))
    const verdict = redGate(run, { noRed: isRefactor && existsSync(join(ctx.worktree, NO_RED_SIGNAL)) })
    if (verdict.kind === 'abort') {
      const reasons = {
        incomplete: `la corrida de los tests no termino.\n${tail(run.output)}`,
        'no-tests': 'no hay archivos de test nuevos o cambiados bajo las carpetas tests/.',
        load: `estos archivos de test no cargan (import a un modulo o export inexistente; deja un stub tipado):\n${verdict.detail.join('\n')}`,
        'all-green': isRefactor
          ? `todos los tests pasan y falta la senal ${NO_RED_SIGNAL}.`
          : 'todos los tests pasan: ningun test especifica algo que falte implementar.',
      }
      return { ok: false, evidence: `Gate rojo fallido: ${reasons[verdict.reason]}` }
    }
    return {
      ok: true,
      line:
        verdict.kind === 'red-confirmed'
          ? `Rojo (stage 1): ${verdict.red.length} de ${run.cases.length} tests en rojo (${seconds(ctx, started)} s)`
          : `Rojo (stage 1): todo verde con la senal no-red de tipo:refactor (${seconds(ctx, started)} s)`,
    }
  }

  const stage1 = async (ctx: StageContext): Promise<void> => {
    const { issue, worktree } = ctx
    ctx.log.header('Stage 1: Test Writer (fase roja)')
    const isRefactor = ctx.issueLabels.includes('tipo:refactor')
    const outcome = await ctx.runAgent(
      '1',
      'test-writer',
      tddStage1Prompt({
        projectName: ctx.projectName,
        issue,
        issueContext: ctx.issueContext,
        timeout: ctx.timeoutOf('test-writer'),
        isRefactor,
        inheritedTests: inheritedTests(ctx.worktree, ctx.issueContext),
      }),
    )
    await ctx.scopeGate('1', 'test-writer')
    await ctx.runNeutralityGate('1', 'test-writer')
    ctx.autoCommit('test-writer', `test(#${issue}): fase roja`)

    await typecheckGate(ctx, '1', 'test-writer')
    let redCorrected = false
    const red = await corrected(
      ctx,
      { gate: 'rojo', stage: '1', role: 'test-writer', task: isRefactor ? TASKS.rojoRefactor : TASKS.rojo },
      () => redCheck(ctx, isRefactor),
      () => {
        redCorrected = true
      },
    )
    if (!red.ok) ctx.degrade(red.evidence)
    if (redCorrected) await typecheckGate(ctx, '1', 'test-writer')
    mkdirSync(join(worktree, '.mefisto', 'pipeline'), { recursive: true })
    writeFileSync(join(worktree, RED_HEAD_FILE), `${ctx.worktreeGit(['rev-parse', 'HEAD'])}\n`)
    warnPreexistingRed(ctx)
    ctx.finishStage('1', 'test-writer', outcome)
    ctx.log.success('Stage 1 completado')
  }

  /** Corre los tests existentes que cubren el cambio y avisa al implementer de los que la fase roja dejo en rojo. */
  const warnPreexistingRed = (ctx: StageContext): void => {
    const changed = changedSince(ctx, ctx.snapshot)
    const own = new Set(issueTestFiles(ctx))
    const related = directedTests(ctx.worktree, changed).filter((file) => !own.has(file))
    rmSync(join(ctx.worktree, PREEXISTING_RED_FILE), { force: true })
    rmSync(join(ctx.worktree, PREEXISTING_RED_IDS_FILE), { force: true })
    if (related.length === 0) return
    const started = ctx.now().getTime()
    const red = untouchedRed(testRun(ctx, 'preexistentes', related), changed)
    if (red.length === 0) return
    writeFileSync(join(ctx.worktree, PREEXISTING_RED_FILE), `${caseBullets(red)}\n`)
    writeFileSync(join(ctx.worktree, PREEXISTING_RED_IDS_FILE), `${JSON.stringify(red.map(caseIdentity))}\n`)
    record(ctx, `Aviso (stage 1): ${red.length} tests preexistentes en rojo tras la fase roja (${seconds(ctx, started)} s)`)
  }

  const redHeadOf = (ctx: StageContext): string => {
    const content = readOrNull(join(ctx.worktree, RED_HEAD_FILE))
    if (content === null) ctx.abort(`Falta ${RED_HEAD_FILE} en el worktree: retoma desde el stage 1.`)
    return content.trim()
  }

  /**
   * Tests intactos (MEF-ADR-0060 decision 4): los archivos de test que toco el implementer vuelven
   * al commit de la fase roja; los helpers y fixtures quedan, para la auditoria del reviewer.
   */
  const restoreTouchedTests = (ctx: StageContext, redHead: string, first: boolean): void => {
    const verdict = testsUntouchedGate(changedSince(ctx, redHead))
    helpers = [...new Set([...helpers, ...verdict.helpers])]
    if (verdict.ok) {
      if (first) record(ctx, 'Tests intactos (stage 2): ninguna ruta de test cambio')
      return
    }
    restorePaths(ctx, redHead, verdict.touched, `mefisto-tdd(#${ctx.issue}): restaurar tests al commit de la fase roja`)
    restoredTests = [...new Set([...restoredTests, ...verdict.touched])]
    record(ctx, `Tests intactos (stage 2): ${verdict.touched.length} archivos de test restaurados al commit de la fase roja`)
  }

  const stage2 = async (ctx: StageContext): Promise<void> => {
    const { issue, worktree } = ctx
    ctx.log.header('Stage 2: Implementer (fase verde)')
    const redHead = redHeadOf(ctx)
    const testFiles = issueTestFiles(ctx)
    const red = testRun(ctx, 'rojo-implementer', testFiles).cases.filter((each) => each.outcome === 'fail')
    const outcome = await ctx.runAgent(
      '2',
      'implementer',
      tddStage2Prompt({
        projectName: ctx.projectName,
        issue,
        issueContext: ctx.issueContext,
        timeout: ctx.timeoutOf('implementer'),
        redHead,
        testFiles,
        redTests: red.length === 0 ? '(ninguno: refactor con la senal no-red)' : caseBullets(red),
        preexistingRed: (readOrNull(join(worktree, PREEXISTING_RED_FILE)) ?? '').replace(/\n+$/, ''),
      }),
    )
    await ctx.scopeGate('2', 'implementer')
    await ctx.runNeutralityGate('2', 'implementer')
    ctx.autoCommit('implementer', `mefisto-tdd(#${issue}): implementacion`)

    restoreTouchedTests(ctx, redHead, true)
    await typecheckGate(ctx, '2', 'implementer')
    restoreTouchedTests(ctx, redHead, false)
    if (helpers.length > 0) record(ctx, `Helpers de test (stage 2): ${helpers.length} modificados por el implementer; los audita el reviewer`)
    await implementerGreen(ctx, redHead)
    ctx.finishStage('2', 'implementer', outcome)
    ctx.log.success('Stage 2 completado')
  }

  type GreenState =
    | { kind: 'passed'; line: string }
    | { kind: 'blocked'; failing: TestCase[]; cause: 'reportado' | 'preexistentes' | 'sin-verde' }
    | { kind: 'red'; failing: TestCase[]; evidence: string }

  const redAfterRedPhase = (ctx: StageContext): string[] => {
    const content = readOrNull(join(ctx.worktree, PREEXISTING_RED_IDS_FILE))
    return content === null ? [] : (JSON.parse(content) as string[])
  }

  const greenState = (ctx: StageContext, stage: string): GreenState => {
    const started = ctx.now().getTime()
    const changed = changedSince(ctx, ctx.snapshot)
    const files = directedTests(ctx.worktree, changed)
    const run = testRun(ctx, `verde-${stage}`, files)
    const verdict = greenGate(run, { report: readOrNull(join(ctx.worktree, BLOCKAGE_REPORT)), changed, redAfterRedPhase: redAfterRedPhase(ctx) })
    if (verdict.kind === 'passed') return { kind: 'passed', line: `Verde dirigido (stage ${stage}): ${run.cases.length} tests en ${files.length} archivos (${seconds(ctx, started)} s)` }
    if (verdict.kind === 'incomplete') return { kind: 'red', failing: [], evidence: `La corrida del verde dirigido no termino.\n${tail(run.output)}` }
    if (verdict.kind === 'red') {
      const regressions =
        verdict.regressions.length === 0
          ? ''
          : `\n\n${verdict.regressions.length} de ellos son de archivos de test que la corrida no toco y pasaban tras la fase roja:\n${caseBullets(verdict.regressions)}\nO tu cambio los rompio, y corriges la produccion; o afirman lo que el issue cambia, y lo dejas en ${BLOCKAGE_REPORT} con esa evidencia: el pipeline lo pasa entonces a la enmienda del rojo.`
      return { kind: 'red', failing: verdict.failing, evidence: `Tests en rojo en el verde dirigido:\n${caseBullets(verdict.failing)}${regressions}` }
    }
    return { kind: 'blocked', failing: verdict.failing, cause: verdict.kind === 'preexisting' ? 'preexistentes' : 'reportado' }
  }

  /**
   * Verde dirigido del stage 2 (MEF-ADR-0060 decision 3): un rojo sin reporte, o una regresion en
   * tests no tocados aunque el implementer la reporte, da un turno correctivo al implementer; un
   * bloqueo, reportado o de tests preexistentes, va primero al test-writer (enmienda del rojo) y,
   * si persiste, al reviewer.
   */
  const implementerGreen = async (ctx: StageContext, redHead: string): Promise<void> => {
    const reportFile = join(ctx.worktree, BLOCKAGE_REPORT)
    let state = greenState(ctx, '2')
    if (state.kind === 'red') {
      if (await correct(ctx, { gate: 'verde', stage: '2', role: 'implementer', task: TASKS.verde }, state.evidence)) {
        restoreTouchedTests(ctx, redHead, false)
        state = greenState(ctx, '2')
        ctx.recordCorrection('verde', { gate: GATE_LABELS.verde ?? 'verde', stage: '2', role: 'implementer', result: state.kind === 'passed' ? 'corregido' : 'persiste' })
      }
      if (state.kind === 'red') {
        // El reporte del implementer conserva su hipotesis; el del pipeline solo cubre su ausencia.
        const reported = readOrNull(reportFile) !== null
        if (!reported) writeFileSync(reportFile, unreportedBlockageReport(state.failing.map((each) => `- ${caseLine(each)}`)))
        state = { kind: 'blocked', failing: state.failing, cause: reported ? 'reportado' : 'sin-verde' }
      }
    }
    if (state.kind === 'passed') {
      rmSync(reportFile, { force: true })
      record(ctx, state.line)
      return
    }
    if (state.cause === 'preexistentes') writeFileSync(reportFile, preexistingBlockageReport(state.failing.map((each) => `- ${caseLine(each)}`)))
    if (await redAmendment(ctx, state.failing)) return
    const count = state.failing.length
    record(
      ctx,
      {
        preexistentes: `Bloqueo (stage 2): ${count} tests preexistentes en rojo; sigue al reviewer`,
        reportado: `Bloqueo (stage 2): el implementer reporto un bloqueo con ${count} tests en rojo; sigue al reviewer`,
        'sin-verde': `Bloqueo (stage 2): el implementer no logro el verde con ${count} tests en rojo; sigue al reviewer`,
      }[state.cause],
    )
  }

  /** Enmienda del rojo: el test-writer corrige sus tests (o los obsoletos) con el reporte. Devuelve si el verde pasa. */
  const redAmendment = async (ctx: StageContext, failing: readonly TestCase[]): Promise<boolean> => {
    const reportFile = join(ctx.worktree, BLOCKAGE_REPORT)
    const before = ctx.worktreeGit(['rev-parse', 'HEAD'])
    const prompt = tddRedAmendmentPrompt({
      projectName: ctx.projectName,
      issue: ctx.issue,
      issueContext: ctx.issueContext,
      timeout: ctx.timeoutOf('test-writer'),
      report: readOrNull(reportFile) ?? '',
      failing: caseBullets(failing),
    })
    if (!(await ctx.runCorrection('enmienda', '2', 'test-writer', prompt))) return false
    const outsideTests = changedSince(ctx, before).filter((path) => !isTestPath(path) && !path.startsWith('changelog.d/'))
    if (outsideTests.length > 0) restorePaths(ctx, before, outsideTests, `mefisto-tdd(#${ctx.issue}): revertir produccion tocada en la enmienda del rojo`)
    writeFileSync(join(ctx.worktree, RED_HEAD_FILE), `${ctx.worktreeGit(['rev-parse', 'HEAD'])}\n`)
    await typecheckGate(ctx, '2', 'test-writer')
    const state = greenState(ctx, '2')
    const passed = state.kind === 'passed'
    ctx.recordCorrection('enmienda', { gate: GATE_LABELS.enmienda ?? 'enmienda', stage: '2', role: 'test-writer', result: passed ? 'corregido' : 'persiste' })
    if (!passed) return false
    rmSync(reportFile, { force: true })
    record(ctx, `Enmienda del rojo (stage 2): el test-writer corrigio los tests; el verde dirigido pasa`)
    record(ctx, state.line)
    return true
  }

  const stage3 = async (ctx: StageContext): Promise<void> => {
    const { issue, worktree, snapshot } = ctx
    ctx.log.header('Stage 3: Reviewer (refactor)')
    const testFiles = issueTestFiles(ctx)
    const headBefore = ctx.worktreeGit(['rev-parse', 'HEAD'])
    const before = testRun(ctx, 'antes-reviewer', testFiles)
    const report = readOrNull(join(worktree, BLOCKAGE_REPORT))
    const blockage =
      report === null ? null : { report, failing: caseBullets(failingDirected(ctx)) || '(ninguno: el reporte no deja tests en rojo)' }
    const outcome = await ctx.runAgent(
      '3',
      'reviewer',
      tddStage3Prompt({
        projectName: ctx.projectName,
        issue,
        issueContext: ctx.issueContext,
        timeout: ctx.timeoutOf('reviewer'),
        snapshot,
        head: headBefore,
        diffStat: ctx.worktreeGit(['diff', '--stat=120', `${snapshot}..HEAD`]),
        diffNameStatus: ctx.worktreeGit(['diff', '--name-status', `${snapshot}..HEAD`]),
        testFiles,
        blockage,
        helpers,
      }),
    )
    await ctx.scopeGate('3', 'reviewer')
    await ctx.runNeutralityGate('3', 'reviewer')
    ctx.autoCommit('reviewer', `mefisto-tdd(#${issue}): revision y refactor`)

    await typecheckGate(ctx, '3', 'reviewer')
    await reviewerGreen(ctx, blockage !== null)
    const loss = await corrected(ctx, { gate: 'perdida', stage: '3', role: 'reviewer', task: TASKS.perdida }, () => testLossCheck(ctx, before, testFiles))
    if (!loss.ok) ctx.degrade(loss.evidence)
    reviewerTests = changedSince(ctx, headBefore).filter(isTestPath)
    ctx.finishStage('3', 'reviewer', outcome)
    ctx.log.success('Stage 3 completado')
  }

  const testLossCheck = (ctx: StageContext, before: TestRun, testFiles: readonly string[]): Check => {
    const declared = removedTests(readOrNull(join(ctx.worktree, REFACTOR_SIGNAL)))
    if ('invalid' in declared) return { ok: false, evidence: `REMOVED_TESTS de ${REFACTOR_SIGNAL} no es un entero: '${declared.invalid}'` }
    const removed = declared.value
    const after = testRun(
      ctx,
      'despues-reviewer',
      testFiles.filter((file) => existsSync(join(ctx.worktree, file))),
    )
    const loss = testLossGate(before, after, removed)
    if (loss.kind === 'abort') {
      return {
        ok: false,
        evidence: `Gate de perdida de tests fallido: ${loss.before} tests antes del reviewer, ${loss.after} despues y ${loss.removed} declarados en ${REFACTOR_SIGNAL}.\nYa no estan:\n${loss.missing.join('\n')}`,
      }
    }
    return { ok: true, line: `Perdida de tests (stage 3): ${before.cases.length} antes, ${after.cases.length} despues, ${removed} declarados` }
  }

  const failingDirected = (ctx: StageContext): TestCase[] =>
    testRun(ctx, 'bloqueo', directedTests(ctx.worktree, changedSince(ctx, ctx.snapshot))).cases.filter(
      (each) => each.outcome === 'fail' || each.outcome === 'cancelled',
    )

  /** Verde dirigido del stage 3: con un bloqueo heredado, el reviewer debe resolverlo; si no, degrada. */
  const reviewerGreen = async (ctx: StageContext, inherited: boolean): Promise<void> => {
    const started = ctx.now().getTime()
    const check = (): Check => {
      const files = directedTests(ctx.worktree, changedSince(ctx, ctx.snapshot))
      const run = testRun(ctx, 'verde-3', files)
      const verdict = greenGate(run)
      if (verdict.kind === 'passed') {
        return {
          ok: true,
          line: inherited
            ? `Bloqueo resuelto por el reviewer (stage 3): ${run.cases.length} tests en verde en ${files.length} archivos (${seconds(ctx, started)} s)`
            : `Verde dirigido (stage 3): ${run.cases.length} tests en ${files.length} archivos (${seconds(ctx, started)} s)`,
        }
      }
      if (verdict.kind === 'incomplete') return { ok: false, evidence: `La corrida del verde dirigido no termino.\n${tail(run.output)}` }
      return { ok: false, evidence: `Tests en rojo en el verde dirigido:\n${caseBullets(verdict.failing)}` }
    }
    const result = await corrected(ctx, { gate: 'verde', stage: '3', role: 'reviewer', task: TASKS.verdeReviewer }, check)
    const report = readOrNull(join(ctx.worktree, BLOCKAGE_REPORT)) ?? ''
    if (!result.ok) {
      ctx.degrade(
        inherited
          ? `El bloqueo del implementer persiste tras el reviewer.\n${result.evidence}\n\nReporte (${BLOCKAGE_REPORT}):\n${report}`
          : `Stage 3: el verde dirigido no pasa tras el reviewer.\n${result.evidence}`,
      )
    }
    if (inherited) blockageResolved = report
  }

  const suiteCheck = async (ctx: StageContext, attempt: number): Promise<Check> => {
    const { worktree, repoRoot } = ctx
    const resultsDir = join(ctx.logDir, `mefisto-tdd-suite-${ctx.timestamp}-issue-${ctx.issueLogTag}${attempt > 0 ? `-${attempt}` : ''}`)
    return withFileLock(join(repoRoot, '.mefisto', 'test-suite.lock'), async (): Promise<Check> => {
      const started = ctx.now().getTime()
      const full = runSuite({ root: worktree, resultsFile: join(resultsDir, 'suite.jsonl'), run: gateDeps.run })
      if (!full.complete) ctx.degrade(`La suite completa no termino.\n${tail(full.output)}`)
      const failing = failingFiles(full)
      if (failing.length === 0) return { ok: true, line: `Suite completa: ${full.cases.length} tests en verde (${seconds(ctx, started)} s)` }
      const survivors = suiteSurvivors(rerunIsolated({ root: worktree, resultsDir: join(resultsDir, 'aislados'), run: gateDeps.run }, failing))
      if (survivors.length === 0) return { ok: true, line: `Suite completa: verde tras re-correr aislados ${failing.join(', ')} (${seconds(ctx, started)} s)` }
      const mainTree = join(repoRoot, '.mefisto', 'worktrees', `mefisto-tdd-main-${ctx.issue}-${ctx.timestamp}-${attempt}`)
      ctx.worktreeGit(['worktree', 'add', '--detach', mainTree, 'origin/main'])
      let mainRuns: Map<string, TestRun>
      try {
        const onMain = [...new Set(survivors.map((each) => each.file))].filter((file) => existsSync(join(mainTree, file)))
        mainRuns = rerunIsolated({ root: mainTree, resultsDir: join(resultsDir, 'main'), run: gateDeps.run }, onMain)
      } finally {
        ctx.run('git', ['-C', worktree, 'worktree', 'remove', '--force', mainTree])
      }
      const classified = classifyPreexisting(survivors, mainRuns)
      if (classified.regressions.length > 0) {
        return { ok: false, evidence: `La suite completa tiene regresiones (rojas en la rama, verdes en origin/main):\n${caseBullets(classified.regressions)}` }
      }
      preexisting = classified.preexisting.map(caseLine)
      ctx.log.warn(`Rojos preexistentes en origin/main: ${preexisting.length}`)
      return { ok: true, line: `Suite completa: sin regresiones; ${preexisting.length} rojos preexistentes en main (${seconds(ctx, started)} s)` }
    })
  }

  const fullSuite = async (ctx: StageContext): Promise<void> => {
    ctx.log.header('Suite completa')
    await typecheckGate(ctx, FINAL_STAGE, 'reviewer')
    let attempt = 0
    const result = await corrected(ctx, { gate: 'suite', stage: FINAL_STAGE, role: 'reviewer', task: TASKS.suite }, () => suiteCheck(ctx, attempt++))
    if (!result.ok) ctx.degrade(result.evidence)
  }

  return {
    name: 'mefisto-tdd',
    scriptFile: 'mefisto-tdd-pipeline.mts',
    roles: [
      { key: 'test-writer', agentId: 'mefisto-test-writer', profile: 'balanced', label: 'Test Writer' },
      { key: 'implementer', agentId: 'mefisto-implementer', profile: 'balanced', label: 'Implementer' },
      { key: 'reviewer', agentId: 'mefisto-reviewer', profile: 'deep', label: 'Reviewer' },
    ],
    mergeRole: 'implementer',
    stages: async (ctx) => {
      if (ctx.fromStage <= 1) await stage1(ctx)
      if (ctx.fromStage <= 2) await stage2(ctx)
      await stage3(ctx)
    },
    beforePublish: fullSuite,
    correctionPrompt: tddCorrectionPrompt,
    prBody: ({ stages, blocked, corrections, commits, metricsTable, reference, issue }) =>
      tddPullRequestBody({
        testWriter: stages.get('test-writer') ?? NO_REPORT,
        implementer: stages.get('implementer') ?? NO_REPORT,
        reviewer: stages.get('reviewer') ?? NO_REPORT,
        gates,
        reviewerTests,
        preexisting,
        blockageResolved,
        restoredTests,
        helpers,
        corrections,
        blocked,
        commits,
        metricsTable,
        reference,
        issue,
      }),
  }
}

/** Corre el pipeline y devuelve su codigo de salida. */
export function mefistoTddPipeline(deps: MefistoTddDeps): Promise<number> {
  const { gates, ...pipelineDeps } = deps
  return runInternalPipeline(createTddPipeline(gates), pipelineDeps)
}

if (isEntryPoint(import.meta.url)) {
  process.exitCode = await mefistoTddPipeline({
    argv: process.argv.slice(2),
    cwd: process.cwd(),
    env: process.env,
    scriptPath: process.argv[1] ?? 'mefisto-tdd-pipeline.mts',
    out: (text) => void process.stdout.write(text),
    err: (text) => void process.stderr.write(text),
    run: capture,
    runLogged,
    hasCommand: (command) => commandExists(command),
    now: () => new Date(),
  })
}
