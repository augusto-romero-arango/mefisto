// Corrida de tests de los gates TDD internos (MEF-ADR-0059 decisiones 3 y 7): `node --test` real
// sobre archivos de un repo temporal, suite completa con los limites de CI y lock entre corridas.

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, before, describe, test } from 'node:test'

import { capture } from '../../../scripts/lib/cli.mts'
import type { CommandOptions, CommandResult } from '../../../scripts/lib/cli.mts'
import { failingFiles, rerunIsolated, runSuite, runTests, withFileLock } from '../../../src/internal/scripts/lib/mefisto-test-run.mts'

describe('runTests: node --test real con un caso por test', () => {
  let root = ''
  const write = (path: string, content: string): void => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), content)
  }

  before(() => {
    root = mkdtempSync(join(tmpdir(), 'mefisto test run '))
    write(
      'scripts/tests/verde.test.mts',
      "import { test } from 'node:test'\ntest('uno', () => {})\ntest('dos', () => {})\n",
    )
    write(
      'scripts/tests/rojo.test.mts',
      "import assert from 'node:assert/strict'\nimport { describe, test } from 'node:test'\n" +
        "import { f } from '../lib/stub.mts'\n" +
        "describe('f', () => {\n  test('suma', () => assert.equal(1, 2))\n  test('stub', () => f())\n})\n",
    )
    write('scripts/lib/stub.mts', "export function f(): number {\n  throw new Error('no implementado')\n}\n")
    write('scripts/tests/carga.test.mts', "import { nada } from '../lib/no-existe.mts'\nvoid nada\n")
  })

  after(() => {
    rmSync(root, { recursive: true, force: true })
  })

  test('devuelve cada test con su clase de fallo y conserva el log de la corrida', () => {
    const resultsFile = join(root, 'out', 'results.jsonl')
    const run = runTests({
      root,
      files: ['scripts/tests/verde.test.mts', 'scripts/tests/rojo.test.mts', 'scripts/tests/carga.test.mts'],
      resultsFile,
      run: capture,
    })
    assert.equal(run.complete, true)
    assert.notEqual(run.status, 0)
    const byName = new Map(run.cases.map((each) => [`${each.file}::${each.name}`, each]))
    assert.equal(byName.get('scripts/tests/verde.test.mts::uno')?.outcome, 'pass')
    assert.equal(byName.get('scripts/tests/verde.test.mts::dos')?.outcome, 'pass')
    assert.equal(byName.get('scripts/tests/rojo.test.mts::f > suma')?.failure, 'assertion')
    assert.equal(byName.get('scripts/tests/rojo.test.mts::f > stub')?.failure, 'error')
    assert.equal(byName.get('scripts/tests/carga.test.mts::scripts/tests/carga.test.mts')?.failure, 'load')
    assert.equal(run.cases.length, 5)
    assert.ok(existsSync(resultsFile), 'el JSONL queda como evidencia')
    assert.match(run.output, /rojo\.test\.mts|suma/, 'la salida legible va en output')
    assert.deepEqual(failingFiles(run), ['scripts/tests/carga.test.mts', 'scripts/tests/rojo.test.mts'], 'ordenados: node corre los archivos en paralelo')
  })

  test('rerunIsolated corre cada archivo solo, con su propio JSONL', () => {
    const resultsDir = join(root, 'out', 'aislados')
    const reruns = rerunIsolated({ root, resultsDir, run: capture }, ['scripts/tests/rojo.test.mts', 'scripts/tests/verde.test.mts'])
    assert.deepEqual([...reruns.keys()], ['scripts/tests/rojo.test.mts', 'scripts/tests/verde.test.mts'])
    assert.deepEqual(failingFiles(reruns.get('scripts/tests/rojo.test.mts') ?? { status: 0, cases: [], output: '', complete: true }), [
      'scripts/tests/rojo.test.mts',
    ])
    assert.equal(reruns.get('scripts/tests/verde.test.mts')?.cases.length, 2)
    assert.ok(existsSync(join(resultsDir, '1-rojo.test.mts.jsonl')))
    assert.ok(existsSync(join(resultsDir, '2-verde.test.mts.jsonl')))
  })

  test('el reporter propio viaja como URL file://, valida tambien con rutas de Windows', () => {
    let args: string[] = []
    const run = (_command: string, given: string[]): CommandResult => {
      args = given
      return { status: 0, stdout: '', stderr: '' }
    }
    runTests({ root, files: ['scripts/tests/verde.test.mts'], resultsFile: join(root, 'out', 'url.jsonl'), run })
    const reporters = args.filter((arg) => arg.startsWith('--test-reporter='))
    assert.equal(reporters[0], '--test-reporter=spec')
    assert.match(reporters[1] ?? '', /^--test-reporter=file:\/\/.*\/mefisto-test-results-reporter\.mts$/)
  })

  test('sin archivos no corre nada', () => {
    let called = false
    const run = runTests({
      root,
      files: [],
      resultsFile: join(root, 'out', 'vacio.jsonl'),
      run: () => {
        called = true
        return { status: 0, stdout: '', stderr: '' }
      },
    })
    assert.equal(called, false)
    assert.deepEqual(run, { status: 0, cases: [], output: '', complete: true })
  })

  test('si node no deja resultados la corrida queda incompleta', () => {
    const run = runTests({
      root,
      files: ['scripts/tests/verde.test.mts'],
      resultsFile: join(root, 'out', 'nunca.jsonl'),
      run: () => ({ status: 1, stdout: '', stderr: 'node: bad option' }),
    })
    assert.equal(run.complete, false)
    assert.deepEqual(run.cases, [])
    assert.match(run.output, /bad option/)
  })
})

describe('runSuite: los tres globs con los limites de rendimiento de CI', () => {
  const fakeRun =
    (calls: { args: string[]; options: CommandOptions }[]) =>
    (_command: string, args: string[], options: CommandOptions = {}): CommandResult => {
      calls.push({ args, options })
      return { status: 0, stdout: '', stderr: '' }
    }

  test('pasa los globs de la suite y fija los limites si el entorno no los trae', () => {
    const calls: { args: string[]; options: CommandOptions }[] = []
    const root = mkdtempSync(join(tmpdir(), 'mefisto suite '))
    try {
      runSuite({ root, resultsFile: join(root, 'r.jsonl'), run: fakeRun(calls), env: { PATH: '/bin' } })
      const [call] = calls
      assert.ok(call)
      assert.deepEqual(call.args.slice(-3), ['.claude/scripts/**/*.test.mts', 'scripts/**/*.test.mts', 'src/**/*.test.mts'])
      assert.equal(call.options.env?.MEFISTO_ASSETS_PERF_LIMIT, '90')
      assert.equal(call.options.env?.MEFISTO_NEUTRALITY_PERF_LIMIT, '180')
      assert.equal(call.options.env?.PATH, '/bin')
      assert.equal(call.options.cwd, root)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('respeta los limites que ya trae el entorno', () => {
    const calls: { args: string[]; options: CommandOptions }[] = []
    const root = mkdtempSync(join(tmpdir(), 'mefisto suite '))
    try {
      runSuite({ root, resultsFile: join(root, 'r.jsonl'), run: fakeRun(calls), env: { MEFISTO_ASSETS_PERF_LIMIT: '300' } })
      assert.equal(calls[0]?.options.env?.MEFISTO_ASSETS_PERF_LIMIT, '300')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('withFileLock: una suite completa a la vez entre corridas', () => {
  let dir = ''
  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'mefisto lock '))
  })
  after(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  test('el segundo espera a que el primero suelte el lock', async () => {
    const lock = join(dir, 'suite.lock')
    const order: string[] = []
    let release: () => void = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const first = withFileLock(lock, async () => {
      order.push('primero-entra')
      await held
      order.push('primero-sale')
    })
    const second = withFileLock(
      lock,
      async () => {
        order.push('segundo-entra')
      },
      { pollMs: 5 },
    )
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.deepEqual(order, ['primero-entra'])
    release()
    await Promise.all([first, second])
    assert.deepEqual(order, ['primero-entra', 'primero-sale', 'segundo-entra'])
    assert.equal(existsSync(lock), false, 'el lock se suelta al terminar')
  })

  test('suelta el lock aunque la funcion falle', async () => {
    const lock = join(dir, 'falla.lock')
    await assert.rejects(
      withFileLock(lock, async () => {
        throw new Error('rota')
      }),
      /rota/,
    )
    assert.equal(existsSync(lock), false)
  })

  test('toma un lock huerfano cuyo proceso ya no existe', async () => {
    const lock = join(dir, 'huerfano.lock')
    mkdirSync(lock)
    writeFileSync(join(lock, 'owner'), '999999\n')
    let entered = false
    await withFileLock(
      lock,
      async () => {
        entered = true
        assert.equal(readFileSync(join(lock, 'owner'), 'utf8').trim(), String(process.pid))
      },
      { pollMs: 5, isAlive: (pid) => pid !== 999999 },
    )
    assert.equal(entered, true)
  })
})
