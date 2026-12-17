/**
 * R-01 / UX-06 (round 4): the profile says the e-mail once, under its title. The Username row shows only when the
 * username says something the e-mail does not; in this realm it never does (registration_email_as_username), so the
 * row starts hidden in profile.html and nothing moves when the token is read.
 */
export function usernameToShow(username: string | undefined | null, email: string | undefined | null): string | null {
  const value = (username ?? '').trim();
  if (value === '' || value.toLowerCase() === (email ?? '').trim().toLowerCase()) return null;
  return value;
}

export function showUsernameRow(username: string | undefined | null, email: string | undefined | null, root: ParentNode = document): void {
  const value = usernameToShow(username, email);
  const dd = root.querySelector<HTMLElement>('#info-username');
  if (dd && value !== null) dd.textContent = value;
  root.querySelectorAll<HTMLElement>('[data-username-row]').forEach((el) => { el.hidden = value === null; });
}
