---
description: "Lanza el pipeline TDD del consumidor para un issue de GitHub."
argument-hint: "<issue> [--models 'agente=modelo[,agente=modelo...]'] [--variant <label>]"
model: "haiku"
---
<!-- GENERADO por src/published/scripts/generate-published-adapters.mts desde src/published/commands/implement.md. No editar a mano. -->
```bash
if ! node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 18) ? 0 : 1)' 2>/dev/null; then
    printf '%s\n' 'FALTA: Node >= 22.18 no esta en el PATH: los comandos y hooks de Mefisto no corren. Instala Node 22.18 o superior (https://nodejs.org/en/download).' >&2; exit 1
fi
mefisto_claude_root=''
mefisto_claude_root_from_candidate() {
    local root
    case "$mefisto_claude_candidate" in /*|[A-Za-z]:[\\/]*) ;; *) return 1 ;; esac
    root="$(cd "$mefisto_claude_candidate" 2>/dev/null && pwd -P)" || return 1
    node "$root/scripts/verify-package-root.mts" "$root" >/dev/null 2>&1 || return 1
    printf '%s\n' "$root"
}
mefisto_claude_loaded='${CLAUDE_PLUGIN_ROOT}'
if [[ "$mefisto_claude_loaded" != '${'* ]]; then
    mefisto_claude_candidate="$mefisto_claude_loaded"
    mefisto_claude_root="$(mefisto_claude_root_from_candidate)" || {
        printf 'ERROR Claude: la raiz cargada (%s) es invalida; recargue o reinstale el plugin.\n' "$mefisto_claude_loaded" >&2; exit 1;
    }
else
    mefisto_claude_cursor="$PWD"
    while :; do
        if [ -f "$mefisto_claude_cursor/.mefisto/pipeline/.plugin-root" ]; then
            mefisto_claude_candidate="$(< "$mefisto_claude_cursor/.mefisto/pipeline/.plugin-root")"
            if mefisto_claude_root="$(mefisto_claude_root_from_candidate)"; then break; fi
            printf '%s\n' 'ERROR Claude: metadata del marker canonico invalida; reabra o reinstale el plugin.' >&2; exit 1
        fi
        if [ "$mefisto_claude_cursor" = / ]; then break; fi
        mefisto_claude_cursor="$(cd "$mefisto_claude_cursor/.." && pwd -P)"
    done
    if [ -z "$mefisto_claude_root" ]; then
        mefisto_claude_cursor="$PWD"
        while :; do
            if [ -f "$mefisto_claude_cursor/.claude/pipeline/.plugin-root" ]; then
                mefisto_claude_candidate="$(< "$mefisto_claude_cursor/.claude/pipeline/.plugin-root")"
                if mefisto_claude_root="$(mefisto_claude_root_from_candidate)"; then break; fi
                printf '%s\n' 'ERROR Claude: metadata del marker Claude invalida; reabra o reinstale el plugin.' >&2; exit 1
            fi
            if [ "$mefisto_claude_cursor" = / ]; then break; fi
            mefisto_claude_cursor="$(cd "$mefisto_claude_cursor/.." && pwd -P)"
        done
    fi
fi
if [ -z "$mefisto_claude_root" ]; then
    printf '%s\n' 'ERROR Claude: no se encontro una raiz Claude valida; reabra o reinstale el plugin.' >&2
    exit 1
fi
MEFISTO_PACKAGE_ROOT="$mefisto_claude_root"
export MEFISTO_PACKAGE_ROOT
```

Ejecuta este bloque en cada llamada Bash de este comando, sin guardarlo en un archivo ni reutilizar el de otro comando: la raiz que fija es la de la version cargada.
```bash
if [ -f ".mefisto/harness.config.json" ]; then
    if [ -f ".claude/harness.config.json" ]; then
        printf '%s\n' 'AVISO: se usara el config canonico .mefisto/harness.config.json; se ignora el legacy .claude/harness.config.json. Migra o elimina conscientemente el archivo legacy para evitar divergencias.' >&2
    fi
    MEFISTO_CONFIG_PATH=".mefisto/harness.config.json"
elif [ -f ".claude/harness.config.json" ]; then
    MEFISTO_CONFIG_PATH=".claude/harness.config.json"
else
    printf '%s\n' 'ERROR: no se encontro el config canonico requerido .mefisto/harness.config.json.' >&2
    printf '%s\n' '  Se acepta solo para lectura el fallback legacy .claude/harness.config.json.' >&2
    exit 1
fi
export MEFISTO_CONFIG_PATH
```

Antes de continuar, aborta si existe `src/internal/scripts/generate-internal-adapters.mts`: ese directorio es el repositorio de Mefisto, no un consumidor.

Lanza el pipeline TDD para un issue de GitHub. Comunicate en **espanol**.

**Alcance**: este comando solo lanza trabajo TDD del proyecto consumidor. No cambia el plugin Mefisto. Si la causa pertenece a Mefisto, crea o enruta un draft en su repositorio y detiene esta ejecucion.

## Entrada

El numero de issue y los flags estan en: $ARGUMENTS

Si `$ARGUMENTS` esta vacio, no contiene un token compuesto solo por digitos, incluye un flag sin valor o presenta argumentos mal formados, muestra el motivo y responde con este uso accionable: `Uso: /mefisto:implement <numero-de-issue> [--models 'agente=modelo[,agente=modelo...]'] [--variant <label>]`.

Extrae `ISSUE_NUM` como el primer token numerico de `$ARGUMENTS`. Reenvia `$ARGUMENTS` intacto al wrapper: el parser definitivo y la validacion de formato pertenecen al wrapper y al pipeline, sin mantener una segunda gramatica shell aqui.

`--models` acepta un mapa opaco para los stages TDD; no alteres sus valores ni publiques aliases de proveedor. Un valor puede tener la forma `proveedor/modelo` (por ejemplo `implementer=<proveedor>/<modelo>`): el proveedor debe estar declarado en `.mefisto/models.json` y, si no esta disponible, el stage corre con el modelo default sin abortar. Un stage omitido conserva su default.

`--variant <label>` recibe un slug de minusculas, digitos y guiones (`[a-z0-9-]`, maximo 40 caracteres). Conserva el aislamiento mediante el sufijo `-<label>` en worktree, rama, logs y pane o sesion. Una variante no hace push, no abre PR ni muta el issue (comentarios, labels o transiciones); deja la rama local para compararla. No intentes validar otra vez estas gramaticas: reenvia ambos flags intactos.

## Proceso

### 1. Validar el issue y su tipo

Consulta el issue con `gh issue view ISSUE_NUM --json number,title,state,labels,body`. Muestra titulo, estado y labels. Si no es consultable, no existe o esta cerrado (`CLOSED`), informa el motivo y detente.

Cuenta todos los labels `tipo:*` y exige exactamente uno, que debe ser `tipo:feature`, `tipo:refactor` o `tipo:projection`. Si el unico tipo es `tipo:tooling`, informa que debe lanzarse con /mefisto:tooling y detente. Si falta el tipo, hay mas de uno o el unico tipo no es compatible, muestra los labels detectados y detente.

### 2. Validar Definition of Ready

Lee la seccion `Validacion en \`/implement\`` de `${MEFISTO_PACKAGE_ROOT}/docs/adr/mef-adr-0011-definition-of-ready.md`. Aplica todos los criterios vigentes que enumera esa seccion usando los labels y body ya consultados; no memorices una cantidad fija ni dupliques su doctrina aqui. Acumula todos los fallos antes de reportarlos.

Si uno o mas criterios fallan, muestra la lista completa de lo que falta, sugiere `planner refinar` para completarlos y detente. Si todos pasan, continua.

### 3. Verificar label bloqueado

Si lleva el label `bloqueado`, lee solo la seccion `## Dependencias` del body, hasta el siguiente encabezado de nivel dos, y considera exclusivamente lineas completas que sigan el patron canonico `Depende de #N` o `Bloqueado por #N`, con un marcador de lista `-` o `*` opcional. Ignora cualquier otro `#N`, incluidas las lineas `Bloquea #N` y las referencias informativas.

Para cada numero, consulta primero titulo y estado con `gh pr view`. Solo si GitHub confirma que el numero no corresponde a un PR, consulta `gh issue view`; cualquier otro fallo de la consulta del PR es no consultable y bloquea. Si no hay una dependencia canonica consultable, o una dependencia esta `OPEN` o no es consultable, conserva el label, muestra el bloqueo visible y detente; nunca supongas que un fallo significa cierre.

Solo cuando todas las dependencias canonicas declaradas cerraron (`CLOSED`) o se integraron (`MERGED`), retira el label `bloqueado` y continua. Con `--variant`, nunca mutas labels: informa que el label permanece y continua solo si todas las dependencias cerraron.

### 4. Detectar dominio(s) y necesidad de scaffold

Obtiene todos los labels `dom:*` del issue y `namespacePrefix` desde `${MEFISTO_CONFIG_PATH}`. Si la configuracion no es consultable o `namespacePrefix` falta o esta vacio, informa el error y detente. Conserva `namespacePrefix` literalmente; para cada label convierte solo el nombre del dominio de kebab-case a PascalCase y comprueba `src/<namespacePrefix>.{DominioPascalCase}/`.

La necesidad de scaffold se deriva solo del alcance declarado: lee la seccion cuyo encabezado empieza con `## Impacto`, hasta el siguiente encabezado de nivel dos. Si esa seccion no existe o no menciona `src/<namespacePrefix>.{DominioPascalCase}/`, no preguntes por ese dominio. Si la menciona y el directorio no existe, es candidato a scaffold.

Si no hay candidatos, continua al lanzamiento sin scaffold. Para cada candidato, explica que el scaffold se hara dentro del worktree del issue y que el mismo PR incluira:

- Function App: `src/<namespacePrefix>.{DominioPascalCase}/`.
- Tests: `tests/<namespacePrefix>.{DominioPascalCase}.Tests/`.
- Terraform: `infra/environments/dev/dominio-{dominio-kebab}.tf` (storage + Function App).
- Workflow: `.github/workflows/deploy-{dominio-kebab}.yml`.

Luego pregunta exactamente estas tres opciones:

1. Scaffoldear el dominio antes de lanzar el pipeline.
2. Continuar sin scaffold y dejar que Stage 1 falle de forma visible si realmente necesita el directorio.
3. Abortar sin lanzar el pipeline.

La opcion 3 detiene la ejecucion. La opcion 2 no agrega scaffold.

Si mas de un dominio recibe opcion 1, no lances el pipeline: informa que solo se admite un scaffold por invocacion, pide scaffoldear los adicionales por separado y volver a ejecutar el comando. Nunca autorices mas de un scaffold por invocacion.

### 5. Lanzar

Muestra la informacion validada del issue. Sin scaffold confirmado ejecuta exactamente:

```bash
MEFISTO_RUNTIME=claude node "${MEFISTO_PACKAGE_ROOT}/scripts/launch-pipeline.mts" $ARGUMENTS
```

Con un unico scaffold confirmado, ejecuta la forma equivalente agregando el dominio kebab-case confirmado:

```bash
MEFISTO_RUNTIME=claude node "${MEFISTO_PACKAGE_ROOT}/scripts/launch-pipeline.mts" $ARGUMENTS --scaffold-domain <dominio-kebab-confirmado>
```

En ambas rutas reenvia los argumentos intactos y deja al wrapper la validacion definitiva. Seguimiento por runtime: cuando el runtime activo trae su propia cinta de seguimiento (la consola `fausto-blood-pact`) y el usuario no fijo la interfaz, el wrapper no abre pane: corre desacoplado, imprime la ruta del log y el avance lo sigue esa consola desde esta misma sesion. En el resto de los runtimes (MEF-ADR-0050): dentro de Herdr, informa que el pipeline queda corriendo en un pane de este workspace con el visor en vivo. Fuera de Herdr tambien corre desacoplado, sin consola que lo siga (la salida del wrapper dice `sin pane` sin nombrar la consola): entrega la ruta del log y la linea de `stream-watch.mts` que imprime el wrapper para abrir el visor en otra terminal.

## Reglas

- **No esperes a que termine.** Devuelve el control inmediatamente.
- **No implementes nada tu mismo.** Solo valida y lanza el wrapper.
- **Nunca crees un dominio sin confirmacion explicita.** El scaffold implica infraestructura del consumidor.
- `MEFISTO_UI` admite `mod` (desacoplado) y `herdr` (panes, solo dentro de Herdr); con cualquier otro valor el wrapper aborta y muestra el error.
