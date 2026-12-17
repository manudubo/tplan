# Ronda 4: qué hace el dueño, paso a paso

Fecha: 2026-12-17. Son las acciones en vivo que quedaron de la [ficha 10](../roadmap/10-ux-ui-profundizacion.md).
Seguí el orden: cada paso necesita el anterior.

## 1. Llevar la rama a main (GitHub, 2 minutos)

1. Abrí la comparación: https://github.com/manudubo/tplan/compare/main...claude/clever-hypatia-ntv99h
2. Tocá **Create pull request** y después **Create pull request** otra vez.
3. Esperá a que el CI quede en verde y tocá **Squash and merge**.

La rama ya tiene a main adentro (merge de a78b64f5), así que no hay conflictos. Lo que entra a main es la ronda 4 y los
documentos de la auditoría.

## 2. Desplegar en el Legion (Termius, 10 a 15 minutos)

Conectate al Legion como `manu` y pegá esto, un bloque por vez.

**2.1. Dejar la copia en main y sin cambios sueltos.**

```bash
cd ~/travelmap
git status --short
```

Si ese comando lista archivos (el 13 de diciembre una sesión dejó cambios en `deploy/selfhost/` que no van),
guardalos en un parche y descartalos:

```bash
cd ~/travelmap
git diff > ~/travelmap-cambios-sueltos-2026-12-17.patch
git checkout -- .
```

Después, en cualquier caso:

```bash
cd ~/travelmap
git switch main
git status --short
```

El último `git status --short` no tiene que mostrar nada.

**2.2. Encender los flags que recomiendo.**

| Flag | Recomendación | Por qué |
|---|---|---|
| `FEATURE_MOTION_V2` | encender | Bajo riesgo: si el navegador no tiene View Transitions o la persona pidió menos movimiento, no cambia nada. |
| `FEATURE_PLACE_BANK` | encender | Es lo que más baja los toques de planificar. La migración 0039 se aplica igual con el flag apagado. Lo pruebo con las cuentas de prueba apenas despliegues. |
| `FEATURE_COVER_THEME` | dejar apagado | Primero lo pruebo con portadas reales en una cuenta de prueba. Fotos con personas o con mucho rojo o verde pueden dar un color que confunda. |

```bash
cd ~/travelmap/deploy/selfhost
for k in FEATURE_MOTION_V2 FEATURE_PLACE_BANK; do
  if grep -q "^$k=" .env; then sed -i "s/^$k=.*/$k=true/" .env; else echo "$k=true" >> .env; fi
done
grep -E '^FEATURE_(MOTION_V2|PLACE_BANK|COVER_THEME)=' .env
```

El último comando muestra solo esas líneas (ningún secreto). Tiene que decir `FEATURE_MOTION_V2=true` y
`FEATURE_PLACE_BANK=true`.

**2.3. Actualizar.**

```bash
cd ~/travelmap/deploy/selfhost
./scripts/update.sh
```

Hace backup, `git pull`, reconstruye, migra la base (0039) y corre el smoke test. Termina bien si no dice
`UPDATE FINISHED BUT THE LIVE SITE FAILED`. Si en "Keycloak configuration changes" aparece un plan con cambios, no
lo apliques: mandame la salida (la ronda 4 no toca Keycloak).

**2.4. Comprobar.** Abrí https://legion-server.tailad4a36.ts.net/version.json: el commit tiene que ser el del merge
del paso 1.

**Volver atrás un flag:** cambiá `true` por `false` en el comando de 2.2 y corré
`cd ~/travelmap/deploy/selfhost && ./scripts/update.sh --no-pull`.

## 3. Cuentas de prueba (5 minutos)

Abrir una cuenta en un sitio es un paso que siempre hace la persona, aunque me des el OK, así que estas dos las creás
vos. Desde el teléfono o la compu, en https://legion-server.tailad4a36.ts.net, **Crear cuenta**:

- `manudubovis+tplan1@gmail.com`
- `manudubovis+tplan2@gmail.com`

Verificá cada una con el mail que llega a tu Gmail. Usá una contraseña que recuerdes: cuando inicie sesión, la app te
muestra un formulario para que la escribas vos, yo no la veo. Si el sitio ofrece entrar con un código por mail, uso
ese y no hace falta la contraseña.

## 4. Revisión de UX en CI (1 minuto, opcional pero recomendado)

Qué es: en cada pull request, GitHub saca capturas de las pantallas que el PR toca (en 4 anchos, claro y oscuro),
revisa accesibilidad y deja un solo comentario con lo que encontró. Corre en máquinas de GitHub, no en el Legion, y en
un repo público no cuesta nada. No bloquea el merge.

Para encenderla, después del paso 1: en GitHub, **tplan > Settings > Secrets and variables > Actions > pestaña
Variables > New repository variable**, nombre `UX_REVIEW_ENABLED`, valor `true`, **Add variable**.

## 5. Medición en el teléfono (20 minutos)

Hacelo después de los pasos 2 y 3, con `manudubovis+tplan1`.

1. Iniciá sesión en el teléfono y creá un viaje cualquiera (así el panel no aparece vacío).
2. Empezá a grabar la pantalla (iPhone: Centro de control; Android: grabador de pantalla).
3. Hacé las cinco tareas, una por vez, leyendo la consigna antes de empezar:
   - (a) "Creá un viaje a Kioto de 5 días."
   - (b) "Agregá 3 lugares a cada día." Si ves "Ideas", podés usarlo.
   - (c) "En el día 2, pasá el tercer lugar al primer puesto."
   - (d) "Compartí el viaje con manudubovis+tplan2@gmail.com para que pueda editarlo."
   - (e) Poné el teléfono en modo avión y abrí el viaje.
4. Cortá la grabación.
5. Mandame en el chat, por tarea: cuánto tardaste, si la completaste, un número del 1 al 7 de qué tan fácil fue y lo
   que te hizo dudar. El video guardalo; sirve para contar toques en la próxima ronda.

El protocolo completo está en [tareas-nucleo.md](tareas-nucleo.md).
