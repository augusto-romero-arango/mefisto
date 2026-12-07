// Textos del pipeline interno TDD (MEF-ADR-0059): prompts del test-writer, el implementer y el
// reviewer, y el cuerpo del PR. Son doctrina: los fija byte a byte `fixtures/mefisto-tdd-pipeline/`.

import { formatMinutes } from '../../../../scripts/lib/pipeline/pipeline-pr.mts'
import { holdNote, NEUTRALITY_RUNTIME_BLOCK } from './mefisto-tooling-texts.mts'
import type { StageSummary } from './mefisto-tooling-texts.mts'

/** Senales que los agentes dejan en el worktree (ignoradas por git). */
export const NO_RED_SIGNAL = '.mefisto/pipeline/no-red-signal.md'
export const BLOCKAGE_REPORT = '.mefisto/pipeline/blockage-report.md'
export const REFACTOR_SIGNAL = '.mefisto/pipeline/refactor-signal.md'

const SCOPE_BLOCK = `ALCANCE DE ESCRITURA:
El de los pipelines internos: la allowlist de isPathInMefistoScope (src/internal/scripts/lib/mefisto-scope.mts, tal como esta en main). Un hook PostToolUse te avisa en el instante si un Edit/Write cae fuera; los gates de cierre de stage (scope y neutralidad) son el juez. Si el issue exige una ruta fuera de la allowlist, no la crees: registrarla es un PR previo y distinto (MEF-ADR-0019 seccion E); reportalo en tu resumen.`

const TEST_FOLDERS_BLOCK = `CARPETAS DE TESTS (docs/desarrollo-del-plugin.md, "Convenciones al portar un script"):
- scripts/tests/                (lo publicado: scripts/)
- src/published/scripts/tests/  (src/published/scripts/)
- src/runtime/tests/            (src/runtime/)
- .claude/scripts/tests/        (lo interno: src/internal/)
Un test es un archivo <modulo>.test.mts con node:test y node:assert/strict que importa funciones puras exportadas del modulo. Los helpers y fixtures de test viven en esas mismas carpetas.`

function executionBlock(): string {
  return `CONTEXTO DE EJECUCION:
- Modo no-interactivo (print mode). No hay un humano al otro lado: nadie puede aprobar, confirmar ni responder preguntas.
- DEBES usar las herramientas Write y Edit directamente. Responder con texto pidiendo aprobacion causa un fallo del pipeline.
- Tienes permisos completos (bypassPermissions activo).
- PROHIBIDO hacer 'git push' o 'gh pr create' (ni ninguna operacion de publicacion de rama/PR): eso es responsabilidad exclusiva del pipeline, nunca tuya.`
}

function economyBlock(timeout: string, testRule: string): string {
  return `ECONOMIA DE TURNOS:
Cada turno tuyo cuesta ~13 s de reloj y el presupuesto completo del stage es ${timeout} s. Agrupa en un mismo turno las tool calls independientes (lecturas, busquedas, escrituras a archivos distintos). No re-inspecciones con 'git status' ni 'git diff' algo que acabas de escribir: Write y Edit fallan con error si no aplican.
${testRule}
NUNCA corras la suite completa: el pipeline la corre una vez tras el sync con main, fuera de tu presupuesto.`
}

function substitute(template: string, placeholder: string, value: string): string {
  return template.split(placeholder).join(value)
}

export interface TddStage1PromptInput {
  projectName: string
  issue: string
  issueContext: string
  timeout: string
  /** `tipo:refactor`: tests de caracterizacion en verde permitidos con la senal no-red. */
  isRefactor: boolean
}

export function tddStage1Prompt(input: TddStage1PromptInput): string {
  const refactorRule = input.isRefactor
    ? `
REFACTOR (label tipo:refactor):
Si el comportamiento que el issue preserva ya esta cubierto, o lo cubres con tests de caracterizacion que pasan sobre el codigo actual, no hace falta rojo: escribe ${NO_RED_SIGNAL} con una linea por test de caracterizacion y por que pasa en verde. Sin esa senal, un stage todo en verde aborta la corrida.
`
    : ''
  const template = `Estas en el directorio raiz del repo de Mefisto (${input.projectName}). Eres el test-writer de la fase roja del pipeline interno TDD (MEF-ADR-0059).

Contexto del issue:

$ISSUE_CONTEXT

Tu tarea: escribe los tests que especifican lo que pide el issue, a partir de su seccion "Criterios de aceptacion" y de los modulos de su "Impacto en archivos". NO implementes.

REGLAS DE LA FASE ROJA:
1. Cada criterio de aceptacion queda cubierto por al menos un test.
2. Cada test nuevo falla por una asercion o por un stub que lanza, NUNCA porque el archivo de test no carga: un import a un modulo o a un export que no existe aborta la corrida (gate rojo).
3. Si el test necesita una funcion que no existe, crea en produccion el stub con su firma tipada definitiva y cuerpo 'throw new Error('no implementado')'. Nada mas en produccion.
4. El typecheck (tsc -p src/internal/tsconfig.json) debe pasar al cerrar: los stubs llevan tipos completos.
5. Prefiere funciones puras exportadas y sus tests unitarios; un e2e solo si el criterio lo exige.
6. Haz commit de tus tests y stubs con el mensaje 'test(#${input.issue}): <que especifican> (fase roja)'.
${refactorRule}
${TEST_FOLDERS_BLOCK}

${SCOPE_BLOCK}

${executionBlock()}

${economyBlock(input.timeout, 'Corre solo los archivos de test que escribiste (node --test <archivos>) para confirmar que fallan por la razon correcta.')}

${NEUTRALITY_RUNTIME_BLOCK}

Al terminar, escribe un resumen en .mefisto/pipeline/summaries/stage-1-test-writer.md: que criterio cubre cada test y por que falla hoy.`
  return substitute(template, '$ISSUE_CONTEXT', input.issueContext)
}

export interface TddStage2PromptInput {
  projectName: string
  issue: string
  issueContext: string
  timeout: string
  /** Commit de la fase roja: ninguna ruta de test puede cambiar desde ahi. */
  redHead: string
  testFiles: readonly string[]
  /** Tests en rojo que dejo el test-writer, uno por linea. */
  redTests: string
}

export function tddStage2Prompt(input: TddStage2PromptInput): string {
  const template = `Estas en el directorio raiz del repo de Mefisto (${input.projectName}). Eres el implementer de la fase verde del pipeline interno TDD (MEF-ADR-0059).

Contexto del issue:

$ISSUE_CONTEXT

Fase roja (commit ${input.redHead}). Archivos de test del issue:
${input.testFiles.map((file) => `- ${file}`).join('\n')}

Tests en rojo:
$RED_TESTS

Tu tarea: implementa el codigo de produccion que hace pasar esos tests, minimo y limpio, siguiendo los patrones del repo.

REGLAS DE LA FASE VERDE:
1. Los tests son la especificacion. NUNCA agregues, modifiques ni elimines tests, helpers ni fixtures de test (las carpetas tests/ y fixtures/). Un gate compara las rutas de test contra ${input.redHead} y aborta la corrida si alguna cambio.
2. Reemplaza los stubs 'no implementado' por la implementacion real; no dejes ninguno.
3. El typecheck (tsc -p src/internal/tsconfig.json) debe pasar.
4. Si tras 5 intentos enfocados, con enfoques distintos, un test sigue en rojo, o diagnosticas que un test esta mal planteado: DETENTE. Haz commit de tu progreso y escribe ${BLOCKAGE_REPORT} con el test, lo que intentaste y tu hipotesis. El pipeline aborta y lo reporta; no mueras por timeout.
5. Haz commits descriptivos en espanol. Anota el cambio como fragmento changelog.d/${input.issue}.<categoria>.md (added, changed, fixed o removed; ver changelog.d/README.md). NUNCA edites CHANGELOG.md.

${SCOPE_BLOCK}

${executionBlock()}

${economyBlock(input.timeout, 'En cada iteracion corre solo los archivos de test del issue (node --test <archivos>), no otros. Al cerrar, corre ademas UNA vez node --test scripts/tests/guards.test.mts.')}

${NEUTRALITY_RUNTIME_BLOCK}

Al terminar, escribe un resumen en .mefisto/pipeline/summaries/stage-2-implementer.md.`
  return substitute(substitute(template, '$ISSUE_CONTEXT', input.issueContext), '$RED_TESTS', input.redTests)
}

export interface TddStage3PromptInput {
  projectName: string
  issue: string
  issueContext: string
  timeout: string
  snapshot: string
  head: string
  diffStat: string
  diffNameStatus: string
  testFiles: readonly string[]
}

export function tddStage3Prompt(input: TddStage3PromptInput): string {
  const template = `Estas en el directorio raiz del repo de Mefisto (${input.projectName}). Eres el reviewer de la fase de refactor del pipeline interno TDD (MEF-ADR-0059).

Contexto del issue:

$ISSUE_CONTEXT

Cambios de la corrida (commit base ${input.snapshot}, HEAD ${input.head}):

$DIFF_STAT

Rutas cambiadas (git diff --name-status ${input.snapshot}..HEAD):

$DIFF_NAME_STATUS

Archivos de test del issue (en verde):
${input.testFiles.map((file) => `- ${file}`).join('\n')}

Tu tarea: revisa la calidad de los cambios y refactoriza con los tests en verde antes, durante y despues.

REGLAS DE LA FASE DE REFACTOR:
1. Verifica que los cambios cumplen el issue y las convenciones del repo (AGENTS.md, ADRs, docs/desarrollo-del-plugin.md).
2. Corrige directamente lo que encuentres: nombres, duplicacion, comentarios (Skill code-comments), coherencia entre el lado publicado y el interno.
3. Los tests solo se tocan para corregir un defecto real del test (nombre que miente, asercion debil, duplicado). Cada test que modifiques se lista en el PR. Si retiras tests, declara cuantos en ${REFACTOR_SIGNAL} con la linea REMOVED_TESTS=<n> y explica por que en tu resumen: un gate aborta si el numero de tests del issue baja mas que lo declarado.
4. El typecheck y los tests del issue deben quedar en verde. Haz commit de tus correcciones con mensajes descriptivos.
5. Verifica que el diff no introduce los literales del bloque NEUTRALIDAD DE RUNTIME; si aparecen, reformulalos tu mismo.

${SCOPE_BLOCK}

${executionBlock()}

${economyBlock(input.timeout, `Pide el diff de una ruta bajo demanda con 'git diff ${input.snapshot}..HEAD -- <ruta>'. Al cerrar, corre UNA vez los archivos de test del issue y node --test scripts/tests/guards.test.mts.`)}

${NEUTRALITY_RUNTIME_BLOCK}

Al terminar, escribe un resumen en .mefisto/pipeline/summaries/stage-3-reviewer.md.`
  const withContext = substitute(template, '$ISSUE_CONTEXT', input.issueContext)
  return substitute(substitute(withContext, '$DIFF_STAT', input.diffStat), '$DIFF_NAME_STATUS', input.diffNameStatus)
}

export interface TddPullRequestBodyInput {
  testWriter: StageSummary
  implementer: StageSummary
  reviewer: StageSummary
  /** Lineas `- <gate>: <resultado> (<s> s)`, en orden de corrida. */
  gates: readonly string[]
  /** Archivos de test que modifico el reviewer. */
  reviewerTests: readonly string[]
  /** Rojos de la suite que tambien fallan en origin/main. */
  preexisting: readonly string[]
  commits: string
  metricsTable: string
  reference: string
  issue: string
}

function details(label: string, stage: StageSummary): string {
  return `<details>\n<summary>${label} -- ${formatMinutes(stage.seconds)}${holdNote(stage.holdSeconds, stage.resumed)}</summary>\n\n${stage.summary}\n\n</details>`
}

const bullets = (items: readonly string[]): string => items.map((item) => `- ${item}`).join('\n')

export function tddPullRequestBody(input: TddPullRequestBodyInput): string {
  const warnings: string[] = []
  if (input.reviewerTests.length > 0) warnings.push('### Tests modificados por el reviewer', '', bullets(input.reviewerTests), '')
  if (input.preexisting.length > 0) {
    warnings.push('### Rojos preexistentes en main', '', 'Fallan tambien en origin/main; no los introdujo este PR:', '', bullets(input.preexisting), '')
  }
  return [
    '## Resumen',
    '',
    'Pipeline mefisto-tdd completado (MEF-ADR-0059):',
    '- Test Writer: tests en rojo',
    '- Implementer: implementacion en verde',
    '- Reviewer: refactor con los tests en verde',
    '',
    '## Gates',
    '',
    input.gates.join('\n'),
    '',
    ...warnings,
    '## Decisiones del pipeline',
    '',
    details('Test Writer', input.testWriter),
    '',
    details('Implementer', input.implementer),
    '',
    details('Reviewer', input.reviewer),
    '',
    '## Commits',
    '',
    input.commits,
    '',
    '## Metricas de la corrida',
    '',
    input.metricsTable,
    '',
    `${input.reference} #${input.issue}`,
  ]
    .join('\n')
    .replace(/\n+$/, '')
}
