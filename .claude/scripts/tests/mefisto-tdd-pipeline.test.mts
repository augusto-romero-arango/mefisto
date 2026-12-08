// mefisto-tdd-pipeline.mts de extremo a extremo (MEF-ADR-0059) sobre un repo de Mefisto
// temporal: agentes con el runner en proceso, `node --test` real sobre el worktree y typecheck
// sustituido (el sandbox no tiene toolchain). Camino feliz y el aborto de cada gate.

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

/** Repo con un test por raiz de la suite y un modulo base con una dependencia transitiva. */
function newTddRepo(files: Record<string, string> = {}): Mefisto {
  counter += 1
  return newMefisto(join(work, `repo-${counter}`), {
    'scripts/tests/guards.test.mts': PASSING,
    'src/runtime/tests/runtime.test.mts': PASSING,
    'src/internal/scripts/lib/dep.mts': 'export const UNO = 1\n',
    'src/internal/scripts/lib/base.mts': "import { UNO } from './dep.mts'\nexport const base = (): number => UNO\n",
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
  options: { gh?: FakeGh; typecheck?: TypecheckResult; argv?: string[]; env?: NodeJS.ProcessEnv; typechecked?: TypecheckRequest[] } = {},
): Promise<TddRun> {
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
        return options.typecheck ?? { status: 'pass', output: '' }
      },
    },
  })
  const agents = double.calls.map((args) => args[args.indexOf('--agent') + 1] ?? '')
  return { code, out: stripAnsi(out), err: stripAnsi(err), gh: fake, agents, prompts: double.prompts }
}

const prBody = (fake: FakeGh): string => flag(fake.calls.find((args) => args[0] === 'pr' && args[1] === 'create') ?? [], '--body')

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
  test('un test-writer que deja todo en verde aborta antes del implementer', async () => {
    const run = await runTdd(newTddRepo(), [
      { files: { [SUMA]: 'export const suma = (a: number, b: number): number => a + b\n', [SUMA_TEST]: SUMA_TEST_SOURCE }, commit: 'tests' },
    ])
    assert.notEqual(run.code, 0)
    assert.match(run.err, /Gate rojo fallido: todos los tests pasan/)
    assert.deepEqual(run.agents, ['mefisto-test-writer'])
  })

  test('un test que no carga no cuenta como rojo', async () => {
    const run = await runTdd(newTddRepo(), [{ files: { [SUMA_TEST]: SUMA_TEST_SOURCE }, commit: 'tests sin stub' }])
    assert.notEqual(run.code, 0)
    assert.match(run.err, /no cargan/)
    assert.match(run.err, /suma\.test\.mts/)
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

  test('el typecheck en rojo aborta el stage', async () => {
    const run = await runTdd(newTddRepo(), [TEST_WRITER], { typecheck: { status: 'fail', output: "suma.mts(1,1): error TS2322: Type 'string'\n" } })
    assert.notEqual(run.code, 0)
    assert.match(run.err, /el typecheck no pasa/)
    assert.match(run.err, /TS2322/)
  })

  test('el typecheck no disponible aborta: nunca se salta', async () => {
    const run = await runTdd(newTddRepo(), [TEST_WRITER], { typecheck: { status: 'unavailable', output: 'sin red' } })
    assert.notEqual(run.code, 0)
    assert.match(run.err, /Gate de typecheck no disponible/)
  })
})

describe('gates del implementer', () => {
  test('tocar un test aborta con la ruta', async () => {
    const tampering: GuionStep = {
      files: { [SUMA]: 'export const suma = (): number => 3\n', [SUMA_TEST]: `${SUMA_TEST_SOURCE}// retocado\n` },
      commit: 'implementar y retocar el test',
    }
    const run = await runTdd(newTddRepo(), [TEST_WRITER, tampering])
    assert.notEqual(run.code, 0)
    assert.match(run.err, /Gate de tests intactos fallido/)
    assert.match(run.err, /suma\.test\.mts/)
    assert.deepEqual(run.agents, ['mefisto-test-writer', 'mefisto-implementer'])
  })

  test('dejar el test en rojo aborta en el verde dirigido', async () => {
    const run = await runTdd(newTddRepo(), [TEST_WRITER, { files: { 'changelog.d/42.added.md': '- x\n' }, commit: 'nada' }])
    assert.notEqual(run.code, 0)
    assert.match(run.err, /verde dirigido tiene tests en rojo/)
    assert.match(run.err, /suma dos enteros -- no implementado/)
  })
})

describe('bloqueos del implementer: los resuelve el reviewer', () => {
  const BLOCKED: GuionStep = {
    files: { 'changelog.d/42.added.md': '- suma\n', '.mefisto/pipeline/blockage-report.md': '## Bloqueo\nel test exige algo imposible\n' },
    commit: 'avance parcial',
  }

  test('el reporte de bloqueo sigue al reviewer, que lo recibe en su prompt', async () => {
    const run = await runTdd(newTddRepo(), [TEST_WRITER, BLOCKED, IMPLEMENTER])
    assert.equal(run.code, 0, run.out + run.err)
    assert.deepEqual(run.agents, ['mefisto-test-writer', 'mefisto-implementer', 'mefisto-reviewer'])
    const reviewerPrompt = run.prompts[2] ?? ''
    assert.match(reviewerPrompt, /BLOQUEO HEREDADO DEL IMPLEMENTER/)
    assert.match(reviewerPrompt, /el test exige algo imposible/)
    assert.match(reviewerPrompt, /suma dos enteros -- no implementado/)
  })

  test('si el reviewer lo resuelve, el PR registra el bloqueo y su resolucion', async () => {
    const run = await runTdd(newTddRepo(), [TEST_WRITER, BLOCKED, IMPLEMENTER])
    assert.equal(run.code, 0, run.out + run.err)
    const body = prBody(run.gh)
    assert.match(body, /^- Bloqueo \(stage 2\): el implementer reporto un bloqueo con 1 tests en rojo; sigue al reviewer/m)
    assert.match(body, /^- Bloqueo resuelto por el reviewer \(stage 3\)/m)
    assert.match(body, /### Bloqueo del implementer resuelto por el reviewer[\s\S]*el test exige algo imposible/)
  })

  test('si el bloqueo persiste tras el reviewer, aborta sin PR y muestra el reporte', async () => {
    const run = await runTdd(newTddRepo(), [TEST_WRITER, BLOCKED, REVIEWER])
    assert.notEqual(run.code, 0)
    assert.match(run.err, /El bloqueo del implementer persiste tras el reviewer/)
    assert.match(run.err, /el test exige algo imposible/)
    assert.match(run.err, /suma dos enteros/)
    assert.equal(
      run.gh.calls.some((args) => args[0] === 'pr' && args[1] === 'create'),
      false,
    )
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

  test('el stage 1 avisa al implementer de los tests preexistentes que quedaron en rojo', async () => {
    const run = await runTdd(repoWithSaludo(), [RED_SALUDO, { status: 'failed' }])
    assert.match(run.prompts[1] ?? '', /TESTS PREEXISTENTES EN ROJO[\s\S]*saludo\.test\.mts :: saluda con hola/)
  })

  test('si solo quedan en rojo tests que la corrida no toco, el pipeline reporta el bloqueo y sigue al reviewer', async () => {
    const run = await runTdd(repoWithSaludo(), [RED_SALUDO, IMPL_SALUDO, { files: { [SALUDO_TEST]: testOf('buenas') }, commit: 'actualizar el test obsoleto' }])
    assert.equal(run.code, 0, run.out + run.err)
    assert.match(run.prompts[2] ?? '', /BLOQUEO HEREDADO DEL IMPLEMENTER[\s\S]*saludo\.test\.mts :: saluda con hola/)
    const body = prBody(run.gh)
    assert.match(body, /^- Bloqueo \(stage 2\): 1 tests preexistentes en rojo; sigue al reviewer/m)
    assert.match(body, /### Tests modificados por el reviewer\n\n- \.claude\/scripts\/tests\/saludo\.test\.mts/)
  })
})

describe('gate de perdida de tests del reviewer', () => {
  const SEGUNDO = "\ntest('suma con cero', () => assert.equal(suma(0, 2), 2))\n"
  const twoTests: GuionStep = { ...TEST_WRITER, files: { ...TEST_WRITER.files, [SUMA_TEST]: SUMA_TEST_SOURCE + SEGUNDO } }

  test('retirar un test sin declararlo aborta', async () => {
    const run = await runTdd(newTddRepo(), [twoTests, IMPLEMENTER, { files: { [SUMA_TEST]: SUMA_TEST_SOURCE }, commit: 'quitar un test' }])
    assert.notEqual(run.code, 0)
    assert.match(run.err, /Gate de perdida de tests fallido: 2 tests antes del reviewer, 1 despues/)
    assert.match(run.err, /suma con cero/)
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
  test('una regresion que el verde dirigido no ve aborta antes del PR', async () => {
    const breaking: GuionStep = {
      files: { ...IMPLEMENTER.files, 'src/internal/scripts/lib/dep.mts': 'export const UNO = 2\n' },
      commit: 'implementar suma y romper dep',
    }
    const run = await runTdd(newTddRepo(), [TEST_WRITER, breaking, REVIEWER])
    assert.notEqual(run.code, 0)
    assert.match(run.err, /regresiones/)
    assert.match(run.err, /base\.test\.mts :: base es uno/)
    assert.equal(
      run.gh.calls.some((args) => args[0] === 'pr' && args[1] === 'create'),
      false,
    )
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

