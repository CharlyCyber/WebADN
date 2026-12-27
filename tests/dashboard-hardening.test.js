import test from "node:test";
import assert from "node:assert/strict";

import { buildSecurityHeaders, weakEtag, etagMatches } from "../src/support/httpHeaders.js";
import { createNetworkRecorder } from "../src/modules/networkCapture.js";

test("buildSecurityHeaders endurece por defecto: HSTS, frame-ancestors y DENY", () => {
  const headers = buildSecurityHeaders();
  assert.match(headers["Strict-Transport-Security"], /max-age=31536000/);
  const csp = Object.fromEntries(
    headers["Content-Security-Policy"].split("; ").map((d) => {
      const [name, ...rest] = d.split(" ");
      return [name, rest.join(" ")];
    })
  );
  assert.equal(csp["frame-ancestors"], "'none'");
  assert.equal(csp["default-src"], "'self'");
  assert.equal(csp["script-src"], "'self'");
  assert.equal(headers["X-Frame-Options"], "DENY");
  assert.equal(headers["X-Content-Type-Options"], "nosniff");
});

test("buildSecurityHeaders con allowEmbed retira solo el bloqueo de framing", () => {
  const headers = buildSecurityHeaders({ allowEmbed: true });
  assert.ok(!headers["Content-Security-Policy"].includes("frame-ancestors"));
  assert.equal(headers["X-Frame-Options"], undefined);
  // El resto del hardening se mantiene intacto.
  assert.match(headers["Strict-Transport-Security"], /max-age=/);
  assert.match(headers["Content-Security-Policy"], /default-src 'self'/);
});

test("weakEtag/etagMatches: comparación débil, listas y comodín", () => {
  const etag = weakEtag({ size: 1234, mtimeMs: 1700000000000.6 });
  assert.equal(etag, 'W/"1234-1700000000001"');
  assert.equal(etagMatches(etag, etag), true);
  assert.equal(etagMatches('"1234-1700000000001"', etag), true, "sin W/ también coincide");
  assert.equal(etagMatches('W/"otro", "1234-1700000000001"', etag), true, "listas");
  assert.equal(etagMatches("*", etag), true);
  assert.equal(etagMatches('W/"999-1"', etag), false);
  assert.equal(etagMatches(null, etag), false);
  assert.equal(etagMatches(etag, null), false);
});

test("el grabador de red correlaciona respuestas POST y admite respuestas sin petición previa", () => {
  const recorder = createNetworkRecorder();
  recorder.request({ url: "https://api.example.com/graphql", method: "POST", resourceType: "fetch" });
  recorder.response({ url: "https://api.example.com/graphql", status: 200, contentType: "application/json" });
  // Respuesta sin request registrado (p. ej. llegada antes de enganchar):
  recorder.response({ url: "https://api.example.com/v1/items", status: 201, contentType: "application/json" });

  const summary = recorder.finalize("https://sitio.example/");
  assert.equal(summary.totalRequests, 2);
  const byEndpoint = Object.fromEntries(summary.endpoints.map((e) => [e.endpoint, e]));
  assert.equal(byEndpoint["https://api.example.com/graphql"].statuses["200"], 1);
  assert.equal(byEndpoint["https://api.example.com/v1/items"].statuses["201"], 1);
  assert.equal(summary.truncated, false);
});

test("el grabador está acotado: al llegar al máximo marca truncated y no crece", () => {
  const recorder = createNetworkRecorder({ maxEntries: 2 });
  recorder.request({ url: "https://a.example/1", method: "GET", resourceType: "document" });
  recorder.request({ url: "https://a.example/2", method: "GET", resourceType: "image" });
  recorder.request({ url: "https://a.example/3", method: "GET", resourceType: "image" });
  recorder.response({ url: "https://a.example/3", status: 200, contentType: "image/png" });

  const summary = recorder.finalize("https://a.example/");
  assert.equal(summary.totalRequests, 2);
  assert.equal(summary.truncated, true);
});
