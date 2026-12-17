import type { NewsItem, WeatherData } from '@/types';
import { ITINERARY } from '@/data/itinerary';
import { getCache, setCache, clearCache, createElement, cleanTitle, formatDate, isValidItem, createCalendarUrl } from './utils';
import { formatIsoDate } from './dates';
import { fetchBounded } from './boundedFetch';
import { getWeatherCondition, getWeatherIcon } from './weatherIcons';
import { dateLocale, t } from '@/i18n';
import { locale } from '@/i18n/locale';
import { resolveConfigUrl } from '@/config/configUrl';
import { foldOnPhone } from './widgetFold';
import { loadWidgetStyles } from './itineraryStyles';

const MAX_ITEMS = 4;

export function initWidgets(cityKey: string): void {
  const cityData = ITINERARY[cityKey];
  if (!cityData?.center) return;

  const pageCard = document.querySelector('.page-card');
  if (!pageCard || pageCard.querySelector('.widgets-section')) return;

  loadWidgetStyles();
  const section = createWidgetsSection(cityData.name);
  pageCard.appendChild(section);
  foldOnPhone(section);

  const observer = new IntersectionObserver(
    (entries) => {
      entries.forEach(entry => {
        if (entry.isIntersecting) {
          loadWidgets(cityKey, cityData.center, cityData.name);
          observer.disconnect();
        }
      });
    },
    { rootMargin: '100px' }
  );
  observer.observe(section);
}

function createWidgetsSection(cityName: string): HTMLElement {
  const section = createElement('section', 'widgets-section');
  section.setAttribute('aria-label', t('widgets.label', { city: cityName }));
  section.innerHTML = `
    <h3 class="widgets-title">${t('widgets.title', { city: cityName })}</h3>
    <div class="widgets-grid" role="region" aria-live="polite">
      <article class="widget-card" id="widget-weather" aria-labelledby="weather-title">
        <div class="widget-header"><h4 id="weather-title">${t('widgets.weather')}</h4></div>
        <div class="widget-content" aria-busy="true"><div class="loader" role="status"><span class="sr-only">${t('widgets.loadingWeather')}</span></div></div>
      </article>
      <article class="widget-card widget-card--fold" id="widget-news" aria-labelledby="news-title">
        <details class="widget-fold" open>
          <summary class="widget-header"><h4 id="news-title">${t('widgets.news')}</h4></summary>
          <div class="widget-content" aria-busy="true"><div class="loader" role="status"><span class="sr-only">${t('widgets.loadingNews')}</span></div></div>
        </details>
      </article>
      <article class="widget-card widget-card--fold" id="widget-events" aria-labelledby="events-title">
        <details class="widget-fold" open>
          <summary class="widget-header"><h4 id="events-title">${t('widgets.events')}</h4></summary>
          <div class="widget-content" aria-busy="true"><div class="loader" role="status"><span class="sr-only">${t('widgets.loadingEvents')}</span></div></div>
        </details>
      </article>
    </div>`;
  return section;
}

async function loadWidgets(cityKey: string, center: [number, number], cityName: string): Promise<void> {
  const page = { key: cityKey, name: cityName };
  await Promise.all([
    fetchWeather(center[0], center[1]),
    loadDynamicData(page, 'news'),
    loadDynamicData(page, 'events')
  ]);
}

/**
 * Where the News and Events cards read Google News from (P-03). With a backend (VITE_API_URL set, absolute or a
 * same-origin path): our own GET /api/public/city-feed, which needs no account and only knows the demo pages. Only a
 * demo-only build (no backend) still goes through the public CORS proxies; corsproxy.io answers only localhost there.
 * Same rule as geocoderMode (modules/geocoder.ts), and the CSP follows it (build/cspPlugin.ts).
 */
export function feedSource(raw: unknown = import.meta.env.VITE_API_URL): 'api' | 'proxy' {
  return typeof raw === 'string' && raw.trim() !== '' ? 'api' : 'proxy';
}

/** Languages the feed endpoint has an edition for that the app speaks; anything else asks for English. */
function feedLang(): 'en' | 'es' {
  return locale() === 'es' ? 'es' : 'en';
}

/** Shape of one item of GET /api/public/city-feed (backend/src/routes/city-feed.ts FeedItem); untrusted. */
export function itemsFromApi(payload: unknown): NewsItem[] {
  const data = (payload as { data?: { items?: unknown } } | null)?.data;
  if (!data || !Array.isArray(data.items)) throw new Error('Unexpected feed payload');
  const out: NewsItem[] = [];
  for (const raw of data.items.slice(0, 50)) {
    const r = raw as { title?: unknown; url?: unknown; source?: unknown; publishedAt?: unknown } | null;
    if (!r || typeof r.title !== 'string' || typeof r.url !== 'string') continue;
    out.push({
      title: r.title,
      link: r.url,
      pubDate: typeof r.publishedAt === 'string' ? r.publishedAt : '',
      source: typeof r.source === 'string' && r.source ? r.source : 'Web',
    });
  }
  return out;
}

async function fetchFromApi(page: DemoPage, type: 'news' | 'events'): Promise<NewsItem[]> {
  const base = resolveConfigUrl(String(import.meta.env.VITE_API_URL));
  const qs = new URLSearchParams({ kind: type, city: page.key, lang: feedLang() });
  return fetchBounded(`${base}/public/city-feed?${qs}`, async r => itemsFromApi(await r.json()), WIDGET_TIMEOUT_MS);
}

/** Per-request time budget for the weather API and each news proxy (headers + body). */
export const WIDGET_TIMEOUT_MS = 8000;

async function fetchWeather(lat: number, lon: number): Promise<void> {
  const container = document.querySelector('#widget-weather .widget-content') as HTMLElement;
  if (!container) return;
  
  const cacheKey = `weather_${lat}_${lon}`;
  const cached = getCache<WeatherData>(cacheKey);
  if (cached) {
    if (isWeatherData(cached)) { renderWeather(container, cached); return; }
    clearCache(cacheKey); // corrupted entry: drop it and refetch
  }

  try {
    const params = new URLSearchParams({
      latitude: String(lat), longitude: String(lon),
      current: 'temperature_2m,weather_code',
      daily: 'weather_code,temperature_2m_max,temperature_2m_min',
      timezone: 'Asia/Tokyo', forecast_days: '5'
    });
    const data = await fetchBounded(`https://api.open-meteo.com/v1/forecast?${params}`, r => r.json() as Promise<unknown>, WIDGET_TIMEOUT_MS);
    if (!isWeatherData(data)) throw new Error('Unexpected weather payload');
    setCache(cacheKey, data);
    renderWeather(container, data);
  } catch {
    renderError(container, t('widgets.weatherUnavailable'), () => {
      renderLoadingWeather(container);
      void fetchWeather(lat, lon);
    });
  }
}

function renderLoadingWeather(container: HTMLElement): void {
  container.setAttribute('aria-busy', 'true');
  container.innerHTML = `<div class="loader" role="status"><span class="sr-only">${t('widgets.loadingWeather')}</span></div>`;
}

function isWeatherData(d: unknown): d is WeatherData {
  const w = d as Partial<WeatherData> | null;
  return !!w && typeof w === 'object'
    && typeof w.current?.temperature_2m === 'number'
    && typeof w.current?.weather_code === 'number'
    && Array.isArray(w.daily?.time) && w.daily.time.length >= 5
    && Array.isArray(w.daily?.weather_code)
    && Array.isArray(w.daily?.temperature_2m_max)
    && Array.isArray(w.daily?.temperature_2m_min);
}

/** RSS links are untrusted: only plain web URLs may become hrefs (blocks javascript:/data:). */
export function safeHref(link: string): string | null {
  try {
    const u = new URL(link.trim());
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null;
  } catch {
    return null;
  }
}

function renderWeather(container: HTMLElement, data: WeatherData): void {
  const { current, daily } = data;
  const currentTemp = Math.round(current.temperature_2m);
  const condition = getWeatherCondition(current.weather_code);
  
  const forecastDays = daily.time.slice(1, 5).map((time, i) => {
    const idx = i + 1;
    const date = formatIsoDate(time, { weekday: 'short' }, dateLocale());
    const min = Math.round(daily.temperature_2m_min[idx]);
    const max = Math.round(daily.temperature_2m_max[idx]);
    const icon = getWeatherIcon(daily.weather_code[idx]);
    return `<div class="forecast-day" role="listitem"><div class="forecast-date">${date}</div><div class="forecast-icon" aria-hidden="true">${icon}</div><div class="forecast-temp"><span class="forecast-max">${max}°</span><span class="forecast-min">${min}°</span></div></div>`;
  }).join('');

  container.setAttribute('aria-busy', 'false');
  container.innerHTML = `
    <div class="weather-current">
      <div class="weather-temp" aria-label="${t('widgets.current')}">${currentTemp}°</div>
      <div class="weather-condition"><div class="weather-icon-large" aria-hidden="true">${getWeatherIcon(current.weather_code)}</div><span>${condition}</span></div>
    </div>
    <div class="weather-forecast" role="list" aria-label="${t('widgets.forecast')}">${forecastDays}</div>`;
}

const PROXIES = ['allorigins', 'corsproxy'] as const;

interface DemoPage { key: string; name: string }

async function loadDynamicData(page: DemoPage, type: 'news' | 'events', userRetry = false): Promise<void> {
  const container = document.querySelector(`#widget-${type} .widget-content`) as HTMLElement;
  if (!container) return;
  const city = page.name;
  const source = feedSource();

  // v6: the backend answer is in the app's language, so the language is part of the key.
  const cacheKey = source === 'api' ? `${type}_v6_${page.key}_${feedLang()}` : `${type}_v5_${city}`;
  const cached = getCache<NewsItem[]>(cacheKey);
  if (cached?.length) { renderList(container, cached, type, city); return; }

  // A source that answered with no items is an answer ("nothing found"); one that failed is not. Only when every
  // source failed is it a failure, and the card says so with the shared piece instead of "no results" (D-09).
  let items: NewsItem[] = [];
  let answered = false;
  let failure: unknown;
  if (source === 'api') {
    try {
      items = await fetchFromApi(page, type);
      answered = true;
    } catch (err) {
      failure = err;
    }
  } else {
    const query = type === 'news' ? `"${city}" Japan tourism` : `${city} Japan festival event`;
    for (const proxy of PROXIES) {
      try {
        items = await fetchWithProxy(query, proxy);
        answered = true;
        if (items.length) break;
      } catch (err) {
        // Keep the error that carries an HTTP status (429, 5xx) over a bare network one: it says more.
        if (failure === undefined || (err as { status?: unknown }).status !== undefined) failure = err;
      }
    }
  }
  if (!answered) {
    await renderFeedFailure(container, type, failure, userRetry, () => {
      renderLoading(container, type);
      void loadDynamicData(page, type, true);
    });
    return;
  }

  const filteredItems = items.filter(i => isValidItem(i) && safeHref(i.link) !== null);
  if (filteredItems.length > 0) {
    const finalItems = filteredItems.slice(0, MAX_ITEMS);
    setCache(cacheKey, finalItems);
    renderList(container, finalItems, type, city);
  } else {
    renderEmptyState(container, type);
  }
}

function renderLoading(container: HTMLElement, type: 'news' | 'events'): void {
  container.setAttribute('aria-busy', 'true');
  container.innerHTML = `<div class="loader" role="status"><span class="sr-only">${type === 'news' ? t('widgets.loadingNews') : t('widgets.loadingEvents')}</span></div>`;
}

/**
 * The failure piece of a card (modules/failure.ts, loaded only when a card fails so the page does not carry it):
 * what could not load and Try again, which reloads this card only. After a retry the person asked for, the focus goes
 * back to the new button (the old one went with the loader).
 *
 * P-03: a reason is shown only when the person can act on it. A rate limit says how long to wait (and holds the
 * button). Anything else is just "unavailable right now": the shared sentences named "the server" and "your
 * connection" for a third-party feed that failed while the rest of the page (map tiles included) loaded fine, which
 * sent people to check a connection that worked. Being offline is already said once, by the page's offline banner.
 */
async function renderFeedFailure(
  container: HTMLElement,
  type: 'news' | 'events',
  err: unknown,
  userRetry: boolean,
  onRetry: () => void,
): Promise<void> {
  const { renderFailure, classifyFailure, focusFailure } = await import('./failure');
  container.setAttribute('aria-busy', 'false');
  const failure = classifyFailure(err);
  const actionable = failure.kind === 'rate';
  const piece = renderFailure({
    failure: actionable ? failure : { kind: 'upstream', retryAfterSec: null },
    headingOnly: !actionable,
    heading: type === 'news' ? t('widgets.newsUnavailable') : t('widgets.eventsUnavailable'),
    headingTag: 'p',
    onRetry,
    retryId: `widget-${type}-retry`,
    retryLabel: t('widgets.retryLabel', { what: type === 'news' ? t('widgets.news') : t('widgets.events') }),
    className: 'widget-empty widget-error',
  });
  container.replaceChildren(piece);
  if (userRetry) focusFailure(piece);
}

async function fetchWithProxy(query: string, proxyType: 'allorigins' | 'corsproxy'): Promise<NewsItem[]> {
  const rssUrl = `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=en-US&gl=US&ceid=US:en`;
  const fetchUrl = proxyType === 'allorigins'
    ? `https://api.allorigins.win/get?url=${encodeURIComponent(rssUrl)}&_=${Date.now()}`
    : `https://corsproxy.io/?${encodeURIComponent(rssUrl)}`;

  // Headers and body share one budget: a proxy that hangs or stalls mid-body fails over to the next one. A failure
  // is thrown, not turned into an empty list: the caller must tell "nothing found" from "could not look".
  const xmlText = await fetchBounded(
    fetchUrl,
    async response => proxyType === 'allorigins' ? (await response.json() as { contents: string }).contents : await response.text(),
    WIDGET_TIMEOUT_MS,
  );
  if (!xmlText) return [];
  const parser = new DOMParser();
  const xmlDoc = parser.parseFromString(xmlText, 'text/xml');
  return Array.from(xmlDoc.querySelectorAll('item')).map(item => ({
    title: item.querySelector('title')?.textContent ?? '',
    link: item.querySelector('link')?.textContent ?? '',
    pubDate: item.querySelector('pubDate')?.textContent ?? '',
    source: item.querySelector('source')?.textContent ?? 'Web'
  }));
}

export function renderList(container: HTMLElement, items: NewsItem[], type: 'news' | 'events', city: string): void {
  container.setAttribute('aria-busy', 'false');
  const ul = document.createElement('ul');
  ul.className = 'widget-list';
  ul.setAttribute('role', 'list');

  for (const item of items) {
    const href = safeHref(item.link);
    if (href === null) continue;
    const li = document.createElement('li');
    li.className = 'widget-list-item';

    const div = document.createElement('div');
    div.className = 'widget-text-content';

    const a = document.createElement('a');
    a.setAttribute('href', href);
    a.setAttribute('target', '_blank');
    a.setAttribute('rel', 'noopener');
    a.className = 'widget-link';

    const titleSpan = document.createElement('span');
    titleSpan.className = 'widget-link-title';
    titleSpan.textContent = cleanTitle(item.title);

    const metaSpan = document.createElement('span');
    metaSpan.className = 'widget-meta';

    const sourceSpan = document.createElement('span');
    sourceSpan.textContent = item.source;

    const time = document.createElement('time');
    time.setAttribute('datetime', item.pubDate);
    time.textContent = formatDate(item.pubDate);

    metaSpan.appendChild(sourceSpan);
    metaSpan.appendChild(time);
    a.appendChild(titleSpan);
    a.appendChild(metaSpan);
    div.appendChild(a);
    li.appendChild(div);

    if (type === 'events') {
      const calUrl = createCalendarUrl(cleanTitle(item.title), href, `${city}, Japan`);
      const calA = document.createElement('a');
      calA.setAttribute('href', calUrl);
      calA.setAttribute('target', '_blank');
      calA.setAttribute('rel', 'noopener');
      calA.className = 'calendar-btn';
      calA.setAttribute('title', t('widgets.addToCalendar'));
      calA.setAttribute('aria-label', t('widgets.addNamed', { title: cleanTitle(item.title) }));
      // SVG is a hardcoded literal — not RSS data — safe to use innerHTML here
      calA.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="4" width="18" height="18" rx="2" ry="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/><line x1="12" y1="14" x2="12" y2="18"/><line x1="10" y1="16" x2="14" y2="16"/></svg>`;
      li.appendChild(calA);
    }

    ul.appendChild(li);
  }

  container.innerHTML = '';  // clear previous — safe: no user data
  container.appendChild(ul);
}

function renderEmptyState(container: HTMLElement, type: 'news' | 'events'): void {
  container.setAttribute('aria-busy', 'false');
  container.innerHTML = `<p class="widget-empty" role="status">${type === 'news' ? t('widgets.emptyNews') : t('widgets.emptyEvents')}</p>`;
}

/** A failed card is one quiet line (words, plus Try again): city.css collapses the card around it. */
function renderError(container: HTMLElement, message: string, onRetry?: () => void): void {
  container.setAttribute('aria-busy', 'false');
  container.innerHTML = `<p class="widget-empty widget-error" role="status">${message}</p>`;
  if (!onRetry) return;
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.className = 'btn btn-secondary weather-retry';
  retry.id = 'widget-weather-retry';
  retry.textContent = t('common.tryAgain');
  retry.addEventListener('click', onRetry);
  container.appendChild(retry);
}
