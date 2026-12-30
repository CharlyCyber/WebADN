// robots.txt: evaluación pura (evaluateRobots) y descarga (checkRobotsTxt).
// Tests de comportamiento: reglas reales de sitios, comodines, especificidad
// de agente y el `reason` que explica el bloqueo al usuario.

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { checkRobotsTxt, evaluateRobots, robotsPatternMatches } from "../src/support/robotsChecker.js";

const ROBOTS = `User-agent: *
Disallow: /admin
Disallow: /private
Allow: /public

User-agent: googlebot
Disallow: /
`;

describe("evaluateRobots", () => {
  it("bloquea /admin para el crawler genérico y explica con qué regla", () => {
    const r = evaluateRobots(ROBOTS, "https://example.com/admin/panel", "webadn");
    assert.equal(r.allowed, false);
    assert.equal(r.matchedRule.path, "/admin");
    assert.equal(r.groupAgent, "*");
    assert.match(r.reason, /User-agent: \*/);
    assert.match(r.reason, /Disallow: \/admin/);
    assert.match(r.reason, /\/admin\/panel/);
  });

  it("permite rutas no matching y respeta el Allow más específico", () => {
    assert.equal(evaluateRobots(ROBOTS, "https://example.com/hola", "webadn").allowed, true);
    assert.equal(evaluateRobots(ROBOTS, "https://example.com/public/page", "webadn").allowed, true);
    // /public gana a un Disallow genérico más corto:
    const txt = "User-agent: *\nDisallow: /\nAllow: /public\n";
    assert.equal(evaluateRobots(txt, "https://example.com/public", "webadn").allowed, true);
    assert.equal(evaluateRobots(txt, "https://example.com/otra", "webadn").allowed, false);
  });

  it("el grupo de otro crawler (googlebot) no se aplica a webadn", () => {
    // El grupo googlebot prohíbe todo, pero manda el grupo `*` para webadn.
    assert.equal(evaluateRobots(ROBOTS, "https://example.com/", "googlebot-news").allowed, false);
    assert.equal(evaluateRobots(ROBOTS, "https://example.com/", "webadn").allowed, true);
  });

  it("un grupo propio más específico manda sobre `*` (Allow local)", () => {
    const txt = "User-agent: *\nDisallow: /\n\nUser-agent: webadn\nAllow: /\n";
    assert.equal(evaluateRobots(txt, "https://example.com/loquesea", "webadn").allowed, true);
    assert.equal(evaluateRobots(txt, "https://example.com/loquesea", "otro-bot").allowed, false);
  });

  it("sin grupo aplicable (ni propio ni *) no hay restricciones", () => {
    const txt = "User-agent: googlebot\nDisallow: /\n";
    assert.equal(evaluateRobots(txt, "https://example.com/", "webadn").allowed, true);
  });

  it("Disallow vacío no restringe; comentarios y huecos se toleran", () => {
    const txt = "# comentario\n\nUser-agent: *\nDisallow:\n";
    assert.equal(evaluateRobots(txt, "https://example.com/cualquiera?x=1", "webadn").allowed, true);
  });
});

describe("patrones con comodines (extensión habitual de robots.txt)", () => {
  it("`*.pdf$` bloquea PDFs al final de la ruta, no otros archivos", () => {
    const txt = "User-agent: *\nDisallow: /*.pdf$\n";
    assert.equal(evaluateRobots(txt, "https://example.com/files/manual.pdf", "webadn").allowed, false);
    assert.equal(evaluateRobots(txt, "https://example.com/files/manual.pdfx", "webadn").allowed, true);
    assert.equal(evaluateRobots(txt, "https://example.com/files/manual.html", "webadn").allowed, true);
  });

  it("`*` intermedio casa tramos variables y el query cuenta para el match", () => {
    const txt = "User-agent: *\nDisallow: /tmp/*\nDisallow: /*?\n";
    assert.equal(evaluateRobots(txt, "https://example.com/tmp/a/b", "webadn").allowed, false);
    assert.equal(evaluateRobots(txt, "https://example.com/buscar?q=1", "webadn").allowed, false);
    assert.equal(evaluateRobots(txt, "https://example.com/buscar", "webadn").allowed, true);
  });

  it("robotsPatternMatches: prefijo simple, ancla $ y comodines", () => {
    assert.equal(robotsPatternMatches("/admin", "/admin/panel"), true);
    assert.equal(robotsPatternMatches("/admin", "/public"), false);
    assert.equal(robotsPatternMatches("/*.pdf$", "/a/b.pdf"), true);
    assert.equal(robotsPatternMatches("/*.pdf$", "/a/b.pdf?dl=1"), false); // el $ ancla al final del target
    assert.equal(robotsPatternMatches("", "/loquesea"), false);
  });
});

describe("checkRobotsTxt (red)", () => {
  it("devuelve allowed:true cuando robots.txt no es alcanzable", async () => {
    const result = await checkRobotsTxt("https://invalid.localhost.test/page");
    assert.equal(result.allowed, true);
  });
});
