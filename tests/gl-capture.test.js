// Ruta WebGL/juego: resumen del GLSL capturado, comparación y kit.
// Tests de comportamiento sobre interfaces públicas (sin navegador).

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { summarizeGlCapture } from "../src/modules/glCapture.js";
import { compareFingerprints } from "../src/modules/fingerprintCompare.js";
import { composeKitPrompt, writeKit } from "../src/modules/buildKit.js";

const loadFixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/fingerprints/${name}.json`, import.meta.url), "utf8"));

const VERT = "void main(){ gl_Position = vec4(0.0); }";
const FRAG_A = "void main(){ gl_FragColor = vec4(1.0, 0.4, 0.1, 1.0); } // atardecer";
const FRAG_B = "void main(){ gl_FragColor = vec4(0.1, 0.3, 1.0, 1.0); } // agua";

const rawGl = () => ({
  renderer: "ANGLE (Apple, ANGLE Metal Renderer)",
  contexts: [{ type: "webgl2", width: 1440, height: 900, renderer: "ANGLE", extensions: ["EXT_color_buffer_float", "OES_texture_float"] }],
  programs: [
    { shaders: [{ type: "vertex", source: VERT }, { type: "fragment", source: FRAG_A }] },
    { shaders: [{ type: "vertex", source: VERT }, { type: "fragment", source: FRAG_B }] },
    { shaders: [{ type: "vertex", source: VERT }, { type: "fragment", source: FRAG_A }] } // duplicado exacto
  ]
});

test("summarizeGlCapture deduplica fuentes idénticas y empareja vertex/fragment por programa", () => {
  const gl = summarizeGlCapture(rawGl());
  assert.ok(gl);
  assert.equal(gl.renderer, "ANGLE (Apple, ANGLE Metal Renderer)");
  assert.equal(gl.contexts, 1);
  assert.equal(gl.programCount, 3);
  assert.equal(gl.shaders.length, 3); // 1 vertex + 2 fragment únicos
  assert.equal(gl.programs.length, 2); // el tercero era duplicado
  const p0 = gl.programs[0];
  assert.equal(gl.shaders[p0.vertex].type, "vertex");
  assert.equal(gl.shaders[p0.fragment].source, FRAG_A);
  assert.equal(gl.shaders[gl.programs[1].fragment].source, FRAG_B);
  assert.equal(gl.truncated, false);
});

test("summarizeGlCapture aplica topes y devuelve null sin captura", () => {
  assert.equal(summarizeGlCapture(null), null);
  assert.equal(summarizeGlCapture({ contexts: [], programs: [] }), null);
  const capped = summarizeGlCapture(rawGl(), { maxTotalBytes: 10 });
  assert.equal(capped.truncated, true);
  assert.equal(capped.shaders.length, 0);
  const onlyCtx = summarizeGlCapture({ renderer: null, contexts: [{ type: "webgl", extensions: [] }], programs: [] });
  assert.ok(onlyCtx);
  assert.deepEqual(onlyCtx.shaders, []);
});

test("compare: sin shaders cuando la referencia compiló GLSL → issue effects; retrocompatible sin datos", () => {
  const ref = loadFixture("reference");
  ref.viewports.desktop.glCapture = summarizeGlCapture(rawGl());
  const build = structuredClone(ref);
  delete build.viewports.desktop.glCapture;
  const report = compareFingerprints(ref, build);
  const issue = report.issues.find((i) => i.title.includes("shaders WebGL"));
  assert.ok(issue, "debe señalar los shaders ausentes");
  assert.equal(issue.dimension, "effects");
  const self = compareFingerprints(ref, structuredClone(ref));
  assert.ok(!self.issues.some((i) => i.title.includes("shaders WebGL")));
  const refSinDatos = loadFixture("reference");
  assert.equal(compareFingerprints(refSinDatos, structuredClone(refSinDatos)).score, 100);
});

const GL_SUMMARY = () => summarizeGlCapture(rawGl());

test("el PROMPT.md describe la escena WebGL: GLSL, frames y assets del mundo", () => {
  const fingerprint = loadFixture("reference");
  fingerprint.viewports.desktop.glCapture = GL_SUMMARY();
  fingerprint.viewports.desktop.canvasFrames = [
    { file: "ref-desktop-canvas-1.png", atMs: 0, diffFromPrev: null },
    { file: "ref-desktop-canvas-2.png", atMs: 800, diffFromPrev: 0.93 },
    { file: "ref-desktop-canvas-3.png", atMs: 1600, diffFromPrev: 0.88 }
  ];
  fingerprint.network = {
    endpoints: [
      { endpoint: "/assets/planet.glb", count: 1 },
      { endpoint: "/assets/grass-texture.png", count: 4 },
      { endpoint: "/assets/theme.mp3", count: 1 },
      { endpoint: "/api/profile", count: 3 }
    ]
  };
  const prompt = composeKitPrompt({ fingerprint, niche: "Juego", url: "https://example.com" });
  assert.match(prompt, /## WebGL \/ juego 3D/);
  assert.match(prompt, /ANGLE \(Apple, ANGLE Metal Renderer\)/);
  assert.match(prompt, /3 programa\(s\)/);
  assert.match(prompt, /glCapture\.shaders/);
  assert.match(prompt, /ref-desktop-canvas-2\.png/);
  assert.match(prompt, /similitud con el anterior: 0\.93/);
  assert.match(prompt, /planet\.glb/);
  assert.match(prompt, /grass-texture\.png/);
  assert.match(prompt, /theme\.mp3/);
  assert.doesNotMatch(prompt, /\/api\/profile/);
});

test("sin WebGL medido, el PROMPT.md no inventa ninguna escena 3D", () => {
  const fingerprint = loadFixture("reference");
  const prompt = composeKitPrompt({ fingerprint, niche: "Juego", url: "https://example.com" });
  assert.doesNotMatch(prompt, /## WebGL \/ juego 3D/);
});

test("writeKit incluye el GLSL capturado en spec.json", async () => {
  const fingerprint = loadFixture("reference");
  fingerprint.viewports.desktop.glCapture = GL_SUMMARY();
  const runPath = await mkdtemp(join(tmpdir(), "webadn-gl-"));
  const { kitPath } = await writeKit({ runPath, fingerprint, niche: "Juego", url: "https://example.com" });
  const spec = JSON.parse(await readFile(join(kitPath, "spec.json"), "utf8"));
  const gl = spec.viewports.desktop.glCapture;
  assert.equal(gl.shaders.length, 3);
  assert.ok(gl.shaders.some((s) => s.source === FRAG_A));
  assert.equal(gl.programs.length, 2);
});
