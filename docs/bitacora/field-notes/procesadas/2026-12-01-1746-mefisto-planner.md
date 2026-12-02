---
fecha: 2026-12-01
hora: 17:46
sesion: mefisto-planner
tema: Proveedores alternos de modelo (p. ej. modelos locales) por stage con fallback a Anthropic
---

## Contexto
El mantenedor tiene modelos locales (Qwen como ejemplo, pueden ser varios) y quiere que Mefisto y el consumidor asignen a demanda, por stage, un modelo de otro proveedor, con caida al default de Anthropic si no esta disponible.

## Descubrimientos
- Claude Code cambia de endpoint con `ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN`, y por invocacion con `--settings <archivo>`, cuyo `env` gana sobre el entorno del proceso.
- Mefisto ya hereda el entorno hasta `claude -p` (`detachedEnv` solo quita `MEFISTO_UI`/`HERDR_*`). Exportar el endpoint manda la corrida entera a ese proveedor, y los alias `haiku/sonnet/opus` fallan ahi.
- Los dos lados lanzan con el mismo runner neutral (`src/runtime/mefisto-run-agent.mts`), asi que la resolucion y la sonda se implementan una sola vez en el nucleo.
- `models.example.json` ya anticipa el placeholder `<provider/model>`.
- MEF-ADR-0051 manda `PROVIDER_UNAVAILABLE` a un hold de hasta 6h, que no aplica cuando hay un default al cual caer.
- Anthropic no da soporte a modelos no-Claude via gateway.

## Decisiones
- Vocabulario: un **proveedor con nombre** en `.mefisto/models.json` (`<runtime>.providers.<nombre>.settings` = ruta a un settings del runtime). Mefisto nunca lee ese archivo (custodia de credenciales de MEF-ADR-0049).
- Asignacion `proveedor/modelo` en `--models` y en `profiles`/`agents` del mapping.
- Fallback: sonda previa via runtime con timeout, mas caida a mitad del stage sin hold. El default es el modelo que el stage usaria sin la asignacion alterna. Un proveedor no declarado o mal configurado cae al default con aviso.
- Desglose en 5 issues: ADR -> nucleo (resolucion) -> nucleo (sonda) -> interno -> publicado (interno primero).

## Descartado
- Declarar el proveedor como URL + variable de token: Mefisto pasaria a manejar credenciales.
- URL inline en `--models`.
- Cambiar de proveedor solo para la corrida completa o solo para la sesion interactiva.
- Clasificar el fallo sin sonda previa: detecta lento por el backoff del CLI.

## Preguntas abiertas
- La caida a mitad, ¿puede reanudar en Anthropic una sesion iniciada en otro proveedor (firmas de thinking), o reinicia el stage? Se cierra con una prueba de concepto al refinar #2631; requiere el servidor local corriendo, y en esta sesion no habia Ollama ni LM Studio activos.

## Referencias
Issues creados: #2631, #2632, #2633, #2634, #2635
