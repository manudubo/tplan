# Invitaciones que llegan: e-mail y enlace

Decisión del dueño (2026-12-17): "Si TPlan avisa a quien se invita a un viaje, por mail o con un enlace de invitación.:
Email y posibilidad de generar enlace de invitacion."

Hasta ahora, invitar por dirección guardaba la invitación y el panel decía "No le escribimos: avisale vos". Una dirección
sin cuenta no recibía nada. Esto agrega dos caminos, cada uno detrás de un interruptor apagado por defecto.

## 1. E-mail a la dirección invitada (`INVITE_EMAIL_ENABLED`, backend)

- Al invitar, la dirección recibe un solo e-mail, en el idioma de la interfaz de quien invita, con su nombre, el viaje y
  el rol. Con cuenta: el aviso de siempre (COLLAB-02, `auth/collab-notice.ts`). Sin cuenta: `email/invite-address.ts`,
  botón "Crear mi cuenta" a `dashboard.html` (ahí lo primero es "Crear cuenta"). La dirección no va en el enlace: el
  registro de Keycloak no toma `login_hint` (K-04) y así no queda en URLs ni logs.
- La respuesta (202) es la misma para cualquier dirección; `data.notice` es `email` o `none` y depende solo del
  interruptor, nunca de la dirección. No dice si existe una cuenta.
- Límites: 10 mails por dueño y 3 por destinatario cada 24 h (los de COLLAB-02, contando los de direcciones sin cuenta),
  20 invitaciones por viaje por día, y reinvitar la misma dirección pendiente reenvía como mucho una vez cada 24 h. A una
  dirección que ya aceptó no se le escribe.
- El envío corre en segundo plano después de responder. Si falla, se registra (sin la dirección) y la invitación queda
  igual. El reclamo se marca en la base (`pending_email_invitations.notified_at`, migración 0040) antes de enviar, así
  dos pedidos a la vez no mandan dos mails.
- El correo sale con la configuración de mail del backend (`EMAIL_PROVIDER`, `SMTP_*` o `RESEND_API_KEY`, `MAIL_FROM`),
  la misma de los códigos de inicio de sesión. Keycloak usa el mismo remitente para sus propios mails, pero estos no
  pasan por Keycloak. No hay que configurar SMTP nuevo.
- Apagado: todo como antes (el panel dice "avisale vos").

## 2. Enlace de invitación (`FEATURE_INVITE_LINK`, frontend; backend siempre)

- El dueño elige rol (lector o editor) y "Copiar enlace de invitación": `dashboard.html?join=<token>`. Token de 32 bytes
  al azar; se guarda solo su SHA-256 (`trip_invite_links`, migración 0040) y se muestra una sola vez. Si el portapapeles
  falla, el enlace queda en un campo para copiarlo a mano. Cada pulsación crea un enlace nuevo.
- Vence a los 14 días (la API acepta 1 a 30). Usos: 1 para editor, sin límite para lector (la API acepta 1 a 50).
  Como mucho 20 enlaces vivos por viaje. El dueño ve los vivos y los revoca; revocar es inmediato.
- Solo el dueño crea, lista y revoca (403 `insufficient_role` para editor y lector, 404 para el resto). Al pasar el viaje
  a otro dueño, sus enlaces se borran.
- Abrir el enlace: el dashboard saca el token de la dirección al instante (`history.replaceState`) y lo guarda en
  `sessionStorage` de esa pestaña por una hora. Con sesión, entra (`POST /api/trips/invitations/link`, token en el
  cuerpo) y abre el viaje. Sin sesión, el aviso dice "Te invitaron a un viaje" y tanto "Iniciar sesión" como "Crear
  cuenta" vuelven al dashboard en la misma pestaña, que retoma el token. Vencido, revocado, ya usado o inexistente: un
  mensaje que dice cuál y que pida otro.
- Quien ya está en el viaje conserva su rol (no cuenta uso). Una invitación pendiente de esa persona se acepta con el rol
  del enlace. El tope de 10 personas por viaje vale igual (409).
- Límites: 10 enlaces por viaje y 20 por persona por día; 20 intentos de entrar por persona y 30 por IP por hora.
- Riesgo aceptado: el enlace es un permiso al portador; quien lo reenvía, reenvía el acceso. Por eso editor es de un
  uso por defecto. El token no queda en el log de Caddy (no guarda query strings) y `Referrer-Policy` no lo manda a
  otros sitios.
- Con el interruptor apagado el diálogo no muestra la parte de enlaces; el dashboard igual entiende un enlace que alguien
  ya tenga (decisión: apagarlo después no deja varados a los que lo recibieron).

## Datos de la cuenta

"Descargar mis datos" (versión 7) suma por viaje `email_invitations` (rol, fechas, `emailed_at`; nunca la dirección) e
`invite_links` (rol, usos, fechas, revocado; nunca el token). Borrar la cuenta borra sus viajes y con ellos sus enlaces.

## Pasos del dueño en vivo (acción manual del dueño)

1. Actualizar como siempre (`./scripts/update.sh`): aplica la migración 0040.
2. En `deploy/selfhost/.env`: `INVITE_EMAIL_ENABLED=true` (backend, al reiniciar) y `FEATURE_INVITE_LINK=true`
   (frontend, en el próximo build que hace `update.sh`).
3. Probar el correo con `scripts/mail-test.sh` si hace falta: usa la misma configuración que estos mails.
4. Invitar una dirección propia y abrir un enlace en una ventana privada.

Pendiente de verificar en navegador: capturas del diálogo de compartir (390, 768, 1280, 1920; claro y oscuro) y
`tests/e2e/invite-link.spec.ts` (escrito, sin correr).
