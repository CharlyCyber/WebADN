// Contrato de interacciones: detecta y describe los componentes interactivos
// del sitio (menú móvil, accordeon, tabs, carrusel, modal, formularios, navegación
// ancla). Antes solo se probeaban hovers; ahora se captura un contrato de
// funcionalidad para que el agente replique la interactividad y la comparadora
// pueda verificar que funciona.

import { mkdir } from "node:fs/promises";
import { join } from "node:path";

/**
 * @param {import('playwright').Page} page
 * @param {{shotsDir?:string, shotPrefix?:string, viewportName?:string}} [opts]
 *        Con shotsDir se capturan también screenshots antes/después de los
 *        estados observados (acordeón abierto/cerrado, tab activo).
 * @returns {Promise<{components: Array, summary: object}>}
 */
export async function probeInteractionContract(page, opts = {}) {
  const contract = await page.evaluate(() => {
    const vw = innerWidth;
    const components = [];
    const push = (c) => { if (c) components.push(c); };
    // Dentro del callback: Playwright serializa esta función tal cual, así que
    // todo helper que use debe estar definido aquí dentro (el buildSel de
    // fuera no existía en el navegador y vaciaba el contrato en silencio).
    const buildSel = (el) => {
      if (el.id) return "#" + CSS.escape(el.id);
      const cls = [...el.classList].filter((c) => c.length > 2).slice(0, 2);
      if (cls.length) return el.tagName.toLowerCase() + cls.map((c) => "." + CSS.escape(c)).join("");
      return el.tagName.toLowerCase();
    };

    // --- Menú móvil / drawer / hamburger ---
    const hamburger = [...document.querySelectorAll("button, [role=button], a")].find((b) => {
      const t = (b.innerText || b.getAttribute("aria-label") || "").trim();
      const cls = (b.className || "").toString().toLowerCase();
      return /hamburger|menu|nav|burger|^×$|^menu$/i.test(t) || /hamburger|burger|nav-toggle|menu-toggle/.test(cls);
    });
    if (hamburger) {
      push({
        type: "mobile-menu",
        selector: buildSel(hamburger),
        triggerText: (hamburger.innerText || hamburger.getAttribute("aria-label") || "").trim().slice(0, 40),
        note: "Botón que abre/cierra el menú (drawer) en móvil. Debe alternar la apertura del drawer y el estado del botón (icono abierto/cerrado)."
      });
    }

    // --- Accordeon / FAQ ---
    const accordions = [...document.querySelectorAll("[data-accordion], [data-collapse], .accordion, .faq")];
    for (const acc of accordions.slice(0, 8)) {
      const triggers = [...acc.querySelectorAll("button, [role=button], summary, h3, h4")].slice(0, 6);
      push({
        type: "accordion",
        selector: buildSel(acc),
        itemCount: triggers.length,
        note: "Cada item alterna entre abierto/cerrado. Mantener el estado visual (marco, +/-) del item activo."
      });
    }

    // --- Tabs ---
    const tablists = [...document.querySelectorAll("[role=tablist], .tabs, [data-tabs]")];
    for (const tl of tablists.slice(0, 5)) {
      const tabs = [...tl.querySelectorAll("[role=tab], button, .tab")].slice(0, 12);
      push({
        type: "tabs",
        selector: buildSel(tl),
        tabCount: tabs.length,
        note: "Al pulsar una pestaña, se activa y muestra su panel correspondiente (solo una activa a la vez)."
      });
    }

    // --- Carrusel / slider ---
    const carousels = [...document.querySelectorAll(".swiper, .carousel, .slider, [data-carousel], [role=region][aria-roledescription=carousel]")];
    for (const car of carousels.slice(0, 6)) {
      push({
        type: "carousel",
        selector: buildSel(car),
        note: "Carrusel con navegación (flechas/indicadores) y movimiento entre slides."
      });
    }

    // --- Modal / dialog ---
    const modals = [...document.querySelectorAll("[role=dialog], .modal, .dialog")].filter((m) => {
      const cs = getComputedStyle(m);
      return cs.display !== "none" && cs.visibility !== "hidden";
    }).slice(0, 4);
    for (const modal of modals) {
      push({
        type: "modal",
        selector: buildSel(modal),
        note: "Ventana modal que se abre con una acción y se cierra con botón de cerrar o fondo."
      });
    }

    // --- Formularios ---
    const forms = [...document.querySelectorAll("form")].slice(0, 8);
    for (const form of forms) {
      const fields = [...form.querySelectorAll("input, textarea, select")].map((f) => ({
        tag: f.tagName.toLowerCase(),
        type: f.type || null,
        name: f.name || null,
        required: !!f.required,
      }));
      const submit = form.querySelector("button[type=submit], button, input[type=submit]");
      push({
        type: "form",
        selector: buildSel(form),
        fieldCount: fields.length,
        fields: fields.slice(0, 16),
        submit: submit ? (submit.innerText || submit.value || "Submit").trim().slice(0, 40) : null,
        note: "Formulario con validación y estado de envío. Mantener los estados (foco, error, enviado)."
      });
    }

    // --- Navegación ancla ---
    const anchorLinks = [...document.querySelectorAll("a[href^='#']")].slice(0, 24);
    if (anchorLinks.length) {
      push({
        type: "anchor-nav",
        selector: "a[href^='#']",
        count: anchorLinks.length,
        note: "Enlaces que navegan a secciones del mismo documento (scroll suave o ancla)."
      });
    }

    // Active observation is deliberately limited to reversible, non-destructive
    // accordion/tab controls. Forms, links, purchases and navigation are never activated.
    const snapshot = (root, trigger) => {
      const read = (el) => el ? {
        expanded: el.getAttribute("aria-expanded"), selected: el.getAttribute("aria-selected"),
        hidden: el.hidden, display: getComputedStyle(el).display, visibility: getComputedStyle(el).visibility,
        opacity: getComputedStyle(el).opacity, className: String(el.className || "").slice(0, 160)
      } : null;
      return { root: read(root), trigger: read(trigger), text: (root?.innerText || "").trim().slice(0, 180) };
    };
    for (const component of components) {
      if (component.type !== "accordion" && component.type !== "tabs") continue;
      try {
        const root = document.querySelector(component.selector);
        const activeTab = component.type === "tabs" ? root?.querySelector('[role="tab"][aria-selected="true"], .tab.active, button.active') : null;
        const trigger = root?.querySelector(component.type === "tabs" ? '[role="tab"]:not([aria-selected="true"]), .tab:not(.active), button:not([aria-selected="true"])' : "button, [role=button], summary");
        if (!root || !trigger || trigger.disabled) continue;
        const before = snapshot(root, trigger);
        trigger.click();
        const after = snapshot(root, trigger);
        const changed = JSON.stringify(before) !== JSON.stringify(after);
        // Restore reversible controls to their original state after observing them.
        if (changed && component.type === "accordion") trigger.click();
        if (changed && component.type === "tabs" && activeTab && activeTab !== trigger) activeTab.click();
        component.observation = { status: changed ? "observed-change" : "no-change-observed", trigger: (trigger.innerText || trigger.getAttribute("aria-label") || trigger.tagName).trim().slice(0, 60), before, after };
      } catch { component.observation = { status: "probe-failed" }; }
    }
    for (const component of components) component.evidence = component.observation ? "actively-observed" : "dom-inferred";

    return {
      components,
      summary: {
        total: components.length,
        byType: components.reduce((acc, c) => { acc[c.type] = (acc[c.type] || 0) + 1; return acc; }, {})
      }
    };
  }).catch(() => ({ components: [], summary: { total: 0, byType: {} } }));

  // --- Sondas profundas Node-side (Fase C): requieren eventos confiables de
  // Playwright (ratón/teclado reales), imposibles desde el evaluate anterior.
  const deep = [];
  const selectorOf = async (locator) => {
    try {
      return await locator.evaluate((el) => {
        if (el.id) return "#" + CSS.escape(el.id);
        const cls = [...el.classList].filter((c) => c.length > 2).slice(0, 2);
        return el.tagName.toLowerCase() + (cls.length ? cls.map((c) => "." + CSS.escape(c)).join("") : "");
      });
    } catch { return null; }
  };
  const snapOf = async (locator) => {
    try {
      return await locator.evaluate((el) => ({
        expanded: el.getAttribute("aria-expanded"),
        selected: el.getAttribute("aria-selected"),
        className: String(el.className || "").slice(0, 160),
        text: (el.innerText || "").trim().slice(0, 120)
      }));
    } catch { return null; }
  };

  // Sliders: arrastrar el thumb de verdad y comprobar que el valor cambia.
  try {
    const ranges = page.locator('input[type="range"]');
    const count = Math.min(await ranges.count().catch(() => 0), 3);
    for (let i = 0; i < count; i++) {
      const loc = ranges.nth(i);
      if (!(await loc.isVisible().catch(() => false))) continue;
      const bb = await loc.boundingBox().catch(() => null);
      if (!bb) continue;
      const before = await loc.inputValue().catch(() => null);
      await page.mouse.move(bb.x + bb.width / 2, bb.y + bb.height / 2);
      await page.mouse.down();
      await page.mouse.move(bb.x + bb.width * 0.85, bb.y + bb.height / 2, { steps: 6 });
      await page.mouse.up();
      const after = await loc.inputValue().catch(() => null);
      const sel = await selectorOf(loc);
      if (!sel) continue;
      deep.push({
        type: "range-slider", selector: sel,
        min: await loc.getAttribute("min").catch(() => null),
        max: await loc.getAttribute("max").catch(() => null),
        step: await loc.getAttribute("step").catch(() => null),
        observation: { status: before !== after ? "observed-change" : "no-change-observed", trigger: "drag", before: { value: before }, after: { value: after } },
        evidence: "actively-observed-deep",
        note: "Al arrastrar el thumb, el valor cambia dentro de min/max. Replica el rango y el paso medidos."
      });
    }
  } catch { /* sonda profunda acotada: nunca rompe el contrato */ }

  // Arrastrar elementos draggable y medir el desplazamiento real.
  try {
    const drags = page.locator('[draggable="true"], [data-draggable]');
    const count = Math.min(await drags.count().catch(() => 0), 2);
    for (let i = 0; i < count; i++) {
      const loc = drags.nth(i);
      if (!(await loc.isVisible().catch(() => false))) continue;
      const bb = await loc.boundingBox().catch(() => null);
      if (!bb) continue;
      const rect = () => loc.evaluate((el) => { const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y) }; }).catch(() => null);
      const before = await rect();
      await page.mouse.move(bb.x + bb.width / 2, bb.y + bb.height / 2);
      await page.mouse.down();
      await page.mouse.move(bb.x + bb.width / 2 + 70, bb.y + bb.height / 2 + 36, { steps: 8 });
      await page.mouse.up();
      const after = await rect();
      const sel = await selectorOf(loc);
      if (!sel || !before || !after) continue;
      const moved = Math.abs(after.x - before.x) + Math.abs(after.y - before.y);
      deep.push({
        type: "draggable", selector: sel,
        observation: { status: moved > 4 ? "observed-change" : "no-change-observed", trigger: "drag", before, after },
        evidence: "actively-observed-deep",
        note: "Elemento arrastrable: al soltarlo debe quedarse donde se dejó (o volver, según el comportamiento observado)."
      });
    }
  } catch { /* idem */ }

  // Activación por teclado (Enter) sobre botones/controles, con restauración.
  try {
    const keys = page.locator('button:not([type="submit"]), [role="button"], a[href^="#"]');
    const total = await keys.count().catch(() => 0);
    let recorded = 0;
    for (let i = 0; i < Math.min(total, 8) && recorded < 3; i++) {
      const loc = keys.nth(i);
      if (!(await loc.isVisible().catch(() => false))) continue;
      await loc.focus().catch(() => {});
      const before = await snapOf(loc);
      if (!before) continue;
      await page.keyboard.press("Enter").catch(() => {});
      await page.waitForTimeout(120).catch(() => {});
      const after = await snapOf(loc);
      if (!after) continue;
      const changed = JSON.stringify(before) !== JSON.stringify(after);
      if (changed && (before.expanded === "true" || before.expanded === "false")) {
        await page.keyboard.press("Enter").catch(() => {}); // restaurar toggle
      }
      const sel = await selectorOf(loc);
      if (!sel) continue;
      recorded++;
      deep.push({
        type: "keyboard-activation", selector: sel,
        observation: { status: changed ? "observed-change" : "no-change-observed", trigger: "Enter", before, after },
        evidence: "actively-observed-deep",
        note: "El control responde a Enter tras recibir foco. Debe ser operable por teclado igual que por ratón."
      });
    }
  } catch { /* idem */ }

  // Estilos de foco en los primeros controles visibles.
  try {
    const focusables = page.locator("a[href], button, input, select, textarea, [tabindex]");
    const total = await focusables.count().catch(() => 0);
    const examples = [];
    for (let i = 0; i < Math.min(total, 10) && examples.length < 3; i++) {
      const loc = focusables.nth(i);
      if (!(await loc.isVisible().catch(() => false))) continue;
      await loc.focus().catch(() => {});
      const styles = await loc.evaluate((el) => {
        const cs = getComputedStyle(el);
        return { outline: `${cs.outlineStyle} ${cs.outlineWidth}`, boxShadow: cs.boxShadow, borderColor: cs.borderColor, backgroundColor: cs.backgroundColor };
      }).catch(() => null);
      const sel = await selectorOf(loc);
      if (styles && sel) examples.push({ selector: sel, styles });
    }
    if (examples.length) {
      deep.push({
        type: "focus-style", selector: "a[href], button, input, select, textarea, [tabindex]",
        examples, evidence: "actively-observed-deep",
        note: "Así luce el foco en los primeros controles (outline/sombra/borde al enfocar). Replica un foco visible equivalente."
      });
    }
  } catch { /* idem */ }

  contract.components.push(...deep);
  contract.summary = {
    total: contract.components.length,
    byType: contract.components.reduce((acc, c) => { acc[c.type] = (acc[c.type] || 0) + 1; return acc; }, {})
  };

  // Capturas de estado (antes/después) de acordeones y tabs con cambio
  // observado: el constructor calca ambos estados desde screenshots/ en
  // vez de imaginarlos. Todo con restauración del estado encontrado.
  if (opts.shotsDir) {
    const shot = async (locator, kind, type, n) => {
      try {
        await mkdir(opts.shotsDir, { recursive: true });
        const file = `${opts.shotPrefix || ""}${opts.viewportName || "desktop"}-contract-${type}-${n}-${kind}.png`;
        await locator.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
        await locator.screenshot({ path: join(opts.shotsDir, file), timeout: 8000 });
        return file;
      } catch { return null; }
    };
    let estadoN = 0;
    for (const c of contract.components) {
      const esMenu = c.type === "mobile-menu";
      if (!esMenu && c.type !== "accordion" && c.type !== "tabs") continue;
      if (!esMenu && c.observation?.status !== "observed-change") continue;
      try {
        estadoN++;
        const root = page.locator(c.selector).first();
        const trigger = root.locator('button, [role="button"], summary, [role="tab"]').first();
        const shots = {};
        if (esMenu) {
          // Menú móvil: captura de viewport (el drawer abierto no es el botón).
          const shotViewport = async (kind) => {
            try {
              await mkdir(opts.shotsDir, { recursive: true });
              const file = `${opts.shotPrefix || ""}${opts.viewportName || "desktop"}-contract-menu-${estadoN}-${kind}.png`;
              await page.screenshot({ path: join(opts.shotsDir, file), timeout: 8000 });
              return file;
            } catch { return null; }
          };
          shots.before = await shotViewport("before");
          await trigger.click({ timeout: 3000 }).catch(() => {});
          await page.waitForTimeout(500);
          shots.after = await shotViewport("after");
          await trigger.click({ timeout: 3000 }).catch(() => {});
          await page.waitForTimeout(300);
        } else if (c.type === "accordion") {
          if (c.observation?.after?.trigger?.expanded === "true") {
            // Está abierto tras la sonda: cerrar (antes) y reabrir (después).
            await trigger.click({ timeout: 3000 }).catch(() => {});
            await page.waitForTimeout(350);
            shots.before = await shot(root, "before", "accordion", estadoN);
            await trigger.click({ timeout: 3000 }).catch(() => {});
            await page.waitForTimeout(450);
            shots.after = await shot(root, "after", "accordion", estadoN);
          } else {
            shots.before = await shot(root, "before", "accordion", estadoN);
            await trigger.click({ timeout: 3000 }).catch(() => {});
            await page.waitForTimeout(450);
            shots.after = await shot(root, "after", "accordion", estadoN);
            await trigger.click({ timeout: 3000 }).catch(() => {});
            await page.waitForTimeout(300);
          }
        } else {
          shots.after = await shot(root, "after", "tabs", estadoN);
          await trigger.click({ timeout: 3000 }).catch(() => {});
          await page.waitForTimeout(400);
          shots.before = await shot(root, "before", "tabs", estadoN);
          const wanted = String(c.observation?.after?.trigger || "").trim();
          if (wanted) {
            const tabs = root.locator('button, [role="button"], [role="tab"]');
            const total = await tabs.count().catch(() => 0);
            for (let k = 0; k < total; k++) {
              const t = ((await tabs.nth(k).innerText().catch(() => "")) || "").trim();
              if (t && t.slice(0, 60) === wanted) { await tabs.nth(k).click({ timeout: 3000 }).catch(() => {}); break; }
            }
            await page.waitForTimeout(300);
          }
        }
        if (shots.before || shots.after) c.shots = shots;
      } catch { /* sin capturas de estado para este componente */ }
    }
  }

  return contract;
}
