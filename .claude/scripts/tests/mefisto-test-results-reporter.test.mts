// Reporter por test de los gates TDD internos (MEF-ADR-0059 decision 3): un caso por test hoja,
// con el nombre completo de sus suites, y el fallo de carga distinto del fallo de un test.

import assert from 'node:assert/strict'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import type { TestEvent } from 'node:test/reporters'

import { createCollector } from '../../../src/internal/scripts/lib/mefisto-test-results-reporter.mts'
import type { TestCase } from '../../../src/internal/scripts/lib/mefisto-test-results-reporter.mts'

const ROOT = join('/repo', 'raiz')
const FILE = join(ROOT, '.claude', 'scripts', 'tests', 'x.test.mts')
const OTHER = join(ROOT, 'scripts', 'tests', 'y.test.mts')

interface Spec {
  name: string
  nesting?: number
  file?: string
  suite?: boolean
  failureType?: string
  cause?: { code?: string; message?: string } | string | undefined
  skip?: boolean
  todo?: boolean
}

const pass = (spec: Spec): TestEvent => event('test:pass', spec)
const fail = (spec: Spec): TestEvent => event('test:fail', { failureType: 'testCodeFailure', ...spec })

function event(type: 'test:pass' | 'test:fail', spec: Spec): TestEvent {
  const error =
    type === 'test:fail'
      ? Object.assign(new Error('test failed'), { failureType: spec.failureType, code: 'ERR_TEST_FAILURE', cause: spec.cause })
      : undefined
  return {
    type,
    data: {
      name: spec.name,
      nesting: spec.nesting ?? 0,
      file: spec.file ?? FILE,
      line: 1,
      column: 1,
      testNumber: 1,
      skip: spec.skip,
      todo: spec.todo,
      details: { duration_ms: 1, type: spec.suite === true ? 'suite' : 'test', ...(error === undefined ? {} : { error }) },
    },
  } as unknown as TestEvent
}

function collect(events: TestEvent[]): TestCase[] {
  const collector = createCollector(ROOT)
  return events.flatMap((each) => collector.push(each))
}

const ASSERTION = { code: 'ERR_ASSERTION', message: 'Expected values to be strictly equal:\n\n1 !== 2\n' }

describe('createCollector: un caso por test hoja', () => {
  test('un test de primer nivel que pasa sale con su ruta relativa a la raiz', () => {
    assert.deepEqual(collect([pass({ name: 'pasa' })]), [{ file: '.claude/scripts/tests/x.test.mts', name: 'pasa', outcome: 'pass' }])
  })

  test('los tests de una suite llevan su nombre; la suite que solo resume a sus hijos no sale', () => {
    const cases = collect([
      fail({ name: 'inner', nesting: 1, cause: ASSERTION }),
      pass({ name: 'sk', nesting: 1, skip: true }),
      fail({ name: 'td', nesting: 1, todo: true, cause: { message: 'x' } }),
      fail({ name: 's', suite: true, failureType: 'subtestsFailed' }),
    ])
    assert.deepEqual(cases, [
      { file: '.claude/scripts/tests/x.test.mts', name: 's > inner', outcome: 'fail', failure: 'assertion', message: 'Expected values to be strictly equal:' },
      { file: '.claude/scripts/tests/x.test.mts', name: 's > sk', outcome: 'skip' },
      { file: '.claude/scripts/tests/x.test.mts', name: 's > td', outcome: 'todo' },
    ])
  })

  test('las suites anidadas componen el nombre de afuera hacia adentro', () => {
    const cases = collect([
      pass({ name: 'c', nesting: 2 }),
      pass({ name: 'b', nesting: 1, suite: true }),
      pass({ name: 'd', nesting: 1 }),
      pass({ name: 'a', suite: true }),
    ])
    assert.deepEqual(
      cases.map((each) => each.name),
      ['a > b > c', 'a > d'],
    )
  })

  test('un test con subtests cuenta como contenedor, no como test', () => {
    const cases = collect([pass({ name: 'hijo', nesting: 1 }), pass({ name: 'padre' })])
    assert.deepEqual(
      cases.map((each) => each.name),
      ['padre > hijo'],
    )
  })

  test('los eventos de archivos distintos no se mezclan', () => {
    const cases = collect([
      pass({ name: 'hijo-x', nesting: 1 }),
      pass({ name: 'suelto-y', file: OTHER }),
      pass({ name: 'suite-x', suite: true }),
    ])
    assert.deepEqual(cases, [
      { file: 'scripts/tests/y.test.mts', name: 'suelto-y', outcome: 'pass' },
      { file: '.claude/scripts/tests/x.test.mts', name: 'suite-x > hijo-x', outcome: 'pass' },
    ])
  })
})

describe('createCollector: clase de fallo', () => {
  test('un archivo que no carga es un fallo de carga, no un test rojo', () => {
    assert.deepEqual(collect([fail({ name: '.claude/scripts/tests/x.test.mts', cause: 'test failed' })]), [
      { file: '.claude/scripts/tests/x.test.mts', name: '.claude/scripts/tests/x.test.mts', outcome: 'fail', failure: 'load' },
    ])
    assert.equal(collect([fail({ name: FILE, cause: 'test failed' })])[0]?.failure, 'load', 'tambien con la ruta absoluta')
    assert.deepEqual(
      collect([fail({ name: '.claude\\scripts\\tests\\x.test.mts', cause: 'test failed' })]).map((each) => [each.name, each.failure]),
      process.platform === 'win32' ? [['.claude/scripts/tests/x.test.mts', 'load']] : [['.claude\\scripts\\tests\\x.test.mts', 'error']],
      'en Windows node lo nombra con barras invertidas: el caso se nombra con la ruta del repo',
    )
    assert.equal(collect([fail({ name: FILE, cause: 'test failed' })])[0]?.name, '.claude/scripts/tests/x.test.mts', 'el nombre del fallo de carga es la ruta relativa')
  })

  test('un test que se llama como su archivo y lanza es un fallo de test', () => {
    const [only] = collect([fail({ name: '.claude/scripts/tests/x.test.mts', cause: { message: 'no implementado' } })])
    assert.equal(only?.failure, 'error')
    assert.equal(only?.message, 'no implementado')
  })

  test('el stub que lanza es error; la asercion, assertion; el vencimiento, timeout', () => {
    const cases = collect([
      fail({ name: 'stub', cause: { message: 'no implementado' } }),
      fail({ name: 'asercion', cause: ASSERTION }),
      fail({ name: 'lento', failureType: 'testTimeoutFailure', cause: { message: 'test timed out after 10ms' } }),
    ])
    assert.deepEqual(
      cases.map((each) => [each.name, each.outcome, each.failure]),
      [
        ['stub', 'fail', 'error'],
        ['asercion', 'fail', 'assertion'],
        ['lento', 'fail', 'timeout'],
      ],
    )
  })

  test('un test cancelado por su padre sale como cancelled', () => {
    const [only] = collect([fail({ name: 'cortado', failureType: 'cancelledByParent' })])
    assert.equal(only?.outcome, 'cancelled')
    assert.equal(only?.failure, undefined)
  })

  test('una suite que falla por si misma (hook o callback) sale como error de esa suite', () => {
    const cases = collect([
      pass({ name: 'ok', nesting: 1 }),
      fail({ name: 'suite', suite: true, failureType: 'hookFailed', cause: { message: 'before roto' } }),
    ])
    assert.deepEqual(cases, [
      { file: '.claude/scripts/tests/x.test.mts', name: 'suite > ok', outcome: 'pass' },
      { file: '.claude/scripts/tests/x.test.mts', name: 'suite', outcome: 'fail', failure: 'error', message: 'before roto' },
    ])
  })
})
