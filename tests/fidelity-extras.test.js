// Paquete mínimo de fidelidad: inventario de audio, fuentes no cargadas
// y capturas de estado en el kit. Tests de comportamiento sobre el prompt
// y el spec generados (sin navegador).

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { composeKitPrompt, writeKit } from "../src/modules/buildKit.js";

const loadFixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/fingerprints/${name}.json`, import.meta.url), "utf8"));

test("audio: sin WebGL, el prompt lista los archivos de audio en su propia sección", () => {
  const fingerprint = loadFixture("reference");
  fingerprint.network = {
    endpoints: [
      { endpoint: "/audio/tema-principal.mp3", count: 1 },
      { endpoint: "/audio/click.ogg", count: 3 },
      { endpoint: "/api/datos", count: 5 }
    ]
  };
  const prompt = composeKitPrompt({ fingerprint, niche: "Prueba", url: "https://example.com" });
  assert.match(prompt, /## Audio del sitio/);
  assert.match(prompt, /tema-principal\.mp3/);
  assert.match(prompt, /click\.ogg/);
  assert.doesNotMatch(prompt, /## WebGL \/ juego 3D/);
  assert.doesNotMatch(prompt, /\/api\/datos/);
});

test("fuentes: familias no cargadas y roles con fallback quedan avisados en el prompt", () => {
  const fingerprint = loadFixture("reference");
  fingerprint.viewports.desktop.type.sources = {
    provider: "Google Fonts",
    links: ["https://fonts.googleapis.com/css2?family=Inter:wght@400&display=swap"],
    loaded: [{ family: "Inter", weights: ["400"], italic: false }],
    notLoaded: [{ family: "Fakefont Display", statuses: ["error"] }]
  };
  fingerprint.viewports.desktop.type.roles.h1 = { ...fingerprint.viewports.desktop.type.roles.h1, family: "Fakefont Display" };
  const prompt = composeKitPrompt({ fingerprint, niche: "Prueba", url: "https://example.com" });
  assert.match(prompt, /NO cargadas/);
  assert.match(prompt, /Fakefont Display \[error\]/);
  assert.match(prompt, /Ojo tipográfico: el rol h1 usa «Fakefont Display»/);
  assert.match(prompt, /Inter \[400\]/);
});

test("fuentes: sin conjunto cargado conocido no se inventan avisos por rol", () => {
  const fingerprint = loadFixture("reference");
  delete fingerprint.viewports.desktop.type.sources;
  const prompt = composeKitPrompt({ fingerprint, niche: "Prueba", url: "https://example.com" });
  assert.doesNotMatch(prompt, /Ojo tipográfico/);
  assert.doesNotMatch(prompt, /NO cargadas/);
});

test("interacciones: las capturas de estado del acordeón se citan en el prompt", () => {
  const fingerprint = loadFixture("reference");
  fingerprint.viewports.desktop.interactionContract = {
    components: [{
      type: "accordion", selector: "#faq", itemCount: 1, evidence: "actively-observed",
      observation: { status: "observed-change", trigger: "Pregunta", before: { trigger: { expanded: "false" } }, after: { trigger: { expanded: "true" } } },
      shots: { before: "ref-desktop-contract-accordion-1-before.png", after: "ref-desktop-contract-accordion-1-after.png" }
    }],
    summary: { total: 1, byType: { accordion: 1 } }
  };
  const prompt = composeKitPrompt({ fingerprint, niche: "Prueba", url: "https://example.com" });
  assert.match(prompt, /Capturas de estado: antes ref-desktop-contract-accordion-1-before\.png · después ref-desktop-contract-accordion-1-after\.png/);
});

test("writeKit conserva fuentes cargadas/no cargadas en spec.json", async () => {
  const fingerprint = loadFixture("reference");
  fingerprint.viewports.desktop.type.sources = {
    provider: "Google Fonts", links: [],
    loaded: [{ family: "Inter", weights: ["400", "700"], italic: false }],
    notLoaded: [{ family: "Fakefont Display", statuses: ["unloaded"] }]
  };
  const runPath = await mkdtemp(join(tmpdir(), "webadn-extras-"));
  const { kitPath } = await writeKit({ runPath, fingerprint, niche: "Prueba", url: "https://example.com" });
  const spec = JSON.parse(await readFile(join(kitPath, "spec.json"), "utf8"));
  assert.equal(spec.viewports.desktop.type.sources.loaded[0].family, "Inter");
  assert.equal(spec.viewports.desktop.type.sources.notLoaded[0].statuses[0], "unloaded");
});
