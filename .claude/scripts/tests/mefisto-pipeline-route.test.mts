// Enrutamiento por label de los pipelines internos (MEF-ADR-0059 decision 2).

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import { resolveInternalPipeline } from '../../../src/internal/scripts/lib/mefisto-pipeline-route.mts'

describe('resolveInternalPipeline', () => {
  test('tipo:feature y tipo:refactor van al pipeline TDD', () => {
    assert.deepEqual(resolveInternalPipeline(['estado:listo', 'tipo:feature']), { kind: 'pipeline', pipeline: 'mefisto-tdd' })
    assert.deepEqual(resolveInternalPipeline(['tipo:refactor']), { kind: 'pipeline', pipeline: 'mefisto-tdd' })
  })

  test('tipo:tooling va al pipeline de tooling', () => {
    assert.deepEqual(resolveInternalPipeline(['tipo:tooling', 'estado:listo']), { kind: 'pipeline', pipeline: 'mefisto-tooling' })
  })

  test('con tipo:tooling y tipo:feature gana TDD: el codigo no entra por tooling', () => {
    assert.deepEqual(resolveInternalPipeline(['tipo:tooling', 'tipo:feature']), { kind: 'pipeline', pipeline: 'mefisto-tdd' })
  })

  test('sin label de tipo, o con uno que solo empieza igual, no hay pipeline', () => {
    assert.deepEqual(resolveInternalPipeline(['estado:listo']), { kind: 'skip' })
    assert.deepEqual(resolveInternalPipeline(['tipo:feature-experimental', 'tipo:infra']), { kind: 'skip' })
  })
})
