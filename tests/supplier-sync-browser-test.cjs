// «Sincronización mayorista» en Chrome real contra la base AISLADA local
// (tests/supplier-sync-local.cjs). El mayorista se simula con sus páginas del
// 2026-12-09. Bloquea toda red externa salvo jsDelivr (SDK de Supabase) y
// Google Fonts.
//
//   PW=<carpeta con node_modules> node tests/supplier-sync-browser-test.cjs [carpeta de capturas]
"use strict";
const path = require("path"), fs = require("fs");
const H = require("./supplier-sync-helpers.cjs");
const L = require("./supplier-sync-local.cjs");
const { chromium } = require(require.resolve("playwright-core", { paths: [process.env.PW] }));

const SHOTS = process.argv[2] || path.join(require("os").tmpdir(), "supplier-sync-shots");
fs.mkdirSync(SHOTS, { recursive: true });
let ok = 0, fail = 0;
const check = (n, c, d = "") => { c ? ok++ : fail++; console.log(`${c ? "OK   " : "FALLA"} ${n}${!c && d !== "" ? "  → " + JSON.stringify(d) : ""}`); };
const yerbaPrice = H.loadPanelYerbaPrice();
const DIR = path.join(__dirname, `pgdata-browser-${Date.now()}`);

(async () => {
  const fx = H.supplierPages();
  let pages = fx.pages;
  const srv = await L.start({ port: 5182, reset: true, dir: DIR, pgPort: 54352, quiet: true,
    supplierFetchOverride: (url, init) => H.supplierFetch({ pages, robots: fx.robots })(url, init) });
  const q = async (sql, p) => (await srv.db.root.query(sql, p)).rows;
  const browser = await chromium.launch({ executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe" });
  const errors = [];
  try {
    const ctx = await browser.newContext({ viewport: { width: 1360, height: 900 }, locale: "es-AR" });
    await ctx.route("**/*", (route) => {
      const u = new URL(route.request().url());
      if (u.hostname === "localhost" || u.hostname === "cdn.jsdelivr.net" || /fonts\.(googleapis|gstatic)\.com$/.test(u.hostname)) return route.continue();
      return route.abort();
    });
    // Registro de avisos (el panel reutiliza un solo elemento .toast).
    await ctx.addInitScript(() => {
      window.__toasts = [];
      new MutationObserver((muts) => {
        for (const m of muts) {
          const el = m.target.nodeType === 1 ? m.target : m.target.parentElement;
          if (el?.classList?.contains("toast")) window.__toasts.push(el.textContent);
        }
      }).observe(document, { subtree: true, childList: true, characterData: true });
    });
    const page = await ctx.newPage();
    let seen = 0;
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });

    async function login(email) {
      seen = 0;
      await page.goto(`${srv.origin}/admin/`);
      await page.fill('#loginForm input[type="email"]', email);
      await page.fill('#loginForm input[type="password"]', L.PASSWORD);
      await page.click("#loginButton");
    }
    async function toast() {
      await page.waitForFunction((n) => window.__toasts.length > n, seen, { timeout: 60000 });
      const all = await page.evaluate(() => window.__toasts);
      seen = all.length;
      return all.at(-1) ?? "";
    }
    const goto = async (hash) => {
      await page.goto(`${srv.origin}/admin/${hash}`);
      await page.waitForSelector(".page-header");
      if (hash.startsWith("#/sincronizacion")) await page.waitForSelector("#sync-consult");
      seen = await page.evaluate(() => window.__toasts.length);   // un cambio de #hash no recarga la página
    };

    await login(H.USERS.admin.email);
    await page.waitForSelector('[data-nav][href="#/sincronizacion-mayorista"]', { timeout: 30000 });
    check("la sección aparece en el menú lateral", await page.locator('.side-nav [href="#/sincronizacion-mayorista"]').isVisible());
    await page.click('.side-nav [href="#/sincronizacion-mayorista"]');
    await page.waitForSelector("#sync-consult");
    const consultText = await page.locator("#sync-consult").locator("..").textContent();
    const applyText = await page.locator("#sync-apply").locator("..").textContent();
    check("separa CONSULTAR («no cambia nada») de APLICAR («solo lo que aprobás»)", /No cambia nada en povmatero/.test(consultText) && /solo de lo que aprobás/.test(applyText));
    check("sin consultas todavía: lo dice", /Todavía no se consultó/.test(consultText));
    await page.screenshot({ path: path.join(SHOTS, "01-inicio.png"), fullPage: true });

    // Consultar
    const before = await q("select v.id, v.price, c.cost from public.product_variants v left join public.variant_costs c on c.variant_id = v.id order by v.id");
    await page.click("text=Consultar precios ahora");
    const t1 = await toast();
    check("consultar: «108 de 108 productos · 46 cambios pendientes»", /108 de 108/.test(t1) && /46 cambios pendientes/.test(t1), t1);
    await page.waitForSelector(".sync-table tbody tr");
    const after = await q("select v.id, v.price, c.cost from public.product_variants v left join public.variant_costs c on c.variant_id = v.id order by v.id");
    check("consultar no cambió ningún precio ni costo", JSON.stringify(before) === JSON.stringify(after));
    const rows = await page.locator(".sync-table tbody tr").count();
    check("46 cambios propuestos en Pendientes", rows === 46, rows);
    const baldoRow = page.locator(".sync-table tbody tr", { hasText: "Baldo Uruguaya · 1 kg" });
    const baldoText = await baldoRow.textContent();
    check("fila: costo anterior/nuevo, precio anterior/nuevo y variación", /\$\s?9\.916/.test(baldoText) && /\$\s?10\.531/.test(baldoText) && /\$\s?11\.900/.test(baldoText) && /\$\s?12\.650/.test(baldoText) && /\+6,2 %/.test(baldoText), baldoText);
    const agotada = await page.locator(".sync-table tbody tr", { hasText: "Armiño Clásica · 1 kg" }).textContent();
    check("agotada: alerta visible", /Agotada en el mayorista/.test(agotada));
    const manual = await page.locator(".sync-table tbody tr", { hasText: "Sara Espléndida · 1 kg" }).textContent();
    check("precio manual: «se respeta» y opción de usar fórmula", /se respeta/.test(manual) && /Usar fórmula/.test(manual));
    check("Sara Compuesta 500 g no aparece en pendientes", !(await page.locator(".sync-table tbody tr", { hasText: "Sara Compuesta · 500 g" }).count()));
    await page.screenshot({ path: path.join(SHOTS, "02-pendientes.png"), fullPage: true });

    // Aprobar uno individual
    await baldoRow.locator("text=Aprobar").click();
    await page.waitForSelector(".confirm-box");
    check("aprobar pide confirmación y explica que cambia la tienda", /Cambia costo y precio de venta/.test(await page.locator(".confirm-box").textContent()));
    await page.click("text=Confirmar y aplicar");
    const t2 = await toast();
    const b1 = (await q("select v.price, c.cost from public.product_variants v join public.variant_costs c on c.variant_id = v.id where v.id = 71"))[0];
    check("aprobado individual aplicado en la base", /1 cambio aplicado/.test(t2) && Number(b1.cost) === 10531 && Number(b1.price) === 12650, [t2, b1]);

    // Aprobar en conjunto los sin alertas
    await page.waitForSelector(".sync-table tbody tr");
    await page.click("text=/Seleccionar los \\d+ sin alertas/");
    const label = await page.locator(".sync-bulk .btn-primary").textContent();
    await page.click(".sync-bulk .btn-primary");
    await page.click("text=Confirmar y aplicar");
    const t3 = await toast();
    // 37: los 38 de antes menos Sara Espléndida 1 kg (precio manual: ahora es alerta).
    check(`aprobar en conjunto (${label.trim()})`, /Aprobar 37 /.test(label) && /37 cambios aplicados/.test(t3), [label, t3]);
    const r83 = (await q("select v.price, c.cost from public.product_variants v join public.variant_costs c on c.variant_id = v.id where v.id = 83"))[0];
    check("precio manual (Sara Espléndida) NO entra en «sin alertas»: queda pendiente, costo y precio intactos", Number(r83.price) === 16400 && Number(r83.cost) === 13000
      && (await q("select count(*)::int n from public.supplier_price_changes where variant_id = 83 and status = 'pendiente'"))[0].n === 1, r83);
    const wrong = await q(`select c.variant_id from public.supplier_price_changes c join public.product_variants v on v.id = c.variant_id
                            join public.variant_costs vc on vc.variant_id = c.variant_id where c.status = 'aplicado' and (vc.cost <> c.new_cost or v.price <> c.new_price)`);
    check("todo lo aplicado coincide con la propuesta", wrong.length === 0, wrong);

    // Precio manual con «usar fórmula»
    const row90 = page.locator(".sync-table tbody tr", { hasText: "Verdecita · 500 g" });
    check("sin costo anterior: alerta visible", /Sin costo anterior/.test(await row90.textContent()));
    await row90.locator("text=Usar fórmula").click();
    await page.locator(".sync-table tbody tr", { hasText: "Verdecita · 500 g" }).locator("text=Aprobar").click();
    await page.click("text=Confirmar y aplicar");
    await toast();
    const r90 = (await q("select v.price, c.cost from public.product_variants v join public.variant_costs c on c.variant_id = v.id where v.id = 90"))[0];
    check("precio manual + «usar fórmula» → precio = costo × 1,20 ↑ $50", Number(r90.cost) === 3638 && Number(r90.price) === yerbaPrice(3638), r90);

    // Descartar
    await page.locator(".sync-table tbody tr", { hasText: "Uruguay · 500 g" }).locator("text=Descartar").click();
    check("descartar", /1 cambio descartado/.test(await toast()));

    // Conflicto en vivo: alguien cambia el costo a mano
    await srv.db.root.query("update public.variant_costs set cost = cost + 1 where variant_id = 99");
    await goto("#/sincronizacion-mayorista");
    await page.waitForSelector(".sync-table tbody tr");
    const r99 = await page.locator(".sync-table tbody tr", { hasText: "Armiño Clásica · 1 kg" }).textContent();
    check("el panel avisa que cambió desde la consulta", /Cambió desde la consulta/.test(r99));
    await page.locator(".sync-table tbody tr", { hasText: "Armiño Clásica · 1 kg" }).locator("text=Aprobar").click();
    await page.click("text=Confirmar y aplicar");
    check("al aprobar: conflicto, no se aplica", /conflicto/.test(await toast()));
    await page.waitForSelector("text=Conflictos recientes");

    // Historial y revertir
    await goto("#/sincronizacion-mayorista?tab=historial");
    const hist = await page.locator(".sync-table").first().textContent();
    check("historial de consultas con resultado y cantidades", /Completa/.test(hist) && /108 \/ 108/.test(hist), hist.slice(0, 200));
    const revRow = page.locator(".sync-table").nth(1).locator("tbody tr", { hasText: "Baldo Uruguaya · 1 kg" });
    await revRow.locator("text=Revertir").click();
    await revRow.locator(".btn-primary", { hasText: "Revertir" }).click();
    const t4 = await toast();
    const rb = (await q("select v.price, c.cost from public.product_variants v join public.variant_costs c on c.variant_id = v.id where v.id = 71"))[0];
    check("revertir restaura costo y precio", /revertido/.test(t4) && Number(rb.cost) === 9916 && Number(rb.price) === 11900, [t4, rb]);
    await srv.db.root.query("update public.product_variants set price = 99950 where id = 6");
    await goto("#/sincronizacion-mayorista?tab=historial");
    const rr = page.locator(".sync-table").nth(1).locator("tbody tr", { hasText: "Canarias Tradicional · 1 kg" });
    await rr.locator("text=Revertir").click();
    await rr.locator(".btn-primary", { hasText: "Revertir" }).click();
    check("revertir algo cambiado a mano después → no se pisa", /no se revirtió/i.test(await toast()));
    await page.screenshot({ path: path.join(SHOTS, "03-historial.png"), fullPage: true });

    // Vinculaciones
    await goto("#/sincronizacion-mayorista?tab=vinculaciones");
    const linksText = await page.locator(".segmented").nth(1).textContent();
    check("vinculaciones: 46 vinculadas, 1 excluida, 0 sin vincular", /Vinculadas \(46\)/.test(linksText) && /Excluidas \(1\)/.test(linksText) && /Sin vincular \(0\)/.test(linksText), linksText);
    const sara = await page.locator("tbody tr", { hasText: "Sara Compuesta · 500 g" }).textContent();
    check("Sara Compuesta 500 g: excluida con su motivo", /Excluida/.test(sara) && /no la vende en 500 g/.test(sara));
    // Quitar y volver a vincular Pindaré 500 g eligiendo de la lista
    const ver = page.locator("tbody tr", { hasText: "Pindaré · 500 g" });
    await ver.locator("text=Quitar").click();
    await toast();
    await srv.db.root.query("update public.variant_costs set cost = 4000 where variant_id = 92");
    await goto("#/sincronizacion-mayorista?tab=vinculaciones&f=sin");
    const verRow = page.locator("tbody tr", { hasText: "Pindaré · 500 g" });
    const opts = await verRow.locator("select option").allTextContents();
    check("sin vincular: sugiere candidatos del mismo peso, el correcto primero", /Y018 · Yerba Pindaré 500 gr/.test(opts[1] ?? "") && opts.slice(1).every((o) => /500/i.test(o)), opts.slice(0, 4));
    await verRow.locator("select").selectOption({ index: 1 });
    await verRow.locator("button", { hasText: /^Vincular$/ }).click();
    check("vincular desde el panel crea la propuesta", /Revisá la propuesta/.test(await toast()));
    check("…sin cambiar precios todavía", (await q("select count(*)::int n from public.supplier_price_changes where variant_id = 92 and status = 'pendiente'"))[0].n === 1);
    await page.screenshot({ path: path.join(SHOTS, "04-vinculaciones.png"), fullPage: true });

    // Precios del mayorista
    await goto("#/sincronizacion-mayorista?tab=mayorista");
    await page.fill('input[type="search"]', "baldo 1 kg");
    const sup = await page.locator(".sync-table tbody").textContent();
    check("precios del mayorista: precio unitario y descuento «no se aplica»", /\$\s?10\.531/.test(sup) && /no se aplica/.test(sup));
    await page.locator(".sync-table tbody tr").first().locator("text=Historial").click();
    await page.waitForSelector(".sync-hist li");
    check("historial de precios de un producto del mayorista", (await page.locator(".sync-hist li").count()) >= 1);
    await goto("#/sincronizacion-mayorista?tab=mayorista&f=accesorios");
    check("accesorios (latas) listados como excluidos", (await page.locator(".sync-table tbody tr").count()) === 4 && /no se sincroniza/.test(await page.locator(".sync-table tbody").textContent()));
    await page.screenshot({ path: path.join(SHOTS, "05-mayorista.png"), fullPage: true });

    // Alertas: producto vinculado que desaparece + incompleto
    await srv.db.root.query("update public.supplier_sync_runs set started_at = started_at - interval '1 day'");
    pages = fx.pages.map((h) => H.setDeclared(H.removeProduct(h, 350694112), 107));
    await goto("#/sincronizacion-mayorista");
    await page.click("text=Consultar precios ahora");
    await toast();
    await page.waitForSelector(".sync-alerts");
    check("alerta: Rei Verde Premium 1 kg ya no aparece, se conserva su precio", /Rei Verde Premium · 1 kg/.test(await page.locator(".sync-alerts").textContent()) && /Se conserva su precio/.test(await page.locator(".sync-alerts").textContent()));
    await srv.db.root.query("update public.supplier_sync_runs set started_at = started_at - interval '1 day'");
    pages = fx.pages.map((h) => H.removeProduct(h, 350694135));
    await goto("#/sincronizacion-mayorista");
    await page.click("text=Consultar precios ahora");
    check("consulta incompleta: avisa que no se cambió nada", /incompleta/i.test(await toast()));
    await page.waitForSelector(".sync-alerts");
    check("…y queda en «Para revisar»", /incompleta/.test(await page.locator(".sync-alerts").textContent()));
    await page.screenshot({ path: path.join(SHOTS, "06-alertas.png"), fullPage: true });
    await page.click("text=Consultar precios ahora");
    check("dos consultas seguidas: «esperá un momento»", /2 minutos/.test(await toast()));

    // Configuración
    await goto("#/sincronizacion-mayorista");
    await page.locator("label", { hasText: "Aplicación automática" }).locator("input").click();
    await page.waitForSelector(".confirm-box");
    await page.click(".confirm-box button:has-text(\"Activar\")");
    check("activar aplicación automática pide confirmación y se guarda", /activada/.test(await toast()) && (await q("select auto_apply from public.supplier_sync_settings"))[0].auto_apply === true);
    await page.locator("label", { hasText: "Aplicación automática" }).locator("input").uncheck();
    await toast();
    const fetchBox = page.locator("label", { hasText: "Consulta automática" }).locator("input");
    check("la consulta automática empieza apagada", !(await fetchBox.isChecked()));
    await fetchBox.check();
    check("activar la consulta automática se guarda", /activada/i.test(await toast()) && (await q("select auto_fetch from public.supplier_sync_settings"))[0].auto_fetch === true);
    await fetchBox.uncheck();
    await toast();
    const st = (await q("select auto_fetch, auto_apply from public.supplier_sync_settings"))[0];
    check("desactivar consulta y aplicación automáticas", st.auto_fetch === false && st.auto_apply === false, st);
    const cron = await (await fetch(`${srv.origin}/__local/cron`)).json();
    check("con la consulta automática apagada, la tarea diaria no consulta", cron.skip === "desactivada", cron);

    // Celular
    await page.setViewportSize({ width: 390, height: 844 });
    await goto("#/sincronizacion-mayorista");
    await page.screenshot({ path: path.join(SHOTS, "07-celular.png"), fullPage: true });
    check("celular: los dos bloques se apilan", (await page.locator(".sync-split").evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(" ").length)) === 1);
    await goto("#/mas");
    check("celular: está en «Más»", await page.locator('.task-list [href="#/sincronizacion-mayorista"]').isVisible());

    // Otras pantallas siguen funcionando con la base local (importador, inventario)
    await page.setViewportSize({ width: 1360, height: 900 });
    await goto("#/importar-precios");
    check("Importar precios sigue cargando", /productos tienen SKU/.test(await page.locator("main").textContent({ timeout: 20000 })));
    check("sin errores de JavaScript", errors.length === 0, errors.slice(0, 5));

    // Un cliente (no admin)
    const page2 = await (await browser.newContext()).newPage();
    await page2.route("**/*", (route) => (/localhost|jsdelivr|fonts/.test(route.request().url()) ? route.continue() : route.abort()));
    const tok = await (await fetch(`${srv.origin}/sb/auth/v1/token?grant_type=password`, { method: "POST", headers: { apikey: srv.keys.anon, "content-type": "application/json" }, body: JSON.stringify({ email: H.USERS.cliente.email, password: L.PASSWORD }) })).json();
    const r403 = await fetch(`${srv.origin}/api/sync-mayorista`, { method: "POST", headers: { authorization: `Bearer ${tok.access_token}` } });
    check("un cliente no puede consultar (403)", r403.status === 403);
    const rows403 = await (await fetch(`${srv.origin}/sb/rest/v1/supplier_price_changes?select=id`, { headers: { apikey: srv.keys.anon, authorization: `Bearer ${tok.access_token}` } })).json();
    check("un cliente no ve propuestas ni costos", Array.isArray(rows403) && rows403.length === 0);
    const anonRes = await fetch(`${srv.origin}/sb/rest/v1/supplier_products?select=id`, { headers: { apikey: srv.keys.anon } });
    check("anónimo: sin acceso al catálogo del mayorista", anonRes.status === 401 || anonRes.status === 403);
    await page2.close();
  } catch (e) {
    fail++;
    console.error("FALLA inesperada:", e);
    await browser.contexts()[0]?.pages()[0]?.screenshot({ path: path.join(SHOTS, "error.png"), fullPage: true }).catch(() => {});
  } finally {
    await browser.close();
    await srv.close();
    try { fs.rmSync(DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }); } catch { /* Windows: se borra en la próxima */ }
  }
  console.log(`\nCapturas: ${SHOTS}`);
  console.log(`${ok} OK · ${fail} falla(s)`);
  process.exitCode = fail ? 1 : 0;
})();
