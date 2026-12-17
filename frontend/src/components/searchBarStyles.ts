/**
 * Shadow-DOM styles of <search-bar> that ship up front: the collapsed icon field, the expanded
 * overlay and the empty dropdown frame. Results, scope bar and status rows live in
 * searchPanelStyles.ts and load with the panel on first interaction. Colours come from the
 * page's --jp-* tokens (light/dark); custom properties inherit into the shadow root.
 */
export const SEARCH_BAR_CSS = `
/*
 * The search-bar element sits in the nav element's single row (slot="search"), so the collapsed field is
 * a square of the control height (--jp-control-h, 44px on touch) with no border at rest. Expanded it overlays that row: across the
 * whole row below 1000px (the nearest positioned ancestor is the nav row, so :host stays
 * static there), and from 1000px up a 380px field that opens leftwards from its own button
 * into the empty space of the row.
 */
:host {
  display: block;
  flex: 0 0 auto;
  width: var(--jp-control-h);
  height: var(--jp-control-h);
  font-family: var(--jp-font);
}

.search-container {
  position: relative;
  width: var(--jp-control-h);
  max-width: 100%;
}

.search-container.expanded {
  position: absolute;
  inset: 0;
  z-index: 1;
  display: flex;
  align-items: center;
  width: auto;
  padding-inline: 8px;
  background: var(--jp-surface);
}

.search-container.expanded .search-input-wrapper {
  width: 100%;
  background: var(--jp-surface);
  box-shadow: inset 0 0 0 1px var(--jp-border-strong);
}

/*
 * Where the bottom bar shows (the same condition as the bottom-nav element: up to 640px, not a short landscape) the bar's
 * Search item is the way in, so the header does not repeat the field: collapsed it is display:none (out of the
 * layout and of the accessibility tree). The host stops generating a box, so no empty gap is left in the row;
 * the bar's Search item opens it (SearchBar.open()) and the open sheet below still works.
 */
@media (max-width: 640px) and (min-height: 501px), (max-width: 640px) and (orientation: portrait) {
  :host {
    display: contents;
  }

  .search-container:not(.expanded) {
    display: none;
  }
}

@media (min-width: 1000px) {
  :host {
    position: relative;
    z-index: var(--jp-z-popover);
  }

  .search-container.expanded {
    inset: 0 0 auto auto;
    width: 380px;
    max-width: none; /* the host is only 46px wide here */
    padding-inline: 0;
    background: none;
  }
}

.search-input-wrapper {
  position: relative;
  display: flex;
  align-items: center;
  box-sizing: border-box;
  height: var(--jp-control-h);
  background: transparent;
  /* No border: the field inside must fill the whole control height (a 1px border made it 2px short of the 44px touch target);
     the hover edge is an inset shadow instead. */
  border: 0;
  overflow: hidden;
  transition: box-shadow var(--jp-dur-feedback) var(--jp-ease);
}

@media (hover: hover) {
  .search-input-wrapper:hover {
    box-shadow: inset 0 0 0 1px var(--jp-border-strong);
  }
}

.search-input-wrapper:focus-within {
  outline: var(--jp-focus-ring);
  outline-offset: -2px;
}

.search-icon {
  position: absolute;
  inset-inline-start: calc((var(--jp-control-h) - 18px) / 2);
  width: 18px;
  height: 18px;
  color: var(--jp-text-secondary);
  pointer-events: none;
  flex-shrink: 0;
}

.search-input {
  width: 100%;
  height: 100%;
  padding-block: 0;
  padding-inline: 40px 12px;
  border: none;
  background: transparent;
  font-family: inherit;
  font-size: var(--jp-text-md);
  color: var(--jp-text);
  outline: none;
  -webkit-appearance: none;
  appearance: none;
}

/* type="search" brings a native clear control; the field has its own labelled one. */
.search-input::-webkit-search-cancel-button,
.search-input::-webkit-search-decoration {
  -webkit-appearance: none;
  display: none;
}

.search-input::placeholder {
  color: var(--jp-text-tertiary);
}

.search-container:not(.expanded) .search-input {
  cursor: pointer;
}

.clear-btn {
  position: absolute;
  inset-inline-end: 8px;
  width: 28px;
  height: 28px;
  padding: 0;
  border: none;
  background: var(--jp-surface-subtle);
  cursor: pointer;
  display: none;
  align-items: center;
  justify-content: center;
  color: var(--jp-text-secondary);
  transition: background-color var(--jp-dur-feedback) var(--jp-ease), color var(--jp-dur-feedback) var(--jp-ease);
}

@media (hover: hover) {
  .clear-btn:hover {
    background: var(--jp-border);
    color: var(--jp-text);
  }
}

.clear-btn:focus-visible {
  outline: var(--jp-focus-ring);
  outline-offset: -2px;
}

.search-container.has-value.expanded .clear-btn {
  display: flex;
}

/* Touch: the 28px clear button becomes a full 44px target flush with the field's edge. */
@media (pointer: coarse) {
  .clear-btn {
    inset-inline-end: 0;
    width: 44px;
    height: 44px;
    background: transparent;
  }
  .search-container.has-value .search-input {
    padding-inline-end: 44px;
  }
}

.clear-btn svg {
  width: 14px;
  height: 14px;
}

/*
 * Phones: the open search is a full-screen sheet (same contract as modules/sheet.ts: covers the page, closes by
 * Escape or its close button, lifts above the keyboard). Field row on top, results fill the rest and scroll, so
 * the field and the first result stay visible with the keyboard up. dvh follows the visible viewport; the vh line
 * is the fallback for browsers without it.
 */
@media (max-width: 599px) {
  .search-container.expanded {
    position: fixed;
    inset: 0;
    z-index: var(--jp-z-overlay);
    height: 100vh;
    height: 100dvh;
    margin: 0;
    border: 0;
    overflow: hidden;
    color: var(--jp-text);
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    grid-template-rows: auto minmax(0, 1fr);
    align-items: center;
    padding: var(--jp-safe-top, 0px) max(8px, var(--jp-safe-right, 0px)) 0 max(8px, var(--jp-safe-left, 0px));
    background: var(--jp-surface);
  }
  .search-container.expanded .search-input-wrapper {
    margin-block: 8px;
  }
  .search-container.expanded .search-dropdown.open {
    grid-column: 1 / -1;
    position: static;
    align-self: stretch;
    max-height: none;
    margin-inline: -8px;
    border-width: 1px 0 0;
    padding-bottom: calc(var(--jp-kb, 0px) + var(--jp-safe-bottom, 0px));
    scroll-padding-bottom: calc(var(--jp-kb, 0px) + 56px);
  }
  .search-container.expanded .close-btn {
    display: inline-flex;
  }
}

/* The close button (added by the lazy panel) only exists as a control on phones; elsewhere Escape closes. */
.close-btn {
  display: none;
  flex: none;
  width: 44px;
  height: 44px;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--jp-text);
  cursor: pointer;
  align-items: center;
  justify-content: center;
}
.close-btn:focus-visible {
  outline: var(--jp-focus-ring);
  outline-offset: -2px;
}
.close-btn svg {
  width: 24px;
  height: 24px;
}

/* Dropdown frame; the panel fills it */
.search-dropdown {
  position: absolute;
  top: calc(100% + 4px);
  inset-inline: 0;
  background: var(--jp-surface);
  border: 1px solid var(--jp-border-strong);
  max-height: min(400px, 70vh);
  max-height: min(400px, 70dvh);
  overscroll-behavior: contain;
  overflow-y: auto;
  display: none;
  scrollbar-width: thin;
}

.search-dropdown.open {
  display: block;
}

.search-dropdown::-webkit-scrollbar {
  width: 6px;
}

.search-dropdown::-webkit-scrollbar-thumb {
  background: var(--jp-border-strong);
}

/* Screen reader only */
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  border: 0;
}
`;
