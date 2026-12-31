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
import { summarizeRepeatabilityMulti } from "./noiseFloor.js";
import { extractBreakpointWidths, planBreakpointViewports, parseBreakpointViewportName, breakpointViewportName } from "./breakpoints.js";
import { summarizeLoadingScreens } from "./loadingScreens.js";
import { summarizeGlCapture } from "./glCapture.js";
import { gridSim } from "./fingerprintCompare.js";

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
  standard: { dwell: 520, maxDwell: 2400, maxStops: 64, hover: 16, shots: 24, intro: 4500 },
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
  // La pantalla de carga solo se muestrea en el viewport primario: ocurre
  // una vez por navegación y el kit la describe desde ahí.
  const collectLoader = name === "desktop" || name === opts.primaryViewport;
  const loadingShots = [];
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
    // Recorder de pantalla de carga: muestreo in-page desde el primer
    // instante (antes de los scripts de la página) de overlays que cubren
    // la pantalla. Al final se resume con summarizeLoadingScreens().
    if (collectLoader) {
      await page.addInitScript(() => {
        const session = { startedAt: Date.now(), samples: [], endedAt: null };
        (window.__WADN_LOADER ??= { sessions: [] }).sessions.push(session);
        const t0 = performance.now();
        let misses = 0;
        const descOf = (el) => {
          if (!el || el === document.documentElement) return "html";
          let s = String(el.tagName || "el").toLowerCase();
          if (el.id) s += "#" + el.id;
          const cls = typeof el.className === "string" ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 3) : [];
          if (cls.length) s += "." + cls.join(".");
          return s.slice(0, 80);
        };
        const timer = setInterval(() => {
          const now = performance.now() - t0;
          if (now > 25000) { clearInterval(timer); return; }
          if (!document.body) return;
          const W = window.innerWidth || 1, H = window.innerHeight || 1;
          const found = [];
          const foundEls = [];
          const els = document.body.querySelectorAll("*");
          let checked = 0;
          for (const el of els) {
            if (++checked > 6000 || found.length >= 3) break;
            if (foundEls.some((p) => p !== el && p.contains(el))) continue; // quedarse con el overlay exterior
            let cs;
            try { cs = getComputedStyle(el); } catch { continue; }
            if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0) continue;
            if (cs.position !== "fixed" && cs.position !== "absolute") continue;
            const r = el.getBoundingClientRect();
            if (r.width < W * 0.6 || r.height < H * 0.45) continue;
            const coverage = Math.round((r.width * r.height) / (W * H) * 100) / 100;
            if (coverage < 0.3) continue;
            const text = (el.innerText || "").replace(/\s+/g, " ").trim().slice(0, 160);
            let progress = null;
            const pm = /(\d{1,3})\s*%/.exec(text);
            if (pm) progress = Number(pm[1]);
            const bar = el.querySelector ? el.querySelector('[role="progressbar"]') : null;
            if (bar) { const v = Number(bar.getAttribute("aria-valuenow")); if (Number.isFinite(v)) progress = v; }
            let animations = [];
            try {
              animations = (el.getAnimations ? el.getAnimations({ subtree: true }) : []).slice(0, 14).map((a) => {
                let timing = {};
                try { timing = a.effect?.getTiming ? a.effect.getTiming() : {}; } catch {}
                return {
                  name: a.animationName || (a.constructor?.name === "CSSTransition" ? "transition" : "waapi"),
                  durationMs: timing.duration ?? null,
                  delayMs: timing.delay ?? 0,
                  iterations: timing.iterations ?? 1,
                  easing: timing.easing || null,
                  playState: a.playState || null,
                  target: a.target === el ? "self" : descOf(a.target)
                };
              });
            } catch {}
            foundEls.push(el);
            found.push({ desc: descOf(el), text, coverage, position: cs.position, zIndex: cs.zIndex, background: cs.backgroundColor, color: cs.color, opacity: cs.opacity, progress, animations });
          }
          if (found.length) {
            misses = 0;
            session.samples.push({ t: Math.round(now), candidates: found });
          } else if (session.samples.length) {
            if (++misses >= 4) { session.endedAt = Math.round(now); clearInterval(timer); }
          }
        }, 120);
      });
    }
    // Recorder WebGL: engancha shaderSource/linkProgram para capturar el
    // GLSL real que la página compila (Three.js lo genera desde JS; sin
    // este hook los materiales de una escena 3D no dejan rastro medible).
    if (collectLoader) {
      await page.addInitScript(() => {
        const store = { contexts: [], programs: [], shadersByObj: new Map(), renderer: null };
        window.__WADN_GL = store;
        const wrapProto = (proto) => {
          if (!proto) return;
          const origCreateShader = proto.createShader;
          proto.createShader = function (type) {
            const sh = origCreateShader.call(this, type);
            try {
              const kind = type === this.VERTEX_SHADER ? "vertex" : type === this.FRAGMENT_SHADER ? "fragment" : String(type);
              store.shadersByObj.set(sh, { type: kind, source: "" });
            } catch {}
            return sh;
          };
          const origShaderSource = proto.shaderSource;
          proto.shaderSource = function (shader, source) {
            try { const e = store.shadersByObj.get(shader); if (e) e.source = String(source); } catch {}
            return origShaderSource.call(this, shader, source);
          };
          const origLink = proto.linkProgram;
          proto.linkProgram = function (program) {
            const r = origLink.call(this, program);
            try {
              if (store.programs.length < 400) {
                const attached = this.getAttachedShaders ? this.getAttachedShaders(program) : [];
                const shaders = attached
                  .map((s) => store.shadersByObj.get(s))
                  .filter(Boolean)
                  .map((e) => ({ type: e.type, source: e.source }));
                if (shaders.length) store.programs.push({ shaders });
              }
            } catch {}
            return r;
          };
        };
        try { wrapProto(window.WebGLRenderingContext?.prototype); } catch {}
        try { wrapProto(window.WebGL2RenderingContext?.prototype); } catch {}
        try {
          const origGetContext = HTMLCanvasElement.prototype.getContext;
          HTMLCanvasElement.prototype.getContext = function (type, attrs) {
            const ctx = origGetContext.call(this, type, attrs);
            try {
              if (ctx && /webgl/i.test(String(type))) {
                const entry = { type: String(type), width: this.width, height: this.height, renderer: null, extensions: [] };
                try {
                  const dbg = ctx.getExtension("WEBGL_debug_renderer_info");
                  if (dbg) entry.renderer = ctx.getParameter(dbg.UNMASKED_RENDERER_WEBGL);
                } catch {}
                try { entry.extensions = (ctx.getSupportedExtensions ? ctx.getSupportedExtensions() : []).slice(0, 60); } catch {}
                store.contexts.push(entry);
                if (!store.renderer && entry.renderer) store.renderer = entry.renderer;
              }
            } catch {}
            return ctx;
          };
        } catch {}
      });
    }
    await page.addInitScript(probeLib);
    await page.addInitScript((ms) => {
      const go = () => window.__WADN && window.__WADN.startIntro(ms);
      if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", go, { once: true }); else go();
    }, depth.intro);
    progress(`Cargando (${name} ${vp.width}×${vp.height})...`);
    const gotoPromise = page.goto(url, { waitUntil: "load", timeout: opts.timeoutMs })
      .then(() => ({ ok: true }))
      .catch((err) => ({ err }));
    // Mientras el loader existe, capturar frames tempranos (el recorder
    // in-page ya está muestreando overlay + animaciones).
    if (collectLoader) {
      let gotoDone = false, gotoDoneAt = 0;
      gotoPromise.then(() => { gotoDone = true; gotoDoneAt = Date.now(); });
      let lastShot = 0;
      const hardDeadline = Date.now() + 15000;
      while (Date.now() < hardDeadline) {
        const st = await page.evaluate(() => {
          const s = (window.__WADN_LOADER?.sessions || []).at(-1);
          return s ? { samples: s.samples.length, ended: s.endedAt != null } : null;
        }).catch(() => null);
        const active = !!(st && st.samples > 0 && !st.ended);
        if (active && loadingShots.length < 3 && opts.shotsDir && Date.now() - lastShot > 800) {
          try {
            await mkdir(opts.shotsDir, { recursive: true });
            const file = `${opts.prefix || ""}${name}-loading-${loadingShots.length + 1}.png`;
            await page.screenshot({ path: join(opts.shotsDir, file), timeout: 8000 });
            loadingShots.push(file);
            lastShot = Date.now();
          } catch { /* sin captura temprana */ }
        }
        if (st?.ended) break;
        if (gotoDone && (!st || st.samples === 0)) break;
        if (gotoDone && Date.now() - gotoDoneAt > 5000) break;
        await page.waitForTimeout(250);
      }
    }
    const gotoResult = await gotoPromise;
    if (gotoResult.err) {
      // Sitios con streams eternos nunca disparan "load": seguimos si hay DOM.
      const ready = await page.evaluate(() => document.readyState).catch(() => "loading");
      if (ready === "loading") throw new Error(`No se pudo cargar ${url}: ${gotoResult.err.message.split("\n")[0]}`);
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

    await page.evaluate(() => { window.__WADN.findSections(); window.__WADN.pickCandidates(700); });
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
    const tops = (await page.evaluate(() => window.__WADN.sectionTops())).slice(0, 60);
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
    const interactionContract = await probeInteractionContract(page, { shotsDir: opts.shotsDir, shotPrefix: opts.prefix || "", viewportName: name }).catch(() => ({ components: [], summary: { total: 0, byType: {} } }));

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

    // Pantalla de carga/intro: resumen de la primera sesión muestreada,
    // con las capturas tempranas tomadas mientras el loader existía.
    let loadingScreens = [];
    if (collectLoader) {
      try {
        const loaderSession = await page.evaluate(() => (window.__WADN_LOADER?.sessions || [])[0] || null);
        loadingScreens = summarizeLoadingScreens(loaderSession);
        if (loadingScreens.length && loadingShots.length) loadingScreens[0].shots = loadingShots;
      } catch { /* best-effort */ }
    }

    // WebGL: GLSL compilado por la página + secuencia temporal de frames
    // del canvas (el agente ve cómo se mueve la escena, no solo una foto).
    let glCapture = null;
    let canvasFrames = [];
    if (collectLoader) {
      try {
        const glRaw = await page.evaluate(() => {
          const g = window.__WADN_GL;
          if (!g) return null;
          return {
            renderer: g.renderer,
            contexts: g.contexts,
            programs: g.programs.map((p) => ({ shaders: p.shaders.map((s) => ({ type: s.type, source: s.source })) }))
          };
        });
        glCapture = summarizeGlCapture(glRaw);
      } catch { /* best-effort */ }
      try {
        const canvasInfo = await page.evaluate(() => {
          const c = document.querySelector("canvas");
          if (!c) return null;
          const r = c.getBoundingClientRect();
          return { w: Math.round(r.width), h: Math.round(r.height), vw: window.innerWidth, vh: window.innerHeight };
        }).catch(() => null);
        if (canvasInfo && canvasInfo.w >= canvasInfo.vw * 0.5 && canvasInfo.h >= canvasInfo.vh * 0.4 && opts.shotsDir) {
          await page.evaluate(() => window.__WADN.scrollTo(0)).catch(() => {});
          await page.waitForTimeout(400);
          await mkdir(opts.shotsDir, { recursive: true });
          let prevGrid = null;
          for (let i = 0; i < 5; i++) {
            const file = `${opts.prefix || ""}${name}-canvas-${i + 1}.png`;
            const buf = await page.screenshot({ path: join(opts.shotsDir, file), timeout: 15000, animations: "allow" });
            const grid = await imageGrid(buf).catch(() => null);
            const sim = prevGrid && grid ? gridSim(grid, prevGrid) : null;
            canvasFrames.push({ file, atMs: i * 800, diffFromPrev: sim === null ? null : Math.round(sim * 100) / 100 });
            prevGrid = grid;
            if (i < 4) await page.waitForTimeout(800);
          }
        }
      } catch { /* best-effort */ }
    }


    // Vídeo: frames al inicio/mitad/final de cada <video> visible (seek),
    // para que el constructor vea la progresión (color, movimiento, texto).
    let videoFrames = [];
    if (collectLoader && opts.shotsDir) {
      try {
        const videos = await page.evaluate(() => [...document.querySelectorAll("video")].slice(0, 3).map((v, i) => {
          const r = v.getBoundingClientRect();
          return {
            i,
            duration: Number.isFinite(v.duration) ? Math.round(v.duration * 10) / 10 : null,
            muted: !!v.muted,
            visible: r.width > 80 && r.height > 60 && r.top < innerHeight && r.bottom > 0
          };
        })).catch(() => []);
        for (const v of videos) {
          if (!v.visible || !v.duration || v.duration < 2) continue;
          const handle = await page.locator("video").nth(v.i).elementHandle().catch(() => null);
          if (!handle) continue;
          const frames = [];
          for (const [tag, frac] of [["a", 0.05], ["b", 0.5], ["c", 0.9]]) {
            const atSec = Math.round(v.duration * frac * 10) / 10;
            try {
              await handle.evaluate((el, t) => { try { el.currentTime = t; } catch {} }, atSec);
              await page.waitForTimeout(450);
              const file = `${opts.prefix || ""}${name}-video-${v.i + 1}-${tag}.png`;
              await handle.screenshot({ path: join(opts.shotsDir, file), timeout: 8000 });
              frames.push({ file, atSec });
            } catch { /* seek/frame no disponible en este vídeo */ }
          }
          await handle.evaluate((el) => { try { el.currentTime = 0; } catch {} }).catch(() => {});
          if (frames.length) videoFrames.push({ index: v.i, durationSec: v.duration, muted: v.muted, frames });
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
      loadingScreens,
      glCapture,
      canvasFrames,
      videoFrames,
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

  // 5) Fase A+: repeticiones del primario para el noise floor. Con
  // repeat=3 se para en cuanto dos mediciones coinciden (score ≥85):
  // lo estable no gasta una tercera pasada.
  const wantedRepeats = Math.max(1, Math.trunc(Number(opts.repeat) || 1));
  if (wantedRepeats >= 2 && fingerprint.viewports[primary]) {
    try {
      const results = [fingerprint.viewports[primary]];
      for (let k = 1; k < wantedRepeats; k++) {
        const extra = await probeViewport(opts.browser, opts.url, primary, {
          timeoutMs: 45000, ...opts, vpSpec: resolveViewportSpec(primary), primaryViewport: primary
        });
        results.push(extra);
        if (summarizeRepeatabilityMulti(results)?.score >= 85) break;
      }
      if (results.length >= 2) {
        fingerprint.noiseFloor = summarizeRepeatabilityMulti(results);
        fingerprint.repeatability = fingerprint.noiseFloor.score;
      }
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
    if (vp.glCapture?.shaders?.length) warnings.push({ viewport: name, message: `WebGL detectado: se capturaron ${vp.glCapture.programCount} programa(s) GLSL (${vp.glCapture.shaders.length} fuentes únicas en spec.json → glCapture)${vp.canvasFrames?.length ? ` y una secuencia de ${vp.canvasFrames.length} frames del canvas` : ""}.` });
    if (vp.loadingScreens?.length) warnings.push({ viewport: name, message: `Pantalla de carga detectada (${vp.loadingScreens.map((s) => `${s.desc} ~${s.durationMs}ms`).join(", ")}): su animación viaja en loadingScreens/spec.json y en el PROMPT.md para replicarla tal cual.` });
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
