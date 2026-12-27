// Cabeceras HTTP y caché de estáticos (auditoría 2026-12-27: hardening
// preventivo + eficiencia). Módulo puro y testeable: el servidor solo lo
// consume; ninguna regla de seguridad vive duplicada en server.js.

/**
 * Cabeceras de seguridad del dashboard.
 * - HSTS: fuerza HTTPS futuro (el navegador lo ignora en http://localhost).
 * - frame-ancestors 'none' en la CSP + X-Frame-Options: DENY, salvo que
 *   ALLOW_EMBED=1 pida explícitamente poder embeber el panel en otra página.
 */
export function buildSecurityHeaders({ allowEmbed = false } = {}) {
  const csp = [
    "default-src 'self'",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "img-src 'self' data:",
    "connect-src 'self'",
    "font-src 'self' https://fonts.gstatic.com",
    "script-src 'self'",
    ...(allowEmbed ? [] : ["frame-ancestors 'none'"])
  ].join("; ");
  return {
    "Content-Security-Policy": csp,
    "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    ...(allowEmbed ? {} : { "X-Frame-Options": "DENY" })
  };
}

/** ETag débil estable a partir del stat: cambia solo si cambia el fichero. */
export function weakEtag({ size, mtimeMs }) {
  return `W/"${Number(size) || 0}-${Math.round(Number(mtimeMs) || 0)}"`;
}

/**
 * ¿La petición puede responderse 304? Comparación débil (los `W/` se
 * ignoran, como exige RFC 9110) y soporte de `*` y listas separadas por coma.
 */
export function etagMatches(ifNoneMatch, etag) {
  if (!ifNoneMatch || !etag) return false;
  const strip = (v) => String(v).trim().replace(/^W\//, "");
  const target = strip(etag);
  return String(ifNoneMatch).split(",").some((candidate) => {
    const c = candidate.trim();
    return c === "*" || strip(c) === target;
  });
}
