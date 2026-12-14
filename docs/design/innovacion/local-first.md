# Local-first

Estado: **solo ficha**.
Origen: anexo 02 Innovación 7, anexo 04 Innovación 7 y 8, anexo 13 X-DB-3. Citas: README, C-11, C-12.
Relacionados: `docs/design/editor-persistent-queue.md` (cola persistida del editor, pospuesta) y
`docs/design/COLLABORATION.md` (colaboración actual por roles).

## Ficha
- **Hipótesis:** si el viaje vive primero en el dispositivo y se sincroniza después ("local-first", Kleppmann
  et al., 2019, C-11), la edición offline durante el viaje y la colaboración dejan de perder cambios.
- **Primer experimento:** el paso chico primero: la cola persistida del editor de `editor-persistent-queue.md`
  (outbox en IndexedDB, rehidratar al montar). Recién después, en una rama descartable, sincronizar sólo las
  actividades de un viaje con un motor de sync o un CRDT de secuencia para el orden.
- **Métrica:** 0 cambios perdidos en 50 escenarios aleatorios de edición offline en dos dispositivos
  (property-based); tamaño de bundle agregado.
- **Riesgo:** alto. Complejidad nueva, permisos por fila que hay que replicar en el cliente, migración de la cola
  actual y peso del cliente. Las opciones concretas de motor que nombra el anexo 02 (ElectricSQL, Zero, PGlite)
  no las revalidé (C-12): elegir motor exige revisarlas y es una dependencia nueva.
- **Dependencias:** `event-sourcing.md` (log de cambios como base de sync), `rls.md` (permisos por fila
  coherentes), y que el dueño confirme la colaboración en tiempo real como prioridad.
