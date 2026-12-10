---
fecha: 2026-12-02
hora: 09:43
sesion: mefisto-planner
tema: Refinar #2646, #2648, #2600, #2650, #2651, #2549, #2550, #2553, #2571, #2572, #2576, #2579, #2581, #2589, #2591, #2652, #2653, #2654, #2656 y #2658 (variantes y fallback en mefisto-divine-wager; defectos heredados de los pipelines , de mefisto-release , de scripts publicados, de los generadores y validadores , de los gates de entrega y de las métricas)
---

## Contexto
Sesión de refinamiento de veinte borradores. #2646 y #2648 tratan el seguimiento de variantes y del fallback en el mod `mefisto-divine-wager`. #2600, #2650 y #2651 tratan los defectos heredados del bash al portar los pipelines publicados a TypeScript. #2549 trataba un defecto del batch interno y #2550 uno del generador publicado. #2553 trata un segundo lanzamiento del mismo issue que destruye la corrida viva. #2571 trata los defectos que `mefisto-release` heredó del bash. #2572 trata los de `purge-store`, `setup-github-ci` y `appinsights-query`. #2576 trata los de onboard, seed-secret y los reportes de métricas. #2579 trata los del generador interno, su validador y el gate de neutralidad. #2581 trata los de los validadores publicados. #2589 trata los huecos de los gates de scope y de changelog. #2591 trata los de las métricas de stage y el historial. #2652 trata los de `iac-pipeline` y #2653, los de `scaffold-pipeline`; #2654, los de `pr-sync`; #2656, la conciliación de los orquestadores publicados; #2658, la unificación del validador de schema.

## Descubrimientos
- #2646: además del fallo reportado hay un cruce inverso. `pickEventsFile` y `finishedFromHistory` pueden mezclar una variante con la corrida normal del mismo issue.
- #2648: el fallback llega por tres vías y solo la sonda deja `model.fallback` en `events.jsonl`. Además `runToolingAgent` pierde `fellBack` si el stage falla.
- #2600: de los 8 defectos originales, #2608 ya había corregido el 2 y la parte de las comillas del 3. El defecto 1 vive en `stage-metrics.mts`, compartido con `tdd`. El espacio final de `last_error` también está en `iac-pipeline`.
- #2650: «Worktree eliminado» tras un borrado fallido se repite en tooling, tdd, iac y scaffold. `runTestsProjects` devuelve 8 también cuando no hay proyectos de test.
- #2651: los 7 defectos de `tdd` siguen vigentes. El `finalize` de `tooling` ya concilia el status ante una salida no controlada y sirve de referencia.
- #2549: su defecto original (motivo del error perdido en un subshell) ya lo eliminó el port a TypeScript. La prueba en sandbox que lo confirmó destapó otro defecto: el batch deja su status en `running` si falla antes de arrancar, y tampoco lo concilia ante señales. Lo mismo pasa en el batch publicado.
- #2550: el port del generador publicado a TypeScript (#2580, #2619) eliminó el `stat -f || stat -c`; `fileMode` usa `statSync`.
- #2553: el port conservó el defecto, pero lo juntó en `createWorktree` (`scripts/lib/pipeline/pipeline-worktree.mts`), que usan los cinco pipelines. La retoma (`resumeWorktree`) tiene el mismo riesgo.
- #2571: casi todos los abortos de prepare posteriores al gate dejan la rama `release/vX.Y.Z` (local, y remota si ya hubo push). `MEFISTO_REPO_SLUG` no la lee ningún script: solo se exporta a procesos hijos que tampoco la leen. Los `*.adr-index.md` vacíos solo sobreviven cuando ninguno aporta filas.
- #2572: los seis defectos siguen vigentes. La salida mezclada de `appinsights-query` se parsea en siete sitios, no solo en `runQuery`. Según la referencia oficial, `--metrics` de `az monitor metrics list` es una lista separada por espacios en la que cada nombre puede llevar espacios, así que pasar las métricas en un solo argumento produce un nombre inválido.
- #2576: los once defectos siguen vigentes. Según el schema oficial (schemastore), `enabledPlugins` solo admite booleanos o arreglos, así que la cadena `"true"` es un falso OK del diagnóstico. `onboard-activate-repo` no normaliza `scriptDir/..`, a diferencia de `onboard-diagnose`. El reporte interno ya filtraba `n_instrumented > 0` pero no `(s/fecha)`.
- #2579: los cuatro defectos siguen vigentes. El validador clasifica por ruta absoluta (el generador ya ancla la relativa). El gate lee rutas entrecomilladas por `core.quotepath` y las salta en silencio; hoy no hay rutas no ASCII versionadas. Ninguna fuente actual tiene dos directivas en una línea.
- #2581: los dos defectos siguen vigentes. El del guard se reproduce con un placeholder `$__MEFISTO_GUARD__`, cuyo hallazgo cita el centinela. La nota sobre unificar módulos partía de una premisa incompleta: el lado interno sí puede importar del publicado (MEF-ADR-0019).
- #2589: los huecos siguen vigentes en los dos lados; la gemela bash ya no existe. Además, `git diff --name-only` sigue los renombres y solo lista el destino. Una prueba en el sandbox confirmó el formato `-z`: un renombre sale como `R  <destino>\0<origen>\0` y las rutas no ASCII salen sin comillas.
- #2591: su defecto 1 ya lo cubría #2600. `renderRunMetricsTable` muestra `-` para un contador `1.0` (verificado invocando la función). `agentWorkIsTrustworthy` da por confiable el trabajo cuando `git diff --quiet` falla con 128.
- #2652: los cuatro defectos de `iac-pipeline` siguen vigentes. Ya existe un lector canónico de dependencias (`canonicalDependencies`, en `scripts/lib/issue-dependencies.mts`) que `iac` no usa.
- #2653: los tres defectos de `scaffold-pipeline` siguen vigentes. El mismo pipeline ya usaba `origin/main` en sus otras comprobaciones, y los demás pipelines imprimen la ayuda en texto plano.
- #2654: los dos defectos de `pr-sync` siguen vigentes. Si se conserva el worktree de un PR fallido, su rama queda ocupada, y el siguiente `checkout -B` de ese PR falla si nadie la libera.
- #2656: el fallo temprano de #2549 no existe en el lado publicado, porque batch y parallel escriben su status después de las precondiciones. Lo que sí falta es la conciliación ante una señal. Parallel lanza a sus hijos con `detached` a propósito: Ctrl+C corta el monitoreo, no los pipelines.
- #2658: `published-schema.mts` es un superconjunto de `jsonschema-lite.mts`. Una prueba en el sandbox dio 29 de 30 instancias con los mismos motivos; la única diferencia es el formato del mensaje de tipo. `src/runtime/tests` importa el validador interno. `src/published/scripts/` no se distribuye.
- Lección: los pipelines resuelven `.mefisto/pipeline/` del repo aunque corran desde el sandbox. La prueba de concepto sobrescribió `pipeline-status-mefisto-batch.json` del checkout principal (ya borrado). Una prueba de concepto de un pipeline tiene que usar el sandbox de sus tests, no `cwd`.

## Decisiones
- #2646: la banda sigue la última corrida lanzada; se reengancha con `<issue> --variant <label>`; el identificador visible es `#N/<label>`.
- #2648: un solo issue; `fell_back` por rol en el status y el historial, marcado en el momento de la caída; aviso en la cabecera de la banda.
- #2600: se parte en estado/historial (1, 3, 4, 8) y mensajes/gate (5, 6, 7, en #2650); el stage merge no toca el track del writer.
- #2650: un helper compartido de limpieza de worktree; body nulo -> cadena vacía; en `tooling`, el exit 8 pasa con un aviso.
- #2651: se parte en estado (T1, T2, T5) y logs/gates (T3, T4, T6, T7, en #2655). En T6 el auto-commit agrega solo las carpetas que existen.
- #2549: se reorienta al status del batch interno (fallo temprano -> `failed`; `finalize` concilia), más el test del motivo. El lado publicado va en #2656.
- #2550: cerrado como completado por #2580 y #2619.
- #2553: candado `run.pid` en el worktree, comprobado con `process.kill(pid, 0)`, en la creación y en la retoma; una sola `isProcessAlive` en el módulo compartido.
- #2571: todo aborto de prepare antes de que exista el PR deshace la rama local y, si ya hubo push, también la remota. Se borran los `adr-index` vacíos. La recuperación de publish guarda las notas en `.mefisto/pipeline/release-notes-vX.Y.Z.md` y se reduce a un comando `gh`. `MEFISTO_REPO_SLUG` sale del alcance.
- #2572: un solo issue con un CA por defecto. La regla de firewall se marca antes de crearla, `--hours` se valida para todos los comandos, el parseo usa solo stdout y cada métrica va como un argumento propio.
- #2576: se parte en onboard y seed-secret (1-7) y reportes de métricas (8-11, #2657). Una celda no escalar sale `-`. Se acepta el mismo modo repetido en `onboard-migrate-directives`. Solo el booleano `true` cuenta como activación.
- #2579: un solo issue. Se traducen todas las directivas de una línea, el gate usa `ls-files -z` y un recurso ilegible hace abortar al generador.
- #2581: el contrato y el esquema de hooks deben traer exactamente un valor JSON. Se elimina `GUARD_TOKEN`. La unificación de módulos pasa al borrador #2658.
- #2589: se parte en gates de rutas cambiadas y guardas sueltas (#2659). Un solo lector compartido en el lado publicado juzga el origen y el destino de los renombres. Un `git` que falla lanza `CliError`. Solo un fragmento añadido cuenta.
- #2591: se parte en tres: métricas e historial (#2591), clasificador de cobertura (#2660) y confianza en el trabajo de un agente fallido (#2661). El historial degradado se serializa con `JSON.stringify`. Una línea que no es objeto se ignora. Un contador cuenta si su valor es entero y no negativo.
- #2652: `finalize` sigue el patrón de `tooling`, el gate usa `canonicalDependencies`, la duración de un fallo descuenta las esperas y `last_error` va sin espacio final.
- #2653: los commits del PR se listan con `origin/main..HEAD`, el kebab-case se valida sobre el nombre completo y la ayuda sale en texto plano.
- #2654: por decisión del usuario, un PR fallido conserva su worktree y su rama. El siguiente pr-sync de ese PR los limpia con `worktree prune` y buscando la rama en `worktree list`. Si los tests fallan sin nombrar ningún test, el PR falla con `failPr` y el pr-sync sigue con los demás.
- #2656: se reorienta a la conciliación. Batch queda `failed` con el issue en curso `ERROR: interrumpido`. Parallel queda `stopped`, sin tocar a los hijos.
- #2658: se unifica solo el schema en `published-schema.mts` y se borra `jsonschema-lite.mts`. El mensaje de tipo va plano para una cadena y en JSON para un arreglo. Un schema mal formado hace fallar al validador.

## Descartado
- Seguir varias variantes en paralelo; borrar el worktree de un PR fallido en pr-sync (#2654, se prefirió conservarlo); en parallel interrumpido, marcar `failed` o matar a los hijos (#2656); unificar también el frontmatter (#2658); partir #2648; dar al stage merge su propia entrada `agents.merge`; abortar ante el exit 8 en `tooling`; cerrar #2549 como completado; no escribir el status del batch hasta pasar las precondiciones; detectar la corrida viva por el status file (#2553); dejar la rama remota o reanudar desde la rama existente, convertir `MEFISTO_REPO_SLUG` en entrada, hacer `publish` reanudable (#2571); partir #2572 en dos o tres issues; mantener #2576 entero; mostrar una celda no escalar como JSON o saltar la fila (#2657).

## Preguntas abiertas
Ninguna: todos los borradores de la sesión quedaron refinados.

## Referencias
Issues refinados a estado:listo: #2646, #2648 (bloqueado por #2646), #2600, #2650, #2651, #2655, #2549, #2553, #2571, #2572, #2576, #2657, #2579, #2581, #2589, #2659, #2591, #2660, #2661, #2652, #2653, #2654, #2656, #2658.
Issues cerrados: #2550 (completado por #2580 y #2619).
Borradores creados: #2650, #2655, #2657 (los tres ya refinados), #2658, #2659, #2660, #2661 (refinados), #2651, #2652, #2653, #2654, #2656.
