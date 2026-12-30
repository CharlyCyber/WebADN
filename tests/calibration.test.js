// Calibración con valores conocidos: la sonda mide una página-fixture
// cuyos CSS/lts son exactos (h1 48px, secciones de 600/500px, loader de
// ~700ms con progreso, acordeón) y se comprueba que lo medido cae dentro
// de tolerancia. Es la red que caza regresiones silenciosas de fidelidad
// (p. ej. un recorder degradado) antes de que las note un usuario.
//
// Requiere Playwright: corre en CI; en entornos sin navegador se salta.

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { captureFingerprint } from "../src/modules/siteProbe.js";

const { launchBrowser } = await import("../src/support/launchBrowser.js");
const playwrightMod = await import("playwright").catch(() => null);
const SKIP = playwrightMod ? false : "Playwright no instalado en este entorno (la calibración corre en CI)";

const FIXTURE_URL = new URL("./fixtures/sites/calibration.html", import.meta.url).href;

test("la sonda mide los valores conocidos de la fixture dentro de tolerancia", { skip: SKIP, timeout: 180000 }, async () => {
  const browser = await launchBrowser();
  const shotsDir = await mkdtemp(join(tmpdir(), "webadn-cal-"));
  try {
    const fp = await captureFingerprint({
      url: FIXTURE_URL, browser, shotsDir, prefix: "cal-", depth: "fast", viewports: ["desktop"]
    });
    assert.deepEqual(fp.errors, [], `errores de sonda: ${JSON.stringify(fp.errors)}`);
    const vp = fp.viewports.desktop;
    assert.ok(vp, "debe medir el viewport desktop");

    // Tipografía conocida: h1 a 48px (tolerancia ±4px).
    const h1Size = vp.type?.roles?.h1?.size;
    assert.ok(h1Size >= 44 && h1Size <= 52, `h1 medido ${h1Size}px, esperado ~48px`);

    // Layout conocido: secciones de 600px y 500px (tolerancia ±8%).
    const heights = (vp.sections || []).map((s) => s.height).filter((h) => Number.isFinite(h));
    assert.ok(heights.some((h) => h >= 552 && h <= 648), `ninguna sección mide ~600px: ${heights.join(", ")}`);
    assert.ok(heights.some((h) => h >= 460 && h <= 540), `ninguna sección mide ~500px: ${heights.join(", ")}`);

    // Loader conocido: overlay fijo ~700ms con texto y progreso hasta ≥50%.
    const loaders = vp.loadingScreens || [];
    assert.ok(loaders.length >= 1, `no se detectó pantalla de carga: ${JSON.stringify(vp.loadingScreens)}`);
    assert.match(loaders[0].desc, /loader/);
    assert.match(loaders[0].text || "", /Cargando/);
    assert.ok(loaders[0].durationMs >= 250 && loaders[0].durationMs <= 1800,
      `duración de loader ${loaders[0].durationMs}ms fuera de [250, 1800] (fixture ~700ms)`);
    assert.ok((loaders[0].progress?.max ?? 0) >= 50, `progreso máximo medido ${loaders[0].progress?.max}, esperado ≥50`);

    // Acordeón: detectado, con cambio observado y capturas antes/después en disco.
    const acc = (vp.interactionContract?.components || []).find((c) => c.type === "accordion");
    assert.ok(acc, `sin acordeón en el contrato: ${JSON.stringify(vp.interactionContract?.components?.map((c) => c.type))}`);
    assert.equal(acc.observation?.status, "observed-change", `acordeón no observado: ${JSON.stringify(acc.observation)}`);
    assert.ok(acc.shots?.before && acc.shots?.after, `faltan capturas de estado: ${JSON.stringify(acc.shots)}`);
    assert.ok(existsSync(join(shotsDir, acc.shots.before)), `no existe ${acc.shots.before}`);
    assert.ok(existsSync(join(shotsDir, acc.shots.after)), `no existe ${acc.shots.after}`);
  } finally {
    await browser.close().catch(() => {});
  }
});
