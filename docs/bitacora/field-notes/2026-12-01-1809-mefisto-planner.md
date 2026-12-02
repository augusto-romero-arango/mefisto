---
fecha: 2026-12-01
hora: 18:09
sesion: mefisto-planner
tema: Refinamiento de #2631 (MEF-ADR-0058) con prueba de concepto contra oMLX y analisis de modelos locales MLX
---

## Contexto
Refinamiento de #2631 (proveedores alternos de modelo por stage con fallback al default), creado en la sesion de exploracion anterior. Quedaba abierta la decision del CA-4: si la caida a mitad de stage reanuda la sesion en Anthropic o reinicia el stage. En medio, el mantenedor pidio analizar que modelos locales MLX sirven para los flujos en su maquina.

## Descubrimientos
- Maquina: MacBook Pro M5 Max con 128 GB y GPU de 40 nucleos. `iogpu.wired_limit_mb` ya esta en 114688 (112 GiB). oMLX sirve `mlx-community/Qwen3.8-27B-8bit` con endpoint Anthropic `/v1/messages` en `localhost:8000`, con API key.
- Prueba de concepto (Claude Code 2.1.334 + `--settings`):
  - ping en frio: 34 s;
  - una sesion en Qwen con `tool_use` deja 2 bloques de thinking sin firma, y al reanudarla con `--resume --model sonnet` (sin settings) funciona y conserva el contexto;
  - `CLAUDE_CODE_EFFORT_LEVEL=xhigh` funciona con Qwen;
  - un modelo inexistente falla en 8 s;
  - un servidor caido falla tras 186 s de backoff.
- En esos fallos el JSON trae `is_error: true` con `subtype: "success"`.
- La API key se escribio desde el portapapeles (`pbpaste`) a `~/.claude/settings.omlx.json` con permisos 600, sin pasar por el contexto del agente: es un patron reutilizable para credenciales.
- Modelos locales:
  - Qwen3.8-27B (Apache 2.0, 28 GB en 8-bit) es el writer local por defecto.
  - Qwen3.8-Flash-Next cabe en 4-bit (~99-106 GB, oQ4-mtp). El fabricante lo pone mejor en tareas agenticas (DeepSWE +16.5, JobBench +22.3) y en decode se estima unas 3-4 veces mas rapido, pero el Artificial Analysis Index favorece al 27B (52 contra 40). Su licencia es qwen-community-1.0 (uso interno permitido), es un "preview" y deja ~30 GiB para todo lo demas.
  - GLM-5.3-Flash (204 GB) y DeepSeek V4-Flash no caben.

## Decisiones
- #2631, CA-4: la caida a mitad de stage reanuda la sesion en el default.
- Timeout de la sonda: 180 s por defecto (`MEFISTO_PROVIDER_PROBE_SECONDS`), elegido por el usuario. Senal de fallo: `is_error`.
- #2631 pasa a `estado:listo`.
- Uso local recomendado: Qwen3.8-27B en los stages writer; Flash-Next solo como experimento A/B con `--variant` y la maquina dedicada; reviewers, planner e investigadores siguen en Anthropic.

## Descartado
- Reiniciar el stage en la caida a mitad: la reanudacion funciono.
- Timeouts de 60 s (no alcanza la carga en frio de modelos grandes) y de 120 s (eleccion del usuario).
- Flash-Next OptiQ-2bit: lee del SSD a ~3.8 tok/s.
- Flash-Next como modelo local por defecto.

## Preguntas abiertas
- #2633 (borrador) todavia no tiene el timeout de 180 s ni la senal `is_error`: hay que agregarlos al refinarlo.
- El usuario reporto que `next-order` falla; aqui los dos modos terminan con exit 0. Falta su salida y saber que comando corrio (`/mefisto-next-order` o `/mefisto:next-order` en un consumidor).
- No se pudo leer la version instalada de oMLX: Flash-Next oQ4-mtp exige oMLX >= 0.7.

## Referencias
Issues: #2631 refinado y en estado:listo. Siguiente a refinar: #2632. Field note de la exploracion: PR #2636.
