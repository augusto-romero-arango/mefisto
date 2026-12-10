# MEF-ADR-0060: Continuidad de los pipelines internos: degradar en vez de abortar

- **Fecha**: 2026-12-08
- **Estado**: aceptado
- **Aplica a**: el lado interno de MEF-ADR-0019: los pipelines `mefisto-tooling` y `mefisto-tdd`, su motor compartido (`src/internal/scripts/lib/mefisto-internal-pipeline.mts`) y el batch de `/mefisto-sequential` (`src/internal/scripts/mefisto-batch-pipeline.mts`). No cambia los pipelines publicados del consumidor. Enmienda MEF-ADR-0059 (decisiones 3 y 4) y MEF-ADR-0051 (seccion 1, solo en el lado interno). Cross-referencia MEF-ADR-0017 (parada suave del batch), MEF-ADR-0049/0050 (neutralidad de runtime) y MEF-ADR-0058 (proveedores alternos).

**Issue**: #2669 (paraguas de la implementacion, en cuatro PRs).

## Contexto

El harness existe para que el trabajo avance sin un humano al lado: una cola de `/mefisto-sequential` lanzada de noche debe llegar al final, y un pipeline que encuentra un problema debe dejar el trabajo en un estado que alguien pueda retomar. Hoy los pipelines internos hacen lo contrario: cada gate que falla termina la corrida (`abort`), la rama queda local en un worktree, el eslabon del batch se marca en error y, en modo `detener`, la cola entera se aplaza.

La evidencia del benchmark de modelos sobre el pipeline TDD interno (2026-12-08, base `v0.58.0-5eac344a`, Sonnet en test-writer e implementer, Opus en reviewer): tres de seis corridas abortaron en el stage 2, y en las tres casi todo el trabajo era correcto.

- #2653: un test existente afirmaba el comportamiento que el issue elimina; el test-writer no lo actualizo y el implementer, que no puede tocar tests, reporto el bloqueo con la implementacion completa.
- #2553: el test-writer escribio un test imposible (exigia un archivo en un worktree que el pipeline borra al terminar bien).
- #2658: el implementer modifico un helper de test compartido (`src/runtime/tests/runner-sandbox.mts`) y el gate de tests intactos aborto.

El pipeline TDD publicado ya degrada en vez de abortar ante un bloqueo: lo pasa al reviewer y, si persiste, abre el PR con el label `bloqueado` (`scripts/tdd-pipeline.mts`). El lado interno ya tiene un turno correctivo para un solo gate: la neutralidad de runtime (`runNeutralityGate` en el motor compartido). Esta decision generaliza ese patron a todos los gates internos.

## Decision

### 1. Principio: un gate que falla no termina la corrida

Todo gate de un pipeline interno que hoy aborta sigue una escalera de tres escalones:

1. **Turno correctivo** al agente responsable del stage: reanuda su sesion (mismo runner y mismo mecanismo que el turno correctivo de neutralidad) con la evidencia del gate (salida de `tsc`, tests en rojo con su mensaje, rutas fuera de scope) y vuelve a correr el gate.
2. **Escalamiento al reviewer**, cuando el gate falla antes del stage de revision y el problema es juicio sobre el trabajo (un bloqueo, un test defectuoso): el reviewer lo recibe como bloqueo heredado.
3. **Degradacion**: la corrida termina publicando el trabajo como PR draft con el label `bloqueado` (decision 5). Nunca se pierde lo hecho.

Solo abortan sin degradar los casos de la decision 6.

### 2. Presupuesto de turnos correctivos

- **Uno por gate y tres por corrida**, sumando los gates de los stages de agente. Agotado el de un gate, la corrida pasa al siguiente escalon; agotado el de la corrida, degrada directamente.
- Los gates del stage final (fragmento de changelog y suite completa) tienen cada uno su turno fuera de esos tres: atrapan errores que ningun stage anterior ve, y no deben quedarse sin turno porque los agentes gastaron el suyo.
- Cada turno correctivo usa el timeout del agente que lo corre (MEF-ADR-0059 decision 6) y su modelo; un fallo de agente durante el turno sigue la taxonomia de MEF-ADR-0051.
- Cada turno queda en `events.log` (`[correccion] <gate> <agente>`), en las metricas del stage y en una tabla del PR (gate, agente, resultado).
- El turno correctivo de neutralidad existente cuenta dentro de este presupuesto.

### 3. Trato de cada gate

| Pipeline | Gate | Escalera |
|---|---|---|
| TDD | Typecheck (cualquier stage) | turno correctivo al agente del stage; persiste: degrada |
| TDD | Rojo: todo verde, archivo que no carga, sin tests | turno correctivo al test-writer con el motivo; persiste: degrada |
| TDD | Tests intactos (stage 2) | el pipeline restaura los archivos de test ejecutables que toco el implementer al commit de la fase roja y le da un turno correctivo; los helpers y fixtures no cuentan (decision 4) |
| TDD | Verde dirigido en rojo sin reporte (stage 2) | turno correctivo al implementer con los tests en rojo; persiste: bloqueo al reviewer |
| TDD | Reporte de bloqueo del implementer con un test defectuoso | **enmienda del rojo**: el test-writer recibe el reporte y corrige su test (turno correctivo); se re-corre el verde dirigido; persiste: bloqueo al reviewer |
| TDD | Rojos solo en tests que la corrida no toco y que ya estaban en rojo tras la fase roja (stage 2) | enmienda del rojo y, si persiste, bloqueo al reviewer con el reporte que escribe el pipeline. Un rojo en un test no tocado que pasaba tras la fase roja es una regresion: turno correctivo al implementer, aunque el implementer la reporte como bloqueo; si persiste, su reporte sigue a la enmienda |
| TDD | Bloqueo heredado sin resolver, verde dirigido o perdida de tests (stage 3) | turno correctivo al reviewer; persiste: degrada |
| Tooling | Scope | el pipeline revierte las rutas fuera de la allowlist y da un turno correctivo; si el issue necesita esa ruta (registro previo, MEF-ADR-0019 seccion E): degrada |
| Tooling | Solo no ejecutable | el pipeline revierte las rutas ejecutables y da un turno correctivo; si el issue necesita codigo: degrada con la nota de retipificarlo a `tipo:feature` o `tipo:refactor` |
| Ambos | Neutralidad de runtime | antes de escanear, el pipeline regenera los adaptadores internos y `dist/` con los generadores del worktree, sin turno; una fuga que queda tiene el turno correctivo existente; persiste: degrada |
| Ambos | Fragmento de changelog | turno correctivo al agente del ultimo stage de escritura; persiste: degrada |
| TDD | Suite completa: regresion | turno correctivo al reviewer con las regresiones, sobre el worktree ya sincronizado; persiste: degrada |
| Ambos | Conflicto del sync con main sin resolver | el pipeline aborta el merge (`git merge --abort`) y degrada sin el sync; el PR lo declara |
| Ambos | Fallo de agente (MEF-ADR-0051) | reintento y espera sin cambios; si el fallo es terminal, ver decision 7 |

### 4. Helpers y fixtures de test: el implementer puede modificarlos, con auditoria

Enmienda MEF-ADR-0059 decision 3. El gate de tests intactos cubre solo los archivos de test ejecutables (`*.test.mts` bajo las raices de la suite y los `*.test.ts` de los mods). Los helpers y fixtures de test (el resto de lo que `isTestPath` reconoce) dejan de estar prohibidos para el implementer:

- El gate los lista como "helpers y fixtures modificados por el implementer".
- El prompt del reviewer los recibe con la instruccion de auditar que no debiliten ninguna asercion ni cambien lo que un test verifica; si lo hacen, los corrige.
- El PR los muestra en su propia seccion.

Los tests siguen siendo la especificacion: el implementer nunca modifica un archivo `*.test.mts`.

### 5. Degradacion: PR draft con el label `bloqueado`

- El pipeline hace commit de lo pendiente que sea confiable (el criterio de `agentWorkIsTrustworthy` de MEF-ADR-0051), empuja la rama y abre el PR con `--draft` y el label `bloqueado`.
- El cuerpo es el del pipeline (gates que pasaron, decisiones de cada stage, metricas) mas una seccion `## Bloqueo` con el gate y el stage donde se detuvo, su evidencia, los turnos correctivos usados y el reporte de bloqueo si existe.
- El historial registra el estado `blocked` (distinto de `completed` y `failed`) con el PR; el status, el visor y el mod lo muestran como bloqueado.
- En una PR, `bloqueado` significa "requiere a un humano antes de mergear". En un issue sigue significando lo que fija AGENTS.md (depende de otro issue abierto): la degradacion nunca etiqueta el issue.
- En modo variante (`--variant`) no se publica nada, como hoy: la rama queda local y el status registra `blocked`.

### 6. Lo que si aborta

Abortan sin degradar solo los casos en que continuar no es seguro o no hay trabajo que preservar:

- Precondiciones previas a crear el worktree: argumentos invalidos, issue cerrado o inexistente, falta de comando requerido, modelo o timeout mal configurado. Fallan rapido, antes de gastar.
- Estado de git que impide publicar: no se puede crear el worktree, hacer commit ni empujar la rama.
- En el batch, el sync verificado de `origin/main` tras un merge (MEF-ADR-0017): el siguiente eslabon naceria de una base desconocida.

### 7. Fallos terminales de agente (enmienda a MEF-ADR-0051, lado interno)

La taxonomia, el reintento corto y la espera de MEF-ADR-0051 no cambian. Lo que cambia es el final: un fallo terminal (`TIMEOUT`, `SIGNAL_MID_FLIGHT`, `STREAM_CUT`, o cualquier otro que agote su trato) descarta el trabajo no confiable del intento, como hoy, pero no termina la corrida en silencio:

- Si la rama tiene commits de stages anteriores, la corrida degrada (decision 5) con el fallo como motivo.
- Si no hay nada que preservar, la corrida termina como `blocked` sin PR, y el batch la trata como un eslabon bloqueado.

### 8. Batch: la cola sigue

- Un eslabon que termina `blocked` no se mergea; el batch lo registra con su PR y sigue con el siguiente issue.
- Los issues restantes que dependen del bloqueado, directa o transitivamente segun su seccion `## Dependencias`, quedan `saltado` con el motivo.
- El resumen final lista los completados, los bloqueados con su PR draft y los saltados con el issue que los bloqueo.
- Un batch cuyos eslabones terminaron todos como `completed`, `blocked` o `saltado` no deja nada a medio pipeline: sale con codigo 0 y el status registra los bloqueados. Sale distinto de 0 solo por los casos de la decision 6.
- El modo `detener` existente se conserva como opcion explicita: con el, un eslabon bloqueado aplaza los restantes. El modo por defecto es continuar.

## Alternativas consideradas

### Alt a: abortar y relanzar a mano (estado actual)

Deja al humano como el unico mecanismo de recuperacion. Se descarta: es justo lo que impide programar trabajo autonomo, y en el benchmark los abortos perdieron trabajo casi completo.

### Alt b: reintentar hasta llegar a verde

Sin tope, un agente que no entiende el problema consume tiempo y costo sin limite, y en modelos locales puede ocupar la GPU por horas. Se descarta a favor del presupuesto fijo de la decision 2.

### Alt c: PR listo para revision en vez de draft

Mas visible, pero un PR listo con label se puede mergear por descuido o por `/mefisto-merge` en lote. El draft hace explicito que falta una decision humana.

### Alt d: dejar la rama local con un reporte

No ensucia GitHub, pero el trabajo solo existe en una maquina y en un worktree que `mefisto-worktree clean` puede borrar. Se descarta.

### Alt e: mantener los helpers de test prohibidos y pedir su cambio por enmienda del rojo

Conserva el rojo como unica fuente de cambios en `tests/`, a costa de un turno extra del test-writer cada vez que el implementer necesita ajustar infraestructura compartida. Se prefiere la auditoria del reviewer (decision 4): los archivos `*.test.mts`, que son la especificacion, siguen bloqueados.

## Consecuencias

### Positivas

- `/mefisto-sequential` puede correr colas largas sin supervision: un eslabon problematico deja su PR draft y no detiene a los independientes.
- Ningun trabajo de agente se pierde por un gate: o se corrige, o queda publicado para retomarlo.
- Los gates conservan su rigor: lo que no pasa no se mergea, solo cambia que el pipeline intenta corregirlo antes y deja evidencia despues.

### Negativas

- Cada turno correctivo cuesta tiempo y tokens; el tope de tres por corrida acota el peor caso.
- Los PR draft `bloqueado` se acumulan y piden triage humano periodico.
- Permitir helpers al implementer abre un canal para debilitar tests de forma indirecta; lo mitigan el listado del gate, la auditoria del reviewer y la seccion del PR.
- El motor de los pipelines internos gana complejidad: la escalera vive en un solo lugar del motor para no duplicarla por gate.

### Fuera de alcance

- Los pipelines publicados (`scripts/tdd-pipeline.mts`, tooling, infra, scaffold) no cambian.
- El presupuesto configurable por flag o por `.mefisto/models.json` queda para despues, si los datos del benchmark lo piden.

## Referencias

- MEF-ADR-0017: parada suave del batch; el sync verificado sigue abortando.
- MEF-ADR-0019: separacion publicado/interno; esta doctrina rige solo el lado interno.
- MEF-ADR-0051: se enmienda el final de un fallo terminal de agente (decision 7).
- MEF-ADR-0059: se enmiendan el gate de tests intactos (decision 4) y el aborto de los gates (decisiones 1 a 3).
- `scripts/tdd-pipeline.mts`: el bloqueo que sigue al reviewer y el PR con label `bloqueado` del lado publicado, que esta decision toma como precedente.

## Control de cambios

- 2026-12-08: los gates del stage final tienen su turno fuera de los tres de la corrida (decision 2); un rojo nuevo en un test no tocado del stage 2 es una regresion del implementer, y el gate de neutralidad regenera adaptadores y `dist/` antes de escanear (decision 3). Motivo: en el benchmark sobre la base `v0.58.0-fb0ccb43`, #2553 gasto los tres turnos en errores de Sonnet (dos de ellos `dist/` sin regenerar) y la regresion que detecto la suite completa degrado la corrida sin turno.
- 2026-12-10: una regresion en un test no tocado es rojo para el implementer aunque la reporte como bloqueo (decision 3); si persiste, la enmienda recibe su reporte, no el del pipeline. Motivo: en el benchmark sobre la base `v0.58.0-4f531fe3`, el implementer de Qwen3.8-Flash-Next reporto como bloqueo una regresion que el mismo causo en #2553, y el pipeline la llevo a la enmienda del rojo, que no puede tocar produccion.
- 2026-12-08: creacion como `aceptado` (issue #2669). Fija el principio de degradar en vez de abortar (decision 1), el presupuesto de turnos correctivos (2), el trato de cada gate (3), los helpers y fixtures de test permitidos al implementer con auditoria (4), el PR draft `bloqueado` como ultimo recurso (5), los casos que si abortan (6), el final de los fallos terminales de agente (7) y la continuidad del batch (8).
