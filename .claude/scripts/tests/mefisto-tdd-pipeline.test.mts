// mefisto-tdd-pipeline.mts de extremo a extremo (MEF-ADR-0059) sobre un repo de Mefisto
// temporal: agentes con el runner en proceso, `node --test` real sobre el worktree y typecheck
// sustituido (el sandbox no tiene toolchain). Camino feliz y, por gate, el turno correctivo y la
// degradacion a PR draft `bloqueado` (MEF-ADR-0060).

import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { after, before, describe, test } from 'node:test'

import { capture } from '../../../scripts/lib/cli.mts'
import { loggedThrough, stripAnsi } from '../../../scripts/lib/pipeline/pipeline-log.mts'
import { isolateGitConfig } from '../../../scripts/tests/field-note-sandbox.mts'
import type { GuionStep } from '../../../scripts/tests/fixtures/tooling-pipeline/runtime-guion.mts'
import { fakeClock, runnerDouble } from '../../../scripts/tests/tooling-pipeline-sandbox.mts'
import { BLOCKED_EXIT } from '../../../src/internal/scripts/lib/mefisto-internal-pipeline.mts'
import type { TypecheckRequest, TypecheckResult } from '../../../src/internal/scripts/lib/mefisto-typecheck.mts'
import { mefistoTddPipeline } from '../../../src/internal/scripts/mefisto-tdd-pipeline.mts'
import { fakeGh, flag, history, newMefisto, pipelineEnv, runWith } from './mefisto-tooling-pipeline-sandbox.mts'
import type { FakeGh, Mefisto } from './mefisto-tooling-pipeline-sandbox.mts'

let work = ''
let restoreGit: () => void = () => {}
let counter = 0

before(() => {
  work = realpathSync.native(mkdtempSync(join(tmpdir(), 'mefisto tdd pipeline ')))
  restoreGit = isolateGitConfig(work)
})

after(() => {
  restoreGit()
  rmSync(work, { recursive: true, force: true })
})

const PASSING = "import assert from 'node:assert/strict'\nimport { test } from 'node:test'\ntest('ok', () => assert.ok(true))\n"

/**
 * Repo con un test por raiz de la suite, un modulo base que lee un dato sin importarlo (solo la
 * suite completa ve un cambio del dato) y una cadena de imports que el verde dirigido recorre.
 */
function newTddRepo(files: Record<string, string> = {}): Mefisto {
  counter += 1
  return newMefisto(join(work, `repo-${counter}`), {
    'scripts/tests/guards.test.mts': PASSING,
    'src/runtime/tests/runtime.test.mts': PASSING,
    'src/internal/scripts/lib/dep.json': '{ "uno": 1 }\n',
    'src/internal/scripts/lib/base.mts':
      "import { readFileSync } from 'node:fs'\nexport const base = (): number => JSON.parse(readFileSync(new URL('./dep.json', import.meta.url), 'utf8')).uno\n",
    'src/internal/scripts/lib/hoja.mts': 'export const DOS = 2\n',
    'src/internal/scripts/lib/medio.mts': "import { DOS } from './hoja.mts'\nexport const medio = (): number => DOS\n",
    '.claude/scripts/tests/medio.test.mts':
      "import assert from 'node:assert/strict'\nimport { test } from 'node:test'\nimport { medio } from '../../../src/internal/scripts/lib/medio.mts'\ntest('medio es dos', () => assert.equal(medio(), 2))\n",
    '.claude/scripts/tests/base.test.mts':
      "import assert from 'node:assert/strict'\nimport { test } from 'node:test'\nimport { base } from '../../../src/internal/scripts/lib/base.mts'\ntest('base es uno', () => assert.equal(base(), 1))\n",
    ...files,
  })
}

const SUMA = 'src/internal/scripts/lib/suma.mts'
const SUMA_TEST = '.claude/scripts/tests/suma.test.mts'
const SUMA_TEST_SOURCE =
  "import assert from 'node:assert/strict'\nimport { test } from 'node:test'\nimport { suma } from '../../../src/internal/scripts/lib/suma.mts'\ntest('suma dos enteros', () => assert.equal(suma(1, 2), 3))\n"

const TEST_WRITER: GuionStep = {
  files: {
    [SUMA]: "export function suma(_a: number, _b: number): number {\n  throw new Error('no implementado')\n}\n",
    [SUMA_TEST]: SUMA_TEST_SOURCE,
    '.mefisto/pipeline/summaries/stage-1-test-writer.md': 'resumen del test-writer\n',
  },
  commit: 'test(#42): suma (fase roja)',
}
const IMPLEMENTER: GuionStep = {
  files: {
    [SUMA]: 'export function suma(a: number, b: number): number {\n  return a + b\n}\n',
    'changelog.d/42.added.md': '- suma\n',
    '.mefisto/pipeline/summaries/stage-2-implementer.md': 'resumen del implementer\n',
  },
  commit: 'implementar suma',
}
const REVIEWER: GuionStep = { files: { '.mefisto/pipeline/summaries/stage-3-reviewer.md': 'resumen del reviewer\n' } }

interface TddRun {
  code: number
  out: string
  err: string
  gh: FakeGh
  agents: string[]
  prompts: string[]
}

async function runTdd(
  repo: Mefisto,
  steps: GuionStep[],
  options: {
    gh?: FakeGh
    /** Resultados del typecheck en orden; agotados, pasa. */
    typecheck?: TypecheckResult[]
    argv?: string[]
    env?: NodeJS.ProcessEnv
    typechecked?: TypecheckRequest[]
  } = {},
): Promise<TddRun> {
  const typechecks = [...(options.typecheck ?? [])]
  const fake = options.gh ?? fakeGh()
  const double = runnerDouble(steps)
  const run = runWith(fake)
  const clock = fakeClock()
  let out = ''
  let err = ''
  const code = await mefistoTddPipeline({
    argv: options.argv ?? ['42'],
    cwd: repo.root,
    env: { ...pipelineEnv(repo), ...options.env },
    scriptPath: 'src/internal/scripts/mefisto-tdd-pipeline.mts',
    out: (text) => {
      out += text
    },
    err: (text) => {
      err += text
    },
    run,
    runLogged: loggedThrough(run),
    hasCommand: () => true,
    now: clock.now,
    sleep: clock.sleep,
    launchRunner: double.launch,
    gates: {
      typecheck: (request) => {
        options.typechecked?.push(request)
        return typechecks.shift() ?? { status: 'pass', output: '' }
      },
    },
  })
  const agents = double.calls.map((args) => args[args.indexOf('--agent') + 1] ?? '')
  return { code, out: stripAnsi(out), err: stripAnsi(err), gh: fake, agents, prompts: double.prompts }
}

const prCreate = (fake: FakeGh): string[] => fake.calls.find((args) => args[0] === 'pr' && args[1] === 'create') ?? []
const prBody = (fake: FakeGh): string => flag(prCreate(fake), '--body')

/** La corrida termino degradada: PR draft con el label `bloqueado` y estado `blocked` en el historial. */
function assertBlocked(run: TddRun, repo: Mefisto): void {
  assert.equal(run.code, BLOCKED_EXIT, run.out + run.err)
  const args = prCreate(run.gh)
  assert.ok(args.includes('--draft'), `PR sin --draft: ${args.join(' ')}`)
  assert.equal(flag(args, '--label'), 'bloqueado')
  assert.match(prBody(run.gh), /^## Bloqueo$/m)
  assert.equal(history(repo).at(-1)?.state, 'blocked')
}

/** Contenido de `path` en la rama que el pipeline empujo. */
function pushedFile(repo: Mefisto, path: string): string {
  const branches = capture('git', ['--git-dir', repo.bare, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/']).stdout.split('\n')
  const branch = branches.find((each) => each.startsWith('worktree-mefisto-issue-42')) ?? ''
  return capture('git', ['--git-dir', repo.bare, 'show', `${branch}:${path}`]).stdout
}

/** El events.log de la corrida. */
const eventsOf = (repo: Mefisto): string => readFileSync(join(repo.stateDir, 'events.log'), 'utf8')

/** Filas de la tabla de turnos correctivos del PR. */
function corrections(fake: FakeGh): string[] {
  const lines = prBody(fake).split('\n')
  const at = lines.indexOf('### Turnos correctivos')
  if (at === -1) return []
  const rows = lines.slice(at + 4)
  return rows.slice(0, rows.findIndex((line) => !line.startsWith('|')))
}

describe('camino feliz: rojo, verde, refactor y suite completa', () => {
  let repo: Mefisto
  let run: TddRun

  before(async () => {
    repo = newTddRepo()
    run = await runTdd(repo, [TEST_WRITER, IMPLEMENTER, REVIEWER])
  })

  test('corre los tres agentes en orden y publica el PR', () => {
    assert.equal(run.code, 0, run.out + run.err)
    assert.deepEqual(run.agents, ['mefisto-test-writer', 'mefisto-implementer', 'mefisto-reviewer'])
    assert.ok(prBody(run.gh).length > 0)
  })

  test('el cuerpo del PR lista los gates en orden', () => {
    const gates = prBody(run.gh)
      .split('\n')
      .filter((line) => line.startsWith('- ') && / \(stage |Suite completa/.test(line))
      .map((line) => line.replace(/ \([^)]*\)$/, '').replace(/: .*/, ''))
    assert.deepEqual(gates, [
      '- Typecheck (stage 1)',
      '- Rojo (stage 1)',
      '- Tests intactos (stage 2)',
      '- Typecheck (stage 2)',
      '- Verde dirigido (stage 2)',
      '- Typecheck (stage 3)',
      '- Verde dirigido (stage 3)',
      '- Perdida de tests (stage 3)',
      '- Typecheck (stage final)',
      '- Suite completa',
    ])
    assert.match(prBody(run.gh), /Rojo \(stage 1\): 1 de 1 tests en rojo/)
    assert.match(prBody(run.gh), /Closes #42$/)
  })

  test('el implementer recibe los tests en rojo y el commit de la fase roja', () => {
    const prompt = run.prompts[1] ?? ''
    assert.match(prompt, /Fase roja \(commit [0-9a-f]{40}\)/)
    assert.match(prompt, /- \.claude\/scripts\/tests\/suma\.test\.mts :: suma dos enteros -- no implementado/)
  })

  test('el historial registra la corrida del pipeline mefisto-tdd', () => {
    assert.equal(history(repo).at(-1)?.pipeline, 'mefisto-tdd')
  })
})

describe('gate rojo', () => {
  const ALL_GREEN: GuionStep = {
    files: { [SUMA]: 'export const suma = (a: number, b: number): number => a + b\n', [SUMA_TEST]: SUMA_TEST_SOURCE },
    commit: 'tests',
  }
  const RED_FIX: GuionStep = {
    files: { [SUMA]: "export function suma(_a: number, _b: number): number {\n  throw new Error('no implementado')\n}\n" },
    commit: 'test(#42): dejar el stub (fase roja)',
  }

  test('todo en verde: turno correctivo al test-writer con la evidencia; corregido, la corrida sigue', async () => {
    const run = await runTdd(newTddRepo(), [ALL_GREEN, RED_FIX, IMPLEMENTER, REVIEWER])
    assert.equal(run.code, 0, run.out + run.err)
    assert.deepEqual(run.agents, ['mefisto-test-writer', 'mefisto-test-writer', 'mefisto-implementer', 'mefisto-reviewer'])
    assert.match(run.prompts[1] ?? '', /TURNO CORRECTIVO \(MEF-ADR-0060\)[\s\S]*todos los tests pasan/)
    assert.deepEqual(corrections(run.gh), ['| Rojo | 1 | test-writer | corregido |'])
  })

  test('si persiste, la corrida termina como PR draft bloqueado con la evidencia', async () => {
    const repo = newTddRepo()
    const run = await runTdd(repo, [ALL_GREEN])
    assertBlocked(run, repo)
    assert.deepEqual(run.agents, ['mefisto-test-writer', 'mefisto-test-writer'])
    assert.match(prBody(run.gh), /## Bloqueo\n\nGate rojo fallido: todos los tests pasan/)
    assert.deepEqual(corrections(run.gh), ['| Rojo | 1 | test-writer | persiste |'])
  })

  test('un test que no carga no cuenta como rojo', async () => {
    const repo = newTddRepo()
    const run = await runTdd(repo, [{ files: { [SUMA_TEST]: SUMA_TEST_SOURCE }, commit: 'tests sin stub' }])
    assertBlocked(run, repo)
    assert.match(run.prompts[1] ?? '', /no cargan[\s\S]*suma\.test\.mts/)
  })

  test('un test-writer sin cambios termina bloqueado sin PR: no hay trabajo que publicar', async () => {
    const repo = newTddRepo()
    const run = await runTdd(repo, [{}])
    assert.equal(run.code, BLOCKED_EXIT, run.out + run.err)
    assert.deepEqual(prCreate(run.gh), [])
    assert.equal(history(repo).at(-1)?.state, 'blocked')
  })

  test('con tipo:refactor y la senal no-red, todo verde continua', async () => {
    const characterization: GuionStep = {
      files: {
        '.claude/scripts/tests/base-caracterizacion.test.mts': PASSING,
        '.mefisto/pipeline/no-red-signal.md': '- ok: caracteriza base\n',
      },
      commit: 'test(#42): caracterizacion',
    }
    const gh = fakeGh({ issue: { number: 42, title: 'Refactorizar base', body: 'b', state: 'OPEN', labels: [{ name: 'tipo:refactor' }] } })
    const run = await runTdd(newTddRepo(), [characterization, { files: { 'changelog.d/42.changed.md': '- base\n' }, commit: 'refactor' }, REVIEWER], { gh })
    assert.equal(run.code, 0, run.out + run.err)
    assert.match(prBody(run.gh), /todo verde con la senal no-red/)
  })

  const TS_ERROR: TypecheckResult = { status: 'fail', output: "suma.mts(1,1): error TS2322: Type 'string'\n" }

  test('el typecheck en rojo da un turno correctivo al agente del stage con la salida de tsc', async () => {
    const run = await runTdd(newTddRepo(), [TEST_WRITER, {}, IMPLEMENTER, REVIEWER], { typecheck: [TS_ERROR] })
    assert.equal(run.code, 0, run.out + run.err)
    assert.match(run.prompts[1] ?? '', /TURNO CORRECTIVO \(MEF-ADR-0060\)[\s\S]*TS2322/)
    assert.deepEqual(corrections(run.gh), ['| Typecheck | 1 | test-writer | corregido |'])
  })

  test('si el typecheck persiste, PR draft bloqueado', async () => {
    const repo = newTddRepo()
    const run = await runTdd(repo, [TEST_WRITER], { typecheck: [TS_ERROR, TS_ERROR] })
    assertBlocked(run, repo)
    assert.match(prBody(run.gh), /el typecheck no pasa[\s\S]*TS2322/)
  })

  test('el typecheck no disponible aborta: nunca se salta', async () => {
    const run = await runTdd(newTddRepo(), [TEST_WRITER], { typecheck: [{ status: 'unavailable', output: 'sin red' }] })
    assert.notEqual(run.code, 0)
    assert.notEqual(run.code, BLOCKED_EXIT)
    assert.match(run.err, /Gate de typecheck no disponible/)
  })
})

describe('gates del implementer', () => {
  test('un archivo de test tocado se restaura al commit de la fase roja y la corrida sigue', async () => {
    const tampering: GuionStep = {
      files: { ...IMPLEMENTER.files, [SUMA_TEST]: `${SUMA_TEST_SOURCE}// retocado\n` },
      commit: 'implementar y retocar el test',
    }
    const repo = newTddRepo()
    const run = await runTdd(repo, [TEST_WRITER, tampering, REVIEWER])
    assert.equal(run.code, 0, run.out + run.err)
    assert.equal(pushedFile(repo, SUMA_TEST), SUMA_TEST_SOURCE)
    assert.match(prBody(run.gh), /^- Tests intactos \(stage 2\): 1 archivos de test restaurados al commit de la fase roja/m)
    assert.match(prBody(run.gh), /### Tests restaurados al commit de la fase roja\n\n- \.claude\/scripts\/tests\/suma\.test\.mts/)
  })

  test('un helper de test modificado se permite, llega al reviewer para auditarlo y el PR lo lista', async () => {
    const HELPER = '.claude/scripts/tests/numeros.mts'
    const helping: GuionStep = { files: { ...IMPLEMENTER.files, [HELPER]: 'export const DOS = 2\n' }, commit: 'implementar con helper' }
    const run = await runTdd(newTddRepo({ [HELPER]: 'export const UNO = 1\n' }), [TEST_WRITER, helping, REVIEWER])
    assert.equal(run.code, 0, run.out + run.err)
    assert.match(run.prompts[2] ?? '', /HELPERS Y FIXTURES DE TEST MODIFICADOS POR EL IMPLEMENTER[\s\S]*- \.claude\/scripts\/tests\/numeros\.mts/)
    assert.match(prBody(run.gh), /### Helpers y fixtures de test modificados por el implementer\n\n- \.claude\/scripts\/tests\/numeros\.mts/)
  })

  const NOTHING: GuionStep = { files: { 'changelog.d/42.added.md': '- x\n' }, commit: 'nada' }

  test('el verde dirigido en rojo da un turno correctivo al implementer con los tests en rojo', async () => {
    const repo = newTddRepo()
    const run = await runTdd(repo, [TEST_WRITER, NOTHING, IMPLEMENTER, REVIEWER])
    assert.equal(run.code, 0, run.out + run.err)
    assert.deepEqual(run.agents, ['mefisto-test-writer', 'mefisto-implementer', 'mefisto-implementer', 'mefisto-reviewer'])
    assert.match(run.prompts[2] ?? '', /TURNO CORRECTIVO \(MEF-ADR-0060\)[\s\S]*suma dos enteros -- no implementado/)
    assert.deepEqual(corrections(run.gh), ['| Verde dirigido | 2 | implementer | corregido |'])
    assert.match(eventsOf(repo), /\] \[correccion\] verde@2: corregido\n/)
  })

  test('si persiste, el pipeline lo reporta como bloqueo: enmienda del rojo y luego el reviewer', async () => {
    const run = await runTdd(newTddRepo(), [TEST_WRITER, NOTHING, {}, {}, IMPLEMENTER])
    assert.equal(run.code, 0, run.out + run.err)
    assert.deepEqual(run.agents, ['mefisto-test-writer', 'mefisto-implementer', 'mefisto-implementer', 'mefisto-test-writer', 'mefisto-reviewer'])
    assert.match(run.prompts[3] ?? '', /ENMIENDA DEL ROJO \(MEF-ADR-0060\)[\s\S]*no logro el verde/)
    assert.match(run.prompts[4] ?? '', /BLOQUEO HEREDADO DEL IMPLEMENTER[\s\S]*no logro el verde/)
  })
})

describe('bloqueos del implementer: enmienda del rojo, luego el reviewer', () => {
  const BLOCKED: GuionStep = {
    files: { 'changelog.d/42.added.md': '- suma\n', '.mefisto/pipeline/blockage-report.md': '## Bloqueo\nel test exige algo imposible\n' },
    commit: 'avance parcial',
  }

  test('un test defectuoso lo corrige el test-writer en la enmienda del rojo y el reviewer no hereda bloqueo', async () => {
    const wrongTest = SUMA_TEST_SOURCE.replace('suma(1, 2), 3', 'suma(1, 2), 4')
    const writer: GuionStep = { ...TEST_WRITER, files: { ...TEST_WRITER.files, [SUMA_TEST]: wrongTest } }
    const blocked: GuionStep = { files: { ...IMPLEMENTER.files, '.mefisto/pipeline/blockage-report.md': '## Bloqueo\nel test espera 4 para 1 + 2\n' }, commit: 'implementar suma' }
    const amendment: GuionStep = { files: { [SUMA_TEST]: SUMA_TEST_SOURCE }, commit: 'test(#42): enmienda del rojo' }
    const repo = newTddRepo()
    const run = await runTdd(repo, [writer, blocked, amendment, REVIEWER])
    assert.equal(run.code, 0, run.out + run.err)
    assert.match(eventsOf(repo), /\] \[correccion\] enmienda@2: corregido\n/)
    assert.deepEqual(run.agents, ['mefisto-test-writer', 'mefisto-implementer', 'mefisto-test-writer', 'mefisto-reviewer'])
    assert.match(run.prompts[2] ?? '', /ENMIENDA DEL ROJO \(MEF-ADR-0060\)[\s\S]*el test espera 4 para 1 \+ 2/)
    assert.doesNotMatch(run.prompts[3] ?? '', /BLOQUEO HEREDADO/)
    assert.match(prBody(run.gh), /^- Enmienda del rojo \(stage 2\): el test-writer corrigio los tests; el verde dirigido pasa/m)
    assert.deepEqual(corrections(run.gh), ['| Enmienda del rojo | 2 | test-writer | corregido |'])
  })

  test('si la enmienda no lo resuelve, el reviewer recibe el reporte y los tests en rojo', async () => {
    const run = await runTdd(newTddRepo(), [TEST_WRITER, BLOCKED, {}, IMPLEMENTER])
    assert.equal(run.code, 0, run.out + run.err)
    assert.deepEqual(run.agents, ['mefisto-test-writer', 'mefisto-implementer', 'mefisto-test-writer', 'mefisto-reviewer'])
    const reviewerPrompt = run.prompts[3] ?? ''
    assert.match(reviewerPrompt, /BLOQUEO HEREDADO DEL IMPLEMENTER/)
    assert.match(reviewerPrompt, /el test exige algo imposible/)
    assert.match(reviewerPrompt, /suma dos enteros -- no implementado/)
    const body = prBody(run.gh)
    assert.match(body, /^- Bloqueo \(stage 2\): el implementer reporto un bloqueo con 1 tests en rojo; sigue al reviewer/m)
    assert.match(body, /^- Bloqueo resuelto por el reviewer \(stage 3\)/m)
    assert.match(body, /### Bloqueo del implementer resuelto por el reviewer[\s\S]*el test exige algo imposible/)
  })

  test('si persiste tras el turno correctivo del reviewer: PR draft bloqueado con el reporte', async () => {
    const repo = newTddRepo()
    const run = await runTdd(repo, [TEST_WRITER, BLOCKED, {}, REVIEWER, {}])
    assertBlocked(run, repo)
    assert.deepEqual(run.agents, ['mefisto-test-writer', 'mefisto-implementer', 'mefisto-test-writer', 'mefisto-reviewer', 'mefisto-reviewer'])
    const body = prBody(run.gh)
    assert.match(body, /## Bloqueo\n\nEl bloqueo del implementer persiste tras el reviewer[\s\S]*suma dos enteros[\s\S]*el test exige algo imposible/)
    assert.match(body, /Pipeline mefisto-tdd bloqueado/)
  })
})

describe('tests preexistentes que el issue vuelve obsoletos', () => {
  const SALUDO = 'src/internal/scripts/lib/saludo.mts'
  const SALUDO_TEST = '.claude/scripts/tests/saludo.test.mts'
  const NUEVO_TEST = '.claude/scripts/tests/saludo-nuevo.test.mts'
  const testOf = (expected: string): string =>
    `import assert from 'node:assert/strict'\nimport { test } from 'node:test'\nimport { saludo } from '../../../src/internal/scripts/lib/saludo.mts'\ntest('saluda con ${expected}', () => assert.equal(saludo(), '${expected}'))\n`
  const repoWithSaludo = (): Mefisto =>
    newTddRepo({ [SALUDO]: "export const saludo = (): string => 'hola'\n", [SALUDO_TEST]: testOf('hola') })
  const RED_SALUDO: GuionStep = {
    files: { [SALUDO]: "export function saludo(): string {\n  throw new Error('no implementado')\n}\n", [NUEVO_TEST]: testOf('buenas') },
    commit: 'test(#42): saludo nuevo (fase roja)',
  }
  const IMPL_SALUDO: GuionStep = {
    files: { [SALUDO]: "export const saludo = (): string => 'buenas'\n", 'changelog.d/42.changed.md': '- saludo\n' },
    commit: 'saludar con buenas',
  }
  const UPDATE_OBSOLETE: GuionStep = { files: { [SALUDO_TEST]: testOf('buenas') }, commit: 'actualizar el test obsoleto' }

  test('el stage 1 avisa al implementer de los tests preexistentes que quedaron en rojo', async () => {
    const run = await runTdd(repoWithSaludo(), [RED_SALUDO, { status: 'failed' }])
    assert.match(run.prompts[1] ?? '', /TESTS PREEXISTENTES EN ROJO[\s\S]*saludo\.test\.mts :: saluda con hola/)
  })

  test('la enmienda del rojo actualiza el test obsoleto y el verde pasa sin llegar al reviewer como bloqueo', async () => {
    const run = await runTdd(repoWithSaludo(), [RED_SALUDO, IMPL_SALUDO, UPDATE_OBSOLETE, REVIEWER])
    assert.equal(run.code, 0, run.out + run.err)
    assert.deepEqual(run.agents, ['mefisto-test-writer', 'mefisto-implementer', 'mefisto-test-writer', 'mefisto-reviewer'])
    assert.match(run.prompts[2] ?? '', /ENMIENDA DEL ROJO[\s\S]*saludo\.test\.mts :: saluda con hola/)
    assert.doesNotMatch(run.prompts[3] ?? '', /BLOQUEO HEREDADO/)
  })

  test('si la enmienda no los toca, el pipeline reporta el bloqueo y sigue al reviewer', async () => {
    const run = await runTdd(repoWithSaludo(), [RED_SALUDO, IMPL_SALUDO, {}, UPDATE_OBSOLETE])
    assert.equal(run.code, 0, run.out + run.err)
    assert.match(run.prompts[3] ?? '', /BLOQUEO HEREDADO DEL IMPLEMENTER[\s\S]*saludo\.test\.mts :: saluda con hola/)
    const body = prBody(run.gh)
    assert.match(body, /^- Bloqueo \(stage 2\): 1 tests preexistentes en rojo; sigue al reviewer/m)
    assert.match(body, /### Tests modificados por el reviewer\n\n- \.claude\/scripts\/tests\/saludo\.test\.mts/)
  })
})

describe('regresiones del implementer en tests que la corrida no toco', () => {
  const HOJA = 'src/internal/scripts/lib/hoja.mts'
  const BREAK_HOJA: GuionStep = { files: { ...IMPLEMENTER.files, [HOJA]: 'export const DOS = 3\n' }, commit: 'implementar suma y romper hoja' }
  const FIX_HOJA: GuionStep = { files: { [HOJA]: 'export const DOS = 2\n' }, commit: 'restaurar hoja' }

  test('un test que alcanza lo cambiado a traves de otro modulo entra al verde y la regresion vuelve al implementer', async () => {
    const run = await runTdd(newTddRepo(), [TEST_WRITER, BREAK_HOJA, FIX_HOJA, REVIEWER])
    assert.equal(run.code, 0, run.out + run.err)
    assert.deepEqual(run.agents, ['mefisto-test-writer', 'mefisto-implementer', 'mefisto-implementer', 'mefisto-reviewer'])
    assert.match(run.prompts[2] ?? '', /TURNO CORRECTIVO[\s\S]*medio\.test\.mts :: medio es dos/)
    assert.deepEqual(corrections(run.gh), ['| Verde dirigido | 2 | implementer | corregido |'])
  })

  const REPORTED_BREAK: GuionStep = {
    files: { ...BREAK_HOJA.files, '.mefisto/pipeline/blockage-report.md': '## Bloqueo\n\nmedio.test.mts esta mal planteado: hipotesis del implementer\n' },
    commit: 'implementar suma, romper hoja y culpar al test',
  }

  test('una regresion que el implementer reporta como bloqueo vuelve a el antes de la enmienda', async () => {
    const run = await runTdd(newTddRepo(), [TEST_WRITER, REPORTED_BREAK, FIX_HOJA, REVIEWER])
    assert.equal(run.code, 0, run.out + run.err)
    assert.deepEqual(run.agents, ['mefisto-test-writer', 'mefisto-implementer', 'mefisto-implementer', 'mefisto-reviewer'])
    assert.match(run.prompts[2] ?? '', /no toco y pasaban tras la fase roja:\n- \.claude\/scripts\/tests\/medio\.test\.mts :: medio es dos/)
    assert.deepEqual(corrections(run.gh), ['| Verde dirigido | 2 | implementer | corregido |'])
  })

  test('si persiste, el reporte del implementer se conserva para la enmienda', async () => {
    const run = await runTdd(newTddRepo(), [TEST_WRITER, REPORTED_BREAK, {}, {}, FIX_HOJA])
    assert.equal(run.code, 0, run.out + run.err)
    assert.deepEqual(run.agents, ['mefisto-test-writer', 'mefisto-implementer', 'mefisto-implementer', 'mefisto-test-writer', 'mefisto-reviewer'])
    assert.match(run.prompts[3] ?? '', /ENMIENDA DEL ROJO[\s\S]*hipotesis del implementer/)
    assert.match(prBody(run.gh), /^- Bloqueo \(stage 2\): el implementer reporto un bloqueo con 1 tests en rojo; sigue al reviewer/m)
  })

  test('el test-writer recibe los tests existentes que alcanzan los modulos que nombra el issue', async () => {
    const gh = fakeGh({ issue: { number: 42, title: 'Cambiar hoja', body: `## Impacto en archivos\n\n- \`${HOJA}\`\n- src/internal/scripts/lib/no-existe.mts\n`, state: 'OPEN' } })
    const run = await runTdd(newTddRepo(), [{ status: 'failed' }], { gh })
    assert.match(run.prompts[0] ?? '', /3\. Tests heredados\. [^\n]*\n- \.claude\/scripts\/tests\/medio\.test\.mts\nAntes de escribir/)
  })
})

describe('presupuesto del stage final (MEF-ADR-0060 decision 2)', () => {
  test('con los tres turnos de los stages gastados, la regresion de la suite aun tiene el suyo', async () => {
    const FAIL: TypecheckResult = { status: 'fail', output: 'error TS1\n' }
    const PASS: TypecheckResult = { status: 'pass', output: '' }
    const breaking: GuionStep = { files: { ...IMPLEMENTER.files, 'src/internal/scripts/lib/dep.json': '{ "uno": 2 }\n' }, commit: 'romper el dato' }
    const restore: GuionStep = { files: { 'src/internal/scripts/lib/dep.json': '{ "uno": 1 }\n' }, commit: 'restaurar el dato' }
    const run = await runTdd(newTddRepo(), [TEST_WRITER, {}, breaking, {}, REVIEWER, {}, restore], {
      typecheck: [FAIL, PASS, FAIL, PASS, FAIL, PASS],
    })
    assert.equal(run.code, 0, run.out + run.err)
    assert.deepEqual(corrections(run.gh), [
      '| Typecheck | 1 | test-writer | corregido |',
      '| Typecheck | 2 | implementer | corregido |',
      '| Typecheck | 3 | reviewer | corregido |',
      '| Suite completa | final | reviewer | corregido |',
    ])
    assert.match(run.out, /^! Turno correctivo del stage final: suite@final -> reviewer$/m)
  })
})

describe('gate de perdida de tests del reviewer', () => {
  const SEGUNDO = "\ntest('suma con cero', () => assert.equal(suma(0, 2), 2))\n"
  const twoTests: GuionStep = { ...TEST_WRITER, files: { ...TEST_WRITER.files, [SUMA_TEST]: SUMA_TEST_SOURCE + SEGUNDO } }
  const REMOVE: GuionStep = { files: { [SUMA_TEST]: SUMA_TEST_SOURCE }, commit: 'quitar un test' }

  test('retirar un test sin declararlo: turno correctivo al reviewer; si persiste, PR draft bloqueado', async () => {
    const repo = newTddRepo()
    const run = await runTdd(repo, [twoTests, IMPLEMENTER, REMOVE, {}])
    assertBlocked(run, repo)
    assert.match(run.prompts[3] ?? '', /TURNO CORRECTIVO[\s\S]*suma con cero/)
    assert.match(prBody(run.gh), /Gate de perdida de tests fallido: 2 tests antes del reviewer, 1 despues[\s\S]*suma con cero/)
  })

  test('declarado en la senal de refactor pasa, y el PR lista el test modificado', async () => {
    const run = await runTdd(newTddRepo(), [
      twoTests,
      IMPLEMENTER,
      { files: { [SUMA_TEST]: SUMA_TEST_SOURCE, '.mefisto/pipeline/refactor-signal.md': 'REMOVED_TESTS=1\n' }, commit: 'quitar un test duplicado' },
    ])
    assert.equal(run.code, 0, run.out + run.err)
    assert.match(prBody(run.gh), /### Tests modificados por el reviewer\n\n- \.claude\/scripts\/tests\/suma\.test\.mts/)
  })
})

describe('suite completa tras el sync con main', () => {
  const BREAKING: GuionStep = {
    files: { ...IMPLEMENTER.files, 'src/internal/scripts/lib/dep.json': '{ "uno": 2 }\n' },
    commit: 'implementar suma y romper dep',
  }

  test('una regresion da un turno correctivo al reviewer; corregida, se publica el PR', async () => {
    const run = await runTdd(newTddRepo(), [TEST_WRITER, BREAKING, REVIEWER, { files: { 'src/internal/scripts/lib/dep.json': '{ "uno": 1 }\n' }, commit: 'restaurar dep' }])
    assert.equal(run.code, 0, run.out + run.err)
    assert.match(run.prompts[3] ?? '', /TURNO CORRECTIVO[\s\S]*base\.test\.mts :: base es uno/)
    assert.deepEqual(corrections(run.gh), ['| Suite completa | final | reviewer | corregido |'])
  })

  test('si la regresion persiste, PR draft bloqueado', async () => {
    const repo = newTddRepo()
    const run = await runTdd(repo, [TEST_WRITER, BREAKING, REVIEWER, {}])
    assertBlocked(run, repo)
    assert.match(prBody(run.gh), /regresiones[\s\S]*base\.test\.mts :: base es uno/)
  })

  test('un rojo que tambien falla en main es preexistente: aviso en el PR', async () => {
    const repo = newTddRepo({
      'src/runtime/tests/roto.test.mts': "import assert from 'node:assert/strict'\nimport { test } from 'node:test'\ntest('roto en main', () => assert.ok(false))\n",
    })
    const run = await runTdd(repo, [TEST_WRITER, IMPLEMENTER, REVIEWER])
    assert.equal(run.code, 0, run.out + run.err)
    assert.match(prBody(run.gh), /### Rojos preexistentes en main[\s\S]*roto\.test\.mts :: roto en main/)
    assert.equal(readFileSync(join(repo.root, '.gitignore'), 'utf8').includes('.mefisto/'), true)
  })
})

describe('presupuesto de turnos correctivos (MEF-ADR-0060 decision 2)', () => {
  test('agotados los tres de la corrida, el siguiente gate degrada sin turno', async () => {
    const repo = newTddRepo()
    const nothing: GuionStep = { files: { 'changelog.d/42.added.md': '- x\n' }, commit: 'nada' }
    const run = await runTdd(repo, [TEST_WRITER, {}, nothing, {}, {}, REVIEWER], {
      typecheck: [{ status: 'fail', output: 'error TS1\n' }],
    })
    assertBlocked(run, repo)
    assert.deepEqual(run.agents, [
      'mefisto-test-writer',
      'mefisto-test-writer',
      'mefisto-implementer',
      'mefisto-implementer',
      'mefisto-test-writer',
      'mefisto-reviewer',
    ])
    assert.match(prBody(run.gh), /sin turno correctivo disponible/)
  })
})

describe('reanudacion', () => {
  test('--from-stage 2 retoma con el commit de la fase roja guardado en el worktree', async () => {
    const repo = newTddRepo()
    const first = await runTdd(repo, [TEST_WRITER, { status: 'failed' }])
    assert.notEqual(first.code, 0)
    const resumed = await runTdd(repo, [IMPLEMENTER, REVIEWER], { argv: ['42', '--from-stage', '2'] })
    assert.equal(resumed.code, 0, resumed.out + resumed.err)
    assert.deepEqual(resumed.agents, ['mefisto-implementer', 'mefisto-reviewer'])
    assert.match(resumed.prompts[0] ?? '', /suma dos enteros -- no implementado/)
  })
})

describe('lanzado por el batch desde un snapshot (MEF-ADR-0059)', () => {
  test('typecheck, worktree y suite completa usan la raiz del lanzador, no el snapshot', async () => {
    const repo = newTddRepo()
    const launch = join(work, `lanzador-${++counter}`)
    capture('git', ['clone', '-q', '-b', 'main', repo.bare, launch])
    for (const [key, value] of [['user.email', 't@t'], ['user.name', 't'], ['core.hooksPath', 'src/internal/githooks']]) {
      capture('git', ['config', key ?? '', value ?? ''], { cwd: launch })
    }
    const typechecked: TypecheckRequest[] = []
    const run = await runTdd(repo, [TEST_WRITER, IMPLEMENTER, REVIEWER], { env: { MEFISTO_LAUNCH_ROOT: launch }, typechecked })
    assert.equal(run.code, 0, run.err)
    assert.equal(typechecked.length, 4)
    for (const request of typechecked) {
      assert.equal(request.repoRoot, launch)
      assert.ok(request.worktree.startsWith(join(launch, '.mefisto', 'worktrees') + sep), request.worktree)
    }
    assert.match(prBody(run.gh), /^- Suite completa: /m)
    assert.deepEqual(readdirSync(join(launch, '.mefisto', 'worktrees')), [], 'el worktree del issue y el de origin/main se limpiaron en el lanzador')
    assert.equal(existsSync(join(launch, '.mefisto', 'test-suite.lock')), false)
  })
})

