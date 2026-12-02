---
fecha: 2026-12-01
hora: 19:48
sesion: mefisto-planner
tema: Refinamiento de #2632-#2635 (proveedores alternos de modelo con fallback) hasta estado:listo
---

## Contexto
Siguio a la sesion que refino #2631 (PR #2637). Quedaban en borrador los cuatro issues de implementacion de MEF-ADR-0058: resolucion de `proveedor/modelo`, sonda previa, pipeline interno y pipelines publicados.

## Descubrimientos
- `classify()` de `runtime-claude.mts` solo marca `provider_unavailable` ante un `is_error` con `api_error_status` 5xx. Un `ECONNREFUSED` (status null) y un 404 de modelo inexistente caen en `api_error`, que `agent-failures.mts` mapea a `API_ERROR_CLIENT` (aborta). Por eso la caida a mitad debe cubrir `API_ERROR_CLIENT` ademas de `PROVIDER_UNAVAILABLE`.
- Los 5 pipelines publicados (`tdd`, `tooling`, `iac`, `scaffold`, `pr-sync`) ya pasan por `runAgentWithPolicy` y resuelven el modelo con `resolveModel` y `.mefisto/models.json`. Solo `tdd` y `tooling` aceptan `--models`.
- Los tests internos viven en `.claude/scripts/tests/`, no en `src/internal/scripts/tests/`.
- Justo despues de cambiar un label, `next-order` puede omitir un issue sin avisar. La causa probable es el retraso de `gh issue list`, sin verificar; la segunda corrida salio bien.

## Decisiones
- #2632: el prefijo antes de la primera `/` se trata como proveedor solo si cumple `^[a-z0-9][a-z0-9-]*$`. Si no lo cumple, el modelo pasa intacto. Si lo cumple pero no esta declarado, cae al default con aviso. Asi se resolvio la contradiccion entre CA-2 y CA-4.
- #2633: sonda de 180 s (`MEFISTO_PROVIDER_PROBE_SECONDS`), con `is_error` como senal de fallo y una linea `PROBE:` en el log.
- #2634: la caida a mitad cubre 5xx, 4xx y fallo de conexion (`PROVIDER_UNAVAILABLE` y `API_ERROR_CLIENT`). No hay reintento corto ni hold; el stage reanuda la sesion en el default y el cambio es en un solo sentido.
- #2635: cubre los 5 pipelines publicados y la documentacion del consumidor.
- #2631-#2635 quedaron en `estado:listo`. #2632-#2635 conservan `bloqueado` hasta que cierre su dependencia. Orden de lanzamiento: `/mefisto-sequential 2631 2632 2633 2634 2635`.

## Descartado
- En #2633, afirmar que oMLX "mantiene el modelo en memoria": se dejo condicionado a su TTL y fijado por modelo.

## Preguntas abiertas
- El experimento A/B Qwen3.8-27B vs Flash-Next vs Anthropic con `--variant` (despues de #2634) no tiene issue.
- `--models` en `iac`, `scaffold` y `pr-sync` no tiene issue.
- El analisis de modelos MLX esta solo en la field note del PR #2637 y no en la documentacion del consumidor.
- El retraso de `next-order` tras un cambio de label no tiene borrador.
- Sugerencias sin aplicar: cerrar #2549, que parece resuelto por el port a TypeScript, y fusionar #2617 con el punto 2 de #2571.

## Referencias
Issues refinados a estado:listo: #2632, #2633, #2634, #2635 (y #2631 en la sesion anterior). Field notes previas: PR #2636 y PR #2637.
