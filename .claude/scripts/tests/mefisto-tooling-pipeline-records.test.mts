// Lo que el pipeline interno de tooling deja escrito: status, entradas del historial, lectura del
// issue y las listas de rutas de sus gates.

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import { isPathInMefistoScope } from '../../../src/internal/scripts/lib/mefisto-scope.mts'
import {
  AUTO_COMMIT_PATHS,
  WRITER_CHANGE_PATHS,
  abortErrorText,
  completedHistoryLine,
  failedHistoryLine,
  parseToolingIssue,
  pipelineCompletedHistoryLine,
  pipelineFailedHistoryLine,
  renderPipelineStatus,
  renderToolingStatus,
} from '../../../src/internal/scripts/lib/mefisto-tooling-records.mts'
import type { HistoryInput } from '../../../src/internal/scripts/lib/mefisto-tooling-records.mts'

const METRICS = '{"runtime":"guion","model":"m","status":"success"}'

const HISTORY: HistoryInput = {
  issue: '662',
  title: 'titulo con "comillas" adentro',
  variant: '',
  runtime: 'guion',
  harnessVersion: '0.25.0',
  harnessSha: 'abc1234',
  started: '20260816-101010',
  finished: '2026-08-16T10:20:00',
  writer: { duration: '600', result: 'passed', metrics: METRICS },
  reviewer: { duration: '', result: 'pending', metrics: '' },
}

describe('entradas de pipeline-history.jsonl', () => {
  for (const [name, line, state] of [
    ['completada', completedHistoryLine({ ...HISTORY, pr: 'https://example.test/pr/1' }), 'completed'],
    ['abortada', failedHistoryLine({ ...HISTORY, stage: '1-writer', error: abortErrorText('fallo de prueba') }), 'failed'],
  ] as const) {
    test(`${name}: JSON valido de una linea con version y commit del harness como texto`, () => {
      assert.ok(line.endsWith('}\n'))
      assert.equal(line.split('\n').length, 2)
      const entry = JSON.parse(line) as Record<string, unknown>
      assert.equal(entry.harness_version, '0.25.0')
      assert.equal(entry.harness_sha, 'abc1234')
      assert.equal(entry.issue, '662')
      assert.equal(entry.state, state)
      assert.equal(entry.title, 'titulo con "comillas" adentro')
      assert.equal(entry.pipeline, 'mefisto-tooling')
      assert.equal(entry.runtime, 'guion')
      assert.equal(entry.variant, null)
    })
    test(`${name}: sin version ni commit quedan null JSON, no la cadena "null"`, () => {
      const degraded =
        state === 'completed'
          ? completedHistoryLine({ ...HISTORY, harnessVersion: '', harnessSha: '', pr: '' })
          : failedHistoryLine({ ...HISTORY, harnessVersion: '', harnessSha: '', stage: 'setup', error: '' })
      const entry = JSON.parse(degraded) as Record<string, unknown>
      assert.ok('harness_version' in entry && 'harness_sha' in entry)
      assert.equal(entry.harness_version, null)
      assert.equal(entry.harness_sha, null)
    })
  }

  test('orden de claves de una corrida completada', () => {
    const entry = JSON.parse(completedHistoryLine({ ...HISTORY, variant: 'exp-a', pr: '' })) as Record<string, unknown>
    assert.deepEqual(Object.keys(entry), ['issue', 'title', 'pipeline', 'variant', 'runtime', 'harness_version', 'harness_sha', 'started', 'finished', 'state', 'agents', 'pr'])
    assert.equal(entry.variant, 'exp-a')
    assert.equal(entry.pr, null)
    assert.deepEqual(entry.agents, {
      writer: { duration: 600, metrics: JSON.parse(METRICS), runtime: 'guion' },
      reviewer: { duration: null, metrics: null, runtime: null },
    })
  })

  test('orden de claves de una corrida abortada, con la etapa y el error', () => {
    const entry = JSON.parse(failedHistoryLine({ ...HISTORY, stage: '2-reviewer', error: abortErrorText('dos\nlineas') })) as Record<string, unknown>
    assert.deepEqual(Object.keys(entry), ['issue', 'title', 'pipeline', 'variant', 'runtime', 'harness_version', 'harness_sha', 'started', 'finished', 'state', 'stage', 'agents', 'error'])
    assert.equal(entry.stage, '2-reviewer')
    assert.equal(entry.error, 'dos lineas ')
  })

  test('metricas que no son JSON degradan agents a solo la duracion', () => {
    const entry = JSON.parse(completedHistoryLine({ ...HISTORY, writer: { duration: '5', result: 'passed', metrics: '{roto' }, pr: '' })) as Record<string, unknown>
    assert.deepEqual(entry.agents, { writer: { duration: 5 }, reviewer: { duration: null } })
  })
})

describe('texto del error', () => {
  test('vuelve espacios los saltos, con el espacio final, y deja las comillas para la codificacion JSON', () => {
    assert.equal(abortErrorText('dijo "no"\nadios'), 'dijo "no" adios ')
  })
})

describe('textos con barras, comillas y saltos (rutas de Windows)', () => {
  const RAW = 'C:\\Users\\ana\\log "x".log\nsegunda linea\ttab'
  const ERROR = abortErrorText(`fallo en ${RAW}`)

  test('status: titulo y last_error quedan como JSON valido y se leen tal cual', () => {
    const status = JSON.parse(
      renderToolingStatus({
        issue: '42',
        title: RAW,
        variant: '',
        runtime: 'guion',
        started: 't',
        stage: '1-writer',
        state: 'failed',
        updated: 'u',
        worktree: 'C:\\wt',
        log: 'C:\\logs\\p.log',
        writer: { duration: '3', result: 'failed', metrics: '' },
        reviewer: { duration: '', result: 'pending', metrics: '' },
        pr: '',
        error: ERROR,
      }),
    ) as Record<string, unknown>
    assert.equal(status.title, RAW)
    assert.equal(status.last_error, `fallo en ${RAW.replace('\n', ' ')} `)
    assert.equal(status.worktree, 'C:\\wt')
  })

  test('historial: titulo y error quedan como JSON valido en una sola linea', () => {
    const failed = failedHistoryLine({ ...HISTORY, title: RAW, stage: '1-writer', error: ERROR })
    const completed = completedHistoryLine({ ...HISTORY, title: RAW, pr: 'https://example.test/pr/1' })
    for (const line of [failed, completed]) {
      assert.equal(line.split('\n').length, 2)
      assert.equal((JSON.parse(line) as Record<string, unknown>).title, RAW)
    }
    assert.equal((JSON.parse(failed) as Record<string, unknown>).error, `fallo en ${RAW.replace('\n', ' ')} `)
  })
})

describe('status de la corrida', () => {
  const status = renderToolingStatus({
    issue: '42',
    title: 'Titulo "citado"',
    variant: 'exp-a',
    runtime: 'guion',
    started: '20260816-101010',
    stage: '1-writer',
    state: 'running',
    updated: '2026-08-16T10:11:00',
    worktree: '/tmp/wt',
    log: '/tmp/log.log',
    writer: { duration: '', result: 'running', metrics: '' },
    reviewer: { duration: '30', result: 'pending', metrics: '' },
    pr: '',
    error: '',
  })

  test('mismo texto y orden de claves que el bash', () => {
    assert.equal(
      status,
      `{
  "issue": "42",
  "title": "Titulo \\"citado\\"",
  "pipeline": "mefisto-tooling",
  "variant": "exp-a",
  "runtime": "guion",
  "started": "20260816-101010",
  "stage": "1-writer",
  "state": "running",
  "updated": "2026-08-16T10:11:00",
  "worktree": "/tmp/wt",
  "log": "/tmp/log.log",
  "agents": {
    "writer":   {"duration": null, "result": "running"},
    "reviewer": {"duration": 30, "result": "pending"}
  },
  "pr": null,
  "last_error": null
}
`,
    )
  })

  test('sin issue el campo dice "null" como texto; sin variante ni runtime, null', () => {
    const parsed = JSON.parse(
      renderToolingStatus({
        issue: '',
        title: '',
        variant: '',
        runtime: '',
        started: 't',
        stage: 'setup',
        state: 'failed',
        updated: 'u',
        worktree: '',
        log: 'l',
        writer: { duration: '', result: 'pending', metrics: '' },
        reviewer: { duration: '', result: 'pending', metrics: '' },
        pr: '',
        error: abortErrorText('Falta el numero de issue'),
      }),
    ) as Record<string, unknown>
    assert.equal(parsed.issue, 'null')
    assert.equal(parsed.variant, null)
    assert.equal(parsed.runtime, null)
    assert.equal(parsed.last_error, 'Falta el numero de issue ')
  })
})

describe('lectura del issue', () => {
  test('titulo y cuerpo decodificados; sin cierre:manual el PR cierra el issue', () => {
    const issue = parseToolingIssue(JSON.stringify({ body: 'linea "1"\nlinea 2\n', labels: [{ name: 'tipo:tooling' }], number: 7, state: 'OPEN', title: 'Usar "comillas"' }))
    assert.deepEqual(issue, { state: 'OPEN', title: 'Usar "comillas"', body: 'linea "1"\nlinea 2', manualClose: false, labels: ['tipo:tooling'] })
  })
  test('las labels se leen por nombre; sin labels la lista queda vacia', () => {
    assert.deepEqual(parseToolingIssue('{"labels":[{"name":"tipo:refactor"},{"name":"estado:listo"},{"id":3}],"state":"OPEN","title":"t","body":"b"}').labels, [
      'tipo:refactor',
      'estado:listo',
    ])
    assert.deepEqual(parseToolingIssue('{"state":"OPEN","title":"t","body":"b"}').labels, [])
  })
  test('con el label cierre:manual el PR solo lo referencia', () => {
    assert.equal(parseToolingIssue('{"labels":[{"name":"cierre:manual"}],"state":"OPEN","title":"t","body":"b"}').manualClose, true)
  })
  test('cuerpo null se lee como None, igual que el print de Python', () => {
    assert.equal(parseToolingIssue('{"body":null,"state":"OPEN","title":"t"}').body, 'None')
  })
  test('una respuesta que no es JSON da estado UNKNOWN', () => {
    const issue = parseToolingIssue('no es json')
    assert.equal(issue.state, 'UNKNOWN')
    assert.equal(issue.title, null)
  })
  test('sin campo title se recorta del texto crudo', () => {
    assert.equal(parseToolingIssue('{"state":"OPEN"} "title":"crudo"').title, 'crudo')
  })
})

describe('rutas de los gates', () => {
  test('el commit de seguridad y la deteccion de cambios cubren changelog.d/ (el fragmento llega al PR)', () => {
    assert.ok(AUTO_COMMIT_PATHS.includes('changelog.d/'))
    assert.ok(WRITER_CHANGE_PATHS.includes('changelog.d/'))
  })
  test('src/published/, src/runtime/ y dist/ estan en las dos listas', () => {
    for (const path of ['src/published/', 'src/runtime/', 'dist/']) {
      assert.ok(AUTO_COMMIT_PATHS.includes(path), path)
      assert.ok(WRITER_CHANGE_PATHS.includes(path), path)
    }
  })
  test('toda ruta de las listas cae en el scope de Mefisto', () => {
    for (const path of new Set([...AUTO_COMMIT_PATHS, ...WRITER_CHANGE_PATHS])) {
      assert.ok(isPathInMefistoScope(path.endsWith('/') ? `${path}x` : path), path)
    }
  })
})

describe('status e historial de cualquier pipeline interno (MEF-ADR-0059)', () => {
  const agents = [
    ['test-writer', { duration: '120', result: 'passed', metrics: METRICS }],
    ['implementer', { duration: '', result: 'running', metrics: '' }],
    ['reviewer', { duration: '', result: 'pending', metrics: '' }],
  ] as const

  test('el status lleva el nombre del pipeline y un agente por stage, alineados', () => {
    const status = renderPipelineStatus({
      pipeline: 'mefisto-tdd',
      issue: '7',
      title: 't',
      variant: '',
      runtime: 'guion',
      started: '20261206-101010',
      stage: '2-implementer',
      state: 'running',
      updated: '2026-12-06T10:11:00',
      worktree: '/tmp/wt',
      log: '/tmp/log.log',
      agents,
      pr: '',
      error: '',
    })
    assert.match(status, /^ {2}"pipeline": "mefisto-tdd",$/m)
    assert.ok(
      status.includes(`  "agents": {
    "test-writer": {"duration": 120, "result": "passed"},
    "implementer": {"duration": null, "result": "running"},
    "reviewer":    {"duration": null, "result": "pending"}
  },`),
      status,
    )
    assert.equal((JSON.parse(status) as { stage: string }).stage, '2-implementer')
  })

  test('el status de tooling es el generico con writer y reviewer', () => {
    const input = {
      issue: '42',
      title: 'x',
      variant: '',
      runtime: 'guion',
      started: 's',
      stage: '1-writer',
      state: 'running',
      updated: 'u',
      worktree: '/w',
      log: '/l',
      writer: { duration: '', result: 'running', metrics: '' },
      reviewer: { duration: '30', result: 'pending', metrics: '' },
      pr: '',
      error: '',
    }
    const { writer, reviewer, ...rest } = input
    assert.equal(
      renderToolingStatus(input),
      renderPipelineStatus({ ...rest, pipeline: 'mefisto-tooling', agents: [['writer', writer], ['reviewer', reviewer]] }),
    )
  })

  test('el historial lleva el pipeline y los agentes en orden de stage', () => {
    const { writer: _writer, reviewer: _reviewer, ...head } = HISTORY
    const completed = JSON.parse(pipelineCompletedHistoryLine({ ...head, pipeline: 'mefisto-tdd', agents, pr: '' })) as Record<string, unknown>
    assert.equal(completed.pipeline, 'mefisto-tdd')
    assert.deepEqual(Object.keys(completed.agents as object), ['test-writer', 'implementer', 'reviewer'])
    const failed = JSON.parse(
      pipelineFailedHistoryLine({ ...head, pipeline: 'mefisto-tdd', agents, stage: '2-implementer', error: 'e ' }),
    ) as Record<string, unknown>
    assert.equal(failed.state, 'failed')
    assert.equal(failed.stage, '2-implementer')
  })

  test('el historial de tooling es el generico con writer y reviewer', () => {
    const { writer, reviewer, ...head } = HISTORY
    const agentsOf = [['writer', writer], ['reviewer', reviewer]] as const
    assert.equal(
      completedHistoryLine({ ...HISTORY, pr: 'u' }),
      pipelineCompletedHistoryLine({ ...head, pipeline: 'mefisto-tooling', agents: agentsOf, pr: 'u' }),
    )
  })
})
