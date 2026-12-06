// Timeout del watchdog de cada stage de un pipeline interno (MEF-ADR-0059 decision 6):
// `--timeouts` > `timeouts.agents.<id>` de models.json > MEFISTO_AGENT_TIMEOUT_SECONDS > 1800.

import { resolveTimeout } from '../../../runtime/lib/mefisto-models.mts'
import { parseStageModels } from '../../../../scripts/lib/pipeline/stage-models.mts'

export const DEFAULT_STAGE_TIMEOUT_SECONDS = 1800

const POSITIVE_INTEGER = /^[1-9][0-9]*$/

export type StageTimeouts = ReadonlyMap<string, number>

/** Lee `agente=segundos[,agente=segundos...]`; el error es una linea lista para abortar. */
export function parseStageTimeouts(spec: string): { timeouts: StageTimeouts } | { error: string } {
  const parsed = parseStageModels(spec)
  if ('error' in parsed) return { error: parsed.error.replace('agente=modelo', 'agente=segundos') }
  const timeouts = new Map<string, number>()
  for (const [agent, value] of parsed.models) {
    if (!POSITIVE_INTEGER.test(value)) return { error: `entrada '${agent}=${value}': los segundos deben ser un entero positivo` }
    timeouts.set(agent, Number(value))
  }
  return { timeouts }
}

export interface StageTimeoutRequest {
  /** Clave del stage en `--timeouts` (`writer`, `test-writer`...). */
  key: string
  agentId: string
  overrides: StageTimeouts
  runtime: string
  mappingFile: string
  env: NodeJS.ProcessEnv
}

export type StageTimeoutSource = '--timeouts' | 'models.json' | 'MEFISTO_AGENT_TIMEOUT_SECONDS' | 'default'

export function resolveStageTimeout(request: StageTimeoutRequest): { seconds: number; source: StageTimeoutSource } | { error: string } {
  const override = request.overrides.get(request.key)
  if (override !== undefined) return { seconds: override, source: '--timeouts' }
  const mapped = resolveTimeout({ runtime: request.runtime, agentId: request.agentId, mappingFile: request.mappingFile })
  if ('error' in mapped) return mapped
  if (mapped.seconds !== null) return { seconds: mapped.seconds, source: 'models.json' }
  const fromEnv = request.env.MEFISTO_AGENT_TIMEOUT_SECONDS ?? ''
  if (fromEnv.length === 0) return { seconds: DEFAULT_STAGE_TIMEOUT_SECONDS, source: 'default' }
  if (!POSITIVE_INTEGER.test(fromEnv)) return { error: `MEFISTO_AGENT_TIMEOUT_SECONDS '${fromEnv}' debe ser un entero mayor que 0` }
  return { seconds: Number(fromEnv), source: 'MEFISTO_AGENT_TIMEOUT_SECONDS' }
}
