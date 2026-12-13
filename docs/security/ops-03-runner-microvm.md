# Runbook: runner de CI en una VM descartable por job (OPS-03, aislamiento fuerte)

Auditoría 2026-12-12 (`docs/audits/2026-12-12-auditoria-completa/10-infra-ci-supply-chain.md`), OPS-03,
propuesta 1: el runner efímero JIT (`docs/security/ops-03-runners-efimeros.md`, paso 6) borra el estado entre
jobs, pero sigue compartiendo el kernel, el Docker rootless y la red del host. Este documento decide cómo
dar el paso siguiente y deja los pasos para el dueño. **Nada de esto está aplicado ni hay scripts**: es una
decisión y un procedimiento.

## Decisión

1. **Primero, que ningún runner viva en el host de producción.** Eso lo resuelve el modelo pull
   (`docs/security/pull-deploy-sin-runner.md`): el host baja y verifica el release solo, sin runner. Es el
   cambio que más superficie saca y no necesita virtualización.
2. **Si se siguen usando runners propios para ahorrar minutos** (`docs/CI-COST.md`), cada job corre en una
   **VM KVM descartable** (libvirt, disco overlay sobre una imagen base de sólo lectura, el runner JIT
   adentro, la VM y su disco se borran al terminar), preferentemente en una máquina que no sea la de
   producción. En la misma máquina sólo con los límites de recursos de abajo.
3. **Firecracker no, por ahora.** Se revisa si se cumple alguna condición de "Cuándo revisar".

Por qué una VM KVM común y no las otras opciones:

| Opción | Frontera | Lo que pide acá | Veredicto |
|---|---|---|---|
| VM KVM descartable (libvirt + qcow2 overlay + cloud-init) | Hardware (VT-x/AMD-V), kernel propio | Paquetes de la distribución (`qemu-kvm`, `libvirt`, `cloud-image-utils`), una imagen cloud de Ubuntu oficial | **Elegida.** Docker y los navegadores de Playwright corren igual que en `ubuntu-latest`; todo lo que se usa es mantenido por la distribución |
| Firecracker | Hardware, VMM mínimo | Kernel y rootfs propios que hay que construir y mantener, tap y jailer a mano, y no hay un orquestador libre y mantenido para GitHub Actions (el conocido, actuated, es un servicio pago de terceros que pasaría a controlar el runner) | No ahora: más piezas propias para mantener; su ventaja (arranque en ~125 ms) no importa en jobs de 11 a 47 minutos |
| gVisor (`runsc`) | Kernel en espacio de usuario, no hardware | Docker dentro del job (Keycloak flow, tests de self-hosting) necesita un Docker anidado, experimental bajo gVisor | No: frontera más débil y rompe los jobs que usan Docker |
| Kata Containers | Hardware, VM por contenedor | El runner más Docker anidado dentro de Kata pide virtualización anidada y configuración de runtime | No: lo mismo que una VM, con más capas |

## Cuándo revisar

- Más de 4 jobs simultáneos o un arranque de VM que pese más del 10 % del job: Firecracker (o Cloud Hypervisor)
  con un orquestador mantenido.
- La máquina no tiene `/dev/kvm` (VPS sin virtualización anidada): no hay VM posible; los jobs vuelven a
  runners de GitHub, que ya son una VM descartable por job.

## Diseño

```
host (root, systemd)                       VM descartable (una por job)
  travelmap-runner-vm.service                ubuntu 24.04 cloud image (base, sólo lectura)
    1. pide un JIT config a GitHub            + overlay qcow2 del job
       (token en /etc/travelmap-runner)       cloud-init (seed NoCloud): escribe el JIT config
    2. crea overlay y seed ISO 0600             en /run, arranca el runner con --jitconfig,
    3. virt-install --transient --wait          apaga la VM al terminar el job
    4. borra overlay y seed, vuelve a 1
```

- El token de la API (Administration: write sobre el repo) nunca entra a la VM. Adentro sólo va el JIT config,
  que sirve para un job y vence solo.
- Red: una red de libvirt propia (`tplan-ci`, NAT) con reglas nftables en el host que sólo dejan salir a
  DNS del propio libvirt y a 80/443 de Internet, y rechazan la LAN, la tailnet, link-local y metadata, y
  cualquier puerto del host salvo DNS. Las mismas listas que `deploy/selfhost/runner/nftables-runner.sh`.
- Recursos por VM: 4 vCPU, 6 GiB, disco overlay de 40 GiB, `timeout` de 60 minutos (el job más largo dura ~47).
- Nada del host se monta en la VM (ni carpetas compartidas ni el socket de Docker).

## Pasos (acción manual del dueño, en orden)

Cada paso tiene vuelta atrás. Hasta el paso 6 el runner actual sigue funcionando igual.

1. **Comprobar KVM.** `ls -l /dev/kvm` y `grep -cE 'vmx|svm' /proc/cpuinfo` (mayor que 0). Si no hay, parar:
   ver "Cuándo revisar".
2. **Paquetes.** `sudo apt install qemu-kvm libvirt-daemon-system virtinst cloud-image-utils`.
   Vuelta atrás: `sudo apt remove` de los mismos.
3. **Imagen base.** Bajá la imagen cloud oficial de Ubuntu 24.04 y verificá su `SHA256SUMS` firmado
   (`gpg --verify SHA256SUMS.gpg SHA256SUMS`, después `sha256sum -c --ignore-missing SHA256SUMS`). Copiala a
   `/var/lib/travelmap-ci/base.qcow2`, `chmod 0444`. Instalale una vez, con `virt-customize`, Docker, el
   runner de GitHub en la versión y el hash que figuran en `deploy/selfhost/runner/install.sh`, y los
   paquetes que hoy pide `docs/SELF-HOSTED-RUNNER.md`. Renovarla es repetir este paso con un nombre nuevo
   (`base-AAAAMMDD.qcow2`) y apuntar el servicio a ese archivo; la anterior queda para volver atrás.
4. **Red aislada.** Definí `tplan-ci` (`virsh net-define`, NAT, una subred que no choque con la LAN, por
   ejemplo `10.213.0.0/24`) y una tabla nftables `inet travelmap_ci` sobre esa interfaz con las reglas del
   diseño. Probala con una VM a mano: `curl -sI https://github.com` responde, `curl -m 3 http://<IP LAN del
   host>:28081` y `curl -m 3 http://100.100.100.100` no. Vuelta atrás: `virsh net-destroy tplan-ci` y
   `nft delete table inet travelmap_ci`.
5. **Servicio por job.** Un `travelmap-runner-vm.service` de root que repite: pedir el JIT config con el
   mismo llamado que `deploy/selfhost/runner/jit-runner.sh` (token desde `/etc/travelmap-runner/jit-token`,
   por archivo de headers), `qemu-img create -f qcow2 -F qcow2 -b base.qcow2 job.qcow2`, `cloud-localds` con
   el JIT config en el `user-data` (archivo 0600, nunca en argv), `virt-install --transient --import
   --network network=tplan-ci --memory 6144 --vcpus 4 --noautoconsole --wait 60`, y borrar `job.qcow2` y el
   seed siempre (`trap`). Probalo una vez a mano con `--once` antes de habilitarlo.
6. **Cambio de runner.** `sudo systemctl disable --now travelmap-runner-jit.service` (o el persistente) y
   `sudo systemctl enable --now travelmap-runner-vm.service`. Labels iguales a los de hoy, así los workflows
   no cambian.

Cómo verificás: en Settings > Actions > Runners aparece un runner por job y desaparece al terminar;
`virsh list --all` queda vacío entre jobs; `ls /var/lib/travelmap-ci` muestra sólo la imagen base; dentro de
un job, `uname -r` es el kernel de la imagen y no el del host, y `cat /proc/1/cgroup` no muestra las
unidades del host. Corré el workflow CI a mano (Run workflow) y compará la duración con la de antes.

Vuelta atrás: `sudo systemctl disable --now travelmap-runner-vm.service` y volver a habilitar el runner de
antes (paso 6 de `ops-03-runners-efimeros.md`). La imagen base y la red pueden quedar, no hacen nada solas.

## Qué no cambia

- Los PR y Dependabot siguen en runners de GitHub (ola 3): nunca llegan a una VM propia.
- El deploy no usa este runner: lo hace el host solo con el modelo pull.
- Los secretos de `.env` no existen dentro de la VM.
