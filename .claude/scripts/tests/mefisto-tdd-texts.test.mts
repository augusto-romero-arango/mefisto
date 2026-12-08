// Textos del pipeline interno TDD (MEF-ADR-0059), fijados byte a byte: un cambio de prompt o
// del cuerpo del PR es un cambio de doctrina y se revisa en el diff del fixture.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'

import { tddPullRequestBody, tddStage1Prompt, tddStage2Prompt, tddStage3Prompt } from '../../../src/internal/scripts/lib/mefisto-tdd-texts.mts'

const FIXTURES = join(import.meta.dirname, 'fixtures', 'mefisto-tdd-pipeline')
const fixture = (name: string): string => readFileSync(join(FIXTURES, name), 'utf8')

const ISSUE = '# Issue #42: Agregar suma\n\n## Criterios de aceptacion\n\n- suma dos enteros'
const BASE = { projectName: 'mefisto', issue: '42', issueContext: ISSUE, timeout: '1800' }
const STAGE = { seconds: '125', holdSeconds: 0, resumed: false, summary: 'resumen' }
const STAGE3 = {
  ...BASE,
  snapshot: 'b'.repeat(40),
  head: 'c'.repeat(40),
  diffStat: ' src/internal/scripts/lib/suma.mts | 3 +++',
  diffNameStatus: 'A\tsrc/internal/scripts/lib/suma.mts',
  testFiles: ['.claude/scripts/tests/suma.test.mts'],
  blockage: null,
}

const CASES: Record<string, () => string> = {
  'stage-1-test-writer.prompt.txt': () => tddStage1Prompt({ ...BASE, isRefactor: false }),
  'stage-1-test-writer-refactor.prompt.txt': () => tddStage1Prompt({ ...BASE, isRefactor: true }),
  'stage-2-implementer.prompt.txt': () =>
    tddStage2Prompt({
      ...BASE,
      redHead: 'a'.repeat(40),
      testFiles: ['.claude/scripts/tests/suma.test.mts'],
      redTests: '- .claude/scripts/tests/suma.test.mts :: suma dos enteros -- no implementado',
      preexistingRed: '',
    }),
  'stage-2-implementer-preexistentes.prompt.txt': () =>
    tddStage2Prompt({
      ...BASE,
      redHead: 'a'.repeat(40),
      testFiles: ['.claude/scripts/tests/suma.test.mts'],
      redTests: '- .claude/scripts/tests/suma.test.mts :: suma dos enteros -- no implementado',
      preexistingRed: '- .claude/scripts/tests/calculo.test.mts :: suma redondea -- no implementado',
    }),
  'stage-3-reviewer.prompt.txt': () => tddStage3Prompt(STAGE3),
  'stage-3-reviewer-bloqueo.prompt.txt': () =>
    tddStage3Prompt({
      ...STAGE3,
      blockage: {
        report: '## Bloqueo\nEl test exige un archivo que el pipeline borra al terminar.\n',
        failing: '- .claude/scripts/tests/suma.test.mts :: suma dos enteros -- esperado 3',
      },
    }),
  'pr-body.txt': () =>
    tddPullRequestBody({
      testWriter: STAGE,
      implementer: { ...STAGE, holdSeconds: 60, resumed: true },
      reviewer: STAGE,
      gates: ['- Rojo (stage 1): 1 de 1 tests en rojo (1 s)', '- Suite completa: 10 tests en verde (40 s)'],
      reviewerTests: ['.claude/scripts/tests/suma.test.mts'],
      preexisting: ['src/runtime/tests/roto.test.mts :: roto en main'],
      blockageResolved: '## Bloqueo\nEl test exigia lo imposible.\n\n## Resolucion del reviewer\n- suma.test.mts: caso (b), se corrigio el esperado.\n',
      commits: 'abc1234 test(#42): suma (fase roja)',
      metricsTable: '| tabla |',
      reference: 'Closes',
      issue: '42',
    }),
}

describe('textos del pipeline TDD contra sus fixtures', () => {
  for (const [name, render] of Object.entries(CASES)) {
    test(name, () => assert.equal(render(), fixture(name)))
  }

  test('sin avisos el cuerpo del PR no lleva secciones vacias', () => {
    const body = tddPullRequestBody({
      testWriter: STAGE,
      implementer: STAGE,
      reviewer: STAGE,
      gates: ['- Suite completa: 1 tests en verde (1 s)'],
      reviewerTests: [],
      preexisting: [],
      blockageResolved: null,
      commits: 'abc',
      metricsTable: '| t |',
      reference: 'Refs',
      issue: '7',
    })
    assert.doesNotMatch(body, /Tests modificados|Rojos preexistentes|Bloqueo del implementer/)
    assert.match(body, /Refs #7$/)
  })
})
