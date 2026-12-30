// Pantallas de carga: resumen de muestras, comparación y presencia en el kit.
// Tests de comportamiento sobre interfaces públicas (sin navegador).

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { summarizeLoadingScreens, hasLoadingScreen } from "../src/modules/loadingScreens.js";
import { compareFingerprints } from "../src/modules/fingerprintCompare.js";
import { composeKitPrompt, writeKit } from "../src/modules/buildKit.js";

const loadFixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/fingerprints/${name}.json`, import.meta.url), "utf8"));

const animSpin = { name: "spin", durationMs: 900, delayMs: 0, iterations: Infinity, easing: "linear", playState: "running", target: "self" };
const sample = (t, over = {}) => ({
  t,
  candidates: [{
    desc: "div#loader", text: "Cargando", coverage: 1, position: "fixed", zIndex: "99",
    background: "rgb(22, 17, 15)", color: "rgb(255, 255, 255)", opacity: "1",
    progress: null, animations: [animSpin], ...over
  }]
});

test("summarizeLoadingScreens resume un loader que desaparece: duración, progreso y animación deduplicada", () => {
  const session = {
    startedAt: 1000, endedAt: 3300,
    samples: [
      sample(120, { progress: 0 }),
      sample(800, { progress: 45 }),
      sample(1500, { progress: 72 }),
      sample(2100, { progress: 100, text: "Cargando 100%" })
    ]
  };
  const screens = summarizeLoadingScreens(session);
  assert.equal(screens.length, 1);
  const s = screens[0];
  assert.equal(s.desc, "div#loader");
  assert.equal(s.visibleFromMs, 120);
  assert.equal(s.visibleUntilMs, 2100);
  assert.equal(s.durationMs, 1980);
  assert.equal(s.background, "rgb(22, 17, 15)");
  assert.deepEqual(s.progress, { values: [0, 45, 72, 100], max: 100 });
  assert.equal(s.animations.length, 1);
  assert.equal(s.animations[0].name, "spin");
  assert.equal(s.animations[0].durationMs, 900);
  assert.equal(hasLoadingScreen(session), true);
});

test("un hero a pantalla completa que se queda NO se confunde con un loader", () => {
  const hero = (t) => ({ t, candidates: [{ desc: "div.hero-bg", text: "", coverage: 0.9, position: "absolute", zIndex: "auto", background: null, color: null, opacity: "1", progress: null, animations: [] }] });
  const session = { samples: [hero(100), hero(900), hero(2000)] };
  assert.deepEqual(summarizeLoadingScreens(session), []);
  assert.equal(hasLoadingScreen(session), false);
  assert.deepEqual(summarizeLoadingScreens(null), []);
  assert.deepEqual(summarizeLoadingScreens({ samples: [] }), []);
});

test("loader + hero simultáneos: solo se reporta el que desaparece", () => {
  const heroCand = { desc: "div.hero-bg", text: "", coverage: 0.9, position: "absolute", zIndex: "auto", background: null, color: null, opacity: "1", progress: null, animations: [] };
  const session = {
    samples: [
      { t: 100, candidates: [sample(100).candidates[0], heroCand] },
      { t: 900, candidates: [sample(900).candidates[0], heroCand] },
      { t: 1800, candidates: [heroCand] }
    ]
  };
  const screens = summarizeLoadingScreens(session);
  assert.equal(screens.length, 1);
  assert.equal(screens[0].desc, "div#loader");
});

const LOADER = {
  desc: "div#loader", text: "Cargando 100%", coverage: 1, position: "fixed", zIndex: "99",
  background: "rgb(22, 17, 15)", color: "rgb(255, 255, 255)",
  visibleFromMs: 120, visibleUntilMs: 2100, durationMs: 1980,
  progress: { values: [0, 45, 100], max: 100 },
  animations: [{ name: "spin", durationMs: 900, delayMs: 0, iterations: Infinity, easing: "linear", playState: "running", target: "self" }],
  shots: ["desktop-loading-1.png"]
};

test("compare: falta la pantalla de carga → issue de motion y nota menor; con loader igual, sin issue", () => {
  const ref = loadFixture("reference");
  ref.viewports.desktop.loadingScreens = [structuredClone(LOADER)];
  const buildSinLoader = structuredClone(ref);
  delete buildSinLoader.viewports.desktop.loadingScreens;
  const report = compareFingerprints(ref, buildSinLoader);
  const issue = report.issues.find((i) => i.title.includes("pantalla de carga"));
  assert.ok(issue, "debe listar la pantalla de carga ausente");
  assert.equal(issue.dimension, "motion");
  const self = compareFingerprints(ref, structuredClone(ref));
  assert.ok(!self.issues.some((i) => i.title.includes("pantalla de carga")));
  assert.ok(report.score < self.score, "sin loader puntúa menos que consigo misma");
});

test("compare: duraciones muy distintas también se señalan", () => {
  const ref = loadFixture("reference");
  ref.viewports.desktop.loadingScreens = [structuredClone(LOADER)];
  const build = structuredClone(ref);
  build.viewports.desktop.loadingScreens = [{ ...structuredClone(LOADER), durationMs: 350 }];
  const report = compareFingerprints(ref, build);
  assert.ok(report.issues.some((i) => i.title.includes("duración de la pantalla de carga")));
});

test("compare es retrocompatible: sin loadingScreens en la referencia no penaliza", () => {
  const ref = loadFixture("reference");
  const report = compareFingerprints(ref, structuredClone(ref));
  assert.ok(!report.issues.some((i) => i.title.includes("pantalla de carga")));
  assert.equal(report.score, 100);
});

test("el PROMPT.md del kit describe la pantalla de carga y su animación", () => {
  const fingerprint = loadFixture("reference");
  fingerprint.viewports.desktop.loadingScreens = [structuredClone(LOADER)];
  const prompt = composeKitPrompt({ fingerprint, niche: "Prueba", url: "https://example.com" });
  assert.match(prompt, /Pantallas de carga \/ intro/);
  assert.match(prompt, /div#loader/);
  assert.match(prompt, /1980ms/);
  assert.match(prompt, /Cargando 100%/);
  assert.match(prompt, /progreso 0→100%/);
  assert.match(prompt, /`spin`/);
  assert.match(prompt, /900ms/);
  assert.match(prompt, /desktop-loading-1\.png/);
  assert.match(prompt, /prefers-reduced-motion/);
});

test("sin pantalla de carga medida, el PROMPT.md no inventa ninguna", () => {
  const fingerprint = loadFixture("reference");
  const prompt = composeKitPrompt({ fingerprint, niche: "Prueba", url: "https://example.com" });
  assert.doesNotMatch(prompt, /Pantallas de carga \/ intro/);
});

test("writeKit incluye loadingScreens en spec.json", async () => {
  const fingerprint = loadFixture("reference");
  fingerprint.viewports.desktop.loadingScreens = [structuredClone(LOADER)];
  const runPath = await mkdtemp(join(tmpdir(), "webadn-loader-"));
  const { kitPath } = await writeKit({ runPath, fingerprint, niche: "Prueba", url: "https://example.com" });
  const spec = JSON.parse(await readFile(join(kitPath, "spec.json"), "utf8"));
  assert.equal(spec.viewports.desktop.loadingScreens.length, 1);
  assert.equal(spec.viewports.desktop.loadingScreens[0].desc, "div#loader");
  assert.equal(spec.viewports.desktop.loadingScreens[0].animations[0].name, "spin");
});
