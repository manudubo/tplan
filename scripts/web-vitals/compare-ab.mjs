#!/usr/bin/env node
/**
 * Medición A/B de VITE_VT_EXPECT_MAP (auditoría 2026-12-12, pendiente 16; docs/design/innovacion/view-transitions.md):
 * el LCP de las mismas vistas con un build sin el flag y otro con el flag, del mismo arnés (tests/e2e/web-vitals.spec.ts).
 *
 *   node scripts/web-vitals/compare-ab.mjs <dir-sin-flag> <dir-con-flag> <out.json>
 *
 * Por vista: mediana y dispersión del LCP en cada lado y la diferencia (con flag menos sin flag). El criterio es el de la
 * ficha: una diferencia de 50 ms o menos es "sin impacto medible"; si la diferencia no supera la dispersión de los dos
 * lados, es "dentro del ruido". Las vistas sin #map son el control: no deberían moverse, y lo que se mueven es el ruido
 * de la máquina.
 *
 * Antes de comparar verifica que cada lado sea el build que dice ser: en el lado sin flag ninguna página tiene
 * <link rel="expect">; en el lado con flag la tiene toda página con #map. Si no, sale con 1 y no compara (una medición
 * de dos builds iguales diría "sin impacto" sin haber medido nada). Nunca falla por el resultado de la medición.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { aggregate, median } from './metrics.mjs';
import { readRecords } from './summarize.mjs';

export const THRESHOLD_MS = 50;

/** Errores de identidad de los builds: vacío si cada lado es lo que dice ser. */
export function checkSides(off, on) {
  const errors = [];
  for (const [view, a] of Object.entries(off)) if (a.expectTag.some(Boolean)) errors.push(`sin flag: ${view} tiene <link rel="expect"> (¿build con VITE_VT_EXPECT_MAP?)`);
  for (const [view, a] of Object.entries(on)) if (a.hasMap && !a.expectTag.every(Boolean)) errors.push(`con flag: ${view} tiene #map y le falta <link rel="expect"> (¿build sin VITE_VT_EXPECT_MAP?)`);
  if (!Object.values(on).some((a) => a.hasMap)) errors.push('con flag: ninguna vista medida tiene #map, no hay nada que comparar');
  return errors;
}

export function verdictOf(delta, noise) {
  if (delta === null) return 'sin-dato';
  if (Math.abs(delta) <= noise) return 'dentro-del-ruido';
  if (Math.abs(delta) <= THRESHOLD_MS) return 'sin-impacto-medible';
  return delta > 0 ? 'empeora' : 'mejora';
}

export function compareAb(offRecords, onRecords) {
  const off = aggregate(offRecords);
  const on = aggregate(onRecords);
  const errors = checkSides(off, on);
  const views = [...new Set([...Object.keys(off), ...Object.keys(on)])].sort();
  const rows = views.map((view) => {
    const a = off[view];
    const b = on[view];
    const lcpOff = a ? median(a.lcpRuns) : null;
    const lcpOn = b ? median(b.lcpRuns) : null;
    const delta = lcpOff !== null && lcpOn !== null ? Math.round(lcpOn - lcpOff) : null;
    const noise = Math.max(a?.spread.lcpMs ?? 0, b?.spread.lcpMs ?? 0);
    return { view, hasMap: !!(a?.hasMap || b?.hasMap), repsOff: a?.reps ?? 0, repsOn: b?.reps ?? 0, lcpOff, lcpOn, deltaMs: delta, noiseMs: Math.round(noise), verdict: verdictOf(delta, noise) };
  });
  const affected = rows.filter((r) => r.hasMap);
  const worst = affected.filter((r) => r.verdict === 'empeora').map((r) => r.view);
  const conclusion = errors.length ? 'invalida' : affected.some((r) => r.verdict === 'sin-dato') ? 'incompleta' : worst.length ? 'empeora' : 'sin-impacto-medible';
  return { schema: 1, thresholdMs: THRESHOLD_MS, conclusion, errors, rows };
}

const ms = (v) => (v === null ? 'sin dato' : `${Math.round(v)} ms`);

export function renderAb(r) {
  const lines = [
    `### VITE_VT_EXPECT_MAP: LCP con y sin el flag (${r.conclusion})`,
    '',
    ...(r.errors.length ? ['La medición no vale:', ...r.errors.map((e) => `- ${e}`), ''] : []),
    '| Vista | Tiene #map | LCP sin flag | LCP con flag | Diferencia | Ruido | Lectura |',
    '|---|---|---:|---:|---:|---:|---|',
    ...r.rows.map((x) => `| ${x.view} | ${x.hasMap ? 'sí' : 'no (control)'} | ${ms(x.lcpOff)} | ${ms(x.lcpOn)} | ${x.deltaMs === null ? 'sin dato' : `${x.deltaMs > 0 ? '+' : ''}${x.deltaMs} ms`} | ${x.noiseMs} ms | ${x.verdict} |`),
    '',
    `Criterio: diferencia de ${r.thresholdMs} ms o menos en las vistas con #map. Encenderlo en el deploy es decisión del dueño.`,
  ];
  return `${lines.join('\n')}\n`;
}

async function main(argv) {
  const [offDir, onDir, out] = argv;
  if (!offDir || !onDir || !out) {
    console.error('uso: node scripts/web-vitals/compare-ab.mjs <dir-sin-flag> <dir-con-flag> <out.json>');
    return 2;
  }
  const r = compareAb(readRecords(offDir).records, readRecords(onDir).records);
  fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  fs.writeFileSync(out, `${JSON.stringify(r, null, 1)}\n`);
  const md = renderAb(r);
  console.log(md);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${md}\n`);
  return r.conclusion === 'invalida' ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (e) => { console.error(String(e?.message ?? e)); process.exit(2); });
}
