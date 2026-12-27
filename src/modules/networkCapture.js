// Mapa de red / APIs observadas durante la extracción (punto REA 2).
//
// WebADN medía el DOM pero era ciega al tráfico: no sabía de dónde salen los
// datos ni qué orígenes/API toca la página. Este módulo registra, de forma
// pasiva sobre la sesión de Playwright ya abierta, un resumen "estilo HAR
// ligero": orígenes, endpoints agrupados y cuáles parecen APIs de datos.
//
// Privacidad por diseño: nunca se guardan cuerpos ni cabeceras (nada de
// Authorization/Cookies); de la URL solo se conservan origen, ruta con los
// IDs enmascarados (`:id`) y los NOMBRES de los query params, nunca valores.

const API_RESOURCE_TYPES = new Set(["fetch", "xhr"]);
const MAX_ENDPOINTS = 50;

export function normalizeEndpointPath(pathname) {
  const segments = String(pathname || "/").split("/").map((seg) => {
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(seg)) return ":id";
    if (/^\d+$/.test(seg)) return ":id";
    if (/^[0-9a-f]{16,}$/i.test(seg)) return ":id";
    if (/^[\w-]*\d[\w-]*$/.test(seg) && seg.length >= 24) return ":id";
    return seg;
  });
  return "/" + segments.filter(Boolean).join("/") || "/";
}

function mimeOf(contentType) {
  return String(contentType || "").split(";")[0].trim().toLowerCase();
}

export function isApiLike({ url, resourceType, contentType, sameOrigin }) {
  if (API_RESOURCE_TYPES.has(resourceType)) return true;
  const mime = mimeOf(contentType);
  if (mime.includes("json") || mime.includes("ndjson") || mime.includes("graphql")) return true;
  let pathname = "";
  try { pathname = new URL(url).pathname.toLowerCase(); } catch { return false; }
  if (/(^|\/)(api|graphql|v\d+)([\/|]|$)/.test(pathname)) return true;
  if (pathname.endsWith(".json")) return true;
  return false;
}

function describeEntry(raw, pageOrigin) {
  let parsed;
  try { parsed = new URL(raw.url); } catch { return null; }
  const origin = parsed.origin;
  const sameOrigin = origin === pageOrigin;
  const pathTemplate = normalizeEndpointPath(parsed.pathname);
  return {
    method: (raw.method || "GET").toUpperCase(),
    origin,
    sameOrigin,
    endpoint: `${origin}${pathTemplate}`,
    pathTemplate,
    resourceType: raw.resourceType || "other",
    status: raw.status ?? null,
    contentType: mimeOf(raw.contentType),
    queryParams: [...new Set([...parsed.searchParams.keys()])].slice(0, 12),
    isApi: isApiLike({ url: raw.url, resourceType: raw.resourceType, contentType: raw.contentType, sameOrigin })
  };
}

/** Resume una lista de entradas {url, method, resourceType, status, contentType}. */
export function summarizeNetworkEntries(entries, pageUrl) {
  let pageOrigin = null;
  try { pageOrigin = new URL(pageUrl).origin; } catch { /* sin origen */ }

  const described = [];
  for (const raw of entries || []) {
    const d = describeEntry(raw, pageOrigin);
    if (d) described.push(d);
  }

  const byResourceType = {};
  const byStatus = {};
  const origins = new Map();
  const endpoints = new Map();

  for (const d of described) {
    byResourceType[d.resourceType] = (byResourceType[d.resourceType] || 0) + 1;
    const statusKey = d.status === null ? "pending" : String(d.status);
    byStatus[statusKey] = (byStatus[statusKey] || 0) + 1;

    if (!origins.has(d.origin)) {
      origins.set(d.origin, { origin: d.origin, sameOrigin: d.sameOrigin, requests: 0, apiRequests: 0 });
    }
    const o = origins.get(d.origin);
    o.requests++;
    if (d.isApi) o.apiRequests++;

    const key = `${d.method} ${d.endpoint}`;
    if (!endpoints.has(key)) {
      endpoints.set(key, {
        method: d.method,
        endpoint: d.endpoint,
        origin: d.origin,
        sameOrigin: d.sameOrigin,
        isApi: d.isApi,
        count: 0,
        resourceTypes: new Set(),
        contentTypes: new Set(),
        statuses: {},
        queryParams: new Set()
      });
    }
    const e = endpoints.get(key);
    e.count++;
    e.isApi = e.isApi || d.isApi;
    e.resourceTypes.add(d.resourceType);
    if (d.contentType) e.contentTypes.add(d.contentType);
    e.statuses[d.status === null ? "pending" : String(d.status)] = (e.statuses[d.status === null ? "pending" : String(d.status)] || 0) + 1;
    for (const q of d.queryParams) e.queryParams.add(q);
  }

  const endpointList = [...endpoints.values()]
    .map((e) => ({
      method: e.method,
      endpoint: e.endpoint,
      origin: e.origin,
      sameOrigin: e.sameOrigin,
      isApi: e.isApi,
      count: e.count,
      resourceTypes: [...e.resourceTypes],
      contentTypes: [...e.contentTypes],
      statuses: e.statuses,
      queryParams: [...e.queryParams].slice(0, 12)
    }))
    .sort((a, b) => b.count - a.count);

  const originList = [...origins.values()].sort((a, b) => b.requests - a.requests);

  return {
    capturedAt: new Date().toISOString(),
    totalRequests: described.length,
    truncated: false,
    origins: originList.slice(0, 30),
    dataOrigins: originList.filter((o) => !o.sameOrigin && o.apiRequests > 0).map((o) => o.origin),
    endpoints: endpointList.slice(0, MAX_ENDPOINTS),
    apiEndpoints: endpointList.filter((e) => e.isApi).slice(0, MAX_ENDPOINTS),
    byResourceType,
    byStatus
  };
}

/**
 * Grabador pasivo para Playwright: se engancha a request/response de la
 * página y correlaciona respuestas por URL+método. Acotado en memoria.
 */
export function createNetworkRecorder({ maxEntries = 600 } = {}) {
  const entries = [];
  const pending = new Map();
  let truncated = false;

  const keyOf = (url, method) => `${method} ${url}`;

  return {
    request({ url, method = "GET", resourceType = "other" }) {
      if (entries.length >= maxEntries) { truncated = true; return; }
      const entry = { url, method: (method || "GET").toUpperCase(), resourceType, status: null, contentType: "" };
      entries.push(entry);
      const key = keyOf(url, entry.method);
      if (!pending.has(key)) pending.set(key, []);
      pending.get(key).push(entry);
    },
    response({ url, status, contentType = "" }) {
      const queue = pending.get(keyOf(url, "GET")) || pending.get(keyOf(url, "POST"));
      // Correlación simple: cualquier método pendiente con la misma URL.
      let entry = null;
      for (const [key, q] of pending) {
        if (key.endsWith(` ${url}`) && q.length) { entry = q.shift(); break; }
      }
      if (!entry) entry = queue?.[0] ? entries.find((e) => e.url === url && e.status === null) : null;
      if (entry) {
        entry.status = status ?? null;
        entry.contentType = contentType || "";
      } else if (entries.length < maxEntries) {
        entries.push({ url, method: "GET", resourceType: "other", status: status ?? null, contentType: contentType || "" });
      } else {
        truncated = true;
      }
    },
    entries() { return [...entries]; },
    finalize(pageUrl) {
      const summary = summarizeNetworkEntries(entries, pageUrl);
      summary.truncated = truncated;
      return summary;
    }
  };
}

/** Normaliza una captura HAR (objeto parseado o string JSON) al mismo resumen. */
export function parseHarCapture(har, pageUrl) {
  const data = typeof har === "string" ? JSON.parse(har) : har;
  const harEntries = data?.log?.entries || [];
  const entries = harEntries.map((e) => ({
    url: e?.request?.url || "",
    method: e?.request?.method || "GET",
    resourceType: e?._resourceType || "other",
    status: e?.response?.status ?? null,
    contentType: e?.response?.content?.mimeType || e?.response?.headers?.find?.((h) => h.name?.toLowerCase() === "content-type")?.value || ""
  })).filter((e) => e.url);
  return summarizeNetworkEntries(entries, pageUrl || entries[0]?.url);
}
