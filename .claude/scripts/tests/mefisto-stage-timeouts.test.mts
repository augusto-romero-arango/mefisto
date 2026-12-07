import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'

import { parseStageTimeouts, resolveStageTimeout } from '../../../src/internal/scripts/lib/mefisto-stage-timeouts.mts'

let work = ''
let mapping = ''

before(() => {
  work = mkdtempSync(join(tmpdir(), 'mefisto stage timeouts '))
  mapping = join(work, 'models.json')
  writeFileSync(mapping, '{"claude":{"timeouts":{"agents":{"mefisto-writer":3600}}}}\n')
})

after(() => {
  rmSync(work, { recursive: true, force: true })
})

describe('parseStageTimeouts', () => {
  test('vacio no fija ningun stage', () => {
    assert.deepEqual(parseStageTimeouts(''), { timeouts: new Map() })
  })

  test('agente=segundos separados por coma', () => {
    assert.deepEqual(parseStageTimeouts('writer=3600,reviewer=900'), {
      timeouts: new Map([
        ['writer', 3600],
        ['reviewer', 900],
      ]),
    })
  })

  for (const [spec, reason] of [
    ['writer', "entrada 'writer' no tiene la forma agente=segundos"],
    ['writer=0', "entrada 'writer=0': los segundos deben ser un entero positivo"],
    ['writer=1.5', "entrada 'writer=1.5': los segundos deben ser un entero positivo"],
    ['writer=diez', "entrada 'writer=diez': los segundos deben ser un entero positivo"],
    ['writer=60,writer=90', "el agente 'writer' esta repetido"],
  ]) {
    test(`'${spec}' es invalido: ${reason}`, () => {
      assert.deepEqual(parseStageTimeouts(spec as string), { error: reason })
    })
  }
})

describe('resolveStageTimeout: --timeouts > models.json > entorno > 1800', () => {
  const base = { runtime: 'claude', mappingFile: '', overrides: new Map<string, number>(), env: {} }

  test('sin nada configurado, 1800', () => {
    assert.deepEqual(resolveStageTimeout({ ...base, key: 'writer', agentId: 'mefisto-writer' }), { seconds: 1800, source: 'default' })
  })

  test('MEFISTO_AGENT_TIMEOUT_SECONDS reemplaza el default', () => {
    assert.deepEqual(
      resolveStageTimeout({ ...base, key: 'writer', agentId: 'mefisto-writer', env: { MEFISTO_AGENT_TIMEOUT_SECONDS: '600' } }),
      { seconds: 600, source: 'MEFISTO_AGENT_TIMEOUT_SECONDS' },
    )
  })

  test('models.json gana al entorno, solo para su agente', () => {
    const request = { ...base, mappingFile: mapping, env: { MEFISTO_AGENT_TIMEOUT_SECONDS: '600' } }
    assert.deepEqual(resolveStageTimeout({ ...request, key: 'writer', agentId: 'mefisto-writer' }), { seconds: 3600, source: 'models.json' })
    assert.deepEqual(resolveStageTimeout({ ...request, key: 'reviewer', agentId: 'mefisto-reviewer' }), {
      seconds: 600,
      source: 'MEFISTO_AGENT_TIMEOUT_SECONDS',
    })
  })

  test('--timeouts gana a todo, por clave de stage', () => {
    const overrides = new Map([['writer', 7200]])
    assert.deepEqual(resolveStageTimeout({ ...base, mappingFile: mapping, overrides, key: 'writer', agentId: 'mefisto-writer' }), {
      seconds: 7200,
      source: '--timeouts',
    })
  })

  test('un entorno que no es entero positivo es un error', () => {
    for (const value of ['abc', '0', '-5']) {
      assert.ok('error' in resolveStageTimeout({ ...base, key: 'writer', agentId: 'mefisto-writer', env: { MEFISTO_AGENT_TIMEOUT_SECONDS: value } }))
    }
  })

  test('un mapping roto es un error', () => {
    const broken = join(work, 'roto.json')
    writeFileSync(broken, '{')
    assert.deepEqual(resolveStageTimeout({ ...base, mappingFile: broken, key: 'writer', agentId: 'mefisto-writer' }), {
      error: `${broken}: no es JSON valido`,
    })
  })
})
