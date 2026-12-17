/** Shadow-DOM styles of the lazy search panel (results, scope bar, status rows). Colours and sizes come from the page's --jp-* tokens. */
export const SEARCH_PANEL_CSS = `
/* Results: the listbox, its groups (header + options) and the rows around it */
.search-results,
.search-group-options {
  list-style: none;
  margin: 0;
  padding: 0;
}

.search-result {
  display: flex;
  align-items: center;
  gap: 12px;
  min-height: var(--jp-target, 44px);
  padding: 12px 16px;
  cursor: pointer;
  transition: background-color var(--jp-dur-feedback) var(--jp-ease);
  text-decoration: none;
  color: inherit;
  border-bottom: 1px solid var(--jp-border);
}

.search-result:last-child {
  border-bottom: none;
}

/* The active option (aria-activedescendant on the field): a tint and a 3px bar at the start edge, so it is seen
   without colour too. --jp-surface-subtle is the surface itself in light, so it never marks the selection (DS-03). */
.search-result[aria-selected="true"] {
  background: var(--jp-accent-subtle);
  box-shadow: inset 3px 0 0 var(--jp-accent);
}

@media (hover: hover) {
  .search-result:hover {
    background: var(--jp-surface-subtle);
  }
}

.search-result:focus {
  outline: 2px solid var(--jp-accent);
  outline-offset: -2px;
}

.result-icon {
  width: 32px;
  height: 32px;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--jp-surface-subtle);
  flex-shrink: 0;
  color: var(--jp-text-tertiary);
}

.result-icon svg {
  width: 16px;
  height: 16px;
}

/* A day colour fills the icon: the glyph takes that colour's ink (searchPanel.ts sets --marker-fg from markerPaint),
   white on the yellow, cyan, orange or green markers was 1.5-2.2:1 (DS-02). */
.result-icon.has-color {
  color: var(--marker-fg, var(--jp-text));
}

.result-content {
  flex: 1;
  min-width: 0;
}

.result-title {
  font-size: var(--jp-text-base);
  font-weight: 500;
  color: var(--jp-text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* The matched part of a title (highlight.ts). Accent ink on the accent tint, not white on the accent: it reads in both
   themes and on a selected row (frontend/tests/ui-fill-pairs.test.ts). Bold, so colour is not the only cue. */
.search-hl {
  padding: 0 2px;
  font-weight: 700;
  color: var(--jp-accent-text);
  background: var(--jp-accent-subtle);
}

.result-subtitle {
  font-size: var(--jp-text-xs);
  color: var(--jp-text-tertiary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  margin-top: 2px;
}

.result-badge {
  font-size: var(--jp-text-xs);
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.5px;
  padding: 2px 6px;
  background: var(--jp-surface-subtle);
  color: var(--jp-text-tertiary);
  flex-shrink: 0;
}

/* Empty state */
.search-empty {
  padding: 24px 16px;
  text-align: center;
  color: var(--jp-text-tertiary);
  font-size: var(--jp-text-sm);
}

.search-empty svg {
  width: 32px;
  height: 32px;
  margin-bottom: 8px;
  opacity: 0.5;
}

/* Section headers */
.section-header {
  padding: 8px 16px;
  font-size: var(--jp-text-xs);
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.5px;
  color: var(--jp-text-tertiary);
  background: var(--jp-surface-subtle);
  border-bottom: 1px solid var(--jp-border);
}

/* Keyboard hint */
.keyboard-hint {
  padding: 8px 16px;
  font-size: var(--jp-text-xs);
  color: var(--jp-text-tertiary);
  background: var(--jp-surface-subtle);
  border-top: 1px solid var(--jp-border);
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 16px;
}

.keyboard-hint span {
  display: inline-flex;
  align-items: center;
  white-space: nowrap;
}

.keyboard-hint kbd {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 20px;
  height: 18px;
  padding: 0 4px;
  font-family: inherit;
  font-size: var(--jp-text-xs);
  background: var(--jp-surface);
  border: 1px solid var(--jp-border);
  margin-right: 4px;
}

/* UX-16 / C-03: arrows, Enter and Esc mean nothing on a touch-only device: no key hints there. A touch laptop or a tablet with a
   mouse keeps them (its primary pointer is fine or it can hover). */
@media (hover: none) and (pointer: coarse) {
  .keyboard-hint { display: none; }
}

/* Scope bar: what is being searched, plus an optional action (sign in / retry) */
.scope-bar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  padding: 8px 16px;
  font-size: var(--jp-text-xs);
  color: var(--jp-text-secondary);
  border-bottom: 1px solid var(--jp-border);
}

.scope-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 8px;
  font-size: var(--jp-text-xs);
  font-weight: 600;
  letter-spacing: 0.3px;
  color: var(--jp-accent-text);
  background: var(--jp-accent-subtle);
  border: 1px solid var(--jp-accent-border, transparent);
}

.scope-note {
  flex: 1 1 140px;
  min-width: 0;
}

.link-btn {
  padding: 4px 8px;
  min-height: 28px;
  font: inherit;
  font-weight: 600;
  color: var(--jp-accent-text);
  background: transparent;
  border: 1px solid var(--jp-border-strong);
  cursor: pointer;
  text-decoration: none;
  display: inline-flex;
  align-items: center;
}

@media (hover: hover) {
  .link-btn:hover {
    background: var(--jp-surface-subtle);
  }
}

@media (pointer: coarse) {
  .link-btn {
    min-height: var(--jp-target, 44px);
  }
}

.link-btn:focus-visible {
  outline: 2px solid var(--jp-accent);
  outline-offset: 1px;
}

/* Loading / error / empty-account rows */
.search-status {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  padding: 24px 16px;
  text-align: center;
  font-size: var(--jp-text-sm);
  color: var(--jp-text-secondary);
}

.search-status.error {
  color: var(--jp-danger);
}

.search-status .status-title {
  font-weight: 600;
  color: var(--jp-text);
}

.spinner {
  width: 20px;
  height: 20px;
  border: 2px solid var(--jp-border-strong);
  border-top-color: var(--jp-accent);
  border-radius: 0;
  animation: search-spin var(--jp-dur-loop) linear infinite;
}

@keyframes search-spin {
  to { transform: rotate(360deg); }
}

@media (prefers-reduced-motion: reduce) {
  .spinner { animation: none; }
}

.result-context {
  font-size: var(--jp-text-xs);
  color: var(--jp-text-tertiary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  margin-top: 1px;
}

.search-note {
  padding: 8px 16px;
  font-size: var(--jp-text-xs);
  color: var(--jp-text-secondary);
  background: var(--jp-surface-subtle);
  border-top: 1px solid var(--jp-border);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
`;
