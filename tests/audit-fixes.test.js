import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchBrowser } from "../src/support/launchBrowser.js";
import { captureFingerprint } from "../src/modules/siteProbe.js";
import { composeKitPrompt } from "../src/modules/buildKit.js";
import { captureViewportMatrix } from "../src/modules/visualCapture.js";
import { decodePng } from "../src/modules/colorQuantizer.js";
import { downloadLocalAssets } from "../src/modules/assetDownloader.js";
import { computeSpacingScale } from "../src/modules/spacingScale.js";

const FIXTURE_HTML = `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<title>Audit Regression Fixture</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { background: #0b0b0f; color: #f4f4f6; font-family: system-ui, sans-serif; }
  h1 { font-size: clamp(2.25rem, 5vw, 4.5rem); line-height: 1.05; }
  h2 { font-size: clamp(1.75rem, 3.2vw, 3rem); line-height: 1.1; }
  .hero {
    min-height: 760px;
    padding: 96px 72px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 48px;
  }
  .hero-copy { max-width: 640px; display: flex; flex-direction: column; gap: 24px; }
  .cta {
    display: inline-flex;
    align-items: center;
    padding: 14px 28px;
    border-radius: 999px;
    background: #ff5a36;
    color: #fff;
    text-decoration: none;
    font-weight: 600;
    width: fit-content;
  }
  .marquee-sec {
    padding: 48px 0;
    overflow: hidden;
    background: #14141c;
  }
  @keyframes ticker {
    from { transform: translateX(0); }
    to { transform: translateX(-50%); }
  }
  .marquee-track {
    display: flex;
    gap: 40px;
    width: 2400px;
    animation: ticker 8s linear infinite;
  }
  .grid-sec {
    padding: 80px 72px;
    min-height: 640px;
  }
  .cards {
    margin-top: 32px;
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 24px;
  }
  .card {
    padding: 28px;
    border-radius: 16px;
    background: #191924;
    min-height: 220px;
  }
</style>
</head>
<body>
  <section class="hero">
    <div class="hero-copy">
      <h1>Diseño web de alto impacto sin reuniones</h1>
      <p>Sistemas visuales medidos al píxel para agencias y consultoras.</p>
      <a class="cta" href="#contacto">Reservar auditoría</a>
    </div>
    <canvas id="fx" width="420" height="320" style="width:420px;height:320px;background:#181824;border-radius:20px"></canvas>
  </section>
  <section class="marquee-sec">
    <div class="marquee-track">
      <span>ESTRATEGIA</span><span>DISEÑO</span><span>DESARROLLO</span><span>CONVERSIÓN</span>
      <span>ESTRATEGIA</span><span>DISEÑO</span><span>DESARROLLO</span><span>CONVERSIÓN</span>
    </div>
  </section>
  <section class="grid-sec">
    <h2>Resultados medibles en 48 horas</h2>
    <div class="cards">
      <article class="card"><h3>01 Arquitectura</h3><p>Jerarquía visual clara y conversión directa.</p></article>
      <article class="card"><h3>02 Movimiento</h3><p>Animaciones fluidas a 60fps sin bloquear carga.</p></article>
      <article class="card"><h3>03 Entrega</h3><p>Prototipo funcional listo para producción.</p></article>
    </div>
  </section>
  <script>
    const c = document.getElementById("fx");
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#ff5a36";
    ctx.fillRect(40, 40, 160, 120);
  </script>
</body>
</html>`;

async function withServer(html, fn) {
  const srv = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(html);
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address();
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((r) => srv.close(r));
  }
}

test("Integración real probeLib + siteProbe + buildKit: extrae elements, containers Flex/Grid, fluidScale, padBottom preciso y marquee rápido", async () => {
  const tmp = await mkdtemp(join(tmpdir(), "wadn-audit-"));
  const browser = await launchBrowser();
  try {
    await withServer(FIXTURE_HTML, async (url) => {
      const t0 = Date.now();
      const fp = await captureFingerprint({
        url,
        browser,
        shotsDir: tmp,
        depth: "fast",
        viewports: ["desktop", "mobile"],
      });
      const elapsedMs = Date.now() - t0;

      const d = fp.viewports.desktop;
      const m = fp.viewports.mobile;
      assert.ok(d && m, "debe capturar desktop y mobile");

      // 1. Blueprint elements + Flex/Grid containers no tragan TypeError
      const withElements = d.sections.filter((s) => s.elements?.length > 0);
      const withContainers = d.sections.filter((s) => s.containers?.length > 0);
      assert.ok(withElements.length >= 2, "las secciones reales deben conservar elements del plano");
      assert.ok(withContainers.length >= 2, "las secciones reales deben conservar containers Flex/Grid");

      // 2. Margen derecho en px calculado sin truncar a 0
      const hero = d.sections[0];
      assert.ok(hero.container, "hero debe tener container medido");
      assert.ok(hero.container.right >= 40, `margen derecho esperado >=40px, recibido ${hero.container.right}`);

      // 3. padBottom móvil preciso (sin deriva por scrollY)
      for (const s of m.sections) {
        if (s.padBottom !== null) {
          assert.ok(s.padBottom < s.height, `padBottom (${s.padBottom}) no debe superar la altura de su sección (${s.height})`);
        }
      }

      // 4. Escala tipográfica fluida cableada en d.type.fluidScale y en PROMPT.md
      assert.ok(d.type?.fluidScale?.rules?.length >= 2, "d.type.fluidScale debe incluir las reglas clamp() reales");

      // 5. Marquee infinito no fuerza maxDwell en cada parada
      assert.ok(elapsedMs < 25000, `la sonda fast con marquee infinito no debe bloquearse (${elapsedMs}ms)`);

      // 6. PROMPT.md refleja planos, contenedores, escala fluida, sin mentir sobre assets ni Three.js
      const prompt = composeKitPrompt({ fingerprint: fp, niche: "Agencia Boutique", url, hasLocalAssets: false });
      assert.match(prompt, /Plano en escritorio/);
      assert.match(prompt, /contenedores Flex\/Grid/i);
      assert.match(prompt, /### Tipografía fluida/);
      assert.doesNotMatch(prompt, /`assets\/` \(imágenes y fuentes descargadas/);
      assert.doesNotMatch(prompt, /Three\.js \/ WebGL/);
      assert.match(prompt, /Canvas HTML5 2D/);
    });
  } finally {
    await browser.close().catch(() => {});
    await rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});

test("captureViewportMatrix genera thumbnails PNG en Node sin redimensionar la ventana viva a 192x108", async () => {
  const tmp = await mkdtemp(join(tmpdir(), "wadn-thumb-"));
  const browser = await launchBrowser();
  try {
    await withServer(FIXTURE_HTML, async (url) => {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      await page.goto(url, { waitUntil: "domcontentloaded" });
      const resizes = [];
      const origSetViewport = page.setViewportSize.bind(page);
      page.setViewportSize = async (size) => {
        resizes.push(size);
        return origSetViewport(size);
      };

      const evidence = await captureViewportMatrix(page, tmp, "fast");
      await page.close();

      assert.ok(evidence.length >= 2, "debe capturar desktop y mobile");
      assert.equal(
        resizes.some((s) => s.width < 300 || s.height < 300),
        false,
        `nunca debe redimensionar el navegador a miniatura: ${JSON.stringify(resizes)}`
      );
      const firstThumb = evidence[0].thumbnail;
      assert.ok(firstThumb?.startsWith("data:image/png;base64,"), "thumbnail debe ser data URI PNG válido");
      const decoded = await decodePng(Buffer.from(firstThumb.split(",")[1], "base64"));
      assert.equal(decoded?.width, 96);
      assert.equal(decoded?.height, 54);
    });
  } finally {
    await browser.close().catch(() => {});
    await rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});

test("downloadLocalAssets respeta enabled=false para modo ahorro de datos", async () => {
  const out = await downloadLocalAssets(
    { images: [{ src: "https://example.com/a.jpg" }], fonts: { fontUrls: ["https://example.com/f.woff2"] } },
    "/tmp/nonexistent-wadn-assets",
    null,
    false
  );
  assert.deepEqual(out, { images: [], fonts: [] });
});

test("computeSpacingScale no lanza TypeError cuando hay valores menores a 4px (1px/2px)", async () => {
  const res = await computeSpacingScale({
    tokens: { spacingScale: ["1px", "2px", "16px", "32px", "64px"] },
    sections: [{ role: "hero", height: 900 }, { role: "footer", height: 320 }],
  });
  assert.equal(res.inferred, false);
  assert.ok(res.scale.some((s) => s.px === 16));
  assert.ok(res.scale.some((s) => s.px === 32));
});
