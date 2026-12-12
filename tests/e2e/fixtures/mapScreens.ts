import { expect, type Locator, type Page } from '@playwright/test';
import { CITY_PAGES, SCREENS } from './mobileScreens';

/**
 * Every page that renders a Leaflet map (all go through createBaseMap), for the cooperative-
 * gesture specs (docs/design/MAP-INTERACTION.md). Screens come from the shared hermetic catalogue.
 */
export interface MapScreen {
  name: string;
  /** Open the page and bring the map into view. */
  open(page: Page): Promise<void>;
}

const byName = (name: string) => SCREENS.find((s) => s.name === name)!;

const open = (name: string) => async (page: Page): Promise<void> => {
  await byName(name).open(page);
  await expect(mapEl(page)).toBeVisible();
  await mapEl(page).scrollIntoViewIfNeeded();
  await expect(page.locator('#map .leaflet-tile-loaded').first()).toBeAttached();
};

export const mapEl = (page: Page): Locator => page.locator('#map.leaflet-container');

export const MAP_SCREENS: MapScreen[] = [
  { name: 'city page (tokyo)', open: open('city-tokyo') },
  { name: 'landing overview (#demo)', open: open('landing-demo') },
  { name: 'trip overview', open: open('trip-overview') },
  { name: 'trip city', open: open('trip-city') },
  {
    name: 'trip editor preview',
    async open(page) {
      await byName('editor-route').open(page);
      // On a phone the map lives behind the "Map & preview" tab. The switch hides while a field has focus: close the keyboard first.
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      const tab = page.locator('#te-tab-preview');
      if (await tab.isVisible()) await tab.click();
      await expect(mapEl(page)).toBeVisible();
      // The map is usable once it has drawn and fitted its stops (data-ready, set by PreviewMap.render): a tile of the
      // empty world view being loaded says nothing about that, and the first fit moves the zoom and the page height.
      await expect(mapEl(page)).toHaveAttribute('data-ready', 'true');
      await expect(page.locator('#map .leaflet-tile-loaded').first()).toBeAttached();
    },
  },
];

/** Every city page, for the cheap "no hijack" sweep. */
export const CITY_SCREENS: MapScreen[] = CITY_PAGES.map((c) => ({ name: `city page (${c})`, open: open(`city-${c}`) }));

export const zoomOf = (page: Page): Promise<number> => page.evaluate(() => window.currentMap!.getZoom());
export const centerOf = (page: Page): Promise<[number, number]> =>
  page.evaluate(() => { const c = window.currentMap!.getCenter(); return [c.lat, c.lng]; });


export const hintOf = (page: Page): Locator => page.locator('#map .map-gesture-hint');
