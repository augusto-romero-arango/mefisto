# src/internal/scripts/ -- Scripts canonicos internos de Mefisto

Layout canonico para los pipelines internos de Mefisto, en TypeScript sobre Node
(MEF-ADR-0049 decision 2, MEF-ADR-0057): sin dependencia de ninguna variable ni
CLI de Claude Code. Analogo interno a `scripts/` (publicado), pero de uso
exclusivo del propio plugin -- no lo instala ningun proyecto consumidor.

## Invocacion

Cada script se invoca desde aqui con Node, sin build ni reenvio:

```bash
node src/internal/scripts/<script>.mts <args>
```

Es la forma que emite `{{mefisto:run}}` (ver `src/internal/contract/README.md`)
y la que citan comandos, agentes, mods y documentacion. `.claude/scripts/` no
lleva copia ni shim de estos scripts: solo guarda `mefisto-scope-hook.mts`, el
hook del adaptador Claude, y los tests internos.

## Precedente: mefisto-release.mts (issue #864)

`mefisto-release.mts` fue el primer script trasladado. `mefisto-tooling-pipeline.mts`
(issue #869), `mefisto-batch-pipeline.mts` (issue #870), `mefisto-launch-pipeline.mts`
(issue #871) y `mefisto-herdr-pipeline.mts` (issue #872) lo siguieron a este mismo
layout.

## Motor de los pipelines internos

`lib/mefisto-internal-pipeline.mts` es el motor comun de los pipelines internos
(MEF-ADR-0059): argumentos, runtime, modelo, effort y timeout por stage, issue,
worktree, gates de scope, neutralidad y changelog, sync con main, PR, status,
historial y limpieza. Cada pipeline declara sus roles en orden de stage y el cuerpo
de sus stages; `mefisto-tooling-pipeline.mts` es el primero.

## Suite completa

La suite completa es `tsc` mas `node --test` con los globs de los `*.test.mts`
(comandos en `docs/desarrollo-del-plugin.md`). La corre de noche y a mano el
workflow `typescript.yml`; con la nightly roja, su job `notify` abre o comenta el
issue `nightly-rojo` con el cuerpo de `mefisto-nightly-report.mts`, que lee el
`results.tsv` que deja el reporter `lib/mefisto-nightly-reporter.mts` en cada job.
En el pipeline TDD interno es gate: corre una vez tras el sync con main, antes del
PR (seccion siguiente). El pipeline de tooling no la corre: solo acepta cambios no
ejecutables (gate docs-only tras cada stage) y sus prompts cierran con
`scripts/tests/guards.test.mts` mas los tests del diff.

## Pipeline TDD interno (MEF-ADR-0059)

`mefisto-tdd-pipeline.mts` (lo lanza `/mefisto-implement` con `mefisto-launch-pipeline.mts --tdd`)
corre sobre el mismo motor que tooling (`lib/mefisto-internal-pipeline.mts`): test-writer (rojo),
implementer (verde) y reviewer (refactor), con sus prompts en `lib/mefisto-tdd-texts.mts`. Los
agentes dejan sus senales en `.mefisto/pipeline/` del worktree: `no-red-signal.md` (refactor con
tests de caracterizacion en verde), `blockage-report.md` (el implementer no llego a verde: pasa al
test-writer en la enmienda del rojo y luego al reviewer) y
`refactor-signal.md` con `REMOVED_TESTS=<n>` (tests que retira el reviewer). Un gate que falla da
un turno correctivo al agente del stage (uno por gate, tres por corrida; los gates del stage final
tienen el suyo aparte) y, si persiste, la corrida
termina como PR draft con el label `bloqueado` y sale con codigo 3 (MEF-ADR-0060). Los gates de
scope, neutralidad, changelog y el sync con main son del motor y valen igual para `/mefisto-tooling`,
que suma los suyos (solo no ejecutable y sin cambios); un fallo terminal de agente descarta el turno
y degrada igual. Cada turno deja dos lineas en `events.log`, `[correccion] <gate>@<stage> -> <rol>` al
empezar y `[correccion] <gate>@<stage>: corregido|persiste` al re-evaluar el gate, ademas de la tabla
del PR (que una variante no publica). Las piezas de sus gates, en `lib/`:

- `mefisto-test-paths.mts`: que ruta es de test (tests, helpers y fixtures), la
  frontera de lo ejecutable entre `/mefisto-tooling` y TDD, la lista de archivos
  de la suite y el verde dirigido (tests tocados, los que alcanzan lo cambiado por imports, directos o no, y
  `scripts/tests/guards.test.mts`).
- `mefisto-test-results-reporter.mts`: reporter de `node --test` con un caso por
  test hoja y el fallo de carga de un archivo distinto del fallo de un test.
- `mefisto-test-run.mts`: corre una lista de archivos o la suite completa (con los
  limites de rendimiento de CI), re-corre archivos aislados y serializa la suite
  completa entre corridas con un lock de directorio.
- `mefisto-typecheck.mts`: `tsc` del toolchain fijado, instalado en el
  `node_modules/` del checkout principal; si no se puede instalar, el gate queda
  no disponible y nunca pasa en verde.
- `mefisto-tdd-gates.mts`: decisiones puras de rojo, verde, tests intactos,
  perdida de tests y rojos preexistentes en `origin/main`.
