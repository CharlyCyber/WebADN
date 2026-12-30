// Genera un test Playwright ejecutable desde el contrato de interacciones
// medido (Fase C: verificar funcionalidad del build, no solo su aspecto).
// El artefacto generado se escribe en kits como extras/contract.spec.js y
// el usuario lo corre contra su build con BUILD_URL. Función pura.

function q(value) {
  return JSON.stringify(String(value ?? ""));
}

function triggerLocator(pageVar, selector, kind) {
  // El selector guardado en el contrato apunta al contenedor o al control.
  if (kind === "tabs" || kind === "accordion") {
    return `${pageVar}.locator(${q(selector)}).locator('button, [role="button"], summary, [role="tab"]').first()`;
  }
  return `${pageVar}.locator(${q(selector)}).first()`;
}

/**
 * @param {Array} components  componentes de interactionContract (todas las vistas fusionadas)
 * @returns {string} código de un spec de @playwright/test
 */
export function generateInteractionContractTest(components = []) {
  const seen = new Set();
  const items = [];
  for (const c of components || []) {
    if (!c?.type || !c?.selector) continue;
    const key = `${c.type}|${c.selector}`;
    if (seen.has(key)) continue;
    seen.add(key);
    items.push(c);
  }

  const lines = [
    "// Generado por WebADN desde el contrato de interacciones de la referencia.",
    "// Uso: BUILD_URL=http://localhost:5173 npx playwright test extras/contract.spec.js",
    "// Verifica que el build conserva los controles y comportamientos observados.",
    "import { test, expect } from '@playwright/test';",
    "",
    "const BASE = process.env.BUILD_URL || 'http://localhost:5173';",
    "",
    "test.describe('WebADN interaction contract', () => {",
    "  test.beforeEach(async ({ page }) => { await page.goto(BASE); });",
    ""
  ];

  if (!items.length) {
    lines.push("  test('hay controles interactivos', async ({ page }) => { await expect(page.locator('body')).toBeVisible(); });");
  }

  let idx = 0;
  for (const c of items) {
    idx++;
    const name = `${c.type} ${c.selector}`.slice(0, 80).replace(/\s+/g, " ");
    lines.push(`  test(${q(`${idx}. ${name}`)}, async ({ page }) => {`);
    if (c.type === "accordion") {
      const expected = c.observation?.after?.trigger?.expanded;
      lines.push(`    const trigger = ${triggerLocator("page", c.selector, c.type)};`);
      lines.push("    await expect(trigger).toBeVisible();");
      lines.push("    await trigger.click();");
      if (expected === "true" || expected === "false") {
        lines.push(`    await expect.poll(() => trigger.getAttribute('aria-expanded')).toBe(${q(expected)});`);
      } else {
        lines.push("    await expect(trigger).toBeVisible(); // sin cambio de estado observado en la referencia: no se afirma más");
      }
    } else if (c.type === "tabs") {
      const expected = c.observation?.after?.trigger?.selected;
      lines.push(`    const trigger = ${triggerLocator("page", c.selector, c.type)};`);
      lines.push("    await expect(trigger).toBeVisible();");
      lines.push("    await trigger.click();");
      if (expected === "true") {
        lines.push("    await expect.poll(() => trigger.getAttribute('aria-selected')).toBe('true');");
      } else {
        lines.push("    await expect(trigger).toBeVisible(); // sin cambio de estado observado en la referencia: no se afirma más");
      }
    } else if (c.type === "range-slider" || c.type === "form") {
      // Formularios y sliders se rellenan pero NO se envían: el test no debe
      // provocar efectos reales sobre el build.
      const fields = c.fields || [];
      lines.push(`    const root = page.locator(${q(c.selector)}).first();`);
      lines.push("    await expect(root).toBeVisible();");
      if (c.type === "range-slider") {
        lines.push("    const min = await root.getAttribute('min');");
        lines.push("    const max = await root.getAttribute('max');");
        lines.push("    expect(min === null || max === null || Number(max) > Number(min)).toBeTruthy();");
      }
      for (const f of fields.slice(0, 6)) {
        const tag = String(f.tag || "input").toLowerCase();
        const type = String(f.type || "").toLowerCase();
        if (tag === "textarea") lines.push(`    await root.locator('textarea').first().fill('Texto de prueba');`);
        else if (type === "email") lines.push(`    await root.locator('input[type="email"]').first().fill('prueba@example.com');`);
        else if (type === "tel") lines.push(`    await root.locator('input[type="tel"]').first().fill('+34600000000');`);
        else if (type === "number") lines.push(`    await root.locator('input[type="number"]').first().fill('42');`);
        else if (tag === "input" && (!type || ["text", "search"].includes(type))) lines.push(`    await root.locator('input[type="text"], input:not([type])').first().fill('Texto de prueba');`);
      }
      lines.push("    // Sin submit a propósito: este test no debe provocar envíos reales.");
    } else if (c.type === "keyboard-activation") {
      lines.push(`    const trigger = ${triggerLocator("page", c.selector, c.type)};`);
      lines.push("    await expect(trigger).toBeVisible();");
      lines.push("    await trigger.focus();");
      lines.push("    await page.keyboard.press('Enter');");
      lines.push("    await expect(trigger).toBeVisible();");
    } else {
      lines.push(`    const el = page.locator(${q(c.selector)}).first();`);
      lines.push("    await expect(el).toBeVisible();");
    }
    lines.push("  });", "");
  }

  lines.push("});", "");
  return lines.join("\n");
}
