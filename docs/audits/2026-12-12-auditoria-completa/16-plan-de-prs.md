# Plan de PRs: la rama de la auditoría partida en paquetes

La rama `claude/clever-hypatia-ntv99h` junta las rondas 1, 2 y 3 del plan de acción: unos 175 commits sobre main. Para
revisarla y desplegarla por partes queda partida en ocho paquetes, uno por ola. Nada de esto se empujó ni se abrió como
PR: las ramas `paquete/*` solo existen en local y se rearman con un comando. Vos decidís cuándo y cuáles.

Base usada para armar y verificar: `origin/main` en 5856386 (#220, paleta de comandos), que ya incluye #226 y #228
(las líneas de gitleaks que hacían falta). La rama de la auditoría tiene ese main mergeado (677e76a).

## Orden de merge

Los paquetes son una pila, no ocho PR independientes. Se mergean en este orden y cada uno supone los anteriores en main:

| Orden | Paquete | Rama | Commits | Archivos | Migraciones | Front y back juntos |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | Seguridad backend (ola 1) | `paquete/1-seguridad-backend` | 12 | 55 | 0035 | no |
| 2 | Datos y API (ola 2) | `paquete/2-datos-api` | 27 | 195 | 0036, 0037 | **sí** |
| 3 | Infra (ola C) | `paquete/C-infra` | 23 | 218 | ninguna | no |
| 4 | Frontend (ola B) | `paquete/B-frontend` | 34 | 260 | ninguna | **sí** |
| 5 | Agente planner (ola D) | `paquete/D-agente-planner` | 20 | 134 | 0038 | **sí** |
| 6 | Cierre (ola E) | `paquete/E-cierre` | 17 | 60 | ninguna | no |
| 7 | Ronda 3, producto | `paquete/F-ronda3-producto` | 31 | 121 | ninguna | **sí** |
| 8 | Ronda 3, infra y documentos | `paquete/G-ronda3-infra` | 11 | 44 | ninguna | no |

Archivos y commits contados contra el paquete anterior (el 1 contra main). C va antes que B aunque la ola B sea
anterior: varios commits de infra tocan archivos que después modifica el frontend (tests de Vitest en node, workflows,
documentos de estado), y al revés el cherry-pick choca.

### Por qué es una pila

Se intentó armar cada paquete solo sobre main y ninguno aplica sin los anteriores: comparten archivos (catálogos de
i18n, `AGENTS.md`, los documentos de estado, `ci.yml`, el registro de OpenAPI) y los tests de inventario recorren todas
las rutas. Separarlos del todo habría pedido reescribir commits, que es justo lo que este plan evita. Por eso cada
paquete se verificó sobre main más los paquetes anteriores, que es lo que va a tener main cuando le toque.

Commits que cambiaron de ola para que la pila aplique y pase sus tests:

- A C (desde la ola E o B): b5a0e0a, 72ef1b2, ea96ad6, 089871a, 40da636, 27fc29a, 70aa822 y ef4c92d. Tocan los mismos
  workflows y scripts que el resto de la infra; 40da636 trae `scripts/agents`, que el test de workflows necesita.
- A B: de74288 (el `login_hint` del backend que usa el tema v5) y e294cf6 (el control de claves falsas tolera que
  `tools/` no exista todavía).
- Después de D: 0940ce3, 043ea2b, f7a8c4a, d5decaa, cba60bf y 851e11a. `AGENTS.md` nombra rutas del agente y del MCP
  que recién existen con D.
- Partido: de 851e11a, los dos tests de inventario (`location.test.ts` y `email-verification.test.ts`) van en D, porque
  sin ellos D falla al no cubrir el 201 y el control de email de las rutas `/api/agent`. El resto del commit va en E,
  donde el mismo cambio se reaplica sin conflicto.

### Commits juntados para gitleaks

El deploy escanea la historia de todas las ramas con el `.gitleaksignore` de main, y las huellas de ese archivo solo
cubren el hash original. Un cherry-pick crea un hash nuevo, así que un commit que agregue un valor marcado frenaría
otra vez el deploy de Pages en cuanto se empuje la rama del paquete. Dos pares van juntos en un solo commit:

- En B: b5d7d9c (clave falsa de Gemini con el formato de una real) con 04fac3d (que la acorta). Verificado: ningún
  commit de ningún paquete tiene una cadena `AIza` de 35 caracteres.
- En G: 97f18a2 (token falso `tok.SECRET-123` en un stub de curl) con 8e7e29f (que lo cambia por `tok-fake-fake`,
  entropía 2.72, bajo el umbral de 3.5 de gitleaks). `fake-provider-keys.test.ts` ahora también falla si un token de
  los stubs de `deploy/selfhost/tests` vuelve a llegar a ese umbral.

Las rutas permitidas de `.gitleaks.toml` que antes iban en un paquete 0 ya están en main por #226, así que ese paquete
no hace falta.

## Dependencias y orden de despliegue

- **Migraciones**: 0035 (paquete 1, contador de fallos de OTP), 0036 y 0037 (paquete 2, largos de texto y columnas de
  versión), 0038 (paquete D, corridas y propuestas del agente). Se aplican en orden con `npm run db:migrate` al
  desplegar cada paquete. Ningún paquete de la ronda 3 agrega migraciones; la próxima libre es 0039.
- **Frontend y backend juntos** en 2, B, D y F:
  - 2: el frontend manda If-Match en viaje, presupuesto, gastos y orden de días; el backend lo exige con 0037.
  - B: el tema v5 de Keycloak usa el `login_hint` que agrega el backend (de74288).
  - D: el cliente del agente y las rutas `/api/agent` (apagadas sin `AI_AGENT_ENABLED`).
  - F: `ApiError` lee `limit` y `reason` del 409 de colaboradores y del 403 de step-up; el panel del agente lee
    `GET /api/agent/status`.
- **Dependencias del lockfile**: el paquete 1 sube hono a 4.13.24 y dompurify a 3.5.1; el paquete 2 agrega
  zod-to-json-schema 3.25.2 (ronda 2, para generar OpenAPI). Ningún paquete agrega zod 4.
- **Flags**: todos los cambios de comportamiento nuevos llegan apagados. El orden para prenderlos está en
  `17-estado-ronda-3.md`, "Acciones manuales".

## Acciones en vivo por paquete

| Paquete | Al desplegarlo | Opcional después |
| --- | --- | --- |
| 1 | migración 0035 | realm: endurecimiento del recovery (`docs/security/recovery-hardening-pending.md`) |
| 2 | migraciones 0036 y 0037, frontend y backend a la vez | `API_STATUS_V2=true` después de la ventana del service worker |
| C | nada obligatorio (todo detrás de variables) | ola 3 de infra, MFA en master, backups con age, OPS-03 |
| B | reconstruir la imagen de Keycloak con el tema v5 y `keycloak-apply.sh` | capturas de ui-review |
| D | migración 0038 | `AI_AGENT_ENABLED=true` con una corrida por proveedor |
| E | nada | |
| F | nada obligatorio | `PASSKEYS_FROM_BACKEND`, `STEPUP_REQUIRE_ACR` y `VITE_STEPUP_ACR` (después del LoA del realm), `VITE_PASSKEY_SIGNAL` |
| G | nada obligatorio | `pin-image-digests.sh --write`, `RELEASE_VERIFY_ATTESTATION`, modelo pull, recargar Caddy |

## Cómo armar cada rama

Desde un clon limpio con la rama de la auditoría y main al día:

```bash
git fetch origin main claude/clever-hypatia-ntv99h
S=docs/audits/2026-12-12-auditoria-completa/armar-paquete.sh
git show origin/claude/clever-hypatia-ntv99h:$S > /tmp/armar-paquete.sh
bash /tmp/armar-paquete.sh 1 origin/main
bash /tmp/armar-paquete.sh 2 paquete/1-seguridad-backend
bash /tmp/armar-paquete.sh C paquete/2-datos-api
bash /tmp/armar-paquete.sh B paquete/C-infra
bash /tmp/armar-paquete.sh D paquete/B-frontend
bash /tmp/armar-paquete.sh E paquete/D-agente-planner
bash /tmp/armar-paquete.sh F paquete/E-cierre
bash /tmp/armar-paquete.sh G paquete/F-ronda3-producto
```

Cuando un paquete ya esté mergeado en main, el siguiente se arma con base `origin/main`. El script se copia a `/tmp`
porque al cambiar de rama el archivo desaparece del árbol.

Qué hace el script, sin empujar nada:

- `git switch -c paquete/<nombre> <base>` y `git cherry-pick -x` de la lista fija de commits (hashes completos).
- Junta los dos pares de gitleaks y aplica la parte de 851e11a que va en D.
- Tres archivos chocan con main de forma conocida (`qa-continuous-audit.yml`, `CLAUDE.md` y
  `mobile-quick-create.spec.ts`): toma la versión de ad26cd0, el commit de la rama que ya resolvió ese merge.
- Los catálogos `core.ts` suman claves por los dos lados: usa `merge=union` solo mientras arma y lo saca al salir.
  Las claves `common.range.*` pueden quedar en otro orden que en la rama; el contenido es el mismo.
- Cualquier otro conflicto lo para con un mensaje y queda para resolver a mano.

Probado en un clon aparte: los ocho paquetes se arman sin intervención y el árbol de cada uno es idéntico al de las
ramas verificadas. El árbol del último coincide con la rama de la auditoría salvo el orden de esas dos claves y los
dos commits de documentos que cierran la ronda (este plan y el estado de la ronda 3), que quedan solo en la rama de la
auditoría; si los querés en main, van con `git cherry-pick -x` al final de G.

## Verificación de cada paquete

Suites de cada paquete sobre main más los paquetes anteriores (Vitest de frontend y backend con Postgres local,
typecheck de los tres proyectos, tests de bash de scripts, runner y deploy, y los tests en node):

| Paquete | Backend | Frontend | Typecheck front y back | Scripts | Runner | MCP | Typecheck E2E |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 128 archivos, 4221 pasan | 320 archivos, 8824 pasan, 8 omitidos | sin errores | 853 | 115 | no existe aún | no existe aún |
| 2 | 143, 4508 | 324, 8993, 8 omitidos | sin errores | 853 | 115 | no existe aún | no existe aún |
| C | 145, 4516 | 332, 9454, 8 omitidos | sin errores | 1064 | 169 | no existe aún | no existe aún |
| B | 146, 4576 | 354, 9734, 8 omitidos | sin errores | 1064 | 169 | no existe aún | no existe aún |
| D | 156, 4935 | 359, 9833, 8 omitidos | sin errores | 1064 | 169 | 24 | no existe aún |
| E | 156, 4935 | 363, 9849, 8 omitidos | sin errores | 1064 | 169 | 24 | sin errores |
| F | 163, 5052 | 371, 10060, 8 omitidos | sin errores | 1064 | 169 | 24 | sin errores |
| G | 163, 5053 | 372, 10075, 8 omitidos | sin errores | 1147 | 169 | 24 | sin errores |

Ningún test falla en ningún paquete. Los tests en node (4 en 1 y 2, 37 desde C) y docker-pull-retry (46 en 1 y 2, 54
desde C) también pasan en todos.

Fallas esperadas antes de que llegue lo que necesitan: `tools/mcp-tplan` (tests del MCP) y `tests/tsconfig.json`
(typecheck de los specs E2E) recién existen desde D y E. En los paquetes anteriores esos dos pasos no tienen qué correr.

Ningún E2E de navegador corrió en esta verificación (las descargas de navegadores de Playwright están bloqueadas en
este entorno); van en CI o en tu máquina, como dice `docs/verification/README.md`.
