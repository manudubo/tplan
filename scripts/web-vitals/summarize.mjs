#!/usr/bin/env node
/**
 * Web Vitals de laboratorio contra los presupuestos (docs/practices/web-vitals-budgets.md).
 *
 *   node scripts/web-vitals/summarize.mjs <dir> <out.json> [--sugerir]
 *
 * Lee <dir>/records/*.json (los escribe tests/e2e/web-vitals.spec.ts), calcula la mediana por vista y la compara con
 * scripts/web-vitals/budgets.json. Escribe <out.json> (pequeño: métricas, estados y veredicto), agrega la tabla a
 * $GITHUB_STEP_SUMMARY si existe e imprime una anotación por métrica en aviso o falla.
 *
 * Código de salida: 1 solo si alguna métrica pasa su tope más el margen, o si no se midió ninguna vista (arnés roto).
 * Un aviso (sobre el tope, dentro del margen) o una vista sin dato salen con 0. --sugerir agrega al JSON los topes que
 * saldrían de esta corrida, para calibrar.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { aggregate, annotations, compare, loadBudgets, renderMarkdown, suggestBudgets } from './metrics.mjs';

export const BUDGETS_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'budgets.json');

/** Los registros de una corrida; un archivo que no es JSON se ignora (y se cuenta). */
export function readRecords(dir) {
  const recDir = path.join(dir, 'records');
  if (!fs.existsSync(recDir)) return { records: [], unreadable: 0 };
  let unreadable = 0;
  const records = [];
  for (const f of fs.readdirSync(recDir).filter((x) => x.endsWith('.json')).sort()) {
    try {
      records.push(JSON.parse(fs.readFileSync(path.join(recDir, f), 'utf8')));
    } catch {
      unreadable++;
    }
  }
  return { records, unreadable };
}

export function summarize({ dir, budgetsRaw, suggest = false }) {
  const budgets = loadBudgets(budgetsRaw);
  const { records, unreadable } = readRecords(dir);
  const agg = aggregate(records);
  const result = compare(agg, budgets);
  const label = [...new Set(records.map((r) => (r && typeof r.label === 'string' && /^[a-z0-9-]{1,30}$/.test(r.label) ? r.label : '')).filter(Boolean))].join(',');
  return {
    schema: 1,
    label,
    profile: budgets.perfil,
    verdict: result.verdict,
    counts: result.counts,
    unreadable,
    views: agg,
    rows: result.rows,
    unbudgeted: result.unbudgeted,
    ...(suggest ? { suggested: suggestBudgets(agg) } : {}),
    markdown: renderMarkdown(result, label),
    annotations: annotations(result),
  };
}

async function main(argv) {
  const [dir, out, ...flags] = argv;
  if (!dir || !out) {
    console.error('uso: node scripts/web-vitals/summarize.mjs <dir> <out.json> [--sugerir]');
    return 2;
  }
  const s = summarize({ dir, budgetsRaw: JSON.parse(fs.readFileSync(BUDGETS_FILE, 'utf8')), suggest: flags.includes('--sugerir') });
  const { markdown, annotations: notes, ...data } = s;
  fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  fs.writeFileSync(out, `${JSON.stringify(data, null, 1)}\n`);
  console.log(markdown);
  for (const n of notes) console.log(n);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
  if (s.verdict === 'falla') console.log(s.rows.some((r) => r.status === 'falla') ? 'Web Vitals: al menos una métrica pasa su tope más el margen.' : 'Web Vitals: no se midió ninguna vista con presupuesto.');
  return s.verdict === 'falla' ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (e) => { console.error(String(e?.message ?? e)); process.exit(2); });
}
