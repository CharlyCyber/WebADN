import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  inspectWasmBuffer,
  findGlslInText,
  collectWasmUrls,
  glslShadersFromWasm
} from "../src/modules/wasmInspector.js";
import {
  createNetworkRecorder,
  summarizeNetworkEntries,
  normalizeEndpointPath,
  parseHarCapture
} from "../src/modules/networkCapture.js";
import { buildVerificationEnv, VERIFICATION_ENV_SCHEMA } from "../src/modules/verificationEnv.js";
import { composeWasmAndNetwork } from "../src/modules/briefSections/compose-build.js";
import { composeKitPrompt, writeKit, zipKit } from "../src/modules/buildKit.js";

// ---------- helpers para fabricar un .wasm mínimo pero válido ----------
const uleb = (n) => {
  const bytes = [];
  do {
    let b = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) b |= 0x80;
    bytes.push(b);
  } while (n > 0);
  return bytes;
};
const name = (s) => [...uleb(Buffer.byteLength(s)), ...Buffer.from(s, "utf8")];
const section = (id, payload) => [id, ...uleb(payload.length), ...payload];

function buildTestWasm() {
  const glsl = "precision highp float; uniform float u_time; uniform vec2 u_resolution; void main(){ gl_FragColor = vec4(u_time); }";
  const glslBytes = [...Buffer.from(glsl, "utf8")];
  const dataPayload = [
    1, // un segmento
    0, // kind 0: activo, memoria 0
    0x41, 0, 0x0b, // offset: i32.const 0, end
    ...uleb(glslBytes.length), ...glslBytes
  ];
  const nameSubsection = [1, ...uleb(1 + 1 + 1 + 10), 1, 1, 0, ...name("renderLoop")];
  // Ojo: el tamaño de la subsección se recalcula abajo sobre su payload real.
  const fnNamesPayload = [1, 1, ...name("renderLoop")]; // count, index, nombre
  const namePayload = [...name("name"), 1, ...uleb(fnNamesPayload.length), ...fnNamesPayload];
  void nameSubsection;

  const bytes = [
    0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0, // magic + versión
    ...section(1, [1, 0x60, 0x00, 0x00]), // type: () -> ()
    ...section(2, [1, ...name("env"), ...name("notify"), 0, 0]), // import env.notify func tipo 0
    ...section(3, [1, 0]), // function: 1 definida, tipo 0
    ...section(5, [1, 0, 1]), // memory: 1, min 1 página
    ...section(7, [1, ...name("render"), 0, 1]), // export "render" func 1
    ...section(10, [1, 2, 0, 0x0b]), // code: 1 cuerpo (0 locales, end)
    ...section(11, dataPayload),
    ...section(0, namePayload)
  ];
  return Buffer.from(bytes);
}

// ---------- Punto 1: WASM / GLSL ----------
test("inspectWasmBuffer lee imports/exports, name section y GLSL de un .wasm", () => {
  const report = inspectWasmBuffer(buildTestWasm(), "https://cdn.example.com/scene.wasm");
  assert.equal(report.valid, true, report.errors.join("; "));
  assert.equal(report.functionCount, 1);
  assert.deepEqual(report.imports, [{ module: "env", name: "notify", kind: "function" }]);
  assert.deepEqual(report.exports, [{ name: "render", kind: "function", index: 1 }]);
  assert.deepEqual(report.functionNames, ["renderLoop"]);
  assert.ok(report.glslShaders.length >= 1, "debe recuperar el shader embebido");
  assert.match(report.glslShaders[0].preview, /void main/);
  assert.ok(report.uniforms.includes("u_time"));
  assert.ok(report.uniforms.includes("u_resolution"));
});

test("inspectWasmBuffer no lanza con basura y marca valid=false", () => {
  const report = inspectWasmBuffer(Buffer.from("<html>no wasm</html>"), "https://x.example/a.wasm");
  assert.equal(report.valid, false);
  assert.ok(report.errors.length >= 1);
});

test("findGlslInText rescata uniforms de un template string JS; collectWasmUrls deduplica", () => {
  const js = "const frag = `uniform float u_speed; void main(){ gl_FragColor = vec4(u_speed); }`;";
  const found = findGlslInText(js, { source: "inline-js" });
  assert.equal(found.length, 1);
  assert.deepEqual(found[0].uniforms, [{ type: "float", name: "u_speed" }]);

  const urls = collectWasmUrls({
    models3d: [{ url: "https://a.example/one.wasm", size: 10 }],
    scripts: ["https://a.example/one.wasm", "https://a.example/app.js", "https://a.example/two.wasm?v=3"]
  });
  assert.deepEqual(urls, ["https://a.example/one.wasm", "https://a.example/two.wasm?v=3"]);

  const shaders = glslShadersFromWasm([{ url: "https://a.example/one.wasm", glslShaders: [{ uniforms: [{ type: "float", name: "u_time" }], preview: "void main(){}" }] }]);
  assert.equal(shaders.length, 1);
  assert.equal(shaders[0].type, "wasm-glsl");
  assert.equal(shaders[0].source, "https://a.example/one.wasm");
});

// ---------- Punto 2: red / APIs ----------
test("el grabador de red clasifica APIs, enmascara IDs y nunca guarda valores de query", () => {
  const recorder = createNetworkRecorder();
  recorder.request({ url: "https://sitio.example/", method: "GET", resourceType: "document" });
  recorder.response({ url: "https://sitio.example/", status: 200, contentType: "text/html" });
  recorder.request({ url: "https://api.datos.example/v1/users/12345?token=SECRETO&page=2", method: "GET", resourceType: "fetch" });
  recorder.response({ url: "https://api.datos.example/v1/users/12345?token=SECRETO&page=2", status: 200, contentType: "application/json" });
  recorder.request({ url: "https://sitio.example/assets/hero.jpg", method: "GET", resourceType: "image" });
  recorder.response({ url: "https://sitio.example/assets/hero.jpg", status: 200, contentType: "image/jpeg" });

  const summary = recorder.finalize("https://sitio.example/");
  assert.equal(summary.totalRequests, 3);
  assert.deepEqual(summary.dataOrigins, ["https://api.datos.example"]);
  assert.equal(summary.apiEndpoints.length, 1);
  const ep = summary.apiEndpoints[0];
  assert.equal(ep.endpoint, "https://api.datos.example/v1/users/:id");
  assert.deepEqual([...ep.queryParams].sort(), ["page", "token"]);
  assert.equal(ep.statuses["200"], 1);
  assert.ok(!JSON.stringify(summary).includes("SECRETO"), "los valores de query nunca deben persistir");
  assert.ok(!JSON.stringify(summary).includes("12345"), "los IDs reales deben enmascararse");
});

test("normalizeEndpointPath y parseHarCapture producen el mismo resumen", () => {
  assert.equal(normalizeEndpointPath("/api/items/550e8400-e29b-41d4-a716-446655440000/"), "/api/items/:id");
  const har = {
    log: { entries: [
      { request: { url: "https://api.example.com/graphql", method: "POST" }, response: { status: 200, content: { mimeType: "application/json" } } },
      { request: { url: "https://sitio.example/styles.css", method: "GET" }, response: { status: 200, content: { mimeType: "text/css" } } }
    ] }
  };
  const summary = parseHarCapture(har, "https://sitio.example/");
  assert.equal(summary.totalRequests, 2);
  assert.equal(summary.apiEndpoints.length, 1);
  assert.match(summary.apiEndpoints[0].endpoint, /graphql/);
  assert.deepEqual(summarizeNetworkEntries([], "https://sitio.example/").apiEndpoints, []);
});

// ---------- Punto 3: entorno de verificación tipo AgentEnv ----------
const fakeFingerprint = {
  version: 5,
  capturedAt: "2026-01-01T00:00:00.000Z",
  depth: "standard",
  url: "https://referencia.example",
  viewports: {
    desktop: { viewport: { width: 1440, height: 900 }, sections: [{}, {}], page: { heightVh: 3 }, motion: { summary: {} } },
    mobile: { viewport: { width: 390, height: 844 }, sections: [{}, {}], page: { heightVh: 5, overflowX: 0 } }
  }
};

test("buildVerificationEnv genera acceptance 85/70 y checks bloqueantes + informativos", () => {
  const env = buildVerificationEnv({
    fingerprint: fakeFingerprint,
    url: "https://referencia.example",
    network: { totalRequests: 42, apiEndpoints: [{ method: "GET", endpoint: "https://api.example.com/v1/items" }] },
    wasmModules: [{ valid: true, uniforms: ["u_time"], glslShaders: [{ preview: "void main(){}" }] }]
  });
  assert.equal(env.$schema, VERIFICATION_ENV_SCHEMA);
  assert.deepEqual(env.acceptance, { overallMin: 85, dimensionMin: 70 });
  assert.ok(env.checks.some((c) => c.id === "dim-motion" && c.blocking && c.threshold === 70));
  assert.ok(env.checks.some((c) => c.id === "viewport-mobile-no-overflow" && c.blocking));
  assert.ok(env.checks.some((c) => c.id === "network-apis" && !c.blocking));
  const glsl = env.checks.find((c) => c.id === "webgl-glsl");
  assert.ok(glsl && !glsl.blocking);
  assert.deepEqual(glsl.uniforms, ["u_time"]);
  assert.equal(env.commands.compare.includes("webadn compare"), true);
});

test("el brief incluye secciones WASM/red solo cuando hay evidencia", () => {
  assert.equal(composeWasmAndNetwork({}), "");
  const out = composeWasmAndNetwork({
    webgl: { shaderDetails: [{ type: "wasm-glsl", uniforms: [{ type: "float", name: "u_time" }], preview: "uniform float u_time; void main(){}" }] },
    wasmModules: [{ valid: true, url: "https://a.example/scene.wasm", functionCount: 3, exportCount: 1, functionNames: ["renderLoop"], uniforms: ["u_time"], glslShaders: [] }],
    network: {
      totalRequests: 9, truncated: false,
      origins: [{ origin: "https://api.example.com", sameOrigin: false, requests: 2, apiRequests: 2 }],
      dataOrigins: ["https://api.example.com"],
      apiEndpoints: [{ method: "GET", endpoint: "https://api.example.com/v1/items/:id", count: 2, queryParams: ["page"] }]
    }
  });
  assert.match(out, /u_time/);
  assert.match(out, /api\.example\.com\/v1\/items\/:id/);
  assert.match(out, /renderLoop/);
});

test("writeKit escribe verification.json y el ZIP lo incluye; PROMPT.md lo cita", async () => {
  const runPath = await mkdtemp(join(tmpdir(), "webadn-kit-"));
  const kit = await writeKit({
    runPath,
    fingerprint: fakeFingerprint,
    niche: "arquitectura",
    url: "https://referencia.example",
    verificationExtras: {
      network: { totalRequests: 3, apiEndpoints: [{ method: "GET", endpoint: "https://api.example.com/v1/items" }] },
      wasmModules: []
    }
  });
  const verificationPath = kit.verificationPath;
  await stat(verificationPath);
  const env = JSON.parse(await readFile(verificationPath, "utf8"));
  assert.equal(env.$schema, VERIFICATION_ENV_SCHEMA);
  assert.ok(env.checks.some((c) => c.id === "network-apis"));

  const zip = await zipKit(runPath);
  assert.ok(Buffer.from(zip).toString("latin1").includes("verification.json"), "el zip debe incluir verification.json");

  const prompt = composeKitPrompt({ fingerprint: fakeFingerprint, niche: "arquitectura", url: "https://referencia.example" });
  assert.match(prompt, /Entorno de verificación/);
  assert.match(prompt, /verification\.json/);
});
