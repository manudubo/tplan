import type { EditorStore, StoreEvent } from '../store';
import type { PlaceSearch } from '../placeSearch';
import type { SearchScope } from '@/modules/placeScope';
import type { Access } from '@/modules/collaboration';
import type { ApiCollaboratorList } from '@/api/client';
import type { CollaboratorRole } from '@/modules/collaboration';

/** Internal navigation state (the URL hash is derived from it, see app.ts). */
export type View =
  | { step: 'trip' }
  | { step: 'route' }
  | { step: 'city'; destKey: string; date: string | null }
  | { step: 'budget' }
  | { step: 'share' };

export interface TripFieldsInput {
  name: string;
  description: string | null;
  start_date: string | null;
  end_date: string | null;
  cover_image_url: string | null;
  /** Countries chosen in the Trip tab; omitted when none. */
  countries?: string[];
  /** The re-encoded photo picked before the trip existed: uploaded by the shell once the trip is created, never part of the JSON body. */
  cover?: Blob | null;
}

/** The collaborator calls the owner's panel needs (injectable so tests never touch the network). */
export interface CollaboratorsApi {
  list(tripId: string): Promise<ApiCollaboratorList>;
  /** Resolves with what the server says about e-mailing the address (old servers and test doubles: nothing). */
  invite(tripId: string, email: string, role: CollaboratorRole): Promise<import('@/api/client').InviteAnswer | void>;
  setRole(tripId: string, collaboratorId: number, role: CollaboratorRole): Promise<void>;
  resend(tripId: string, collaboratorId: number): Promise<void>;
  offerTransfer(tripId: string, collaboratorId: number): Promise<void>;
  cancelTransfer(tripId: string): Promise<void>;
  remove(tripId: string, collaboratorId: number): Promise<void>;
  /** The owner's invite links (VITE_FEATURE_INVITE_LINK, docs/design/INVITATIONS.md); absent: the panel has no links part. */
  links?: import('@/modules/inviteLinks').InviteLinksApi;
}

/** What the views may ask of the app shell. */
export interface ViewCtx {
  /** The cover picture calls (injectable so tests never touch the network); the real ones when absent. */
  coverApi?: import('../ui/coverField').CoverApi;
  store: EditorStore;
  /** What the signed-in person may do on this trip (COLLAB-01). Owner when the server sent no role. */
  access: Access;
  /** Present in the real editor; the collaborators panel is not shown without it. */
  collaborators?: CollaboratorsApi;
  go(view: View): void;
  /** Search box state machines are injectable so tests never touch the network. */
  createSearch(scope?: () => SearchScope): PlaceSearch;
  /** Turn "click the map to drop a pin" on (with a callback) or off (null). */
  pickOnMap(cb: ((lat: number, lng: number) => void) | null): void;
  isPicking(): boolean;
  /** Pan the map to a place and open its popup. */
  focusOnMap(itemKey: string): void;
  /** New-trip mode: create the trip, then continue. */
  isNew: boolean;
  createTrip(fields: TripFieldsInput): Promise<void>;
  /** Absolute URLs for the trip page. */
  tripPageUrl(tripId: string): string;
  publicPageUrl(slug: string): string;
  copyText(text: string): Promise<boolean>;
  /** Open the "delete this trip?" confirmation (existing trips only); `opener` gets focus back on cancel. */
  confirmDeleteTrip(opener: HTMLElement): void;
  /** Mark which place the preview should highlight. */
  highlight(itemKey: string | null): void;
  /**
   * VITE_FEATURE_MAP_CANVAS: the add box's search results, drawn on the map so a tap on one adds it (null: none). Absent
   * when the switch is off.
   */
  showResults?(places: ReadonlyArray<{ name: string; label: string; lat: number; lng: number }> | null): void;
}

/** VITE_FEATURE_MAP_CANVAS: what the map canvas asks of the city view (pages/trip-edit/ui/mapCanvas.ts). */
export interface CityCanvasPort {
  /** The day a place added from the map goes to: the city view's day, or null when the city has none. */
  day(): { date: string; label: string } | null;
  /** Add a point of the map (or a search result drawn on it) to that day, or to the trip's ideas. */
  add(place: { name: string; lat: number; lng: number }, to: 'day' | 'idea', from: 'press' | 'result'): boolean;
  /** Give an idea that day (the bank store's own call). */
  schedule(ideaKey: string): boolean;
}

export interface MountedView {
  el: HTMLElement;
  /** React to a store change without rebuilding (keeps focus and typed text). */
  update(event: StoreEvent): void;
  /** City view only: the preview pane selected another day. */
  setDate?(date: string | null): void;
  /** Route view only: open the trip details card (a `#trip` link, or the checklist asking for the name or dates). */
  openDetails?(): void;
  /** City view only, with VITE_FEATURE_MAP_CANVAS on: the map canvas's way in. */
  canvas?: CityCanvasPort;
  destroy(): void;
}
