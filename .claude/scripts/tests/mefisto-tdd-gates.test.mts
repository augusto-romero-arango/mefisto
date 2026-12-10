// Gates puros del pipeline TDD interno (MEF-ADR-0059 decision 3): rojo, verde, tests intactos,
// perdida de tests y clasificacion de rojos de la suite completa.

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import {
  classifyPreexisting,
  greenGate,
  redGate,
  suiteSurvivors,
  testLossGate,
  testsUntouchedGate,
  untouchedRed,
} from '../../../src/internal/scripts/lib/mefisto-tdd-gates.mts'
import type { TestCase, TestRun } from '../../../src/internal/scripts/lib/mefisto-test-run.mts'

const F = '.claude/scripts/tests/x.test.mts'
const G = 'scripts/tests/y.test.mts'

const ok = (name: string, file = F): TestCase => ({ file, name, outcome: 'pass' })
const red = (name: string, failure: TestCase['failure'], file = F): TestCase => ({ file, name, outcome: 'fail', failure })
const runOf = (cases: TestCase[], complete = true): TestRun => ({
  status: cases.some((each) => each.outcome === 'fail') ? 1 : 0,
  cases,
  output: '',
  complete,
})

describe('redGate: el test-writer deja al menos un rojo legitimo', () => {
  test('un fallo por asercion o por stub confirma el rojo', () => {
    const verdict = redGate(runOf([ok('a'), red('b', 'assertion'), red('c', 'error')]), { noRed: false })
    assert.equal(verdict.kind, 'red-confirmed')
    assert.deepEqual(
      verdict.kind === 'red-confirmed' ? verdict.red.map((each) => each.name) : [],
      ['b', 'c'],
    )
  })

  test('un archivo que no carga aborta aunque haya otros rojos', () => {
    const verdict = redGate(runOf([red('b', 'assertion'), red(G, 'load', G)]), { noRed: false })
    assert.deepEqual(verdict, { kind: 'abort', reason: 'load', detail: [G] })
  })

  test('todo verde aborta salvo con la senal no-red', () => {
    assert.deepEqual(redGate(runOf([ok('a')]), { noRed: false }), { kind: 'abort', reason: 'all-green', detail: [] })
    assert.deepEqual(redGate(runOf([ok('a')]), { noRed: true }), { kind: 'continue-no-red' })
  })

  test('un vencimiento no es un rojo legitimo', () => {
    assert.equal(redGate(runOf([ok('a'), red('t', 'timeout')]), { noRed: false }).kind, 'abort')
  })

  test('sin tests, o con la corrida cortada, aborta', () => {
    assert.deepEqual(redGate(runOf([]), { noRed: true }), { kind: 'abort', reason: 'no-tests', detail: [] })
    assert.deepEqual(redGate(runOf([red('b', 'assertion')], false), { noRed: false }), { kind: 'abort', reason: 'incomplete', detail: [] })
  })
})

describe('greenGate: el verde dirigido', () => {
  test('todo en verde pasa; skip y todo no lo rompen', () => {
    assert.deepEqual(greenGate(runOf([ok('a'), { file: F, name: 's', outcome: 'skip' }, { file: F, name: 't', outcome: 'todo' }])), {
      kind: 'passed',
    })
  })

  test('cualquier fallo o cancelacion queda rojo, con los casos', () => {
    const cancelled: TestCase = { file: F, name: 'c', outcome: 'cancelled' }
    const verdict = greenGate(runOf([ok('a'), red('b', 'load'), cancelled]))
    assert.equal(verdict.kind, 'red')
    assert.deepEqual(verdict.kind === 'red' ? verdict.failing.map((each) => each.name) : [], ['b', 'c'])
  })

  test('con tests en rojo, el reporte de bloqueo del implementer los lleva al reviewer', () => {
    const report = '## Bloqueo\nno llego a verde\n'
    const verdict = greenGate(runOf([ok('a'), red('b', 'assertion')]), { report })
    assert.equal(verdict.kind, 'blocked')
    assert.equal(verdict.kind === 'blocked' ? verdict.report : '', report)
    assert.deepEqual(verdict.kind === 'blocked' ? verdict.failing.map((each) => each.name) : [], ['b'])
  })

  test('en verde, un reporte de bloqueo no cuenta: los tests mandan', () => {
    assert.deepEqual(greenGate(runOf([ok('a')]), { report: '## Bloqueo\nviejo\n' }), { kind: 'passed' })
  })

  test('si todos los rojos son de archivos de test que la corrida no toco, son preexistentes', () => {
    const verdict = greenGate(runOf([ok('a'), red('viejo', 'assertion', G)]), { changed: [F, 'src/internal/scripts/lib/x.mts'] })
    assert.equal(verdict.kind, 'preexisting')
    assert.deepEqual(verdict.kind === 'preexisting' ? verdict.failing.map((each) => each.name) : [], ['viejo'])
  })

  test('un rojo en un archivo de test de la corrida sigue siendo rojo aunque haya preexistentes', () => {
    const verdict = greenGate(runOf([red('nuevo', 'assertion'), red('viejo', 'assertion', G)]), { changed: [F] })
    assert.equal(verdict.kind, 'red')
  })

  test('con los rojos tras la fase roja, un rojo no tocado que entonces pasaba es una regresion', () => {
    const run = runOf([ok('a'), red('heredado', 'assertion', G), red('roto', 'assertion', G)])
    const changed = [F, 'src/internal/scripts/lib/x.mts']
    assert.equal(greenGate(run, { changed, redAfterRedPhase: [`${G} :: heredado`] }).kind, 'red')
    assert.equal(greenGate(run, { changed, redAfterRedPhase: [`${G} :: heredado`, `${G} :: roto`] }).kind, 'preexisting')
  })

  test('con reporte, una regresion en un test no tocado sigue siendo rojo para el implementer', () => {
    const run = runOf([ok('a'), red('roto', 'assertion', G), red('nuevo', 'assertion')])
    const verdict = greenGate(run, { report: '## Bloqueo\n', changed: [F], redAfterRedPhase: [] })
    assert.equal(verdict.kind, 'red')
    assert.deepEqual(verdict.kind === 'red' ? verdict.regressions.map((each) => each.name) : [], ['roto'])
  })

  test('con reporte y sin regresiones (rojos tocados o ya rojos tras la fase roja) es un bloqueo', () => {
    const run = runOf([red('heredado', 'assertion', G), red('nuevo', 'assertion')])
    assert.equal(greenGate(run, { report: 'x', changed: [F], redAfterRedPhase: [`${G} :: heredado`] }).kind, 'blocked')
  })

  test('sin rutas cambiadas no se clasifica nada como preexistente', () => {
    assert.equal(greenGate(runOf([red('viejo', 'assertion', G)])).kind, 'red')
  })

  test('una corrida cortada o vacia no es verde', () => {
    assert.deepEqual(greenGate(runOf([ok('a')], false), { report: 'x' }), { kind: 'incomplete' })
    assert.deepEqual(greenGate(runOf([])), { kind: 'incomplete' })
  })
})

describe('untouchedRed: tests preexistentes en rojo', () => {
  test('devuelve los rojos de archivos fuera de las rutas cambiadas', () => {
    const run = runOf([ok('a', G), red('nuevo', 'error'), red('viejo', 'assertion', G), { file: G, name: 'cancelado', outcome: 'cancelled' }])
    assert.deepEqual(
      untouchedRed(run, [F]).map((each) => each.name),
      ['viejo', 'cancelado'],
    )
  })

  test('sin rojos fuera de lo cambiado devuelve una lista vacia', () => {
    assert.deepEqual(untouchedRed(runOf([red('nuevo', 'error'), ok('a', G)]), [F]), [])
  })
})

describe('testsUntouchedGate: el implementer no toca archivos de test (MEF-ADR-0060 decision 4)', () => {
  test('sin rutas de test cambiadas pasa sin helpers', () => {
    assert.deepEqual(testsUntouchedGate(['src/internal/scripts/lib/a.mts', 'docs/x.md']), { ok: true, helpers: [] })
  })

  test('un helper o un fixture de test no lo rompe: se lista para la auditoria del reviewer', () => {
    assert.deepEqual(testsUntouchedGate(['src/internal/scripts/lib/a.mts', 'scripts/tests/fixtures/f/out.txt', '.claude/scripts/tests/sandbox.mts']), {
      ok: true,
      helpers: ['scripts/tests/fixtures/f/out.txt', '.claude/scripts/tests/sandbox.mts'],
    })
  })

  test('un archivo de test tocado lo rompe y se nombra aparte de los helpers', () => {
    assert.deepEqual(testsUntouchedGate(['src/internal/scripts/lib/a.mts', F, 'scripts/tests/fixtures/f/out.txt', '.claude/mods/m/hooks/logic.test.ts']), {
      ok: false,
      touched: [F, '.claude/mods/m/hooks/logic.test.ts'],
      helpers: ['scripts/tests/fixtures/f/out.txt'],
    })
  })
})

describe('testLossGate: el reviewer no pierde tests', () => {
  const before = runOf([ok('a'), ok('b'), ok('c', G)])

  test('igual o mas tests pasa', () => {
    assert.deepEqual(testLossGate(before, runOf([ok('a'), ok('b'), ok('c', G), ok('d', G)]), 0), { kind: 'ok' })
  })

  test('menos tests sin declararlos aborta y nombra los que faltan', () => {
    assert.deepEqual(testLossGate(before, runOf([ok('a'), ok('c', G)]), 0), {
      kind: 'abort',
      before: 3,
      after: 2,
      removed: 0,
      missing: [`${F} :: b`],
    })
  })

  test('los retirados declarados se descuentan', () => {
    assert.deepEqual(testLossGate(before, runOf([ok('a'), ok('c', G)]), 1), { kind: 'ok' })
  })

  test('un renombre no cuenta como perdida', () => {
    assert.deepEqual(testLossGate(before, runOf([ok('a'), ok('b2'), ok('c', G)]), 0), { kind: 'ok' })
  })
})

describe('suiteSurvivors y classifyPreexisting: los rojos de la suite completa', () => {
  test('sobreviven los rojos que siguen en la re-corrida aislada', () => {
    const reruns = new Map([
      [F, runOf([ok('a'), red('b', 'assertion')])],
      [G, runOf([ok('flaky', G)])],
    ])
    assert.deepEqual(suiteSurvivors(reruns), [red('b', 'assertion')])
  })

  test('una re-corrida cortada sobrevive como fallo del archivo', () => {
    assert.deepEqual(suiteSurvivors(new Map([[F, runOf([], false)]])), [
      { file: F, name: F, outcome: 'fail', failure: 'load', message: 'la corrida aislada no termino' },
    ])
  })

  test('rojo tambien en main es preexistente; solo en la rama, regresion', () => {
    const survivors = [red('b', 'assertion'), red('nuevo', 'assertion'), red('z', 'error', G)]
    const main = new Map([[F, runOf([red('b', 'assertion'), ok('nuevo')])]])
    assert.deepEqual(classifyPreexisting(survivors, main), {
      preexisting: [red('b', 'assertion')],
      regressions: [red('nuevo', 'assertion'), red('z', 'error', G)],
    })
  })

  test('un archivo que en main no carga hace preexistentes sus rojos', () => {
    const main = new Map([[F, runOf([red(F, 'load')])]])
    assert.deepEqual(classifyPreexisting([red('b', 'assertion')], main).preexisting, [red('b', 'assertion')])
  })

  test('una corrida cortada en main no prueba nada: regresion', () => {
    const main = new Map([[F, runOf([red('b', 'assertion')], false)]])
    assert.deepEqual(classifyPreexisting([red('b', 'assertion')], main).regressions, [red('b', 'assertion')])
  })
})
