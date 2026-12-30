// Verificación de robots.txt (RFC 9309, con las extensiones habituales de
// comodines `*` y ancla `$` que usan los sitios reales).
//
// `evaluateRobots` es la parte pura y testeable; `checkRobotsTxt` solo
// añade la descarga del archivo. Sin archivo accesible (404, red) se
// permite: así lo tratan los crawlers y así no bloqueamos por un fallo
// transitorio nuestro.

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function safeDecode(s) {
  try { return decodeURIComponent(s); } catch { return s; }
}

/** ¿Casa el patrón de robots (con `*` y `$` final) contra el destino? */
export function robotsPatternMatches(pattern, target) {
  const p = safeDecode(String(pattern ?? ""));
  const t = safeDecode(String(target ?? ""));
  if (!p) return false;
  let body = p;
  let anchored = false;
  if (body.endsWith("$")) { anchored = true; body = body.slice(0, -1); }
  const re = new RegExp("^" + body.split("*").map(escapeRegExp).join(".*") + (anchored ? "$" : ""));
  return re.test(t);
}

function parseGroups(robotsText) {
  const lines = String(robotsText || "")
    .split("\n")
    .map((l) => l.replace(/#.*$/, "").trim())
    .filter(Boolean);
  const groups = [];
  let current = null;
  for (const line of lines) {
    const idx = line.indexOf(":");
    if (idx === -1) continue;
    const field = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    if (field === "user-agent") {
      if (current && current.rules.length === 0) current.agents.push(value.toLowerCase());
      else { current = { agents: [value.toLowerCase()], rules: [] }; groups.push(current); }
    } else if ((field === "disallow" || field === "allow") && current) {
      current.rules.push({ type: field, path: value });
    }
  }
  return groups;
}

/**
 * Evalúa un robots.txt ya descargado contra una URL y un user-agent.
 * Devuelve { allowed, reason, matchedRule, groupAgent } — reason solo
 * cuando bloquea, para que el error diga exactamente qué regla manda.
 */
export function evaluateRobots(robotsText, urlString, userAgent = "webadn") {
  let target = "/";
  try {
    const u = new URL(urlString);
    target = (u.pathname || "/") + (u.search || "");
  } catch { /* URL rara: se evalúa contra la raíz */ }

  const groups = parseGroups(robotsText);
  const ua = String(userAgent).toLowerCase();

  // Grupo aplicable: el token de agente más específico que casa con nuestro
  // UA (el más largo); a igualdad de especificidad se combinan los grupos.
  // Sin token propio, los grupos `*`. Sin ningún grupo aplicable, sin
  // restricciones.
  let bestScore = -1;
  let chosen = [];
  for (const g of groups) {
    let score = -1;
    for (const a of g.agents) {
      if (a === "*") score = Math.max(score, 0);
      else if (a && ua.includes(a)) score = Math.max(score, a.length);
    }
    if (score > bestScore) { bestScore = score; chosen = [g]; }
    else if (score === bestScore && score >= 0) chosen.push(g);
  }
  if (bestScore < 0 || !chosen.length) return { allowed: true, reason: null, matchedRule: null, groupAgent: null };

  const matchedAgent =
    chosen.flatMap((g) => g.agents).find((a) => (a === "*" ? bestScore === 0 : a.length === bestScore && ua.includes(a))) || "*";

  // Decisión: gana la regla coincidente más larga; en empate, Allow.
  // Un Disallow vacío no restringe nada.
  let decision = true;
  let longest = -1;
  let matched = null;
  for (const rule of chosen.flatMap((g) => g.rules)) {
    if (!rule.path) continue;
    if (!robotsPatternMatches(rule.path, target)) continue;
    const len = rule.path.length;
    if (len > longest || (len === longest && rule.type === "allow")) {
      longest = len;
      decision = rule.type === "allow";
      matched = rule;
    }
  }
  if (decision) return { allowed: true, reason: null, matchedRule: null, groupAgent: matchedAgent };
  const fieldName = matched?.type === "allow" ? "Allow" : "Disallow";
  return {
    allowed: false,
    reason: `robots.txt bloquea a "${userAgent}" en ${target}: el grupo "User-agent: ${matchedAgent}" declara "${fieldName}: ${matched?.path ?? ""}" (la regla coincidente más específica)`,
    matchedRule: matched,
    groupAgent: matchedAgent
  };
}

export async function checkRobotsTxt(url, userAgent = "webadn") {
  const { origin } = new URL(url);
  try {
    const res = await fetch(origin + "/robots.txt", { signal: AbortSignal.timeout(5000) });
    if (!res.ok) return { allowed: true, reason: null };
    const text = await res.text();
    return { ...evaluateRobots(text, url, userAgent), text };
  } catch {
    return { allowed: true, reason: null };
  }
}
