import { renderHtml, renderText, TOKENS, type EmailBlock, type EmailLang, type EmailParts } from './layout';
import { mailSafeName } from './collab-notice';

/**
 * The invitation e-mail to an address that has no verified account yet (docs/design/INVITATIONS.md, migration 0040,
 * only with INVITE_EMAIL_ENABLED). Sent once per invitation and at most once per 24 hours on a re-invite.
 *
 * Same layout and tokens as every other mail (layout.ts: radius 0, no images, no remote content). It names who invited,
 * the trip and the role, and its one link goes to the app's dashboard, whose signed-out view leads with "Create account":
 * the address is never put in the link (it would end up in server logs and the browser history). Nothing in the message
 * grants anything: the invitation appears in the app once this address is verified on an account, and the person accepts
 * it there. The subject carries no name (it may show on a lock screen). The wording is the same whether or not an
 * unverified account already uses the address, so the mail says nothing about accounts.
 */

export interface AddressInviteInput {
  lang?: EmailLang;
  /** Who invited: a display name, never an address. */
  person: string;
  trip: string;
  role: 'viewer' | 'editor';
  /** Days the invitation waits. */
  days: number;
  /** Absolute http(s) URL of the dashboard; no button when absent. */
  appUrl?: string | null;
}

interface Copy {
  subject: string;
  title: string;
  lead: (person: string, trip: string) => string;
  role: Record<'viewer' | 'editor', string>;
  how: (days: number) => string;
  button: string;
  linkLabel: string;
  noLink: string;
  otherAddress: (person: string) => string;
  preheader: string;
  ignore: string;
  auto: string;
  anon: string;
  untitled: string;
}

const COPY: Record<EmailLang, Copy> = {
  en: {
    subject: `You were invited to a trip on ${TOKENS.brand}`,
    title: 'You were invited to a trip',
    lead: (person, trip) => `${person} invited you to the trip “${trip}”.`,
    role: {
      viewer: 'They offered you the viewer role: you will be able to look at the whole trip but not change it.',
      editor: 'They offered you the editor role: you will be able to change its destinations, days, places and hotels.',
    },
    how: (days) =>
      `To see it, sign in to ${TOKENS.brand} with this same e-mail address, and create your account first if you do not have one. The invitation waits ${days} days on your dashboard, where you accept or decline it.`,
    button: 'Create my account',
    linkLabel: 'Or open this page:',
    noLink: `Open ${TOKENS.brand} and create your account with this address.`,
    otherAddress: (person) => `If you already use ${TOKENS.brand} with another address, ask ${person} to invite that one.`,
    preheader: 'You were invited to a trip. Sign up with this address to see it.',
    ignore: 'If you do not know this person, ignore this e-mail: no account is created and the invitation expires by itself. This e-mail does not sign you in or share anything by itself.',
    auto: 'Automated message, please do not reply.',
    anon: 'Someone',
    untitled: 'Untitled trip',
  },
  es: {
    subject: `Te invitaron a un viaje en ${TOKENS.brand}`,
    title: 'Te invitaron a un viaje',
    lead: (person, trip) => `${person} te invitó al viaje “${trip}”.`,
    role: {
      viewer: 'Te ofreció el rol de lectura: vas a poder mirar todo el viaje, pero no cambiarlo.',
      editor: 'Te ofreció el rol de edición: vas a poder cambiar sus destinos, días, lugares y hoteles.',
    },
    how: (days) =>
      `Para verlo, entrá a ${TOKENS.brand} con esta misma dirección de correo, y creá tu cuenta si todavía no tenés una. La invitación te espera ${days} días en tu panel, donde la aceptás o la rechazás.`,
    button: 'Crear mi cuenta',
    linkLabel: 'O abrí esta página:',
    noLink: `Abrí ${TOKENS.brand} y creá tu cuenta con esta dirección.`,
    otherAddress: (person) => `Si ya usás ${TOKENS.brand} con otra dirección, pedile a ${person} que te invite con esa.`,
    preheader: 'Te invitaron a un viaje. Creá tu cuenta con esta dirección para verlo.',
    ignore: 'Si no conocés a esta persona, ignorá este e-mail: no se crea ninguna cuenta y la invitación vence sola. Este e-mail no inicia tu sesión ni comparte nada por sí solo.',
    auto: 'Mensaje automático, por favor no respondas.',
    anon: 'Alguien',
    untitled: 'Viaje sin título',
  },
};

export function buildAddressInviteMessage(input: AddressInviteInput): { subject: string; text: string; html: string } {
  const lang = input.lang ?? 'es';
  const c = COPY[lang];
  const person = mailSafeName(input.person, c.anon);
  const trip = mailSafeName(input.trip, c.untitled);
  const blocks: EmailBlock[] = [
    { t: 'heading', text: c.title },
    { t: 'p', text: c.lead(person, trip) },
    { t: 'p', text: c.role[input.role] },
    { t: 'p', text: c.how(input.days) },
  ];
  const url = input.appUrl ?? null;
  if (url) blocks.push({ t: 'button', label: c.button, href: url }, { t: 'link', label: c.linkLabel, href: url });
  else blocks.push({ t: 'note', text: c.noLink });
  blocks.push({ t: 'note', text: c.otherAddress(person) });
  const parts: EmailParts = { lang, title: c.title, preheader: c.preheader, blocks, ignore: c.ignore, auto: c.auto };
  return { subject: c.subject, text: renderText(parts), html: renderHtml(parts) };
}
