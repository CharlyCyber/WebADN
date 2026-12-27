// Inspección ligera de artefactos WebAssembly y GLSL embebido.
//
// Punto REA 1, adaptado a WebADN: antes solo se detectaba "hay WebGL" y los
// `.wasm` se listaban como assets opacos. Aquí se descargan los `.wasm` que la
// página realmente cargó y se extrae, SIN dependencias nuevas (parser binario
// propio, apto para el despliegue ligero de WebADN):
//   - imports/exports y conteos por sección,
//   - nombres de funciones del custom section "name" (si el módulo los trae),
//   - GLSL recuperado: shaders embebidos como strings en los segmentos de
//     datos (patrón habitual de Three.js/Unity/onxx runtimes) y sus uniforms.
//
// Todo es best-effort: un módulo inválido o inalcanzable se reporta en
// `error` y nunca rompe la extracción. La descarga respeta las mismas
// reglas SSRF que el resto del pipeline (solo http/https públicos).

import { isHostPublic } from "../support/urlSafety.js";

export const WASM_MAX_FILES = 8;
export const WASM_MAX_BYTES = 8 * 1024 * 1024;
export const WASM_TIMEOUT_MS = 8000;

const SECTION_NAMES = {
  0: "custom", 1: "type", 2: "import", 3: "function", 4: "table",
  5: "memory", 6: "global", 7: "export", 8: "start", 9: "element",
  10: "code", 11: "data", 12: "datacount"
};
const KIND_NAMES = { 0: "function", 1: "table", 2: "memory", 3: "global" };

const GLSL_SIGNAL = /\b(uniform|varying|attribute|precision\s+(?:mediump|highp|lowp)|void\s+main|gl_Position|gl_FragColor|gl_FragCoord)\b/;
const GLSL_WINDOW = 600;

/**
 * Busca fragmentos GLSL en un texto (JS inline, strings de un .wasm…).
 * Devuelve hasta `limit` shaders con sus uniforms y una preview acotada.
 */
export function findGlslInText(text, { source = "inline", limit = 5 } = {}) {
  if (!text || typeof text !== "string") return [];
  const found = [];
  const seen = new Set();
  const anchors = [];
  for (const m of text.matchAll(/\bvoid\s+main\s*\(/g)) anchors.push(m.index);
  if (!anchors.length) {
    const first = text.search(GLSL_SIGNAL);
    if (first >= 0) anchors.push(first);
  }
  for (const anchor of anchors) {
    if (found.length >= limit) break;
    const start = Math.max(0, anchor - GLSL_WINDOW);
    const end = Math.min(text.length, anchor + GLSL_WINDOW);
    const snippet = text.slice(start, end);
    if (!GLSL_SIGNAL.test(snippet)) continue;
    const uniforms = [];
    const seenUniform = new Set();
    for (const m of snippet.matchAll(/\buniform\s+(\w+)\s+(\w+)/g)) {
      const key = `${m[1]}:${m[2]}`;
      if (seenUniform.has(key)) continue;
      seenUniform.add(key);
      uniforms.push({ type: m[1], name: m[2] });
    }
    const preview = snippet.replace(/[^\x20-\x7E\n\r\t]/g, " ").replace(/\s+/g, " ").trim().slice(0, 500);
    const dedupeKey = preview.slice(0, 120);
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    found.push({ source, uniforms: uniforms.slice(0, 40), preview });
  }
  return found;
}

/** Extrae secuencias imprimibles (≥ minLen) de un buffer binario. */
export function extractPrintableStrings(bytes, minLen = 6, limit = 4000) {
  const strings = [];
  let current = "";
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if ((b >= 32 && b <= 126) || b === 9 || b === 10 || b === 13) {
      current += String.fromCharCode(b);
    } else {
      if (current.length >= minLen) strings.push(current);
      current = "";
      if (strings.length >= limit) break;
    }
  }
  if (current.length >= minLen && strings.length < limit) strings.push(current);
  return strings;
}

function toBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (Buffer.isBuffer(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  return null;
}

/**
 * Parsea un módulo WebAssembly y resume imports/exports/funciones/GLSL.
 * Nunca lanza: ante un módulo corrupto devuelve `{ valid:false, error }`.
 */
export function inspectWasmBuffer(input, url = null) {
  const report = {
    url,
    valid: false,
    sizeBytes: 0,
    imports: [],
    exports: [],
    functionNames: [],
    customSections: [],
    sectionCounts: {},
    glslShaders: [],
    uniforms: [],
    errors: []
  };
  const bytes = toBytes(input);
  if (!bytes) {
    report.errors.push("Buffer vacío o no binario.");
    return report;
  }
  report.sizeBytes = bytes.length;

  // GLSL: los shaders viajan como strings en los segmentos de datos; se
  // buscan sobre el texto latin1 completo (ventanas alrededor de `void main`).
  try {
    const latin1 = Buffer.from(bytes).toString("latin1");
    report.glslShaders = findGlslInText(latin1, { source: "wasm" });
    const uniformNames = new Set();
    for (const s of report.glslShaders) for (const u of s.uniforms) uniformNames.add(u.name);
    report.uniforms = [...uniformNames].slice(0, 40);
  } catch { /* el GLSL es opcional; el parseo estructural sigue */ }

  const isMagic = bytes.length >= 8 &&
    bytes[0] === 0x00 && bytes[1] === 0x61 && bytes[2] === 0x73 && bytes[3] === 0x6d;
  if (!isMagic) {
    report.errors.push("No es un módulo WebAssembly válido (magic incorrecto).");
    return report;
  }
  report.version = `${bytes[4]}.${bytes[5]}.${bytes[6]}.${bytes[7]}`;
  report.valid = true;

  let pos = 8;
  const readUleb = (end) => {
    let result = 0, shift = 0;
    while (pos < end) {
      const byte = bytes[pos++];
      result |= (byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return result >>> 0;
      shift += 7;
      if (shift > 28) throw new Error("ULEB128 demasiado largo");
    }
    throw new Error("ULEB128 truncado");
  };
  const readName = (end) => {
    const len = readUleb(end);
    if (pos + len > end) throw new Error("Nombre fuera del módulo");
    const name = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(pos, pos + len));
    pos += len;
    return name;
  };
  const readLimits = (end) => {
    const flags = bytes[pos++];
    const min = readUleb(end);
    if (flags & 0x01) readUleb(end);
    return min;
  };

  try {
    while (pos < bytes.length) {
      const id = bytes[pos++];
      const size = readUleb(bytes.length);
      const start = pos;
      const end = Math.min(bytes.length, start + size);
      const label = SECTION_NAMES[id] || `section-${id}`;

      if (id === 0) {
        const name = readName(end);
        report.customSections.push(name);
        if (name === "name") parseNameSection(bytes, start, end, report);
      } else if (id === 2) {
        const count = readUleb(end);
        report.sectionCounts.imports = count;
        for (let i = 0; i < count && report.imports.length < 100; i++) {
          const mod = readName(end);
          const nm = readName(end);
          const kind = bytes[pos++];
          // Saltar la descripción según el kind.
          if (kind === 0) readUleb(end);
          else if (kind === 1) { pos++; readLimits(end); }
          else if (kind === 2) readLimits(end);
          else if (kind === 3) { pos += 2; }
          report.imports.push({ module: mod, name: nm, kind: KIND_NAMES[kind] || String(kind) });
        }
      } else if (id === 7) {
        const count = readUleb(end);
        report.sectionCounts.exports = count;
        for (let i = 0; i < count && report.exports.length < 100; i++) {
          const nm = readName(end);
          const kind = bytes[pos++];
          const index = readUleb(end);
          report.exports.push({ name: nm, kind: KIND_NAMES[kind] || String(kind), index });
        }
      } else if (id === 3 || id === 10 || id === 11) {
        report.sectionCounts[label] = readUleb(end);
      } else if (id === 5) {
        const count = readUleb(end);
        report.sectionCounts.memory = count;
        if (count > 0) report.memoryMinPages = readLimits(end);
      } else if (id === 4 || id === 6) {
        if (id === 4) {
          const count = readUleb(end);
          report.sectionCounts.table = count;
        } else {
          report.sectionCounts.global = readUleb(end);
        }
      }
      pos = end;
    }
  } catch (err) {
    report.errors.push(`Parseo parcial: ${err.message}`);
  }

  report.functionCount = report.sectionCounts.function ?? parseFunctionNamesFallback(report);
  report.importCount = report.sectionCounts.imports ?? report.imports.length;
  report.exportCount = report.sectionCounts.exports ?? report.exports.length;
  delete report.sectionCounts;
  return report;
}

function parseFunctionNamesFallback(report) {
  return report.functionNames.length || null;
}

function parseNameSection(bytes, start, end, report) {
  let pos = start;
  const readUleb = () => {
    let result = 0, shift = 0;
    while (pos < end) {
      const byte = bytes[pos++];
      result |= (byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return result >>> 0;
      shift += 7;
      if (shift > 28) throw new Error("ULEB128 demasiado largo");
    }
    throw new Error("ULEB128 truncado");
  };
  const readName = (limit) => {
    const len = readUleb();
    const name = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(pos, Math.min(limit, pos + len)));
    pos += len;
    return name;
  };
  // Primer nombre = nombre del módulo; el resto son subsecciones.
  readName(end);
  while (pos < end) {
    const subId = readUleb();
    const subSize = readUleb();
    const subEnd = Math.min(end, pos + subSize);
    if (subId === 1) {
      const count = readUleb();
      for (let i = 0; i < count && report.functionNames.length < 200; i++) {
        readUleb(); // índice de función
        report.functionNames.push(readName(subEnd));
      }
    }
    pos = subEnd;
  }
}

/** URLs `.wasm` detectadas durante la extracción (assets + scripts). */
export function collectWasmUrls(assets) {
  if (!assets) return [];
  const urls = new Set();
  const push = (u) => {
    if (typeof u === "string" && /\.wasm(?:[?#]|$)/i.test(u)) urls.add(u);
  };
  for (const m of assets.models3d || []) push(typeof m === "string" ? m : m.url);
  for (const s of assets.scripts || []) push(typeof s === "string" ? s : s.url);
  return [...urls];
}

async function fetchWasm(url, { maxBytes, timeoutMs }) {
  const u = new URL(url);
  if (!["http:", "https:"].includes(u.protocol)) return null;
  if (!(await isHostPublic(u.hostname))) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal, redirect: "error" });
    if (!res.ok) return null;
    const declared = parseInt(res.headers.get("content-length") || "0", 10);
    if (declared > maxBytes) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) return null;
    return buf;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Descarga e inspecciona los `.wasm` indicados. Acotado en nº de ficheros,
 * tamaño y tiempo; cualquier fallo se anota por URL sin lanzar.
 */
export async function inspectWasmUrls(urls, opts = {}) {
  const maxFiles = opts.maxFiles ?? WASM_MAX_FILES;
  const maxBytes = opts.maxBytes ?? WASM_MAX_BYTES;
  const timeoutMs = opts.timeoutMs ?? WASM_TIMEOUT_MS;
  const unique = [...new Set((urls || []).filter((u) => typeof u === "string"))].slice(0, maxFiles);
  const modules = [];
  for (const url of unique) {
    opts.onProgress?.({ step: "wasm", message: "Inspeccionando módulo WebAssembly..." });
    try {
      const buf = await fetchWasm(url, { maxBytes, timeoutMs });
      if (!buf) {
        modules.push({ url, valid: false, errors: ["No se pudo descargar (red, tamaño o política SSRF)."] });
        continue;
      }
      modules.push(inspectWasmBuffer(buf, url));
    } catch (err) {
      modules.push({ url, valid: false, errors: [err.message] });
    }
  }
  return modules;
}

/**
 * De los módulos inspeccionados, extrae los shaders GLSL recuperados con el
 * mismo formato que `extractShaders` (uniforms + preview) para fusionarlos
 * en `webgl.shaderDetails` sin cambiar el contrato del brief.
 */
export function glslShadersFromWasm(modules) {
  const out = [];
  for (const mod of modules || []) {
    for (const s of mod.glslShaders || []) {
      out.push({
        id: null,
        type: "wasm-glsl",
        source: mod.url || "wasm",
        length: s.preview.length,
        uniforms: s.uniforms,
        preview: s.preview
      });
    }
  }
  return out.slice(0, 5);
}
