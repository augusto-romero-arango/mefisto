// Pipeline interno de un issue segun su label de tipo (MEF-ADR-0059 decision 2).

export type InternalPipelineName = 'mefisto-tooling' | 'mefisto-tdd'

export type InternalRoute = { kind: 'pipeline'; pipeline: InternalPipelineName } | { kind: 'skip' }

/** Etiquetas de tipo que admite cada pipeline, para mensajes y validaciones. */
export const TDD_TIPOS: readonly string[] = ['tipo:feature', 'tipo:refactor']
export const TOOLING_TIPO = 'tipo:tooling'

/** TDD gana sobre tooling: un issue con codigo nunca entra por el pipeline docs-only. */
export function resolveInternalPipeline(labels: readonly string[]): InternalRoute {
  if (labels.some((label) => TDD_TIPOS.includes(label))) return { kind: 'pipeline', pipeline: 'mefisto-tdd' }
  if (labels.includes(TOOLING_TIPO)) return { kind: 'pipeline', pipeline: 'mefisto-tooling' }
  return { kind: 'skip' }
}
