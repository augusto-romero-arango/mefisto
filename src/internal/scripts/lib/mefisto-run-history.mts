// Objeto `agents` de una entrada de `pipeline-history.jsonl` de un pipeline interno: un objeto
// por stage, en orden.

import { dumpJq, get, parseJq } from '../../../../scripts/lib/jq-literals.mts'
import { JqError } from '../../../../scripts/lib/jq-values.mts'

export interface AgentRun {
  /** Segundos del stage en texto; vacio da `duration: null`. */
  duration: string
  /** JSON de `computeStageMetrics`; vacio da `metrics: null`. */
  metrics: string
}

/**
 * `agents` como JSON compacto: por cada stage su duracion, sus metricas y el runtime de esas
 * metricas promovido a la raiz. Si una duracion o unas metricas no son JSON, o las metricas no
 * son un objeto, degrada a solo `duration` por stage, con la duracion copiada tal cual.
 */
export function buildStagesHistoryJson(stages: ReadonlyArray<readonly [string, AgentRun]>): string {
  const orNull = (text: string): string => (text.length > 0 ? text : 'null')
  try {
    const entries = stages.map(([name, run]) => {
      const metrics = parseJq(orNull(run.metrics))
      return [name, { duration: parseJq(orNull(run.duration)), metrics, runtime: get(metrics, 'runtime') }] as const
    })
    return dumpJq(Object.fromEntries(entries))
  } catch (error) {
    if (!(error instanceof JqError)) throw error
  }
  return `{${stages.map(([name, run]) => `${JSON.stringify(name)}:{"duration":${orNull(run.duration)}}`).join(',')}}`
}

/** `buildStagesHistoryJson` del pipeline de tooling: writer y reviewer. */
export function buildAgentsHistoryJson(writer: AgentRun, reviewer: AgentRun): string {
  return buildStagesHistoryJson([
    ['writer', writer],
    ['reviewer', reviewer],
  ])
}
