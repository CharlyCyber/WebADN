// WebADN — dashboard. Tres pasos: Extraer → Kit → Medir.

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const safeColor = (c) => (/^#[0-9a-f]{3,8}$/i.test(String(c)) ? c : "transparent");
const num0 = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const shotUrl = (run, file) => `/api/screenshots?run=${encodeURIComponent(run)}&file=${encodeURIComponent(file)}`;
const hostOf = (url) => { try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return String(url || ""); } };
const vpName = (n) => ({ desktop: "escritorio", mobile: "móvil", "desktop+mobile": "escritorio y móvil" }[n] || String(n || ""));
const fmtDate = (iso) => { const d = new Date(iso); return isNaN(d) ? "" : d.toLocaleDateString(undefined, { day: "numeric", month: "short" }) + " · " + d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }); };

let kit = null;            // { run, url, niche, generatedAt, prompt, fingerprint }
let lastReport = null;     // { report, markdown }
let dimensionLabels = {};
let sectionViewport = "desktop";
let sectionIndex = 0;

// ---------- almacenamiento local ----------
// El servidor gratuito no tiene disco: los kits se guardan también en este dispositivo
// para poder seguir midiendo aunque el servidor se haya reiniciado.
const STORE_KEY = "webadn:kits";
const MAX_LOCAL = 4;
const readLocal = () => { try { return JSON.parse(localStorage.getItem(STORE_KEY)) || []; } catch { return []; } };
function saveLocal(entry) {
  let list = [entry, ...readLocal().filter((k) => k.run !== entry.run)].slice(0, MAX_LOCAL);
  while (list.length) {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(list)); return; } catch { list = list.slice(0, -1); }
  }
}

// ---------- utilidades de interfaz ----------
let toastTimer;
function toast(message) {
  const el = $("#toast");
  el.textContent = message;
  el.classList.add("is-on");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("is-on"), 2600);
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.cssText = "position:fixed;top:0;left:0;opacity:0";
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand("copy"); } finally { ta.remove(); }
  }
}

function downloadBlob(name, blob) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

function setView(name) {
  $$(".view").forEach((v) => v.classList.toggle("is-active", v.id === `view-${name}`));
  $$(".step").forEach((s) => s.classList.toggle("is-active", s.dataset.view === name));
  window.scrollTo({ top: 0 });
}
document.addEventListener("click", (event) => {
  const target = event.target.closest("[data-view]");
  if (target) setView(target.dataset.view);
});

/** POST con respuesta SSE: llama a onEvent(tipo, datos) por cada evento. */
async function postStream(path, body, onEvent) {
  const response = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (response.status === 401) { location.href = "/login"; throw new Error("Sesión caducada."); }
  if (!response.ok) {
    const err = await response.json().catch(() => ({}));
    throw new Error(err.error || `Error ${response.status}`);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let cut;
    while ((cut = buffer.indexOf("\n\n")) !== -1) {
      const block = buffer.slice(0, cut);
      buffer = buffer.slice(cut + 2);
      const type = (block.match(/^event: (.+)$/m) || [])[1];
      const raw = block.split("\n").filter((l) => l.startsWith("data: ")).map((l) => l.slice(6)).join("\n");
      if (type && raw) onEvent(type, JSON.parse(raw));
    }
  }
}

/** Barra de progreso que avanza sola y se acerca al final sin llegar. */
function progressUI(prefix) {
  const wrap = $(`#${prefix}Progress`), bar = $(`#${prefix}Bar`), status = $(`#${prefix}Status`), button = $(`#${prefix}Button`);
  let timer, pct = 0;
  return {
    start(message) {
      pct = 4; bar.style.width = "4%"; wrap.hidden = false; button.disabled = true; status.textContent = message;
      timer = setInterval(() => { pct += (92 - pct) * 0.035; bar.style.width = `${pct}%`; }, 1000);
    },
    say(message) { if (message) status.textContent = message; },
    stop(message = "") {
      clearInterval(timer); button.disabled = false; bar.style.width = "100%"; status.textContent = message;
      if (!message) wrap.hidden = true;
    },
  };
}

// ---------- 1 · Extraer ----------
const extractProgress = progressUI("extract");

// Negocio: o se escribe el nicho o se adjunta un PDF. En ambos casos solo alimenta
// el contenido del prompt; la medición de la referencia es la misma.
let bizMode = "niche";
let pdfDoc = null; // { name, text, pages }
const MAX_DOC_CHARS = 12000;

function setBizMode(mode) {
  bizMode = mode;
  $$("[data-biz]").forEach((b) => { const on = b.dataset.biz === mode; b.classList.toggle("is-active", on); b.setAttribute("aria-selected", String(on)); });
  $("#niche").hidden = mode !== "niche";
  $("#niche").required = mode === "niche";
  $("#pdfBox").hidden = mode !== "pdf";
}
$$("[data-biz]").forEach((b) => b.addEventListener("click", () => setBizMode(b.dataset.biz)));

async function readPdf(file) {
  const pdfjs = await import("/vendor/pdfjs/pdf.min.mjs");
  pdfjs.GlobalWorkerOptions.workerSrc = "/vendor/pdfjs/pdf.worker.min.mjs";
  const pdf = await pdfjs.getDocument({ data: await file.arrayBuffer(), isEvalSupported: false }).promise;
  const parts = [];
  let length = 0;
  const pages = Math.min(pdf.numPages, 40);
  for (let n = 1; n <= pages && length < MAX_DOC_CHARS; n++) {
    const content = await (await pdf.getPage(n)).getTextContent();
    let line = "";
    for (const item of content.items) {
      line += item.str;
      if (item.hasEOL) { parts.push(line.trim()); length += line.length + 1; line = ""; } else if (item.str && !item.str.endsWith(" ")) line += " ";
    }
    if (line.trim()) { parts.push(line.trim()); length += line.length + 1; }
    parts.push("");
  }
  await pdf.destroy();
  return { text: parts.join("\n").replace(/\n{3,}/g, "\n\n").trim().slice(0, MAX_DOC_CHARS), pages: pdf.numPages };
}

$("#pdfFile").addEventListener("change", async (event) => {
  const file = event.target.files?.[0];
  const status = $("#pdfStatus");
  pdfDoc = null;
  $("#pdfBox").classList.remove("is-ready", "is-error");
  if (!file) return;
  if (file.size > 25 * 1024 * 1024) { status.textContent = "El PDF pesa más de 25 MB. Usa uno más ligero."; $("#pdfBox").classList.add("is-error"); return; }
  status.textContent = "Leyendo el PDF…";
  try {
    const { text, pages } = await readPdf(file);
    if (text.replace(/\s/g, "").length < 40) {
      status.textContent = "Este PDF no tiene texto seleccionable (parece escaneado). Usa uno con texto o escribe el nicho.";
      $("#pdfBox").classList.add("is-error");
      return;
    }
    pdfDoc = { name: file.name, text, pages };
    status.textContent = `${file.name} · ${pages} página${pages === 1 ? "" : "s"} · ${text.length.toLocaleString()} caracteres leídos${text.length >= MAX_DOC_CHARS ? " (recortado al máximo)" : ""}`;
    $("#pdfBox").classList.add("is-ready");
  } catch (error) {
    status.textContent = `No se pudo leer el PDF: ${error.message || "archivo no válido"}`;
    $("#pdfBox").classList.add("is-error");
  }
});

$("#extractForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const data = new FormData(event.currentTarget);
  if (bizMode === "pdf" && !pdfDoc) {
    $("#pdfStatus").textContent = "Elige primero un PDF con texto, o cambia a «Escribir nicho».";
    $("#pdfBox").classList.add("is-error");
    return;
  }
  const business = bizMode === "pdf" ? { document: pdfDoc.text, documentName: pdfDoc.name } : { niche: data.get("niche") };
  extractProgress.start("Despertando el navegador de medición…");
  document.body.classList.add("is-working");
  let result = null;
  try {
    await postStream("/api/extract", {
      url: data.get("url"), ...business, notes: data.get("notes") || "",
      preset: data.get("preset") || "standard",
      force: data.get("force") === "on", ignoreRobots: data.get("ignoreRobots") === "on",
    }, (type, payload) => {
      if (type === "progress") extractProgress.say(payload.message);
      if (type === "error") throw new Error(payload.message);
      if (type === "result") result = payload;
    });
    if (!result) throw new Error("El servidor cortó la conexión (puede haberse quedado sin memoria). Inténtalo de nuevo.");
    extractProgress.stop();
    useKit(result, { save: true });
    setView("kit");
  } catch (error) {
    extractProgress.stop(`No se pudo extraer: ${error.message}`);
    // Si el bloqueo es robots.txt, enseñar la salida: abrir Opciones y
    // resaltar el checkbox de ignorarlo (el error ya trae la regla exacta).
    if (/robots/i.test(error.message || "")) {
      const details = $("#extractForm details.more");
      if (details) details.open = true;
      const check = $('input[name="ignoreRobots"]');
      const label = check?.closest(".check");
      if (label) {
        label.classList.add("needs-attention");
        label.scrollIntoView({ block: "center", behavior: "smooth" });
        check.addEventListener("change", () => label.classList.remove("needs-attention"), { once: true });
      }
    }
  } finally {
    document.body.classList.remove("is-working");
  }
});

async function loadRecents() {
  let server = [];
  try {
    const res = await fetch("/api/runs");
    if (res.ok) server = await res.json();
  } catch { /* sin conexión: solo los locales */ }
  const local = readLocal();
  const byRun = new Map();
  for (const k of local) byRun.set(k.run, { run: k.run, url: k.url, niche: k.niche, date: k.generatedAt, local: true });
  for (const r of server) if (!byRun.has(r.path)) byRun.set(r.path, { run: r.path, url: r.url, niche: r.niche, date: r.date });
  const items = [...byRun.values()].sort((a, b) => String(b.date).localeCompare(String(a.date))).slice(0, 8);
  $("#recentSheet").hidden = items.length === 0;
  $("#recentList").innerHTML = items.map((it) => `
    <li><button class="row" type="button" data-run="${esc(it.run)}">
      <span><b>${esc(hostOf(it.url))}</b><small>${esc(it.niche || "")}</small></span>
      <span class="tag">${esc(fmtDate(it.date))}</span>
    </button></li>`).join("");
}

$("#recentList").addEventListener("click", async (event) => {
  const row = event.target.closest("[data-run]");
  if (!row) return;
  const run = row.dataset.run;
  let entry = readLocal().find((k) => k.run === run);
  if (!entry) {
    try {
      const res = await fetch(`/api/run?run=${encodeURIComponent(run)}`);
      if (!res.ok) throw new Error();
      entry = await res.json();
    } catch {
      toast("Ese kit ya no está en el servidor");
      return;
    }
  }
  useKit(entry, { save: true });
  setView("kit");
});

// ---------- 2 · Kit ----------
function useKit(entry, { save = false } = {}) {
  kit = entry;
  lastReport = null;
  sectionIndex = 0;
  sectionViewport = "desktop";
  if (save) saveLocal(entry);
  renderKit();
  $("#report").innerHTML = "";
  loadRecents();
}

function renderKit() {
  const has = Boolean(kit);
  $("#kitEmpty").hidden = has;
  $("#kitBody").hidden = !has;
  $("#kitActions").hidden = !has;
  $("#measureEmpty").hidden = has;
  $("#measureBody").hidden = !has;
  if (!has) { $("#kitTitle").textContent = "Kit"; return; }

  const fp = kit.fingerprint || {};
  const d = fp.viewports?.desktop || Object.values(fp.viewports || {})[0] || {};
  const m = d.motion?.summary || {};
  const roles = d.type?.roles || {};
  const fonts = [...new Set(Object.values(roles).map((r) => r.family).filter(Boolean))];
  const colors = [d.color?.pageBg, ...(d.color?.texts || []).map((c) => c.value), ...(d.color?.accents || []).map((c) => c.value), ...(d.color?.backgrounds || []).map((c) => c.value)];
  const palette = [...new Set(colors.filter(Boolean))].slice(0, 6);
  const moves = num0(m.reveals) + num0(m.scrubs) + num0(m.pins) + num0(m.loops);

  $("#kitTitle").textContent = hostOf(kit.url);
  $("#kitLead").textContent = `Contenido para ${/documento adjunto/.test(kit.niche || "") ? "el negocio de tu PDF" : `«${kit.niche}»`}; el diseño es el medido en la referencia. Copia el prompt, pégalo en tu IA y, cuando tengas el sitio publicado, mídelo.`;
  $("#kitStats").innerHTML = `
    <div class="stat"><span>Secciones</span><strong>${(d.sections || []).length}</strong><em>${Object.keys(fp.viewports || {}).length === 2 ? "escritorio y móvil" : esc(Object.keys(fp.viewports || {}).join(", "))}</em></div>
    <div class="stat"><span>Animaciones</span><strong>${esc(moves)}</strong><em>${esc(num0(m.reveals))} entradas · ${esc(num0(m.scrubs) + num0(m.pins))} de scroll · ${esc(num0(m.loops))} bucles</em></div>
    <div class="stat"><span>Ritmo</span><strong>${m.revealDuration ? `${Math.round(m.revealDuration)}<small>ms</small>` : "—"}</strong><em>${esc(m.easing || "sin entradas medidas")}</em></div>
    <div class="stat"><span>Paleta y fuentes</span><div class="swatches">${palette.map((c) => `<i style="background:${safeColor(c)}" title="${esc(c)}"></i>`).join("")}</div><em>${esc(fonts.slice(0, 3).join(" · ") || "—")}</em></div>`;
  $("#promptText").textContent = kit.prompt || "";
  renderSections();
}

function renderSections() {
  const fp = kit.fingerprint || {};
  const names = Object.keys(fp.viewports || {});
  if (!names.includes(sectionViewport)) sectionViewport = names[0];
  const sections = fp.viewports?.[sectionViewport]?.sections || [];
  sectionIndex = Math.min(sectionIndex, Math.max(0, sections.length - 1));
  const list = $("#sectionList");
  list.classList.add("is-scroller");
  list.innerHTML = sections.map((s, i) => `
    <li><button class="row ${i === sectionIndex ? "is-active" : ""}" type="button" data-section="${i}">
      <span><b>#${i + 1} ${esc(s.role || "sección")}</b><small>${esc(s.headings?.[0]?.text || s.desc || "")}</small></span>
      <span class="tag">${s.hVh ? `${esc(s.hVh)}× pantalla` : ""}</span>
    </button></li>`).join("");

  const s = sections[sectionIndex];
  const detail = $("#sectionDetail");
  if (!s) { detail.innerHTML = `<p>Sin secciones medidas.</p>`; return; }
  detail.innerHTML = `
    ${names.length > 1 ? `<div class="seg">${names.map((n) => `<button type="button" data-viewport="${esc(n)}" class="${n === sectionViewport ? "is-active" : ""}">${n === "desktop" ? "Escritorio" : n === "mobile" ? "Móvil" : esc(n)}</button>`).join("")}</div>` : ""}
    <h3>#${sectionIndex + 1} ${esc(s.role || "sección")}</h3>
    <p>${esc(s.desc || "")}</p>
    ${s.shot ? `<img class="shot" alt="Captura de la sección ${sectionIndex + 1}" src="${shotUrl(kit.run, s.shot)}" />` : ""}
    <div class="facts">
      <div class="fact"><span>Altura</span><b>${esc(s.hVh ?? "—")}× pantalla</b></div>
      <div class="fact"><span>Columnas</span><b>${esc(s.cols ?? "—")}</b></div>
      <div class="fact"><span>Texto mayor</span><b>${s.maxFont ? `${Math.round(s.maxFont)} px` : "—"}</b></div>
      <div class="fact"><span>Fondo</span><b><i style="background:${safeColor(s.bg)}"></i>${esc(s.bg || "—")}</b></div>
    </div>`;
  const img = $(".shot", detail);
  if (img) img.addEventListener("error", () => {
    img.outerHTML = `<p class="shot-missing">La captura ya no está en el servidor (se reinició). Las medidas siguen en el prompt.</p>`;
  }, { once: true });
}

$("#sectionList").addEventListener("click", (event) => {
  const row = event.target.closest("[data-section]");
  if (!row) return;
  sectionIndex = Number(row.dataset.section);
  renderSections();
});
$("#sectionDetail").addEventListener("click", (event) => {
  const btn = event.target.closest("[data-viewport]");
  if (!btn) return;
  sectionViewport = btn.dataset.viewport;
  renderSections();
});

$("#copyPrompt").addEventListener("click", async () => {
  if (!kit) return;
  // Entregar el prompt + las rutas del kit (spec.json, screenshots, assets) para
  // que el agente en chat tenga el contexto completo, no solo el texto del prompt.
  const kitNote = [
    "=== KIT DE WEBADN ===",
    `Run: ${kit.run}`,
    `Referencia: ${kit.url}`,
    "Archivos del kit (úsalos junto a este prompt):",
    "- spec.json: medidas exactas medidas en navegador",
    "- screenshots/: capturas por sección (escritorio y móvil)",
    "- assets/: imágenes y fuentes descargadas localmente",
    "- fingerprint.json: huella completa para `webadn compare`",
    "- verification.json: objetivos (≥85/≥70) y checks de aceptación legibles por máquina",
    "Si no tienes estos archivos, trabaja solo con el prompt (tiene los valores resumidos).",
    "",
    "=== PROMPT ===",
    kit.prompt,
  ].join("\n");
  await copyText(kitNote);
  toast("Prompt + rutas del kit copiado");
});

$("#downloadKit").addEventListener("click", async () => {
  if (!kit) return;
  try {
    const res = await fetch(`/api/kit?run=${encodeURIComponent(kit.run)}`);
    if (!res.ok) throw new Error();
    downloadBlob(`webadn-kit-${hostOf(kit.url)}.zip`, await res.blob());
  } catch {
    // El servidor ya no tiene el run: se entrega al menos el prompt guardado aquí.
    downloadBlob("PROMPT.md", new Blob([kit.prompt], { type: "text/markdown" }));
    toast("El zip ya no está en el servidor: descargado solo el prompt");
  }
});

// ---------- 3 · Medir ----------
const measureProgress = progressUI("measure");
const scoreClass = (n) => (n >= 85 ? "is-good" : n >= 65 ? "is-mid" : "is-bad");

$("#measureForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!kit) return;
  const data = new FormData(event.currentTarget);
  measureProgress.start("Abriendo tu sitio en el navegador de medición…");
  document.body.classList.add("is-working");
  let result = null;
  try {
    await postStream("/api/compare", { run: kit.run, buildUrl: data.get("buildUrl"), ignore: data.getAll("ignore"), fingerprint: kit.fingerprint }, (type, payload) => {
      if (type === "progress") measureProgress.say(payload.message);
      if (type === "error") throw new Error(payload.message);
      if (type === "result") result = payload;
    });
    if (!result) throw new Error("El servidor cortó la conexión (puede haberse quedado sin memoria). Inténtalo de nuevo.");
    measureProgress.stop();
    lastReport = result;
    renderReport();
  } catch (error) {
    measureProgress.stop(`No se pudo medir: ${error.message}`);
  } finally {
    document.body.classList.remove("is-working");
  }
});

function renderReport() {
  const { report } = lastReport;
  const total = (report.issues || []).length;
  const vps = Object.entries(report.viewports || {});
  const dims = Object.entries(report.dimensions || {}).map(([key, value]) => `
    <li class="dim ${scoreClass(value)}"><span>${esc(dimensionLabels[key] || key)}</span><span class="bar"><i style="width:${Math.max(2, Math.round(value))}%"></i></span><b>${Math.round(value)}</b></li>`).join("");
  const issues = (report.issues || []).slice(0, 30).map((it) => `
    <li class="issue sev-${esc(it.severity || "low")}">
      <div class="issue-head"><b>${esc(it.title)}</b><small>${esc(vpName(it.viewport))} · ${esc(dimensionLabels[it.dimension] || it.dimension || "")}</small></div>
      <dl>
        ${it.expected !== undefined ? `<dt>Referencia</dt><dd>${esc(it.expected)}</dd>` : ""}
        ${it.actual !== undefined ? `<dt>Tu sitio</dt><dd>${esc(it.actual)}</dd>` : ""}
      </dl>
    </li>`).join("");
  const pairs = vps.map(([name, v]) => {
    const rows = (v.sections || []).filter((s) => s.refShot && s.buildShot).map((s) => `
      <figure>
        <figcaption>#${s.index + 1} ${esc(s.role || "")}${typeof s.visual === "number" ? ` · parecido ${Math.round(s.visual)}` : ""}</figcaption>
        <div class="pair">
          <div><span>Referencia</span><img class="shot" loading="lazy" alt="Referencia, sección ${s.index + 1}" src="${shotUrl(kit.run, s.refShot)}" /></div>
          <div><span>Tu sitio</span><img class="shot" loading="lazy" alt="Tu sitio, sección ${s.index + 1}" src="${shotUrl(kit.run, s.buildShot)}" /></div>
        </div>
      </figure>`).join("");
    return rows ? `<details class="more card pairs"><summary>Capturas lado a lado · ${esc(vpName(name))}</summary>${rows}</details>` : "";
  }).join("");

  $("#report").innerHTML = `
    <div class="card" style="margin-top:16px">
      <div class="score ${scoreClass(report.score)}" style="margin-top:0">
        <div class="score-num">${Math.round(report.score)}<small>/100</small></div>
        <div class="score-meta">
          <strong>${esc(report.verdict || "")}</strong>
          <span>Objetivo ${esc(report.target ?? 85)}${vps.length ? " · " + vps.map(([n, v]) => `${esc(vpName(n))} ${Math.round(v.score)}`).join(" · ") : ""}</span>
          ${report.ignored?.length ? `<span>Sin puntuar: ${esc(report.ignored.map((x) => dimensionLabels[x] || x).join(", "))}</span>` : ""}
          ${typeof report.previousScore === "number" ? `<span>Convergencia: ${Math.round(report.previousScore)}/100 → ${Math.round(report.score)}/100 (${report.score >= report.previousScore ? "+" : ""}${Math.round(report.score - report.previousScore)})</span>` : ""}
        </div>
      </div>
      <ul class="dims">${dims}</ul>
      ${total ? `<div class="report-actions"><button class="btn btn-accent btn-block" id="copyReport" type="button">Copiar correcciones para tu IA</button></div>` : ""}
    </div>
    <section class="sheet">
      <h2>${total ? `Qué corregir (${total})` : "Sin diferencias relevantes"}</h2>
      ${total ? `<ol class="issues">${issues}</ol>` : ""}
      ${total > 30 ? `<p class="note">Se muestran las 30 de mayor impacto; al copiar se incluyen todas.</p>` : ""}
    </section>
    ${pairs}`;
  $("#copyReport")?.addEventListener("click", async () => {
    await copyText(lastReport.markdown || "");
    toast("Correcciones copiadas");
  });
  $$("#report img.shot").forEach((img) => img.addEventListener("error", () => { img.closest("figure")?.remove(); }, { once: true }));
  $("#report").scrollIntoView({ behavior: "smooth", block: "start" });
}

// ---------- 3D ----------
// Hélice de ADN (CSS 3D) y relieve: las tarjetas se inclinan con el puntero en
// escritorio y con el scroll en pantallas táctiles. Solo transforms; se desactiva
// con prefers-reduced-motion.
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;

(function buildHelix() {
  const helix = $("#helix");
  if (!helix) return;
  const RUNGS = 14;
  helix.innerHTML = Array.from({ length: RUNGS }, (_, i) => `<div class="rung" style="--i:${i};--n:${RUNGS}"><i></i><b></b><i></i></div>`).join("");
})();

(function tilt3d() {
  if (reduceMotion) return;
  const SELECTOR = ".card, .stat, .sheet";
  const fine = matchMedia("(hover: hover) and (pointer: fine)").matches;
  if (fine) {
    let current = null;
    let rafId = 0;
    let pendingPoint = null;
    const applyTilt = () => {
      rafId = 0;
      if (!pendingPoint || !current) return;
      const { el, clientX, clientY } = pendingPoint;
      pendingPoint = null;
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) return;
      const px = (clientX - r.left) / r.width - 0.5;
      const py = (clientY - r.top) / r.height - 0.5;
      const max = Math.min(7, 2600 / Math.max(r.width, r.height));
      el.classList.add("is-tilting");
      el.style.setProperty("--ry", `${(px * max).toFixed(2)}deg`);
      el.style.setProperty("--rx", `${(-py * max).toFixed(2)}deg`);
      el.style.setProperty("--gx", `${((px + 0.5) * 100).toFixed(1)}%`);
      el.style.setProperty("--gy", `${((py + 0.5) * 100).toFixed(1)}%`);
    };
    document.addEventListener("pointermove", (event) => {
      const el = event.target.closest?.(SELECTOR);
      if (current && current !== el) { current.style.removeProperty("--rx"); current.style.removeProperty("--ry"); current.classList.remove("is-tilting"); }
      current = el;
      if (!el) { pendingPoint = null; return; }
      // Un solo cálculo por frame en vez de uno por evento (pointermove
      // puede dispararse mucho más rápido que el refresco de pantalla).
      pendingPoint = { el, clientX: event.clientX, clientY: event.clientY };
      if (!rafId) rafId = requestAnimationFrame(applyTilt);
    }, { passive: true });
  } else {
    // táctil: cada tarjeta se inclina según su posición en pantalla al hacer scroll
    let queued = false;
    const update = () => {
      queued = false;
      const vh = innerHeight;
      for (const el of $$(".view.is-active .card, .view.is-active .stat, .view.is-active .sheet")) {
        const r = el.getBoundingClientRect();
        if (r.bottom < -80 || r.top > vh + 80) continue;
        const off = Math.max(-1, Math.min(1, (r.top + Math.min(r.height, vh) / 2 - vh / 2) / (vh / 2)));
        el.style.setProperty("--rx", `${(off * -5).toFixed(2)}deg`);
      }
    };
    const request = () => { if (!queued) { queued = true; requestAnimationFrame(update); } };
    addEventListener("scroll", request, { passive: true });
    addEventListener("resize", request, { passive: true });
    new MutationObserver(request).observe($(".app"), { subtree: true, childList: true, attributes: true, attributeFilter: ["class", "hidden"] });
    request();
  }
})();

// ---------- arranque ----------
fetch("/api/config").then((r) => (r.ok ? r.json() : null)).then((cfg) => {
  if (!cfg) return;
  dimensionLabels = cfg.dimensions || {};
  $("#logout").hidden = !cfg.auth;
  if (cfg.allowLocalBuilds) $("#buildUrl").placeholder = "http://localhost:5173";
}).catch(() => {});

const saved = readLocal();
if (saved.length) { kit = saved[0]; }
renderKit();
loadRecents();
