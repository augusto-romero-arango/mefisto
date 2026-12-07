// Typecheck de los gates TDD internos (MEF-ADR-0059 decision 3): toolchain fijado en la raiz del
// repo, instalado si falta y nunca saltado en silencio.

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'

import type { CommandOptions, CommandResult } from '../../../scripts/lib/cli.mts'
import { TOOLCHAIN, toolchainInstallArgs, typecheck } from '../../../src/internal/scripts/lib/mefisto-typecheck.mts'

const REPO = join(import.meta.dirname, '..', '..', '..')

interface Call {
  command: string
  args: string[]
  options: CommandOptions
}

function installPackage(root: string, name: string, version: string): void {
  mkdirSync(join(root, 'node_modules', name), { recursive: true })
  writeFileSync(join(root, 'node_modules', name, 'package.json'), JSON.stringify({ name, version }))
}

describe('typecheck: tsc del toolchain fijado sobre el tsconfig del worktree', () => {
  let repoRoot = ''
  let worktree = ''
  let calls: Call[] = []

  beforeEach(() => {
    repoRoot = mkdtempSync(join(tmpdir(), 'mefisto typecheck '))
    worktree = join(repoRoot, '.mefisto', 'worktrees', 'w')
    mkdirSync(worktree, { recursive: true })
    calls = []
  })

  afterEach(() => {
    rmSync(repoRoot, { recursive: true, force: true })
  })

  const fakeRun =
    (handlers: { npm?: (call: Call) => CommandResult; tsc?: (call: Call) => CommandResult } = {}) =>
    (command: string, args: string[], options: CommandOptions = {}): CommandResult => {
      const call = { command, args, options }
      calls.push(call)
      if (command === 'npm') return handlers.npm?.(call) ?? { status: 0, stdout: '', stderr: '' }
      return handlers.tsc?.(call) ?? { status: 0, stdout: '', stderr: '' }
    }

  const installed = (): void => {
    installPackage(repoRoot, 'typescript', TOOLCHAIN.typescript)
    installPackage(repoRoot, join('@types', 'node'), TOOLCHAIN.typesNode)
  }

  test('con el toolchain presente corre tsc sin instalar nada', () => {
    installed()
    const result = typecheck({ repoRoot, worktree, run: fakeRun() })
    assert.deepEqual(result, { status: 'pass', output: '' })
    assert.equal(calls.length, 1)
    const [call] = calls
    assert.equal(call?.command, process.execPath)
    assert.deepEqual(call?.args, [
      join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc'),
      '-p',
      join(worktree, 'src', 'internal', 'tsconfig.json'),
      '--typeRoots',
      join(repoRoot, 'node_modules', '@types'),
    ])
    assert.equal(call?.options.cwd, worktree)
  })

  test('si falta lo instala en la raiz del repo con las versiones fijadas', () => {
    const result = typecheck({
      repoRoot,
      worktree,
      run: fakeRun({
        npm: () => {
          installed()
          return { status: 0, stdout: '', stderr: '' }
        },
      }),
    })
    assert.equal(result.status, 'pass')
    assert.equal(calls[0]?.command, 'npm')
    assert.deepEqual(calls[0]?.args, toolchainInstallArgs())
    assert.equal(calls[0]?.options.cwd, repoRoot)
  })

  test('una version distinta de la fijada se reinstala', () => {
    installPackage(repoRoot, 'typescript', '6.0.0')
    installPackage(repoRoot, join('@types', 'node'), TOOLCHAIN.typesNode)
    typecheck({
      repoRoot,
      worktree,
      run: fakeRun({
        npm: () => {
          installed()
          return { status: 0, stdout: '', stderr: '' }
        },
      }),
    })
    assert.equal(calls[0]?.command, 'npm')
  })

  test('si no puede instalarlo el gate queda no disponible y tsc no corre', () => {
    const result = typecheck({ repoRoot, worktree, run: fakeRun({ npm: () => ({ status: 1, stdout: '', stderr: 'ENOTFOUND registry' }) }) })
    assert.equal(result.status, 'unavailable')
    assert.match(result.output, /typescript@7\.0\.2/)
    assert.match(result.output, /ENOTFOUND registry/)
    assert.equal(
      calls.some((call) => call.command === process.execPath),
      false,
    )
  })

  test('npm que termina bien sin dejar el paquete tambien es no disponible', () => {
    const result = typecheck({ repoRoot, worktree, run: fakeRun() })
    assert.equal(result.status, 'unavailable')
  })

  test('los errores de tipos fallan el gate con la salida de tsc', () => {
    installed()
    const result = typecheck({
      repoRoot,
      worktree,
      run: fakeRun({ tsc: () => ({ status: 2, stdout: "x.mts(1,1): error TS2322: Type 'string' is not assignable.\n", stderr: '' }) }),
    })
    assert.equal(result.status, 'fail')
    assert.match(result.output, /TS2322/)
  })
})

describe('toolchain: una sola version fijada en el repo', () => {
  const pin = `npm ${toolchainInstallArgs().join(' ')}`

  test('docs/desarrollo-del-plugin.md fija las mismas versiones', () => {
    assert.ok(readFileSync(join(REPO, 'docs', 'desarrollo-del-plugin.md'), 'utf8').includes(pin), pin)
  })

  test('el workflow typescript.yml fija las mismas versiones', () => {
    assert.ok(readFileSync(join(REPO, '.github', 'workflows', 'typescript.yml'), 'utf8').includes(pin), pin)
  })
})
