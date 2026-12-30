// REPAIR.md: convierte el informe de `compare` en instrucciones de parche
// acotadas por sección/viewport (Fase C: cerrar el loop de reparación).
// Función pura sobre el report: testeable sin navegador.

const SEVERITY_RANK = { high: 0, medium: 1, low: 2 };

export const DIMENSION_FIX_HINTS = {
  structure: "Ajusta las secciones: orden, presencia y altura total deben igualar la referencia.",
  layout: "Corrige el plano de la sección (posición/tamaño de elementos, columnas, huecos) con los valores medidos.",
  typography: "Iguala familia, tamaño, peso, interlineado y tracking de ese rol de texto.",
  color: "Usa exactamente el color medido para ese rol (fondo/texto/acento), sin aproximaciones.",
  motion: "Replica la animación tal cual: misma propiedad, duración, retardo y easing medidos.",
  interaction: "Reproduce el comportamiento interactivo (hover/clic/estado) con la misma respuesta visual.",
  effects: "Aplica el mismo efecto (blur, blend, clip-path, sombra, degradado) con los valores medidos.",
  perceptual: "La composición general no se parece: revisa plano, ritmo y jerarquía visual de la sección."
};

function clean(s) {
  return String(s ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
}

/** Agrupa issues por viewport y sección, de mayor a menor gravedad. */
export function groupRepairIssues(issues = []) {
  const groups = new Map();
  for (const issue of issues || []) {
    const viewport = issue.viewport || "general";
    const section = issue.section ?? null;
    const key = `${viewport}|${section ?? ""}`;
    if (!groups.has(key)) groups.set(key, { viewport, section, issues: [] });
    groups.get(key).issues.push(issue);
  }
  const out = [...groups.values()].map((g) => {
    const issues = [...g.issues].sort(
      (a, b) => (SEVERITY_RANK[a.severity] ?? 3) - (SEVERITY_RANK[b.severity] ?? 3)
    );
    return {
      viewport: g.viewport,
      section: g.section,
      worstSeverity: issues[0]?.severity || "low",
      count: issues.length,
      issues
    };
  });
  out.sort((a, b) =>
    (SEVERITY_RANK[a.worstSeverity] ?? 3) - (SEVERITY_RANK[b.worstSeverity] ?? 3) ||
    String(a.viewport).localeCompare(String(b.viewport)) ||
    (a.section ?? -1) - (b.section ?? -1)
  );
  return out;
}

/**
 * Markdown de reparación listo para pegar al agente que construye el sitio:
 * una sección por bloque viewport/sección, con esperado vs actual y la
 * corrección concreta por dimensión.
 */
export function buildRepairMarkdown(report) {
  const score = report?.score;
  const lines = [
    "# REPAIR — correcciones para alcanzar la fidelidad",
    "",
    `Puntuación actual: **${score ?? "—"}/100**${report?.verdict ? ` (${report.verdict})` : ""}. Objetivo: ≥85 global y ninguna dimensión <70. Corrige bloque a bloque, en este orden, y vuelve a medir con \`webadn compare\` tras cada bloque grande.`,
    ""
  ];
  const groups = groupRepairIssues(report?.issues || []);
  if (!groups.length) {
    lines.push("Sin diferencias relevantes: no hace falta ninguna corrección.");
    return lines.join("\n") + "\n";
  }
  for (const group of groups) {
    const where = group.section !== null && group.section !== undefined
      ? `sección #${group.section + 1}`
      : "página";
    lines.push(`## ${group.viewport} · ${where} (${group.count} corrección(es), máximo ${group.worstSeverity})`, "");
    for (const issue of group.issues) {
      lines.push(`- [${clean(issue.severity) || "low"}] **${clean(issue.title)}**`);
      if (issue.expected !== undefined) lines.push(`  - Esperado: ${clean(issue.expected)}`);
      if (issue.actual !== undefined) lines.push(`  - Actual: ${clean(issue.actual)}`);
      const hint = DIMENSION_FIX_HINTS[issue.dimension];
      if (hint) lines.push(`  - Corrección: ${hint}`);
    }
    lines.push("");
  }
  return lines.join("\n");
}
