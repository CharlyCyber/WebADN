// Sonda de medición: produce la "huella" (fingerprint) de un sitio renderizado.
// Se usa igual para la referencia (→ spec.json) y para el build (→ comparación).

import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { probeLib } from "./probeLib.js";
import { analyzeMotion } from "./motionAnalysis.js";
import { decodePng } from "./colorQuantizer.js";
import { handleOverlays } from "./overlayHandler.js";
import { waitForLoadingOverlays, hideLoadingOverlays } from "./loadingOverlay.js";
import { probeInteractionContract } from "./interactionContract.js";
import { createNetworkRecorder } from "./networkCapture.js";
import { inspectWasmUrls, glslShadersFromWasm } from "./wasmInspector.js";
import { summarizeRepeatability } from "./noiseFloor.js";
import { extractBreakpointWidths, planBreakpointViewports, parseBreakpointViewportName, breakpointViewportName } from "./breakpoints.js";

export const FINGERPRINT_VERSION = 5;

export const PROBE_VIEWPORTS = {
  desktop: { width: 1440, height: 900, isMobile: false, hasTouch: false,
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0 Safari/537.36" },
  mobile: { width: 390, height: 844, isMobile: true, hasTouch: true,
    userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1" },
  tablet: { width: 834, height: 1112, isMobile: false, hasTouch: true,
    userAgent: "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1" },
  wide: { width: 1920, height: 1080, isMobile: false, hasTouch: false,
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125 Safari/537.36" },
};

const DEPTHS = {
  fast: { dwell: 220, maxDwell: 650, maxStops: 16, hover: 6, shots: 10, intro: 2200 },
  standard: { dwell: 420, maxDwell: 1800, maxStops: 48, hover: 12, shots: 16, intro: 4500 },
  surgical: { dwell: 600, maxDwell: 2800, maxStops: 70, hover: 18, shots: 24, intro: 7000 },
};

export const GRID_COLS = 16;
export const GRID_ROWS = 9;

/** Reduce un PNG a una rejilla de color medio + densidad de bordes. */
export async function imageGrid(buffer, cols = GRID_COLS, rows = GRID_ROWS) {
  const img = await decodePng(buffer);
  if (!img) return null;
  const { width, height, channels, pixels } = img;
  const cells = [];
  let edgeSum = 0, edgeN = 0;
  const stepX = Math.max(1, Math.floor(width / (cols * 6)));
  const stepY = Math.max(1, Math.floor(height / (rows * 6)));
  for (let gy = 0; gy < rows; gy++) {
    for (let gx = 0; gx < cols; gx++) {
      const x0 = Math.floor((gx * width) / cols), x1 = Math.floor(((gx + 1) * width) / cols);
      const y0 = Math.floor((gy * height) / rows), y1 = Math.floor(((gy + 1) * height) / rows);
      let r = 0, g = 0, b = 0, n = 0, prev = -1;
      for (let y = y0; y < y1; y += stepY) {
        prev = -1;
        for (let x = x0; x < x1; x += stepX) {
          const i = (y * width + x) * channels;
          r += pixels[i]; g += pixels[i + 1]; b += pixels[i + 2]; n++;
          const lum = 0.2126 * pixels[i] + 0.7152 * pixels[i + 1] + 0.0722 * pixels[i + 2];
          if (prev >= 0) { edgeSum += Math.abs(lum - prev); edgeN++; }
          prev = lum;
        }
      }
      n = n || 1;
      cells.push([Math.round(r / n), Math.round(g / n), Math.round(b / n)]);
    }
  }
  return { cols, rows, cells, detail: Math.round((edgeSum / Math.max(edgeN, 1)) * 10) / 10 };
}

function diffSnap(a, b, prefix = "") {
  if (!a || !b) return [];
  const out = [];
  for (const k of Object.keys(a)) if (a[k] !== b[k] && b[k] !== undefined) out.push({ prop: prefix + k, from: a[k], to: b[k] });
  return out;
}

async function probeHover(page, depth, vp) {
  const targets = await page.evaluate((n) => window.__WADN.hoverTargets(n), depth.hover);
  const results = [];
  let cursor = null;
  for (const t of targets) {
    try {
      await page.evaluate((y) => window.__WADN.scrollTo(y), Math.max(0, t.docTop - vp.height / 2));
      await page.mouse.move(2, 2);
      await page.waitForTimeout(220);
      const before = await page.evaluate((id) => window.__WADN.hoverSnap(id), t.id);
      if (!before || !before.inView) continue;
      await page.mouse.move(before.x, before.y, { steps: 4 });
      await page.waitForTimeout(Math.min(900, Math.max(380, before.duration + 120)));
      const after = await page.evaluate((id) => window.__WADN.hoverSnap(id), t.id);
      if (!cursor) cursor = await page.evaluate(([x, y]) => window.__WADN.cursorFollower(x, y), [before.x, before.y]);
      if (!after) continue;
      const changes = [
        ...diffSnap(before.self, after.self),
        ...diffSnap(before.before, after.before, "::before "),
        ...diffSnap(before.after, after.after, "::after "),
        ...diffSnap(before.child, after.child, `${after.childTag || "child"} `),
      ];
      results.push({ kind: t.kind, desc: t.desc, changes, duration: before.duration, easing: before.easing });
    } catch { /* objetivo inestable: se ignora */ }
  }
  await page.mouse.move(2, 2).catch(() => {});
  const byKind = {};
  for (const r of results) {
    const k = (byKind[r.kind] = byKind[r.kind] || { targets: 0, withEffect: 0, props: {}, durations: [] });
    k.targets++;
    if (r.changes.length) { k.withEffect++; if (r.duration) k.durations.push(r.duration); }
    for (const c of r.changes) k.props[c.prop] = (k.props[c.prop] || 0) + 1;
  }
  for (const k of Object.values(byKind)) {
    k.durations.sort((a, b) => a - b);
    k.duration = k.durations.length ? k.durations[Math.floor(k.durations.length / 2)] : null;
    delete k.durations;
  }
  return { targets: results, byKind, customCursor: cursor };
}

/**
 * Resuelve cualquier nombre de viewport conocido: los fijos, los de
 * breakpoint descubierto (`bp-768`) y las variantes de escritorio
 * (`desktop-dark`, `desktop-reduced`). Devuelve null si no se reconoce.
 */
export function resolveViewportSpec(name) {
  if (PROBE_VIEWPORTS[name]) return PROBE_VIEWPORTS[name];
  const bpWidth = parseBreakpointViewportName(name);
  if (bpWidth) {
    const mobile = bpWidth < 600;
    return {
      width: bpWidth, height: mobile ? 844 : 900, isMobile: mobile, hasTouch: mobile,
      userAgent: mobile ? PROBE_VIEWPORTS.mobile.userAgent : PROBE_VIEWPORTS.desktop.userAgent
    };
  }
  if (name === "desktop-dark") return { ...PROBE_VIEWPORTS.desktop, colorScheme: "dark" };
  if (name === "desktop-reduced") return { ...PROBE_VIEWPORTS.desktop, reducedMotion: "reduce" };
  return null;
}

async function probeViewport(browser, url, name, opts) {
  const vp = opts.vpSpec || resolveViewportSpec(name) || PROBE_VIEWPORTS.desktop;
  const depth = DEPTHS[opts.depth] || DEPTHS.standard;
  const progress = (message) => opts.onProgress?.({ step: `probe-${name}`, message });
  const context = await browser.newContext({
    viewport: { width: vp.width, height: vp.height }, userAgent: vp.userAgent, isMobile: vp.isMobile, hasTouch: vp.hasTouch,
    deviceScaleFactor: 1, reducedMotion: vp.reducedMotion || "no-preference", ignoreHTTPSErrors: true,
    ...(vp.colorScheme ? { colorScheme: vp.colorScheme } : {}),
  });
  const page = await context.newPage();
  // Unificación (Fase A): la misma pasada de sonda también mapea la red y,
  // si hay .wasm, lo inspecciona — antes eso solo pasaba en el scraper.
  const collectNet = opts.collectNetwork !== false && (name === "desktop" || name === opts.primaryViewport);
  const networkRecorder = collectNet ? createNetworkRecorder() : null;
  if (networkRecorder) {
    page.on("request", (req) => { try { networkRecorder.request({ url: req.url(), method: req.method(), resourceType: req.resourceType() }); } catch {} });
    page.on("response", (res) => { try { networkRecorder.response({ url: res.url(), status: res.status(), contentType: (res.headers() || {})["content-type"] || "" }); } catch {} });
  }
  try {
    // Determinismo opcional: semilla fija para Math.random (contenido
    // pseudoaleatorio reproducible entre mediciones).
    const freezeSeed = opts.freezeSeed ?? (process.env.WEBADN_FREEZE_SEED ? Number(process.env.WEBADN_FREEZE_SEED) : null);
    if (Number.isFinite(freezeSeed)) {
      await page.addInitScript((seed) => {
        let t = (seed >>> 0) || 1;
        Math.random = () => {
          t += 0x6D2B79F5;
          let r = Math.imul(t ^ (t >>> 15), 1 | t);
          r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
          return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
        };
      }, Number(freezeSeed) >>> 0);
    }
    await page.addInitScript(probeLib);
    await page.addInitScript((ms) => {
      const go = () => window.__WADN && window.__WADN.startIntro(ms);
      if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", go, { once: true }); else go();
    }, depth.intro);
    progress(`Cargando (${name} ${vp.width}×${vp.height})...`);
    try {
      await page.goto(url, { waitUntil: "load", timeout: opts.timeoutMs });
    } catch (err) {
      // Sitios con streams eternos nunca disparan "load": seguimos si hay DOM.
      const ready = await page.evaluate(() => document.readyState).catch(() => "loading");
      if (ready === "loading") throw new Error(`No se pudo cargar ${url}: ${err.message.split("\n")[0]}`);
    }
    await page.evaluate(() => Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 4000))])).catch(() => {});
    await page.waitForTimeout(opts.settleMs ?? 1800);
    // Algunos sitios (GSAP, Lenis, Nuxt...) mantienen un preloader a pantalla
    // completa si una fuente o un asset tarda. Esperamos a que se vaya y, si se
    // queda colgado, lo ocultamos: si no, TODAS las capturas son el loader.
    const firstLoad = await waitForLoadingOverlays(page, { timeoutMs: Math.max(4000, depth.intro) }).catch(() => ({ forced: [] }));
    if (firstLoad.forced?.length) progress("Pantalla de carga bloqueada: ocultándola para medir el contenido...");
    await handleOverlays(page).catch(() => {});
    await page.evaluate(probeLib);
    // Secciones antes de medir la altura: con un contenedor de scroll fijo el
    // documento mide una pantalla, pero el contenido real es mucho más alto.
    await page.evaluate(() => window.__WADN.findSections()).catch(() => {});

    const metrics0 = await page.evaluate(() => window.__WADN.pageMetrics());
    // Pre-scroll rápido: dispara lazy-load para que la altura del documento sea la real.
    const pre = Math.min(metrics0.docHeight, vp.height * 40);
    for (let y = 0; y < pre; y += vp.height * 0.9) { await page.evaluate((v) => window.__WADN.scrollTo(v), y); await page.waitForTimeout(60); }
    await page.evaluate(() => window.__WADN.scrollTo(0));
    await page.waitForTimeout(500);
    // El pre-scroll ya disparó las entradas "una sola vez": recargamos para medirlas limpias.
    await page.reload({ waitUntil: "load", timeout: opts.timeoutMs }).catch(() => {});
    await page.evaluate(() => Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 3000))])).catch(() => {});
    progress("Midiendo animación de carga...");
    const reIntro = firstLoad.forced?.length ? Math.min(depth.intro, 1200) : depth.intro + 300;
    await page.waitForTimeout(reIntro);
    // Tras el reload el preloader vuelve a aparecer: si ya sabíamos que se atasca,
    // lo retiramos con espera mínima en vez de repetir todo el timeout completo.
    const reWaitMs = firstLoad.forced?.length ? 800 : depth.intro + 3000;
    const reLoad = await waitForLoadingOverlays(page, { timeoutMs: reWaitMs }).catch(() => ({ forced: [] }));
    if (reLoad.forced?.length) progress("Pantalla de carga bloqueada: ocultándola para medir el contenido...");
    await handleOverlays(page).catch(() => {});
    await hideLoadingOverlays(page).catch(() => {});
    await page.evaluate(probeLib);

    await page.evaluate(() => { window.__WADN.findSections(); window.__WADN.pickCandidates(450); });
    const metrics = await page.evaluate(() => window.__WADN.pageMetrics());

    // ---- pasada de movimiento ----
    const maxY = Math.max(0, metrics.docHeight - vp.height);
    const step = Math.max(vp.height / 3, maxY / depth.maxStops);
    const stops = [];
    for (let y = 0; y <= maxY + 1; y += step) stops.push(Math.min(maxY, Math.round(y)));
    if (stops[stops.length - 1] !== maxY) stops.push(maxY);
    progress(`Midiendo movimiento: ${stops.length} paradas de scroll...`);
    for (const y of stops) await page.evaluate(([v, d, m]) => window.__WADN.motionStop(v, d, m), [y, depth.dwell, depth.maxDwell]);
    const rawMotion = await page.evaluate(() => window.__WADN.motionResult());

    // ---- estático (con todo ya revelado) ----
    await page.evaluate(() => window.__WADN.scrollTo(0));
    await page.waitForTimeout(400);
    progress("Midiendo secciones, tipografía, color y efectos...");
    await page.evaluate(() => window.__WADN.findSections());
    const tops = (await page.evaluate(() => window.__WADN.sectionTops())).slice(0, 40);
    const sections = [];
    if (opts.shotsDir) await mkdir(opts.shotsDir, { recursive: true });
    // Cada sección se describe y captura CON EL SCROLL EN ELLA: así los
    // transforms ligados al scroll están en su estado real, no en el de scroll 0.
    for (const t of tops) {
      await page.evaluate((y) => window.__WADN.scrollTo(y), Math.min(t.top, maxY));
      await page.waitForTimeout(380);
      // Si el sitio re-muestra un loader al scroll, lo volvemos a ocultar.
      if (reLoad.forced?.length) await hideLoadingOverlays(page).catch(() => {});
      const s = await page.evaluate((i) => window.__WADN.describeSection(i), t.index);
      if (!s) continue;
      s.top = t.top; s.height = t.height;
      const plan = await page.evaluate((i) => window.__WADN.blueprint(i), t.index).catch(() => null);
      if (plan) {
        s.elements = plan.elements;
        s.container = plan.container;
        s.containers = plan.containers;
      }
      if (sections.length < depth.shots) {
        try {
          // Usamos el rect ACTUAL de la sección (no el top medido a scroll 0):
          // el lazy-load y los banners pueden desplazar el layout durante la pasada.
          const current = await page.evaluate((i) => {
            const sec = (window.__WADN.secs || [])[i];
            if (!sec || !sec.el) return null;
            const r = sec.el.getBoundingClientRect();
            return { top: r.top, height: r.height };
          }, t.index).catch(() => null);
          const scrolled = await page.evaluate(() => window.__WADN.scrollY());
          const sectionTop = current ? current.top : t.top - scrolled;
          const sectionHeight = current ? current.height : t.height;
          const offset = Math.max(0, Math.min(vp.height - 40, sectionTop));
          const h = Math.max(40, Math.min(vp.height - offset, sectionHeight));
          const file = `${opts.prefix || ""}${name}-s${String(t.index).padStart(2, "0")}.png`;
          const path = opts.shotsDir ? join(opts.shotsDir, file) : undefined;
          const buf = await page.screenshot({ clip: { x: 0, y: offset, width: vp.width, height: h }, path, timeout: 15000, animations: "allow" });
          s.shot = path ? file : null;
          s.grid = await imageGrid(buf);
        } catch { s.shot = null; s.grid = null; }
      }
      sections.push(s);
    }
    await page.evaluate(() => window.__WADN.scrollTo(0));
    await page.waitForTimeout(300);
    const style = await page.evaluate(() => window.__WADN.describeStyle());
    if (style.fluidScale && style.type && !style.type.fluidScale) style.type.fluidScale = style.fluidScale;
    const fontSources = await page.evaluate(() => window.__WADN.fontSources()).catch(() => null);
    if (fontSources && style.type) style.type.sources = fontSources;
    const motion = analyzeMotion(rawMotion, { vh: vp.height, totalStops: stops.length, sectionCount: sections.length });

    // ---- hover (solo escritorio) ----
    let hover = null;
    if (name === "desktop") {
      progress("Probando hovers...");
      hover = await probeHover(page, depth, vp).catch(() => null);
    }

    const fixedElements = await page.evaluate(() => window.__WADN.fixedElements()).catch(() => []);
    // Contrato de interacciones (menú, accordeon, tabs, carrusel, modal, formularios).
    const interactionContract = await probeInteractionContract(page).catch(() => ({ components: [], summary: { total: 0, byType: {} } }));

    // Red + WASM de esta misma pasada (solo viewport primario).
    let network = null;
    let wasmModules = null;
    if (networkRecorder) {
      try {
        network = networkRecorder.finalize(url);
        const wasmUrls = [...new Set(networkRecorder.entries().map((e) => e.url).filter((u) => /\.wasm(?:[?#]|$)/i.test(u)))];
        if (wasmUrls.length) {
          wasmModules = await inspectWasmUrls(wasmUrls, { onProgress: opts.onProgress }).catch(() => null);
        }
      } catch { /* best-effort */ }
    }

    return {
      viewport: { width: vp.width, height: vp.height },
      page: { ...metrics, sectionCount: sections.length, heightVh: Math.round((metrics.docHeight / vp.height) * 100) / 100 },
      sections: sections.map((s) => ({ ...s, motion: motion.sections[s.index] || null })),
      fixedElements,
      interactionContract,
      type: style.type, color: style.color, effects: style.effects, libs: style.libs,
      motion: {
        summary: motion.summary, tokens: style.motionTokens, cssAnimations: style.cssAnimations,
        running: summarizeRunning(style.runningAnimations),
        reveals: motion.reveals, scrubs: motion.scrubs, pins: motion.pins, loops: motion.loops, fixed: motion.fixed,
      },
      hover,
      breakpoints: style.breakpoints || null,
      network,
      wasmModules,
      webgl: wasmModules ? {
        wasmModules,
        shaderDetails: glslShadersFromWasm(wasmModules),
        uniforms: [...new Set(wasmModules.flatMap((m) => m.uniforms || []))]
      } : null,
      loading: { forced: reLoad.forced?.length || 0, overlays: reLoad.overlays?.length || 0 },
    };
  } finally {
    await context.close().catch(() => {});
  }
}

function summarizeRunning(anims = []) {
  const groups = {};
  for (const a of anims) {
    const key = `${a.type}|${a.name}|${a.duration}|${a.iterations}`;
    if (!groups[key]) groups[key] = { type: a.type, name: a.name, duration: a.duration, delay: a.delay, easing: a.easing, iterations: a.iterations, direction: a.direction, props: a.props, example: a.target, count: 0 };
    groups[key].count++;
  }
  return Object.values(groups).sort((a, b) => b.count - a.count).slice(0, 25);
}

/**
 * Mide una URL y devuelve su huella.
 * @param {{url:string, browser:import("playwright").Browser, shotsDir?:string, prefix?:string, viewports?:string[], depth?:string, timeoutMs?:number, settleMs?:number, onProgress?:Function}} opts
 */
export async function captureFingerprint(opts) {
  const requested = (opts.viewports || ["desktop", "mobile"]).filter((n) => resolveViewportSpec(n));
  const names = requested.length ? requested : ["desktop"];
  const fingerprint = { version: FINGERPRINT_VERSION, url: opts.url, capturedAt: new Date().toISOString(), depth: opts.depth || "standard", viewports: {}, errors: [] };
  const primary = names.includes("desktop") ? "desktop" : names[0];

  const probeOne = async (name) => {
    try {
      fingerprint.viewports[name] = await probeViewport(opts.browser, opts.url, name, {
        timeoutMs: 45000, ...opts, vpSpec: resolveViewportSpec(name), primaryViewport: primary
      });
    } catch (err) {
      fingerprint.errors.push({ viewport: name, message: err.message });
    }
  };

  // 1) Viewport primario primero: de él se descubren los breakpoints reales.
  await probeOne(primary);

  // 2) Fase B: medir en los breakpoints del CSS que no cubren los anchos fijos.
  const extras = [];
  if (opts.discoverBreakpoints && fingerprint.viewports[primary]) {
    try {
      const bp = fingerprint.viewports[primary].breakpoints || {};
      const found = extractBreakpointWidths([...(bp.media || []), ...(bp.containers || [])]);
      const existingWidths = names.map((n) => resolveViewportSpec(n)?.width).filter(Boolean);
      for (const w of planBreakpointViewports(found, existingWidths, { max: opts.maxBreakpointViewports ?? 2 })) {
        const n = breakpointViewportName(w);
        if (!names.includes(n) && !extras.includes(n)) extras.push(n);
      }
      if (extras.length) fingerprint.discoveredBreakpoints = extras.map(parseBreakpointViewportName);
    } catch { /* el descubrimiento es best-effort */ }
  }

  // 3) Resto de viewports pedidos + extras descubiertos.
  for (const name of [...names.filter((n) => n !== primary), ...extras]) await probeOne(name);

  // 4) Variantes (dark / reduced-motion) sobre la base de escritorio.
  for (const variant of opts.variants || []) {
    const name = variant === "dark" ? "desktop-dark" : variant === "reduced" ? "desktop-reduced" : variant;
    if (resolveViewportSpec(name) && !fingerprint.viewports[name] && fingerprint.viewports.desktop) await probeOne(name);
  }

  // 5) Fase A: segunda medición del primario para el noise floor.
  if ((opts.repeat || 1) >= 2 && fingerprint.viewports[primary]) {
    try {
      const second = await probeViewport(opts.browser, opts.url, primary, {
        timeoutMs: 45000, ...opts, vpSpec: resolveViewportSpec(primary), primaryViewport: primary
      });
      fingerprint.noiseFloor = summarizeRepeatability(fingerprint.viewports[primary], second);
      fingerprint.repeatability = fingerprint.noiseFloor.score;
    } catch { /* sin noise floor si la repetición falla */ }
  }

  // Red/WASM del primario quedan también a nivel de huella (el kit los lee).
  if (fingerprint.viewports[primary]?.network) fingerprint.network = fingerprint.viewports[primary].network;
  if (fingerprint.viewports[primary]?.wasmModules) fingerprint.wasmModules = fingerprint.viewports[primary].wasmModules;
  if (!Object.keys(fingerprint.viewports).length) {
    throw new Error(fingerprint.errors[0]?.message || "No se pudo medir el sitio.");
  }
  // Avisos de medición: sirven para que el kit explique por qué una referencia
  // tiene pocas secciones o por qué una pantalla de carga tuvo que ocultarse.
  const warnings = [];
  for (const [name, vp] of Object.entries(fingerprint.viewports).filter(([n]) => names.includes(n))) {
    const count = vp.sections?.length || 0;
    if (count < 3) warnings.push({ viewport: name, message: `Solo se detectaron ${count} sección(es). Revisa que el contenido no esté dentro de un contenedor fijo o cargado por JS.` });
    if (vp.loading?.forced) warnings.push({ viewport: name, message: `Se ocultó una pantalla de carga que no terminaba (${vp.loading.forced} elemento(s)); las capturas muestran el contenido real.` });
  }
  if (warnings.length) fingerprint.warnings = warnings;
  return fingerprint;
}

export async function loadFingerprint(path) {
  const data = JSON.parse(await readFile(path, "utf8"));
  const fp = data.fingerprint || data;
  if (!fp.viewports) throw new Error(`${path} no contiene una huella WebADN válida.`);
  return fp;
}
