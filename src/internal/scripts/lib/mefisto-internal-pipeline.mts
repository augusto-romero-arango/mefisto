// Motor de los pipelines internos de Mefisto (tooling y TDD, MEF-ADR-0059): argumentos, runtime,
// modelos, effort y timeout por stage, issue, worktree, gates comunes (scope, neutralidad,
// changelog), sincronizacion con main, PR, status, historial y limpieza. Cada pipeline aporta sus
// roles y el cuerpo de sus stages. Un stage que no puede seguir degrada la corrida a PR draft
// `bloqueado` en vez de abortar, con turnos correctivos acotados antes (MEF-ADR-0060).

import type { ChildProcess } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { resolveEffort, resolveFallbackModel, resolveModel, resolveProviderModel } from '../../../runtime/lib/mefisto-models.mts'
import { formatFallbackLine, resolveRuntime, runtimeLibDir } from '../../../runtime/lib/mefisto-runtime.mts'
import type { Run } from '../../../../scripts/lib/azure-cli.mts'
import { CliError, COLOR } from '../../../../scripts/lib/cli.mts'
import { appendEventsLine, clockTime } from '../../../../scripts/lib/pipeline/agent-log.mts'
import { runtimeSupportsResume } from '../../../../scripts/lib/pipeline/agent-runtime.mts'
import { runnerProcess } from '../../../../scripts/lib/pipeline/pipeline-agent-run.mts'
import type { LaunchRunner, RunnerCommand } from '../../../../scripts/lib/pipeline/pipeline-agent-run.mts'
import { PipelineExit, runPipeline } from '../../../../scripts/lib/pipeline/pipeline-exit.mts'
import type { SignalSource } from '../../../../scripts/lib/pipeline/pipeline-exit.mts'
import { appendText, createAbort, createPipelineLog } from '../../../../scripts/lib/pipeline/pipeline-log.mts'
import type { Abort, LoggedRun, PipelineLog } from '../../../../scripts/lib/pipeline/pipeline-log.mts'
import { collectSummary, metricsComment } from '../../../../scripts/lib/pipeline/pipeline-pr.mts'
import { localIsoSeconds, runStamp } from '../../../../scripts/lib/pipeline/pipeline-status.mts'
import { createWorktree, issueSlug } from '../../../../scripts/lib/pipeline/pipeline-worktree.mts'
import { findOpenPrForBranch } from '../../../../scripts/lib/pipeline/pull-requests.mts'
import { renderRunMetricsTable } from '../../../../scripts/lib/pipeline/run-history.mts'
import { formatStageModelsForLog, parseStageModels, resolveStageModel } from '../../../../scripts/lib/pipeline/stage-models.mts'
import type { StageModels } from '../../../../scripts/lib/pipeline/stage-models.mts'
import { validateVariantLabel } from '../../../../scripts/lib/pipeline/variant.mts'
import { changelogFragmentAdded, changesRequireChangelog } from './mefisto-changelog-gate.mts'
import { extractFrontmatter } from './frontmatter.mts'
import { getHarnessSha, getHarnessVersion } from './mefisto-harness-version.mts'
import { neutralityRemedy } from './mefisto-release-lib.mts'
import { assertInMefisto, ensureGithooksInstalled } from './mefisto-repo.mts'
import type { MefistoRepo } from './mefisto-repo.mts'
import { validateMefistoScopeChanges } from './mefisto-scope-gate.mts'
import { parseStageTimeouts, resolveStageTimeout } from './mefisto-stage-timeouts.mts'
import type { StageTimeouts } from './mefisto-stage-timeouts.mts'
import { runToolingAgent } from './mefisto-tooling-agent.mts'
import type { AgentRole, StageModel, ToolingAgentContext, ToolingAgentOutcome } from './mefisto-tooling-agent.mts'
import {
  AUTO_COMMIT_PATHS,
  abortErrorText,
  parseToolingIssue,
  pipelineBlockedHistoryLine,
  pipelineCompletedHistoryLine,
  pipelineFailedHistoryLine,
  renderPipelineStatus,
} from './mefisto-tooling-records.mts'
import type { AgentTrack, AgentTracks, PipelineHistoryInput } from './mefisto-tooling-records.mts'
import { mergePrompt, neutralityFixPrompt } from './mefisto-tooling-texts.mts'
import type { CorrectionPromptInput, CorrectionRow } from './mefisto-tooling-texts.mts'

const SCRIPTS_DIR = join(import.meta.dirname, '..')

/** Lineas del log que el aborto reemite: la causa de un fallo de `gh` o `git` vive ahi. */
const TAIL_LOG_LINES = 20

const NODE_MODULE = /\.(mts|mjs|js)$/

/** Generadores de los adaptadores y de `dist/`; el gate de neutralidad exige que esten al dia. */
const ADAPTER_GENERATORS: readonly string[] = ['src/internal/scripts/generate-internal-adapters.mts', 'src/published/scripts/generate-published-adapters.mts']

/** Salida de una corrida degradada a PR draft `bloqueado` (MEF-ADR-0060 decision 5). */
export const BLOCKED_EXIT = 3

/**
 * Turnos correctivos de los stages de agente por corrida; cada gate de cada stage tiene a lo sumo
 * uno. Los gates del stage `final` no los consumen: atrapan errores que el presupuesto de los
 * agentes ya no podria corregir (MEF-ADR-0060 decision 2).
 */
export const CORRECTIONS_PER_RUN = 3

/** Stage de los gates que corren tras el ultimo agente: changelog y suite completa. */
export const FINAL_STAGE = 'final'

/** Lo lanza `degrade`: el motor lo atrapa y publica lo hecho como PR draft `bloqueado`. */
class PipelineBlocked extends Error {
  readonly reason: string

  constructor(reason: string) {
    super(reason)
    this.reason = reason
  }
}

export interface InternalPipelineDeps {
  argv: string[]
  /** Directorio desde el que se lanza: el repo de Mefisto o, en un batch, su raiz ejecutable. */
  cwd: string
  env: NodeJS.ProcessEnv
  /** Ruta con que se muestra el script en el mensaje de uso. */
  scriptPath: string
  out: (text: string) => void
  err: (text: string) => void
  /** `git` y `gh` cuando su salida se lee. */
  run: Run
  /** `git` y `gh` cuando su salida va al log. */
  runLogged: LoggedRun
  hasCommand: (command: string) => boolean
  now: () => Date
  /** Esperas de reintento y de hold; por defecto duerme de verdad. */
  sleep?: (seconds: number) => Promise<void>
  /** Sustituye al proceso del runner; sin el se lanza el runner neutral como proceso hijo. */
  launchRunner?: LaunchRunner
  /** Si el runtime sabe reanudar una sesion; por defecto lo responde su adaptador. */
  supportsResume?: (runtime: string) => boolean | Promise<boolean>
  signals?: SignalSource
  exit?: (code: number) => void
}

export interface StageEffortRequest {
  key: string
  agentId: string
  /** Carpeta de las fuentes neutrales de los agentes. */
  agentsDir: string
  runtime: string
  mappingFile: string
  eventsLog: string
  env: NodeJS.ProcessEnv
  now: Date
}

/**
 * Effort nativo de un agente a partir del nivel que declara su fuente neutral. Devuelve el
 * mensaje de aborto si la fuente no lo declara o el mapping no lo resuelve.
 */
export async function resolveStageEffort(request: StageEffortRequest): Promise<{ effort: string } | { error: string }> {
  const agentFile = join(request.agentsDir, `${request.agentId}.md`)
  let level = ''
  try {
    const front = extractFrontmatter(readFileSync(agentFile, 'utf8'))
    if (front.status === 0) {
      const parsed: unknown = JSON.parse(front.text)
      const effort = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>).effort : undefined
      if (typeof effort === 'string') level = effort
      else if (effort !== undefined && effort !== null && effort !== false) level = JSON.stringify(effort)
    }
  } catch {
    level = ''
  }
  if (level.length === 0) {
    return {
      error: `No se pudo resolver el effort de ${request.agentId}: MEFISTO_EFFORTS_ERROR=la fuente ${agentFile} no declara 'effort' o es ilegible`,
    }
  }
  const resolved = await resolveEffort({
    runtime: request.runtime,
    agentId: request.agentId,
    level,
    mappingFile: request.mappingFile,
    env: request.env,
  })
  if ('error' in resolved) {
    const reason = resolved.error.length > 0 ? resolved.error : 'motivo desconocido'
    return { error: `No se pudo resolver el effort de ${request.agentId} (nivel ${level}): MEFISTO_EFFORTS_ERROR=${reason}` }
  }
  const native = resolved.effort.length > 0 ? resolved.effort : '<heredado>'
  appendEventsLine(request.eventsLog, `[${clockTime(request.now)}] EFFORTS: ${request.key} -> ${native} (nivel ${level})`)
  return { effort: resolved.effort }
}

/** Runner neutral, o el de `MEFISTO_RUN_AGENT_BIN`: un modulo de Node se lanza con este mismo Node. */
export function runnerCommand(env: NodeJS.ProcessEnv): RunnerCommand {
  const override = env.MEFISTO_RUN_AGENT_BIN ?? ''
  const path = override.length > 0 ? override : join(SCRIPTS_DIR, '..', '..', 'runtime', 'mefisto-run-agent.mts')
  if (override.length === 0 || NODE_MODULE.test(path)) return { command: process.execPath, args: [path] }
  return { command: path, args: [] }
}

/** Un rol del pipeline, en orden de stage: `--models` y `--timeouts` usan su `key`. */
export interface RoleSpec {
  key: AgentRole
  agentId: string
  profile: string
  /** Etiqueta en la tabla de metricas del PR. */
  label: string
}

/** Cuanto costo un stage: lo que el cuerpo del PR reporta por rol. */
export interface StageReport {
  seconds: string
  holdSeconds: number
  resumed: boolean
  summary: string
}

export interface PrBodyInput {
  stages: ReadonlyMap<AgentRole, StageReport>
  /** Motivo de la degradacion, o null si la corrida se completo. */
  blocked: string | null
  corrections: readonly CorrectionRow[]
  commits: string
  metricsTable: string
  reference: string
  issue: string
}

/** Resultado de un gate: la linea que lo registra, o la evidencia de por que falla. */
export type Check = { ok: true; line: string } | { ok: false; evidence: string }

/** Un turno correctivo: el gate (clave en logs y metricas), su nombre en el PR y quien lo corre. */
export interface CorrectionTurn {
  gate: string
  label: string
  stage: string
  role: AgentRole
  task: string
  /** Prompt propio del gate; sin el, el de `correctionPrompt` del pipeline. */
  prompt?: (evidence: string) => string
}

/** Lo que el motor ofrece al cuerpo de los stages. */
export interface StageContext {
  issue: string
  issueTitle: string
  issueContext: string
  issueLabels: readonly string[]
  /** Checkout desde el que corre el pipeline: su `node_modules/` y su `.mefisto/` son compartidos. */
  repoRoot: string
  projectName: string
  worktree: string
  snapshot: string
  fromStage: number
  variant: string
  timestamp: string
  issueLogTag: string
  logDir: string
  /** Segundos del watchdog de un rol, ya resueltos. */
  timeoutOf: (role: AgentRole) => string
  log: PipelineLog
  abort: Abort
  eventLine: (text: string) => void
  err: (text: string) => void
  now: () => Date
  /** `git` en el worktree: aborta el pipeline con su codigo si falla. */
  worktreeGit: (args: string[]) => string
  /** `deps.run` con el directorio y el entorno del pipeline. */
  run: (command: string, args: string[]) => ReturnType<Run>
  runAgent: (stage: string, agent: string, prompt: string) => Promise<ToolingAgentOutcome>
  runNeutralityGate: (stage: string, role: AgentRole) => Promise<void>
  autoCommit: (phase: string, message: string) => void
  /** Termina la corrida publicando lo hecho como PR draft `bloqueado` con `reason` (MEF-ADR-0060). */
  degrade: (reason: string) => never
  /**
   * Turno correctivo de `gate` en `stage` para `role`, con su scope, neutralidad y commit. Devuelve
   * false sin correr nada si el gate ya uso el suyo o, fuera del stage final, la corrida agoto los suyos.
   */
  runCorrection: (gate: string, stage: string, role: AgentRole, prompt: string) => Promise<boolean>
  /**
   * Un gate con su turno correctivo (MEF-ADR-0060 decision 1): si `check` falla, el agente recibe
   * la evidencia y el gate se re-evalua una vez. Devuelve el ultimo resultado; la fila del PR la
   * anota el motor.
   */
  corrected: (turn: CorrectionTurn, check: () => Check | Promise<Check>, afterCorrection?: () => void) => Promise<Check>
  /** Anota un turno correctivo que el pipeline evaluo por su cuenta. */
  recordCorrection: (gateKey: string, row: CorrectionRow) => void
  /** Revierte `paths` a como estaban en `sha` (o los borra si no existian) y hace commit. */
  restorePaths: (sha: string, paths: readonly string[], message: string) => void
  /** Scope de Mefisto al cierre de un stage: revierte lo que cae fuera y da un turno correctivo; si persiste, degrada. */
  scopeGate: (stage: string, role: AgentRole) => Promise<void>
  /** Cierra el stage de `role`: duracion, metricas, espera y status `<stage>-<role>` en passed. */
  finishStage: (stage: string, role: AgentRole, outcome: ToolingAgentOutcome) => void
  resumeCommand: (stage: string) => string
}

export interface InternalPipelineSpec {
  /** `mefisto-tooling`, `mefisto-tdd`: nombra status, logs, historial y mensajes. */
  name: string
  /** Script del pipeline bajo `src/internal/scripts/`, para la linea de retoma. */
  scriptFile: string
  roles: readonly RoleSpec[]
  /** Rol que resuelve los conflictos del merge con main. */
  mergeRole: AgentRole
  stages: (ctx: StageContext) => Promise<void>
  /** Gates tras el sync con main y antes del PR. */
  beforePublish?: (ctx: StageContext) => Promise<void>
  /** Prompt del turno correctivo de un gate (MEF-ADR-0060). */
  correctionPrompt: (input: CorrectionPromptInput) => string
  prBody: (input: PrBodyInput) => string
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

function nonEmpty(value: string | undefined): string | undefined {
  return value !== undefined && value.length > 0 ? value : undefined
}

const chomp = (text: string): string => text.replace(/\n+$/, '')

/** `1 o 2`, `1, 2 o 3`. */
function stageRange(count: number): string {
  const numbers = Array.from({ length: count }, (_, index) => String(index + 1))
  return numbers.length === 1 ? '1' : `${numbers.slice(0, -1).join(', ')} o ${numbers.at(-1)}`
}

interface RunState {
  issue: string
  issueTitle: string
  variant: string
  runtime: string
  timestamp: string
  statusFilename: string
  logFile: string
  logFileAbs: string
  /** Vacio hasta preparar el directorio del pipeline: antes de eso un aborto no deja status. */
  pipelineDir: string
  worktree: string
  currentStage: string
  tracks: Map<AgentRole, AgentTrack>
  pr: string
  error: string
  harnessVersion: string
  harnessSha: string
}

/** Corre un pipeline interno y devuelve su codigo de salida. */
export async function runInternalPipeline(spec: InternalPipelineSpec, deps: InternalPipelineDeps): Promise<number> {
  const { env, cwd, out, err, now } = deps
  const statusDefault = `pipeline-status-${spec.name}.json`

  let repo: MefistoRepo
  try {
    repo = assertInMefisto(cwd, { run: deps.run, hasCommand: deps.hasCommand })
  } catch (error) {
    if (!(error instanceof CliError)) throw error
    err(`${error.message}\n`)
    return 1
  }
  const githooks = ensureGithooksInstalled(repo.root)
  // git entrega la raiz con `/` tambien en Windows: las rutas que se arman sobre ella se normalizan.
  const root = resolve(repo.root)
  if (githooks !== null) err(`${githooks}\n`)

  const stateDir = nonEmpty(env.MEFISTO_STATE_DIR) ?? join(root, '.mefisto', 'pipeline')
  const legacyStateDir = nonEmpty(env.MEFISTO_LEGACY_STATE_DIR) ?? join(root, '.claude', 'pipeline')
  // Lo que el bash exportaba al runner, al agente y a los CLIs.
  const childEnv: NodeJS.ProcessEnv = {
    ...env,
    MEFISTO_STATE_DIR: stateDir,
    MEFISTO_LEGACY_STATE_DIR: legacyStateDir,
    MEFISTO_LEGACY_STATE_REL: join('.claude', 'pipeline'),
    MEFISTO_REPO_ROOT: root,
    MEFISTO_PROJECT_NAME: repo.projectName,
    ...(deps.hasCommand('gh') ? { MEFISTO_REPO_SLUG: repo.repoSlug } : {}),
    MEFISTO_RUNTIME_LIB_DIR: runtimeLibDir(env),
  }
  const modelsFile = nonEmpty(env.MEFISTO_MODELS_FILE) ?? join(nonEmpty(env.MEFISTO_LAUNCH_ROOT) ?? root, '.mefisto', 'models.json')

  const logDir = join(stateDir, 'logs')
  const timestamp = runStamp(now())
  const run: RunState = {
    issue: '',
    issueTitle: '',
    variant: '',
    runtime: '',
    timestamp,
    statusFilename: statusDefault,
    logFile: join(logDir, `${spec.name}-pipeline-${timestamp}.log`),
    logFileAbs: '',
    pipelineDir: '',
    worktree: '',
    currentStage: 'setup',
    tracks: new Map(spec.roles.map((role) => [role.key, { duration: '', result: 'pending', metrics: '' }])),
    pr: '',
    error: '',
    // Una sola vez y antes del worktree: el commit identifica la maquinaria que corre.
    harnessVersion: getHarnessVersion(),
    harnessSha: getHarnessSha(cwd, deps.run),
  }
  const trackOf = (role: AgentRole): AgentTrack | null => run.tracks.get(role) ?? null
  const agentTracks = (): AgentTracks => spec.roles.map((role) => [role.key, trackOf(role.key) as AgentTrack] as const)
  const currentLog = (): string => (run.logFileAbs.length > 0 ? run.logFileAbs : run.logFile)
  const log = createPipelineLog({ logFile: currentLog, out, now })
  const eventsLog = (): string => join(run.pipelineDir, 'events.log')
  const eventLine = (text: string): void => appendEventsLine(eventsLog(), `[${clockTime(now())}] ${text}`)

  const updateStatus = (stage: string, state: string): void => {
    run.currentStage = stage
    writeFileSync(
      join(run.pipelineDir, run.statusFilename),
      renderPipelineStatus({
        pipeline: spec.name,
        issue: run.issue,
        title: run.issueTitle,
        variant: run.variant,
        runtime: run.runtime,
        started: run.timestamp,
        stage,
        state,
        updated: localIsoSeconds(now()),
        worktree: run.worktree,
        log: currentLog(),
        agents: agentTracks(),
        pr: run.pr,
        error: run.error,
      }),
    )
  }
  const historyInput = (): PipelineHistoryInput => ({
    pipeline: spec.name,
    issue: run.issue,
    title: run.issueTitle,
    variant: run.variant,
    runtime: run.runtime,
    harnessVersion: run.harnessVersion,
    harnessSha: run.harnessSha,
    started: run.timestamp,
    finished: localIsoSeconds(now()),
    agents: agentTracks(),
  })

  const abort: Abort = createAbort({
    log,
    tailLines: TAIL_LOG_LINES,
    worktree: () => run.worktree,
    stream: err,
    leadingBlankLine: false,
    inspectHint: false,
    onStart: (message) => {
      run.error = abortErrorText(message)
    },
    record: () => {
      if (run.pipelineDir.length === 0) return
      updateStatus(run.currentStage, 'failed')
      appendText(
        join(run.pipelineDir, 'pipeline-history.jsonl'),
        pipelineFailedHistoryLine({ ...historyInput(), stage: run.currentStage, error: run.error }),
      )
    },
  })

  let runnerChild: ChildProcess | null = null

  /** `git` cuya salida se necesita: si falla, el pipeline termina con su codigo, sin mas mensajes. */
  const git = (args: string[]): string => {
    const result = deps.run('git', args, { cwd, env: childEnv })
    if (result.status !== 0) {
      if (result.stderr.length > 0) err(result.stderr)
      throw new PipelineExit(result.status ?? 1)
    }
    return chomp(result.stdout)
  }
  const logged = (command: string, args: string[], file: string = currentLog()): boolean =>
    deps.runLogged(command, args, file, { cwd, env: childEnv }) === 0

  const main = async (): Promise<number> => {
    // --- Argumentos ---
    const argv = [...deps.argv]
    if (argv.length === 0) {
      out(
        `Uso: ${deps.scriptPath} [--issue NUM | NUM] [--from-stage N] [--models 'agente=modelo[,agente=modelo...]'] [--timeouts 'agente=segundos[,agente=segundos...]'] [--variant <label>]\n`,
      )
      return 1
    }
    let fromStage = '1'
    let modelsSpec = ''
    let timeoutsSpec = ''
    const positional: string[] = []
    const valueOf = (missing: string): string => {
      if (argv.length < 2) abort(missing)
      const value = argv[1] ?? ''
      argv.splice(0, 2)
      return value
    }
    while (argv.length > 0) {
      const arg = argv[0] ?? ''
      if (arg === '--issue') run.issue = valueOf('Falta el numero de issue')
      else if (arg === '--from-stage') fromStage = valueOf('Falta el numero de stage')
      else if (arg === '--status-file') run.statusFilename = valueOf('Falta el nombre del archivo de status')
      else if (arg === '--models') modelsSpec = valueOf('Falta el valor de --models')
      else if (arg === '--timeouts') timeoutsSpec = valueOf('Falta el valor de --timeouts')
      else if (arg === '--variant') run.variant = valueOf('Falta el valor de --variant')
      else if (/^[0-9]/.test(arg)) {
        positional.push(arg)
        argv.shift()
      } else abort(`Argumento no reconocido: ${arg}`)
    }
    if (positional.length > 0 && run.issue.length === 0) run.issue = positional[0] ?? ''
    if (run.issue.length === 0) abort('Falta el numero de issue')
    const issue = run.issue

    // --- Variante: se valida antes del worktree y antes de nombrar cualquier archivo ---
    const variant = run.variant
    let issueLogTag = issue
    if (variant.length > 0) {
      const invalid = validateVariantLabel(variant)
      if (invalid !== null) abort(`--variant mal formado: ${invalid}`)
      issueLogTag = `${issue}-${variant}`
      // Dos variantes del mismo segundo comparten marca de tiempo: sin el label escribirian al mismo log.
      run.logFile = join(logDir, `${spec.name}-pipeline-${timestamp}-${variant}.log`)
    }
    if (run.statusFilename === statusDefault) {
      run.statusFilename =
        variant.length > 0 ? `pipeline-status-${spec.name}-${issue}-${variant}.json` : `pipeline-status-${spec.name}-${issue}.json`
    }
    const stageCount = spec.roles.length
    if (!/^[0-9]+$/.test(fromStage) || Number(fromStage) < 1 || Number(fromStage) > stageCount) {
      abort(`--from-stage debe ser ${stageRange(stageCount)} (recibido: ${fromStage})`)
    }

    // --- Frontera neutral, antes de crear el worktree ---
    const globalTimeout = nonEmpty(env.MEFISTO_AGENT_TIMEOUT_SECONDS) ?? '1800'
    if (!/^[0-9]+$/.test(globalTimeout)) abort(`MEFISTO_AGENT_TIMEOUT_SECONDS '${globalTimeout}' no es un entero`)
    if (Number(globalTimeout) <= 0) abort(`MEFISTO_AGENT_TIMEOUT_SECONDS debe ser mayor que 0 (recibido: ${globalTimeout})`)
    const parsedTimeouts = parseStageTimeouts(timeoutsSpec)
    if ('error' in parsedTimeouts) abort(`--timeouts mal formado: ${parsedTimeouts.error}`)
    const stageTimeouts: StageTimeouts = parsedTimeouts.timeouts
    for (const command of ['gh', 'git']) {
      if (!deps.hasCommand(command)) abort(`Falta comando requerido: ${command}`)
    }
    const resolved = await resolveRuntime('', env, deps.hasCommand)
    if ('error' in resolved) abort(`No se pudo resolver el runtime activo: ${resolved.error}`)
    const runtime = resolved.runtime
    if (!deps.hasCommand(runtime)) {
      abort(`Falta el CLI del runtime resuelto ('${runtime}'). Fija MEFISTO_RUNTIME con un runtime instalado.`)
    }
    run.runtime = runtime

    // --- Directorio del pipeline ---
    mkdirSync(logDir, { recursive: true })
    mkdirSync(join(stateDir, 'metrics'), { recursive: true })
    writeFileSync(run.logFile, `Pipeline ${spec.name} iniciado: ${timestamp}\n`)
    run.pipelineDir = realpathSync.native(stateDir)
    const logDirAbs = realpathSync.native(logDir)
    run.logFileAbs = realpathSync.native(run.logFile)
    appendFileSync(eventsLog(), '')
    appendText(eventsLog(), `=== SESSION ${spec.name.toUpperCase()} ${timestamp} issue:${issue} from-stage:${fromStage} ===\n`)
    eventLine(`RUNTIME: ${runtime}`)

    // --- Modelos, effort y timeout: un valor malformado aborta antes de que exista el worktree ---
    const parsedModels = parseStageModels(modelsSpec)
    if ('error' in parsedModels) abort(`--models mal formado: ${parsedModels.error.length > 0 ? parsedModels.error : 'formato invalido'}`)
    const stageModels: StageModels = parsedModels.models
    if (stageModels.size > 0) {
      const summary = formatStageModelsForLog(stageModels)
      log.log(`Modelos por stage (--models): ${summary}`)
      eventLine(`MODELS: ${summary}`)
    }
    // El override --models gana por clave exacta; sin el decide el mapping local, luego el adaptador.
    // Un `proveedor/modelo` se descompone (MEF-ADR-0058): sin proveedor honrable el stage corre con el default.
    const resolveStageModelFor = async (key: string, agentId: string, profile: string): Promise<StageModel> => {
      const explicit = resolveStageModel(stageModels, key, '')
      let requested = explicit
      if (explicit.length > 0) {
        eventLine(`MODELS: ${key} -> ${explicit} (override --models)`)
      } else {
        const model = await resolveModel({ runtime, agentId, profile, mappingFile: modelsFile, env })
        if ('error' in model) {
          abort(`No se pudo resolver el modelo de ${agentId} (perfil ${profile}): ${model.error.length > 0 ? model.error : 'motivo desconocido'}`)
        }
        requested = model.model
        eventLine(`MODELS: ${key} -> ${requested.length > 0 ? requested : '<heredado>'} (perfil ${profile})`)
      }
      const split = resolveProviderModel({ runtime, model: requested, mappingFile: modelsFile })
      if (split.kind === 'direct') {
        return { requested, effective: split.model, providerConfig: '', fallback: '', startedOnFallback: false }
      }
      const fallbackModel = await resolveFallbackModel({ runtime, agentId, profile, mappingFile: modelsFile, env })
      if ('error' in fallbackModel) {
        abort(`No se pudo resolver el modelo de fallback de ${agentId} (perfil ${profile}): ${fallbackModel.error.length > 0 ? fallbackModel.error : 'motivo desconocido'}`)
      }
      const fallback = fallbackModel.model
      if (split.kind === 'provider') {
        eventLine(`MODELS: ${key} -> proveedor ${split.provider}, modelo ${split.model} (fallback ${fallback.length > 0 ? fallback : '<heredado>'})`)
        return { requested, effective: split.model, providerConfig: split.providerConfig, fallback, startedOnFallback: false }
      }
      eventLine(formatFallbackLine(agentId, requested, fallback.length > 0 ? fallback : '<heredado>', split.reason))
      return { requested, effective: fallback, providerConfig: '', fallback, startedOnFallback: true }
    }
    const models = new Map<AgentRole, StageModel>()
    for (const role of spec.roles) models.set(role.key, await resolveStageModelFor(role.key, role.agentId, role.profile))
    const efforts = new Map<AgentRole, string>()
    for (const role of spec.roles) {
      const effort = await resolveStageEffort({
        key: role.key,
        agentId: role.agentId,
        agentsDir: join(SCRIPTS_DIR, '..', 'agents'),
        runtime,
        mappingFile: modelsFile,
        eventsLog: eventsLog(),
        env,
        now: now(),
      })
      if ('error' in effort) abort(effort.error)
      efforts.set(role.key, effort.effort)
    }
    if (stageTimeouts.size > 0) {
      const summary = formatStageModelsForLog(new Map([...stageTimeouts].map(([key, seconds]) => [key, String(seconds)])))
      log.log(`Timeouts por stage (--timeouts): ${summary}`)
    }
    const timeouts = new Map<AgentRole, string>()
    for (const role of spec.roles) {
      const timeout = resolveStageTimeout({ key: role.key, agentId: role.agentId, overrides: stageTimeouts, runtime, mappingFile: modelsFile, env })
      if ('error' in timeout) abort(`No se pudo resolver el timeout de ${role.agentId}: ${timeout.error}`)
      const { seconds, source } = timeout
      timeouts.set(role.key, String(seconds))
      if (source === '--timeouts' || source === 'models.json') eventLine(`TIMEOUTS: ${role.key} -> ${seconds}s (${source})`)
    }
    const timeoutOf = (role: AgentRole): string => timeouts.get(role) ?? globalTimeout
    const roleKeys = new Set(spec.roles.map((role) => role.key))

    if (variant.length > 0) {
      log.log(`Modo variante: '${variant}' -- sin push, sin PR, sin comentario al issue (CA-3); rama queda local`)
      eventLine(`VARIANT: ${variant}`)
    }

    // --- Issue ---
    log.header('Preparando contexto')
    log.log(`Descargando issue #${issue} del repo de Mefisto...`)
    const viewed = deps.run('gh', ['issue', 'view', issue, '--json', 'number,title,body,state,labels'], { cwd, env: childEnv })
    appendText(currentLog(), viewed.stderr)
    if (viewed.status !== 0) abort(`No se pudo obtener el issue #${issue} (debe existir en este repo)`)
    const view = parseToolingIssue(chomp(viewed.stdout))
    if (view.state !== 'OPEN') abort(`El issue #${issue} esta ${view.state} -- solo se procesan issues abiertos.`)
    if (view.title === null) throw new PipelineExit(1)
    run.issueTitle = view.title
    const issueTitle = view.title
    const reference = view.manualClose ? 'Refs' : 'Closes'
    const completionNote = view.manualClose ? ' Este PR no cierra el issue (label cierre:manual).' : ''
    const issueContext = `# Issue #${issue}: ${issueTitle}\n\n${view.body}`
    log.log(`Issue: ${issueTitle}`)
    writeFileSync(join(stateDir, `${spec.name}-input.md`), `${issueContext}\n`)

    // --- Worktree ---
    log.header('Preparando worktree')
    const repoRoot = resolve(nonEmpty(env.MEFISTO_LAUNCH_ROOT) ?? root)
    const currentBranch = git(['-C', repoRoot, 'rev-parse', '--abbrev-ref', 'HEAD'])
    let branch = `worktree-mefisto-issue-${issue}-${issueSlug(issueTitle)}`
    // Sufijo de la variante: varias corridas del mismo issue conviven sin chocar.
    if (variant.length > 0) branch = `${branch}-${variant}`
    const worktree = join(repoRoot, '.mefisto', 'worktrees', branch)
    run.worktree = worktree
    const worktreeGit = (args: string[]): string => git(['-C', worktree, ...args])

    let snapshot: string
    if (Number(fromStage) > 1) {
      if (!isDirectory(worktree)) abort(`No existe el worktree en ${worktree}. No se puede retomar desde Stage ${fromStage}.`)
      log.log(`Retomando desde Stage ${fromStage} -- worktree existente: ${worktree}`)
      snapshot = worktreeGit(['merge-base', 'HEAD', 'main'])
      log.log(`Snapshot detectado: ${snapshot}`)
    } else {
      createWorktree(
        { repoRoot, branch, currentBranch, path: worktree },
        {
          run: deps.run,
          runLogged: (command, args, _file, options) => deps.runLogged(command, args, run.logFile, options),
          log,
          abort,
          cwd: repoRoot,
          env: childEnv,
        },
      )
      mkdirSync(join(worktree, '.mefisto', 'pipeline', 'summaries'), { recursive: true })
      updateStatus('setup', 'running')
      snapshot = worktreeGit(['rev-parse', 'HEAD'])
      log.log(`Snapshot: ${snapshot}`)
    }

    let turnHead = snapshot
    const launchRunner =
      deps.launchRunner ??
      runnerProcess({
        runner: runnerCommand(env),
        env: childEnv,
        cwd,
        appendOutput: true,
        onChild: (child) => {
          runnerChild = child
        },
      })
    const agentContext: ToolingAgentContext = {
      runtime,
      worktree,
      snapshot,
      logDir: logDirAbs,
      pipelineDir: run.pipelineDir,
      eventsLog: eventsLog(),
      timestamp,
      issueLogTag,
      systemFile: join(SCRIPTS_DIR, '..', 'prompts', 'noninteractive-system.md'),
      pipeline: spec.name,
      roleOf: (agent) => agent,
      agentIdOf: (role) => spec.roles.find((candidate) => candidate.key === role)?.agentId ?? `mefisto-${role}`,
      timeout: timeoutOf,
      model: (role) => models.get(role) as StageModel,
      effort: (role) => efforts.get(role) ?? '',
      env,
      log,
      out,
      // Un fallo terminal de agente descarta el trabajo del turno y degrada (MEF-ADR-0060 decision 7).
      abort: (message: string): never => {
        deps.run('git', ['-C', worktree, 'reset', '--hard', turnHead], { cwd, env: childEnv })
        deps.run('git', ['-C', worktree, 'clean', '-fd'], { cwd, env: childEnv })
        throw new PipelineBlocked(message)
      },
      onStart: (stage, agent) => {
        const track = trackOf(agent)
        if (track !== null) track.result = 'running'
        updateStatus(`${stage}-${agent}`, 'running')
      },
      onFailed: (stage, agent, seconds, metrics) => {
        const track = trackOf(agent)
        if (track !== null) {
          track.duration = String(seconds)
          track.result = 'failed'
        }
        // Por stage, no por agente: el merge corre con un rol de un stage y no debe pisar sus metricas.
        const stageRole = /^[0-9]+$/.test(stage) ? spec.roles[Number(stage) - 1] : undefined
        if (stageRole !== undefined) (trackOf(stageRole.key) as AgentTrack).metrics = metrics
        updateStatus(`${stage}-${agent}`, 'failed')
      },
      launchRunner,
      supportsResume: () => (deps.supportsResume ?? ((id: string) => runtimeSupportsResume(id, { env: childEnv })))(runtime),
      run: deps.run,
      now,
      sleep: deps.sleep ?? ((seconds) => new Promise<void>((done) => setTimeout(done, seconds * 1000))),
    }
    const fellBackRoles = new Set<AgentRole>()
    const runAgent = async (stage: string, agent: string, prompt: string): Promise<ToolingAgentOutcome> => {
      turnHead = worktreeGit(['rev-parse', 'HEAD'])
      const outcome = await runToolingAgent(agentContext, stage, agent, prompt)
      if (outcome.fellBack && roleKeys.has(agent)) fellBackRoles.add(agent)
      return outcome
    }

    const scopeViolations = (): string[] => {
      const check = validateMefistoScopeChanges(worktree, snapshot, { run: deps.run })
      if (check.violations.length > 0) err(`${check.message.join('\n')}\n`)
      return check.violations
    }
    const stageAll = (): void => void deps.run('git', ['-C', worktree, 'add', '-A'], { cwd, env: childEnv })
    // Los generadores del worktree, no los del checkout principal: la fuente y su generador van juntos.
    const regenerateAdapters = (): void => {
      for (const generator of ADAPTER_GENERATORS) {
        if (existsSync(join(worktree, generator))) deps.run(process.execPath, [join(worktree, generator)], { cwd: worktree, env: childEnv })
      }
    }
    const neutralityScan = (): { passed: boolean; output: string } => {
      const result = deps.run(process.execPath, [join(SCRIPTS_DIR, 'mefisto-neutrality-gate.mts'), '--root', worktree], { cwd, env: childEnv })
      return { passed: result.status === 0, output: chomp(result.stdout + result.stderr) }
    }
    const resumeCommand = (stage: string): string =>
      `  node src/internal/scripts/${spec.scriptFile} ${issue} --from-stage ${stage}${variant.length > 0 ? ` --variant ${variant}` : ''}`

    // El gate se carga del checkout principal y escanea el worktree; el mismo rol tiene su turno
    // correctivo antes de degradar (MEF-ADR-0060).
    const runNeutralityGate = async (stage: string, role: AgentRole): Promise<void> => {
      const result = await corrected(
        {
          gate: 'neutralidad',
          label: 'Neutralidad de runtime',
          stage,
          role,
          task: 'corrige las fugas',
          prompt: (evidence) => neutralityFixPrompt({ projectName: repo.projectName, issue, gateOutput: evidence, remedy: neutralityRemedy(evidence) }),
        },
        () => {
          // Una distribucion desactualizada no gasta turno correctivo: se regenera de su fuente.
          // El gate lee lo versionado: lo nuevo del agente se registra en el indice antes de escanear.
          regenerateAdapters()
          stageAll()
          const scan = neutralityScan()
          return scan.passed ? { ok: true, line: '' } : { ok: false, evidence: scan.output }
        },
      )
      if (result.ok) {
        log.success('Gate de neutralidad: sin fugas')
        return
      }
      degrade(
        `Stage ${stage}: el ${role} dejo fuga(s) de neutralidad de runtime (MEF-ADR-0049) tras su turno correctivo:\n${result.evidence}\n${neutralityRemedy(result.evidence)}`,
      )
    }

    // Cada ruta se agrega por separado: una que no exista no impide agregar las demas.
    const autoCommit = (phase: string, message: string): void => {
      const pending = deps.run('git', ['-C', worktree, 'status', '--porcelain', '--', ...AUTO_COMMIT_PATHS], { cwd, env: childEnv })
      if (chomp(pending.stdout).length === 0) return
      log.log(`Haciendo commit automatico (fase ${phase})...`)
      for (const path of AUTO_COMMIT_PATHS) deps.run('git', ['-C', worktree, 'add', path], { cwd, env: childEnv })
      logged('git', ['-C', worktree, 'commit', '-m', message])
    }

    const holds = new Map<AgentRole, { seconds: number; resumed: boolean }>(spec.roles.map((role) => [role.key, { seconds: 0, resumed: false }]))
    const finishStage = (stage: string, role: AgentRole, outcome: ToolingAgentOutcome): void => {
      const track = trackOf(role) as AgentTrack
      track.duration = String(outcome.seconds)
      track.metrics = outcome.metrics
      track.result = 'passed'
      holds.set(role, { seconds: outcome.holdSeconds, resumed: outcome.resumed })
      updateStatus(`${stage}-${role}`, 'passed')
    }

    const degrade = (reason: string): never => {
      throw new PipelineBlocked(reason)
    }
    const restorePaths = (sha: string, paths: readonly string[], message: string): void => {
      for (const path of paths) {
        if (deps.run('git', ['-C', worktree, 'cat-file', '-e', `${sha}:${path}`], { cwd, env: childEnv }).status === 0) {
          worktreeGit(['checkout', sha, '--', path])
        } else {
          rmSync(join(worktree, path), { force: true })
        }
      }
      // Una ruta que nunca estuvo versionada ya no existe: su `git add` falla y no importa.
      for (const path of paths) deps.run('git', ['-C', worktree, 'add', '-A', '--', path], { cwd, env: childEnv })
      if (deps.run('git', ['-C', worktree, 'diff', '--cached', '--quiet'], { cwd, env: childEnv }).status !== 0) logged('git', ['-C', worktree, 'commit', '-q', '-m', message])
    }

    const corrections: CorrectionRow[] = []
    // El resultado tambien va a events.log: en modo variante no hay PR que lleve la tabla.
    const recordCorrection = (gateKey: string, row: CorrectionRow): void => {
      corrections.push(row)
      eventLine(`[correccion] ${gateKey}@${row.stage}: ${row.result}`)
    }
    const correctionsUsed = new Set<string>()
    const runCorrection = async (gateKey: string, stage: string, role: AgentRole, prompt: string): Promise<boolean> => {
      const key = `${gateKey}@${stage}`
      const final = stage === FINAL_STAGE
      const used = [...correctionsUsed].filter((each) => !each.endsWith(`@${FINAL_STAGE}`)).length
      if (correctionsUsed.has(key) || (!final && used >= CORRECTIONS_PER_RUN)) {
        log.warn(`Sin turno correctivo disponible para ${key} (${used} de ${CORRECTIONS_PER_RUN} usados)`)
        eventLine(`[correccion] ${key}: sin turno disponible`)
        return false
      }
      correctionsUsed.add(key)
      log.warn(final ? `Turno correctivo del stage final: ${key} -> ${role}` : `Turno correctivo ${used + 1} de ${CORRECTIONS_PER_RUN}: ${key} -> ${role}`)
      eventLine(`[correccion] ${key} -> ${role}`)
      await runAgent(`${stage}-fix-${gateKey}`, role, prompt)
      const outside = scopeViolations()
      if (outside.length > 0) {
        restorePaths(snapshot, outside, `${spec.name}(#${issue}): revertir rutas fuera del scope`)
        degrade(`El turno correctivo de ${key} (${role}) toco archivos fuera del scope de Mefisto (revertidos):\n${outside.map((path) => `  - ${path}`).join('\n')}`)
      }
      // El turno de neutralidad lo re-evalua su propio gate.
      if (gateKey !== 'neutralidad') await runNeutralityGate(stage, role)
      autoCommit(role, `${spec.name}(#${issue}): turno correctivo de ${gateKey} (stage ${stage})`)
      return true
    }
    const corrected = async (turn: CorrectionTurn, check: () => Check | Promise<Check>, afterCorrection: () => void = () => {}): Promise<Check> => {
      const first = await check()
      if (first.ok) return first
      const prompt =
        turn.prompt?.(first.evidence) ??
        spec.correctionPrompt({
          projectName: repo.projectName,
          issue,
          issueContext,
          timeout: timeoutOf(turn.role),
          role: turn.role,
          stage: turn.stage,
          gate: turn.label,
          evidence: first.evidence,
          task: turn.task,
        })
      if (!(await runCorrection(turn.gate, turn.stage, turn.role, prompt))) {
        return {
          ok: false,
          evidence: `${first.evidence}\n\n(sin turno correctivo disponible: el gate ya uso el suyo o los stages de agente agotaron los ${CORRECTIONS_PER_RUN} de MEF-ADR-0060)`,
        }
      }
      afterCorrection()
      const second = await check()
      recordCorrection(turn.gate, { gate: turn.label, stage: turn.stage, role: turn.role, result: second.ok ? 'corregido' : 'persiste' })
      return second
    }

    const scopeGate = async (stage: string, role: AgentRole): Promise<void> => {
      const result = await corrected(
        {
          gate: 'scope',
          label: 'Scope',
          stage,
          role,
          task: 'el pipeline ya revirtio esas rutas. Termina lo que el issue pide dentro del scope de Mefisto; si exige una ruta fuera de la allowlist, no la crees y explicalo en tu resumen (registrarla es un PR previo, MEF-ADR-0019 seccion E).',
        },
        () => {
          const outside = scopeViolations()
          if (outside.length === 0) return { ok: true, line: '' }
          restorePaths(snapshot, outside, `${spec.name}(#${issue}): revertir rutas fuera del scope`)
          return { ok: false, evidence: `El ${role} toco archivos fuera del scope de Mefisto; el pipeline los revirtio:\n${outside.map((path) => `  - ${path}`).join('\n')}` }
        },
      )
      if (!result.ok) degrade(`Stage ${stage}: ${result.evidence}\nSi el issue necesita esas rutas, registrarlas es un PR previo (MEF-ADR-0019 seccion E).`)
    }

    const stageContext: StageContext = {
      issue,
      issueTitle,
      issueContext,
      issueLabels: view.labels,
      repoRoot,
      projectName: repo.projectName,
      worktree,
      snapshot,
      fromStage: Number(fromStage),
      variant,
      timestamp,
      issueLogTag,
      logDir: logDirAbs,
      timeoutOf,
      log,
      abort,
      eventLine,
      err,
      now,
      worktreeGit,
      run: (command, args) => deps.run(command, args, { cwd, env: childEnv }),
      runAgent,
      runNeutralityGate,
      autoCommit,
      degrade,
      runCorrection,
      corrected,
      recordCorrection,
      restorePaths,
      scopeGate,
      finishStage,
      resumeCommand,
    }

    // --- Gate de fragmentos de changelog.d/ y sincronizacion con main ---
    const syncAndGate = async (): Promise<void> => {
      log.header('Verificando fragmento de CHANGELOG (changelog.d/)')
      const changelog = await corrected(
        {
          gate: 'changelog',
          label: 'Fragmento de changelog',
          stage: FINAL_STAGE,
          role: spec.mergeRole,
          task: `crea el fragmento changelog.d/${issue}.<categoria>.md (added, changed, fixed o removed; ver changelog.d/README.md). NUNCA edites CHANGELOG.md.`,
        },
        () => {
          if (changelogFragmentAdded(worktree, snapshot, { run: deps.run })) return { ok: true, line: 'El PR anota su cambio como fragmento en changelog.d/' }
          if (!changesRequireChangelog(worktree, snapshot, { run: deps.run })) return { ok: true, line: 'Cambio exento (solo bitacora/gobierno no notable): no se exige fragmento' }
          return {
            ok: false,
            evidence: `Cambio notable sin fragmento en changelog.d/.\nFalta 'changelog.d/${issue}.<categoria>.md' (added/changed/fixed/removed) -- ver changelog.d/README.md para el formato. NUNCA se edita CHANGELOG.md directamente.`,
          }
        },
      )
      if (changelog.ok) log.success(changelog.line)
      else degrade(changelog.evidence)

      log.header('Sincronizando con main')
      log.log('Actualizando main desde origin...')
      if (!logged('git', ['-C', worktree, 'fetch', 'origin', 'main'])) abort('No se pudo hacer fetch de origin/main')
      const behind = worktreeGit(['rev-list', 'HEAD..origin/main', '--count'])
      if (Number(behind) === 0) {
        log.log('La rama ya esta al dia con main')
        return
      }
      log.log(`main tiene ${behind} commit(s) nuevos. Haciendo merge...`)
      if (logged('git', ['-C', worktree, 'merge', 'origin/main', '--no-edit'])) {
        log.success('Merge automatico exitoso')
        return
      }
      log.warn('Merge con conflictos. Resolviendo...')
      const conflictFiles = worktreeGit(['diff', '--name-only', '--diff-filter=U'])
      await runAgent('merge', spec.mergeRole, mergePrompt(conflictFiles))
      const remaining = chomp(deps.run('git', ['-C', worktree, 'diff', '--name-only', '--diff-filter=U'], { cwd, env: childEnv }).stdout)
      if (remaining.length > 0) {
        deps.run('git', ['-C', worktree, 'merge', '--abort'], { cwd, env: childEnv })
        degrade(`El sync con main dejo conflictos sin resolver; el PR se publica sin el sync:\n${remaining}`)
      }
      log.success('Conflictos resueltos')
    }

    // --- PR (draft `bloqueado` si la corrida degrado); en modo variante no se publica nada ---
    const publishPr = (commits: string, blocked: string | null): string => {
      if (variant.length > 0) {
        log.header('Modo variante: sin PR')
        log.warn(`Variante '${variant}': se omiten push, creacion de PR y comentario al issue (CA-3).`)
        log.log(`La rama '${branch}' queda LOCAL -- no se publica a origin.`)
        return ''
      }
      log.header(blocked === null ? 'Creando PR' : 'Creando PR draft bloqueado')
      log.log('Haciendo push de la rama...')
      if (!logged('git', ['-C', worktree, 'push', '-u', 'origin', branch])) abort(`No se pudo hacer push de la rama ${branch}`)

      log.log('Verificando si ya existe un PR abierto para la rama...')
      const existing = deps.hasCommand('gh')
        ? findOpenPrForBranch(branch, { run: (command, args) => deps.run(command, args, { cwd, env: childEnv }) })
        : null
      const metricsTable = chomp(
        renderRunMetricsTable(
          spec.roles.map((role) => {
            const track = trackOf(role.key) as AgentTrack
            return { label: role.label, duration: track.duration, metrics: track.metrics }
          }),
        ),
      )

      let prUrl: string
      if (existing !== null) {
        prUrl = existing
        log.success(`PR existente reutilizado: ${prUrl}`)
        if (!logged('gh', ['pr', 'comment', prUrl, '--body', metricsComment(metricsTable, now())])) {
          log.warn(`No se pudo publicar las metricas en el PR reutilizado: ${prUrl}`)
        }
        if (blocked !== null && !logged('gh', ['pr', 'edit', prUrl, '--add-label', 'bloqueado'])) {
          log.warn(`No se pudo agregar el label bloqueado al PR reutilizado: ${prUrl}`)
        }
      } else {
        if (reference === 'Refs') log.warn(`El issue #${issue} tiene el label cierre:manual: el PR usara Refs y no cerrara el issue.`)
        log.log('Creando PR...')
        const stages = new Map<AgentRole, StageReport>(
          spec.roles.map((role, index) => {
            const hold = holds.get(role.key) ?? { seconds: 0, resumed: false }
            const summary = collectSummary(join(worktree, '.mefisto', 'pipeline', 'summaries', `stage-${index + 1}-${role.key}.md`))
            return [role.key, { seconds: (trackOf(role.key) as AgentTrack).duration, holdSeconds: hold.seconds, resumed: hold.resumed, summary }]
          }),
        )
        const body = spec.prBody({ stages, blocked, corrections, commits, metricsTable, reference, issue })
        const draft = blocked === null ? [] : ['--draft', '--label', 'bloqueado']
        const created = deps.run('gh', ['pr', 'create', '--title', issueTitle, '--body', body, '--base', 'main', '--head', branch, ...draft], {
          cwd,
          env: childEnv,
        })
        appendText(currentLog(), created.stderr)
        if (created.status !== 0) abort('No se pudo crear el PR')
        prUrl = chomp(created.stdout)
        log.success(`PR ${blocked === null ? 'creado' : 'draft bloqueado creado'}: ${prUrl}`)
      }

      const comment =
        blocked === null
          ? `Pipeline ${spec.name} completado. PR: ${prUrl}${completionNote}`
          : `Pipeline ${spec.name} bloqueado (MEF-ADR-0060): ${blocked.split('\n')[0] ?? blocked}\nPR draft: ${prUrl}`
      if (!logged('gh', ['issue', 'comment', issue, '--body', comment], run.logFile)) log.warn(`No se pudo comentar en el issue #${issue}`)
      return prUrl
    }

    const finish = (commits: string, blocked: string | null): number => {
      const prUrl = commits.length === 0 ? '' : publishPr(commits, blocked)
      run.pr = prUrl
      if (blocked === null) {
        updateStatus('done', 'completed')
        appendFileSync(join(run.pipelineDir, 'pipeline-history.jsonl'), pipelineCompletedHistoryLine({ ...historyInput(), pr: prUrl }))
        rmSync(join(run.pipelineDir, run.statusFilename), { force: true })
      } else {
        const stage = run.currentStage
        updateStatus(stage, 'blocked')
        appendText(join(run.pipelineDir, 'pipeline-history.jsonl'), pipelineBlockedHistoryLine({ ...historyInput(), stage, error: run.error, pr: prUrl }))
      }

      // --- Limpieza; una corrida bloqueada conserva su worktree para retomarla ---
      if (blocked === null) {
        log.header('Cleanup')
        log.log('Eliminando worktree...')
        deps.run('git', ['-C', worktree, 'checkout', '--', '.claude/'], { cwd: repoRoot, env: childEnv })
        if (deps.runLogged('git', ['-C', repoRoot, 'worktree', 'remove', '--force', worktree], run.logFile, { cwd: repoRoot, env: childEnv }) !== 0) {
          log.warn(`No se pudo eliminar el worktree. Eliminalo manualmente: git worktree remove --force ${worktree}`)
        }
        run.worktree = ''
        log.success('Worktree eliminado')
      }

      const totalCommits = commits.length === 0 ? 0 : commits.split('\n').length
      const title = `${spec.name}${variant.length > 0 ? ` (variante '${variant}')` : ''}`
      out('\n')
      if (blocked !== null) {
        out(`${COLOR.yellow}${COLOR.bold}=== Pipeline ${title} bloqueado (MEF-ADR-0060) ===${COLOR.reset}\n`)
        out('\n')
        out(`  Motivo:  ${blocked.split('\n')[0] ?? blocked}\n`)
        out(`  Commits: ${totalCommits}\n`)
        out(`  Rama:    ${branch}${prUrl.length === 0 ? ' (sin publicar)' : ''}\n`)
        if (prUrl.length > 0) out(`  PR:      ${prUrl} (draft, label bloqueado)\n`)
        out(`  Worktree: ${worktree}\n`)
        out(`  Log:     ${run.logFile}\n`)
        out('\n')
        err(`! BLOQUEADO (MEF-ADR-0060): ${blocked}\nEl worktree queda en: ${worktree}\n`)
        return BLOCKED_EXIT
      }
      if (variant.length > 0) {
        out(`${COLOR.cyan}${COLOR.bold}=== Pipeline ${title} completado ===${COLOR.reset}\n`)
        out('\n')
        out(`  Commits: ${totalCommits}\n`)
        out(`  Rama:    ${branch}\n`)
        out('  Estado:  LOCAL -- sin push, sin PR, sin comentario al issue (modo variante)\n')
        out(`  Log:     ${run.logFile}\n`)
        const fellBackList = [...fellBackRoles].sort().join(', ')
        out(
          fellBackList.length > 0
            ? `  Fallback: SI -- cayo al modelo default: ${fellBackList} (comparacion contaminada)\n`
            : '  Fallback: no -- ningun stage cayo al modelo default\n',
        )
        out('\n')
        const hint = (text: string): void => out(`${COLOR.yellow}${text}${COLOR.reset}\n`)
        hint('Si esta variante gana la comparacion, promuevela a mano:')
        hint(`  git -C ${repoRoot} push -u origin ${branch}`)
        hint(`  gh pr create --base main --head ${branch} --title "${issueTitle}" --body "${reference} #${issue}"`)
        hint('O relanza el pipeline sin --variant para que una corrida normal abra el PR.')
      } else {
        out(`${COLOR.cyan}${COLOR.bold}=== Pipeline ${title} completado ===${COLOR.reset}\n`)
        out('\n')
        out(`  Commits: ${totalCommits}\n`)
        out(`  Rama:    ${branch}\n`)
        out(`  PR:      ${prUrl}\n`)
        out(`  Log:     ${run.logFile}\n`)
      }
      out('\n')
      return 0
    }

    let blocked = null as string | null
    const blockable = async (step: () => Promise<void>): Promise<void> => {
      if (blocked !== null) return
      try {
        await step()
      } catch (error) {
        if (!(error instanceof PipelineBlocked)) throw error
        blocked = error.reason
      }
    }

    await blockable(() => spec.stages(stageContext))
    await blockable(syncAndGate)
    await blockable(async () => {
      if (spec.beforePublish !== undefined) await spec.beforePublish(stageContext)
    })
    const reason: string | null = blocked
    if (reason !== null) {
      const first = reason.split('\n')[0] ?? reason
      log.header('Corrida bloqueada (MEF-ADR-0060)')
      log.warn(first)
      eventLine(`[bloqueo] ${run.currentStage}: ${first}`)
      for (const track of run.tracks.values()) if (track.result === 'running') track.result = 'blocked'
      autoCommit('bloqueo', `${spec.name}(#${issue}): trabajo pendiente al bloquearse la corrida`)
      run.error = abortErrorText(reason)
    }
    const commits = chomp(deps.run('git', ['-C', worktree, 'log', `${snapshot}..HEAD`, '--oneline'], { cwd, env: childEnv }).stdout)
    if (commits.length === 0 && reason === null) abort(`No hay commits en la rama ${branch}.`)
    return finish(commits, reason)
  }

  return runPipeline(main, {
    // El bash no tenia cierre propio: una corrida cortada deja su status como estaba.
    finalize: () => {},
    // Solo se mata el proceso que este pipeline lanzo: el runner corta a su agente y limpia.
    onSignal: () => void runnerChild?.kill('SIGTERM'),
    err,
    ...(deps.signals === undefined ? {} : { signals: deps.signals }),
    ...(deps.exit === undefined ? {} : { exit: deps.exit }),
  })
}
