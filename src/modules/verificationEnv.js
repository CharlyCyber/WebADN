// Entorno de verificación tipo "AgentEnv" (punto REA 3).
//
// El kit ya traía PROMPT.md + spec.json + fingerprint.json, y las reglas de
// aceptación vivían solo como texto en el prompt (≥85 global, ≥70/dimensión).
// Este módulo las convierte en un artefacto legible por máquina
// (`verification.json`): qué archivo verifica qué, contra qué objetivos y
// con qué comando — para que un agente pueda auto-verificarse sin interpretar
// prosa. Es aditivo: no cambia el formato de spec.json ni de fingerprint.json.

import { DIMENSIONS, DIMENSION_LABELS } from "./fingerprintCompare.js";

export const VERIFICATION_ENV_SCHEMA = "webadn-verification-env/1";
export const ACCEPTANCE = { overallMin: 85, dimensionMin: 70 };

const DIMENSION_HINTS = {
  structure: "mismas secciones, orden y alturas de pantalla",
  layout: "mismo plano por sección (posición/tamaño) y navegación fija",
  typography: "misma escala, familias, pesos e interlineados",
  color: "misma paleta por rol (fondo, texto, acento) y por sección",
  motion: "mismas animaciones: entradas, scrub, pins y bucles",
  interaction: "mismos componentes interactivos y hovers",
  effects: "mismos efectos (blur, blend, clip-path, canvas/WebGL…)",
  perceptual: "semejanza visual global contra las capturas de referencia"
};

function viewportSummary(name, vp) {
  if (!vp) return null;
  return {
    name,
    width: vp.viewport?.width ?? null,
    height: vp.viewport?.height ?? null,
    sections: vp.sections?.length || 0,
    heightVh: vp.page?.heightVh ?? null,
    overflowX: vp.page?.overflowX ?? null,
    fixedElements: vp.fixedElements?.length || 0,
    interactionComponents: vp.interactionContract?.components?.length || 0,
    hasHover: Boolean(vp.hover?.targets?.length),
    hasMotion: Boolean(vp.motion?.summary)
  };
}

/**
 * Construye el entorno de verificación desde la huella de referencia.
 * `network` y `wasmModules` son opcionales (vienen de la extracción scraper).
 */
export function buildVerificationEnv({ fingerprint, url, niche, network = null, wasmModules = null, capturedAt = null } = {}) {
  const fp = fingerprint || {};
  const viewports = {};
  for (const [name, vp] of Object.entries(fp.viewports || {})) {
    const summary = viewportSummary(name, vp);
    if (summary) viewports[name] = summary;
  }

  const checks = [];
  checks.push({
    id: "overall",
    kind: "dimension",
    dimension: "overall",
    threshold: ACCEPTANCE.overallMin,
    blocking: true,
    description: `Puntuación global de \`webadn compare\` ≥ ${ACCEPTANCE.overallMin}`
  });
  for (const dim of DIMENSIONS) {
    checks.push({
      id: `dim-${dim}`,
      kind: "dimension",
      dimension: dim,
      threshold: ACCEPTANCE.dimensionMin,
      blocking: true,
      description: `${DIMENSION_LABELS[dim] || dim}: ${DIMENSION_HINTS[dim] || ""}`.trim()
    });
  }
  for (const [name, summary] of Object.entries(viewports)) {
    checks.push({
      id: `viewport-${name}-sections`,
      kind: "viewport",
      viewport: name,
      expected: { sections: summary.sections },
      blocking: summary.sections > 0,
      description: `Viewport ${name}: deben existir ${summary.sections} sección(es) como en la referencia`
    });
    if (name === "mobile") {
      checks.push({
        id: "viewport-mobile-no-overflow",
        kind: "viewport",
        viewport: name,
        expected: { overflowX: 0 },
        blocking: true,
        description: "Sin scroll horizontal accidental en móvil (390px)"
      });
    }
  }

  // Contexto informativo (no bloqueante): APIs observadas y GLSL recuperado.
  const apiEndpoints = network?.apiEndpoints || [];
  if (apiEndpoints.length) {
    checks.push({
      id: "network-apis",
      kind: "network",
      blocking: false,
      endpoints: apiEndpoints.slice(0, 10).map((e) => `${e.method} ${e.endpoint}`),
      description: `La referencia llamó a ${network.totalRequests || "—"} recurso(s); ${apiEndpoints.length} endpoint(s) con pinta de API/datos. El build puede usar datos propios: esto es mapa de contexto, no requisito.`
    });
  }

  const glslUniforms = [...new Set((wasmModules || []).flatMap((m) => m.uniforms || []))];
  const glslCount = (wasmModules || []).reduce((n, m) => n + (m.glslShaders?.length || 0), 0);
  if (glslCount > 0) {
    checks.push({
      id: "webgl-glsl",
      kind: "webgl-glsl",
      blocking: false,
      uniforms: glslUniforms.slice(0, 20),
      description: `Se recuperó GLSL de ${glslCount} shader(s) en módulos WASM${glslUniforms.length ? ` (uniforms: ${glslUniforms.slice(0, 6).join(", ")})` : ""}. Úsalo como referencia de uniforms/efecto; no copies código propietario tal cual.`
    });
  }

  return {
    $schema: VERIFICATION_ENV_SCHEMA,
    url: url || fp.url || null,
    capturedAt: capturedAt || fp.capturedAt || new Date().toISOString(),
    fingerprint: { version: fp.version ?? null, depth: fp.depth ?? null },
    niche: niche || null,
    acceptance: { ...ACCEPTANCE },
    dimensions: [...DIMENSIONS],
    viewports,
    artifacts: {
      prompt: "PROMPT.md",
      spec: "spec.json",
      fingerprint: "fingerprint.json",
      verificationEnv: "verification.json",
      screenshots: "screenshots/ref-*.png"
    },
    commands: {
      compare: "webadn compare --ref ./fingerprint.json --build <URL_DEL_BUILD>",
      loop: "Repite: construir → webadn compare → corregir la dimensión/sección más floja → volver a medir, hasta overall ≥ 85 y ninguna dimensión < 70."
    },
    checks,
    sources: {
      networkRequests: network?.totalRequests ?? null,
      wasmModules: (wasmModules || []).length || null
    }
  };
}

/** Líneas markdown para incrustar el resumen del entorno en PROMPT.md. */
export function verificationEnvLines(env) {
  if (!env?.checks?.length) return [];
  const dims = (env.dimensions || []).map((d) => DIMENSION_LABELS[d] || d).join(", ");
  const lines = [
    "## Entorno de verificación (`verification.json`)",
    "",
    `Este kit incluye un entorno de verificación legible por máquina: objetivos (global ≥ ${env.acceptance?.overallMin}, cada dimensión ≥ ${env.acceptance?.dimensionMin}), dimensiones (${dims}), viewports medidos (${Object.keys(env.viewports || {}).join(", ") || "—"}) y ${env.checks.length} checks. Úsalo como checklist: mide con \`webadn compare --ref ./fingerprint.json --build <tu URL>\`, corrige la dimensión más floja y repite hasta cumplir todos los checks bloqueantes.`
  ];
  for (const check of env.checks.filter((c) => !c.blocking)) {
    lines.push(`- ℹ️ ${check.description}`);
  }
  lines.push("");
  return lines;
}
