// Resumen de la captura WebGL cruda (hook in-page en siteProbe): los
// shaders GLSL que la página compiló de verdad — Three.js y demás motores
// los generan desde JS, así que sin enganchar shaderSource/linkProgram el
// material de una escena 3D es invisible para la medición DOM. Función
// pura sobre los datos crudos leídos del recorder.

function hashSource(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

/**
 * @param {{renderer?:string|null, contexts?:Array, programs?:Array<{shaders:Array<{type,source}>}>}|null} raw
 * @param {{maxShaders?:number, maxTotalBytes?:number}} caps
 * @returns {null|{renderer, contexts, extensions, programCount, shaders:Array<{type,length,source}>, programs:Array<{vertex,fragment}>, truncated:boolean}}
 */
export function summarizeGlCapture(raw, { maxShaders = 48, maxTotalBytes = 500000 } = {}) {
  const contexts = raw?.contexts || [];
  const rawPrograms = raw?.programs || [];
  if (!contexts.length && !rawPrograms.length) return null;

  const extensions = [...new Set(contexts.flatMap((c) => c?.extensions || []))].slice(0, 60);
  const renderer = raw?.renderer || contexts.find((c) => c?.renderer)?.renderer || null;

  const byKey = new Map();
  const shaders = [];
  let totalBytes = 0;
  let truncated = false;
  const indexFor = (entry) => {
    const source = String(entry?.source || "");
    if (!source) return -1;
    const type = entry?.type === "fragment" || /frag/i.test(String(entry?.type)) ? "fragment" : "vertex";
    const key = `${type}|${source.length}|${hashSource(source)}`;
    if (byKey.has(key)) return byKey.get(key);
    if (shaders.length >= maxShaders || totalBytes + source.length > maxTotalBytes) {
      truncated = true;
      return -1;
    }
    const idx = shaders.length;
    byKey.set(key, idx);
    shaders.push({ type, length: source.length, source });
    totalBytes += source.length;
    return idx;
  };

  const programs = [];
  const seenPairs = new Set();
  for (const p of rawPrograms) {
    let vertex = -1, fragment = -1;
    for (const s of p?.shaders || []) {
      const idx = indexFor(s);
      if (idx < 0) continue;
      if (shaders[idx].type === "fragment") fragment = idx; else vertex = idx;
    }
    if (vertex < 0 && fragment < 0) continue;
    const key = `${vertex}|${fragment}`;
    if (seenPairs.has(key)) continue;
    seenPairs.add(key);
    programs.push({ vertex, fragment });
  }

  return {
    renderer,
    contexts: contexts.length,
    extensions,
    programCount: rawPrograms.length,
    shaders,
    programs,
    truncated
  };
}
