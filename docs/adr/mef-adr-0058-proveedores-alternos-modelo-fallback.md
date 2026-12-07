# MEF-ADR-0058: Proveedores alternos de modelo por stage, con fallback al default

- **Fecha**: 2026-12-01
- **Estado**: aceptado
- **Aplica a**: ambos lados de MEF-ADR-0019 (publicado e interno): como un stage de un pipeline de Mefisto -- del propio plugin o de un proyecto consumidor -- puede correr contra un proveedor de modelo distinto del default del runtime, a demanda y por stage, con la garantia de que si ese proveedor o modelo no esta disponible el stage corre con el default. El mecanismo vive en el nucleo comun `src/runtime/` (MEF-ADR-0053), no en un pipeline concreto. Cross-referencia MEF-ADR-0049 (runtime/proveedor/modelo; se enmienda la seccion 4), MEF-ADR-0051 (taxonomia de fallos y hold; se enmienda la seccion 1), MEF-ADR-0050 (neutralidad de runtime), MEF-ADR-0025 (custodia de secretos) y MEF-ADR-0019.

**Issues bloqueados por este ADR**: #2632 (implementacion).

## Contexto

El mantenedor tiene varios modelos locales instalados (p. ej. Qwen) y quiere que Mefisto **y el consumidor** asignen, a demanda y **por stage**, un modelo de otro proveedor -- p. ej. `writer` en un modelo local y `reviewer` en Opus --, con una garantia: si el proveedor o el modelo no estan disponibles, el stage corre con el default de Anthropic.

Claude Code puede apuntar a otro proveedor con `ANTHROPIC_BASE_URL` mas una credencial, o en una sola invocacion con `--settings <archivo>`, cuyo bloque `env` las trae [1][2]. Hoy eso no encaja con Mefisto por tres razones:

- **MEF-ADR-0049 separa runtime, proveedor y modelo, pero el proveedor es implicito** (el login del runtime): `--models agente=modelo` solo cambia el modelo, no el endpoint.
- **El entorno se hereda hasta el proceso del agente** (el lanzador desacoplado, `detachedEnv` de `scripts/lib/launcher.mts`, solo retira `MEFISTO_UI` y `HERDR_*`). Exportar `ANTHROPIC_BASE_URL` manda la corrida **entera** a un proveedor, no un stage, y los alias `haiku`/`sonnet`/`opus` de la tabla por defecto fallan ahi.
- **MEF-ADR-0051 trata `PROVIDER_UNAVAILABLE` con reintento corto y hold de hasta 6 h**: correcto para Anthropic, que no tiene alternativa, e incorrecto para un proveedor alterno que si la tiene -- el default.

Anthropic no da soporte a enrutar Claude Code a modelos no-Claude mediante un gateway [3]. Este ADR lo registra como **riesgo aceptado** (Consecuencias): es opt-in del usuario y siempre hay fallback.

### Evidencia (prueba de concepto, 2026-12-01, issue #2631)

Claude Code 2.1.334 contra oMLX (`omlx-server`, endpoint Anthropic `/v1/messages` en `localhost:8000`) con `mlx-community/Qwen3.8-27B-8bit`, en una MacBook Pro M5 Max de 128 GB. El proveedor se paso solo como `--settings <ruta>`; la key nunca paso por el agente.

| Caso | Resultado | Tiempo |
|---|---|---|
| Ping con `--settings` + `--model Qwen3.8-27B-8bit` (carga en frio) | exito | 34 s |
| Sesion en Qwen con `tool_use` (Read) -> 2 bloques de thinking **sin firma** | exito | -- |
| `--resume` de esa sesion con `--model sonnet`, sin `--settings` | exito: `claude-sonnet-5-5` uso el contexto previo | -- |
| `CLAUDE_CODE_EFFORT_LEVEL=xhigh` con Qwen | exito | 41 s |
| Modelo inexistente en el proveedor | `is_error: true`, `api_error_status: 404` | 8 s |
| Servidor caido (`ECONNREFUSED`) | `is_error: true` tras el backoff del CLI, `api_error_status: null` (el adaptador lo clasifica `api_error`) | 186 s |

Conclusiones que sostienen las decisiones 4 y 5: reanudar en Anthropic una sesion iniciada en otro proveedor funciona (los bloques de thinking sin firma no la rompen); el effort no requiere neutralizarse para Qwen via oMLX; y Claude Code reporta `subtype: "success"` incluso en estos fallos, asi que la senal fiable es `is_error: true`.

### Alcance

Fija como se declara, se asigna, se sondea y se abandona un proveedor alterno por stage, y como interactua con la taxonomia de fallos de MEF-ADR-0051. No fija la implementacion (issue #2632) ni elige proveedores concretos: la lista de proveedores es de cada usuario.

### Que queda fuera de este ADR

- **La clasificacion de fallos del adaptador** (`error.kind`, `runtime-claude.mts`): no cambia. Lo que cambia es el trato que el pipeline da a dos de esas clases cuando el stage corre en proveedor alterno (decision 5).
- **Elegir un proveedor para toda la corrida o para el runtime entero**: el alcance es el stage; el default del runtime sigue siendo el que administra el runtime (MEF-ADR-0049 decision 1).

## Decision

### 1. Un proveedor con nombre se declara en `.mefisto/models.json` y apunta a un settings del runtime

El mapping local de MEF-ADR-0049 gana una seccion por runtime: `<runtime>.providers.<nombre>.settings = <ruta a un settings del runtime>`.

- **Mefisto nunca abre ese archivo.** El adaptador del runtime lo pasa tal cual -- Claude Code lo recibe como `--settings <ruta>` [1] --, de modo que `ANTHROPIC_BASE_URL`, la credencial y cualquier otra variable del proveedor viajan solo dentro de ese archivo. La custodia de credenciales sigue en el runtime (MEF-ADR-0049 decision 1; MEF-ADR-0025): ni el harness ni un agente las leen.
- Los nombres de proveedor viven **solo** en el mapping local (estado de maquina, ignorado por git). La fuente neutral sigue sin nombrar proveedores ni modelos (MEF-ADR-0049 decision 1).
- El valor `--settings` sobrescribe las mismas claves de los `settings.json` del usuario para esa sesion [1], y el `env` de un settings gana sobre una variable exportada en el shell [2]: un proveedor declarado manda sobre un `ANTHROPIC_BASE_URL` heredado del entorno.

### 2. La asignacion es `proveedor/modelo`

La forma ya anticipada por el placeholder `<provider/model>` de `src/runtime/contract/models.example.json`. Vale en `--models` (a demanda) y en `profiles` y `agents` de `models.json` (persistente).

- El **proveedor** es el texto anterior a la primera `/`; el resto es el modelo tal como lo conoce ese proveedor (`omlx/mlx-community/Qwen3.8-27B-8bit` -> proveedor `omlx`, modelo `mlx-community/Qwen3.8-27B-8bit`).
- Un modelo **sin `/`** va al proveedor por defecto del runtime, como hoy.
- Un id del proveedor por defecto que contenga `/` (p. ej. el ARN de un *application inference profile* de Bedrock [4]) se lee como `proveedor/modelo` y, sin ese proveedor declarado, cae al default con aviso (decision 6) en vez de llegar al runtime (Consecuencias negativas).

### 3. El default de fallback es lo que el stage usaria sin la asignacion alterna

El fallback se resuelve con la misma precedencia de MEF-ADR-0049 seccion 4 **omitiendo las entradas con prefijo de proveedor**: mapping local sin prefijo -> tabla `defaultModel` del adaptador -> herencia del modelo activo. No es un modelo fijo ni configurable aparte: es el que el stage habria usado si nadie hubiera pedido el proveedor alterno.

### 4. Sonda previa: un ping confirma disponibilidad antes del stage

Antes de lanzar un stage con proveedor alterno, el nucleo hace un ping corto **via el runtime**, con las mismas flags de proveedor, modelo y effort que usara el stage. Si el ping falla o vence el timeout, el stage arranca directamente con el default (decision 3).

- **Senal de fallo**: `is_error: true` en el resultado del runtime. Claude Code reporta `subtype: "success"` incluso en estos fallos, asi que `subtype` no sirve (evidencia: modelo inexistente -> `is_error: true`, `api_error_status: 404`, 8 s; servidor caido -> `is_error: true`, `api_error_status: null`, 186 s).
- **Timeout por defecto: 180 s**, configurable con `MEFISTO_PROVIDER_PROBE_SECONDS`. Queda por debajo del backoff de un servidor caido (186 s medidos) y por encima de la carga en frio de un modelo grande (34 s medidos con Qwen3.8-27B-8bit).
- La sonda **no** pasa por el hold ni el reintento de MEF-ADR-0051: un proveedor que no responde no espera, cae.
- Effort/thinking con modelos no-Claude: si un proveedor los rechaza, su settings puede neutralizarlos (el `env` de settings gana sobre el entorno del proceso [2]); si aun asi falla, la sonda lo detecta y cae al default. La prueba de concepto no necesito neutralizarlos con Qwen via oMLX.

### 5. Caida a mitad de stage: se reanuda la misma sesion en el default

En un stage que corre en proveedor alterno, un fallo de API del proveedor -- `PROVIDER_UNAVAILABLE` (5xx) o `API_ERROR_CLIENT` (4xx y errores de conexion sin status, como `ECONNREFUSED`) -- **no entra al reintento corto ni al hold de MEF-ADR-0051**: el pipeline **reanuda la misma sesion** (`--resume`) con el modelo default de la decision 3 y **sin** la configuracion del proveedor alterno.

- Respaldado por la prueba de concepto: `--resume` de una sesion iniciada en Qwen con `--model sonnet` y sin `--settings` funciono y uso el contexto previo; los bloques de thinking sin firma no la rompen.
- `STREAM_CUT`, `TIMEOUT` y las senales (`SIGNAL_MID_FLIGHT`, `SIGNAL_POST_SUCCESS`) **conservan su trato de MEF-ADR-0051**: causa desconocida o parada externa, no un proveedor que dice no estar disponible. `RATE_LIMIT` tampoco cambia: el adaptador solo lo emite ante un `rate_limit_event` de la ventana de uso de la cuenta (`runtime-claude.mts`), y un 429 del proveedor alterno sin ese evento llega como `api_error`, es decir `API_ERROR_CLIENT`, que si entra en esta decision.
- **No cambia la clasificacion del adaptador**: `ECONNREFUSED` sigue llegando como `api_error`; el cambio es solo el trato del pipeline cuando el stage esta en proveedor alterno.
- Tras la caida el stage corre en el proveedor por defecto, asi que desde ahi rige MEF-ADR-0051 sin excepcion. Si la sesion no se puede reanudar (sin `session_id` o runtime sin `supportsResume`), degrada como los casos (a) y (b) de MEF-ADR-0051 decision 4: el stage corre desde cero con el default.

### 6. Proveedor no declarado o mal configurado: cae al default con aviso, nunca aborta

Una asignacion cuyo proveedor no esta en `providers`, cuya `settings` no es una ruta legible o cuyo ping falla por configuracion, produce el fallback de la decision 3 con un aviso. Una asignacion alterna que no se puede honrar nunca aborta la corrida: es una preferencia, no un requisito.

### 7. Cada caida deja rastro en `events.log`

Cada fallback -- de sonda, de proveedor no declarado o de caida a mitad -- escribe una linea:

```
FALLBACK: <stage> <proveedor/modelo> -> <default> (<motivo>)
```

en `events.log`, para que quede visible que el stage no corrio donde se pidio.

### 8. El mecanismo vive en el nucleo comun

La resolucion `proveedor/modelo`, la sonda y el reintento en el default viven en `src/runtime/` (MEF-ADR-0053), consumidos igual por los pipelines internos y los publicados (MEF-ADR-0019). El adaptador de un runtime sin la capacidad de apuntar a otro proveedor por invocacion ignora `providers`: toda asignacion alterna cae al default con aviso (decision 6), sin romper (default seguro de MEF-ADR-0050).

## Alternativas consideradas

### Alt a: exportar `ANTHROPIC_BASE_URL` antes de lanzar el pipeline

**Descartada**: el entorno se hereda a todos los procesos de la corrida, asi que no hay granularidad por stage, y los alias `haiku`/`sonnet`/`opus` fallan en el proveedor alterno. Tampoco hay fallback: un proveedor caido tumba la corrida entera.

### Alt b: dejar el proveedor alterno bajo el hold de MEF-ADR-0051

**Descartada**: el hold espera hasta 6 h a un proveedor que, por definicion, tiene un default al cual caer. Esperar no ayuda a nadie aqui; la sesion reanudada en el default (decision 5) es mas barata y conserva el contexto.

### Alt c: Mefisto lee las credenciales del proveedor y construye el endpoint

**Descartada**: contradice MEF-ADR-0049 decision 1 y MEF-ADR-0025. Pasar la ruta de un settings que Mefisto nunca abre deja la custodia donde ya esta.

### Alt d: sin sonda, caer solo cuando el stage falla

**Descartada**: un servidor caido tarda 186 s en rendirse (backoff del CLI) antes de poder caer, y un modelo inexistente fallaria igual tras montar el stage. La sonda cuesta un ping y evita arrancar un stage condenado.

## Consecuencias

### Positivas

- **Un stage puede usar un modelo local o de otro proveedor sin arriesgar la corrida**: las tres vias de fallo (sonda, configuracion, caida a mitad) terminan en el default.
- **Cero secretos nuevos en el harness**: la credencial vive en un settings que solo el runtime abre.
- **El contexto no se pierde en una caida a mitad**: la sesion continua en el default en vez de repetir el stage.
- **Visibilidad**: cada caida deja su linea `FALLBACK:` en `events.log`.

### Negativas

- **Riesgo aceptado: Anthropic no da soporte a enrutar Claude Code a modelos no-Claude via gateway** [3]. Un proveedor alterno puede romperse con una actualizacion del CLI sin que Anthropic lo atienda; se acepta porque es opt-in del usuario y siempre hay fallback.
- **La sonda cuesta 180 s por stage cuando el proveedor esta caido**, aunque rechace la conexion: el CLI agota su backoff (186 s medidos con `ECONNREFUSED`) despues de que vence la sonda. Con el proveedor arriba, el ping paga ademas la carga en frio del modelo (34 s medidos).
- **Un id del proveedor por defecto con `/` deja de ser asignable desde `--models` o `models.json`** (decision 2): los alias de la tabla por defecto del adaptador no la llevan, pero el ARN de un *application inference profile* de Bedrock si [4]. Quien lo use puede mapear un alias a ese ARN en la configuracion del propio runtime [4] y asignar el alias.
- **El modelo alterno puede hacer un trabajo peor**: el gate de revision sigue siendo el reviewer; elegir un modelo local para `writer` es decision del usuario.
- **Una sesion iniciada en otro proveedor se reanuda en Anthropic con bloques de thinking sin firma**: funciono en la prueba de concepto con un solo proveedor y un runtime (Claude Code 2.1.334); una version futura podria exigir la firma, y entonces el fallback degradaria a correr desde cero.

## Referencias

- **[1]** Claude Code Docs, "CLI reference" -- `--settings`: ruta a un JSON o JSON inline; *"Values you set here override the same keys in your `settings.json` files for this session"*. Verificado (fetch HTTP, 2026-12-01). https://code.claude.com/docs/en/cli-reference
- **[2]** Claude Code Docs, "Connect Claude Code to an LLM gateway" -- `ANTHROPIC_BASE_URL` y credencial, tambien en el bloque `env` de un settings; *"When both a shell export and a settings-file `env` block set the same variable, the settings-file value applies"*. Verificado (fetch HTTP, 2026-12-01). https://code.claude.com/docs/en/llm-gateway-connect
- **[3]** Claude Code Docs, "LLM gateway" -- *"doesn't support routing Claude Code to non-Claude models through any gateway"*. Verificado (fetch HTTP, 2026-12-01). https://code.claude.com/docs/en/llm-gateway
- **[4]** Claude Code Docs, "Claude Code on Amazon Bedrock" -- *"Using application inference profile ARN"*: `ANTHROPIC_MODEL='arn:aws:bedrock:us-east-2:your-account-id:application-inference-profile/your-model-id'`. Verificado (fetch HTTP, 2026-12-01). https://code.claude.com/docs/en/amazon-bedrock
- Ollama: https://docs.ollama.com/integrations/claude-code · oMLX: https://github.com/jundot/omlx
- MEF-ADR-0049 (runtime/proveedor/modelo): se enmienda la seccion 4; la decision 1 (custodia en el runtime) sustenta la decision 1 de este ADR.
- MEF-ADR-0051 (resiliencia): se enmienda la seccion 1; la seccion 4 (reanudacion y degradacion) sustenta la decision 5.
- MEF-ADR-0050 (neutralidad de runtime): la fuente neutral no nombra proveedores; un runtime sin la capacidad cae en el default.
- MEF-ADR-0053 (distribucion publicada) y MEF-ADR-0019 (publicado vs interno): el mecanismo vive en `src/runtime/` y sirve a ambos lados.
- MEF-ADR-0025 (custodia de secretos).
- MEF-ADR-0030 (esquema de identificacion de ADRs): fija el numero `MEF-ADR-0058` (verificado libre, `docs/adr/` llegaba a `MEF-ADR-0057`).
- Issue #2631: origen de este ADR y de la prueba de concepto. Issue #2632: implementacion.

## Control de cambios

- 2026-12-01: creacion como `aceptado` (issue #2631). Fija el proveedor con nombre declarado en `.mefisto/models.json` y pasado al runtime como `--settings` sin que Mefisto lo abra (decision 1), la asignacion `proveedor/modelo` a demanda y persistente (2), el default de fallback como lo que el stage usaria sin la asignacion alterna (3), la sonda previa con timeout de 180 s (`MEFISTO_PROVIDER_PROBE_SECONDS`) y `is_error: true` como senal (4), la reanudacion de la misma sesion en el default ante `PROVIDER_UNAVAILABLE`/`API_ERROR_CLIENT` a mitad de stage (5), el fallback con aviso ante proveedor no declarado o mal configurado (6), la linea `FALLBACK:` en `events.log` (7) y el nucleo comun `src/runtime/` (8). Registra como riesgo aceptado la falta de soporte de Anthropic para modelos no-Claude via gateway. No implementa nada: lo implementa #2632.
- 2026-12-06: enmienda por MEF-ADR-0059 decision 6 (issue #2662). Los pipelines internos resuelven el timeout de cada stage con `--timeouts <agente>=<segundos>` > `<runtime>.timeouts.agents.<agent-id>` en `.mefisto/models.json` > `MEFISTO_AGENT_TIMEOUT_SECONDS` > 1800, para que un stage en proveedor alterno lento no aborte la corrida por el timeout global. La decision 5 no cambia: un `TIMEOUT` sigue sin caer al default.
