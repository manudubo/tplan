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

## Decisiones del dueño

- Cuenta de prueba en producción para los pasos 1 y 2 (crearla es tuyo).
- Hasta dónde llegar con el mapa vectorial (unos 445 kB) antes del paso 4.
- Si el demo público debe seguir el idioma de la app (P-01) o quedar como un viaje real escrito en un idioma.
