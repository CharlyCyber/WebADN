// Fase A–C del roadmap de fidelidad: calibración (noise floor), breakpoints
// reales y variantes, curvas de movimiento, contrato ejecutable y REPAIR.md.
// Tests de comportamiento sobre las interfaces públicas de cada módulo.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { summarizeRepeatability, heightToleranceFraction } from "../src/modules/noiseFloor.js";
import { widthsFromCondition, extractBreakpointWidths, planBreakpointViewports, breakpointViewportName, parseBreakpointViewportName } from "../src/modules/breakpoints.js";
import { resolveViewportSpec } from "../src/modules/siteProbe.js";
import { compareFingerprints } from "../src/modules/fingerprintCompare.js";
import { groupRepairIssues, buildRepairMarkdown } from "../src/modules/repairPlan.js";
import { generateInteractionContractTest } from "../src/modules/contractTestCodegen.js";
import { analyzeMotion } from "../src/modules/motionAnalysis.js";
import { writeKit } from "../src/modules/buildKit.js";

const loadFixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/fingerprints/${name}.json`, import.meta.url), "utf8"));

// ---------- Fase A: noise floor / repetibilidad ----------

const fakeProbeResult = (sectionHeights) => ({
  page: { heightVh: sectionHeights.reduce((s, h) => s + h, 0) / 9 },
  sections: sectionHeights.map((height) => ({ height, hVh: height / 900 })),
  type: { display: { size: 64 }, roles: { h1: { size: 48 } } }
});

test("noise floor: dos mediciones idénticas puntúan repetibilidad 100", () => {
  const r = summarizeRepeatability(fakeProbeResult([900, 600]), fakeProbeResult([900, 600]));
  assert.equal(r.score, 100);
  assert.equal(r.summary.maxDeltaPct, 0);
  assert.deepEqual(r.summary.volatileSections, []);
});

test("noise floor: una sección que varía >5% se marca volátil", () => {
  const r = summarizeRepeatability(fakeProbeResult([900, 600]), fakeProbeResult([900, 700]));
  assert.ok(r.summary.volatileSections.includes(1), JSON.stringify(r.summary));
  assert.ok(r.summary.maxSectionHeightDeltaPct > 10);
  assert.ok(r.score < 100);
  assert.ok(r.metrics.some((m) => m.path === "sections[1].height"));
});

test("heightToleranceFraction: 0 sin ruido y con tope 0.30", () => {
  assert.equal(heightToleranceFraction(null), 0);
  assert.equal(heightToleranceFraction({ summary: { maxSectionHeightDeltaPct: 10 } }), 0.1);
  assert.equal(heightToleranceFraction({ summary: { maxSectionHeightDeltaPct: 80 } }), 0.3);
});

// ---------- Fase B: breakpoints reales y variantes ----------

test("widthsFromCondition convierte em/rem a px y respeta px", () => {
  assert.deepEqual(widthsFromCondition("(max-width: 768px)"), [768]);
  assert.deepEqual(widthsFromCondition("(min-width: 48em) and (max-width: 90rem)"), [768, 1440]);
  assert.deepEqual(widthsFromCondition("(orientation: landscape)"), []);
});

test("extractBreakpointWidths fusiona escalones a ≤4px y descarta fuera de rango", () => {
  const css = "@media (max-width: 767px){a{}} @media (max-width: 768px){a{}} @media (min-width: 1024px){a{}} @media (max-width: 100px){a{}}";
  assert.deepEqual(extractBreakpointWidths([css]), [767, 1024]);
});

test("planBreakpointViewports evita anchos ya cubiertos y prioriza ≤1280px", () => {
  const planned = planBreakpointViewports([768, 1024, 1600, 1445], [390, 834, 1440, 1920], { max: 2 });
  assert.deepEqual(planned, [768, 1024]);
  assert.deepEqual(planBreakpointViewports([1430], [1440]), []); // a 10px del fijo: no merece otra captura
});

test("bp-<ancho> hace roundtrip y resolveViewportSpec resuelve variantes", () => {
  assert.equal(breakpointViewportName(768), "bp-768");
  assert.equal(parseBreakpointViewportName("bp-768"), 768);
  assert.equal(parseBreakpointViewportName("desktop"), null);
  assert.equal(resolveViewportSpec("bp-768").width, 768);
  assert.equal(resolveViewportSpec("bp-768").isMobile, false);
  assert.equal(resolveViewportSpec("bp-390").isMobile, true);
  assert.equal(resolveViewportSpec("desktop-dark").colorScheme, "dark");
  assert.equal(resolveViewportSpec("desktop-reduced").reducedMotion, "reduce");
  assert.equal(resolveViewportSpec("no-existe"), null);
  assert.equal(resolveViewportSpec("desktop").width, 1440);
});

// ---------- Fase A: comparación calibrada ----------

test("calibración: un clon puntúa ≥85 y el fixture build-bad <70", () => {
  const ref = loadFixture("reference");
  const self = compareFingerprints(ref, structuredClone(ref));
  assert.ok(self.score >= 85, `score ${self.score}`);
  const bad = compareFingerprints(ref, loadFixture("build-bad"));
  assert.ok(bad.score < 70, `score ${bad.score}`);
});

test("noise floor: dentro de la banda medida no se castiga la altura de sección", () => {
  const ref = loadFixture("reference");
  const grown = () => {
    const b = structuredClone(ref);
    const s = b.viewports.desktop.sections[0];
    s.hVh = Math.round(s.hVh * 1.4 * 100) / 100; // +40%
    return b;
  };
  const sinRuido = compareFingerprints(ref, grown());
  assert.ok(sinRuido.issues.some((i) => i.title.includes("altura distinta")));
  const refConRuido = structuredClone(ref);
  refConRuido.noiseFloor = { summary: { maxSectionHeightDeltaPct: 50, maxPageHeightDeltaPct: 0, volatileSections: [] } };
  const conRuido = compareFingerprints(refConRuido, grown());
  assert.ok(!conRuido.issues.some((i) => i.title.includes("altura distinta")), "la banda del 30% (tope) absorbe el +40% medido contra sí misma");
  assert.ok(conRuido.score >= sinRuido.score);
});

test("secciones volátiles se excluyen de la comparación perceptual", () => {
  const ref = loadFixture("reference");
  const inverted = () => {
    const b = structuredClone(ref);
    const s = b.viewports.desktop.sections[0];
    s.grid.cells = s.grid.cells.map((c) => [255 - c[0], 255 - c[1], 255 - c[2]]);
    return b;
  };
  const normal = compareFingerprints(ref, inverted());
  assert.ok(normal.issues.some((i) => i.dimension === "perceptual" && i.section === 0));
  const refVolatil = structuredClone(ref);
  refVolatil.noiseFloor = { summary: { maxSectionHeightDeltaPct: 0, maxPageHeightDeltaPct: 0, volatileSections: [0] } };
  const enmascarado = compareFingerprints(refVolatil, inverted());
  assert.ok(!enmascarado.issues.some((i) => i.dimension === "perceptual" && i.section === 0));
  assert.ok(enmascarado.dimensions.perceptual > normal.dimensions.perceptual);
});

test("compare acepta viewports dinámicos bp-<ancho> presentes en ambas huellas", () => {
  const ref = loadFixture("reference");
  const renombrar = (fp) => {
    fp.viewports["bp-768"] = fp.viewports.desktop;
    delete fp.viewports.desktop;
    return fp;
  };
  const report = compareFingerprints(renombrar(structuredClone(ref)), renombrar(structuredClone(ref)));
  assert.equal(report.score, 100);
  assert.ok(report.viewports["bp-768"]);
});

// ---------- Fase C: REPAIR.md ----------

test("groupRepairIssues agrupa por viewport/sección y ordena por gravedad", () => {
  const groups = groupRepairIssues([
    { severity: "low", dimension: "layout", viewport: "mobile", section: 2, title: "hueco" },
    { severity: "high", dimension: "color", viewport: "desktop", section: 0, title: "fondo" },
    { severity: "medium", dimension: "layout", viewport: "desktop", section: 0, title: "columna" }
  ]);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].viewport, "desktop");
  assert.equal(groups[0].worstSeverity, "high");
  assert.deepEqual(groups[0].issues.map((i) => i.title), ["fondo", "columna"]);
});

test("buildRepairMarkdown emite instrucciones con esperado/actual y corrección", () => {
  const md = buildRepairMarkdown({
    score: 52, verdict: "lejos",
    issues: [{ severity: "high", dimension: "color", viewport: "desktop", section: 0, title: "fondo distinto", expected: "#16110f", actual: "#ffffff" }]
  });
  assert.match(md, /# REPAIR/);
  assert.match(md, /\*\*52\/100\*\*/);
  assert.match(md, /sección #1/);
  assert.match(md, /Esperado: #16110f/);
  assert.match(md, /Actual: #ffffff/);
  assert.match(md, /Corrección:/);
  assert.match(buildRepairMarkdown({ score: 100, issues: [] }), /Sin diferencias/);
});

// ---------- Fase C: contrato de interacciones ejecutable ----------

test("codegen: acordeón observado genera aserción de estado; sin observar, no afirma", () => {
  const observado = generateInteractionContractTest([
    { type: "accordion", selector: "#faq", observation: { after: { trigger: { expanded: "true" } } } }
  ]);
  assert.match(observado, /@playwright\/test/);
  assert.match(observado, /aria-expanded/);
  assert.match(observado, /toBe\("true"\)|toBe\('true'\)/);
  const noObservado = generateInteractionContractTest([{ type: "accordion", selector: "#faq" }]);
  assert.doesNotMatch(noObservado, /aria-expanded/);
});

test("codegen: formularios se rellenan sin submit y los duplicados se deduplican", () => {
  const spec = generateInteractionContractTest([
    { type: "form", selector: "form.contact", fields: [{ tag: "input", type: "email" }, { tag: "textarea" }] },
    { type: "form", selector: "form.contact", fields: [{ tag: "input", type: "email" }] }
  ]);
  assert.match(spec, /prueba@example\.com/);
  assert.match(spec, /Sin submit/);
  assert.equal((spec.match(/form\.contact/g) || []).length >= 2, true);
  assert.equal(spec.split("test.beforeEach").length - 1, 1);
  assert.equal((spec.match(/await root\.locator\('input\[type="email"\]'\)\.first\(\)\.fill/g) || []).length, 1);
});

test("writeKit incluye el spec de contrato en kit/tests/ cuando hay componentes", async () => {
  const fingerprint = loadFixture("reference");
  fingerprint.viewports.desktop.interactionContract = {
    components: [{ type: "accordion", selector: "#faq", observation: { after: { trigger: { expanded: "true" } } } }],
    summary: { total: 1, byType: { accordion: 1 } }
  };
  const runPath = await mkdtemp(join(tmpdir(), "webadn-kit-"));
  const { contractTestPath } = await writeKit({ runPath, fingerprint, niche: "Prueba", url: "https://example.com" });
  assert.ok(contractTestPath, "debe devolver la ruta del test generado");
  const content = await readFile(contractTestPath, "utf8");
  assert.match(content, /@playwright\/test/);
  assert.match(content, /#faq/);
});

// ---------- Fase C: curvas de scrub ----------

test("analyzeMotion emite la curva valor(scroll) de un scrub de parallax", () => {
  const pack = (y) => [1, 0, y, 1, 0];
  const raw = [{
    desc: "img.hero", kind: "img", sec: 0, w: 800, h: 400,
    stops: [
      { y: 0, open: false, intro: false, ts: null, f: pack(0), l: pack(0) },
      { y: 600, open: false, intro: false, ts: null, f: pack(-60), l: pack(-60) },
      { y: 1200, open: false, intro: false, ts: null, f: pack(-120), l: pack(-120) }
    ]
  }];
  const motion = analyzeMotion(raw, { vh: 900, totalStops: 3, sectionCount: 1 });
  assert.equal(motion.summary.scrubs, 1);
  const yProp = motion.scrubs[0].props.find((p) => p.prop === "y");
  assert.ok(yProp, "debe registrar el scrub de y");
  assert.deepEqual(yProp.curve, [{ y: 0, v: 0 }, { y: 600, v: -60 }, { y: 1200, v: -120 }]);
  assert.equal(yProp.from, 0);
  assert.equal(yProp.to, -120);
});
