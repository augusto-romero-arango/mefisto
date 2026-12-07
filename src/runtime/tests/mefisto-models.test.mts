import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'

import {
  readModelsMapping,
  resolveFallbackModel,
  resolveModel,
  resolveProviderModel,
  resolveTimeout,
  validateModelsMapping,
} from '../lib/mefisto-models.mts'
import type { ModelRequest } from '../lib/mefisto-models.mts'
import { adapterPath } from '../lib/mefisto-runtime.mts'
import { LIB_DIR } from './runner-sandbox.mts'

const ALPHA_DEFAULT = `export function defaultModel(profile) {
  if (profile === 'fast') return 'alpha default'
  return profile === 'balanced' || profile === 'deep' ? '' : null
}
`
const NO_DEFAULT = 'export function isAvailable() { return true }\n'

let work = ''
let libs = ''
let mapping = ''

before(() => {
  work = mkdtempSync(join(tmpdir(), 'mefisto models '))
  libs = join(work, 'libs')
  mkdirSync(libs)
  writeFileSync(join(libs, 'runtime-alpha.mts'), ALPHA_DEFAULT)
  writeFileSync(join(libs, 'runtime-nodefault.mts'), NO_DEFAULT)
  mapping = join(work, 'models.json')
  writeFileSync(
    mapping,
    '{"alpha":{"profiles":{"fast":"profile model","balanced":"balanced model"},"agents":{"writer":"agent model with spaces"}}}\n',
  )
})

after(() => {
  rmSync(work, { recursive: true, force: true })
})

function file(name: string, content: string): string {
  const path = join(work, name)
  writeFileSync(path, content)
  return path
}

function alpha(request: Partial<ModelRequest>) {
  return resolveModel({ runtime: 'alpha', agentId: 'reviewer', profile: 'fast', libDir: libs, env: {}, ...request })
}

describe('precedencia', () => {
  test('override explicito, mapping por agente, mapping por perfil, default y herencia', async () => {
    assert.deepEqual(
      await alpha({ agentId: 'writer', explicitModel: 'explicit model with spaces', mappingFile: mapping }),
      { model: 'explicit model with spaces' },
    )
    assert.deepEqual(await alpha({ agentId: 'writer', mappingFile: mapping }), { model: 'agent model with spaces' })
    assert.deepEqual(await alpha({ mappingFile: mapping }), { model: 'profile model' })
    assert.deepEqual(await alpha({ profile: 'deep', mappingFile: mapping }), { model: '' })
  })

  test('una ruta omitida, inexistente o vacia equivale a no tener mapping', async () => {
    assert.deepEqual(await alpha({ mappingFile: join(work, 'inexistente.json') }), { model: 'alpha default' })
    assert.deepEqual(await alpha({}), { model: 'alpha default' })
    assert.deepEqual(await alpha({ mappingFile: file('vacio.json', '') }), { model: 'alpha default' })
    assert.deepEqual(await alpha({ mappingFile: file('mapa-vacio.json', '{}') }), { model: 'alpha default' })
    assert.deepEqual(await alpha({ mappingFile: work }), { model: 'alpha default' })
  })

  test('un adaptador sin default hereda, tambien si antes declaraba uno', async () => {
    assert.deepEqual(
      await resolveModel({ runtime: 'nodefault', agentId: 'writer', profile: 'deep', libDir: libs, env: {} }),
      { model: '' },
    )
    writeFileSync(join(libs, 'runtime-alpha.mts'), NO_DEFAULT)
    try {
      assert.deepEqual(await alpha({}), { model: '' })
    } finally {
      writeFileSync(join(libs, 'runtime-alpha.mts'), ALPHA_DEFAULT)
    }
    assert.deepEqual(await alpha({}), { model: 'alpha default' })
  })
})

describe('mapping invalido', () => {
  const invalid: [string, string, string][] = [
    ['json-invalido.json', '{', 'no es JSON valido'],
    ['dos-documentos.json', '{}\n{}\n', 'no es JSON valido'],
    ['solo-espacios.json', ' \n', 'no es JSON valido'],
    ['raiz-invalida.json', '[]', '.: se esperaba un objeto'],
    ['campo-invalido.json', '{"alpha":{"otro":{}}}', 'alpha.otro: campo desconocido'],
    ['profiles-null.json', '{"alpha":{"profiles":null}}', 'alpha.profiles: se esperaba un objeto'],
    ['modelo-invalido.json', '{"alpha":{"agents":{"writer":7}}}', 'alpha.agents.writer: se esperaba un string no vacio'],
    ['modelo-vacio.json', '{"alpha":{"profiles":{"fast":""}}}', 'alpha.profiles.fast: se esperaba un string no vacio'],
    ['perfil-invalido.json', '{"alpha":{"profiles":{"slow":"x"}}}', 'alpha.profiles.slow: perfil desconocido'],
    ['runtime-invalido.json', '{"bad-id":{}}', 'bad-id: id de runtime invalido'],
    ['runtime-no-objeto.json', '{"alpha":7}', 'alpha: se esperaba un objeto'],
  ]
  for (const [name, content, reason] of invalid) {
    test(`${name} falla como "<archivo>: ${reason}"`, async () => {
      const path = file(name, content)
      assert.deepEqual(await alpha({ agentId: 'writer', mappingFile: path }), { error: `${path}: ${reason}` })
    })
  }

  test('varios motivos se juntan con "; " en el orden del mapping', () => {
    const path = file('varios.json', '{"alpha":{"otro":1,"profiles":{"slow":"x","fast":""},"agents":{"a":null}},"B":{}}')
    assert.deepEqual(readModelsMapping(path), {
      error: `${path}: alpha.otro: campo desconocido; alpha.profiles.slow: perfil desconocido; alpha.profiles.fast: se esperaba un string no vacio; alpha.agents.a: se esperaba un string no vacio; B: id de runtime invalido`,
    })
  })

  test('un override explicito no llega a leer el mapping', async () => {
    assert.deepEqual(await alpha({ explicitModel: 'x', mappingFile: file('roto.json', '{') }), { model: 'x' })
  })
})

describe('errores de la llamada', () => {
  test('perfil fuera del vocabulario', async () => {
    assert.deepEqual(await alpha({ profile: 'unknown' }), {
      error: "profile: 'unknown' no esta en el vocabulario fast|balanced|deep",
    })
  })

  test('runtime con id invalido o sin adaptador', async () => {
    assert.deepEqual(await alpha({ runtime: 'bad-id' }), { error: "runtime invalido: 'bad-id'" })
    assert.deepEqual(await alpha({ runtime: 'missing' }), {
      error: `runtime 'missing' no tiene adaptador (${adapterPath(libs, 'missing')})`,
    })
  })

  test('un adaptador que no carga y uno que rechaza el perfil', async () => {
    writeFileSync(join(libs, 'runtime-roto.mts'), 'esto no es codigo {\n')
    assert.deepEqual(await alpha({ runtime: 'roto' }), {
      error: `runtime 'roto': no se pudo cargar el adaptador (${adapterPath(libs, 'roto')})`,
    })
    writeFileSync(join(libs, 'runtime-terco.mts'), 'export function defaultModel() { return null }\n')
    assert.deepEqual(await alpha({ runtime: 'terco' }), {
      error: "runtime_terco_default_model: no acepta el perfil 'fast'",
    })
  })
})

describe('adaptadores del repo', () => {
  test('el fake hereda o se configura, y no deriva un mapping del cwd ni del estado', async () => {
    mkdirSync(join(work, '.mefisto'), { recursive: true })
    writeFileSync(
      join(work, '.mefisto', 'models.json'),
      '{"fake":{"profiles":{"balanced":"modelo de estado prohibido"}}}',
    )
    const previous = process.cwd()
    process.chdir(work)
    try {
      assert.deepEqual(
        await resolveModel({
          runtime: 'fake',
          agentId: 'writer',
          profile: 'balanced',
          libDir: LIB_DIR,
          env: { MEFISTO_REPO_ROOT: work },
        }),
        { model: '' },
      )
    } finally {
      process.chdir(previous)
    }
    assert.deepEqual(
      await resolveModel({
        runtime: 'fake',
        agentId: 'writer',
        profile: 'balanced',
        libDir: LIB_DIR,
        env: { MEFISTO_FAKE_DEFAULT_MODEL: 'fake model with spaces' },
      }),
      { model: 'fake model with spaces' },
    )
  })

  test('Claude usa su tabla vigente', async () => {
    for (const [profile, model] of [['fast', 'haiku'], ['balanced', 'sonnet'], ['deep', 'opus']] as const) {
      assert.deepEqual(
        await resolveModel({ runtime: 'claude', agentId: 'writer', profile, libDir: LIB_DIR, env: {} }),
        { model },
      )
    }
  })
})

test('validateModelsMapping: los motivos, en orden', () => {
  const cases: [string, string[]][] = [
    ['{}', []],
    ['[]', ['.: se esperaba un objeto']],
    ['"x"', ['.: se esperaba un objeto']],
    [
      '{"alpha":{"profiles":{"fast":"a","slow":"b","deep":""},"agents":{"w":"m","x":1},"otro":{}},"Mal":{},"beta":3}',
      [
        'alpha.otro: campo desconocido',
        'alpha.profiles.slow: perfil desconocido',
        'alpha.profiles.deep: se esperaba un string no vacio',
        'alpha.agents.x: se esperaba un string no vacio',
        'Mal: id de runtime invalido',
        'beta: se esperaba un objeto',
      ],
    ],
    [
      '{"claude":{"efforts":{"agents":{"a":"thorough","b":"alto","c":3},"levels":{"quick":"low","alto":"x","light":""},"otro":1}}}',
      [
        'claude.efforts.otro: campo desconocido',
        'claude.efforts.agents.b: nivel desconocido',
        'claude.efforts.agents.c: nivel desconocido',
        'claude.efforts.levels.alto: nivel desconocido',
        'claude.efforts.levels.light: se esperaba un string no vacio',
      ],
    ],
    [
      '{"claude":{"efforts":[],"profiles":[],"agents":"x"},"otro":{"efforts":{"agents":1,"levels":null}}}',
      [
        'claude.profiles: se esperaba un objeto',
        'claude.agents: se esperaba un objeto',
        'claude.efforts: se esperaba un objeto',
        'otro.efforts.agents: se esperaba un objeto',
        'otro.efforts.levels: se esperaba un objeto',
      ],
    ],
    ['{"claude":{"profiles":{"fast":"haiku"},"agents":{"writer":"opus"},"efforts":{"agents":{"writer":"quick"},"levels":{"quick":"low"}}}}', []],
  ]
  for (const [document, reasons] of cases) assert.deepEqual(validateModelsMapping(JSON.parse(document)), reasons, document)
})

describe('proveedor/modelo', () => {
  let settings = ''
  let serial = 0
  const home = () => join(work, 'home')
  const providers = (body: string): string => file(`prov-${++serial}.json`, `{"alpha":{"providers":${body}}}`)
  const resolve = (model: string, mappingFile: string) =>
    resolveProviderModel({ runtime: 'alpha', model, mappingFile, home: home() })

  before(() => {
    mkdirSync(join(home(), 'cfg'), { recursive: true })
    settings = join(work, 'prov-settings.json')
    writeFileSync(settings, '{"env":{"SECRET":"nunca-se-lee"}}')
    writeFileSync(join(home(), 'cfg', 'omlx.json'), '{}')
  })

  test('providers no invalida el mapping, ni siquiera una entrada mal formada', () => {
    const doc = '{"alpha":{"providers":{"ok":{"settings":"/x"},"sin":{},"vacio":{"settings":""},"num":{"settings":3},"nulo":null,"str":"x"}}}'
    assert.deepEqual(validateModelsMapping(JSON.parse(doc)), [])
    assert.deepEqual(validateModelsMapping(JSON.parse('{"alpha":{"providers":7}}')), ['alpha.providers: se esperaba un objeto'])
  })

  test('directo: sin barra o con un prefijo sin forma de proveedor', () => {
    const map = providers('{}')
    const arn = 'arn:aws:bedrock:us-east-2:123:application-inference-profile/abc'
    for (const model of ['sonnet', '', arn, 'Mayus/modelo', '-x/modelo', 'a_b/modelo']) {
      assert.deepEqual(resolve(model, map), { kind: 'direct', model })
    }
  })

  test('proveedor: modelo nativo tras el primer "/" y ruta absoluta; "~/" se expande', () => {
    const map = providers(JSON.stringify({ omlx: { settings: settings }, lm: { settings: '~/cfg/omlx.json' } }))
    assert.deepEqual(resolve('omlx/Qwen3.8-27B-8bit', map), {
      kind: 'provider',
      provider: 'omlx',
      model: 'Qwen3.8-27B-8bit',
      providerConfig: settings,
    })
    assert.deepEqual(resolve('lm/mlx-community/Qwen3.8-27B-8bit', map), {
      kind: 'provider',
      provider: 'lm',
      model: 'mlx-community/Qwen3.8-27B-8bit',
      providerConfig: join(home(), 'cfg', 'omlx.json'),
    })
  })

  test('no resoluble: con motivo legible', () => {
    const map = providers(
      JSON.stringify({
        sin: {},
        vacio: { settings: '' },
        num: { settings: 3 },
        rel: { settings: 'cfg/omlx.json' },
        falta: { settings: join(work, 'no-existe.json') },
        dir: { settings: work },
      }),
    )
    const reason = (model: string): string => {
      const result = resolve(model, map)
      assert.equal(result.kind, 'unresolvable', model)
      return 'reason' in result ? result.reason : ''
    }
    assert.equal(reason('otro/m'), "proveedor 'otro' no declarado en alpha.providers")
    for (const name of ['sin', 'vacio', 'num']) assert.match(reason(`${name}/m`), /mal formado/)
    assert.match(reason('rel/m'), /no es absoluta ni empieza con '~\/'/)
    assert.match(reason('falta/m'), /no existe/)
    assert.match(reason('dir/m'), /no es un archivo/)
    assert.match(reason('rel/'), /no indica el modelo/)
    assert.deepEqual(resolve('otro/org/m', map), {
      kind: 'unresolvable',
      provider: 'otro',
      model: 'org/m',
      reason: "proveedor 'otro' no declarado en alpha.providers",
    })
  })

  test('sin mapping o con mapping roto es no resoluble, no un error', () => {
    assert.equal(resolve('omlx/m', '').kind, 'unresolvable')
    assert.equal(resolve('omlx/m', file('roto-prov.json', '{')).kind, 'unresolvable')
    assert.equal(resolveProviderModel({ runtime: 'otro', model: 'omlx/m', mappingFile: providers('{}') }).kind, 'unresolvable')
  })
})

describe('resolveFallbackModel', () => {
  test('salta los valores con prefijo de proveedor y cae al default del adaptador', async () => {
    const map = file(
      'fallback.json',
      '{"alpha":{"profiles":{"fast":"omlx/Qwen"},"agents":{"writer":"omlx/org/Qwen"}}}',
    )
    const request = { runtime: 'alpha', agentId: 'writer', profile: 'fast', libDir: libs, env: {}, mappingFile: map }
    assert.deepEqual(await resolveFallbackModel(request), { model: 'alpha default' })
    assert.deepEqual(await resolveModel(request), { model: 'omlx/org/Qwen' })
  })

  test('conserva los valores sin prefijo, en la precedencia agente -> perfil', async () => {
    const map = file(
      'fallback2.json',
      '{"alpha":{"profiles":{"fast":"perfil plano"},"agents":{"writer":"omlx/Qwen","reviewer":"agente plano"}}}',
    )
    const base = { runtime: 'alpha', profile: 'fast', libDir: libs, env: {}, mappingFile: map }
    assert.deepEqual(await resolveFallbackModel({ ...base, agentId: 'writer' }), { model: 'perfil plano' })
    assert.deepEqual(await resolveFallbackModel({ ...base, agentId: 'reviewer' }), { model: 'agente plano' })
    assert.deepEqual(await resolveFallbackModel({ ...base, agentId: 'otro', profile: 'deep' }), { model: '' })
  })

  test('un id con "/" sin forma de proveedor se conserva', async () => {
    const arn = 'arn:aws:bedrock:us-east-2:1:application-inference-profile/x'
    const map = file('fallback3.json', JSON.stringify({ alpha: { agents: { writer: arn } } }))
    assert.deepEqual(
      await resolveFallbackModel({ runtime: 'alpha', agentId: 'writer', profile: 'fast', libDir: libs, env: {}, mappingFile: map }),
      { model: arn },
    )
  })
})

describe('timeouts por agente (MEF-ADR-0059 decision 6)', () => {
  test('timeouts.agents.<id> entero positivo es un mapping valido', () => {
    assert.deepEqual(validateModelsMapping({ alpha: { timeouts: { agents: { 'mefisto-writer': 3600 } } } }), [])
  })

  const invalid: [string, unknown, string][] = [
    ['timeouts no objeto', { alpha: { timeouts: 7 } }, 'alpha.timeouts: se esperaba un objeto'],
    ['campo desconocido', { alpha: { timeouts: { stages: {} } } }, 'alpha.timeouts.stages: campo desconocido'],
    ['agents no objeto', { alpha: { timeouts: { agents: [] } } }, 'alpha.timeouts.agents: se esperaba un objeto'],
    ['cero', { alpha: { timeouts: { agents: { w: 0 } } } }, 'alpha.timeouts.agents.w: se esperaba un entero positivo de segundos'],
    ['texto', { alpha: { timeouts: { agents: { w: '60' } } } }, 'alpha.timeouts.agents.w: se esperaba un entero positivo de segundos'],
    ['decimal', { alpha: { timeouts: { agents: { w: 1.5 } } } }, 'alpha.timeouts.agents.w: se esperaba un entero positivo de segundos'],
  ]
  for (const [name, mapping, reason] of invalid) {
    test(`${name}: ${reason}`, () => {
      assert.deepEqual(validateModelsMapping(mapping as never), [reason])
    })
  }

  test('resolveTimeout devuelve los segundos del agente, o null si el mapping no lo fija', () => {
    const path = file('timeouts.json', '{"alpha":{"timeouts":{"agents":{"mefisto-writer":3600}}}}')
    assert.deepEqual(resolveTimeout({ runtime: 'alpha', agentId: 'mefisto-writer', mappingFile: path }), { seconds: 3600 })
    assert.deepEqual(resolveTimeout({ runtime: 'alpha', agentId: 'mefisto-reviewer', mappingFile: path }), { seconds: null })
    assert.deepEqual(resolveTimeout({ runtime: 'beta', agentId: 'mefisto-writer', mappingFile: path }), { seconds: null })
  })

  test('sin mapping no hay timeout; con mapping roto, el error del mapping', () => {
    assert.deepEqual(resolveTimeout({ runtime: 'alpha', agentId: 'x', mappingFile: '' }), { seconds: null })
    const broken = file('timeouts-roto.json', '{')
    assert.deepEqual(resolveTimeout({ runtime: 'alpha', agentId: 'x', mappingFile: broken }), { error: `${broken}: no es JSON valido` })
  })
})
