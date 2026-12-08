// Pipeline INTERNO de tooling para el repo de Mefisto.
//
// Uso:
//   mefisto-tooling-pipeline.mts 42
//   mefisto-tooling-pipeline.mts --issue 42
//   mefisto-tooling-pipeline.mts 42 --from-stage 2
//   mefisto-tooling-pipeline.mts 42 --models 'reviewer=<modelo>,writer=<modelo>'   modelo por stage
//   mefisto-tooling-pipeline.mts 42 --models 'writer=<proveedor>/<modelo>'   proveedor alterno, con caida al default
//   mefisto-tooling-pipeline.mts 42 --timeouts 'writer=3600'   timeout por stage (MEF-ADR-0059)
//   mefisto-tooling-pipeline.mts 42 --variant experimento-a    corrida paralela del mismo issue: sin PR, rama local
//
// Ciclo: issue -> worktree -> writer -> reviewer -> sync con main -> PR -> limpieza. Un gate que
// falla da un turno correctivo y, si persiste, la corrida termina como PR draft bloqueado (MEF-ADR-0060). Solo modifica
// archivos no ejecutables del propio plugin (docs, ADRs, agentes, comandos, config): el codigo va por
// mefisto-tdd-pipeline.mts (MEF-ADR-0059); no corre dotnet ni terraform. El motor comun con el pipeline TDD
// vive en lib/mefisto-internal-pipeline.mts.
//
// Entorno: MEFISTO_AGENT_TIMEOUT_SECONDS (timeout de cada agente, 1800), MEFISTO_RUN_AGENT_BIN
// (runner alterno), MEFISTO_AGENT_MAX_ATTEMPTS y MEFISTO_AGENT_RETRY_BACKOFF_SECONDS (reintento
// ante proveedor caido, 3 y 120), MEFISTO_HOLD_MAX_SECONDS y MEFISTO_HOLD_PROBE_SECONDS (techo y
// sondeo de la espera, 21600 y 300), MEFISTO_LAUNCH_ROOT (raiz con el estado cuando lo lanza el
// batch) y MEFISTO_MODELS_FILE (mapping de modelos).

import { join } from 'node:path'

import { capture, commandExists, isEntryPoint } from '../../../scripts/lib/cli.mts'
import { runLogged } from '../../../scripts/lib/pipeline/pipeline-log.mts'
import { runInternalPipeline } from './lib/mefisto-internal-pipeline.mts'
import type { InternalPipelineDeps, InternalPipelineSpec, StageContext, StageReport } from './lib/mefisto-internal-pipeline.mts'
import { isExecutablePath } from './lib/mefisto-test-paths.mts'
import { WRITER_CHANGE_PATHS } from './lib/mefisto-tooling-records.mts'
import { correctionPrompt, pullRequestBody, stage1Prompt, stage2Prompt } from './lib/mefisto-tooling-texts.mts'

export { resolveStageEffort, runnerCommand } from './lib/mefisto-internal-pipeline.mts'
export type { StageEffortRequest } from './lib/mefisto-internal-pipeline.mts'

export type MefistoToolingDeps = InternalPipelineDeps

const chomp = (text: string): string => text.replace(/\n+$/, '')

const NO_REPORT: StageReport = { seconds: '', holdSeconds: 0, resumed: false, summary: '' }

const lines = (text: string): string[] => text.split('\n').filter((line) => line.length > 0)

/**
 * Frontera de MEF-ADR-0059: el codigo entra por TDD. El pipeline revierte el codigo y da un turno
 * correctivo; si persiste, degrada (MEF-ADR-0060). Sin los merges, lo que trae un sync con main de
 * una corrida anterior no cuenta como cambio del agente al retomar.
 */
async function docsOnlyGate(ctx: StageContext, stage: string, role: string): Promise<void> {
  const result = await ctx.corrected(
    {
      gate: 'solo-docs',
      label: 'Solo no ejecutable',
      stage,
      role,
      task: 'el pipeline ya revirtio ese codigo. Termina el issue sin tocar archivos ejecutables; si no se puede, no lo intentes y dilo en tu resumen: el issue necesita tipo:feature o tipo:refactor y /mefisto-implement.',
    },
    () => {
      // Lo que el pipeline ya revirtio no cuenta: solo lo que sigue distinto del snapshot.
      const net = new Set(lines(ctx.worktreeGit(['diff', '--name-only', ctx.snapshot, 'HEAD'])))
      const changed = new Set([
        ...lines(ctx.worktreeGit(['log', '--no-merges', '--format=', '--name-only', `${ctx.snapshot}..HEAD`])).filter((path) => net.has(path)),
        ...lines(ctx.worktreeGit(['diff', '--name-only', 'HEAD'])),
        ...lines(ctx.worktreeGit(['ls-files', '--others', '--exclude-standard'])),
      ])
      const code = [...changed].filter(isExecutablePath).sort()
      if (code.length === 0) return { ok: true, line: '' }
      ctx.restorePaths(ctx.snapshot, code, `mefisto-tooling(#${ctx.issue}): revertir codigo ejecutable`)
      return {
        ok: false,
        evidence: `El ${role} toco codigo ejecutable y /mefisto-tooling solo acepta cambios no ejecutables; el pipeline lo revirtio:\n${code.map((path) => `  - ${path}`).join('\n')}`,
      }
    },
  )
  if (!result.ok) {
    ctx.degrade(`Stage ${stage}: ${result.evidence}\nEl cambio requiere /mefisto-implement: etiqueta el issue con tipo:feature o tipo:refactor.`)
  }
}

export const TOOLING_PIPELINE: InternalPipelineSpec = {
  name: 'mefisto-tooling',
  scriptFile: 'mefisto-tooling-pipeline.mts',
  roles: [
    { key: 'writer', agentId: 'mefisto-writer', profile: 'balanced', label: 'Writer' },
    { key: 'reviewer', agentId: 'mefisto-reviewer', profile: 'deep', label: 'Reviewer' },
  ],
  mergeRole: 'writer',
  stages: async (ctx) => {
    const { log, worktree, snapshot, issue } = ctx

    // --- Stage 1: writer ---
    if (ctx.fromStage <= 1) {
      log.header('Stage 1: Writer (implementacion)')
      const outcome = await ctx.runAgent(
        '1',
        'writer',
        stage1Prompt({ projectName: ctx.projectName, issue, issueContext: ctx.issueContext, timeout: ctx.timeoutOf('writer') }),
      )

      const changes = await ctx.corrected(
        { gate: 'cambios', label: 'Sin cambios', stage: '1', role: 'writer', task: 'implementa lo que pide el issue: tu stage no dejo ningun cambio.' },
        () => {
          const committed = ctx.run('git', ['-C', worktree, 'diff', '--quiet', snapshot, 'HEAD']).status !== 0
          const pending = chomp(ctx.run('git', ['-C', worktree, 'status', '--porcelain', '--', ...WRITER_CHANGE_PATHS]).stdout).length > 0
          return committed || pending
            ? { ok: true, line: '' }
            : {
                ok: false,
                evidence: `El writer no genero ningun cambio. Revisa el log: ${join(ctx.logDir, `mefisto-tooling-stage-1-writer-${ctx.timestamp}-issue-${ctx.issueLogTag}.log`)}`,
              }
        },
      )
      if (!changes.ok) ctx.degrade(changes.evidence)
      await ctx.scopeGate('1', 'writer')
      await docsOnlyGate(ctx, '1', 'writer')
      await ctx.runNeutralityGate('1', 'writer')
      ctx.autoCommit('writer', `mefisto-tooling(#${issue}): implementacion`)

      ctx.finishStage('1', 'writer', outcome)
      log.success('Stage 1 completado')
    }

    // --- Stage 2: reviewer ---
    {
      log.header('Stage 2: Reviewer (revision)')
      // Solo SHA, --stat y rutas: el diff completo puede no caber en el prompt y el reviewer lo pide por ruta.
      const prompt = stage2Prompt({
        projectName: ctx.projectName,
        issueContext: ctx.issueContext,
        snapshot,
        writerHead: ctx.worktreeGit(['rev-parse', 'HEAD']),
        diffStat: ctx.worktreeGit(['diff', '--stat=120', `${snapshot}..HEAD`]),
        diffNameStatus: ctx.worktreeGit(['diff', '--name-status', `${snapshot}..HEAD`]),
        timeout: ctx.timeoutOf('reviewer'),
      })
      const outcome = await ctx.runAgent('2', 'reviewer', prompt)
      await ctx.scopeGate('2', 'reviewer')
      await docsOnlyGate(ctx, '2', 'reviewer')
      await ctx.runNeutralityGate('2', 'reviewer')
      ctx.autoCommit('reviewer', `mefisto-tooling(#${issue}): revision y correcciones`)

      ctx.finishStage('2', 'reviewer', outcome)
      log.success('Stage 2 completado')
    }
  },
  correctionPrompt,
  prBody: ({ stages, blocked, corrections, commits, metricsTable, reference, issue }) =>
    pullRequestBody({
      writer: stages.get('writer') ?? NO_REPORT,
      reviewer: stages.get('reviewer') ?? NO_REPORT,
      blocked,
      corrections,
      commits,
      metricsTable,
      reference,
      issue,
    }),
}

/** Corre el pipeline y devuelve su codigo de salida. */
export function mefistoToolingPipeline(deps: MefistoToolingDeps): Promise<number> {
  return runInternalPipeline(TOOLING_PIPELINE, deps)
}

if (isEntryPoint(import.meta.url)) {
  process.exitCode = await mefistoToolingPipeline({
    argv: process.argv.slice(2),
    cwd: process.cwd(),
    env: process.env,
    scriptPath: process.argv[1] ?? 'mefisto-tooling-pipeline.mts',
    out: (text) => void process.stdout.write(text),
    err: (text) => void process.stderr.write(text),
    run: capture,
    runLogged,
    hasCommand: (command) => commandExists(command),
    now: () => new Date(),
  })
}
