# Modo viaje (vista "Hoy")

Estado: **ya hecho** (WP-09), con interruptor de build.
Origen: anexo 01 Innovación 6.

## Qué ya está
- `VITE_FEATURE_TODAY` (encendido por defecto): `frontend/src/modules/todayFlag.ts`.
- Tarjeta "Ahora / Siguiente" en `trip.html` con "Cómo llegar", "Abrir en Maps" (y Apple Maps en iOS y macOS),
  hora local del destino y diferencia con casa, marcas "Hecho" en el dispositivo:
  `frontend/src/modules/todayNowCard.ts`, `todayNow.ts`, `todayCard.ts`; atajo "Hoy" en el manifest
  (`frontend/build/todayManifestPlugin.ts`).
- Diseño y criterio: `docs/design/mobile-ux-v2/WP-09-today.md`, `docs/design/mobile-ux-v2/PLAN.md` (WP-09);
  e2e `tests/e2e/mobile-today-view.spec.ts`.

## Ficha (lo que falta respecto del anexo 01)
- **Hipótesis:** durante el viaje, mostrar distancia y tiempo a pie desde la ubicación actual a la próxima
  parada aumenta el uso de "Cómo llegar".
- **Primer experimento:** botón "¿A cuánto estoy?" que pide la ubicación sólo al tocarlo (nunca al abrir) y
  calcula distancia en línea recta en el cliente; nada viaja al servidor.
- **Métrica:** aperturas de la vista Hoy durante un viaje real del dueño y toques en "Cómo llegar" por día.
- **Riesgo:** permisos de ubicación negados para siempre si se piden mal; batería; zona horaria del teléfono
  distinta de la del destino (ya resuelta para la hora mostrada).
- **Dependencias:** WP-10 (offline del viaje) para que funcione sin red.
