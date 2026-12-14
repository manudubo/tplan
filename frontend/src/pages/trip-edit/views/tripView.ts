/**
 * Step 1 — the trip itself: name, the cover (a photo from the device, or a link) and (optional) dates up front;
 * the description tucked under "More options". In new-trip mode it creates the trip;
 * for an existing trip every valid edit autosaves.
 */

import { plural, t as tr } from '@/i18n';
import { daysBetween } from '@/modules/dates';
import { dateShortcuts } from '@/modules/dateShortcuts';
import { mapServerIssues, validateTripForm, isValid, LIMITS, TEXT_LIMITS } from '../model';
import type { TripPayload } from '../model';
import { ownerOnlyDetails } from '@/modules/collaboration';
import { h } from '../ui/h';
import { createCountryPicker } from '../ui/countryPicker';
import { displayWrittenCountry } from '@/modules/countries';
import { createCoverField, type CoverApi } from '../ui/coverField';
import { deleteTripCover, putTripCover } from '@/api/client';
import { field } from '../ui/fields';
import type { MountedView, ViewCtx } from './types';
import { withFieldAttrs } from '@/modules/formAttrs';
import '@/i18n/areas/failure';
import { classifyFailure, failureText, holdRetry } from '@/modules/failure';

/** `embedded`: the form lives inside the Route's trip card (no heading of its own; its button closes the card). */
export interface TripViewOptions { embedded?: boolean; onDone?: () => void }

const realCoverApi: CoverApi = { put: putTripCover, remove: deleteTripCover };

export function mountTripView(ctx: ViewCtx, opts: TripViewOptions = {}): MountedView {
  const { store } = ctx;
  const t = store.trip;

  const name = withFieldAttrs(h('input', { type: 'text', id: 'trip-name', name: 'name', required: true, maxLength: LIMITS.tripName, placeholder: tr('editor.trip.namePlaceholder'), value: t.name }), 'title');
  const start = h('input', { type: 'date', id: 'trip-start-date', name: 'start_date', value: t.start_date ?? '' });
  const end = h('input', { type: 'date', id: 'trip-end-date', name: 'end_date', value: t.end_date ?? '' });
  const desc = withFieldAttrs(h('textarea', { id: 'trip-description', name: 'description', rows: 3, maxLength: TEXT_LIMITS.description, placeholder: tr('editor.trip.descPlaceholder'), value: t.description ?? '' }), 'note');
  const cover = h('input', { type: 'url', id: 'trip-cover', name: 'cover_image_url', placeholder: 'https://…', value: t.cover_image_url ?? '' });

  const fName = field(tr('editor.trip.name'), name);
  const fStart = field(tr('editor.trip.starts'), start, { className: 'te-date' });
  const fEnd = field(tr('editor.trip.ends'), end, { className: 'te-date' });
  const fDesc = field(tr('editor.trip.description'), desc);
  const fCover = field(tr('editor.trip.cover'), cover, { hint: tr('editor.trip.coverHint') });
  // The cover: a photo from the device (re-encoded small and kept with the trip) or, folded away, the link field above.
  const coverField = createCoverField({
    getTrip: () => store.trip,
    api: ctx.coverApi ?? realCoverApi,
    canEdit: ctx.isNew || ctx.access.can('edit_trip'),
    isNew: ctx.isNew,
    linkField: fCover,
    onCover: (change) => store.adoptCover(change),
  });
  const formError = h('p', { class: 'field-error', id: 'metadata-error', hidden: true, attrs: { role: 'alert' } });
  const length = h('p', { class: 'te-length form-hint', id: 'trip-length' });

  // The countries the trip is planned in, chosen here. They scope the destination search (routeView) and are
  // saved with the trip. Left empty, searches use the countries of the destinations (shown below).
  const picker = createCountryPicker({
    label: tr('editor.trip.countriesLabel'),
    hint: tr('editor.trip.countriesHint'),
    selected: t.countries ?? [],
    inputId: 'trip-countries',
    onChange: (codes) => {
      if (ctx.isNew) return; // sent with the trip when it is created
      store.patchTrip({ countries: codes });
      renderDerived();
    },
  });

  const derivedSection = h('div', { class: 'te-countries te-derived-countries', id: 'derived-countries', hidden: true });

  /** Nothing chosen: tell which countries the searches fall back to (the destinations' own). */
  function renderDerived(): void {
    const countries = Array.from(
      new Set(store.trip.destinations.map((d) => displayWrittenCountry(d.country)).filter((c): c is string => Boolean(c))),
    );
    if (countries.length === 0 || picker.get().length > 0) {
      derivedSection.hidden = true;
      return;
    }
    derivedSection.hidden = false;
    derivedSection.replaceChildren(
      h('span', { class: 'form-hint', text: tr('editor.trip.noCountry') }),
      ...countries.map((country) => h('span', { class: 'te-country-pill', text: country })),
    );
  }

  const submitLabel = ctx.isNew ? tr('editor.trip.create') : opts.embedded ? tr('editor.trip.done') : tr('editor.trip.continue');
  const submit = h('button', { type: 'submit', class: 'btn btn-primary te-primary', id: 'metadata-save-btn', text: submitLabel });

  const form = h('form', { id: 'metadata-form', class: 'te-form', noValidate: true },
    fName.el,
    coverField.el,
    // WP-07: shortcuts while there are no dates to protect (a new trip, or one that never had any); a dated trip keeps
    // its pickers only, so a stray tap cannot move it.
    ctx.isNew || (!t.start_date && !t.end_date) ? dateShortcuts({ start, end }) : null,
    h('div', { class: 'form-row' }, fStart.el, fEnd.el),
    length,
    picker.el,
    derivedSection,
    h('details', { class: 'te-more' },
      h('summary', { text: tr('editor.trip.moreOptions') }),
      fDesc.el,
    ),
    formError,
    h('div', { class: 'te-actions' }, submit),
  );

  /** The form as the API will see it, and the problems with it (one rule set shared with the dashboard modal). */
  function check(): ReturnType<typeof validateTripForm> {
    return validateTripForm({ name: name.value, description: desc.value, start_date: start.value, end_date: end.value, cover: cover.value });
  }

  function read(): TripPayload {
    return check().payload;
  }

  /** Server 422 issues onto the same inline fields; true when at least one field was marked. */
  function showServerIssues(issues: Array<{ path: string; message: string }> | undefined): boolean {
    const mapped = mapServerIssues(issues);
    fName.setError(mapped.name ?? null);
    fStart.setError(mapped.start_date ?? null);
    fEnd.setError(mapped.end_date ?? null);
    fCover.setError(mapped.cover ?? null);
    fDesc.setError(mapped.description ?? null);
    const first = [fName, fStart, fEnd, fDesc, fCover].find((f) => f.control.getAttribute('aria-invalid') === 'true');
    if (first) {
      if (first === fDesc) form.querySelector('.te-more')?.setAttribute('open', '');
      if (first === fCover) coverField.el.querySelector('details')?.setAttribute('open', '');
      first.control.focus();
    }
    return first !== undefined;
  }

  function validate(showEmptyName = false): boolean {
    const { errors, payload: v } = check();
    fName.setError(!v.name && !showEmptyName ? null : errors.name ?? null);
    fStart.setError(errors.start_date ?? null);
    fEnd.setError(errors.end_date ?? null);
    fCover.setError(errors.cover ?? null);
    fDesc.setError(null);
    const span = v.start_date && v.end_date ? daysBetween(v.start_date, v.end_date) : null;
    length.textContent = span !== null && span >= 0 ? plural('common.days', span + 1) : tr('editor.trip.datesOptional');
    return isValid(errors);
  }

  // Keep the pickers consistent: the end can't precede the start.
  const syncBounds = (): void => {
    end.min = start.value;
    start.max = end.value;
    // The pickers only advertise the bounds. An inverted range stays visible and validate() reports it
    // inline; clearing the value here would silently drop what the user typed and wipe that error.
  };

  const autosave = (): void => {
    syncBounds();
    if (ctx.isNew) { validate(); return; }
    if (!validate()) return;
    const v = read();
    store.patchTrip({
      name: v.name,
      start_date: v.start_date,
      end_date: v.end_date,
      description: v.description,
      cover_image_url: v.cover_image_url,
    });
    // A link replaces an uploaded photo on the server in the same save; mirror it so the preview and the cards agree.
    if (v.cover_image_url && store.trip.cover_version) store.adoptCover({ cover_image_url: v.cover_image_url, cover_version: null });
    coverField.sync();
  };
  for (const el of [name, start, end, desc, cover]) el.addEventListener('input', autosave);
  name.addEventListener('blur', () => {
    if (!ctx.isNew && !name.value.trim()) { name.value = store.trip.name; validate(); }
  });

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    formError.hidden = true;
    if (!validate(true)) {
      (form.querySelector('[aria-invalid="true"]') as HTMLElement | null)?.focus();
      return;
    }
    if (!ctx.isNew) { if (opts.embedded) opts.onDone?.(); else ctx.go({ step: 'route' }); return; }
    const v = read();
    submit.disabled = true;
    submit.textContent = tr('editor.trip.creating');
    const chosen = picker.get();
    let waitSec: number | null = null;
    ctx.createTrip({ name: v.name, description: v.description, start_date: v.start_date, end_date: v.end_date, cover_image_url: v.cover_image_url, ...(coverField.takePending() ? { cover: coverField.takePending() } : {}), ...(chosen.length ? { countries: chosen } : {}) })
      .catch((err: unknown) => {
        const e2 = err as { status?: number; issues?: Array<{ path: string; message: string }> } | null;
        if (e2?.status === 422 && showServerIssues(e2.issues)) return;
        // A rate limit says the server's real wait (Retry-After) and holds the button until then (UX-02).
        const rate = e2?.status === 429 ? classifyFailure(err) : null;
        waitSec = rate?.retryAfterSec ?? null;
        formError.textContent = e2?.status === 422
          ? tr('editor.trip.errCheck')
          : rate
            ? (waitSec ? failureText(rate) : tr('editor.trip.errRate'))
            : tr('editor.trip.errCreate');
        formError.hidden = false;
      })
      .finally(() => {
        submit.disabled = false;
        submit.textContent = submitLabel;
        if (waitSec) holdRetry(submit, waitSec);
      });
  });

  syncBounds();
  validate();
  renderDerived();
  // `#cover` (an "Edit cover" link from the trip page): the details card opens (see nav.ts) and the first control is ready.
  if (location.hash === '#cover') requestAnimationFrame(() => coverField.focusChoose());

  // COLLAB-01: deleting is the owner's; an editor never sees the control (the API answers 403 anyway).
  // An editor also cannot change the trip's own facts, so those fields are locked with the reason in words.
  if (!ctx.isNew && !ctx.access.readOnly && !ctx.access.can('edit_trip')) {
    const note = h('p', { class: 'te-readonly-note', id: 'trip-details-locked', attrs: { role: 'note' }, text: ownerOnlyDetails() });
    form.prepend(note);
    for (const control of form.querySelectorAll<HTMLElement>('input, select, textarea, button')) {
      (control as HTMLInputElement).disabled = true;
      control.setAttribute('aria-describedby', 'trip-details-locked');
    }
  }
  let dangerZone: HTMLElement | null = null;
  if (!ctx.isNew && ctx.access.can('delete_trip')) {
    const deleteBtn = h('button', { type: 'button', class: 'btn btn-danger te-danger-btn', id: 'delete-trip-btn', text: tr('editor.trip.deleteBtn') });
    deleteBtn.addEventListener('click', () => ctx.confirmDeleteTrip(deleteBtn));
    dangerZone = h('section', { class: 'te-danger', id: 'danger-zone', attrs: { 'aria-labelledby': 'danger-zone-title' } },
      h('h3', { class: 'te-h3', id: 'danger-zone-title', text: tr('editor.trip.danger') }),
      h('p', { class: 'te-danger-text', text: tr('editor.trip.dangerText') }),
      deleteBtn,
    );
  }

  const el = h('div', { class: 'te-view te-trip' },
    opts.embedded ? null : h('h2', { class: 'te-h2', text: ctx.isNew ? tr('editor.trip.nameTitle') : tr('editor.trip.detailsTitle') }),
    opts.embedded ? null : h('p', { class: 'te-lead', text: ctx.isNew ? tr('editor.trip.leadNew') : tr('editor.trip.leadSaved') }),
    form,
    dangerZone,
  );

  return {
    el,
    update(event) {
      if (event.kind === 'structure') {
        renderDerived();
        return;
      }
      if (event.kind !== 'trip') return;
      // A change that did not come from these inputs (e.g. server copy): refresh untouched fields.
      const active = document.activeElement;
      if (active !== name) name.value = store.trip.name;
      if (active !== start) start.value = store.trip.start_date ?? '';
      if (active !== end) end.value = store.trip.end_date ?? '';
      if (!active || !picker.el.contains(active)) picker.setSelected(store.trip.countries ?? []);
      renderDerived();
      coverField.sync();
    },
    destroy() { coverField.destroy(); },
  };
}
