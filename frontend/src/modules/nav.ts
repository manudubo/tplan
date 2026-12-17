import { prefersReducedMotion } from './motion';

/** Scroll the top nav so the active city is centred. Kept out of map.ts so pages can use it without loading Leaflet. */
export function centerNavOnActive(): void {
  // The links live in <travel-nav>'s shadow root, which document.querySelector does not enter.
  const nav = document.querySelector('travel-nav')?.shadowRoot?.querySelector<HTMLElement>('.top-nav') ?? null;
  const activeItem = nav?.querySelector('.is-active') as HTMLElement | null;
  if (!nav || !activeItem) return;
  const navRect = nav.getBoundingClientRect();
  const activeRect = activeItem.getBoundingClientRect();
  const scrollLeft = activeItem.offsetLeft - (navRect.width / 2) + (activeRect.width / 2);
  nav.scrollTo({ left: Math.max(0, scrollLeft), behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
}
