// Paquete máximo de fidelidad: agregación N-mediciones, completitud
// enriquecida con evidencia de huella y sección de vídeo en el PROMPT.
import test from "node:test";
import assert from "node:assert/strict";
import { summarizeRepeatabilityMulti } from "../src/modules/noiseFloor.js";
import { computeExtractionCompletenessScore } from "../src/modules/extractionCompletenessScore.js";
import { composeKitPrompt } from "../src/modules/buildKit.js";
import { readFileSync } from "node:fs";

const loadFixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/fingerprints/${name}.json`, import.meta.url), "utf8"));

// summarizeRepeatability trabaja sobre el resultado de UN viewport
// ({ sections, page, type }), no sobre la huella completa.
const vp = (h0, h1) => ({ sections: [{ height: h0 }, { height: h1 }], page: { heightVh: 300 } });

test("summarizeRepeatabilityMulti: combina comparaciones consecutivas", () => {
  const s = summarizeRepeatabilityMulti([vp(600, 500), vp(604, 500), vp(800, 500)]);
  assert.ok(s, "debe resumir tres mediciones");
  assert.equal(s.measurements, 3);
  // La peor pareja (604→800) manda el delta de la sección 0: 196/800 = 24.5%.
  const m0 = s.metrics.find((x) => x.path === "sections[0].height");
  assert.equal(m0.deltaPct, 24.5);
  assert.equal(s.summary.maxSectionHeightDeltaPct, 24.5);
  assert.deepEqual(s.summary.volatileSections, [0], "la sección 0 es volátil (>5%)");
  assert.ok(s.score < 100, "con ese salto el score baja de 100");
});

test("summarizeRepeatabilityMulti: mediciones idénticas = score 100 sin volátiles", () => {
  const s = summarizeRepeatabilityMulti([vp(600, 500), vp(600, 500), vp(600, 500)]);
  assert.equal(s.score, 100);
  assert.equal(s.summary.maxDeltaPct, 0);
  assert.deepEqual(s.summary.volatileSections, []);
  assert.deepEqual(s.summary.volatilePaths, []);
});

test("summarizeRepeatabilityMulti: N<2 devuelve null; N=2 delega en la pareja", () => {
  assert.equal(summarizeRepeatabilityMulti([]), null);
  assert.equal(summarizeRepeatabilityMulti([vp(600, 500)]), null);
  const s2 = summarizeRepeatabilityMulti([vp(600, 500), vp(604, 500)]);
  assert.ok(s2);
  assert.equal(s2.measurements, undefined, "con 2 delega: sin campo measurements");
  assert.equal(s2.metrics.find((x) => x.path === "sections[0].height").deltaPct, 0.7);
});

test("completitud enriquecida: la huella medida aporta bonus acotado", async () => {
  const fingerprint = {
    viewports: {
      desktop: { loadingScreens: [{ type: "loader" }], glCapture: { shaders: ["vs"] }, canvasFrames: [], videoFrames: [] },
      "bp-390": {}
    },
    noiseFloor: { score: 92 }
  };
  const sinFp = await computeExtractionCompletenessScore({ inspection: {} });
  const conFp = await computeExtractionCompletenessScore({ inspection: {}, fingerprint });
  assert.ok(conFp.overall > sinFp.overall, "con huella debe sumar");
  assert.ok(conFp.overall - sinFp.overall <= 4, "bonus acotado a +4");
  assert.equal(conFp.fingerprintEvidence.repeatability, 92);
  assert.equal(conFp.fingerprintEvidence.loaderDetected, true);
  assert.equal(conFp.fingerprintEvidence.webglDetected, true);
  assert.equal(conFp.fingerprintEvidence.breakpointsMeasured, 1);
  assert.equal(sinFp.fingerprintEvidence, null, "sin huella no se inventa evidencia");
});

test("completitud enriquecida: sin inspección la evidencia de huella se expone igual", async () => {
  const fingerprint = {
    viewports: { desktop: { loadingScreens: [], glCapture: null, canvasFrames: [], videoFrames: [{}] } },
    noiseFloor: { score: 88 }
  };
  const r = await computeExtractionCompletenessScore({ fingerprint });
  assert.equal(r.overall, 0, "sin inspección no se infla el overall");
  assert.equal(r.fingerprintEvidence.repeatability, 88);
  assert.equal(r.fingerprintEvidence.videoFrames, 1);
  assert.equal(r.fingerprintEvidence.webglDetected, false);
});

test("PROMPT: sección de vídeo con frames en screenshots/", () => {
  const fingerprint = loadFixture("reference");
  fingerprint.viewports.desktop.videoFrames = [{ index: 0, durationSec: 12, muted: true, frames: [{ file: "desktop-video-1-5pct.png", atSec: 0.6 }, { file: "desktop-video-1-50pct.png", atSec: 6 }, { file: "desktop-video-1-90pct.png", atSec: 10.8 }] }];
  const prompt = composeKitPrompt({ fingerprint, niche: "Prueba", url: "https://example.com" });
  assert.match(prompt, /Vídeo en página/);
  assert.match(prompt, /desktop-video-1-50pct\.png @6s/);
});
