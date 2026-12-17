/**
 * Web Vitals de laboratorio (docs/practices/web-vitals-budgets.md): de los registros crudos que escribe
 * tests/e2e/web-vitals.spec.ts a las métricas por vista, y de las métricas a un estado contra los presupuestos de
 * scripts/web-vitals/budgets.json. Sin dependencias: solo lo que trae Node.
 *
 * Un registro crudo es una carga en frío de una vista (una repetición):
 *   { schema: 1, label, view, rep, fcp, lcp, shifts: [{ t, v }], longtasks: [{ s, d }], events: [{ id, d }],
 *     transferBytes, hasMap, expectTag }
 * Los tiempos están en ms desde el inicio de la navegación del documento final (después de las redirecciones del IdP
 * simulado).
 */

export const RECORD_SCHEMA = 1;
export const METRICS = ['lcpMs', 'cls', 'tbtMs', 'inpMs', 'transferKb'];
export const STATUSES = ['ok', 'aviso', 'falla', 'sin-dato', 'sin-tope'];

const finite = (v) => typeof v === 'number' && Number.isFinite(v);

/** CLS de Core Web Vitals: la ventana de sesión más grande (huecos menores a 1 s, ventana de hasta 5 s). */
export function clsOf(shifts) {
  let cls = 0;
  let cur = 0;
  let first = 0;
  let last = 0;
  for (const s of [...(shifts ?? [])].filter((x) => x && finite(x.t) && finite(x.v)).sort((a, b) => a.t - b.t)) {
    if (cur > 0 && (s.t - last >= 1000 || s.t - first >= 5000)) cur = 0;
    if (cur === 0) first = s.t;
    cur += s.v;
    last = s.t;
    cls = Math.max(cls, cur);
  }
  return Math.round(cls * 10000) / 10000;
}

/**
 * TBT de laboratorio: la parte de cada tarea larga que pasa de 50 ms, contando solo lo que termina después del FCP
 * (sin FCP, todas). Es la misma definición de Lighthouse, con el fin de la observación en lugar del TTI.
 */
export function tbtOf(longtasks, fcp) {
  const from = finite(fcp) ? fcp : 0;
  let total = 0;
  for (const t of longtasks ?? []) {
    if (!t || !finite(t.s) || !finite(t.d)) continue;
    const end = t.s + t.d;
    if (end <= from) continue;
    const start = Math.max(t.s, from);
    total += Math.max(0, end - start - 50);
  }
  return Math.round(total);
}

/** Aproximación de INP en laboratorio: la duración más larga entre las interacciones (por interactionId). Null sin ninguna. */
export function inpProxyOf(events) {
  const byId = new Map();
  for (const e of events ?? []) {
    if (!e || !finite(e.id) || e.id <= 0 || !finite(e.d)) continue;
    byId.set(e.id, Math.max(byId.get(e.id) ?? 0, e.d));
  }
  if (byId.size === 0) return null;
  return Math.round(Math.max(...byId.values()));
}

export function median(values) {
  const s = values.filter(finite).sort((a, b) => a - b);
  if (s.length === 0) return null;
  const n = s.length;
  return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
}

/** Las métricas de una repetición. Lo que el navegador no midió queda en null, nunca en cero. */
export function metricsOf(record) {
  return {
    lcpMs: finite(record.lcp) && record.lcp > 0 ? Math.round(record.lcp) : null,
    cls: Array.isArray(record.shifts) ? clsOf(record.shifts) : null,
    tbtMs: Array.isArray(record.longtasks) ? tbtOf(record.longtasks, record.fcp) : null,
    inpMs: inpProxyOf(record.events),
    transferKb: finite(record.transferBytes) && record.transferBytes > 0 ? Math.round(record.transferBytes / 102.4) / 10 : null,
  };
}

/** Un registro sirve si es del esquema conocido, nombra una vista y trae la repetición. Los demás se ignoran, no se reparan. */
export function isRecord(r) {
  return !!r && typeof r === 'object' && r.schema === RECORD_SCHEMA && typeof r.view === 'string' && /^[a-z0-9-]{1,40}$/.test(r.view) && Number.isInteger(r.rep);
}

/** Por vista: la mediana de cada métrica entre repeticiones y su dispersión (máximo menos mínimo). */
export function aggregate(records) {
  const byView = new Map();
  for (const r of records.filter(isRecord)) {
    if (!byView.has(r.view)) byView.set(r.view, []);
    byView.get(r.view).push(r);
  }
  const out = {};
  for (const [view, list] of byView) {
    const per = list.map(metricsOf);
    const m = {};
    const spread = {};
    for (const k of METRICS) {
      const vals = per.map((p) => p[k]).filter(finite);
      m[k] = median(vals);
      spread[k] = vals.length ? Math.round((Math.max(...vals) - Math.min(...vals)) * 10000) / 10000 : null;
    }
    out[view] = {
      reps: list.length,
      metrics: m,
      spread,
      lcpRuns: per.map((p) => p.lcpMs),
      hasMap: list.some((r) => r.hasMap === true),
      expectTag: list.map((r) => r.expectTag === true),
    };
  }
  return out;
}

/**
 * El estado de un valor frente a su tope. `margin` es relativo (0,15 = 15 % sobre el tope) salvo para CLS, donde es
 * absoluto (0,02). ok: hasta el tope; aviso: sobre el tope, dentro del margen; falla: sobre el tope más el margen.
 */
export function statusOf(metric, value, limit, margin) {
  if (!finite(limit)) return 'sin-tope';
  if (!finite(value)) return 'sin-dato';
  if (value <= limit) return 'ok';
  const ceiling = metric === 'cls' ? limit + margin : limit * (1 + margin);
  return value > ceiling + 1e-9 ? 'falla' : 'aviso';
}

/** Lee y valida budgets.json: cada tope es un número positivo con su explicación en castellano. Tira con la lista de errores. */
export function loadBudgets(raw) {
  const errors = [];
  const b = raw && typeof raw === 'object' ? raw : {};
  if (b.version !== 1) errors.push('version debe ser 1');
  if (typeof b.nota !== 'string' || b.nota.length < 40) errors.push('nota: falta la explicación general');
  for (const k of METRICS) {
    const m = b.margen?.[k];
    if (!finite(m?.valor) || m.valor < 0 || m.valor > 1) errors.push(`margen.${k}.valor: número entre 0 y 1`);
    if (typeof m?.por_que !== 'string' || m.por_que.length < 20) errors.push(`margen.${k}.por_que: falta`);
  }
  const p = b.perfil ?? {};
  if (!(p.ancho === 390)) errors.push('perfil.ancho debe ser 390');
  for (const k of ['alto', 'cpu', 'latenciaMs', 'bajadaKbps', 'subidaKbps', 'repeticiones']) if (!finite(p[k]) || p[k] <= 0) errors.push(`perfil.${k}: número positivo`);
  const views = b.vistas && typeof b.vistas === 'object' ? b.vistas : {};
  if (Object.keys(views).length === 0) errors.push('vistas: ninguna');
  for (const [view, v] of Object.entries(views)) {
    if (!/^[a-z0-9-]{1,40}$/.test(view)) errors.push(`vistas.${view}: nombre inválido`);
    for (const [k, entry] of Object.entries(v ?? {})) {
      if (!METRICS.includes(k)) { errors.push(`vistas.${view}.${k}: métrica desconocida`); continue; }
      if (!finite(entry?.tope) || entry.tope <= 0) errors.push(`vistas.${view}.${k}.tope: número positivo`);
      if (typeof entry?.por_que !== 'string' || entry.por_que.length < 20) errors.push(`vistas.${view}.${k}.por_que: falta la explicación`);
    }
    if (!v || !v.lcpMs || !v.cls || !v.tbtMs || !v.transferKb) errors.push(`vistas.${view}: faltan lcpMs, cls, tbtMs o transferKb`);
  }
  if (errors.length) throw new Error(`budgets.json inválido:\n- ${errors.join('\n- ')}`);
  return b;
}

/**
 * Compara una corrida con los presupuestos. Una vista con presupuesto y sin registros queda "sin-dato" (aviso, no
 * falla: la página no abrió y eso lo informa Playwright). Una vista medida sin presupuesto se informa y no cuenta.
 */
export function compare(aggregated, budgets) {
  const rows = [];
  for (const [view, limits] of Object.entries(budgets.vistas)) {
    const got = aggregated[view];
    for (const k of METRICS) {
      if (!limits[k]) continue;
      const value = got ? got.metrics[k] : null;
      const margin = budgets.margen[k].valor;
      rows.push({ view, metric: k, value, limit: limits[k].tope, margin, status: got ? statusOf(k, value, limits[k].tope, margin) : 'sin-dato' });
    }
  }
  const unbudgeted = Object.keys(aggregated).filter((v) => !budgets.vistas[v]).sort();
  const count = (s) => rows.filter((r) => r.status === s).length;
  const measured = Object.keys(aggregated).filter((v) => budgets.vistas[v]).length;
  // Nada medido es un arnés roto, no una página rápida: también falla.
  const verdict = measured === 0 ? 'falla' : count('falla') > 0 ? 'falla' : count('aviso') + count('sin-dato') > 0 ? 'aviso' : 'ok';
  return { verdict, measured, rows, unbudgeted, counts: Object.fromEntries(STATUSES.map((s) => [s, count(s)])) };
}

const fmt = (metric, v) => (v === null || v === undefined ? 'sin dato' : metric === 'cls' ? v.toFixed(3) : metric === 'transferKb' ? `${v.toFixed(1)} KB` : `${Math.round(v)} ms`);

/** Tabla en Markdown para el resumen del job. Solo números y nombres de la lista de vistas: nada de texto libre. */
export function renderMarkdown(result, label = '') {
  const head = `### Web Vitals de laboratorio${label ? ` (${label})` : ''}: ${result.verdict}\n\n`;
  const lines = ['| Vista | Métrica | Medido | Tope | Estado |', '|---|---|---:|---:|---|'];
  for (const r of result.rows) lines.push(`| ${r.view} | ${r.metric} | ${fmt(r.metric, r.value)} | ${fmt(r.metric, r.limit)} | ${r.status} |`);
  const extra = result.unbudgeted.length ? `\nMedidas sin presupuesto: ${result.unbudgeted.join(', ')}.\n` : '';
  return `${head}${lines.join('\n')}\n${extra}`;
}

/** Anotaciones de GitHub: error para falla, warning para aviso y sin dato. */
export function annotations(result) {
  return result.rows
    .filter((r) => r.status === 'falla' || r.status === 'aviso' || r.status === 'sin-dato')
    .map((r) => {
      const level = r.status === 'falla' ? 'error' : 'warning';
      const what = r.status === 'sin-dato' ? 'sin dato' : `${fmt(r.metric, r.value)} sobre el tope de ${fmt(r.metric, r.limit)}`;
      return `::${level} title=Web Vitals ${r.view}::${r.metric} ${what} (${r.status})`;
    });
}

/**
 * Topes sugeridos desde una corrida (para calibrar después de las primeras corridas en CI): la mediana más 20 %,
 * redondeada hacia arriba (100 ms, 10 KB, 0,01 de CLS). Nunca baja de los umbrales "buenos" de Core Web Vitals, para
 * que calibrar no apriete por debajo de lo que se le pide a la web en general.
 */
export function suggestBudgets(aggregated) {
  const floor = { lcpMs: 2500, cls: 0.1, tbtMs: 200, inpMs: 200, transferKb: 10 };
  const step = { lcpMs: 100, cls: 0.01, tbtMs: 50, inpMs: 50, transferKb: 10 };
  const out = {};
  for (const [view, a] of Object.entries(aggregated)) {
    out[view] = {};
    for (const k of METRICS) {
      const v = a.metrics[k];
      if (!finite(v)) continue;
      const raw = Math.max(floor[k], v * 1.2);
      out[view][k] = Math.round(Math.ceil(raw / step[k] - 1e-9) * step[k] * 100) / 100;
    }
  }
  return out;
}
