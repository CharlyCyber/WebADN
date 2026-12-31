// Noise floor: cuánto varía una misma web entre dos mediciones seguidas.
//
// Fase A de calibración. Sin este suelo de ruido, `compare` castiga
// diferencias que están dentro de la propia variabilidad de la medición
// (fuentes tardías, contenido rotativo, lazy-load). Se mide repitiendo la
// sonda sobre la misma URL y se guarda en la huella (`fingerprint.noiseFloor`)
// para que la comparación aplique bandas de tolerancia reales.

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function deltaPct(a, b) {
  if (a === null || b === null) return null;
  const base = Math.max(Math.abs(a), Math.abs(b));
  if (base === 0) return 0;
  return Math.round((Math.abs(a - b) / base) * 1000) / 10;
}

function collectMetrics(result, metrics) {
  if (!result) return;
  const add = (path, value) => {
    const n = num(value);
    if (n !== null) metrics[path] = n;
  };
  add("page.heightVh", result.page?.heightVh);
  add("sections.count", (result.sections || []).length);
  (result.sections || []).forEach((s, i) => {
    add(`sections[${i}].height`, s.height);
    add(`sections[${i}].hVh`, s.hVh);
  });
  add("type.display.size", result.type?.display?.size);
  add("type.roles.h1.size", result.type?.roles?.h1?.size);
}

/**
 * Compara dos resultados de sonda de la MISMA url/viewport y resume la
 * variabilidad. score 100 = idénticos; baja con la mayor desviación.
 */
export function summarizeRepeatability(first, second) {
  const a = {};
  const b = {};
  collectMetrics(first, a);
  collectMetrics(second, b);

  const metrics = [];
  for (const path of Object.keys(a)) {
    if (!(path in b)) continue;
    const d = deltaPct(a[path], b[path]);
    if (d === null) continue;
    metrics.push({ path, first: a[path], second: b[path], deltaPct: d });
  }
  metrics.sort((x, y) => y.deltaPct - x.deltaPct);

  const deltas = metrics.map((m) => m.deltaPct);
  const maxDeltaPct = deltas.length ? Math.max(...deltas) : 0;
  const meanDeltaPct = deltas.length ? Math.round((deltas.reduce((s, v) => s + v, 0) / deltas.length) * 10) / 10 : 0;
  const sectionHeightDeltas = metrics.filter((m) => /^sections\[\d+\]\.(height|hVh)$/.test(m.path)).map((m) => m.deltaPct);
  const pageDeltas = metrics.filter((m) => m.path === "page.heightVh").map((m) => m.deltaPct);
  const volatilePaths = metrics.filter((m) => m.deltaPct > 5).map((m) => m.path);
  const volatileSections = [...new Set(
    metrics.filter((m) => m.deltaPct > 5).map((m) => /^sections\[(\d+)\]/.exec(m.path)?.[1]).filter(Boolean).map(Number)
  )].sort((x, y) => x - y);

  const score = Math.max(0, Math.min(100, Math.round(100 - (maxDeltaPct * 1.5 + meanDeltaPct * 2))));

  return {
    score,
    comparedAt: new Date().toISOString(),
    metrics: metrics.slice(0, 60),
    summary: {
      maxDeltaPct,
      meanDeltaPct,
      maxSectionHeightDeltaPct: sectionHeightDeltas.length ? Math.max(...sectionHeightDeltas) : 0,
      maxPageHeightDeltaPct: pageDeltas.length ? Math.max(...pageDeltas) : 0,
      volatilePaths,
      volatileSections
    }
  };
}

/**
 * Resume la variabilidad entre N mediciones seguidas de la misma URL
 * (N ≥ 2): combina las comparaciones consecutivas quedándose con el peor
 * delta por métrica y la unión de volátiles. Con 2 mediciones equivale a
 * summarizeRepeatability. La puntuación usa la misma fórmula.
 */
export function summarizeRepeatabilityMulti(results = []) {
  const list = (results || []).filter(Boolean);
  if (list.length < 2) return null;
  if (list.length === 2) return summarizeRepeatability(list[0], list[1]);

  const byPath = new Map();
  const volatilePaths = new Set();
  const volatileSections = new Set();
  let maxDeltaPct = 0;
  let meanSum = 0;
  for (let i = 0; i < list.length - 1; i++) {
    const s = summarizeRepeatability(list[i], list[i + 1]);
    for (const m of s.metrics) {
      const prev = byPath.get(m.path);
      if (!prev || m.deltaPct > prev.deltaPct) byPath.set(m.path, m);
    }
    maxDeltaPct = Math.max(maxDeltaPct, s.summary.maxDeltaPct);
    meanSum += s.summary.meanDeltaPct;
    s.summary.volatilePaths.forEach((p) => volatilePaths.add(p));
    s.summary.volatileSections.forEach((x) => volatileSections.add(x));
  }
  const meanDeltaPct = Math.round((meanSum / (list.length - 1)) * 10) / 10;
  const metrics = [...byPath.values()].sort((a, b) => b.deltaPct - a.deltaPct).slice(0, 60);
  const sectionDeltas = metrics.filter((m) => /^sections\[\d+\]\.(height|hVh)$/.test(m.path)).map((m) => m.deltaPct);
  const pageDelta = metrics.find((m) => m.path === "page.heightVh")?.deltaPct ?? 0;
  const score = Math.max(0, Math.min(100, Math.round(100 - (maxDeltaPct * 1.5 + meanDeltaPct * 2))));
  return {
    score,
    comparedAt: new Date().toISOString(),
    measurements: list.length,
    metrics,
    summary: {
      maxDeltaPct,
      meanDeltaPct,
      maxSectionHeightDeltaPct: sectionDeltas.length ? Math.max(...sectionDeltas) : 0,
      maxPageHeightDeltaPct: pageDelta,
      volatilePaths: [...volatilePaths],
      volatileSections: [...volatileSections].sort((a, b) => a - b)
    }
  };
}

/** Fracción de tolerancia (0..0.3) a aplicar a alturas según el ruido medido. */
export function heightToleranceFraction(noiseFloor) {
  const v = Number(noiseFloor?.summary?.maxSectionHeightDeltaPct);
  if (!Number.isFinite(v) || v <= 0) return 0;
  return Math.min(0.3, v / 100);
}
