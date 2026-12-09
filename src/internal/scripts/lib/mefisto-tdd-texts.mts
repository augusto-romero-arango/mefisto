// Textos del pipeline interno TDD (MEF-ADR-0059): prompts del test-writer, el implementer y el
// reviewer, y el cuerpo del PR. Son doctrina: los fija byte a byte `fixtures/mefisto-tdd-pipeline/`.

import { formatMinutes } from '../../../../scripts/lib/pipeline/pipeline-pr.mts'
import { blockedSection, correctionsSection, holdNote, NEUTRALITY_RUNTIME_BLOCK } from './mefisto-tooling-texts.mts'
import type { CorrectionRow, StageSummary } from './mefisto-tooling-texts.mts'

export type { CorrectionRow } from './mefisto-tooling-texts.mts'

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
  /** Tests existentes que alcanzan lo que nombra el issue, directamente o no (`inheritedTests`). */
  inheritedTests: readonly string[]
}

export function tddStage1Prompt(input: TddStage1PromptInput): string {
  const refactorRule = input.isRefactor
    ? `
REFACTOR (label tipo:refactor):
Si el comportamiento que el issue preserva ya esta cubierto, o lo cubres con tests de caracterizacion que pasan sobre el codigo actual, no hace falta rojo: escribe ${NO_RED_SIGNAL} con una linea por test de caracterizacion y por que pasa en verde. Sin esa senal, un stage todo en verde te devuelve un turno correctivo y, si persiste, la corrida termina como PR draft bloqueado.
`
    : ''
  const inherited =
    input.inheritedTests.length === 0
      ? '(ninguno: el issue no nombra modulos existentes con tests; busca tu los que importan lo que vas a cambiar)'
      : input.inheritedTests.map((file) => `- ${file}`).join('\n')
  const template = `Estas en el directorio raiz del repo de Mefisto (${input.projectName}). Eres el test-writer de la fase roja del pipeline interno TDD (MEF-ADR-0059).

Contexto del issue:

$ISSUE_CONTEXT

Tu tarea: escribe los tests que especifican lo que pide el issue, a partir de su seccion "Criterios de aceptacion" y de los modulos de su "Impacto en archivos". NO implementes.

REGLAS DE LA FASE ROJA:
1. Cada criterio de aceptacion queda cubierto por al menos un test.
2. Cada test nuevo falla por una asercion o por un stub que lanza, NUNCA porque el archivo de test no carga: un import a un modulo o a un export que no existe no cuenta como rojo y el gate te devuelve el stage.
3. Tests heredados. Estos tests existentes alcanzan, directamente o a traves de otros modulos, lo que nombra el issue:
${inherited}
Antes de escribir, lee los que cubren el comportamiento que el issue cambia o retira y actualizalos en esta fase para que especifiquen lo nuevo: el implementer no puede tocar tests, y uno que siga afirmando lo viejo bloquea la corrida. Si vas a cambiar un modulo que el issue no nombra, busca tambien los tests que lo importan.
4. Si el test necesita una funcion que no existe, crea en produccion el stub con su firma tipada definitiva y cuerpo 'throw new Error('no implementado')'. Nada mas en produccion.
5. El typecheck (tsc -p src/internal/tsconfig.json) debe pasar al cerrar: los stubs llevan tipos completos.
6. Prefiere funciones puras exportadas y sus tests unitarios; un e2e solo si el criterio lo exige.
7. Aserciones exactas: compara el valor completo (assert.equal, assert.deepEqual) en vez de una regex o un includes sobre una parte. Una asercion que tambien pasaria con una mencion en un comentario o en otro mensaje no especifica nada. Si la salida pasa por un recorte (chomp, trim), no exijas su salto de linea final.
8. El rojo cae en la asercion del comportamiento nuevo o en el stub, nunca en la preparacion del escenario: si el setup (git, archivos, procesos) falla antes, ninguna implementacion hace pasar el test. Corre tu test y lee el mensaje del fallo.
9. No escribas tests sobre el fragmento de changelog.d/ (/mefisto-release lo consume y lo borra) ni dupliques un test que ya existe en otro archivo.
10. Haz commit de tus tests y stubs con el mensaje 'test(#${input.issue}): <que especifican> (fase roja)'.
${refactorRule}
${TEST_FOLDERS_BLOCK}

${SCOPE_BLOCK}

${executionBlock()}

${economyBlock(input.timeout, 'Corre solo los archivos de test que escribiste (node --test <archivos>) para confirmar que fallan por la razon correcta.')}

${NEUTRALITY_RUNTIME_BLOCK}

Al terminar, escribe un resumen en .mefisto/pipeline/summaries/stage-1-test-writer.md: que criterio cubre cada test, por que falla hoy y que tests existentes actualizaste y por que.`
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
  /** Tests que ya existian y quedaron en rojo tras la fase roja sin que el test-writer los tocara; vacio si no hay. */
  preexistingRed: string
}

export function tddStage2Prompt(input: TddStage2PromptInput): string {
  const template = `Estas en el directorio raiz del repo de Mefisto (${input.projectName}). Eres el implementer de la fase verde del pipeline interno TDD (MEF-ADR-0059).

Contexto del issue:

$ISSUE_CONTEXT

Fase roja (commit ${input.redHead}). Archivos de test del issue:
${input.testFiles.map((file) => `- ${file}`).join('\n')}

Tests en rojo:
$RED_TESTS
$PREEXISTING_BLOCK
Tu tarea: implementa el codigo de produccion que hace pasar esos tests, minimo y limpio, siguiendo los patrones del repo.

REGLAS DE LA FASE VERDE:
1. Los tests son la especificacion. NUNCA agregues, modifiques ni elimines archivos de test (*.test.mts, *.test.ts): si los tocas, el pipeline los restaura al commit ${input.redHead} antes de correr los gates. Si la implementacion lo exige, puedes ajustar helpers y fixtures de test (el resto de las carpetas tests/ y fixtures/) sin cambiar lo que un test verifica: el reviewer los audita y el PR los lista.
2. Reemplaza los stubs 'no implementado' por la implementacion real; no dejes ninguno.
3. El typecheck (tsc -p src/internal/tsconfig.json) debe pasar.
4. Si tras 5 intentos enfocados, con enfoques distintos, un test sigue en rojo, o diagnosticas que un test esta mal planteado (contradice el issue o exige algo imposible): DETENTE con ese test. Termina el resto de la implementacion, haz commit y escribe ${BLOCKAGE_REPORT} con cada test bloqueado, lo que intentaste y tu hipotesis (test defectuoso o implementacion pendiente). El pipeline se lo pasa al test-writer (enmienda del rojo) y, si sigue en rojo, al reviewer; no mueras por timeout.
5. Si cambias una funcion o un modulo que otros usan, revisa sus llamadores antes de cerrar: el pipeline corre despues todos los tests que alcanzan lo que cambiaste, directamente o a traves de otros modulos, y una regresion en un llamador te vuelve como turno correctivo.
6. Un rename o un reemplazo en masa no termina en la sustitucion: relee cada comentario, documento o $comment que tocaste y corrige lo que ya no sea cierto, y busca el nombre viejo tambien en docs/adr/ y en los README.
7. Si para pasar un test tendrias que apartarte de una decision del issue, no la cambies por tu cuenta: el test esta mal planteado y va al reporte de bloqueo (regla 4).
8. Haz commits descriptivos en espanol. Anota el cambio como fragmento changelog.d/${input.issue}.<categoria>.md (added, changed, fixed o removed); cada entrada es una linea que empieza por '- ' (ver changelog.d/README.md). NUNCA edites CHANGELOG.md.

${SCOPE_BLOCK}

${executionBlock()}

${economyBlock(input.timeout, 'En cada iteracion corre solo los archivos de test del issue (node --test <archivos>), no otros. Al cerrar, corre ademas UNA vez node --test scripts/tests/guards.test.mts.')}

${NEUTRALITY_RUNTIME_BLOCK}

Al terminar, escribe un resumen en .mefisto/pipeline/summaries/stage-2-implementer.md.`
  const preexisting =
    input.preexistingRed.length === 0
      ? ''
      : `
TESTS PREEXISTENTES EN ROJO (ya existian, el test-writer no los toco y quedaron en rojo tras la fase roja):
${input.preexistingRed}
Los que pasen a verde al implementar no requieren accion. Si alguno sigue en rojo tras implementar lo que pide el issue porque afirma el comportamiento que el issue cambia, no gastes intentos en el: anotalo en ${BLOCKAGE_REPORT} con la hipotesis "test obsoleto": el test-writer lo actualiza en la enmienda del rojo.
`
  const withContext = substitute(substitute(template, '$ISSUE_CONTEXT', input.issueContext), '$RED_TESTS', input.redTests)
  return substitute(withContext, '$PREEXISTING_BLOCK', preexisting)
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
  /** Reporte de bloqueo del implementer (o del pipeline, si solo quedaron rojos preexistentes) y los tests en rojo. */
  blockage: { report: string; failing: string } | null
  helpers: readonly string[]
}

export function tddStage3Prompt(input: TddStage3PromptInput): string {
  const template = `Estas en el directorio raiz del repo de Mefisto (${input.projectName}). Eres el reviewer de la fase de refactor del pipeline interno TDD (MEF-ADR-0059).

Contexto del issue:

$ISSUE_CONTEXT

Cambios de la corrida (commit base ${input.snapshot}, HEAD ${input.head}):

$DIFF_STAT

Rutas cambiadas (git diff --name-status ${input.snapshot}..HEAD):

$DIFF_NAME_STATUS

Archivos de test del issue (${input.blockage === null ? 'en verde' : 'con los rojos del bloqueo de abajo'}):
${input.testFiles.map((file) => `- ${file}`).join('\n')}
$HELPERS_BLOCK$BLOCKAGE_BLOCK
Tu tarea: revisa la calidad de los cambios y refactoriza con los tests en verde antes, durante y despues.

REGLAS DE LA FASE DE REFACTOR:
1. Verifica que los cambios cumplen el issue y las convenciones del repo (AGENTS.md, ADRs, docs/desarrollo-del-plugin.md).
2. Corrige directamente lo que encuentres: nombres, duplicacion, comentarios (Skill code-comments), coherencia entre el lado publicado y el interno.
3. Los tests solo se tocan para corregir un defecto real del test (nombre que miente, asercion debil, duplicado). Cada test que modifiques se lista en el PR. Si retiras tests, declara cuantos en ${REFACTOR_SIGNAL} con la linea REMOVED_TESTS=<n> y explica por que en tu resumen: un gate te devuelve el stage si el numero de tests del issue baja mas que lo declarado.
4. El typecheck y los tests del issue deben quedar en verde. Haz commit de tus correcciones con mensajes descriptivos.
5. Verifica que el diff no introduce los literales del bloque NEUTRALIDAD DE RUNTIME; si aparecen, reformulalos tu mismo.

${SCOPE_BLOCK}

${executionBlock()}

${economyBlock(input.timeout, `Pide el diff de una ruta bajo demanda con 'git diff ${input.snapshot}..HEAD -- <ruta>'. Al cerrar, corre UNA vez los archivos de test del issue y node --test scripts/tests/guards.test.mts.`)}

${NEUTRALITY_RUNTIME_BLOCK}

Al terminar, escribe un resumen en .mefisto/pipeline/summaries/stage-3-reviewer.md.`
  const blockage =
    input.blockage === null
      ? ''
      : `
BLOQUEO HEREDADO DEL IMPLEMENTER (${BLOCKAGE_REPORT}):

${input.blockage.report.replace(/\n+$/, '')}

Tests en rojo al empezar:
${input.blockage.failing}

Antes de refactorizar, resuelve el bloqueo:
1. Verifica la hipotesis del reporte contra el issue: decide si el defecto esta en el test o en el codigo de produccion.
2. Si esta en produccion, implementalo.
3. Solo modificas o retiras un test bloqueado en uno de estos casos: (a) afirma el comportamiento que el issue cambia o retira; (b) exige algo imposible por una decision explicita del issue o de un ADR; (c) tiene un error propio que no depende de la implementacion (fixture, ruta o preparacion equivocados). Preserva su intencion y nunca debilites una asercion para que pase. Si lo retiras, declaralo como dice la regla 3 de abajo.
4. Agrega a ${BLOCKAGE_REPORT} una seccion "## Resolucion del reviewer" con cada test que tocaste, el caso que aplicaste y por que. Si no puedes resolverlo, deja ahi tu diagnostico: la corrida termina como PR draft con el label bloqueado (MEF-ADR-0060).
`
  const withContext = substitute(template, '$ISSUE_CONTEXT', input.issueContext)
  const withDiff = substitute(substitute(withContext, '$DIFF_STAT', input.diffStat), '$DIFF_NAME_STATUS', input.diffNameStatus)
  const helpers =
    input.helpers.length === 0
      ? ''
      : `
HELPERS Y FIXTURES DE TEST MODIFICADOS POR EL IMPLEMENTER (MEF-ADR-0060 decision 4):
${input.helpers.map((file) => `- ${file}`).join('\n')}
Auditalos antes de refactorizar: no deben debilitar ninguna asercion ni cambiar lo que un test verifica. Si lo hacen, corrigelos y explicalo en tu resumen.
`
  return substitute(substitute(withDiff, '$HELPERS_BLOCK', helpers), '$BLOCKAGE_BLOCK', blockage)
}

export interface TddCorrectionPromptInput {
  projectName: string
  issue: string
  issueContext: string
  timeout: string
  role: string
  stage: string
  gate: string
  evidence: string
  task: string
}

/** Resumen de cada rol: un turno correctivo del stage final lo escribe el reviewer en el suyo. */
const SUMMARY_STAGE: Readonly<Record<string, string>> = { 'test-writer': '1', implementer: '2', reviewer: '3' }

/** Turno correctivo de un gate (MEF-ADR-0060 decision 1): el agente del stage recibe la evidencia. */
export function tddCorrectionPrompt(input: TddCorrectionPromptInput): string {
  const template = `Estas en el directorio raiz del repo de Mefisto (${input.projectName}). Eres el ${input.role} del pipeline interno TDD (MEF-ADR-0059).

Contexto del issue:

$ISSUE_CONTEXT

TURNO CORRECTIVO (MEF-ADR-0060): el gate "${input.gate}" fallo al cerrar el stage ${input.stage}. Es tu unico intento para este gate: si persiste, la corrida sigue la escalera de MEF-ADR-0060 (bloqueo al reviewer o PR draft con el label bloqueado).

Evidencia del gate:

$EVIDENCE

Tu tarea: ${input.task}

REGLAS DEL TURNO:
1. Corrige solo lo que la evidencia senala; no rehagas el resto del stage.
2. Respeta las reglas de tu stage: el test-writer no implementa, el implementer no toca archivos de test (*.test.mts, *.test.ts) y el reviewer nunca debilita una asercion.
3. Haz commit de tu correccion con un mensaje descriptivo en espanol.

${SCOPE_BLOCK}

${executionBlock()}

${economyBlock(input.timeout, 'Corre solo los archivos de test que nombra la evidencia (node --test <archivos>).')}

${NEUTRALITY_RUNTIME_BLOCK}

Al terminar, agrega a .mefisto/pipeline/summaries/stage-${SUMMARY_STAGE[input.role] ?? input.stage}-${input.role}.md una seccion "## Turno correctivo: ${input.gate}" con lo que cambiaste y por que.`
  return substitute(substitute(template, '$ISSUE_CONTEXT', input.issueContext), '$EVIDENCE', input.evidence.replace(/\n+$/, ''))
}

export interface TddRedAmendmentPromptInput {
  projectName: string
  issue: string
  issueContext: string
  timeout: string
  report: string
  failing: string
}

/** Enmienda del rojo (MEF-ADR-0060 decision 3): el bloqueo del stage 2 vuelve al autor de los tests. */
export function tddRedAmendmentPrompt(input: TddRedAmendmentPromptInput): string {
  const template = `Estas en el directorio raiz del repo de Mefisto (${input.projectName}). Eres el test-writer del pipeline interno TDD (MEF-ADR-0059).

Contexto del issue:

$ISSUE_CONTEXT

ENMIENDA DEL ROJO (MEF-ADR-0060): el implementer no logro el verde dirigido y el bloqueo vuelve a ti, autor de la especificacion, antes de llegar al reviewer.

Reporte de bloqueo (${BLOCKAGE_REPORT}):

$REPORT

Tests en rojo:
$FAILING

Tu tarea: decide test por test si el defecto esta en el test o en la implementacion.

REGLAS DE LA ENMIENDA:
1. Corrige un test cuando (a) afirma el comportamiento que el issue cambia o retira, aunque existiera antes de esta corrida; (b) exige algo imposible por una decision explicita del issue o de un ADR; o (c) tiene un error propio que no depende de la implementacion (fixture, ruta, preparacion o valor esperado equivocados). Preserva la intencion del criterio de aceptacion y nunca debilites una asercion para que pase.
2. Si el test es correcto y el defecto esta en la implementacion, no lo toques: explicalo en tu resumen y el reviewer lo resolvera.
3. Solo tocas tests, helpers y fixtures de test. NUNCA codigo de produccion: el pipeline revierte lo que cambies fuera de las carpetas de test.
4. Haz commit con el mensaje 'test(#${input.issue}): enmienda del rojo'.

${TEST_FOLDERS_BLOCK}

${SCOPE_BLOCK}

${executionBlock()}

${economyBlock(input.timeout, 'Corre solo los archivos de test que corrijas (node --test <archivos>).')}

${NEUTRALITY_RUNTIME_BLOCK}

Al terminar, agrega a .mefisto/pipeline/summaries/stage-1-test-writer.md una seccion "## Enmienda del rojo" con cada test que corregiste, el caso (a, b o c) y por que, y los que dejaste como estaban.`
  const withContext = substitute(template, '$ISSUE_CONTEXT', input.issueContext)
  return substitute(substitute(withContext, '$REPORT', input.report.replace(/\n+$/, '')), '$FAILING', input.failing)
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
  /** Reporte de un bloqueo del stage 2 que el reviewer resolvio, con su resolucion. */
  blockageResolved: string | null
  restoredTests: readonly string[]
  helpers: readonly string[]
  corrections: readonly CorrectionRow[]
  blocked: string | null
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
  warnings.push(...correctionsSection(input.corrections))
  if (input.restoredTests.length > 0) warnings.push('### Tests restaurados al commit de la fase roja', '', bullets(input.restoredTests), '')
  if (input.helpers.length > 0) warnings.push('### Helpers y fixtures de test modificados por el implementer', '', bullets(input.helpers), '')
  if (input.reviewerTests.length > 0) warnings.push('### Tests modificados por el reviewer', '', bullets(input.reviewerTests), '')
  if (input.preexisting.length > 0) {
    warnings.push('### Rojos preexistentes en main', '', 'Fallan tambien en origin/main; no los introdujo este PR:', '', bullets(input.preexisting), '')
  }
  if (input.blockageResolved !== null) {
    warnings.push(
      '### Bloqueo del implementer resuelto por el reviewer',
      '',
      `<details>\n<summary>Reporte de bloqueo y resolucion</summary>\n\n${input.blockageResolved.replace(/\n+$/, '')}\n\n</details>`,
      '',
    )
  }
  return [
    ...blockedSection('mefisto-tdd', input.blocked),
    '## Resumen',
    '',
    `Pipeline mefisto-tdd ${input.blocked === null ? 'completado' : 'detenido'} (MEF-ADR-0059):`,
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
