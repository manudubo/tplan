/**
 * SV-05: the name another person sees. With sign-up by e-mail, Keycloak's username is the address, and older rows
 * stored it as `users.name`. Members of a trip do not necessarily know each other, so an address never reaches
 * them: a name that looks like one is reduced to the first character of its local part ("ana@x.com" -> "a***"),
 * with no "@" and no domain. Any other name is returned as it is (trimmed).
 */
export function nameForOthers(name: string | null | undefined): string {
  const value = (name ?? '').trim();
  const at = value.indexOf('@');
  if (at === -1) return value;
  const first = Array.from(value.slice(0, at).trim())[0];
  return first ? `${first}***` : '***';
}
