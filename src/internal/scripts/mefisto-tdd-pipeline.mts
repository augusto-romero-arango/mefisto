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
// Mismo entorno que mefisto-tooling-pipeline.mts.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { capture, commandExists, isEntryPoint } from '../../../scripts/lib/cli.mts'
import { runLogged } from '../../../scripts/lib/pipeline/pipeline-log.mts'
import { readOrNull, removedTests } from '../../../scripts/lib/pipeline/tdd-gates.mts'
import { runInternalPipeline } from './lib/mefisto-internal-pipeline.mts'
import type { InternalPipelineDeps, InternalPipelineSpec, StageContext, StageReport } from './lib/mefisto-internal-pipeline.mts'
import { classifyPreexisting, greenGate, redGate, suiteSurvivors, testLossGate, testsUntouchedGate } from './lib/mefisto-tdd-gates.mts'
import { BLOCKAGE_REPORT, NO_RED_SIGNAL, REFACTOR_SIGNAL, tddPullRequestBody, tddStage1Prompt, tddStage2Prompt, tddStage3Prompt } from './lib/mefisto-tdd-texts.mts'
import { directedTests, isRunnableTestFile, isTestPath } from './lib/mefisto-test-paths.mts'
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

/** HEAD de la fase roja, para retomar desde el stage 2 o 3. */
const RED_HEAD_FILE = '.mefisto/pipeline/tdd-red-head'

const OUTPUT_TAIL_LINES = 40

const lines = (text: string): string[] => text.split('\n').filter((line) => line.length > 0)
const tail = (text: string): string => lines(text).slice(-OUTPUT_TAIL_LINES).join('\n')
const caseLine = (testCase: TestCase): string =>
  `${testCase.file} :: ${testCase.name}${testCase.message === undefined ? '' : ` -- ${testCase.message}`}`

export function createTddPipeline(overrides: Partial<TddGateDeps> = {}): InternalPipelineSpec {
  const gateDeps: TddGateDeps = { typecheck, runTests, run: capture, ...overrides }
  const gates: string[] = []
  let reviewerTests: string[] = []
  let preexisting: string[] = []

  const seconds = (ctx: StageContext, startedMs: number): number => Math.round((ctx.now().getTime() - startedMs) / 1000)
  const record = (ctx: StageContext, line: string): void => {
    gates.push(`- ${line}`)
    ctx.eventLine(`[gate] ${line}`)
    ctx.log.success(line)
  }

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

  const typecheckGate = (ctx: StageContext, stage: string): void => {
    const started = ctx.now().getTime()
    const result = gateDeps.typecheck({ repoRoot: ctx.repoRoot, worktree: ctx.worktree, run: gateDeps.run })
    if (result.status === 'unavailable') ctx.abort(`Gate de typecheck no disponible (stage ${stage}):\n${tail(result.output)}`)
    if (result.status === 'fail') {
      ctx.abort(`Stage ${stage} fallido: el typecheck no pasa.\n${tail(result.output)}\nCorrige en el worktree (${ctx.worktree}) y retoma con:\n${ctx.resumeCommand(stage === 'final' ? '3' : stage)}`)
    }
    record(ctx, `Typecheck (stage ${stage}): pasa (${seconds(ctx, started)} s)`)
  }

  const directedGreen = (ctx: StageContext, stage: string): void => {
    const started = ctx.now().getTime()
    const files = directedTests(ctx.worktree, changedSince(ctx, ctx.snapshot))
    const run = testRun(ctx, `verde-${stage}`, files)
    const verdict = greenGate(run, null)
    if (verdict.kind === 'incomplete') ctx.abort(`Stage ${stage} fallido: la corrida del verde dirigido no termino.\n${tail(run.output)}`)
    if (verdict.kind === 'red') {
      ctx.abort(
        `Stage ${stage} fallido: el verde dirigido tiene tests en rojo:\n${verdict.failing.map(caseLine).join('\n')}\nRetoma con:\n${ctx.resumeCommand(stage)}`,
      )
    }
    record(ctx, `Verde dirigido (stage ${stage}): ${run.cases.length} tests en ${files.length} archivos (${seconds(ctx, started)} s)`)
  }

  const stage1 = async (ctx: StageContext): Promise<void> => {
    const { abort, issue, worktree } = ctx
    ctx.log.header('Stage 1: Test Writer (fase roja)')
    const isRefactor = ctx.issueLabels.includes('tipo:refactor')
    const outcome = await ctx.runAgent(
      '1',
      'test-writer',
      tddStage1Prompt({ projectName: ctx.projectName, issue, issueContext: ctx.issueContext, timeout: ctx.timeoutOf('test-writer'), isRefactor }),
    )
    const committed = ctx.run('git', ['-C', worktree, 'diff', '--quiet', ctx.snapshot, 'HEAD']).status !== 0
    const pending = lines(ctx.run('git', ['-C', worktree, 'status', '--porcelain', '--', ...WRITER_CHANGE_PATHS]).stdout).length > 0
    if (!committed && !pending) abort('El test-writer no genero ningun cambio.')
    if (ctx.scopeViolated()) abort('Stage 1 fallido: el test-writer toco archivos fuera del scope de Mefisto.')
    await ctx.runNeutralityGate('1', 'test-writer')
    ctx.autoCommit('test-writer', `test(#${issue}): fase roja`)

    typecheckGate(ctx, '1')
    const started = ctx.now().getTime()
    const run = testRun(ctx, 'rojo', issueTestFiles(ctx))
    const verdict = redGate(run, { noRed: isRefactor && existsSync(join(worktree, NO_RED_SIGNAL)) })
    if (verdict.kind === 'abort') {
      const reasons = {
        incomplete: `la corrida de los tests no termino.\n${tail(run.output)}`,
        'no-tests': 'no hay archivos de test nuevos o cambiados bajo las carpetas tests/.',
        load: `estos archivos de test no cargan (import a un modulo o export inexistente; deja un stub tipado):\n${verdict.detail.join('\n')}`,
        'all-green': isRefactor
          ? `todos los tests pasan y falta la senal ${NO_RED_SIGNAL}.`
          : 'todos los tests pasan: ningun test especifica algo que falte implementar.',
      }
      abort(`Gate rojo fallido: ${reasons[verdict.reason]}`)
    }
    record(
      ctx,
      verdict.kind === 'red-confirmed'
        ? `Rojo (stage 1): ${verdict.red.length} de ${run.cases.length} tests en rojo (${seconds(ctx, started)} s)`
        : `Rojo (stage 1): todo verde con la senal no-red de tipo:refactor (${seconds(ctx, started)} s)`,
    )
    mkdirSync(join(worktree, '.mefisto', 'pipeline'), { recursive: true })
    writeFileSync(join(worktree, RED_HEAD_FILE), `${ctx.worktreeGit(['rev-parse', 'HEAD'])}\n`)
    ctx.finishStage('1', 'test-writer', outcome)
    ctx.log.success('Stage 1 completado')
  }

  const redHeadOf = (ctx: StageContext): string => {
    const content = readOrNull(join(ctx.worktree, RED_HEAD_FILE))
    if (content === null) ctx.abort(`Falta ${RED_HEAD_FILE} en el worktree: retoma desde el stage 1.`)
    return content.trim()
  }

  const stage2 = async (ctx: StageContext): Promise<void> => {
    const { abort, issue, worktree } = ctx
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
        redTests: red.length === 0 ? '(ninguno: refactor con la senal no-red)' : red.map((each) => `- ${caseLine(each)}`).join('\n'),
      }),
    )
    if (ctx.scopeViolated()) abort('Stage 2 fallido: el implementer toco archivos fuera del scope de Mefisto.')
    await ctx.runNeutralityGate('2', 'implementer')
    ctx.autoCommit('implementer', `mefisto-tdd(#${issue}): implementacion`)

    const untouched = testsUntouchedGate(changedSince(ctx, redHead))
    if (!untouched.ok) abort(`Gate de tests intactos fallido: el implementer toco rutas de test:\n${untouched.touched.join('\n')}`)
    record(ctx, 'Tests intactos (stage 2): ninguna ruta de test cambio')
    const report = readOrNull(join(worktree, BLOCKAGE_REPORT))
    if (report !== null) abort(`El implementer reporto un bloqueo (${BLOCKAGE_REPORT}):\n${report}`)
    typecheckGate(ctx, '2')
    directedGreen(ctx, '2')
    ctx.finishStage('2', 'implementer', outcome)
    ctx.log.success('Stage 2 completado')
  }

  const stage3 = async (ctx: StageContext): Promise<void> => {
    const { abort, issue, worktree, snapshot } = ctx
    ctx.log.header('Stage 3: Reviewer (refactor)')
    const testFiles = issueTestFiles(ctx)
    const headBefore = ctx.worktreeGit(['rev-parse', 'HEAD'])
    const before = testRun(ctx, 'antes-reviewer', testFiles)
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
      }),
    )
    if (ctx.scopeViolated()) abort('Stage 3 fallido: el reviewer toco archivos fuera del scope de Mefisto.')
    await ctx.runNeutralityGate('3', 'reviewer')
    ctx.autoCommit('reviewer', `mefisto-tdd(#${issue}): revision y refactor`)

    typecheckGate(ctx, '3')
    directedGreen(ctx, '3')
    const declared = removedTests(readOrNull(join(worktree, REFACTOR_SIGNAL)))
    const removed = 'invalid' in declared ? abort(`REMOVED_TESTS de ${REFACTOR_SIGNAL} no es un entero: '${declared.invalid}'`) : declared.value
    const after = testRun(
      ctx,
      'despues-reviewer',
      testFiles.filter((file) => existsSync(join(worktree, file))),
    )
    const loss = testLossGate(before, after, removed)
    if (loss.kind === 'abort') {
      abort(
        `Gate de perdida de tests fallido: ${loss.before} tests antes del reviewer, ${loss.after} despues y ${loss.removed} declarados en ${REFACTOR_SIGNAL}.\nYa no estan:\n${loss.missing.join('\n')}`,
      )
    }
    record(ctx, `Perdida de tests (stage 3): ${before.cases.length} antes, ${after.cases.length} despues, ${removed} declarados`)
    reviewerTests = changedSince(ctx, headBefore).filter(isTestPath)
    ctx.finishStage('3', 'reviewer', outcome)
    ctx.log.success('Stage 3 completado')
  }

  const fullSuite = async (ctx: StageContext): Promise<void> => {
    const { abort, worktree, repoRoot } = ctx
    ctx.log.header('Suite completa')
    typecheckGate(ctx, 'final')
    const resultsDir = join(ctx.logDir, `mefisto-tdd-suite-${ctx.timestamp}-issue-${ctx.issueLogTag}`)
    await withFileLock(join(repoRoot, '.mefisto', 'test-suite.lock'), async () => {
      const started = ctx.now().getTime()
      const full = runSuite({ root: worktree, resultsFile: join(resultsDir, 'suite.jsonl'), run: gateDeps.run })
      if (!full.complete) abort(`La suite completa no termino.\n${tail(full.output)}`)
      const failing = failingFiles(full)
      if (failing.length === 0) {
        record(ctx, `Suite completa: ${full.cases.length} tests en verde (${seconds(ctx, started)} s)`)
        return
      }
      const survivors = suiteSurvivors(rerunIsolated({ root: worktree, resultsDir: join(resultsDir, 'aislados'), run: gateDeps.run }, failing))
      if (survivors.length === 0) {
        record(ctx, `Suite completa: verde tras re-correr aislados ${failing.join(', ')} (${seconds(ctx, started)} s)`)
        return
      }
      const mainTree = join(repoRoot, '.mefisto', 'worktrees', `mefisto-tdd-main-${ctx.issue}-${ctx.timestamp}`)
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
        abort(`La suite completa tiene regresiones (rojas en la rama, verdes en origin/main):\n${classified.regressions.map(caseLine).join('\n')}`)
      }
      preexisting = classified.preexisting.map(caseLine)
      ctx.log.warn(`Rojos preexistentes en origin/main: ${preexisting.length}`)
      record(ctx, `Suite completa: sin regresiones; ${preexisting.length} rojos preexistentes en main (${seconds(ctx, started)} s)`)
    })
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
    prBody: ({ stages, commits, metricsTable, reference, issue }) =>
      tddPullRequestBody({
        testWriter: stages.get('test-writer') ?? NO_REPORT,
        implementer: stages.get('implementer') ?? NO_REPORT,
        reviewer: stages.get('reviewer') ?? NO_REPORT,
        gates,
        reviewerTests,
        preexisting,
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
