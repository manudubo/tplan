# 10. UX/UI: lo que vimos en producción y cómo profundizar

Escrito el 2026-12-17. Tiene dos partes: las observaciones de la revisión de producción de ese día, en modo solo
lectura, y un programa para profundizar en UX/UI ahora que las tres rondas del plan de acción están en `main`.

## Origen y enfoque

La auditoría salió de un pedido del dueño del 11 de diciembre. Primero se hizo una auditoría de seguridad y operación
([00](../../audits/2026-12-12-auditoria-completa/00-auditoria-inicial.md)). Después el dueño pidió ampliarla con el
foco puesto en UX/UI. Pidió validar todos los flujos, botones, vistas, imágenes, colores y contenedores. Quería una
web simple, intuitiva, moderna y minimalista, con animaciones fluidas, fácil para planificar un viaje y optimizada para
los navegadores móviles. Pidió también tomar como referencia las webs líderes en UX/UI, evaluar otros frameworks,
revisar cada línea del repo y sumar algo de pentesting, agentes de IA e innovación en UX/UI, IdP, backend y base de
datos.

Se cubrió así:

- **Recorrido en vivo:** una copia local del stack real, recorrida con Playwright en WebKit, Chromium y Firefox, en
  claro, oscuro y movimiento reducido ([01](../../audits/2026-12-12-auditoria-completa/01-ux-ui-en-vivo.md)).
- **Referentes y stack:** 22 patrones de referencia, un checklist de 52 ítems y una matriz de stack
  ([02](../../audits/2026-12-12-auditoria-completa/02-referentes-ux-y-stack.md)).
- **Lectura de código:** 13 revisiones de código por área.
- **Producción:** un contraste con una cuenta descartable
  ([14](../../audits/2026-12-12-auditoria-completa/14-contraste-produccion.md)).

El plan de acción ejecutó la ola 4 (UX, accesibilidad y calidad) y el spike de Svelte 5, que recomendó quedarse con
el kit propio.

Lo que quedó más débil:

1. **Sin capturas de los cambios visuales:** los cambios visuales de las rondas 1 a 3 no tienen capturas del skill
   ui-review. El entorno de trabajo no podía bajar los navegadores de Playwright
   ([15](../../audits/2026-12-12-auditoria-completa/15-estado-ejecucion.md), acción 12).
2. **E2E escritos y sin correr:** varios E2E de UX quedaron así (UX-03, cola del editor, colaboración).
3. **Sin métricas en producción:** nada se volvió a medir en producción después del despliegue. Siguen sin medir
   los toques para planificar, el LCP y el CLS.
4. **Ideas del rediseño solo en papel:** el rediseño de los anexos 01 y 02 se quedó en principios y descripciones.
   Hablan del mapa como lienzo, del banco de lugares, del sistema de motion y de los temas por portada, pero no hay
   prototipos.

## Observaciones en producción (2026-12-17)

Revisión pasiva desde un navegador remoto, sin iniciar sesión, sobre el commit desplegado 8429984 (#241).

| # | Observación | Severidad | Dónde mirar |
|---|---|---|---|
| P-01 | Los datos del demo mezclan idiomas. En inglés aparecen "Parque Maruyama", "Santuario Yasaka", "Templo Komyo-in", "Templo Tenryu-ji", "Mercado Nishiki" y "Puente Shijo". En español quedan sin traducir "Pontocho Alley", "Kamo River" y las notas "Free day", "To be defined", "Recommended at night", "Traditional geisha street" y "Very crowded". | media | `frontend/src/data/itinerary.ts` y `maps.ts`. El backend ya traduce las notas del seed (`backend/src/db/seed-notes.ts`, `SEED_LOCALE`), pero el demo público del frontend no. |
| P-02 | Las páginas de ciudad en español arrancan en inglés y cambian unos segundos después: "Skip to main content", "Filter by day", "6 days", "Activities", "Sun 8". El menú ya está en español en el primer render. | media | Render inicial de la página de ciudad. Hipótesis sin verificar: el HTML de la ciudad se genera en inglés y se traduce después del primer pintado. |
| P-03 | Clima, noticias y eventos muestran "no disponible" en menos de 2 s, con Reintentar. Los mosaicos del mapa sí cargan. Desde el navegador remoto no se pudo distinguir una falla real de un bloqueo de red de ese navegador. | a confirmar | `frontend/src/modules/widgets.ts` (Open-Meteo y proxies RSS). Probar desde un dispositivo propio. |
| P-04 | En el mapa de la ciudad conviven los números de todos los días (varios "1", "2", "3") mientras no se filtra por día. Se entiende por el color, pero cuesta leerlo cuando los marcadores se superponen. | baja | Mapa de ciudad, sin filtro de día. Opción: atenuar los días no elegidos o agrupar marcadores cercanos. |
| P-05 | La atribución de Leaflet queda en inglés ("contributors") con la app en español. | baja | Control de atribución del mapa. |
| P-06 | Pasa: home, ciudad, privacidad y "Mis viajes" sin sesión cargan. El login de Keycloak usa el tema de TPlan con PKCE S256. El cambio de idioma queda guardado. `/api/health` responde ok y el agente está apagado (404 problem+json). | ok | - |

No se revisó lo que pide sesión iniciada (crear viaje, editar, compartir, perfil). Para eso hace falta una cuenta de
prueba; crearla es un paso del dueño.

## Cómo profundizar en UX/UI

En orden. Cada paso deja algo medible, y el siguiente se apoya en lo que mide el anterior.

### 1. Línea de base en producción (una sesión)

- **Capturas que faltan:** son las capturas de ui-review pendientes, tomadas en 390, 768, 1280 y 1920 px, en claro y
  oscuro, en los dos idiomas, sobre todas las vistas, con y sin sesión iniciada. El navegador remoto llega a
  producción, así que esto se puede hacer desde aquí con una cuenta de prueba.
- **Cinco tareas núcleo cronometradas:**
  1. Crear un viaje a Kioto de 5 días.
  2. Cargar 3 lugares por día.
  3. Reordenar un día.
  4. Compartir con un editor.
  5. Abrir el viaje sin conexión.

  Por tarea: toques, textos escritos, tiempo y errores. La referencia de UX-03 era de unos 37 toques y 17 textos, con
  un objetivo de unos 20 toques.
- **Web Vitals en un móvil medio:** LCP, INP y CLS en el dashboard, el editor y el perfil. En la auditoría daban un
  LCP de unos 3 s y un CLS de 0,27 a 0,32. Esto incluye la medición pendiente de `VITE_VT_EXPECT_MAP`.
- **Resultado:** un anexo de producción con números, para comparar contra la auditoría.

### 2. Evaluación heurística y de accesibilidad por vista

- **Heurísticas de Nielsen y WCAG 2.2 AA:** una ficha por vista que las puntúa, con severidad.
  - **Criterios nuevos de WCAG 2.2:** foco no tapado, tamaño de objetivo y arrastre con alternativa.
  - **Lector de pantalla:** VoiceOver en iOS y TalkBack en Android.
  - **Teclado:** pasada completa.
  - **Entrada en japonés:** IME (FM2-01, FM2-02).
- **Contenido:** voz y tono, idioma mezclado (P-01, P-02) y mensajes de error y de estado vacío.

### 3. Benchmark dirigido, no general

- **Tareas comparadas:** las cinco tareas del paso 1, en dos o tres planificadores de viaje y en una app de mapas
  líder, con los mismos toques medidos.
- **Resultado:** una tabla por tarea con el patrón que gana y el costo de adoptarlo.

### 4. Prototipos de las ideas grandes del rediseño

Cada una detrás de un flag y medida contra las tareas del paso 1:

- **Banco de lugares sin día, con arrastre a los días y UI optimista.** Es la que más promete bajar los toques de
  planificar.
- **El mapa como lienzo:** elegir el día en el mapa y agregar desde el mapa. Incluye la decisión pendiente del mapa
  vectorial (V4-09, unos 445 kB).
- **Sistema de motion:**
  - Tokens de duración y curva.
  - Transiciones solo con `transform` y `opacity`.
  - View Transitions de reordenar y cambiar de día.
  - Respeto de `prefers-reduced-motion`.
- **Temas a partir de la portada del viaje,** con contraste calculado en OKLCH y test automático.

### 5. Que la calidad visual no vuelva a depender de una persona

- **Agente de UX en CI** (anexo 13): por PR, Playwright saca capturas de las vistas tocadas, las compara con la línea
  base y corre axe. Comenta, sin bloquear al principio.
- **Presupuestos:** de bundle y de Web Vitals, con alerta en CI.

### 6. Usuarios reales

- **Prueba con personas:** tres o cuatro personas del círculo del dueño hacen las cinco tareas en su teléfono, en
  voz alta. Es lo único que ningún análisis reemplaza.

## Ronda 4 (2026-12-17): lo que se ejecutó

Siete líneas de trabajo en paralelo, integradas en la rama `claude/clever-hypatia-ntv99h` (merge 0efda694). Suites
completas en verde después de integrar: frontend 384 archivos y 10390 tests, backend 164 y 5161, `tsc -p tests`, MCP,
scripts de agentes y QA, deploy 1147, runner 169 y revisión de UX 17. Nada de esto está desplegado.

| Línea | Qué quedó | Estado |
|---|---|---|
| P-01 idioma del demo | El demo sigue el idioma de la app. Las cadenas de `itinerary.ts` quedan como claves estables (Maps, seed, enlaces ya compartidos) y el texto por idioma vive en `data/demoText.ts` y `demoText.es.ts`, cargado solo en páginas en español. La búsqueda encuentra por clave y por el nombre en el otro idioma. El seed usa los mismos nombres. | hecho, con tests |
| P-02 primer pintado | Causa: el HTML de cada página sale en inglés y el script lo reemplaza recién cuando cargan, uno tras otro, los textos en español. Arreglo: un script en línea en las 16 páginas oculta el texto traducible hasta que llega el español (máximo 8 s), pone el título correcto y precarga los textos en paralelo. | hecho, con tests |
| P-03 widgets | La CSP no era la causa. Noticias y eventos dependían de un proxy público gratuito (allorigins). Ahora las páginas demo los piden a una ruta pública nueva del backend, `GET /api/public/city-feed`, que solo acepta las 8 ciudades del demo y tiene límite por IP. El mensaje de error dejó de culpar a la conexión del usuario. Lo más probable es que la falla en bloque del 17 haya sido la red del navegador remoto. | hecho, con tests; necesita despliegue |
| P-04 marcadores | Con varios días y ninguno elegido, los marcadores son cuadrados chicos del color del día, sin número. Al elegir un día, ese día se ve con números y el resto atenuado. El área táctil no cambia. | hecho, con tests |
| P-05 atribución | "colaboradores de OpenStreetMap" en español. | hecho, con tests |
| Sistema de motion | Tokens de duración y curva en `core.css`, unas 50 transiciones migradas y un test que falla ante duraciones sueltas o propiedades de layout. Detrás de `VITE_FEATURE_MOTION_V2`: View Transitions al cambiar de día, al soltar una parada y al cerrar un sheet. Nota: [MOTION-SYSTEM.md](../MOTION-SYSTEM.md). | hecho, flag apagado |
| Tema por portada | Color del viaje tomado de la portada subida, con contraste AA calculado en OKLCH y probado en 720 semillas. Solo en la tarjeta del viaje, la cabecera y la barra del editor. Nota: [COVER-THEME.md](../COVER-THEME.md). | hecho, flag `VITE_FEATURE_COVER_THEME` apagado |
| Banco de lugares | Tabla `bank_places` (migración 0039, hasta 200 ideas por viaje), rutas `/api/trips/:id/bank` con If-Match e Idempotency-Key, exportación v6 y roles. En el editor: "Ideas (n)", "Pasar a un día...", "Quitar" con deshacer y "Repartir en los días". Toques de Kioto calculados del código: 24 a 21 escribiendo, 23 a 20 con sugerencias. Nota: [PLACE-BANK.md](../PLACE-BANK.md). | hecho, flag `VITE_FEATURE_PLACE_BANK` apagado; E2E escrito, sin correr |
| Revisión de UX en CI | Workflow por PR en runners de GitHub: capturas en 4 anchos, claro y oscuro, axe y comparación con líneas base, y un comentario en el PR. Apagado hasta `UX_REVIEW_ENABLED=true`. Guía: [ux-review-ci.md](../../practices/ux-review-ci.md). | escrito, sin correr |
| Evaluación y benchmark | [Heurística y WCAG 2.2 por vista](../ux-ronda-4/heuristica-wcag22.md): sin hallazgos de severidad 3 o 4; las fallas de 2.2 son foco tapado (2.4.11) en el selector Plan/Mapa, la fila fija de "Crear viaje" y la barra inferior, y entrada redundante (3.3.7) en "Redactarlo con IA". [Protocolo de las cinco tareas](../ux-ronda-4/tareas-nucleo.md). [Benchmark](../ux-ronda-4/benchmark-tareas.md): TPlan va adelante en reordenar, a la par en crear y sin conexión, y atrás en compartir (no avisa a quien se invita). | hecho, documentos |
| Línea base pública | Capturas sin sesión de producción, antes de desplegar esta ronda: inicio en 1280 claro y oscuro, Kioto en 500 y 1280. Muestran P-01, P-04 y P-05 tal como estaban. Guardadas fuera del repo, en la carpeta compartida del proyecto (`tplan/ux-baseline-2026-12-17`). | parcial: faltan 768 y 1920 y las vistas con sesión |

Decisiones que tomé en esta ronda:

- El demo público sigue el idioma de la app. Los nombres de ciudades y hoteles quedan como están.
- El presupuesto `largestJs` sube de 52499 a 52600 bytes: el código de trip-edit no cambió, solo los nombres de los
  chunks que importa.
- El banco de lugares es una tabla aparte, para que `activities.day_id` siga sin nulos y ninguna vista existente vea
  un lugar sin día.
- El tema por portada solo usa portadas subidas; una portada por enlace es otro origen y el canvas no la puede leer.

Pendiente, sin cambios respecto de lo de arriba: capturas de ui-review con los flags encendidos (no hay navegador de
Playwright en este entorno), las cinco tareas medidas en un teléfono real, Web Vitals en producción y la prueba con
usuarios.

## Ronda 5 (2026-12-17): lo que se ejecutó

Pedido del dueño: desarrollar todo el roadmap, llevarlo a `main` y dejar las funciones prendidas. Doce líneas en
paralelo (fichas 1 a 9 aparte, en sus fichas), integradas en `claude/clever-hypatia-ntv99h` y llevadas a `main`.

| Línea | Qué quedó | Estado |
|---|---|---|
| Aviso al invitado | Mail único en el idioma de quien invita, con límites por dueño, destinatario y viaje, sin revelar si la dirección tiene cuenta. Enlace de invitación con rol, vence a los 14 días, revocable, token guardado como SHA-256 (migración 0040). Nota: [INVITATIONS.md](../INVITATIONS.md). | prendido (`INVITE_EMAIL_ENABLED`, `FEATURE_INVITE_LINK`) |
| Heurística, editor y planificador | 17 hallazgos arreglados con test: E-01, E-02, N-01 (3.3.7), N-02, C-02, E-04, FP-16, UX-17, UX-23, UX-21, E-08, UX-11, UX-16, UX-22, N-03, N-04, V-02 y V-05. | hecho |
| Heurística, resto de las vistas | 15 hallazgos: K-01 a K-05 en el tema de login v6, C-02 a C-04, L-01, D-04, B-01, B-02, R-01, N-02 y FP-08. | hecho; el tema v6 necesita reconstruir Keycloak |
| Mapa como lienzo | Chips de día sobre el mapa, "agregar acá" con toque largo, clic derecho o tecla de menú (nombre por `GET /api/geocode/reverse`), resultados e ideas dibujados en el mapa, con alternativas por lista. Nota: [MAP-CANVAS.md](../MAP-CANVAS.md). | prendido (`FEATURE_MAP_CANVAS`) |
| Banco de ideas, parte 2 | Arrastrar a un día, deshacer "Repartir", editar una idea, volver un lugar a ideas en una transacción, ciudad por idea (migración 0043). | prendido (`FEATURE_PLACE_BANK`) |
| Web Vitals | Presupuestos de laboratorio por vista en CI, medición con y sin `VITE_VT_EXPECT_MAP`, baliza de campo al 10 % sin datos personales. Nota: [web-vitals-budgets.md](../../practices/web-vitals-budgets.md). | prendido; el workflow está escrito, sin correr |

Decisiones que tomé en esta ronda, además de las de cada nota: no adoptar el mapa vectorial por ahora; dejar prendido
por defecto todo lo que no depende de un cambio en vivo, incluidos los de la ronda 4 y la revisión de UX en CI; dejar
apagado lo que rompería producción sin ese cambio (step-up, RLS, token del agente, MCP remoto).

Pendiente: capturas con las funciones prendidas (no hay navegador de Playwright en este entorno), las E2E nuevas
(escritas, sin correr), las cinco tareas medidas en un teléfono real y la validación en producción con las cuentas de
prueba.

## Decisiones del dueño (respondidas el 2026-12-17)

- Cuentas de prueba: `manudubovis+{n}@gmail.com`, las crea el dueño ([guía](../ux-ronda-4/guia-del-duenio.md), paso 2).
- Mapa vectorial: a mi criterio; no por ahora.
- Flags de la ronda 4: prendidos por defecto.
- Aviso al invitado: mail y enlace de invitación.
- Revisión de UX en CI: prendida por defecto.

Acciones manuales: desplegar y correr [tareas-nucleo.md](../ux-ronda-4/tareas-nucleo.md) en un teléfono real, según
la [guía del dueño](../ux-ronda-4/guia-del-duenio.md).
