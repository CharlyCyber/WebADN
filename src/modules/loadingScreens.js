// Pantallas de carga / intros: resumen de las muestras tomadas DURANTE la
// navegación, mientras el loader aún existe. La sonda principal mide con
// todo ya asentado, así que sin este muestreo temprano el preloader —con
// su animación, su texto y su barra de progreso— nunca se describía.
//
// Función pura sobre las muestras del recorder in-page (siteProbe): cada
// muestra es { t, candidates:[{desc, text, coverage, position, zIndex,
// background, color, opacity, progress, animations:[{name, durationMs,
// delayMs, iterations, easing, playState, target}]}] }.

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * Convierte una sesión de muestras en la lista de pantallas de carga.
 *
 * Una candidata solo cuenta como pantalla de carga si DESAPARECE antes del
 * final del muestreo (un hero a pantalla completa o un vídeo de fondo se
 * quedan: son contenido, no un loader) y además es `fixed` o llegó a
 * mostrar un progreso (% / progressbar).
 *
 * @param {{samples?: Array, endedAt?: number|null}} session
 * @returns {Array<{desc, text, coverage, position, zIndex, background, color,
 *   visibleFromMs, visibleUntilMs, durationMs, progress:{values,max}|null,
 *   animations:Array, shots?:string[]}>}
 */
export function summarizeLoadingScreens(session) {
  const samples = (session?.samples || []).filter((s) => s && Array.isArray(s.candidates) && s.candidates.length);
  if (!samples.length) return [];
  const lastT = samples[samples.length - 1].t;
  // El recorder solo guarda muestras con candidatos: si endedAt existe, el
  // muestreo se detuvo porque ya no quedaba ningún overlay (todo se fue).
  // Si no, una candidata "desapareció" si no volvió a salir en muestras
  // posteriores durante un buen rato.
  const endedNaturally = session.endedAt != null;

  const groups = new Map();
  for (const sample of samples) {
    for (const c of sample.candidates) {
      if (!c?.desc) continue;
      let g = groups.get(c.desc);
      if (!g) {
        g = {
          desc: c.desc,
          firstT: sample.t, lastT: sample.t,
          position: c.position || null, zIndex: c.zIndex ?? null,
          background: c.background || null, color: c.color || null,
          coverage: 0, text: "",
          progressValues: new Set(),
          animations: new Map()
        };
        groups.set(c.desc, g);
      }
      g.lastT = Math.max(g.lastT, sample.t);
      g.coverage = Math.max(g.coverage, num(c.coverage) ?? 0);
      if (c.text) g.text = String(c.text).slice(0, 160);
      const p = num(c.progress);
      if (p !== null && p >= 0 && p <= 100) g.progressValues.add(Math.round(p));
      for (const a of c.animations || []) {
        if (!a) continue;
        const key = `${a.name || ""}|${a.durationMs ?? ""}|${a.target || ""}`;
        if (!g.animations.has(key)) {
          g.animations.set(key, {
            name: a.name || "animation",
            durationMs: num(a.durationMs),
            delayMs: num(a.delayMs) || 0,
            iterations: a.iterations ?? 1,
            easing: a.easing || null,
            playState: a.playState || null,
            target: a.target || "self"
          });
        }
      }
    }
  }

  const screens = [];
  for (const g of groups.values()) {
    const disappeared = endedNaturally || g.lastT < lastT - 600;
    const hasProgress = g.progressValues.size > 0;
    if (!disappeared) continue; // sigue en pantalla al final: es contenido (hero, fondo…)
    if (g.position !== "fixed" && !hasProgress) continue; // fijo, o con progreso visible
    const values = [...g.progressValues].sort((a, b) => a - b);
    screens.push({
      desc: g.desc,
      text: g.text || null,
      coverage: Math.round(g.coverage * 100) / 100,
      position: g.position,
      zIndex: g.zIndex,
      background: g.background,
      color: g.color,
      visibleFromMs: Math.round(g.firstT),
      visibleUntilMs: Math.round(g.lastT),
      durationMs: Math.round(g.lastT - g.firstT),
      progress: hasProgress ? { values, max: values[values.length - 1] } : null,
      animations: [...g.animations.values()].sort((a, b) => (b.durationMs || 0) - (a.durationMs || 0))
    });
  }
  screens.sort((a, b) => a.visibleFromMs - b.visibleFromMs);
  return screens.slice(0, 4);
}

/** ¿La sesión capturó algún overlay que desapareció (loader/intro)? */
export function hasLoadingScreen(session) {
  return summarizeLoadingScreens(session).length > 0;
}
