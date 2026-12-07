---
description: "Lanza el pipeline INTERNO TDD (test-writer, implementer, reviewer) para un issue de codigo del repo de Mefisto."
model: "haiku"
argument-hint: "<numero-de-issue> [--models 'agente=modelo[,agente=modelo...]'] [--timeouts 'agente=segundos[,agente=segundos...]'] [--variant <label>]"
---
<!-- GENERADO por src/internal/scripts/generate-internal-adapters.mts desde src/internal/commands/mefisto-implement.md. No editar a mano. -->

Lanza el pipeline INTERNO TDD para un issue de codigo del repo de Mefisto (MEF-ADR-0059). Comunicate en **espanol**.

**Alcance**: este skill solo opera dentro del repo del propio plugin Mefisto y es la via de todo cambio a codigo ejecutable del plugin (`.mts`, `.ts`, `.tsx`, `.mjs`, `.js`, hooks de git), tests incluidos. Los cambios solo de documentacion siguen por `/mefisto-tooling`.

## Entrada

El numero de issue esta en: $ARGUMENTS

Si `$ARGUMENTS` esta vacio, responde: `Uso: /mefisto-implement <numero-de-issue> [--models 'agente=modelo[,agente=modelo...]'] [--timeouts 'agente=segundos[,agente=segundos...]'] [--variant <label>]`

Los flags opcionales son los de `/mefisto-tooling`, con las claves de agente del pipeline TDD: `test-writer` (Stage 1), `implementer` (Stage 2 y la etapa de merge) y `reviewer` (Stage 3).

- `--models 'agente=modelo[,...]'`: modelo de un stage puntual; el valor puede ser `proveedor/modelo` (MEF-ADR-0058), con la misma sonda previa y caida al default que en `/mefisto-tooling`. La forma del mapping local esta en `src/runtime/contract/models.example.json`.
- `--timeouts 'agente=segundos[,...]'`: watchdog de un stage puntual (MEF-ADR-0059 decision 6), por encima de `<runtime>.timeouts.agents.<agent-id>` en `.mefisto/models.json`, de `MEFISTO_AGENT_TIMEOUT_SECONDS` y del default de 1800. Ejemplo para un implementer en un modelo local lento: `/mefisto-implement 42 --models implementer=<proveedor>/<modelo> --timeouts implementer=3600`.
- `--variant <label>`: corre el mismo issue en un worktree y una rama propios, sin push, sin PR y sin mutar el issue.

Escribe los mapas **sin espacios** alrededor de las comas ni de los `=`: `$ARGUMENTS` se reenvia sin comillas en el paso 3.

Extrae `ISSUE_NUM` como el primer token numerico de `$ARGUMENTS` y usalo en los pasos 1, 2 y 2.5. `$ARGUMENTS` completo se reenvia intacto a `mefisto-launch-pipeline.mts --tdd` en el paso 3.

## Proceso

### 0. Verificar que estas en el repo de Mefisto

```bash
REPO_ROOT=$(git rev-parse --show-toplevel 2>/dev/null) || {
    echo "ERROR: no estas en un repositorio git"; exit 1;
}
[ -f "$REPO_ROOT/.claude-plugin/plugin.json" ] || {
    echo "ERROR: este skill solo se ejecuta en el repo de Mefisto."
    echo "Si trabajas en un proyecto consumidor, usa /implement en su lugar."
    exit 1
}
```

### 1. Validar el issue

```bash
gh issue view $ISSUE_NUM --json number,title,state,labels,body
```

Si el issue no existe o esta cerrado (`CLOSED`), informa y detente.

### 2. Validar la Definition of Ready TDD (MEF-ADR-0059 decision 5)

El issue debe cumplir todo esto; si algo falta, lista lo que falta, sugiere refinarlo con `/mefisto-plan` y **detente**:

- Label `estado:listo`.
- Exactamente uno de `tipo:feature` o `tipo:refactor`. Con `tipo:tooling` (cambio solo de documentacion) indica que corresponde `/mefisto-tooling`.
- Seccion `## Criterios de aceptacion` con criterios verificables por test.
- Seccion `## Impacto en archivos` con los modulos afectados.
- Sin seccion `## Preguntas abiertas`.

### 2.5. Verificar label bloqueado

Si el issue tiene el label `bloqueado`, lee la seccion `## Dependencias` del body y extrae los numeros de issue o PR referenciados (patron `#NNN`). Consulta cada uno:

```bash
gh issue view <num> --json state -q '.state'
gh pr view <num> --json state -q '.state'
```

- Si **todas** estan cerradas (`CLOSED`) o mergeadas (`MERGED`), quita el label y continua: `gh issue edit $ISSUE_NUM --remove-label "bloqueado"`.
- Si **alguna** sigue abierta, muestra cuales y **detente**.

**Excepcion en modo variante**: con `--variant` **no** ejecutes ese `gh issue edit`; una variante no muta el issue. Informa que el label queda puesto y sigue al paso 3.

### 3. Mostrar info y lanzar

Muestra una linea con el issue:

```
#18: Agregar el calculo de X
Tipo: feature | Estado: listo | Repo: mefisto
```

Luego lanza el pipeline interno:

```bash
MEFISTO_RUNTIME=claude node src/internal/scripts/mefisto-launch-pipeline.mts --tdd $ARGUMENTS
```

### 4. Instrucciones de seguimiento

Mismo seguimiento que `/mefisto-tooling` (MEF-ADR-0050): si la salida dice `corriendo en el pane`, responde:

```
Pipeline mefisto-tdd corriendo en un pane de este workspace (visor en vivo del agente).
```

Si dice `sin pane: lo sigue el mod mefisto-divine-wager`, responde:

```
Pipeline mefisto-tdd corriendo sin pane: lo sigue el monitor de esta sesion.
La linea sobre el prompt muestra el avance; al terminar, 1 mergea, 2 abre el PR, 3 abre el monitor, 4 lo cierra.
Sin el monitor, el visor se abre en otra terminal: node src/internal/scripts/mefisto-stream-watch.mts --issues <numero>
```

## Reglas

- **No esperes a que termine.** El script corre en background. Devuelve el control inmediatamente.
- **No implementes nada tu mismo.** Solo lanza el script.
- **Si el cwd no es Mefisto, aborta**. El skill publicado (`/implement`) es para el consumidor.
