// Pedidos a proveedor (disponibilidad, costo, peso y mensaje), valor de
// reposición en Inicio y marca en minúsculas: el panel real en Chrome contra una
// base AISLADA. Escritorio y celular.
//   PW=<carpeta con node_modules> node tests/replenishment-browser-test.cjs [capturas]
"use strict";
const fs = require("fs"), path = require("path"), os = require("os");
const H = require("./supplier-sync-helpers.cjs");
const L = require("./supplier-sync-local.cjs");
const { chromium } = require(require.resolve("playwright-core", { paths: [process.env.PW] }));
const OUT = process.argv[2] ?? path.join(os.tmpdir(), "replenishment");
fs.mkdirSync(OUT, { recursive: true });
let ok = 0, fail = 0;
const check = (n, c, d = "") => { c ? ok++ : fail++; console.log(`${c ? "OK   " : "FALLA"} ${n}${!c && d !== "" ? "  → " + JSON.stringify(d) : ""}`); };
const flat = (s) => String(s).replace(/[\s\u00a0\u202f]+/g, " ").trim();
const ars = (n) => flat(new Intl.NumberFormat("es-AR", { style: "currency", currency: "ARS", minimumFractionDigits: 0, maximumFractionDigits: 2 }).format(n));

(async () => {
  const srv = await L.start({ port: 5186, demo: true, dir: path.join(__dirname, "pgdata-browser-replenishment"), pgPort: 54366, quiet: true });
  const d = srv.demo;
  const one = async (sql, p) => (await srv.db.root.query(sql, p)).rows[0];
  const browser = await chromium.launch({ executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe" });
  const errors = [], external = [];
  const costOf = async (v) => Number((await one("select unit_cost from private.replenishment_costs(array[$1::bigint])", [v])).unit_cost);
  async function open(viewport) {
    const ctx = await browser.newContext({ viewport, locale: "es-AR", isMobile: viewport.width < 700, hasTouch: viewport.width < 700 });
    await ctx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: srv.origin });
    await ctx.route("**/*", (route) => {
      const u = new URL(route.request().url());
      if (u.hostname === "localhost" || u.hostname === "cdn.jsdelivr.net" || /fonts\.(googleapis|gstatic)\.com$/.test(u.hostname)) return route.continue();
      external.push(u.hostname); return route.abort();
    });
    const page = await ctx.newPage();
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });
    page.calls = [];
    page.on("request", (r) => { const u = new URL(r.url()); if (u.pathname.startsWith("/sb/rest") || u.pathname.startsWith("/api/")) page.calls.push(r.method() + " " + u.pathname); });
    await page.goto(`${srv.origin}/admin/`);
    await page.waitForSelector("#loginForm", { state: "visible" });
    page.loginBrand = await page.locator(".login-head .admin-wordmark").innerText();
    await page.fill('#loginForm input[type="email"]', H.USERS.admin.email);
    await page.fill('#loginForm input[type="password"]', L.PASSWORD);
    await page.click("#loginButton");
    await page.waitForSelector(".stats", { timeout: 30000 });
    return { ctx, page };
  }
  const go = async (page, hash, sel) => { await page.goto(`${srv.origin}/admin/${hash}`); await page.waitForSelector(sel, { timeout: 30000 }); };
  const all = (page) => page.click('.sp-chip:has-text("Todas")');
  const row = (page, v) => page.locator(`.sp-row[data-variant="${v}"]`);
  const setQty = async (page, v, n) => { await row(page, v).locator(".sp-qty").fill(String(n)); await row(page, v).locator(".sp-qty").dispatchEvent("change"); };
  const tot = async (page, k) => flat(await page.locator(`.sp-totals [data-total="${k}"]`).textContent());
  const text = async (loc) => flat(await loc.textContent());

  try {
    const { page } = await open({ width: 1360, height: 900 });

    // ---------- Inicio: valor de reposición ----------
    const tile = async (p = page) => text(p.locator(".stat", { hasText: "Valor de reposición de yerbas" }));
    const expected = async () => Number((await one("select sum(v.stock * rc.unit_cost) x from private.replenishment_costs() rc join public.product_variants v on v.id = rc.variant_id where v.is_active and v.track_stock")).x);
    const v0 = await expected();
    check("Inicio: «Valor de reposición de yerbas» = Σ stock × costo de reposición", (await tile()).startsWith(ars(v0)), [await tile(), v0]);
    const mate = await one("select sum(v.stock * c.cost) x from public.product_variants v join public.variant_costs c on c.variant_id = v.id where v.id = $1", [H.MATE_VARIANT]);
    check("Inicio: mates y accesorios siguen a su costo registrado, aparte", (await tile()).includes(`Mates y accesorios a costo: ${ars(Number(mate.x))}`), await tile());
    check("Inicio: avisa la yerba con stock y sin costo", /1 presentación con stock no suma: falta el costo/.test(await tile()), await tile());
    check("Inicio: una sola tarjeta de mercadería (sin duplicar)", await page.locator(".stat", { hasText: /valor/i }).count() === 1 && await page.locator(".stats .stat").count() === 4);
    await page.screenshot({ path: OUT + "/1-inicio.png" });
    const changes = [
      ["una venta", async () => { const r = await srv.db.as("admin", "select public.admin_create_sale($1::jsonb, null, 'Prueba', null, gen_random_uuid()) r", [JSON.stringify([{ variant_id: 6, quantity: 1 }])]); if (!r.ok) throw new Error(r.message); }],
      ["un ajuste de stock", () => srv.db.root.query("insert into public.inventory_movements (variant_id, movement_type, quantity, reason) values (5, 'entrada', 4, 'prueba')")],
      ["un costo manual", () => srv.db.root.query("update public.variant_costs set cost = 5200 where variant_id = 86")],
      ["un precio nuevo del mayorista", () => srv.db.root.query("update public.supplier_products set unit_price = unit_price + 150 where id = $1", [d.sp.trad500])],
    ];
    let prev = v0;
    for (const [label, fn] of changes) {
      await fn();
      const now = await expected();
      await go(page, "#/mas", ".page-header"); await go(page, "#/inicio", ".stats");
      check(`Inicio: se actualiza con ${label}`, now !== prev && (await tile()).startsWith(ars(now)), [prev, now, await tile()]);
      prev = now;
    }

    // ---------- Pedido a proveedor ----------
    page.calls.length = 0;
    await go(page, "#/stock-rapido?tab=proveedor", ".sp-grid .sp-card");
    await page.waitForSelector(".supplier-card");
    check("pocas consultas: 4 lecturas y ninguna al mayorista", page.calls.filter((c) => !/^(OPTIONS|HEAD)/.test(c)).length === 4 && !page.calls.some((c) => c.includes("/api/")), page.calls);
    check("muestra cuándo fue la última consulta al mayorista", /Última consulta al mayorista: \d+ \S+ ?,? \d\d:\d\d/.test(await text(page.locator(".sp-consult"))), await text(page.locator(".sp-main")).then((t) => t.slice(0, 120)));
    await all(page);
    const r6 = await text(row(page, 6));
    check("fila: presentación, stock propio, disponibilidad y costo actualizado", /1 kg/.test(r6) && /Stock propio \d+/.test(r6) && /Disponible en el mayorista/.test(r6) && r6.includes(`${ars(d.price2)} c/u`), r6);
    check("rebajada: costo rebajado vigente", (await text(row(page, 5))).includes(`${ars(await costOf(5))} c/u`));
    check("agotada: alerta visible", await row(page, 99).locator(".sp-av-red").isVisible() && /Agotada en el mayorista/.test(await text(row(page, 99))));
    check("sin vinculación: se distingue y el costo figura como manual", /Sin vinculación automática/.test(await text(row(page, 86))) && /costo manual/.test(await text(row(page, 86))));
    check("ya no aparece: sin confirmar y costo estimado", /Ya no aparece en el mayorista/.test(await text(row(page, 70))) && /estimado: último precio conocido/.test(await text(row(page, 70))), await text(row(page, 70)));
    check("costo desconocido: lo dice", /Costo desconocido/.test(await text(row(page, d.extra.noCost))));
    await page.screenshot({ path: OUT + "/2-armar.png" });

    // Peso y bultos: los cuatro ejemplos del pedido
    for (const [half, one_, kg, txt] of [[1, 17, "17,5 kg", "Faltan 2,5 kg para el mínimo de 20 kg"], [0, 20, "20 kg", "Equivale a 1 bulto"], [1, 32, "32,5 kg", "Equivale a 1 bulto completo + 12,5 kg"], [0, 40, "40 kg", "Equivale a 2 bultos"], [1, 40, "40,5 kg", "Equivale a 2 bultos completos + 0,5 kg"]]) {
      await setQty(page, 5, half); await setQty(page, 6, one_);
      check(`${kg}: «${txt}»`, await tot(page, "kg") === kg && await tot(page, "bundles") === txt, [await tot(page, "kg"), await tot(page, "bundles")]);
    }
    // Costo en vivo
    await setQty(page, 5, 3); await setQty(page, 6, 2);
    const c5 = await costOf(5), c6 = await costOf(6), c99 = await costOf(99), c70 = await costOf(70);
    check("subtotal por presentación en la fila", (await text(row(page, 5))).includes(`Subtotal ${ars(c5 * 3)}`), await text(row(page, 5)));
    check("costo total estimado", await tot(page, "cost") === ars(c5 * 3 + c6 * 2), await tot(page, "cost"));
    await row(page, 6).locator('[aria-label^="Uno más"]').click();
    check("se actualiza al tocar +", await tot(page, "cost") === ars(c5 * 3 + c6 * 3) && await tot(page, "kg") === "4,5 kg", await tot(page, "cost"));
    await setQty(page, 99, 2); await setQty(page, 70, 4); await setQty(page, 86, 1);
    const box = await text(page.locator(".sp-totals"));
    check("agotadas: se pueden agregar y su importe va aparte", box.includes(`Agotadas en el mayorista${ars(c99 * 2)}`) && await row(page, 99).locator(".sp-out-note").isVisible(), box);
    check("sin confirmar: importe aparte (ya no aparece + sin vincular)", box.includes(`Disponibilidad sin confirmar${ars(c70 * 4 + 5200)}`), box);
    check("costos manuales o estimados: importe aparte", box.includes(`Con costo manual o estimado${ars(c70 * 4 + 5200)}`), box);
    const total = c5 * 3 + c6 * 3 + c99 * 2 + c70 * 4 + 5200;
    check("sin faltantes: el total no dice «incompleto»", await tot(page, "cost") === ars(total) && !/incompleto/.test(box));
    await setQty(page, d.extra.noCost, 2); await setQty(page, d.extra.noWeight, 1);
    const box2 = await text(page.locator(".sp-totals"));
    check("costo desconocido: advierte que el total está incompleto", /Total incompleto: falta el costo de 1 presentación \(2 unidades\)/.test(box2) && await tot(page, "cost") === `${ars(total + 7000)} (incompleto)`, box2);
    check("peso desconocido: advierte que el peso está incompleto", /Peso incompleto: 1 presentación no indica su peso/.test(box2), box2);
    check("unidades y presentaciones", box2.includes("7 presentaciones16 unidades"), box2);
    await page.locator('.sp-row[data-variant="90"]').scrollIntoViewIfNeeded(); await page.waitForTimeout(400);
    check("escritorio: los totales siguen a la vista al bajar", await page.locator(".sp-totals").evaluate((el) => { const r = el.getBoundingClientRect(); return r.top >= 0 && r.top < innerHeight - 60; }));
    await page.screenshot({ path: OUT + "/3-totales.png" });

    // Mensaje
    await page.fill('[aria-label="Proveedor (interno)"]', "Distribuidora Sur");
    await page.fill('[aria-label="Nota interna"]', "pagar el viernes");
    const msg = await page.locator(".msg-preview").inputValue();
    const lines = msg.split("\n");
    check("mensaje: empieza exactamente «Hola! Te paso el pedido de yerbas:»", lines[0] === "Hola! Te paso el pedido de yerbas:", lines[0]);
    check("mensaje: termina en la última yerba", /^• .+ × \d+$/.test(lines.at(-1)), lines.at(-1));
    check("mensaje: mantiene marcas y cantidades", msg.includes("\n\n*CANARIAS*\n• Tradicional 1 kg × 3\n• Tradicional 500 g × 3"), msg);
    check("mensaje: sin costos, kilos, totales, nota ni marca", !/\$|total|gracias|bulto|povmatero|viernes|Distribuidora|stock|agotad/i.test(msg) && lines.filter((l) => l.startsWith("•")).length === 7, msg);

    // Guardar
    const before = JSON.stringify(await one("select (select json_agg(x order by id) from (select id, price, stock from public.product_variants) x) v, (select json_agg(y order by variant_id) from (select variant_id, cost from public.variant_costs) y) c"));
    await page.click("text=Guardar pedido y copiar mensaje");
    await page.waitForFunction(() => /guardado/.test(document.querySelector(".toast")?.textContent ?? ""));
    check("guardar: informa el costo registrado", flat(await page.locator(".toast").textContent()).includes(`Costo registrado: ${ars(total + 7000)} (incompleto)`), await page.locator(".toast").textContent());
    check("guardar: copia el mismo mensaje", flat(await page.evaluate(() => navigator.clipboard.readText())) === flat(msg));
    check("guardar no cambia precios, costos ni stock", before === JSON.stringify(await one("select (select json_agg(x order by id) from (select id, price, stock from public.product_variants) x) v, (select json_agg(y order by variant_id) from (select variant_id, cost from public.variant_costs) y) c")));
    const id = Number((await one("select max(id) id from public.supplier_orders")).id);
    const card = (p, o) => p.locator(`.supplier-card[data-order="${o}"]`);
    await card(page, id).waitFor();
    await srv.db.root.query("update public.supplier_products set unit_price = unit_price + 2000 where id = $1", [d.sp.trad1kg]);
    await page.reload(); await card(page, id).waitFor();
    const hist = await text(card(page, id));
    check("historial: conserva los costos aunque el mayorista suba", hist.includes(`Costo registrado al guardarlo: ${ars(total + 7000)} (incompleto)`) && hist.includes(`${ars(c6)} c/u`), hist);
    check("historial: un pedido viejo dice que no tiene costos registrados", /10 kg · Sin costos registrados/.test(await text(card(page, d.oldOrder))), await text(card(page, d.oldOrder)));
    await card(page, id).scrollIntoViewIfNeeded(); await page.screenshot({ path: OUT + "/4-historial.png" });
    await card(page, id).locator("text=Confirmar pedido completo").click();
    await card(page, id).locator("text=Sí, sumar al stock").click();
    await page.waitForFunction(() => /Recepción confirmada/.test(document.querySelector(".toast")?.textContent ?? ""), null, { timeout: 8000 }).catch(async () => check("recepción", false, await text(card(page, id).locator(".form-error"))));
    await go(page, "#/inicio", ".stats");
    check("Inicio: se actualiza al ingresar una reposición", (await tile()).startsWith(ars(await expected())), await tile());

    // Desactualizado
    await srv.db.root.query("update public.supplier_sync_runs set started_at = started_at - interval '3 days'");
    await go(page, "#/stock-rapido?tab=proveedor", ".sp-grid .sp-card"); await all(page);
    check("desactualizado: aviso y disponibilidad sin confirmar", /Tiene más de 36 horas/.test(await text(page.locator(".sp-main > .notice-warn"))) && /Disponible al .* \(sin confirmar\)/.test(await text(row(page, 6))) && /Agotada en el mayorista al/.test(await text(row(page, 99))), await text(row(page, 6)));
    await page.screenshot({ path: OUT + "/5-desactualizado.png" });
    await srv.db.root.query("update public.supplier_sync_runs set started_at = started_at + interval '3 days'");

    // Panel nuevo con la base todavía sin migrar
    await page.route("**/rpc/admin_yerba_replenishment", (r) => r.fulfill({ status: 404, contentType: "application/json", body: '{"code":"PGRST202","message":"no existe"}' }));
    await go(page, "#/inicio", ".stats");
    await page.reload(); await page.waitForSelector(".stats");
    check("base sin migrar: Inicio muestra el valor a costo de siempre", /valor del stock a costo/.test(await text(page.locator(".stats"))));
    await go(page, "#/stock-rapido?tab=proveedor", ".sp-grid .sp-card");
    check("base sin migrar: se puede armar el pedido, con aviso", /Falta aplicar la migración/.test(await text(page.locator(".sp-main > .notice-warn"))));
    await page.unroute("**/rpc/admin_yerba_replenishment");

    // ---------- Marca en todo el panel ----------
    check("marca en el ingreso: «povmatero»", page.loginBrand === "povmatero", page.loginBrand);
    const orderId = (await one("select id from public.orders order by id desc limit 1")).id;
    const bad = [];
    for (const hash of ["#/inicio", "#/pedidos", `#/pedidos/${orderId}`, "#/productos", "#/inventario?tab=stock", "#/inventario?tab=precios", "#/inventario?tab=movimientos", "#/stock-rapido", "#/stock-rapido?tab=proveedor", "#/stock-rapido?tab=venta", "#/avisos", "#/notificaciones", "#/clientes", "#/estadisticas", "#/importar-precios", "#/sincronizacion-mayorista", "#/sincronizacion-mayorista?tab=vinculaciones", "#/sincronizacion-mayorista?tab=mayorista", "#/sincronizacion-mayorista?tab=historial", "#/gondola", "#/optimizar-imagenes", "#/imagenes", "#/revision", "#/mas"]) {
      await page.goto(`${srv.origin}/admin/${hash}`); await page.waitForTimeout(700);
      // innerText refleja text-transform: detecta también mayúsculas puestas por CSS.
      const found = await page.evaluate(() => { const attrs = [...document.querySelectorAll("[title],[aria-label],[placeholder],[href*='wa.me']")].map((e) => [e.title, e.getAttribute("aria-label"), e.placeholder, decodeURIComponent(e.getAttribute("href") ?? "")].join(" ")).join(" "); return ((document.title + " " + document.body.innerText + " " + attrs).match(/povmatero/gi) ?? []).filter((x) => x !== "povmatero"); });
      if (found.length) bad.push([hash, found]);
    }
    check("marca en minúsculas en las 24 pantallas del panel (también la que muestra el CSS)", bad.length === 0, bad);
    const mf = await (await fetch(`${srv.origin}/admin/manifest.webmanifest`)).json();
    check("app instalable y notificaciones: «povmatero»", mf.short_name === "povmatero" && !/Povmatero/.test(JSON.stringify(mf)) && !/Povmatero/.test(fs.readFileSync(path.join(H.ROOT, "admin/sw.js"), "utf8")));

    // ---------- Celular ----------
    const m = await open({ width: 390, height: 844 });
    await m.page.screenshot({ path: OUT + "/6-cel-inicio.png" });
    await go(m.page, "#/stock-rapido?tab=proveedor", ".sp-grid .sp-card"); await all(m.page);
    await setQty(m.page, 6, 17); await setQty(m.page, 99, 1);
    // Escribir la cantidad y tocar «Ver resumen» sin salir antes del campo.
    await row(m.page, 5).locator(".sp-qty").tap(); await m.page.keyboard.press("Control+A"); await m.page.keyboard.type("1");
    check("celular: los totales cambian mientras se escribe", /18,5 kg/.test(await text(m.page.locator(".sp-bar"))), await text(m.page.locator(".sp-bar")));
    await m.page.tap("text=Ver resumen");
    check("celular: el primer toque en «Ver resumen» abre el resumen", await m.page.locator(".sp-summary.open").count() === 1);
    await m.page.waitForTimeout(400); await m.page.tap(".sp-close"); await m.page.waitForTimeout(400);
    const bar = m.page.locator(".sp-bar");
    check("celular: peso, faltante y costo siempre en la barra inferior", /18,5 kg · \$ ?[\d.]+/.test(await text(bar)) && /Faltan 1,5 kg/.test(await text(bar)) && await bar.isVisible(), await text(bar));
    await m.page.evaluate(() => scrollTo(0, 2500)); await m.page.waitForTimeout(300);
    check("celular: la barra sigue visible al bajar", await bar.evaluate((el) => { const r = el.getBoundingClientRect(); return r.top > 0 && r.bottom <= innerHeight; }));
    check("celular: sin desplazamiento horizontal", await m.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await m.page.evaluate(() => document.querySelector('.sp-row[data-variant="99"]').scrollIntoView({ block: "center" })); await m.page.waitForTimeout(300);
    await m.page.screenshot({ path: OUT + "/7-cel-armar.png" });
    await m.page.click("text=Ver resumen"); await m.page.waitForTimeout(500);
    await m.page.screenshot({ path: OUT + "/8-cel-resumen.png" });
    check("celular: el resumen abre con los totales arriba", await m.page.locator(".sp-totals").evaluate((el) => el.getBoundingClientRect().top < innerHeight / 2));

    check("ningún pedido a Supabase real ni al mayorista", external.length === 0, [...new Set(external)]);
    check("sin errores en la consola", errors.length === 0, errors);
  } catch (e) { fail++; console.error("FALLA inesperada:", e); } finally { await browser.close(); await srv.close(); fs.rmSync(path.join(__dirname, "pgdata-browser-replenishment"), { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }); }
  console.log(`\nCapturas: ${OUT}\n${ok} OK · ${fail} falla(s)`);
  process.exitCode = fail ? 1 : 0;
})();
