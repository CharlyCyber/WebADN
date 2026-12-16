import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { compareFingerprints } from "../src/modules/fingerprintCompare.js";
import { composeKitPrompt } from "../src/modules/buildKit.js";

const reference = JSON.parse(readFileSync(new URL("./fixtures/fingerprints/reference.json", import.meta.url), "utf8"));

test("display typography comparison flags font family, tracking, weight and transform even when size matches", () => {
  const build = structuredClone(reference);
  const refDisplay = reference.viewports.desktop.type.display;
  build.viewports.desktop.type.display = {
    ...refDisplay,
    family: "Arial",
    weight: 700,
    lineHeight: 1.1,
    letterSpacing: 0.02,
    transform: "uppercase",
    italic: true,
  };

  const report = compareFingerprints(reference, build);
  const typographyIssues = report.issues.filter((issue) => issue.dimension === "typography");
  assert.ok(report.dimensions.typography < 100);
  assert.ok(typographyIssues.some((issue) => issue.title === "Familia del texto display"));
  assert.ok(typographyIssues.some((issue) => issue.title === "Tracking del texto display"));
  assert.ok(typographyIssues.some((issue) => issue.title === "Peso del texto display"));
  assert.ok(typographyIssues.some((issue) => issue.title === "Transformación del texto display"));
});

test("display typography with no reference mismatch remains a perfect self-comparison", () => {
  const report = compareFingerprints(reference, structuredClone(reference));
  assert.equal(report.dimensions.typography, 100);
});

test("layout comparison reports a misplaced or undersized section headline", () => {
  const ref = structuredClone(reference);
  const build = structuredClone(reference);
  const refHead = ref.viewports.desktop.sections[0].headings[0];
  const buildHead = build.viewports.desktop.sections[0].headings[0];
  refHead.cx = 0.5;
  buildHead.cx = 0.1;
  refHead.widthPct = 0.94;
  buildHead.widthPct = 0.1;
  refHead.yPct = 0.04;
  buildHead.yPct = 0.5;
  refHead.heightPct = 0.42;
  buildHead.heightPct = 0.08;

  const report = compareFingerprints(ref, build);
  assert.ok(report.dimensions.layout < 100);
  assert.ok(report.issues.some((issue) => issue.title.includes("posición y proporción del titular")));
});

test("build handoff includes exact display typography traits", () => {
  const prompt = composeKitPrompt({ fingerprint: reference, niche: "test", url: reference.url });
  assert.match(prompt, /Texto display de mayor impacto/);
  assert.match(prompt, /peso 400/);
  assert.match(prompt, /tracking -0\.05em/);
});
