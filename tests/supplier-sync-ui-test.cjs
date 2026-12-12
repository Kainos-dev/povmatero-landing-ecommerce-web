// Mejoras visuales de «Sincronización mayorista» en escritorio y celular:
// colores de variación, alertas rojo/amarillo, buscador y filtros, última
// actualización aplicada (distinta de la última consulta) y la confirmación
// de la aplicación automática. Base aislada + mayorista simulado.
//
//   PW=<carpeta con node_modules> node tests/supplier-sync-ui-test.cjs [carpeta de capturas]
"use strict";
const path = require("path"), fs = require("fs"), os = require("os");
const H = require("./supplier-sync-helpers.cjs");
const L = require("./supplier-sync-local.cjs");
const { chromium } = require(require.resolve("playwright-core", { paths: [process.env.PW || __dirname] }));

const SHOTS = process.argv[2] || path.join(os.tmpdir(), "supplier-sync-ui");
fs.mkdirSync(SHOTS, { recursive: true });
let ok = 0, fail = 0;
const check = (n, c, d = "") => { c ? ok++ : fail++; console.log(`${c ? "OK   " : "FALLA"} ${n}${!c && d !== "" ? "  → " + JSON.stringify(d) : ""}`); };

(async () => {
  const fx = H.supplierPages();
  // Una rebaja real (Canarias 500 g a $4.780) para tener también una disminución.
  const pages = fx.pages.slice();
  const pi = pages.findIndex((p) => p.includes('product-item-350694121"'));
  pages[pi] = H.setDiscount(pages[pi], 350694121, { price: 3900, compareAt: 4980 });
  const srv = await L.start({ port: 5184, reset: true, dir: path.join(__dirname, "pgdata-ui-test"), pgPort: 54358, quiet: true,
    supplierFetchOverride: H.supplierFetch({ pages, robots: fx.robots }) });
  const browser = await chromium.launch({ executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe" });
  const errors = [];
  try {
    // Primero celular (con la lista completa), después escritorio (que además aplica).
    for (const [device, viewport] of [["celular", { width: 390, height: 844 }], ["escritorio", { width: 1360, height: 900 }]]) {
      const ctx = await browser.newContext({ viewport, locale: "es-AR", isMobile: device === "celular", hasTouch: device === "celular" });
      await ctx.route("**/*", (r) => { const u = new URL(r.request().url()); return u.hostname === "localhost" || u.hostname === "cdn.jsdelivr.net" || /fonts\./.test(u.hostname) ? r.continue() : r.abort(); });
      const page = await ctx.newPage();
      page.on("pageerror", (e) => errors.push(`${device}: ${e.message}`));
      page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errors.push(`${device}: ${m.text()}`); });
      await page.goto(`${srv.origin}/admin/`);
      await page.fill('#loginForm input[type="email"]', H.USERS.admin.email);
      await page.fill('#loginForm input[type="password"]', L.PASSWORD);
      await page.click("#loginButton");
      await page.waitForSelector("#loginForm", { state: "hidden", timeout: 30000 });
      await page.goto(`${srv.origin}/admin/#/sincronizacion-mayorista`);
      await page.waitForSelector("#sync-consult");

      if (device === "celular") {
        check("antes de aplicar: «Todavía no se aplicó ningún precio»", await page.locator("text=Todavía no se aplicó ningún precio").count() === 1);
        await page.click("text=Consultar precios ahora");
        await page.waitForSelector(".sync-filters", { timeout: 60000 });
      } else {
        await page.waitForSelector(".sync-filters");
      }
      const rows = page.locator(".sync-table tbody tr");
      const total = await rows.count();
      // Lo esperado sale de la base (no de números fijos).
      const exp = (await srv.db.root.query(`select count(*) filter (where cardinality(flags) > 0)::int alertas,
        count(*) filter (where 'agotado' = any(flags))::int agotadas from public.supplier_price_changes where status = 'pendiente'`)).rows[0];
      check(`${device}: última consulta al mayorista visible y separada`, /Última consulta al mayorista:/.test(await page.locator("#sync-consult").locator("..").textContent()));

      // Colores de variación
      const up = await page.locator(".sync-table .sync-up").count();
      const down = await page.locator(".sync-table tbody tr:has(.sync-down)").count();
      check(`${device}: aumentos en rojo (▲) y disminuciones en verde (▼)`, up > 0 && down > 0, { up, down });
      const colors = await page.evaluate(() => ({
        up: getComputedStyle(document.querySelector(".sync-up")).color,
        down: getComputedStyle(document.querySelector(".sync-down")).color,
      }));
      check(`${device}: rojo y verde reales`, colors.up === "rgb(217, 45, 32)" && colors.down === "rgb(6, 118, 71)", colors);
      const canarias = await page.locator(".sync-table tbody tr", { hasText: "Canarias Tradicional · 500 g" }).textContent();
      check(`${device}: la rebaja (costo $3.900) aparece como disminución`, /3\.900/.test(canarias) && /▼/.test(canarias), canarias);

      // Alertas
      const yellow = await page.locator(".sync-table .sync-flag-yellow", { hasText: "Agotada en el mayorista" }).count();
      check(`${device}: agotadas con etiqueta amarilla (${exp.agotadas})`, yellow === exp.agotadas && yellow > 0, [yellow, exp]);
      const yColor = await page.evaluate(() => getComputedStyle(document.querySelector(".sync-flag-yellow")).backgroundColor);
      check(`${device}: amarillo real`, yColor === "rgb(255, 250, 235)", yColor);
      check(`${device}: precio manual con etiqueta amarilla (es alerta: queda para revisión)`, await page.locator(".sync-table .sync-flag-yellow", { hasText: "Precio manual" }).count() >= 1);

      // Buscador y filtros
      const visible = () => page.locator(".sync-table tbody tr:not([hidden])").count();
      const search = page.locator('.sync-filters input[type="search"]');
      await search.fill("Y002");
      check(`${device}: buscar por SKU del mayorista (Y002) → Canarias 500 g`, await visible() === 1 && /Canarias Tradicional · 500 g/.test(await page.locator(".sync-table tbody tr:not([hidden])").textContent()));
      await search.fill("armino");
      check(`${device}: buscar sin tilde («armino») encuentra Armiño`, await visible() >= 1 && (await page.locator(".sync-table tbody tr:not([hidden])").allTextContents()).every((t) => /Armiño/.test(t)));
      await search.fill("");
      await page.selectOption('.sync-filters select[aria-label="Filtrar por marca"]', "Canarias");
      const canariasRows = await page.locator(".sync-table tbody tr:not([hidden])").allTextContents();
      check(`${device}: filtro por marca (Canarias)`, canariasRows.length > 0 && canariasRows.every((t) => /Canarias/.test(t)), canariasRows.length);
      await page.selectOption('.sync-filters select[aria-label="Filtrar por marca"]', "");
      await page.selectOption('.sync-filters select[aria-label="Filtrar por tipo de cambio"]', "baja");
      check(`${device}: filtro «Disminuciones»`, await visible() === down && down > 0, [await visible(), down]);
      await page.selectOption('.sync-filters select[aria-label="Filtrar por tipo de cambio"]', "sube");
      check(`${device}: filtro «Aumentos»`, await visible() > 0 && await page.locator(".sync-table tbody tr:not([hidden]) .sync-down").count() === 0);
      await page.selectOption('.sync-filters select[aria-label="Filtrar por tipo de cambio"]', "alertas");
      const withAlerts = await visible();
      check(`${device}: filtro «Con alertas» (${exp.alertas})`, withAlerts === exp.alertas && withAlerts > 0, [withAlerts, exp]);
      check(`${device}: contador «Mostrando ${exp.alertas} de ${total}»`, new RegExp(`Mostrando ${exp.alertas} de ${total}`).test(await page.locator(".sync-count").textContent()));
      await page.selectOption('.sync-filters select[aria-label="Filtrar por tipo de cambio"]', "limpias");
      check(`${device}: filtro «Sin alertas»`, await visible() === total - exp.alertas, await visible());
      check(`${device}: el filtro coincide con «Seleccionar los N sin alertas»`, new RegExp(`Seleccionar los ${total - exp.alertas} sin alertas`).test(await page.locator(".panel-head").textContent()));
      await page.selectOption('.sync-filters select[aria-label="Filtrar por tipo de cambio"]', "");

      // Celular: nada se sale de la pantalla salvo la tabla (que se desplaza dentro de su caja)
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      check(`${device}: la página no se desborda a lo ancho`, overflow <= 1, overflow);
      const tb = await page.locator(".sync-filters").boundingBox();
      check(`${device}: buscador y filtros entran en pantalla`, tb && tb.x >= 0 && tb.x + tb.width <= viewport.width + 1, tb);
      await page.screenshot({ path: path.join(SHOTS, `${device}-pendientes.png`), fullPage: device === "escritorio" });

      if (device === "escritorio") {
        // Aplicar los sin alertas → aparece la última actualización aplicada
        const cleanN = Number((await page.locator("text=/Seleccionar los \\d+ sin alertas/").textContent()).match(/\d+/)[0]);
        await page.click("text=/Seleccionar los \\d+ sin alertas/");
        await page.click(".sync-bulk .btn-primary");
        await page.click("text=Confirmar y aplicar");
        await page.waitForSelector("text=Última actualización de precios aplicada en povmatero", { timeout: 30000 });
        const applied = await page.locator(".sync-applied").textContent();
        check("después de aplicar: fecha, cantidad y «aprobada a mano»", /\d{1,2}\/\d{1,2}\/\d{2}/.test(applied) && new RegExp(`${cleanN} precios`).test(applied) && /aprobada a mano/.test(applied), applied);
        check("…y la última consulta sigue mostrándose aparte", /Última consulta al mayorista:/.test(await page.locator("#sync-consult").locator("..").textContent()));

        // Historial con colores y filtros
        await page.goto(`${srv.origin}/admin/#/sincronizacion-mayorista?tab=historial`);
        await page.waitForSelector(".sync-filters");
        check("historial: variaciones con color", await page.locator(".sync-table .sync-up, .sync-table .sync-down").count() > 0);
        await page.locator('.sync-filters input[type="search"]').fill("canarias");
        const h = await page.locator(".sync-table tbody tr:not([hidden])").allTextContents();
        check("historial: buscador", h.length > 0 && h.every((t) => !/Presentación|Armiño|Baldo/.test(t)) , h.length);

        // Confirmación explicativa de la aplicación automática
        await page.goto(`${srv.origin}/admin/#/sincronizacion-mayorista`);
        await page.waitForSelector("#sync-consult");
        await page.locator("label", { hasText: "Aplicación automática" }).locator("input").click();
        const box = await page.locator(".confirm-box").textContent();
        check("confirmación: explica qué se aplica, qué queda pendiente, que no toca stock y cómo revertir",
          /¿Activar la aplicación automática/.test(box) && /× 1,20/.test(box) && /mayores al 25 %/.test(box) && /agotadas/.test(box) && /precio manual/.test(box) && !/solo actualizan el costo/.test(box) && /stock/.test(box) && /revertir/.test(box), box);
        check("confirmación: hasta confirmar sigue apagada", (await srv.db.root.query("select auto_apply from public.supplier_sync_settings")).rows[0].auto_apply === false);
        await page.screenshot({ path: path.join(SHOTS, "escritorio-confirmacion.png"), fullPage: false });
        await page.click(".confirm-box button:has-text(\"Cancelar\")");
      } else {
        await page.locator("label", { hasText: "Aplicación automática" }).locator("input").click();
        const box = await page.locator(".confirm-box").boundingBox();
        check("celular: la confirmación entra en pantalla", box && box.width <= viewport.width, box);
        await page.screenshot({ path: path.join(SHOTS, "celular-confirmacion.png"), fullPage: false });
      }
      await ctx.close();
    }
    check("sin errores de consola", errors.length === 0, errors);
  } catch (e) {
    fail++;
    console.error("FALLA inesperada:", e);
  } finally {
    await browser.close();
    await srv.close();
    fs.rmSync(path.join(__dirname, "pgdata-ui-test"), { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  }
  console.log(`\nCapturas: ${SHOTS}\n${ok} OK · ${fail} falla(s)`);
  process.exitCode = fail ? 1 : 0;
})();
