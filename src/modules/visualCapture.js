import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { decodePng } from "./colorQuantizer.js";
import { hideLoadingOverlays } from "./loadingOverlay.js";

const THUMB_W = 96;
const THUMB_H = 54;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

/**
 * Downscales an already-captured PNG buffer in pure Node.js without resizing
 * the live browser viewport (resizing to 192×108 triggered ResizeObserver,
 * broke GSAP ScrollTrigger/WebGL, and caused 90s screenshot timeouts).
 */
async function generateThumbnail(rawBuffer) {
  try {
    const img = await decodePng(rawBuffer);
    if (!img || !img.width || !img.height) return null;
    const { width, height, channels, pixels } = img;
    const rawScanlines = Buffer.alloc(THUMB_H * (1 + THUMB_W * 3));
    for (let y = 0; y < THUMB_H; y++) {
      const sy = Math.min(height - 1, Math.floor((y * height) / THUMB_H));
      const rowOff = y * (1 + THUMB_W * 3);
      rawScanlines[rowOff] = 0; // filter: None
      for (let x = 0; x < THUMB_W; x++) {
        const sx = Math.min(width - 1, Math.floor((x * width) / THUMB_W));
        const srcIdx = (sy * width + sx) * channels;
        const dstIdx = rowOff + 1 + x * 3;
        rawScanlines[dstIdx] = pixels[srcIdx];
        rawScanlines[dstIdx + 1] = pixels[srcIdx + 1];
        rawScanlines[dstIdx + 2] = pixels[srcIdx + 2];
      }
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(THUMB_W, 0);
    ihdr.writeUInt32BE(THUMB_H, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 2; // RGB
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      pngChunk("IHDR", ihdr),
      pngChunk("IDAT", deflateSync(rawScanlines, { level: 6 })),
      pngChunk("IEND", Buffer.alloc(0)),
    ]);
    return "data:image/png;base64," + png.toString("base64");
  } catch {
    return null;
  }
}

/**
 * Safe screenshot wrapper — returns { filePath, thumbnail }.
 */
async function safeScreenshot(page, options, timeoutMs = 15000) {
  let buffer;
  try {
    buffer = await Promise.race([
      page.screenshot({ ...options, timeout: timeoutMs }),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("screenshot safety timeout")), timeoutMs + 2000)
      )
    ]);
  } catch (err) {
    try {
      await page.evaluate(() => {
        try {
          const fonts = [...document.fonts];
          for (const font of fonts) {
            if (font.status === 'loading') {
              document.fonts.delete(font);
            }
          }
        } catch {}
      });
      buffer = await page.screenshot({ ...options, timeout: timeoutMs });
    } catch (retryErr) {
      try {
        await page.evaluate(() => {
          document.querySelectorAll('*').forEach(el => {
            el.style.animationPlayState = 'paused';
            el.style.transition = 'none';
          });
        });
        buffer = await page.screenshot({ ...options, timeout: timeoutMs });
      } catch {
        console.warn(`[visualCapture] Screenshot skipped: ${retryErr.message}`);
        return null;
      }
    }
  }
  if (!buffer) return null;
  if (options.path) {
    await writeFile(options.path, buffer);
  }
  return buffer;
}

export const VIEWPORTS = [
  { name: "desktop", width: 1440, height: 1100 },
  { name: "tablet", width: 834, height: 1112 },
  { name: "mobile", width: 390, height: 844 },
  { name: "wide", width: 1920, height: 1080 }
];

const SCROLL_POINTS = [0, 25, 50, 75, 100];

export async function captureViewportMatrix(page, screenshotsPath, preset = "standard") {
  const viewports = getViewportsForPreset(preset);
  const scrollPoints = getScrollPointsForPreset(preset);
  const results = [];

  // Un preloader que no termina se cuela en todas las capturas: se retira.
  await hideLoadingOverlays(page).catch(() => {});

  // Esperar a que las fuentes estén cargadas (con timeout de 5s para evitar bloqueo infinito)
  try {
    await page.evaluate(async () => {
      await Promise.race([
        document.fonts.ready,
        new Promise(r => setTimeout(r, 5000))
      ]);
    });
  } catch {}

  // Forzar carga inmediata de imágenes perezosas (lazy load img)
  try {
    await page.evaluate(() => {
      document.querySelectorAll('img[loading="lazy"]').forEach(img => {
        img.loading = "eager";
      });
      document.querySelectorAll('[loading="lazy"]').forEach(el => {
        el.removeAttribute("loading");
      });
    });
  } catch {}

  // Hacer scroll progresivo hacia abajo y volver arriba para disparar lazy loads
  try {
    await page.evaluate(async () => {
      await new Promise((resolve) => {
        let totalHeight = 0;
        const distance = 120;
        const timer = setInterval(() => {
          const scrollHeight = document.body.scrollHeight;
          window.scrollBy(0, distance);
          totalHeight += distance;
          if (totalHeight >= scrollHeight) {
            clearInterval(timer);
            try { window.scrollTo({ top: 0, left: 0, behavior: "instant" }); } catch { window.scrollTo(0, 0); }
            resolve();
          }
        }, 30);
      });
    });
  } catch {}

  // Tiempo de asentamiento (2.5s) para que finalicen las animaciones de entrada
  await page.waitForTimeout(2500);

  for (const viewport of viewports) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await page.waitForTimeout(1000);

    const bodyHeight = await page.evaluate(() => (document.body || document.documentElement).scrollHeight);
    const viewportHeight = viewport.height;
    const maxScroll = Math.max(0, bodyHeight - viewportHeight);

    for (const scrollPercent of scrollPoints) {
      const scrollY = Math.round((scrollPercent / 100) * maxScroll);
      await page.evaluate((y) => {
        try { window.scrollTo({ top: y, left: 0, behavior: "instant" }); } catch { window.scrollTo(0, y); }
      }, scrollY);
      await page.waitForTimeout(250);

      const screenshotName = `${viewport.name}-${String(scrollPercent).padStart(3, "0")}.png`;
      const screenshotPath = join(screenshotsPath, screenshotName);
      // El cambio de viewport / el scroll pueden re-mostrar un preloader.
      await hideLoadingOverlays(page).catch(() => {});
      const raw = await safeScreenshot(page, { path: screenshotPath, fullPage: false });
      let thumbnail = null;
      if (raw) {
        try {
          thumbnail = await generateThumbnail(raw);
        } catch {}
      }

      const domSnapshot = await page.evaluate(() => {
        const visibleElements = [];
        const visibleText = [];
        const dominantLayoutSignals = [];

        const elements = [...document.querySelectorAll("h1, h2, h3, h4, h5, h6, a, button, [role=button], img, video, canvas, svg, section, article, nav, header, footer, form, input, textarea, select")];
        const viewportTop = window.scrollY;
        const viewportBottom = viewportTop + window.innerHeight;

        for (const el of elements.slice(0, 200)) {
          const rect = el.getBoundingClientRect();
          const elTop = rect.top + window.scrollY;
          const elBottom = rect.bottom + window.scrollY;

          if (elBottom < viewportTop || elTop > viewportBottom) continue;

          const styles = getComputedStyle(el);
          const area = rect.width * rect.height;

          visibleElements.push({
            tag: el.tagName.toLowerCase(),
            text: (el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 120),
            area: Math.round(area),
            position: { x: Math.round(rect.left), y: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) },
            background: styles.backgroundColor !== "rgba(0, 0, 0, 0)" ? styles.backgroundColor : null,
            backgroundImage: styles.backgroundImage !== "none" ? styles.backgroundImage.slice(0, 200) : null,
            transform: styles.transform !== "none" ? styles.transform : null,
            opacity: styles.opacity !== "1" ? parseFloat(styles.opacity) : null,
            zIndex: styles.zIndex !== "auto" ? parseInt(styles.zIndex) : null,
            position_type: styles.position
          });

          const text = (el.textContent || "").replace(/\s+/g, " ").trim();
          if (text && text.length > 2 && text.length < 300 && /^h[1-6]$/i.test(el.tagName)) {
            visibleText.push({ level: el.tagName, text });
          }
        }

        const topElements = visibleElements.sort((a, b) => b.area - a.area).slice(0, 20);

        const hasSticky = visibleElements.some((e) => e.position_type === "sticky");
        const hasFixed = visibleElements.some((e) => e.position_type === "fixed");
        const hasTransform = visibleElements.some((e) => e.transform);
        const hasOpacity = visibleElements.some((e) => e.opacity !== null);

        if (hasSticky) dominantLayoutSignals.push("sticky positioning active");
        if (hasFixed) dominantLayoutSignals.push("fixed positioning active");
        if (hasTransform) dominantLayoutSignals.push("transform-driven effects");
        if (hasOpacity) dominantLayoutSignals.push("opacity-based effects");

        return {
          visibleText: visibleText.slice(0, 30),
          visibleElements: topElements,
          dominantLayoutSignals
        };
      });

      const quality = raw ? analyzeScreenshot(raw) : { colors: [], dominantRatio: 1, note: "sin captura" };

      results.push({
        viewport: viewport.name,
        scrollPercent,
        scrollY,
        screenshotPath,
        screenshotName,
        thumbnail,
        screenshotQuality: quality,
        visibleText: domSnapshot.visibleText,
        visibleElements: domSnapshot.visibleElements,
        dominantLayoutSignals: domSnapshot.dominantLayoutSignals,
        bodyHeight,
        viewportHeight
      });
    }
  }

  return results;
}

function getViewportsForPreset(preset) {
  switch (preset) {
    case "fast":
      return [VIEWPORTS[0]];
    case "surgical":
      return VIEWPORTS;
    default:
      return [VIEWPORTS[0], VIEWPORTS[2]];
  }
}

function getScrollPointsForPreset(preset) {
  switch (preset) {
    case "fast":
      return [0, 50, 100];
    case "surgical":
      return SCROLL_POINTS;
    default:
      return [0, 25, 50, 75, 100];
  }
}

/**
 * Analiza los píxeles de una captura (buffer PNG) y devuelve una métrica de
 * calidad: colores únicos y ratio del color dominante. Se usa para detectar
 * screenshots planos/vacíos (antes era un stub "TODO" que nunca validaba).
 */
async function analyzeScreenshot(buffer) {
  try {
    const img = await decodePng(buffer);
    if (!img) return { colors: [], dominantRatio: 1, note: "decodePng falló" };
    const { width, height, channels, pixels } = img;
    const counts = new Map();
    let total = 0;
    // Sample estratégico (esparcido) para no recorrer todos los píxeles.
    const step = Math.max(1, Math.floor(Math.min(width, height) / 64));
    for (let y = 0; y < height; y += step) {
      for (let x = 0; x < width; x += step) {
        const i = (y * width + x) * channels;
        const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
        const key = (r >> 4) * 256 + (g >> 4) * 16 + (b >> 4);
        counts.set(key, (counts.get(key) || 0) + 1);
        total++;
      }
    }
    let dominant = 0;
    let maxCount = 0;
    for (const c of counts.values()) { if (c > maxCount) { maxCount = c; dominant = c; } }
    const dominantRatio = total ? dominant / total : 1;
    return {
      colors: [...counts.keys()].slice(0, 12),
      dominantRatio: Math.round(dominantRatio * 1000) / 1000,
      note: counts.size <= 2 && dominantRatio > 0.96 ? "FLAT_COLOR_SCREEN" : "OK"
    };
  } catch (err) {
    return { colors: [], dominantRatio: 1, note: `error: ${err.message}` };
  }
}

