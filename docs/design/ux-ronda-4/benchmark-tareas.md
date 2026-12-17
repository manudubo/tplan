# Benchmark de las cinco tareas núcleo

Fecha: 2026-12-17. Ronda 4 de UX/UI. Compara las mismas cinco tareas de [tareas-nucleo.md](tareas-nucleo.md) con
productos líderes, para decidir qué patrón adoptar en TPlan y cuánto cuesta.

## Con qué se compara y por qué

| Producto | Rol en la comparación | Por qué este |
|---|---|---|
| **Wanderlog** | Planificador líder | Es el más parecido a TPlan: itinerario por días, lugares en un mapa, colaboración y uso sin conexión |
| **TripIt** | Planificador líder | Es el de referencia para organizar un viaje ya reservado, con fechas, permisos al compartir y uso sin conexión |
| **Google Maps, listas guardadas** | Planificador de uso masivo | Es el camino que la mayoría ya conoce para juntar lugares, ordenarlos, compartirlos y bajarlos sin conexión |
| **Google Drive, cuadro "Compartir"** | Referencia de interacción | Es el estándar de hecho para invitar a alguien con un rol. Solo se usa para la tarea (d) |

Se descartó **Google Travel / Trips**: Google eliminó los resúmenes de viaje en 2023 (Skift, nota del 2023-05-11, F10). No tiene sentido copiar un flujo que su dueño dio de baja.

## Método y límites

- **Solo fuentes publicadas:** cada dato sale de la ficha de la tienda o de la ayuda oficial del producto, leída el
  2026-12-17 con una herramienta de lectura web. No hay navegador ni teléfono en este entorno: **no se usó ninguna de
  las apps**. Cuando la copia leída tenía otra fecha de guardado, se anota.
- **Sin conteos inventados:** no se publica ningún número de toques medido. Donde aparece un número, es un **estimado**
  contado sobre los pasos que la propia ayuda enumera, con las reglas de conteo de [tareas-nucleo.md](tareas-nucleo.md)
  y sin contar el texto. Los pasos reales pueden ser más.
- **"Sin verificar":** marca lo que no se pudo confirmar en una fuente oficial.
- **Las citas son datos:** se copian cortas, en inglés como están publicadas.

## Fuentes

| Id | Fuente | Dirección | Leída |
|---|---|---|---|
| F1 | Wanderlog, ficha en App Store | https://apps.apple.com/app/id1476732439 | 2026-12-17 (copia guardada del 2026-12-11) |
| F2 | Wanderlog, preguntas frecuentes | https://wanderlog.com/blog/faq | 2026-12-17 (copia guardada del 2026-12-17) |
| F3 | Wanderlog, formulario de creación | https://wanderlog.com/plan/create | No se pudo leer: el sitio bloquea a lectores automáticos (robots.txt). **Sin verificar** |
| F4 | TripIt ayuda, compartir un viaje desde la app | https://help.tripit.com/en/support/solutions/articles/103000063347 | 2026-12-17 |
| F5 | TripIt ayuda, agregar un viaje y planes | https://help.tripit.com/en/support/solutions/articles/103000063297 | 2026-12-17 |
| F6 | TripIt ayuda, uso sin conexión | https://help.tripit.com/en/support/solutions/articles/103000063436 | 2026-12-17 (copia guardada del 2026-12-16) |
| F7 | Google Maps ayuda, listas | https://support.google.com/maps/answer/7280933 | 2026-12-17 (copia guardada del 2026-12-14; pasos de Android) |
| F8 | Google Maps ayuda, mapas sin conexión | https://support.google.com/maps/answer/6291838 | 2026-12-17 (copia guardada del 2026-12-16) |
| F9 | Google Drive ayuda, compartir archivos | https://support.google.com/drive/answer/2494822 | 2026-12-17 (copia guardada del 2026-10-24) |
| F10 | Skift, nota sobre el retiro de los resúmenes de viaje de Google | La dirección exacta no quedó registrada en esta sesión: buscar "Skift Google trips 2023" | 2026-12-17 (nota publicada el 2023-05-11) |

## (a) Crear un viaje a Kioto de 5 días

| Producto | Cómo lo hace | Estimado sobre la ayuda | Fuente |
|---|---|---|---|
| Wanderlog | La página pública muestra solo "Start planning". El formulario que sigue (destino, fechas) no se pudo leer. Permite planificar en la web sin cuenta (F2) | **Sin verificar** | F2, F3 |
| TripIt | Botón "+", fechas y destino, "Save". Además, reenviar el mail de una reserva a plans@tripit.com arma el viaje solo | 3 pasos más las fechas, **estimado** | F5 |
| Google Maps | No tiene viaje con fechas: se crea una lista ("You", ícono de guardar, "New list") con nombre | 3 toques y 1 texto, **estimado**; sin fechas | F7 |
| TPlan hoy | "Nuevo viaje", "¿A dónde vas?", elegir Kioto, "5 días", "Crear viaje" | 4 o 5 toques y 1 texto, contado en el código | [tareas-nucleo.md](tareas-nucleo.md) |

**Patrón ganador:** destino y fechas en una sola pantalla, con el resto completado solo. TPlan ya lo tiene desde REF-03
y está a la par o mejor que lo que muestran las ayudas. La idea de TripIt de crear el viaje desde el mail de una reserva
es la única que baja el costo a cero, pero exige leer el correo de la persona.

**Costo de adoptarlo en TPlan:** nada que copiar para el camino principal. Dos ajustes chicos salen de la evaluación
heurística: los atajos de inicio a la vista (N-04) y pasar destino y fechas al planificador con IA (N-01), cada uno de
pocas horas. Importar desde una reserva es una función nueva (correo entrante, lectura de reservas y privacidad):
**alto**, y no se recomienda en esta ronda.

## (b) Agregar 3 lugares a cada día

| Producto | Cómo lo hace | Estimado sobre la ayuda | Fuente |
|---|---|---|---|
| Wanderlog | "Add a place" al pie de cada lista o día, se escribe y se elige. "Every time you add a place to visit, it's immediately pinned" en el mapa. Mover varios lugares a la vez: casillas y "Move to" | 1 o 2 toques y 1 texto por lugar, **estimado** | F1, F2 |
| TripIt | "+", el tipo de plan, los datos y "Save". Pensado para reservas, no para una lista de lugares a visitar | 3 toques o más y varios textos por plan, **estimado** | F5 |
| Google Maps | Desde la ficha de un lugar: "Save" y elegir la lista. No hay días | 2 toques por lugar, más la búsqueda, **estimado** | F7 |
| TPlan hoy | Buscador del día con foco automático: escribir y tocar el resultado. Sugerencias con "+ Agregar" | 1 toque y 1 texto por lugar, o 1 toque con una sugerencia | [tareas-nucleo.md](tareas-nucleo.md) |

**Patrón ganador:** un campo "Agregar un lugar" al pie del día, que se queda abierto para el siguiente, y el pin que
aparece en el mapa en el momento (Wanderlog). TPlan ya tiene las dos cosas.

Lo que TPlan no tiene es **mover varios lugares a otro día de una vez** (casillas y "Move to" de Wanderlog, F2). Hoy
eso se hace de a uno con "Mover a otro día". Sirve para repartir 15 lugares en 5 días.

**Costo de adoptarlo en TPlan:**

- Arreglar el choque entre sugerencias y teclado (E-02: no devolver el foco al buscador después de una sugerencia):
  **bajo**, un cambio en `addPlace` y una prueba.
- Sugerencias dentro del buscador vacío (E-03): **medio**, toca el compositor y la accesibilidad del combobox.
- Selección múltiple y "Mover a": **medio a alto**. Necesita un modo de selección con su barra, que se puede montar
  sobre el modo reordenar (WP-14), y un endpoint en lote o N llamadas en la cola. Conviene medir (b) antes, para ver si
  hace falta.

## (c) Reordenar un día

| Producto | Cómo lo hace | Estimado sobre la ayuda | Fuente |
|---|---|---|---|
| Wanderlog | "Rearrange the order of places easily by drag-and-drop", y un optimizador de ruta que propone el orden | 1 arrastre, **estimado**. La alternativa sin arrastre no está documentada: **sin verificar** | F1 |
| TripIt | Los planes se ordenan por fecha y hora. No hay un orden manual documentado | **Sin verificar** | F5 |
| Google Maps | "Edit", activar "Customize list order", arrastrar el asa y "Save" | 3 toques y 1 arrastre, **estimado** | F7 |
| TPlan hoy | Arrastre del asa; modo reordenar con "Subir" y "Bajar"; menú "Más" de la fila; "Ordenar por cercanía" | 2 toques con arrastre, 4 sin arrastre | [tareas-nucleo.md](tareas-nucleo.md) |

**Patrón ganador:** arrastre directo del asa siempre visible (Wanderlog) más una propuesta automática de orden por
cercanía. Google Maps exige entrar a un modo de edición y guardar, que es más lento.

TPlan tiene las dos cosas y además una alternativa sin arrastre que pide WCAG 2.5.7 y que ninguna de las ayudas leídas
documenta. **En esta tarea TPlan ya está adelante en lo que se puede verificar.**

**Costo de adoptarlo en TPlan:** nada nuevo. El riesgo real es que el selector flotante Plan | Mapa tape la zona de
destino del arrastre (E-01). Pasarlo a la barra fija es de costo **bajo a medio**, y es lo que más ayuda a esta tarea.

## (d) Compartir con alguien que edite

| Producto | Cómo lo hace | Estimado sobre la ayuda | Fuente |
|---|---|---|---|
| Wanderlog | "Share", elegir "Can edit" o "Can view", y copiar el enlace o invitar por mail. "Like for Google Docs, everyone can collaborate in real-time" | 3 o 4 toques y 1 texto, **estimado** | F1, F2 |
| TripIt | Abrir el viaje, ícono de compartir, "Invite", email y permiso ("Can view", "Can edit", "Can edit and is traveling"), "Send". No dice si quien recibe necesita cuenta | 4 o 5 toques y 1 texto, **estimado** | F4 |
| Google Maps | En la lista: "Invite collaborators", o "Sharing options" y "Invite editors". Se comparte un enlace | 2 o 3 toques, **estimado** | F7 |
| **Google Drive** (referencia) | "Compartir", escribir el email, elegir el rol en un menú al lado del campo ("Lector", "Comentador", "Editor"), "Enviar". Avisa por mail a quien recibe | 3 o 4 toques y 1 texto, **estimado**. El rol por defecto no se indica en la ayuda | F9 |
| TPlan hoy | Ícono sin texto, bajar hasta "Personas en este viaje", email, select "Rol" (arranca en "Lector"), "Invitar". **No manda mail**: la persona tiene que avisar por su cuenta | 5 o 6 toques y 1 texto | [tareas-nucleo.md](tareas-nucleo.md) |

**Patrón ganador:** el de Drive, que Wanderlog y TripIt repiten. Tiene tres partes:

- un solo cuadro "Compartir" que se abre desde un botón con texto;
- el email y el rol en una misma fila, con el rol como un control de un toque;
- un aviso automático a quien recibe, con enlace directo al viaje.

Wanderlog suma un enlace para copiar ("Can edit" o "Can view").

**Costo de adoptarlo en TPlan:**

- **Bajo:** texto visible en el botón de compartir (E-04); control segmentado "Puede ver" / "Puede editar" en vez del
  select (E-05); llevar la sección de personas al principio del paso Compartir.
- **Medio a alto:** el mail a quien recibe. Necesita un servicio de envío, plantillas en los dos idiomas, límites
  contra abuso y una decisión de privacidad. Hoy el producto dice a propósito "No le escribimos". Es una decisión del
  dueño, no de diseño.
- **Medio:** un "Copiar enlace de invitación" para editar, que se pueda mandar por cualquier chat. Resuelve casi todo
  lo del mail sin mandar mails, pero hay que cuidar que el enlace no sirva para cualquiera: solo para la dirección
  invitada, que ya tiene que iniciar sesión.

## (e) Abrir el viaje sin conexión

| Producto | Cómo lo hace | Estimado sobre la ayuda | Fuente |
|---|---|---|---|
| Wanderlog | "All your plans are automatically stored offline" en la app. Sin paso manual. La FAQ lo limita a la app, no a la web | 0 toques de preparación, **estimado**. El detalle de qué incluye (mapa, adjuntos) está **sin verificar** | F1, F2 |
| TripIt | Funciona sin conexión si la app sigue con sesión. La información es estática: no se actualiza hasta volver a conectarse | 0 toques de preparación, **estimado** | F6 |
| Google Maps | Bajar el mapa de la zona a mano. Además, "Recommended maps" a partir de viajes de Gmail y de Travel, y se actualiza solo con Wi-Fi cuando faltan 15 días o menos | Varios toques para bajar a mano; 0 con la recomendación, **estimado** | F8 |
| TPlan hoy | Copia automática de los últimos 3 viajes que se abrieron, más "Guardar para el viaje" al final de la página del viaje | 2 toques sin conexión; 0 de preparación si se abrió el viaje antes, contado en el código | [tareas-nucleo.md](tareas-nucleo.md) |

**Patrón ganador:** guardar solo, sin pedir nada (Wanderlog, TripIt) y, para lo pesado (el mapa), una oferta en el
momento justo: Google Maps la hace cuando el viaje se acerca.

TPlan ya guarda solo los últimos 3 viajes. Le falta el momento justo: la acción explícita está al final de la página.

**Costo de adoptarlo en TPlan:**

- **Bajo:** un ítem "Guardar para el viaje" en el menú "Más" (V-02); un aviso de una línea en la semana anterior al
  viaje, sujeto a la decisión del dueño sobre no empujar la cuenta regresiva.
- **Bajo:** que el viaje que tiene fecha próxima nunca salga de los 3 guardados, aunque se abran otros.
- **Medio:** guardar los mosaicos del mapa de la zona. Más almacenamiento y respetar los términos del proveedor de
  mosaicos, que hay que leer antes.

## Resumen: qué adoptar y en qué orden

| Tarea | Estado de TPlan frente a los líderes | Patrón a adoptar | Costo | Hallazgo relacionado |
|---|---|---|---|---|
| (a) | A la par o mejor | Atajos de inicio a la vista; la IA con destino y fechas | Bajo | N-01, N-04 |
| (b) | A la par en el camino de búsqueda; peor con sugerencias | El foco no vuelve al buscador después de una sugerencia; sugerencias en el buscador vacío; más adelante, mover varios | Bajo / medio / medio a alto | E-02, E-03 |
| (c) | Adelante (2.5.7) | Ninguno; sacar el selector flotante del camino | Bajo a medio | E-01 |
| (d) | Atrás: más toques y sin aviso a quien recibe | Botón con texto, rol en un toque, enlace de invitación o mail | Bajo / medio / decisión del dueño | E-04, E-05 |
| (e) | A la par en lo automático; la acción explícita está escondida | Acceso desde "Más" y el viaje próximo fijo en la copia | Bajo | V-02 |

Para el dueño:

- **Decisión del dueño:** si TPlan avisa a quien se invita (mail o enlace).
- **Pendiente:** los números de esta tabla son estimados sobre la ayuda publicada. La comparación real necesita correr
  [tareas-nucleo.md](tareas-nucleo.md) en un teléfono y, si se quiere, las mismas tareas en Wanderlog y TripIt con el
  mismo enunciado.
