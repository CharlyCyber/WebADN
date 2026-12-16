import test from "node:test";
import assert from "node:assert/strict";
import { generateFromIR } from "../src/modules/irCodegen.js";
import { composeKitPrompt } from "../src/modules/buildKit.js";
import { buildEvidenceSummary, buildInterpretationPrompt } from "../src/modules/llmInterpreter.js";

const url = "https://reference.example";

test("IR-generated CSS enforces reduced motion for imported animations and transitions", () => {
  const generated = generateFromIR({ inspection: { sections: [], styles: {} } }, "studio", url);
  assert.match(generated.css, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(generated.css, /animation-duration: 0\.01ms !important/);
  assert.match(generated.css, /transition-duration: 0\.01ms !important/);
  assert.match(generated.js, /prefers-reduced-motion/);
});

test("Vision summary gives the model measured hero geometry and forbids unsupported motion claims", () => {
  const summary = buildEvidenceSummary({ inspection: { sections: [{ role: "hero", top: 0, height: 900, hVh: 1, cols: 2, align: "left", bg: "#101010", headings: [{ text: "A precise headline", xPct: 12, widthPct: 48, yPct: 18, heightPct: 22, size: 72, family: "Display Face" }] }] } });
  assert.match(summary, /HERO MEDIDO:.*height=900px/);
  assert.match(summary, /TITULAR HERO MEDIDO:.*"widthPct":48/);
  const prompt = buildInterpretationPrompt(summary, "studio", true);
  assert.match(prompt, /No inventes motion, interacciones, 3D/);
  assert.match(prompt, /NO USAR COMO REQUISITO DE BUILD/);
  assert.match(prompt, /no estimes dimensiones que no estén en evidencia/i);
});

test("Build handoff marks tested interactions separately from DOM-only guesses", () => {
  const fingerprint = {
    url,
    viewports: { desktop: { sections: [], page: { heightVh: 1 }, interactionContract: { components: [
      { type: "accordion", selector: ".faq", evidence: "actively-observed", observation: { status: "observed-change", trigger: "Question" } },
      { type: "carousel", selector: ".slider", evidence: "dom-inferred" },
    ] } } },
  };
  const prompt = composeKitPrompt({ fingerprint, niche: "studio", url });
  assert.match(prompt, /cambio observado al activar el control/i);
  assert.match(prompt, /detección por DOM/i);
  assert.match(prompt, /no añadas motion complejo o 3D/i);
});
