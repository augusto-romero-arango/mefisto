// Reporter de `node --test` para los gates TDD internos (MEF-ADR-0059 decision 3): una linea JSON
// por test hoja, con el nombre de sus suites y la clase de fallo, y una linea final `{"done":true}`
// que distingue una corrida completa de una cortada.
//
// Uso: node --test --test-reporter=spec --test-reporter-destination=stdout \
//        --test-reporter=<ruta>/mefisto-test-results-reporter.mts \
//        --test-reporter-destination=<archivo>.jsonl <archivos>

import { relative, resolve, sep } from 'node:path'
import type { TestEvent } from 'node:test/reporters'

export type TestOutcome = 'pass' | 'fail' | 'skip' | 'todo' | 'cancelled'

/** `load`: el archivo no cargo, ningun test llego a correr. */
export type FailureKind = 'load' | 'assertion' | 'error' | 'timeout'

export interface TestCase {
  /** Ruta relativa a la raiz de la corrida, con `/`. */
  file: string
  /** Nombres de las suites y del test, de afuera hacia adentro, unidos por ` > `. */
  name: string
  outcome: TestOutcome
  failure?: FailureKind
  message?: string
}

export const DONE_LINE = '{"done":true}'

const MESSAGE_LIMIT = 200

interface Pending {
  testCase: TestCase
  /** Nivel de la suite mas externa cuyo nombre ya lleva. */
  level: number
}

type ResultEvent = Extract<TestEvent, { type: 'test:pass' | 'test:fail' }>

interface FailureDetail {
  failureType?: unknown
  cause?: { code?: unknown; message?: unknown } | string | undefined
}

function firstLine(text: unknown): string | undefined {
  if (typeof text !== 'string') return undefined
  const line = text.split('\n')[0]?.trim() ?? ''
  return line === '' ? undefined : line.slice(0, MESSAGE_LIMIT)
}

function isSet(flag: unknown): boolean {
  return flag !== undefined && flag !== false
}

function classify(event: ResultEvent, root: string, file: string): Omit<TestCase, 'file' | 'name'> {
  const { data } = event
  if (event.type === 'test:pass') {
    if (isSet(data.skip)) return { outcome: 'skip' }
    return { outcome: isSet(data.todo) ? 'todo' : 'pass' }
  }
  if (isSet(data.todo)) return { outcome: 'todo' }
  const error = (event.data.details.error ?? {}) as FailureDetail
  if (error.failureType === 'cancelledByParent') return { outcome: 'cancelled' }
  const cause = typeof error.cause === 'object' && error.cause !== null ? error.cause : undefined
  // Un archivo que no carga llega como un test de primer nivel con la ruta tal como se le paso a
  // node y una causa de texto ('test failed'), no un error.
  if (data.nesting === 0 && cause === undefined && relative(resolve(root, data.name), resolve(root, file)) === '') return { outcome: 'fail', failure: 'load' }
  const failure: FailureKind = error.failureType === 'testTimeoutFailure' ? 'timeout' : cause?.code === 'ERR_ASSERTION' ? 'assertion' : 'error'
  const message = firstLine(cause?.message)
  return { outcome: 'fail', failure, ...(message === undefined ? {} : { message }) }
}

/**
 * Convierte los eventos en casos. Node reporta los hijos antes que su suite, asi que cada caso
 * espera en `pending` hasta que llega el evento de primer nivel que lo contiene.
 */
export function createCollector(root: string): { push(event: TestEvent): TestCase[] } {
  const pending = new Map<string, Pending[]>()
  return {
    push(event) {
      if (event.type !== 'test:pass' && event.type !== 'test:fail') return []
      const { file: absolute, nesting, name } = event.data
      if (absolute === undefined) return []
      const file = relative(root, absolute).split(sep).join('/')
      const queue = pending.get(file) ?? []
      pending.set(file, queue)

      const children = queue.filter((each) => each.level === nesting + 1)
      for (const child of children) {
        child.testCase.name = `${name} > ${child.testCase.name}`
        child.level = nesting
      }
      const isSuite = event.data.details.type === 'suite'
      const result = classify(event, root, absolute)
      const summarizes = children.length > 0 || isSuite
      const failsByItself =
        event.type === 'test:fail' && result.outcome === 'fail' && (event.data.details.error as FailureDetail | undefined)?.failureType !== 'subtestsFailed'
      if (!summarizes || failsByItself) {
        // Node nombra el fallo de carga con la ruta que recibio, con `\` en Windows: se nombra con la del repo.
        const caseName = result.failure === 'load' ? file : name
        queue.push({ testCase: { file, name: caseName, ...(summarizes ? { ...result, failure: 'error' } : result) }, level: nesting })
      }

      if (nesting !== 0) return []
      const done = queue.filter((each) => each.level === 0)
      pending.set(
        file,
        queue.filter((each) => each.level !== 0),
      )
      return done.map((each) => each.testCase)
    },
  }
}

export default async function* testResultsReporter(source: AsyncIterable<TestEvent>): AsyncGenerator<string> {
  const collector = createCollector(process.cwd())
  for await (const event of source) {
    for (const testCase of collector.push(event)) yield `${JSON.stringify(testCase)}\n`
  }
  yield `${DONE_LINE}\n`
}
