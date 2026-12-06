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
    assert.deepEqual(greenGate(runOf([ok('a'), { file: F, name: 's', outcome: 'skip' }, { file: F, name: 't', outcome: 'todo' }]), null), {
      kind: 'passed',
    })
  })

  test('cualquier fallo o cancelacion queda rojo, con los casos', () => {
    const cancelled: TestCase = { file: F, name: 'c', outcome: 'cancelled' }
    const verdict = greenGate(runOf([ok('a'), red('b', 'load'), cancelled]), null)
    assert.equal(verdict.kind, 'red')
    assert.deepEqual(verdict.kind === 'red' ? verdict.failing.map((each) => each.name) : [], ['b', 'c'])
  })

  test('el reporte de bloqueo del implementer manda sobre los resultados', () => {
    assert.deepEqual(greenGate(runOf([ok('a')]), '## Bloqueo\nno llego a verde\n'), { kind: 'blocked', report: '## Bloqueo\nno llego a verde\n' })
  })

  test('una corrida cortada o vacia no es verde', () => {
    assert.deepEqual(greenGate(runOf([ok('a')], false), null), { kind: 'incomplete' })
    assert.deepEqual(greenGate(runOf([]), null), { kind: 'incomplete' })
  })
})

describe('testsUntouchedGate: el implementer no toca tests', () => {
  test('sin rutas de test cambiadas pasa', () => {
    assert.deepEqual(testsUntouchedGate(['src/internal/scripts/lib/a.mts', 'docs/x.md']), { ok: true })
  })

  test('un test, un helper o un fixture tocado aborta y se nombra', () => {
    assert.deepEqual(testsUntouchedGate(['src/internal/scripts/lib/a.mts', F, 'scripts/tests/fixtures/f/out.txt']), {
      ok: false,
      touched: [F, 'scripts/tests/fixtures/f/out.txt'],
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
