// Empaqueta el "Build Kit": lo que se le entrega al modelo que va a construir.
//   PROMPT.md         → encargo autocontenido (se puede pegar tal cual en un chat)
//   spec.json         → medidas exactas, legibles por máquina (fuente de verdad)
//   fingerprint.json  → huella completa para `webadn compare`
//   verification.json → entorno de verificación (objetivos/checks legibles por máquina)
//   screenshots/      → capturas por sección (escritorio y móvil)
//   extras/brief.md   → brief largo heredado (CSS, keyframes, assets)
//   tests/interaction-contract.spec.js → test Playwright generado del contrato medido

import { copyFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createZip } from "../support/zip.js";
import { buildVerificationEnv, verificationEnvLines } from "./verificationEnv.js";
import { generateInteractionContractTest } from "./contractTestCodegen.js";

export const KIT_DIR = "kit";
export const REF_SHOT_PREFIX = "ref-";

const fmt = (n, unit = "") => (n === null || n === undefined || n === "" ? "—" : `${n}${unit}`);
const state = (s) => {
  const p = [];
  if (s.opacity !== undefined && s.opacity !== 1) p.push(`opacity ${s.opacity}`);
  if (Math.abs(s.x || 0) >= 1) p.push(`x ${Math.round(s.x)}px`);
  if (Math.abs(s.y || 0) >= 1) p.push(`y ${Math.round(s.y)}px`);
  if (s.scale !== undefined && Math.abs(s.scale - 1) > 0.01) p.push(`scale ${s.scale}`);
  if (Math.abs(s.rotate || 0) >= 0.5) p.push(`rotate ${s.rotate}°`);
  if (s.clipPath) p.push(`clip-path ${s.clipPath}`);
  if (s.filter) p.push(`filter ${s.filter}`);
  return p.join(", ") || "estado natural";
};

/** spec.json = huella sin las rejillas de píxeles (no aportan nada al modelo). */
export function toSpec(fingerprint, meta = {}) {
  const spec = JSON.parse(JSON.stringify(fingerprint));
  for (const vp of Object.values(spec.viewports || {})) for (const s of vp.sections || []) delete s.grid;
  return { $schema: "webadn-spec/1", ...meta, ...spec };
}

function typeTable(d, m) {
  const roles = ["h1", "h2", "h3", "body", "button", "nav", "small"];
  const rows = ["| Rol | Familia | Escritorio | Móvil | Peso | Interlineado | Tracking | Transform |", "|---|---|---|---|---|---|---|---|"];
  for (const role of roles) {
    const r = d?.type?.roles?.[role]; const mr = m?.type?.roles?.[role];
    if (!r && !mr) continue;
    const x = r || mr;
    rows.push(`| ${role} | ${x.family}${x.generic ? ` (${x.generic})` : ""}${x.italic ? " itálica" : ""} | ${fmt(r?.size, "px")} | ${fmt(mr?.size, "px")} | ${x.weight} | ${x.lineHeight} | ${x.letterSpacing}em | ${x.transform || "—"} |`);
  }
  return rows.join("\n");
}

const KIND = { h1: "H1", h2: "H2", h3: "H3", h4: "H4", h5: "H5", h6: "H6", text: "Texto", button: "Botón", link: "Enlace", img: "Imagen", video: "Vídeo", canvas: "Canvas", svg: "SVG", card: "Tarjeta", field: "Campo" };
const rad = (r) => (r === "pill" ? "píldora" : r ? `radio ${r}px` : "");

function elementLine(e) {
  const group = e.n > 1 ? `${e.n} × ` : "";
  const bits = [`x ${e.x}% · ancho ${e.varW ? "medio " : ""}${e.w}%${e.varW ? " (cada uno según su texto)" : ""} · y ${e.y}px · alto ${e.h}px`];
  if (e.n > 1 && e.dir === "row") bits.push(`en fila, separación ${e.gap}% (el grupo ocupa ${e.span}% del ancho)`);
  if (e.n > 1 && e.dir === "column") bits.push(`apilados, separación ${e.gapY}px`);
  if (e.fs) bits.push(`${e.fs}px${e.fw ? `/${e.fw}` : ""}${e.font ? ` ${e.font}` : ""}${e.lh ? `, interlineado ${e.lh}` : ""}${e.ls ? `, tracking ${e.ls}em` : ""}${e.upper ? ", mayúsculas" : ""}`);
  if (e.lines) bits.push(`${e.lines} línea(s), ~${e.chars} caracteres${e.align && e.align !== "left" ? `, alineado ${e.align}` : ""}`);
  if (e.color) bits.push(`color ${e.color}`);
  if (e.bg || e.bgImage) bits.push(`fondo ${e.bg || ""}${e.bgImage ? ` ${e.bgImage === "gradient" ? "degradado" : "imagen"}` : ""}`.replace(/\s+/g, " ").trim());
  if (e.border) bits.push(`borde ${e.border}`);
  if (e.shadow) bits.push("con sombra");
  if (e.radius) bits.push(rad(e.radius));
  if (e.padX) bits.push(`padding lateral ${e.padX}px`);
  if (e.pad) bits.push(`padding ${e.pad}px`);
  if (e.ratio) bits.push(`proporción ${e.ratio}:1${e.fit && e.fit !== "fill" ? `, object-fit ${e.fit}` : ""}${e.pos ? `, object-position ${e.pos}` : ""}${e.bgLayer ? `, capa de fondo ${e.bgLayer}` : ""}`);
  if (e.broken) bits.push("⚠️ imagen/medio roto en la referencia (no lo copies)");
  if (e.clipped) bits.push("⚠️ texto recortado en la referencia (ajusta el contenedor)");
  return `  - ${group}${KIND[e.k] || e.k}: ${bits.join(" · ")}`;
}

function blueprintBlock(s, ms) {
  const L = [];
  if (s.containers?.length) {
    L.push("- Reglas de layout (contenedores Flex/Grid, replicar exactamente):");
    for (const c of s.containers) {
      const bits = [`display: ${c.display}`];
      if (c.flexDirection) bits.push(`dir: ${c.flexDirection}`);
      if (c.flexWrap) bits.push(`wrap: ${c.flexWrap}`);
      if (c.justifyContent) bits.push(`justify: ${c.justifyContent}`);
      if (c.alignItems) bits.push(`align: ${c.alignItems}`);
      if (c.gap) bits.push(`gap: ${c.gap}`);
      if (c.gridTemplateColumns) bits.push(`cols: ${c.gridTemplateColumns}`);
      if (c.maxWidth) bits.push(`max-width: ${c.maxWidth}`);
      L.push(`  - \`${c.desc || "contenedor"}\`: ${bits.join(" · ")}`);
    }
  }
  if (s.elements?.length) {
    const c = s.container;
    L.push(`- Plano en escritorio (x/ancho en % del ancho de pantalla; y/alto en px desde el inicio de la sección)${c ? ` · márgenes laterales del contenido: ${c.left}px izq. / ${c.right}px der.` : ""}:`);
    L.push(...s.elements.map(elementLine));
  }
  if (ms?.elements?.length) {
    const c = ms.container;
    L.push(`- Plano en móvil (390px)${c ? ` · márgenes laterales: ${c.left}px / ${c.right}px` : ""}:`);
    L.push(...ms.elements.slice(0, 16).map(elementLine));
  }
  return L;
}

function sectionBlock(s, ms) {
  const L = [];
  L.push(`### Sección ${s.index + 1} — ${s.role}${s.desc ? ` · \`${s.desc.split(" ")[0]}\`` : ""}`);
  L.push(`- Altura: ${s.hVh} × alto de pantalla en escritorio${ms ? `, ${ms.hVh} × en móvil` : ""}`);
  L.push(`- Fondo ${s.bg}${s.bgImage ? ` (+${s.bgImage === "gradient" ? "degradado" : "imagen"})` : ""}${s.bgMedia ? ", con medio a pantalla completa" : ""} · texto ${fmt(s.textColor)}`);
  L.push(`- Layout: ${s.cols} columna(s) en escritorio${ms ? `, ${ms.cols} en móvil` : ""} · titular alineado ${fmt(s.align)} · aire arriba ${fmt(s.padTop, "px")} / abajo ${fmt(s.padBottom, "px")}${ms ? ` (móvil ${fmt(ms.padTop, "px")} / ${fmt(ms.padBottom, "px")})` : ""}`);
  if (s.headings?.length) L.push(`- Titular(es): ${s.headings.map((h) => `${h.tag} ${h.size}px ${h.family} ${h.weight}, line-height ${h.lineHeight}, tracking ${h.letterSpacing}em, ${h.lines} línea(s), ~${h.chars} caracteres${h.transform ? `, ${h.transform}` : ""}${h.align ? `, align ${h.align}` : ""}${h.cx != null ? `, centro x ${Math.round(h.cx * 100)}%` : ""}${h.widthPct != null ? `, caja ${Math.round(h.widthPct * 100)}% viewport` : ""}${h.yPct != null ? `, y ${Math.round(h.yPct * 100)}% de sección` : ""}`).join(" · ")}${ms?.headings?.[0] ? ` (móvil: ${ms.headings[0].size}px ${ms.headings[0].family}, ${ms.headings[0].lines} línea(s), caja ${Math.round((ms.headings[0].widthPct || 0) * 100)}%)` : ms?.maxFont ? ` (móvil el mayor mide ${ms.maxFont}px)` : ""}`);
  else if (s.maxFont) L.push(`- Texto mayor: ${s.maxFont}px${ms?.maxFont ? ` (móvil ${ms.maxFont}px)` : ""}`);
  L.push(...blueprintBlock(s, ms));
  const c = s.counts || {};
  L.push(`- Contenido a rellenar: ~${s.chars || 0} caracteres de texto, ${c.images || 0} imagen(es), ${c.videos || 0} vídeo(s), ${c.canvas || 0} canvas, ${c.buttons || 0} botón(es), ${c.links || 0} enlace(s)`);
  const m = s.motion;
  if (m) {
    const bits = [];
    if (m.reveals) bits.push(`${m.reveals} entradas (${Object.keys(m.revealProps).join(" + ")}${m.revealDuration ? `, ${m.revealDuration}ms` : ""}${m.easing ? `, ${m.easing}` : ""}${m.stagger ? `, stagger ${m.stagger}ms` : ""}${m.revealOffsetY ? `, desde ${Math.round(m.revealOffsetY)}px` : ""})`);
    if (m.scrubs) bits.push(`${m.scrubs} elemento(s) ligados al scroll (${m.scrubProps.join(" + ")}${m.parallaxSpeeds?.length ? `, parallax ×${m.parallaxSpeeds.join(", ×")}` : ""})`);
    if (m.pinned) bits.push(`PIN: contenido clavado durante ${m.pinScrollPx}px de scroll`);
    if (m.horizontal) bits.push("desplazamiento horizontal ligado al scroll");
    if (m.loops) bits.push(`${m.loops} elemento(s) en bucle continuo`);
    L.push(`- Movimiento: ${bits.length ? bits.join(" · ") : "ninguno"}`);
  }
  if (s.shot) L.push(`- Captura: \`screenshots/${s.shot}\`${ms?.shot ? ` · móvil \`screenshots/${ms.shot}\`` : ""}`);
  return L.join("\n");
}

function motionDetail(d) {
  const L = [];
  const mo = d.motion || {};
  const load = (mo.reveals || []).filter((r) => r.onLoad);
  const scroll = (mo.reveals || []).filter((r) => !r.onLoad);
  const line = (r) => `- [sec ${r.section + 1}] \`${r.desc}\` — de (${state(r.from)}) a (${state(r.to)}); ${r.durationMs}ms${r.open ? "+" : ""}, retardo ${r.delayMs}ms${r.easing ? `, ${r.easing}` : ""} (${r.timing === "exact" ? "timing exacto" : "medido"})`;
  if (load.length) { L.push("### Animación de carga (al abrir la página)", ...load.slice(0, 30).map(line), ""); }
  if (scroll.length) { L.push("### Entradas al hacer scroll (se disparan al entrar en pantalla)", ...scroll.slice(0, 60).map(line)); if (scroll.length > 60) L.push(`- … ${scroll.length - 60} más en spec.json`); L.push(""); }
  if (mo.scrubs?.length) {
    L.push("### Ligado a la posición de scroll (scrub / parallax)");
    for (const s of mo.scrubs.slice(0, 40)) L.push(`- [sec ${s.section + 1}] \`${s.desc}\` — ${s.props.map((p) => `${p.prop} ${p.from} → ${p.to}${p.speed ? ` (velocidad ×${p.speed} respecto al scroll)` : ""}`).join("; ")} a lo largo de ~${s.scrollPx}px de scroll${s.horizontal ? " · MOVIMIENTO HORIZONTAL" : ""}`);
    L.push("");
  }
  if (mo.pins?.length) { L.push("### Pins (elementos clavados)"); for (const p of mo.pins) L.push(`- [sec ${p.section + 1}] \`${p.desc}\` (${p.size[0]}×${p.size[1]}px) queda fijo durante ${p.scrollPx}px de scroll (scrollY ${p.fromY} → ${p.toY})`); L.push(""); }
  if (mo.loops?.length || mo.cssAnimations?.length) {
    L.push("### Bucles continuos");
    for (const a of (mo.cssAnimations || []).slice(0, 20)) L.push(`- @keyframes \`${a.name}\`: ${a.duration}ms ${a.easing}, iteraciones ${a.iterations}, dirección ${a.direction} (${a.count} elemento(s))`);
    for (const l of (mo.loops || []).slice(0, 14)) L.push(`- [sec ${l.section + 1}] \`${l.desc}\` anima ${l.props.join(" + ") || "transform"} sin parar`);
    L.push("");
  }
  if (mo.fixed?.length) { L.push("### Elementos fijos en pantalla"); for (const f of mo.fixed) L.push(`- \`${f.desc}\` (${f.size[0]}×${f.size[1]}px, top ${f.top}px)`); L.push(""); }
  return L.join("\n");
}

function hoverDetail(d) {
  const h = d.hover;
  if (!h?.targets?.length) return "No se midieron efectos hover.";
  const L = [];
  for (const t of h.targets) {
    if (!t.changes.length) { L.push(`- ${t.kind} \`${t.desc}\`: sin efecto`); continue; }
    L.push(`- ${t.kind} \`${t.desc}\`: ${t.changes.map((c) => `${c.prop}: ${c.from} → ${c.to}`).join("; ")} · ${t.duration}ms ${t.easing}`);
  }
  if (h.customCursor) L.push(`- Cursor personalizado: \`${h.customCursor.desc}\`, ${h.customCursor.size}px, blend ${h.customCursor.blend}`);
  return L.join("\n");
}

function effectsLine(e = {}) {
  const names = { backdropFilter: "backdrop-filter", blendMode: "mix-blend-mode", clipPath: "clip-path", mask: "máscaras", filter: "filter", gradientBg: "fondos degradados",
    gradientText: "texto degradado", textStroke: "texto con contorno", shadow: "sombras", sticky: "sticky", video: "vídeo", canvas: "canvas/WebGL", svg: "SVG inline" };
  const used = Object.entries(names).filter(([k]) => e[k] > 0).map(([k, n]) => `${n} ×${e[k]}`);
  if (e.splitText >= 8) used.push(`texto dividido en letras/palabras ×${e.splitText}`);
  if (e.grainOverlay) used.push("capa de grano a pantalla completa");
  if (e.cursorNone) used.push("cursor nativo oculto");
  return used.join(" · ") || "ninguno destacable";
}

function clientBriefBlock(brief) {
  if (!brief) return "";
  const L = [];
  const meta = [];
  if (brief.brandName) meta.push(`- Marca: ${brief.brandName}`);
  if (brief.audience) meta.push(`- Audiencia: ${brief.audience}`);
  if (brief.tone) meta.push(`- Tono: ${brief.tone}`);
  if (Array.isArray(brief.sections) && brief.sections.length) {
    meta.push("- Secciones que pide el cliente (encájalas en los roles de la referencia):");
    for (const s of brief.sections) meta.push(`  - ${s.name || "Sección"}${s.copy ? `: ${s.copy}` : ""}`);
  }
  const notes = String(brief.extra || brief.extraBrief || "").trim();
  if (meta.length || notes) {
    L.push("## Notas del cliente", "", ...meta);
    if (notes) L.push(meta.length ? "" : null, notes);
    L.push("");
  }
  const doc = String(brief.document || "").trim();
  if (doc) {
    L.push(`## Información del negocio${brief.documentName ? ` (extraída de «${brief.documentName}»)` : ""}`, "");
    L.push("Usa este documento SOLO como fuente del contenido: nombre, servicios, textos, datos de contacto, tono. Si menciona colores, tipografías, estilos o estructura de página, ignóralo: el diseño lo dicta la referencia medida. Si falta contenido para alguna sección, redáctalo coherente con el negocio; si sobra, resume para que ocupe el espacio medido.", "");
    L.push("<documento_del_negocio>", doc, "</documento_del_negocio>", "");
  }
  return L.filter((x) => x !== null).join("\n");
}

export function composeKitPrompt({ fingerprint, niche, url, clientBrief = null, hasLocalAssets = false, verificationEnv = null }) {
  // Entorno de verificación (punto REA 3): objetivos y checks legibles por
  // máquina. Si no se pasa preconstruido, se deriva de la huella.
  const verification = verificationEnv || buildVerificationEnv({ fingerprint, url, niche });
  const d = fingerprint.viewports.desktop || Object.values(fingerprint.viewports)[0];
  const m = fingerprint.viewports.mobile || null;
  const libs = Object.entries(d.libs || {}).filter(([, v]) => v).map(([k]) => k);
  const stack = [];
  if (libs.includes("gsap") || d.motion?.scrubs?.length || d.motion?.pins?.length) stack.push("GSAP + ScrollTrigger para scrub, pins y timelines");
  if (d.effects?.smoothScroll) stack.push("Lenis para el scroll suavizado (la referencia lo usa)");
  if (libs.includes("three")) stack.push("Three.js / WebGL para los canvas 3D (recrea la intención visual; si `verification.json`/`spec.json` traen GLSL recuperado de WASM, úsalo como referencia de uniforms/efecto)");
  else if (d.effects?.canvas) stack.push("Canvas HTML5 2D (o WebGL ligero) para el lienzo interactivo detectado");
  if (!stack.length) stack.push("CSS + IntersectionObserver bastan: la referencia no usa librerías de animación");
  const colors = d.color || {};
  const L = [];
  const src = d.type?.sources;
  L.push(`# Encargo: sitio para «${niche}» con el sistema visual de ${url}`, "");
  L.push("Eres un desarrollador front-end sénior especializado en sitios de nivel Awwwards. Vas a construir un sitio NUEVO para el nicho indicado que reproduzca el sistema visual y de movimiento de la referencia: mismas proporciones, ritmo, tipografía, color, animaciones, scroll y hovers. Todos los valores de este documento fueron MEDIDOS en un navegador real; no los sustituyas por valores «parecidos».", "");
  L.push("## Reglas", "");
  L.push(hasLocalAssets
    ? "1. **Fuente de verdad:** `spec.json` (medidas exactas), `verification.json` (objetivos y checks de aceptación), `screenshots/` (una captura por sección, escritorio y móvil) y `assets/` (fuentes/recursos descargados localmente como referencia técnica). Este documento es su resumen legible; si no tienes acceso a los archivos, trabaja solo con él."
    : "1. **Fuente de verdad:** `spec.json` (medidas exactas), `verification.json` (objetivos y checks de aceptación) y `screenshots/` (una captura por sección, escritorio y móvil). Este documento es su resumen legible; si no tienes acceso a los archivos, trabaja solo con él.");
  L.push("2. **Qué se conserva (intocable):** estructura y orden de secciones, alturas, el plano de cada sección (posición y tamaño de cada elemento), escala tipográfica, paleta, radios, efectos, cada animación (propiedades, duración, retardo, easing), comportamiento de scroll (pins, parallax, horizontal) y hovers.");
  L.push("   **El nicho no cambia el diseño.** No adaptes colores, tipografías, formas, espaciados ni animaciones al sector, a la marca del cliente ni a lo que «pegaría» con el negocio: es el contenido el que se adapta al diseño medido, nunca al revés. Ante la duda entre el nicho y una medida, gana la medida.");
  L.push(`3. **Qué se sustituye:** todo el texto, imágenes, logos y nombres. Escribe contenido original para «${niche}» que ocupe aproximadamente el mismo espacio (mismo número de líneas en titulares, misma cantidad de tarjetas/elementos). No copies copy ni assets de la referencia.`);
  L.push("   **Imágenes:** no inventes URLs externas (p. ej. Unsplash/hotlink suelen estar rotas o bloqueadas). Usa SIEMPRE una de estas fuentes funcionales, con las dimensiones del plano: (a) `https://picsum.photos/seed/<único>/<ancho>/<alto>` para fotografías reales; (b) un `<svg>` inline autocontenido para iconos, logotipos y gráficos (usar `currentColor`, `stroke`, `viewBox`); (c) si necesitas un color de fondo solo, usa un `div` con el color medido. Para cada `<img>` setea `width`/`height` (evita CLS), `loading=\"lazy\"`, `decoding=\"async\"`, y respeta `object-fit`/`object-position` del plano.");
  L.push("4. **Fuentes:** carga las mismas familias que la referencia cuando sean de uso libre (ver «Tipografía»). Solo si la familia exacta no lo es, elige la alternativa libre más parecida de la misma clasificación (serif/sans/mono) y ajusta tamaño y tracking para igualar la mancha.");
  L.push("5. **Responsive:** el diseño móvil (390px) está medido aparte; respeta sus valores, no los derives del escritorio.");
  L.push("6. Respeta `prefers-reduced-motion` y anima solo `transform`/`opacity`/`clip-path`; verifica que reveals y transiciones sigan siendo accesibles con movimiento reducido.");
  L.push("7. Evidencia primero: replica como observado solo lo medido. Distingue observaciones directas de inferencias DOM/CSS; si una interacción no cambió en la prueba, no inventes su comportamiento. No añadas motion complejo o 3D sin evidencia visual/técnica.");
  L.push("8. **Orden de trabajo:** (a) variables de color, tipografía y radios; (b) esqueleto de secciones con sus alturas y fondos; (c) cada sección siguiendo su plano, primero en escritorio y luego en móvil; (d) animaciones y scroll; (e) hovers. No añadas secciones, adornos ni efectos que no estén medidos aquí.", "");
  L.push("## Verificación (obligatoria)", "");
  L.push("El resultado se mide con la misma sonda que midió la referencia: publica el sitio y pega su URL en la pestaña «Medir» del panel de WebADN (o, con terminal, ejecuta el comando):", "", "```bash", "webadn compare --ref ./fingerprint.json --build http://localhost:5173", "```", "");
  L.push("Devuelve una puntuación 0-100 por dimensión y la lista de diferencias ordenada por impacto. **Objetivo: ≥ 85.** Corrige de arriba abajo, vuelve a medir y repite hasta alcanzarlo. Si trabajas en un chat sin terminal, entrega el código y pide al usuario que pegue el informe.", "");
  L.push(...verificationEnvLines(verification));
  const brief = clientBriefBlock(clientBrief);
  if (brief) L.push(brief);
  L.push("## Stack", "", ...stack.map((s) => `- ${s}`), `- Librerías detectadas en la referencia: ${libs.join(", ") || "ninguna conocida"}`, "");
  L.push("## Sistema de diseño", "");
  L.push(`- Fondo de página: ${fmt(colors.pageBg)}`);
  L.push(`- Fondos (por superficie): ${(colors.backgrounds || []).map((c) => `${c.value} ${Math.round(c.share * 100)}%`).join(" · ") || "—"}`);
  L.push(`- Texto: ${(colors.texts || []).map((c) => `${c.value} ${Math.round(c.share * 100)}%`).join(" · ") || "—"}`);
  L.push(`- Acento: ${(colors.accents || []).map((c) => c.value).join(" · ") || "ninguno (paleta neutra)"}`);
  L.push(`- Radios más usados: ${(d.effects?.radii || []).map((r) => `${r.radius === "pill" ? "píldora" : r.radius + "px"} ×${r.count}`).join(" · ") || "esquinas rectas"}`);
  L.push(`- Efectos: ${effectsLine(d.effects)}`);
  L.push(`- Transiciones CSS habituales: ${(d.motion?.tokens || []).slice(0, 6).map((t) => `${t.duration}ms ${t.easing} (×${t.count})`).join(" · ") || "—"}`);
  L.push(`- Scroll: ${d.effects?.smoothScroll ? "suavizado por librería" : d.effects?.cssSmoothScroll ? "scroll-behavior: smooth" : "nativo"}`, "");
  L.push("### Tipografía", "", typeTable(d, m), "");
  if (src?.loaded?.length || src?.links?.length) {
    L.push(`Fuentes web que carga la referencia${src.provider ? ` (${src.provider})` : ""}: ${src.loaded.map((f) => `${f.family} [${f.weights.join(", ")}${f.italic ? ", itálica" : ""}]`).join(" · ") || "ver enlaces"}.`);
    for (const h of src.links || []) L.push(`- ${h}`);
    L.push("");
  }
  if (src?.notLoaded?.length) {
    L.push(`Familias declaradas pero NO cargadas por el navegador (la referencia puede estar cayendo a un fallback sin que se note en su CSS; no asumas que la familia nominal es la que se ve): ${src.notLoaded.map((f) => `${f.family} [${f.statuses.join(", ")}]`).join(" · ")}.`, "");
  }
  // Roles cuya familia no figura entre las cargadas medidas: avisar para
  // que el build la cargue de verdad (solo con el conjunto cargado conocido).
  if (src?.loaded?.length) {
    const loadedSet = new Set(src.loaded.map((f) => String(f.family).toLowerCase()));
    const GENERIC = new Set(["serif", "sans-serif", "monospace", "cursive", "fantasy", "system-ui", "-apple-system"]);
    for (const [role, r] of Object.entries(d.type?.roles || {})) {
      const fam = String(r?.family || "").replace(/^["']|["']$/g, "").split(",")[0].trim();
      if (!fam || GENERIC.has(fam.toLowerCase()) || loadedSet.has(fam.toLowerCase())) continue;
      L.push(`- Ojo tipográfico: el rol ${role} usa «${fam}», que no figura entre las fuentes cargadas medidas; carga esa familia exacta en el build o la mancha tipográfica diferirá de la referencia.`);
    }
  }
  // Tipografía fluida (clamp/vw/rem) para responsive total.
  const fluidRules = d.type?.fluidScale?.rules || d.fluidScale?.rules || [];
  if (fluidRules.length) {
    L.push("### Tipografía fluida (replicar exactamente para responsive)");
    for (const r of fluidRules.slice(0, 20)) {
      L.push(`- \`${r.selector}\` → font-size: ${r.fluid}`);
    }
    L.push("");
  }
  if (d.type?.display) {
    const display = d.type.display;
    const mobileDisplay = m?.type?.display;
    L.push(`Texto display de mayor impacto (“${display.sample || "sin muestra"}”): ${display.size}px ${display.family}, peso ${display.weight}, line-height ${display.lineHeight}, tracking ${display.letterSpacing}em${display.transform ? `, transform ${display.transform}` : ""}${display.italic ? ", itálica" : ""}${mobileDisplay ? ` (móvil: ${mobileDisplay.size}px ${mobileDisplay.family}, peso ${mobileDisplay.weight}, line-height ${mobileDisplay.lineHeight}, tracking ${mobileDisplay.letterSpacing}em)` : ""}.`, "");
  }
  L.push(`## Secciones (${d.sections.length}) — página de ${d.page.heightVh} alturas de pantalla${m ? ` en escritorio, ${m.page.heightVh} en móvil` : ""}`, "");
  // Alineación móvil robusta: si el número de secciones coincide, emparejar por
  // índice; si no (mobile esconde/divide/colapsa una sección), emparejar por
  // posición de scroll (top más cercano) para NO borrar el plano/alturas/capturas
  // móviles completos. Antes se nulaban todos cuando m.sections.length !=
  // d.sections.length, perdiendo toda la guía de mobile.
  const mobileByTop = m?.sections?.length
    ? m.sections
    : [];
  d.sections.forEach((s, i) => {
    let ms = null;
    if (mobileByTop.length) {
      if (mobileByTop.length === d.sections.length) {
        ms = mobileByTop[i] || null;
      } else {
        // Buscar la sección móvil con el top más cercano al de la sección desktop.
        const targetTop = s.top ?? 0;
        let best = null;
        let bestDist = Infinity;
        for (const cand of mobileByTop) {
          const dist = Math.abs((cand.top ?? 0) - targetTop);
          if (dist < bestDist) { bestDist = dist; best = cand; }
        }
        ms = best || null;
      }
    }
    L.push(sectionBlock(s, ms), "");
  });
  // Elementos fijos/sticky: nav, header y footer fijo (antes excluidos del plano).
  if (d.fixedElements?.length) {
    L.push("## Elementos fijos / sticky (replicar el nav fijo y su menú)", "");
    for (const f of d.fixedElements) {
      const bits = [`\`${f.desc}\` (${f.tag}, ${f.position})`, `posición ${f.x},${f.y} · ${f.w}×${f.h}px`];
      if (f.bg) bits.push(`fondo ${f.bg}${f.bgImage ? ` ${f.bgImage === "gradient" ? "degradado" : "imagen"}` : ""}`);
      if (f.backdrop) bits.push(`backdrop ${f.backdrop}`);
      if (f.text) bits.push(`texto "${f.text.slice(0, 40)}"`);
      if (f.links?.length) bits.push(`enlaces: ${f.links.map((l) => l.text).join(", ")}`);
      L.push(`- ${bits.join(" · ")}`);
    }
    L.push("");
  }
  // Contrato de interacciones: functionality que el build debe reproducir.
  if (d.interactionContract?.components?.length) {
    L.push("## Interacciones funcionales (replicar al 100%)", "");
    for (const c of d.interactionContract.components) {
      const head = `- **${c.type}** \`${c.selector}\``;
      const extras = [];
      if (c.itemCount) extras.push(`${c.itemCount} item(s)`);
      if (c.tabCount) extras.push(`${c.tabCount} tab(s)`);
      if (c.fieldCount) extras.push(`${c.fieldCount} campo(s)`);
      if (c.submit) extras.push(`submit "${c.submit}"`);
      if (c.triggerText) extras.push(`gatillo "${c.triggerText}"`);
      if (c.count) extras.push(`${c.count} enlace(s)`);
      L.push(`${head}${extras.length ? ` (${extras.join(", ")})` : ""}`);
      if (c.note) L.push(`  - ${c.note}`);
      const observation = c.observation;
      if (observation) {
        L.push(`  - Evidencia: ${observation.status === "observed-change" ? "cambio observado al activar el control" : observation.status === "no-change-observed" ? "no se observó cambio (no asumir comportamiento)" : "la prueba no pudo confirmar el cambio"}${observation.trigger ? `; control: “${observation.trigger}”` : ""}.`);
        if (observation.before && observation.after) L.push(`  - Estado medido antes/después: ${JSON.stringify(observation.before)} → ${JSON.stringify(observation.after)}`);
      } else {
        L.push(`  - Evidencia: detección por DOM (${c.evidence || "no verificada"}); implementar solo comportamiento respaldado por la referencia visual o prueba directa.`);
      }
      if (c.shots?.before || c.shots?.after) L.push(`  - Capturas de estado: antes ${c.shots.before || "—"} · después ${c.shots.after || "—"} (en screenshots/; calca ambos estados desde ahí).`);
    }
    L.push("");
  }
  L.push("## Movimiento en detalle (escritorio)", "", motionDetail(d));
  if (m) {
    const ms = m.motion?.summary || {};
    L.push(`En móvil se midieron ${ms.reveals || 0} entradas, ${ms.scrubs || 0} elementos ligados al scroll, ${ms.pins || 0} pin(s) y ${ms.loops || 0} bucle(s): mantén el movimiento también en móvil en esa proporción.`, "");
  }
  L.push("## Hover (escritorio)", "", hoverDetail(d), "");
  // Pantallas de carga / intro medidas durante la navegación (loadingScreens).
  if (d.loadingScreens?.length) {
    L.push("## Pantallas de carga / intro (replicar la animación tal cual)", "");
    L.push("La referencia no muestra el contenido de inmediato: primero aparece una pantalla de carga. Reprodúcela con el mismo elemento, el mismo texto/progreso, la misma duración visible y la misma animación, y ocúltala igual que la referencia (el contenido se revela al terminar el loader, no antes). Si la referencia capturó frames del loader, ábrelos desde `screenshots/` para calcar su aspecto:", "");
    for (const s of d.loadingScreens) {
      const bits = [`overlay \`${s.desc}\``, `visible ~${s.visibleFromMs}–${s.visibleUntilMs}ms (${s.durationMs}ms)`];
      if (s.background) bits.push(`fondo ${s.background}`);
      if (s.text) bits.push(`texto “${s.text}”`);
      if (s.progress) bits.push(`progreso 0→${s.progress.max}% (valores medidos: ${s.progress.values.join(", ")})`);
      if (s.shots?.length) bits.push(`capturas: ${s.shots.join(", ")}`);
      L.push(`- ${bits.join(" · ")}`);
      for (const a of s.animations || []) {
        const abits = [];
        if (a.durationMs) abits.push(`${a.durationMs}ms`);
        if (a.easing) abits.push(a.easing);
        if (a.delayMs) abits.push(`delay ${a.delayMs}ms`);
        if (a.iterations && a.iterations !== 1) abits.push(a.iterations === Infinity || a.iterations === "Infinity" ? "bucle infinito" : `${a.iterations} iteraciones`);
        if (a.target && a.target !== "self") abits.push(`en \`${a.target}\``);
        L.push(`  - Animación \`${a.name}\`${abits.length ? `: ${abits.join(" · ")}` : ""}`);
      }
    }
    L.push("Con `prefers-reduced-motion` el loader no debe bloquear: acorta u omite la animación pero mantén la salida hacia el contenido.", "");
  }
  // Escena WebGL/Juego: GLSL real compilado + frames del canvas + assets.
  // El audio va en su propio inventario aunque no haya escena 3D.
  const netEndpoints = fingerprint.network?.endpoints || d.network?.endpoints || [];
  const audioAssets = netEndpoints.filter((e) => /\.(mp3|ogg|wav|m4a|aac|flac)([?#]|$)/i.test(e.endpoint || "")).slice(0, 20);
  const isScene = !!(d.glCapture || d.canvasFrames?.length);
  if (isScene || audioAssets.length) {
    L.push(isScene ? "## WebGL / juego 3D (recrea la escena, no la foto)" : "## Audio del sitio", "");
    const gl = d.glCapture;
    if (gl) {
      const bits = [];
      if (gl.renderer) bits.push(`renderer: ${gl.renderer}`);
      bits.push(`${gl.contexts} contexto(s) WebGL`);
      if (gl.extensions?.length) bits.push(`${gl.extensions.length} extensiones`);
      L.push(`- ${bits.join(" · ")}.`);
      if (gl.shaders?.length) {
        L.push(`- Se capturaron los shaders que la referencia compiló de verdad: **${gl.programCount} programa(s)** enlazados desde **${gl.shaders.length} fuente(s) GLSL única(s)**. Las fuentes completas van en \`spec.json\` → \`glCapture.shaders\` (vertex/fragment) con el emparejamiento en \`glCapture.programs\`: reutiliza ese GLSL tal cual (o su equivalente directo en tu motor) para obtener los mismos materiales, iluminación y efectos.${gl.truncated ? " (La captura se truncó por tamaño: están las primeras fuentes; el resto sigue el mismo patrón.)" : ""}`);
      }
    }
    if (d.canvasFrames?.length) {
      const frames = d.canvasFrames.map((f) => f.diffFromPrev === null || f.diffFromPrev === undefined ? f.file : `${f.file} (similitud con el anterior: ${f.diffFromPrev})`);
      L.push(`- Secuencia temporal del canvas en \`screenshots/\` (frames cada ~800ms, con su similitud mutua): ${frames.join(", ")}. Estudia qué se mueve entre frames (agua, personaje, cámara, partículas) y reproduce ese movimiento idle; una similitud de 1 sería escena quieta.`);
    }
    const worldAssets = netEndpoints.filter((e) => /\.(glb|gltf|fbx|obj|stl|png|jpe?g|webp)([?#]|$)/i.test(e.endpoint || "")).slice(0, 24);
    if (worldAssets.length && isScene) {
      L.push(`- Assets que la referencia carga para el mundo (modelos/texturas; recrea equivalentes, no copies los archivos): ${worldAssets.map((e) => `\`${e.endpoint}\` ×${e.count}`).join(", ")}.`);
    }
    if (audioAssets.length) {
      L.push(`- Audio que la referencia carga (música/efectos; recrea equivalentes con el mismo papel en la experiencia, no copies los archivos): ${audioAssets.map((e) => `\`${e.endpoint}\` ×${e.count}`).join(", ")}.`);
    }
    if (isScene) L.push("La lógica de juego (movimiento, colisiones, diálogos) no es medible desde el DOM: reconstrúyela solo en la medida que las capturas y el comportamiento visible la evidencien, sin inventar sistemas completos no observados.", "");
  }
  // Vídeo en página: frames al inicio/mitad/fin medidos con seek.
  if (d.videoFrames?.length) {
    L.push("## Vídeo en página", "");
    for (const v of d.videoFrames) {
      L.push(`- Vídeo #${v.index + 1} (${v.durationSec}s${v.muted ? ", silenciado" : ""}): frames en \`screenshots/\` — ${v.frames.map((f) => `${f.file} @${f.atSec}s`).join(" · ")}. Estudia la progresión entre frames (color, movimiento, texto) y repródela; el frame central no es un póster, es un momento real del vídeo.`);
    }
    L.push("");
  }
  L.push("## Criterios de aceptación", "");
  L.push("- `webadn compare` ≥ 85 global y ninguna dimensión por debajo de 70.");
  L.push("- Sin scroll horizontal accidental en 390px.");
  L.push(`- Ningún texto, imagen ni marca de la referencia: todo el contenido es original de «${niche}».`);
  if (fingerprint.errors?.length || fingerprint.warnings?.length) {
    L.push("", "## Avisos de la medición", "");
    for (const e of fingerprint.errors || []) L.push(`- ${e.viewport}: ${e.message}`);
    for (const w of fingerprint.warnings || []) L.push(`- ${w.viewport}: ${w.message}`);
  }
  return L.join("\n") + "\n";
}

export async function writeKit({ runPath, fingerprint, niche, url, clientBrief = null, legacyBrief = null, verificationExtras = null }) {
  const kitPath = join(runPath, KIT_DIR);
  await mkdir(kitPath, { recursive: true });
  // Comprobar primero si hay assets descargados para que la Regla 1 sea fiel.
  let hasLocalAssets = false;
  try {
    const assetsSrc = join(runPath, "assets");
    for (const dir of ["images", "fonts"]) {
      try {
        const files = await readdir(join(assetsSrc, dir));
        if (files.length) {
          hasLocalAssets = true;
          await mkdir(join(kitPath, "assets", dir), { recursive: true });
          await Promise.all(files.map((f) => copyFile(join(assetsSrc, dir, f), join(kitPath, "assets", dir, f))));
        }
      } catch { /* sin esa subcarpeta */ }
    }
  } catch { /* sin assets descargados */ }
  const verificationEnv = buildVerificationEnv({
    fingerprint,
    url,
    niche,
    network: verificationExtras?.network || fingerprint.network || null,
    wasmModules: verificationExtras?.wasmModules || fingerprint.wasmModules || null
  });
  const prompt = composeKitPrompt({ fingerprint, niche, url, clientBrief, hasLocalAssets, verificationEnv });
  const spec = toSpec(fingerprint, { niche, generator: "WebADN" });
  // Test ejecutable de Playwright derivado del contrato de interacciones
  // medido (Fase C): viaja en kit/tests/ para que el build se autoverifique.
  const contractComponents = fingerprint.viewports?.desktop?.interactionContract?.components || [];
  const contractTest = contractComponents.length ? generateInteractionContractTest(contractComponents) : null;
  const contractTestPath = contractTest ? join(kitPath, "tests", "interaction-contract.spec.js") : null;
  // Los extras REA (red/WASM) viajan en verification.json, no en spec.json:
  // spec.json sigue siendo solo la huella medida por la sonda de compare.
  await Promise.all([
    writeFile(join(kitPath, "PROMPT.md"), prompt),
    writeFile(join(kitPath, "spec.json"), JSON.stringify(spec, null, 1)),
    writeFile(join(kitPath, "fingerprint.json"), JSON.stringify(fingerprint)),
    writeFile(join(kitPath, "verification.json"), JSON.stringify(verificationEnv, null, 1)),
    legacyBrief ? mkdir(join(kitPath, "extras"), { recursive: true }).then(() => writeFile(join(kitPath, "extras", "brief.md"), legacyBrief)) : null,
    contractTest ? mkdir(join(kitPath, "tests"), { recursive: true }).then(() => writeFile(contractTestPath, contractTest)) : null,
  ]);
  // El kit es autocontenido: copia las capturas de referencia junto al prompt.
  try {
    const src = join(runPath, "screenshots");
    const shots = (await readdir(src)).filter((f) => f.startsWith(REF_SHOT_PREFIX) && f.endsWith(".png"));
    if (shots.length) {
      await mkdir(join(kitPath, "screenshots"), { recursive: true });
      await Promise.all(shots.map((f) => copyFile(join(src, f), join(kitPath, "screenshots", f))));
    }
  } catch { /* sin capturas */ }
  return { kitPath, prompt, promptPath: join(kitPath, "PROMPT.md"), verificationEnv, verificationPath: join(kitPath, "verification.json"), contractTestPath };
}

/** Genera el .zip del kit al vuelo (incluye las capturas de referencia del run). */
export async function zipKit(runPath) {
  const kitPath = join(runPath, KIT_DIR);
  const files = [];
  const add = async (rel, abs) => { try { files.push({ name: `webadn-kit/${rel}`, data: await readFile(abs) }); } catch { /* opcional */ } };
  for (const f of ["PROMPT.md", "spec.json", "fingerprint.json", "verification.json"]) await add(f, join(kitPath, f));
  await add("extras/brief.md", join(kitPath, "extras", "brief.md"));
  let shots = [];
  let shotsDir = join(kitPath, "screenshots");
  try { shots = await readdir(shotsDir); } catch { shotsDir = join(runPath, "screenshots"); try { shots = await readdir(shotsDir); } catch { /* sin capturas */ } }
  shots = shots.filter((f) => f.startsWith(REF_SHOT_PREFIX) && f.endsWith(".png"));
  for (const f of shots.sort()) await add(`screenshots/${f}`, join(shotsDir, f));
  // Assets descargados (imágenes/fuentes locales) en el zip.
  let assetsDir = join(kitPath, "assets");
  let hasAssets = false;
  try { hasAssets = (await readdir(assetsDir)).length > 0; } catch { assetsDir = join(runPath, "assets"); try { hasAssets = (await readdir(assetsDir)).length > 0; } catch { /* sin assets */ } }
  if (hasAssets) {
    for (const dir of ["images", "fonts"]) {
      const d = join(assetsDir, dir);
      try {
        for (const f of (await readdir(d))) await add(`assets/${dir}/${f}`, join(d, f));
      } catch { /* sin esa subcarpeta */ }
    }
  }
  if (!files.some((f) => f.name.endsWith("PROMPT.md"))) throw new Error("Este run no tiene kit (se generó en modo demo o con una versión anterior).");
  return createZip(files);
}
