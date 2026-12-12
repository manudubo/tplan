# Runbook: backups cifrados con age, con el ledger de borrados adentro

Auditoría 2026-12-12, hallazgos OPS-02 (`10-infra-ci-supply-chain.md`) y M3 (`00-auditoria-inicial.md`).
Scripts: `deploy/selfhost/scripts/backup.sh`, `restore.sh`, `replay-ledger.sh` y `lib/ledger.sh`.
Pruebas: `deploy/selfhost/tests/scripts.test.sh` (con un `age` de mentira) y
`backend/tests/system/encrypted-backup.test.ts` (con el `age` real y un Postgres local).

Acción del dueño: los pasos 1 a 8 se hacen a mano, en tu máquina y en el servidor. Ningún agente ni
script del repo genera la clave privada, la copia al servidor ni toca el remoto off-site.

## Qué cambia y por qué

Antes, cada backup era una carpeta en claro con los dos dumps, el state de Terraform y una copia de
`.env` (todos los secretos), y `rclone copy` la subía tal cual. El ledger de borrados no entraba en
ningún backup: si se perdía el servidor y se restauraba desde la copia off-site, `replay-ledger.sh` no
tenía qué reaplicar y **volvían las cuentas borradas**. Además la copia off-site no se rotaba, así que la
promesa de "14 días en backups" no valía ahí.

Ahora, con `BACKUP_AGE_RECIPIENTS_FILE` apuntando a un archivo con tu clave **pública** age:

- `backup.sh` escribe `travelmap.dump.age`, `keycloak.dump.age`, `terraform.tar.gz.age`, `env.age`,
  `deletion-ledger.log.age` y `SHA256SUMS`. Cada archivo se cifra mientras se produce (pipe a `age`):
  ningún dump, `.env` ni state en claro toca el disco. El dump se verifica con `pg_restore -l` por un FIFO,
  también sin escribirse.
- El backup se arma en `backups/.incomplete-<fecha>` y se renombra recién al final (atómico). Ante
  cualquier error sale con código distinto de 0 y borra la carpeta incompleta.
- Si `BACKUP_RCLONE_REMOTE` está definido y la clave no, el backup local se hace pero **no se sube** y el
  script falla: nunca sale del servidor un backup en claro.
- La copia off-site se verifica con `rclone check` y se rota: se conservan las `BACKUP_OFFSITE_KEEP` más
  nuevas (por defecto `BACKUP_KEEP`, 14; `0` = nunca borrar off-site). Sólo se borran carpetas con nombre de
  backup (`AAAAMMDD-HHMMSS`).
- El ledger se lee **después** de los dumps, así que también lista a quien borró su cuenta mientras corrían.
  Si el ledger existe y no se puede leer, no se hace backup.
- `restore.sh` pide la clave privada en el momento (`--identity`), descifra sólo dentro de una copia de
  trabajo privada (modo 700, se borra al terminar, también si falla) y deja `env.age` cifrado. Con una clave
  equivocada se detiene antes de tocar nada.
- La restauración reaplica el ledger vivo **y** la copia que trae el backup, y escribe en el ledger vivo las
  líneas que le faltan (un servidor reconstruido arranca con el volumen vacío).

Sin `BACKUP_AGE_RECIPIENTS_FILE` todo sigue como antes, en claro y sólo local.

Por qué age y no restic: age no suma un servicio ni un formato de repositorio, mantiene `restore.sh`,
el simulacro y el formato `pg_dump -Fc` tal como están, y la clave privada puede vivir sólo offline
(restic necesita la contraseña del repo en el servidor para cada backup).

## 1. Generar el par de claves en tu máquina (nunca en el servidor)

En tu computadora, no en el servidor:

```bash
sudo apt install age            # macOS: brew install age
mkdir -p ~/claves && chmod 700 ~/claves
age-keygen -o ~/claves/travelmap-backup.txt
chmod 600 ~/claves/travelmap-backup.txt
age-keygen -y ~/claves/travelmap-backup.txt     # imprime la clave PÚBLICA: age1...
```

Opcional, para que la clave privada no quede en claro en tu disco, protegela con frase:

```bash
age-keygen | age -p -o ~/claves/travelmap-backup.age   # pide una frase; la pública sale por stderr
```

Guardá **dos copias offline** de la clave privada (por ejemplo el gestor de contraseñas y un pendrive en
otro lugar, o una copia en papel de la línea `AGE-SECRET-KEY-...`). Sin ella los backups cifrados no se
pueden leer: no hay recuperación.

**Verificá:** la clave pública empieza con `age1`. La privada empieza con `AGE-SECRET-KEY-` y no sale de
tu máquina ni de tus copias offline.

## 2. Poner sólo la clave pública en el servidor

En el servidor:

```bash
sudo apt install age
sudo install -d -m 755 /etc/travelmap
printf '# clave publica age del dueno (backups)\nage1...\n' | sudo tee /etc/travelmap/backup-recipients.txt
sudo chmod 644 /etc/travelmap/backup-recipients.txt
```

Podés poner más de una línea `age1...` (por ejemplo tu clave y una de reserva guardada en otro lugar):
cualquiera de las privadas abre los backups.

En `deploy/selfhost/.env` (sección 7, Backups) agregá:

```bash
BACKUP_AGE_RECIPIENTS_FILE=/etc/travelmap/backup-recipients.txt
# Cuántos backups conservar en el remoto off-site (por defecto BACKUP_KEEP; 0 = nunca borrar ahí).
BACKUP_OFFSITE_KEEP=14
```

`backup.sh` se niega a correr si el archivo tiene una clave privada (`AGE-SECRET-KEY-`), si no tiene
ninguna línea `age1...` o si `age` no está instalado.

**Verificá:**

```bash
cd deploy/selfhost
./scripts/backup.sh --dry-run      # debe decir "encrypted with age"
./scripts/backup.sh
./scripts/backup.sh --list         # la última línea termina en "encrypted"
ls -l backups/$(./scripts/backup.sh --list | tail -n 1 | cut -d' ' -f1)
```

La carpeta tiene sólo archivos `.age` y `SHA256SUMS`. `head -c 21 backups/<fecha>/travelmap.dump.age`
muestra `age-encryption.org/v1`.

### Cambios que quedan pendientes en archivos compartidos

Este cambio no edita `deploy/selfhost/.env.example`, `deploy/selfhost/docker-compose.prod.yml` ni
`docs/SELF-HOSTING.md` (otro cambio los está editando). Cuando se puedan tocar:

- `.env.example`, sección 7: agregar `BACKUP_AGE_RECIPIENTS_FILE=` y `# BACKUP_OFFSITE_KEEP=` con el texto
  de arriba, y cambiar "backup.sh does NOT rotate the off-site copy" por "backup.sh keeps the newest
  BACKUP_OFFSITE_KEEP off-site (default BACKUP_KEEP) and never copies an unencrypted backup off-site".
- `docker-compose.prod.yml`: el comentario del volumen `ledger` dice "never in a backup"; ahora va una
  copia cifrada en cada backup. El volumen sigue siendo la copia viva y sigue sin rotarse. No hace falta
  ningún cambio de servicio, montaje ni variable en compose.
- `docs/SELF-HOSTING.md`, "Backups and restore" y "New server from scratch": nombres `.age`, `--identity`,
  la rotación off-site y `age -d` para `env` (paso 6 de este runbook).

## 3. Programación

El timer diario no cambia: `./scripts/backup-timer.sh install` (03:30 más hasta 20 minutos al azar).
`backup.sh` lee `BACKUP_AGE_RECIPIENTS_FILE` de `.env`, así que el servicio systemd no necesita nada nuevo.
El usuario del timer tiene que poder leer el archivo de destinatarios (por eso `644`; es público).

**Verificá** después de la primera corrida automática:

```bash
./scripts/backup-timer.sh status
journalctl -u travelmap-backup.service -n 30 --no-pager   # "encrypted with age", sin [FAIL]
./scripts/status.sh
```

Un timer en rojo después de este cambio, con "BACKUP_RCLONE_REMOTE is set but BACKUP_AGE_RECIPIENTS_FILE
is not", significa que falta el paso 2: el backup local se hizo y no se subió nada.

## 4. Copia off-site

```bash
sudo apt install rclone && rclone config          # por ejemplo Google Drive, S3 o B2
# en .env: BACKUP_RCLONE_REMOTE=gdrive:travelmap-backups
```

Con los archivos ya cifrados por age no hace falta un remoto `rclone crypt` (podés sumarlo igual; no
molesta). El orden es: backup local, `rclone copy`, `rclone check`, rotación local, rotación off-site. Si la
copia o la verificación fallan, no se borra nada en ningún lado y el script sale con error.

Si tu bucket tiene Object Lock o retención inmutable, `rclone purge` va a fallar: poné
`BACKUP_OFFSITE_KEEP=0` y una regla de ciclo de vida del bucket de 14 días o menos, para que la promesa de
`frontend/privacy.html` (una cuenta borrada sigue en backups 14 días como máximo) valga también ahí.

**Borrá las copias en claro viejas.** Lo que se subió antes de este cambio sigue en el remoto en claro
(con `.env`). Una vez que haya al menos un backup cifrado verificado off-site:

```bash
rclone lsf --dirs-only "$BACKUP_RCLONE_REMOTE"
rclone lsf "$BACKUP_RCLONE_REMOTE/<fecha-vieja>"   # si lista travelmap.dump (sin .age) es de antes
rclone purge "$BACKUP_RCLONE_REMOTE/<fecha-vieja>"
```

Revisá también la papelera del proveedor (Drive guarda lo borrado 30 días). Localmente, los backups en
claro salen solos por rotación en `BACKUP_KEEP` días; si querés sacarlos antes, borralos a mano con
`rm -rf deploy/selfhost/backups/<fecha>` después de verificar uno cifrado.

Si `.env` llegó a estar en claro en un remoto que no controlás del todo, considerá rotar los secretos que
contiene (contraseñas de Postgres, secretos de clientes de Keycloak, SMTP).

## 5. Probar una restauración (simulacro mensual)

La clave privada viaja por la entrada estándar de `ssh` y no se escribe en el disco del servidor:

```bash
# desde tu máquina
ssh servidor 'cd ~/PruebaMapJapan/deploy/selfhost && ./scripts/restore.sh --drill --identity -' \
  < ~/claves/travelmap-backup.txt

# con la clave protegida por frase: la abrís en tu máquina y mandás el resultado
age -d ~/claves/travelmap-backup.age \
  | ssh servidor 'cd ~/PruebaMapJapan/deploy/selfhost && ./scripts/restore.sh --drill --identity -'
```

(Ajustá la ruta del repo en el servidor.) El simulacro descifra en una copia privada, restaura en
`travelmap_drill` y `keycloak_drill`, compara conteos con la base viva, borra todo y no cambia nada.

**Verificá:** termina con `Drill passed`, el conteo de `realm` es al menos 1 y no queda ninguna carpeta
`.restore-src-*` en `backups/`. Si dice "Could not decrypt ... wrong key", la clave no corresponde a la
pública del servidor: corregilo antes de necesitar un backup.

Para confirmar además que el ledger está adentro:

```bash
scp servidor:~/PruebaMapJapan/deploy/selfhost/backups/<fecha>/deletion-ledger.log.age /tmp/
age -d -i ~/claves/travelmap-backup.txt /tmp/deletion-ledger.log.age | wc -l   # una línea por cuenta borrada
rm /tmp/deletion-ledger.log.age
```

## 6. Restauración real

### En el mismo servidor

```bash
ssh servidor 'cd ~/PruebaMapJapan/deploy/selfhost && ./scripts/restore.sh latest --yes --identity -' \
  < ~/claves/travelmap-backup.txt
```

(`--yes` es necesario porque la entrada estándar trae la clave y no hay terminal para escribir RESTORE.
Probá antes con `--dry-run` para ver el plan.) El script toma un backup de seguridad (también cifrado),
reemplaza las bases, reaplica el ledger vivo y la copia del backup, escribe en el volumen las líneas que le
faltan y recién entonces arranca el backend. Si algo falla, los servicios quedan detenidos y el script
imprime el comando exacto para volver atrás, con `--identity`.

### Servidor nuevo desde la copia off-site

1. Repo clonado y Docker instalado (pasos 1 a 3 de `docs/SELF-HOSTING.md`), más `sudo apt install age`.
2. Traer el backup: `rclone copy "$BACKUP_RCLONE_REMOTE/<fecha>" deploy/selfhost/backups/<fecha>` y
   `cd deploy/selfhost/backups/<fecha> && sha256sum -c SHA256SUMS`.
3. Recuperar `.env` sin dejar la clave en el servidor:

   ```bash
   ssh servidor 'cd ~/PruebaMapJapan/deploy/selfhost && umask 077 && age -d -i - -o .env backups/<fecha>/env.age' \
     < ~/claves/travelmap-backup.txt
   ```

4. Volver a poner el archivo de destinatarios (paso 2), porque `.env` apunta a él.
5. `./scripts/deploy.sh`, después la restauración de arriba con `<fecha>` en vez de `latest`, después
   `./scripts/keycloak-apply.sh` (espera `No changes`) y `./scripts/funnel.sh enable`.

**Verificá:** `./scripts/status.sh` en verde, un login funciona, y una cuenta que sabés borrada no puede
iniciar sesión (su `sub` aparece en `deletion-ledger.log` del backup y ahora también en el volumen).

## 7. Rotar la clave

Rotación programada (por ejemplo una vez al año, o si cambia quién tiene acceso a tus copias offline):

1. Generá un par nuevo en tu máquina (paso 1).
2. Agregá la pública nueva como **segunda línea** en `/etc/travelmap/backup-recipients.txt`.
3. `./scripts/backup.sh` y un simulacro con la clave **nueva** (paso 5).
4. Quitá la línea vieja del archivo de destinatarios.
5. Conservá la privada vieja hasta que el último backup cifrado con ella haya salido por rotación, local y
   off-site (`BACKUP_KEEP` días; más si `BACKUP_OFFSITE_KEEP` es mayor o 0). Después destruí todas sus copias.

Si la clave privada se filtró: hacé los pasos 1 a 4 ya, borrá del remoto off-site los backups cifrados
con la clave vieja en cuanto haya uno nuevo verificado (`rclone purge`), y rotá los secretos de `.env`,
porque quien tenga la clave y acceso al remoto puede leer `env.age`.

## 8. Volver atrás (rollback)

- **Dejar de cifrar sin tocar código:** borrá `BACKUP_AGE_RECIPIENTS_FILE` de `.env`. Los backups nuevos
  vuelven a ser en claro y **no se suben**: si querés seguir con copia off-site en claro (no recomendado),
  tendrías que revertir el código. `restore.sh` sigue leyendo los backups cifrados existentes con
  `--identity`.
- **Revertir el código:** `git revert <commit>` y `./scripts/update.sh`. El `restore.sh` anterior no conoce
  los `.age`. Para restaurar un backup cifrado con el script viejo, descifralo primero en una carpeta
  privada y regenerá las sumas:

  ```bash
  cd deploy/selfhost/backups && umask 077 && cp -a <fecha> <fecha>-claro && cd <fecha>-claro
  for f in *.age; do age -d -i ~/clave.txt -o "${f%.age}" "$f" && rm "$f"; done
  sha256sum -- $(ls | grep -v SHA256SUMS) > SHA256SUMS
  ```

  (La clave tiene que estar en el servidor sólo mientras dure esto; borrala después y borrá la carpeta
  `-claro` cuando termines.) El script viejo no reaplica la copia del ledger del backup: si el volumen
  `ledger` está vacío o es más viejo, pasá la copia a mano con
  `./scripts/replay-ledger.sh --app --keycloak --extra-ledger <fecha>-claro/deletion-ledger.log` antes de
  arrancar el backend (o usá el script nuevo, que lo hace solo).

## Lista de control

- [ ] Par de claves generado en tu máquina; dos copias offline de la privada.
- [ ] Sólo la pública en `/etc/travelmap/backup-recipients.txt`; `BACKUP_AGE_RECIPIENTS_FILE` en `.env`.
- [ ] `backup.sh --list` dice `encrypted`; la carpeta tiene sólo `.age` y `SHA256SUMS`.
- [ ] Copia off-site verificada; `BACKUP_OFFSITE_KEEP` decidido; copias en claro viejas borradas.
- [ ] Simulacro con `--identity -` pasa; recordatorio mensual.
- [ ] Pendiente: textos de `.env.example`, `docker-compose.prod.yml` y `docs/SELF-HOSTING.md`.
