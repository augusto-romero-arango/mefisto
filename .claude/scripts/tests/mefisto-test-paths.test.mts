// Rutas de test, frontera de lo ejecutable y tests relacionados con un cambio (MEF-ADR-0059).

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, before, describe, test } from 'node:test'

import {
  GUARDS_TEST,
  directedTests,
  inheritedTests,
  isExecutablePath,
  isRunnableTestFile,
  isTestFile,
  isTestPath,
  listTestFiles,
  modulesNamedIn,
  relatedTests,
} from '../../../src/internal/scripts/lib/mefisto-test-paths.mts'

describe('isTestPath: lo que el implementer no puede tocar', () => {
  for (const path of [
    'scripts/tests/guards.test.mts',
    'scripts/tests/fixtures/tooling-pipeline/runtime-guion.mts',
    '.claude/scripts/tests/mefisto-repo.test.mts',
    '.claude/scripts/tests/mefisto-tooling-pipeline-sandbox.mts',
    '.claude/scripts/tests/fixtures/mefisto-tooling-pipeline/merge.prompt.txt',
    'src/published/scripts/tests/agent-contract-kit.mts',
    'src/runtime/tests/runner-sandbox.mts',
    'src/internal/contract/fixtures/agente-valido.md',
    '.claude/mods/mefisto-divine-wager/hooks/logic.test.ts',
    'hooks/logic.test.ts',
  ]) {
    test(`${path} es de test`, () => assert.equal(isTestPath(path), true))
  }
  for (const path of [
    'src/internal/scripts/lib/mefisto-repo.mts',
    'scripts/lib/cli.mts',
    'src/runtime/lib/runtime-fake.mts',
    'docs/adr/mef-adr-0059-tdd-del-propio-plugin.md',
    'changelog.d/2662.added.md',
    'scripts/testsuite.mts',
  ]) {
    test(`${path} no es de test`, () => assert.equal(isTestPath(path), false))
  }
})

describe('isTestFile: la especificacion que el implementer nunca toca', () => {
  for (const path of ['.claude/scripts/tests/a.test.mts', 'scripts/tests/b.test.mts', 'src/runtime/tests/c.test.mts', '.claude/mods/m/hooks/logic.test.ts']) {
    test(`${path} es archivo de test`, () => assert.equal(isTestFile(path), true))
  }
  for (const path of ['.claude/scripts/tests/sandbox.mts', 'scripts/tests/fixtures/x/y.test.mts', 'src/internal/scripts/lib/a.mts', 'docs/a.md']) {
    test(`${path} no es archivo de test`, () => assert.equal(isTestFile(path), false))
  }
})

describe('isRunnableTestFile: lo que corre node --test', () => {
  test('solo *.test.mts bajo las raices de la suite', () => {
    assert.equal(isRunnableTestFile('scripts/tests/guards.test.mts'), true)
    assert.equal(isRunnableTestFile('.claude/scripts/tests/mefisto-repo.test.mts'), true)
    assert.equal(isRunnableTestFile('src/runtime/tests/mefisto-models.test.mts'), true)
    assert.equal(isRunnableTestFile('scripts/tests/field-note-sandbox.mts'), false)
    assert.equal(isRunnableTestFile('hooks/logic.test.ts'), false, 'los tests de mods corren con otro runner')
    assert.equal(isRunnableTestFile('.claude/mods/x/hooks/logic.test.mts'), false)
  })
})

describe('isExecutablePath: la frontera entre tooling y TDD', () => {
  for (const path of [
    'src/internal/scripts/mefisto-tooling-pipeline.mts',
    'scripts/tests/guards.test.mts',
    'hooks/index.tsx',
    '.claude/mods/mefisto-divine-wager/hooks/logic.ts',
    'src/internal/githooks/pre-push',
    'scripts/x.mjs',
    'scripts/x.js',
    'scripts/x.cjs',
    'scripts/x.cts',
  ]) {
    test(`${path} es ejecutable`, () => assert.equal(isExecutablePath(path), true))
  }
  for (const path of [
    'docs/adr/mef-adr-0059-tdd-del-propio-plugin.md',
    'src/internal/agents/mefisto-writer.md',
    '.claude/agents/mefisto-writer.md',
    'changelog.d/2662.added.md',
    'src/runtime/contract/models.example.json',
    '.claude-plugin/plugin.json',
    'scripts/tests/fixtures/tooling-pipeline/pr-body.txt',
    'README.md',
  ]) {
    test(`${path} no es ejecutable`, () => assert.equal(isExecutablePath(path), false))
  }
})

describe('relatedTests: tests que importan los modulos cambiados', () => {
  let root = ''
  const write = (path: string, content: string): void => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), content)
  }

  before(() => {
    root = mkdtempSync(join(tmpdir(), 'mefisto test paths '))
    write('src/internal/scripts/lib/a.mts', 'export const a = 1\n')
    write('src/internal/scripts/lib/b.mts', 'export const b = 1\n')
    write('.claude/scripts/tests/a.test.mts', "import { a } from '../../../src/internal/scripts/lib/a.mts'\n")
    write(
      '.claude/scripts/tests/ab.test.mts',
      "import {\n  a,\n} from '../../../src/internal/scripts/lib/a.mts'\nconst m = await import('../../../src/internal/scripts/lib/b.mts')\n",
    )
    write('scripts/tests/otro.test.mts', "import { x } from '../lib/x.mts'\n")
    write('scripts/tests/sandbox.mts', "import { a } from '../../src/internal/scripts/lib/a.mts'\n")
  })

  after(() => {
    rmSync(root, { recursive: true, force: true })
  })

  const all = ['.claude/scripts/tests/a.test.mts', '.claude/scripts/tests/ab.test.mts', 'scripts/tests/otro.test.mts']

  test('un modulo cambiado trae los tests que lo importan, estatico o dinamico', () => {
    assert.deepEqual(relatedTests(root, ['src/internal/scripts/lib/a.mts'], all), [
      '.claude/scripts/tests/a.test.mts',
      '.claude/scripts/tests/ab.test.mts',
    ])
    assert.deepEqual(relatedTests(root, ['src/internal/scripts/lib/b.mts'], all), ['.claude/scripts/tests/ab.test.mts'])
  })

  test('un test cambiado se incluye a si mismo; lo que no es modulo no trae nada', () => {
    assert.deepEqual(relatedTests(root, ['scripts/tests/otro.test.mts', 'docs/x.md'], all), ['scripts/tests/otro.test.mts'])
  })

  test('un helper de test que no es *.test.mts no se corre, pero si sus importadores', () => {
    write('.claude/scripts/tests/usa-sandbox.test.mts', "import { s } from '../../../scripts/tests/sandbox.mts'\n")
    const files = [...all, '.claude/scripts/tests/usa-sandbox.test.mts']
    assert.deepEqual(relatedTests(root, ['scripts/tests/sandbox.mts'], files), ['.claude/scripts/tests/usa-sandbox.test.mts'])
  })

  test('un test borrado no se intenta correr', () => {
    assert.deepEqual(relatedTests(root, ['scripts/tests/borrado.test.mts'], all), [])
  })

  test('un modulo cambiado trae tambien los tests que lo alcanzan a traves de otros modulos', () => {
    write('src/internal/scripts/lib/hoja.mts', 'export const h = 1\n')
    write('src/internal/scripts/lib/medio.mts', "import { h } from './hoja.mts'\nexport const m = h\n")
    write('src/internal/scripts/lib/ciclo.mts', "import { m } from './medio.mts'\nimport { c } from './ciclo.mts'\nexport const c = m\n")
    write('scripts/tests/lejano.test.mts', "import { c } from '../../src/internal/scripts/lib/ciclo.mts'\n")
    const files = [...all, 'scripts/tests/lejano.test.mts']
    assert.deepEqual(relatedTests(root, ['src/internal/scripts/lib/hoja.mts'], files), ['scripts/tests/lejano.test.mts'])
  })
})

describe('listTestFiles y directedTests: el verde dirigido', () => {
  let root = ''
  const write = (path: string, content = ''): void => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), content)
  }

  before(() => {
    root = mkdtempSync(join(tmpdir(), 'mefisto directed '))
    write('src/internal/scripts/lib/a.mts', 'export const a = 1\n')
    write('.claude/scripts/tests/a.test.mts', "import { a } from '../../../src/internal/scripts/lib/a.mts'\n")
    write('.claude/scripts/tests/fixtures/x/ignorado.test.mts')
    write('.claude/scripts/tests/sandbox.mts')
    write('scripts/tests/guards.test.mts')
    write('scripts/tests/otro.test.mts')
    write('src/runtime/tests/r.test.mts')
    write('src/published/scripts/tests/p.test.mts')
    write('src/internal/scripts/lib/no-es-test.test.mts')
    write('.claude/mods/m/hooks/logic.test.ts')
  })

  after(() => {
    rmSync(root, { recursive: true, force: true })
  })

  test('lista los *.test.mts de las raices de la suite, ordenados, fuera de fixtures', () => {
    assert.deepEqual(listTestFiles(root), [
      '.claude/scripts/tests/a.test.mts',
      'scripts/tests/guards.test.mts',
      'scripts/tests/otro.test.mts',
      'src/published/scripts/tests/p.test.mts',
      'src/runtime/tests/r.test.mts',
    ])
  })

  test('el verde dirigido suma los relacionados y guards, sin repetir', () => {
    assert.deepEqual(directedTests(root, ['src/internal/scripts/lib/a.mts']), ['.claude/scripts/tests/a.test.mts', GUARDS_TEST])
    assert.deepEqual(directedTests(root, [GUARDS_TEST, 'scripts/tests/otro.test.mts']), [GUARDS_TEST, 'scripts/tests/otro.test.mts'])
  })

  test('un cambio solo de docs corre guards', () => {
    assert.deepEqual(directedTests(root, ['docs/x.md']), [GUARDS_TEST])
  })
})

describe('modulesNamedIn e inheritedTests: los tests heredados de un issue', () => {
  let root = ''
  const write = (path: string, content = ''): void => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), content)
  }

  before(() => {
    root = mkdtempSync(join(tmpdir(), 'mefisto heredados '))
    write('src/internal/scripts/lib/hoja.mts', 'export const h = 1\n')
    write('src/internal/scripts/lib/medio.mts', "import { h } from './hoja.mts'\nexport const m = h\n")
    write('.claude/scripts/tests/medio.test.mts', "import { m } from '../../../src/internal/scripts/lib/medio.mts'\n")
    write('scripts/tests/ajeno.test.mts', '')
  })

  after(() => {
    rmSync(root, { recursive: true, force: true })
  })

  const ISSUE = '## Impacto en archivos\n\n- `src/internal/scripts/lib/hoja.mts` (cambia)\n- ./src/internal/scripts/lib/hoja.mts:12\n- src/internal/scripts/lib/nuevo.mts (nuevo)\n- docs/x.md\n'

  test('nombra solo las rutas ejecutables que existen, sin repetir', () => {
    assert.deepEqual(modulesNamedIn(root, ISSUE), ['src/internal/scripts/lib/hoja.mts'])
  })

  test('los tests heredados alcanzan los modulos nombrados a traves de otros modulos', () => {
    assert.deepEqual(inheritedTests(root, ISSUE), ['.claude/scripts/tests/medio.test.mts'])
    assert.deepEqual(inheritedTests(root, 'Sin rutas.'), [])
  })
})
