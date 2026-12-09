# MEF-ADR-0059: TDD del propio plugin: test-writer obligatorio para el codigo, tooling solo para lo no ejecutable

- **Fecha**: 2026-12-06
- **Estado**: aceptado
- **Aplica a**: el lado interno de MEF-ADR-0019. Fija como entra un cambio de codigo del propio Mefisto: el pipeline interno TDD (`/mefisto-implement`), su frontera con `/mefisto-tooling`, los labels que los enrutan, la Definition of Ready de los issues TDD internos y el timeout por stage de los pipelines internos. No cambia el pipeline TDD publicado (`scripts/tdd-pipeline.mts`). Cross-referencia MEF-ADR-0002 (estrategia de testing del consumidor, de donde sale la familia de agentes separada), MEF-ADR-0011 (DoR), MEF-ADR-0014 (coverage gate), MEF-ADR-0019, MEF-ADR-0049/0050 (neutralidad de runtime), MEF-ADR-0051 (fallos y hold), MEF-ADR-0055 (paridad de mods), MEF-ADR-0057 (runner y verificacion) y MEF-ADR-0058 (proveedores alternos; se enmienda).

**Issue**: #2662 (paraguas de la implementacion, en cinco PRs).

## Contexto

Mefisto exige TDD a sus consumidores -- test-writer en rojo, implementer en verde, reviewer en refactor, con gates en codigo (`redGate`, `greenGate`, `testLossGate` de `scripts/lib/pipeline/tdd-gates.mts`) -- pero su propio codigo entra por `/mefisto-tooling` (`mefisto-writer` -> `mefisto-reviewer`), donde:

- **Ningun agente escribe tests.** Ni `src/internal/agents/mefisto-writer.md` ni su prompt de stage lo piden; el writer solo corre los tests existentes que mencionen lo que toco (`lib/mefisto-tooling-texts.mts`).
- **No hay gate de tests ni de typecheck.** Los gates del pipeline interno son scope, neutralidad (que incluye `generate-internal-adapters --check`) y fragmento de changelog. `tsc` y la suite completa solo corren en `typescript.yml`, que no es check obligatorio (MEF-ADR-0057 seccion 8); `src/internal/scripts/README.md` lo dice: "No es gate de ningun stage interno".

El plugin ya tiene una suite amplia (216 archivos `*.test.mts`, 6202 tests), pero crece por disciplina del agente, no por contrato. A largo plazo la calidad de Mefisto depende de que todo cambio de comportamiento llegue con un test que primero fallo.

### Linea base de tiempo (medida el 2026-12-06)

| Medida | Valor |
|---|---|
| Stage writer de tooling (342 PRs con tabla de metricas) | p50 168 s, p90 731 s, p95 931 s; 5 por encima de 1500 s |
| Stage reviewer de tooling | p50 175 s, p90 508 s, p95 671 s; 1 por encima de 1500 s |
| Un archivo de test, en serie | p50 0,3 s, p90 3,6 s; 13 de 216 por encima de 10 s, todos e2e de pipelines o del runner (maximo 28 s) |
| Suite completa en paralelo | 51 s en local (18 cores); 2,5 a 6 min en CI Linux/macOS, 12,5 min en Windows |
| Writer en modelo local (Qwen3.8-27B-8bit via oMLX, issue #2617) | TIMEOUT a los 1856 s en el issue completo; 1315 s en 13 turnos (unos 100 s por turno) en la variante ligera |

Las corridas que vencen no generan PR, asi que la tasa real de timeouts no esta en la muestra de 342.

## Decision

### 1. Frontera: el codigo entra por TDD; `/mefisto-tooling` queda para lo no ejecutable

- **TDD** (`/mefisto-implement`): todo cambio que toque codigo ejecutable -- `*.mts`, `*.ts`, `*.tsx`, `*.mjs`, `*.js` (scripts, librerias, runtime, hooks, logica de mods y los propios tests) y los hooks de git sin extension de `src/internal/githooks/`.
- **Tooling** (`/mefisto-tooling`): lo no ejecutable -- `.md` (docs, ADRs, bitacora, agentes, comandos y Skills, fuente y salida generada), fragmentos de changelog y JSON de configuracion o contrato.
- La frontera se hace cumplir **en codigo**: el pipeline de tooling aborta tras cualquier stage cuyo diff toque una ruta ejecutable, con un mensaje que remite a `/mefisto-implement`. No basta con el label ni con el prompt.

### 2. Labels: `tipo:feature` y `tipo:refactor`; `tipo:tooling` para lo no ejecutable

Paridad con el consumidor (MEF-ADR-0007, MEF-ADR-0011):

- `tipo:feature`: cambio de comportamiento. El rojo es obligatorio.
- `tipo:refactor`: cambio de estructura sin cambio de comportamiento. El test-writer puede dejar tests de caracterizacion en verde declarandolo con la senal `pipeline-state/no-red-signal.md` (MEF-ADR-0017), y rige el gate de perdida de tests.
- `tipo:tooling`: lo no ejecutable (decision 1).

`/mefisto-sequential` (`mefisto-batch-pipeline.mts`) despacha por label al pipeline que corresponde, como `resolveFromLabels` del lado publicado.

### 3. Pipeline interno TDD

```
worktree -> 1 mefisto-test-writer (rojo) -> 2 mefisto-implementer (verde) -> 3 mefisto-reviewer (refactor)
-> sync con main -> suite completa -> changelog -> PR
```

| Stage | Agente | Gates en codigo |
|---|---|---|
| 1 | `mefisto-test-writer` | scope y neutralidad (los de tooling) · **typecheck** · **rojo**: los archivos de test que el stage toco, corridos con un reporter por test, tienen al menos un test que falla por asercion o por stub, no por fallo de carga del archivo. Con `tipo:refactor` y la senal `no-red`, todo verde es valido · **aviso de preexistentes**: los tests existentes que cubren el cambio y quedaron en rojo sin que el test-writer los tocara se listan para el implementer (no aborta). Typecheck y rojo dan un turno correctivo al test-writer (MEF-ADR-0060) |
| 2 | `mefisto-implementer` | scope y neutralidad · **tests intactos**: ningun archivo de test cambia entre el commit de la fase roja y HEAD; si cambio, el pipeline lo restaura. Los helpers y fixtures de test pueden cambiar y se listan para el reviewer (MEF-ADR-0060 decision 4) · typecheck · **verde dirigido**. En rojo sin reporte, turno correctivo al implementer; tambien cuando el rojo esta en un test que la corrida no toco pero que pasaba tras la fase roja: es una regresion del implementer. Un reporte de bloqueo, o rojos solo en archivos de test que la corrida no toco y que ya estaban en rojo tras la fase roja (el pipeline escribe entonces el reporte), pasan primero al test-writer (**enmienda del rojo**) y, si siguen, al reviewer |
| 3 | `mefisto-reviewer` | scope y neutralidad · typecheck · verde dirigido · **perdida de tests**: el numero de tests de los archivos del issue no baja salvo los declarados. Los tests que el reviewer modifique se listan en el PR. Cada gate da un turno correctivo al reviewer; si persiste, incluido un bloqueo heredado sin resolver, la corrida termina como PR draft `bloqueado` (MEF-ADR-0060). En verde, el reporte y su resolucion van al PR |
| final | -- | tras el sync con main: **suite completa** (`tsc` y `node --test` con los globs de MEF-ADR-0057 seccion 8) |

- **Verde dirigido**: los archivos de test que tocaron los stages, los que alcanzan los modulos cambiados por imports relativos, directos o a traves de otros modulos, y `scripts/tests/guards.test.mts`.
- **Suite completa**: si falla, los archivos rojos se re-corren aislados una vez (descarta contencion y flakiness), y los que siguen rojos se corren sobre `origin/main`. Rojo tambien en `main` es preexistente: aviso en el PR. Rojo solo en la rama es regresion: turno correctivo al reviewer y, si persiste, PR draft `bloqueado` (MEF-ADR-0060). Corre con los mismos limites de rendimiento que la CI (`MEFISTO_ASSETS_PERF_LIMIT`, `MEFISTO_NEUTRALITY_PERF_LIMIT`), y un lock en `.mefisto/` la serializa entre corridas simultaneas.
- **Tests intactos** es un gate en codigo, a diferencia del consumidor, donde la prohibicion de tocar tests vive solo en el prompt del implementer. Desde MEF-ADR-0060 restaura en vez de abortar y cubre solo los archivos de test; los helpers y fixtures quedan a la auditoria del reviewer.
- **Typecheck**: con el toolchain fijado en `docs/desarrollo-del-plugin.md` (`typescript`, `@types/node`), instalado en el `node_modules/` del checkout principal, ancestro de `.mefisto/worktrees/`. Si no puede provisionarse, el gate falla; nunca se salta en silencio.

### 4. Reglas de los agentes

- **`mefisto-test-writer`**: escribe tests en las carpetas `tests/` de cada lado (`docs/desarrollo-del-plugin.md`, "Convenciones"). En codigo de produccion solo deja stubs con la firma tipada que lanzan un error de "no implementado", para que el typecheck pase y el rojo venga de los tests. No implementa. Revisa los tests existentes que alcanzan los modulos que nombra el issue, que el pipeline le lista en el mensaje de la corrida, y actualiza los que afirman el comportamiento que el issue cambia o retira: el implementer no puede tocarlos. En la enmienda del rojo (MEF-ADR-0060) recibe el bloqueo del implementer y corrige solo tests, helpers y fixtures.
- **`mefisto-implementer`**: los tests son la especificacion. Nunca agrega, modifica ni elimina archivos de test; puede ajustar helpers y fixtures sin cambiar lo que un test verifica (MEF-ADR-0060 decision 4). Si tras cinco intentos enfocados no llega a verde, o diagnostica un test mal planteado, termina el resto y escribe un reporte de bloqueo en vez de forzar el cambio; un test preexistente que sigue en rojo porque afirma lo que el issue cambia va al reporte sin gastar los intentos.
- **`mefisto-reviewer`** (el existente, con prompt de stage TDD): refactor con los tests en verde antes, durante y despues; solo toca tests en las excepciones tasadas del reviewer publicado (`agents/reviewer.md`). Con un bloqueo heredado lo resuelve primero: corrige la produccion, o modifica o retira el test bloqueado solo si (a) afirma el comportamiento que el issue cambia o retira, (b) exige algo imposible por una decision explicita del issue o de un ADR, o (c) tiene un error propio independiente de la implementacion; preserva su intencion, no debilita asercion alguna y registra cada caso en el reporte.
- **Ningun agente corre la suite completa.** El test-writer corre solo sus archivos nuevos; el implementer, los archivos de test del issue en cada iteracion; el reviewer, los dirigidos una vez al cerrar.

### 5. Definition of Ready de un issue TDD interno

`/mefisto-implement` valida, antes de lanzar:

1. `estado:listo` y exactamente un `tipo:feature` o `tipo:refactor`.
2. `## Criterios de aceptacion` (prefijo, tolera tildes) con criterios verificables por un test.
3. `## Impacto en archivos` con los modulos de produccion afectados.
4. Ninguna linea que empiece por `## Preguntas abiertas`.
5. Sin label `bloqueado`, o con sus dependencias cerradas.

No exige `dom:` ni `## Modelo de eventos`: el repo de Mefisto no tiene dominios.

### 6. Modelos por stage, modelos locales y timeout por stage

- Los tres stages aceptan modelo por stage como el tooling (MEF-ADR-0058): a demanda con `--models test-writer=...,implementer=...,reviewer=...` y persistente en `.mefisto/models.json`, con la misma sonda, el mismo fallback al default y la misma linea `FALLBACK:` en `events.log`.
- Los gates objetivos (rojo, verde, tests intactos) verifican mecanicamente lo que produce un modelo mas barato o local en los stages 1 y 2. El stage 3 es juicio sin oraculo; el default del reviewer no cambia. Nada de esto cambia defaults: es opt-in.
- **Timeout por stage** (enmienda a MEF-ADR-0058): hoy `MEFISTO_AGENT_TIMEOUT_SECONDS` es uno para todos los agentes, y un `TIMEOUT` no cae al default (MEF-ADR-0058 decision 5, que lo deja con el trato de MEF-ADR-0051): un stage en modelo local que vence aborta la corrida. Los pipelines internos resuelven el timeout por stage con esta precedencia: `--timeouts <agente>=<segundos>,...` > `<runtime>.timeouts.agents.<agent-id>` en `.mefisto/models.json` > `MEFISTO_AGENT_TIMEOUT_SECONDS` > 1800. Rige para tooling y TDD.

### 7. Presupuesto de tiempo

- Los gates corren en el orquestador, fuera del watchdog de cada agente: suman tiempo de pared (entre 1,5 y 3 min en el peor caso con la linea base de arriba) pero no provocan timeouts de agente.
- `tsc` (TypeScript 7) tarda 0,22 s en tibio sobre los 397 archivos del tsconfig interno (medido el 2026-12-06): el typecheck corre en cada stage sin pesar en el presupuesto.
- Partir el writer en test-writer + implementer da a cada mitad su propio timeout; el costo es un agente mas por corrida (unos 3 min de p50 con el default).
- La duracion de cada gate se registra en las metricas del stage y en la tabla del PR. Criterio de exito, medido por modelo (default y alterno por separado): p95 de cada stage TDD por debajo de 1200 s y no mas casos por encima de 1500 s que la linea base de tooling.

### 8. Paridad de observacion

El pipeline TDD interno se ve igual que el tooling en el visor (`mefisto-stream-watch.mts`), el status, el historial y el mod `mefisto-divine-wager`, con sus stages propios y el rol `tester` de la mascota, como el mod publicado `fausto-blood-pact` (MEF-ADR-0055 decision 11).

## Alternativas consideradas

### Alt a: agregar un stage de tests al pipeline de tooling

Un solo pipeline con un stage opcional de tests. Se descarta: el rojo deja de ser obligatorio en cuanto el stage es opcional, y los cambios de documentacion pagarian gates que no les aplican.

### Alt b: dejar la prohibicion de tocar tests solo en el prompt, como el consumidor

Mas simple. Se descarta: en el propio plugin el diff de rutas de test es barato de verificar, y un implementer que ajusta un test para pasar invalida el rojo sin dejar rastro.

### Alt c: suite completa en cada gate verde

Maxima red de seguridad. Se descarta por tiempo: tres corridas de la suite por pipeline frente a una, sin ganar deteccion, porque el verde dirigido cubre lo que el issue toco y la suite final cubre el resto.

### Alt d: cobertura desde la primera version

El equivalente de MEF-ADR-0014 con `node --experimental-test-coverage` sobre los archivos cambiados. Se pospone a un issue posterior: primero se asienta el ciclo rojo-verde-refactor y su presupuesto de tiempo.

## Consecuencias

### Positivas

- Todo cambio de comportamiento del plugin llega con un test que primero fallo, y el pipeline lo verifica en codigo.
- `tsc` y la suite completa pasan a ser gate de cada PR de codigo, no solo de la nightly.
- La frontera tooling/TDD es mecanica: no depende de que el planner acierte el label.
- Los modelos locales tienen mas margen (timeout propio por stage y un stage partido en dos).

### Negativas

- Un agente mas por corrida y entre 1,5 y 3 min de gates: el pipeline de codigo es mas lento que el tooling actual.
- Cambios mixtos (codigo + docs) van enteros por TDD.
- El typecheck depende de instalar el toolchain fijado una vez por maquina.

### Fuera de alcance

- Smoke-test writer: el plugin no tiene un entorno desplegado contra el que correrlos.
- Gate de cobertura (Alt d).

## Referencias

- MEF-ADR-0002, MEF-ADR-0011, MEF-ADR-0014, MEF-ADR-0017, MEF-ADR-0019, MEF-ADR-0049, MEF-ADR-0050, MEF-ADR-0051, MEF-ADR-0055, MEF-ADR-0057.
- MEF-ADR-0058: se enmienda con el timeout por stage (decision 6).
- MEF-ADR-0030: fija el numero `MEF-ADR-0059` (verificado libre, `docs/adr/` llegaba a `MEF-ADR-0058`).
- Node.js, *Test runner* (`node:test`, reporters personalizados y eventos `test:pass`/`test:fail`): https://nodejs.org/api/test.html
- Issue #2662.

## Control de cambios

- 2026-12-08: el verde dirigido recorre los imports transitivos, y un rojo en un test que la corrida no toco solo es preexistente si ya estaba en rojo tras la fase roja; si no, es una regresion y el turno correctivo va al implementer (decision 3). El test-writer recibe la lista de tests existentes que alcanzan los modulos que nombra el issue (decision 4). Motivo: en el benchmark sobre la base `v0.58.0-fb0ccb43`, la regresion que el implementer causo en #2553 (`scaffold-pipeline.test.mts`, que alcanza el modulo cambiado a traves de otro) solo aparecio en la suite completa, cuyo turno es del reviewer; y en cuatro corridas el test-writer no actualizo un test heredado que contradecia el issue.
- 2026-12-08: enmienda por MEF-ADR-0060 (issue #2669). Ningun gate del pipeline aborta la corrida: typecheck, rojo, verde dirigido, perdida de tests y suite completa dan un turno correctivo al agente del stage y, si persiste, escalan o degradan a PR draft `bloqueado` (decision 3). Tests intactos restaura los archivos de test que toco el implementer y deja pasar helpers y fixtures, que audita el reviewer; el bloqueo del stage 2 pasa primero por la enmienda del rojo del test-writer (decisiones 3 y 4).
- 2026-12-08: el bloqueo del implementer pasa al reviewer en vez de abortar (decisiones 3 y 4), como en el pipeline TDD publicado: aviso de tests preexistentes en rojo tras el stage 1, reporte que escribe el pipeline cuando solo quedan rojos preexistentes, casos tasados para que el reviewer modifique o retire un test bloqueado, y aborto sin PR si el bloqueo persiste. El test-writer actualiza los tests existentes que el issue vuelve obsoletos. Motivo: en el benchmark de modelos sobre este pipeline, dos de seis corridas abortaron en el stage 2 por un test obsoleto o mal planteado que el implementer no podia tocar y nadie mas veia.
- 2026-12-06: creacion como `aceptado` (issue #2662). Fija la frontera tooling/TDD hecha cumplir en codigo (decision 1), los labels `tipo:feature`/`tipo:refactor` (2), el pipeline interno TDD con gates de rojo, tests intactos, verde dirigido, perdida de tests y suite completa final (3), las reglas de los agentes (4), la DoR de issues TDD internos (5), modelos por stage y timeout por stage como enmienda a MEF-ADR-0058 (6), el presupuesto de tiempo con su linea base (7) y la paridad de observacion (8).
