// node --test scripts/web-vitals/*.test.mjs (run by the test-scripts job of ci.yml).
// Web Vitals de laboratorio (docs/practices/web-vitals-budgets.md): las métricas desde los registros crudos, el estado
// contra el tope y el margen, el veredicto que decide si el job falla, el archivo de presupuestos y la medición A/B de
// VITE_VT_EXPECT_MAP.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  METRICS, aggregate, annotations, clsOf, compare, inpProxyOf, loadBudgets, median, metricsOf, renderMarkdown, statusOf, suggestBudgets, tbtOf,
} from './metrics.mjs';
import { BUDGETS_FILE, summarize } from './summarize.mjs';
import { THRESHOLD_MS, checkSides, compareAb, renderAb, verdictOf } from './compare-ab.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BUDGETS = JSON.parse(fs.readFileSync(BUDGETS_FILE, 'utf8'));
const clone = (v) => JSON.parse(JSON.stringify(v));

// The dialog view is the one with an interaction (its INP proxy has a budget); the others have none.
const rec = (view, rep, over = {}) => ({
  schema: 1, label: 'pr', view, rep, fcp: 800, lcp: 1500,
  shifts: [], longtasks: [], events: view === 'dialog-create-trip' ? [{ id: 1, d: 80 }] : [], transferBytes: 100 * 1024, hasMap: false, expectTag: false, ...over,
});

function runDir(records) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wv-'));
  fs.mkdirSync(path.join(dir, 'records'));
  records.forEach((r, i) => fs.writeFileSync(path.join(dir, 'records', `${r.view}-${i}.json`), JSON.stringify(r)));
  return dir;
}

// --- métricas ----------------------------------------------------------------------------------------------------
test('CLS es la ventana de sesión más grande, no la suma de todo', () => {
  assert.equal(clsOf([]), 0);
  // Dos ventanas separadas por más de 1 s: gana la mayor, no la suma.
  assert.equal(clsOf([{ t: 100, v: 0.05 }, { t: 300, v: 0.05 }, { t: 2000, v: 0.08 }]), 0.1);
  // Una ventana no dura más de 5 s aunque los saltos estén a menos de 1 s.
  const steady = Array.from({ length: 12 }, (_, i) => ({ t: i * 900, v: 0.01 }));
  assert.ok(clsOf(steady) <= 0.06 + 1e-9);
  // Orden de llegada indistinto y entradas basura ignoradas.
  assert.equal(clsOf([{ t: 2000, v: 0.08 }, null, { t: 'x', v: 1 }, { t: 100, v: 0.05 }, { t: 300, v: 0.05 }]), 0.1);
});

test('TBT cuenta lo que pasa de 50 ms y solo después del FCP', () => {
  assert.equal(tbtOf([{ s: 100, d: 120 }], 0), 70);
  assert.equal(tbtOf([{ s: 100, d: 120 }], 500), 0); // termina antes del FCP
  assert.equal(tbtOf([{ s: 400, d: 200 }], 500), 50); // solo los 100 ms después del FCP cuentan, menos 50
  assert.equal(tbtOf([{ s: 1000, d: 40 }, { s: 2000, d: 60 }], 500), 10);
  assert.equal(tbtOf([], 500), 0);
});

test('la aproximación de INP es la interacción más larga; sin interacción es null, no cero', () => {
  assert.equal(inpProxyOf([]), null);
  assert.equal(inpProxyOf([{ id: 0, d: 400 }]), null); // eventos sin interactionId no son interacciones
  assert.equal(inpProxyOf([{ id: 7, d: 40 }, { id: 7, d: 96 }, { id: 9, d: 64 }]), 96);
});

test('una métrica que el navegador no midió queda en null', () => {
  const m = metricsOf(rec('landing', 0, { lcp: null, transferBytes: 0, shifts: undefined }));
  assert.equal(m.lcpMs, null);
  assert.equal(m.transferKb, null);
  assert.equal(m.cls, null);
  assert.equal(m.inpMs, null);
  assert.equal(metricsOf(rec('landing', 0)).transferKb, 100);
});

test('mediana y dispersión por vista; los registros de otro esquema se ignoran', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
  assert.equal(median([]), null);
  const a = aggregate([rec('dashboard', 0, { lcp: 1000 }), rec('dashboard', 1, { lcp: 3000 }), rec('dashboard', 2, { lcp: 1200 }), { ...rec('dashboard', 3), schema: 2 }, { view: '../x', rep: 0, schema: 1 }]);
  assert.deepEqual(Object.keys(a), ['dashboard']);
  assert.equal(a.dashboard.reps, 3);
  assert.equal(a.dashboard.metrics.lcpMs, 1200);
  assert.equal(a.dashboard.spread.lcpMs, 2000);
});

// --- tope y margen -----------------------------------------------------------------------------------------------
test('estado: ok hasta el tope, aviso dentro del margen, falla pasado el margen', () => {
  assert.equal(statusOf('lcpMs', 4000, 4000, 0.15), 'ok');
  assert.equal(statusOf('lcpMs', 4500, 4000, 0.15), 'aviso');
  assert.equal(statusOf('lcpMs', 4600, 4000, 0.15), 'aviso'); // justo en el tope más el margen
  assert.equal(statusOf('lcpMs', 4601, 4000, 0.15), 'falla');
  // CLS: margen absoluto, no relativo.
  assert.equal(statusOf('cls', 0.11, 0.1, 0.02), 'aviso');
  assert.equal(statusOf('cls', 0.12, 0.1, 0.02), 'aviso');
  assert.equal(statusOf('cls', 0.121, 0.1, 0.02), 'falla');
  assert.equal(statusOf('lcpMs', null, 4000, 0.15), 'sin-dato');
  assert.equal(statusOf('inpMs', 300, undefined, 0.25), 'sin-tope');
});

test('veredicto: falla con una métrica fuera de margen o sin ninguna vista medida; aviso por lo demás', () => {
  const b = loadBudgets(BUDGETS);
  const ok = aggregate(Object.keys(b.vistas).map((v) => rec(v, 0)));
  assert.equal(compare(ok, b).verdict, 'ok');

  const slow = aggregate([...Object.keys(b.vistas).filter((v) => v !== 'landing').map((v) => rec(v, 0)), rec('landing', 0, { lcp: 4300 })]);
  const warned = compare(slow, b);
  assert.equal(warned.verdict, 'aviso');
  assert.equal(warned.rows.find((r) => r.view === 'landing' && r.metric === 'lcpMs').status, 'aviso');

  const broken = aggregate([...Object.keys(b.vistas).filter((v) => v !== 'landing').map((v) => rec(v, 0)), rec('landing', 0, { lcp: 9000 })]);
  assert.equal(compare(broken, b).verdict, 'falla');

  // Una vista que no abrió es "sin dato": aviso, no falla (Playwright ya informa la página rota).
  const missing = compare(aggregate([rec('dashboard', 0)]), b);
  assert.equal(missing.verdict, 'aviso');
  assert.ok(missing.rows.some((r) => r.view === 'landing' && r.status === 'sin-dato'));

  // La interacción del diálogo sin medir es un aviso.
  const noTap = compare(aggregate(Object.keys(b.vistas).map((v) => rec(v, 0, { events: [] }))), b);
  assert.equal(noTap.verdict, 'aviso');
  assert.deepEqual(noTap.rows.filter((r) => r.status !== 'ok').map((r) => `${r.view}.${r.metric}`), ['dialog-create-trip.inpMs']);
  // Nada medido es un arnés roto.
  assert.equal(compare({}, b).verdict, 'falla');
  // Una vista medida sin presupuesto se informa y no cuenta.
  const extra = compare(aggregate([...Object.keys(b.vistas).map((v) => rec(v, 0)), rec('nueva', 0)]), b);
  assert.deepEqual(extra.unbudgeted, ['nueva']);
  assert.equal(extra.verdict, 'ok');
});

test('la tabla y las anotaciones salen solo de números y nombres de vista', () => {
  const b = loadBudgets(BUDGETS);
  const r = compare(aggregate([rec('landing', 0, { lcp: 9000 }), rec('dashboard', 0, { lcp: 4300 })]), b);
  const md = renderMarkdown(r, 'pr');
  assert.match(md, /\| landing \| lcpMs \| 9000 ms \| 4000 ms \| falla \|/);
  const notes = annotations(r);
  assert.ok(notes.some((n) => n.startsWith('::error title=Web Vitals landing::lcpMs')));
  assert.ok(notes.some((n) => n.startsWith('::warning title=Web Vitals dashboard::lcpMs')));
  for (const n of notes) assert.doesNotMatch(n, /\n/);
});

test('sugerir topes: mediana más 20 %, nunca por debajo de los umbrales buenos', () => {
  const s = suggestBudgets(aggregate([rec('landing', 0, { lcp: 3000, shifts: [{ t: 10, v: 0.2 }] }), rec('profile', 0, { lcp: 900 })]));
  assert.equal(s.landing.lcpMs, 3600);
  assert.equal(s.landing.cls, 0.24);
  assert.equal(s.profile.lcpMs, 2500);
  assert.equal(s.profile.cls, 0.1);
  assert.equal(s.profile.inpMs, undefined);
});

// --- el archivo de presupuestos ----------------------------------------------------------------------------------
test('budgets.json: cada número tiene su explicación en castellano, el perfil es de 390 px', () => {
  const b = loadBudgets(BUDGETS);
  assert.equal(b.perfil.ancho, 390);
  for (const [view, v] of Object.entries(b.vistas)) {
    for (const [k, entry] of Object.entries(v)) {
      assert.ok(METRICS.includes(k), `${view}.${k}`);
      assert.ok(entry.por_que.length >= 20, `${view}.${k}`);
    }
  }
  // Las vistas de tests/e2e/visual.spec.ts, más la ciudad demo de VITE_VT_EXPECT_MAP.
  assert.deepEqual(Object.keys(b.vistas).sort(), ['city-tokyo', 'dashboard', 'dialog-create-trip', 'editor-route', 'landing', 'profile', 'styleguide', 'trip-city']);
  const uxViews = JSON.parse(fs.readFileSync(path.join(HERE, '../ux-review/view-map.json'), 'utf8')).views;
  for (const v of uxViews) assert.ok(b.vistas[v], `la vista ${v} de la revisión de UX no tiene presupuesto`);
});

test('budgets.json roto: se rechaza con la lista de errores, no se ignora', () => {
  const bad = clone(BUDGETS);
  delete bad.vistas.landing.cls;
  bad.vistas.dashboard.lcpMs.por_que = '';
  bad.margen.cls.valor = 3;
  bad.vistas.profile.velocidad = { tope: 1, por_que: 'una métrica que no existe en el arnés' };
  assert.throws(() => loadBudgets(bad), (e) => /landing: faltan/.test(e.message) && /dashboard\.lcpMs\.por_que/.test(e.message) && /margen\.cls/.test(e.message) && /profile\.velocidad/.test(e.message));
});

// --- el script de línea de comandos ------------------------------------------------------------------------------
test('summarize.mjs sale con 1 solo cuando algo pasa el margen, y escribe un JSON chico', () => {
  const views = Object.keys(BUDGETS.vistas);
  const good = runDir(views.flatMap((v) => [0, 1, 2].map((i) => rec(v, i))));
  const out = path.join(good, 'summary.json');
  execFileSync(process.execPath, [path.join(HERE, 'summarize.mjs'), good, out], { stdio: 'pipe', env: { ...process.env, GITHUB_STEP_SUMMARY: '' } });
  const s = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.equal(s.verdict, 'ok');
  assert.ok(fs.statSync(out).size < 64 * 1024);

  const warn = runDir(views.map((v) => rec(v, 0, v === 'landing' ? { lcp: 4300 } : {})));
  execFileSync(process.execPath, [path.join(HERE, 'summarize.mjs'), warn, path.join(warn, 's.json')], { stdio: 'pipe', env: { ...process.env, GITHUB_STEP_SUMMARY: '' } });

  const bad = runDir(views.map((v) => rec(v, 0, v === 'landing' ? { lcp: 9000 } : {})));
  assert.throws(() => execFileSync(process.execPath, [path.join(HERE, 'summarize.mjs'), bad, path.join(bad, 's.json')], { stdio: 'pipe', env: { ...process.env, GITHUB_STEP_SUMMARY: '' } }), (e) => e.status === 1);

  const empty = runDir([]);
  assert.throws(() => execFileSync(process.execPath, [path.join(HERE, 'summarize.mjs'), empty, path.join(empty, 's.json')], { stdio: 'pipe', env: { ...process.env, GITHUB_STEP_SUMMARY: '' } }), (e) => e.status === 1);
});

test('summarize: --sugerir agrega los topes calibrados y un archivo ilegible se cuenta', () => {
  const dir = runDir([rec('landing', 0)]);
  fs.writeFileSync(path.join(dir, 'records', 'roto.json'), '{');
  const s = summarize({ dir, budgetsRaw: BUDGETS, suggest: true });
  assert.equal(s.unreadable, 1);
  assert.equal(s.suggested.landing.lcpMs, 2500);
  assert.equal(s.label, 'pr');
});

// --- A/B de VITE_VT_EXPECT_MAP -----------------------------------------------------------------------------------
const side = (expect, lcpMap, lcpControl, n = 3) => [
  ...Array.from({ length: n }, (_, i) => rec('trip-city', i, { hasMap: true, expectTag: expect, lcp: lcpMap + i * 10 })),
  ...Array.from({ length: n }, (_, i) => rec('profile', i, { hasMap: false, expectTag: false, lcp: lcpControl + i * 10 })),
];

test('A/B: una diferencia de 50 ms o menos es sin impacto medible; más es empeora', () => {
  assert.equal(THRESHOLD_MS, 50);
  const same = compareAb(side(false, 2000, 1500), side(true, 2040, 1500));
  assert.equal(same.errors.length, 0);
  assert.equal(same.rows.find((r) => r.view === 'trip-city').deltaMs, 40);
  assert.equal(same.conclusion, 'sin-impacto-medible');

  const worse = compareAb(side(false, 2000, 1500), side(true, 2300, 1500));
  assert.equal(worse.rows.find((r) => r.view === 'trip-city').verdict, 'empeora');
  assert.equal(worse.conclusion, 'empeora');
  assert.match(renderAb(worse), /\| trip-city \| sí \| 2010 ms \| 2310 ms \| \+300 ms \| 20 ms \| empeora \|/);
  assert.match(renderAb(worse), /\| profile \| no \(control\) \|/);
});

test('A/B: una diferencia que no supera la dispersión es ruido', () => {
  assert.equal(verdictOf(120, 300), 'dentro-del-ruido');
  assert.equal(verdictOf(-120, 30), 'mejora');
  assert.equal(verdictOf(null, 0), 'sin-dato');
});

test('A/B: dos builds iguales no se comparan (la medición sería inválida)', () => {
  // Los dos lados sin la etiqueta: el lado "con flag" no es lo que dice ser.
  const r = compareAb(side(false, 2000, 1500), side(false, 2000, 1500));
  assert.equal(r.conclusion, 'invalida');
  assert.match(r.errors.join('\n'), /con flag: trip-city tiene #map y le falta/);
  // El lado "sin flag" con la etiqueta.
  assert.match(checkSides(aggregate(side(true, 1, 1)), aggregate(side(true, 1, 1))).join('\n'), /sin flag: trip-city/);
  // Sin vistas con mapa no hay nada que comparar.
  assert.match(checkSides({}, aggregate([rec('profile', 0)])).join('\n'), /ninguna vista medida tiene #map/);
});

test('compare-ab.mjs sale con 1 cuando la medición no vale y con 0 cuando sí, sea cual sea el resultado', () => {
  const off = runDir(side(false, 2000, 1500));
  const on = runDir(side(true, 2600, 1500));
  const out = path.join(on, 'ab.json');
  execFileSync(process.execPath, [path.join(HERE, 'compare-ab.mjs'), off, on, out], { stdio: 'pipe', env: { ...process.env, GITHUB_STEP_SUMMARY: '' } });
  assert.equal(JSON.parse(fs.readFileSync(out, 'utf8')).conclusion, 'empeora');
  assert.throws(() => execFileSync(process.execPath, [path.join(HERE, 'compare-ab.mjs'), off, off, out], { stdio: 'pipe', env: { ...process.env, GITHUB_STEP_SUMMARY: '' } }), (e) => e.status === 1);
});
