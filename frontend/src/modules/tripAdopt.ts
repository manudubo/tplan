/**
 * UX-21 / V-03 (docs/design/ux-ronda-4/heuristica-wcag22.md): the public view of a shared trip invites the visitor to plan their own.
 * One quiet text link under the trip (trip.html #trip-adopt), never on the owner's view. A signed-in visitor goes to My trips, where
 * "New trip" is; anyone else to the landing, where the account starts. Copying the shared trip is a new feature and is not here.
 */
export function syncAdoptInvite(publicView: boolean, signedIn: boolean, root: ParentNode = document): void {
  const box = root.querySelector<HTMLElement>('#trip-adopt');
  const link = root.querySelector<HTMLAnchorElement>('#trip-adopt-link');
  if (!box || !link) return;
  box.hidden = !publicView;
  link.setAttribute('href', signedIn ? 'dashboard.html' : 'index.html');
}
