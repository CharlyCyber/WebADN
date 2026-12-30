// Descubrimiento de breakpoints reales del sitio (Fase B responsive).
// La sonda mide en anchos fijos (390/834/1440/1920); los cambios de layout
// reales ocurren en los @media/@container del CSS de la página. Este módulo
// extrae esos anchos de las condiciones recolectadas por probeLib y planifica
// viewports extra `bp-<ancho>` para medir exactamente ahí.

const WIDTH_RE = /(?:min|max)-width\s*:\s*([\d.]+)\s*(px|em|rem)?/gi;

/** Extrae anchos (px) de condiciones tipo "(max-width: 768px) and ...". */
export function widthsFromCondition(condition) {
  if (!condition || typeof condition !== "string") return [];
  const out = [];
  for (const m of condition.matchAll(WIDTH_RE)) {
    const value = Number(m[1]);
    if (!Number.isFinite(value) || value <= 0) continue;
    const unit = (m[2] || "px").toLowerCase();
    out.push(Math.round(unit === "px" ? value : value * 16));
  }
  return out;
}

/**
 * De una lista de textos CSS o condiciones sueltos, devuelve los anchos de
 * breakpoint únicos y ordenados, fusionando los que estén a ≤4px (p. ej.
 * 767/768/769 del mismo escalón).
 */
export function extractBreakpointWidths(texts = []) {
  const all = [];
  for (const t of texts || []) {
    if (typeof t !== "string") continue;
    // Si parece una condición suelta se parsea directo; si es CSS completo
    // se buscan primero las cabeceras @media/@container.
    const fromConditions = widthsFromCondition(t);
    if (fromConditions.length) all.push(...fromConditions);
    for (const m of t.matchAll(/@(?:media|container)\s+([^{]+)\{/g)) {
      all.push(...widthsFromCondition(m[1]));
    }
  }
  const sorted = [...new Set(all)].filter((w) => w >= 240 && w <= 2560).sort((a, b) => a - b);
  const merged = [];
  for (const w of sorted) {
    const last = merged[merged.length - 1];
    if (last !== undefined && w - last <= 4) continue;
    merged.push(w);
  }
  return merged;
}

/** Nombre de viewport para un breakpoint: `bp-768`. */
export function breakpointViewportName(width) {
  return `bp-${Math.round(width)}`;
}

/** Ancho de un viewport `bp-<n>`, o null si el nombre no es de breakpoint. */
export function parseBreakpointViewportName(name) {
  const m = /^bp-(\d+)$/.exec(String(name || ""));
  return m ? Number(m[1]) : null;
}

/**
 * Elige qué anchos extra medir: los que no estén ya cubiertos (±minGap de un
 * viewport existente), priorizando ≤1280px (donde suelen estar los cambios
 * de layout) y devolviendo como máximo `max` anchos ordenados.
 */
export function planBreakpointViewports(foundWidths, existingWidths = [], { max = 2, minGap = 32 } = {}) {
  const existing = (existingWidths || []).filter((w) => Number.isFinite(w));
  const candidates = [...new Set(foundWidths || [])]
    .filter((w) => Number.isFinite(w) && w >= 240 && w <= 2560)
    .filter((w) => !existing.some((e) => Math.abs(e - w) <= minGap));
  const priority = [...candidates].sort((a, b) => {
    const pa = a <= 1280 ? 0 : 1;
    const pb = b <= 1280 ? 0 : 1;
    return pa - pb || a - b;
  });
  return priority.slice(0, Math.max(0, max)).sort((a, b) => a - b);
}
