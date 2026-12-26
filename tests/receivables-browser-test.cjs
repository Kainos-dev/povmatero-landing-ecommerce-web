// Panel de cuentas corrientes en Chrome contra la base aislada (nunca Supabase).
//   PW=<carpeta con node_modules> node tests/receivables-browser-test.cjs [carpeta de capturas]
"use strict";
const fs = require("fs"), path = require("path"), crypto = require("crypto"), os = require("os");
const H = require("./supplier-sync-helpers.cjs");
const { start, PASSWORD } = require("./supplier-sync-local.cjs");
const { chromium } = require(require.resolve("playwright-core", { paths: [process.env.PW || __dirname] }));

const SHOTS = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), "cuentas-"));
let ok = 0, fail = 0;
const check = (n, c, d = "") => { c ? ok++ : fail++; console.log(`${c ? "OK   " : "FALLA"} ${n}${!c && d !== "" ? "  → " + JSON.stringify(d) : ""}`); };

(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  const dir = path.join(__dirname, `pgdata-supplier-cuentas-${Date.now()}`);
  const app = await start({ port: 5186, offline: true, reset: true, dir, pgPort: 54373, quiet: true });
  const { db, origin } = app;
  let browser;
  try {
    await db.root.query(`insert into public.customer_profiles (user_id, email, first_name, last_name) values ($1, 'cliente@test.com', 'Lucía', 'Pérez')
      on conflict (user_id) do update set first_name = 'Lucía', last_name = 'Pérez'`, [H.USERS.cliente.id]);
    const created = await db.as("cliente", "select public.create_yerba_order($1::jsonb, '1122334455', $2) r",
      [JSON.stringify([{ variant_id: 6, quantity: 2 }]), crypto.randomUUID()]);
    const order = created.val;
    const rows = async () => (await db.root.query(`select r.kind, r.amount_cents::int amount,
      coalesce((select sum(amount_cents) from public.receivable_payments p where p.receivable_id = r.id and p.voided_at is null), 0)::int paid
      from public.receivables r where r.cancelled_at is null order by r.id`)).rows;

    browser = await chromium.launch({ executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe" });
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await context.route("**/*", (r) => (/^(localhost|cdn\.jsdelivr\.net|fonts\.(googleapis|gstatic)\.com)$/.test(new URL(r.request().url()).hostname) ? r.continue() : r.abort()));
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    const shot = (name) => page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true });
    const button = (name) => page.getByRole("button", { name, exact: true });

    await page.goto(`${origin}/admin/`);
    await page.waitForSelector("#loginForm", { state: "visible" });
    await page.fill("input[name=email]", H.USERS.admin.email);
    await page.fill("input[name=password]", PASSWORD);
    await page.click("#loginButton");
    await page.waitForSelector("#viewPanel:not([hidden])");

    await page.goto(`${origin}/admin/#/pedidos/${order.id}`);
    await page.getByText("Sin registrar").waitFor();
    check("pedido sin marcar: «Sin registrar» y ninguna deuda", (await rows()).length === 0);
    await shot("1-pedido-sin-registrar");
    await button("Pagó una parte").click();
    await page.getByLabel("Importe cobrado").fill("5.000");
    await button("Guardar pago parcial").click();
    await page.getByText("Pago parcial", { exact: true }).waitFor();
    let r = await rows();
    check("pago parcial desde el pedido", r.length === 1 && r[0].paid === 500000 && r[0].amount === Math.round(order.total * 100), r);
    check("el pedido sigue «pendiente»", (await db.root.query("select status from public.orders where id = $1", [order.id])).rows[0].status === "pendiente");
    await page.getByText("Reserva el stock sin vencimiento").waitFor();
    check("con pago anotado: el pedido avisa que la reserva no vence", true);
    await button("Cancelar pedido").click();
    await page.getByText(/Tiene .* cobrados y .* pendientes/).waitFor();
    check("cancelar a mano avisa lo cobrado y lo pendiente", true);
    await button("No").click();
    await shot("2-pedido-parcial");

    await button("Registrar cobro").click();
    await page.getByLabel(/^Importe cobrado/).fill("999999");
    await button("Guardar cobro").click();
    await page.getByRole("alert").filter({ hasText: "supera el saldo" }).waitFor();
    check("cobro mayor al saldo: mensaje claro", (await rows())[0].paid === 500000);
    await page.getByLabel(/^Importe cobrado/).fill("1000");
    await button("Guardar cobro").dblclick();
    await page.getByText("Historial de cobros (2)").waitFor();
    check("doble toque: un solo cobro", (await rows())[0].paid === 600000);

    await page.goto(`${origin}/admin/#/pedidos`);
    await page.getByText("Pago parcial", { exact: true }).waitFor();
    check("la lista de pedidos muestra el estado de pago", true);

    await page.goto(`${origin}/admin/#/cuentas`);
    await page.getByRole("heading", { name: "Lucía Pérez" }).waitFor();
    await button("Nueva deuda").click();
    await page.getByLabel("Nombre", { exact: true }).fill("lucia perez");
    await page.getByLabel("Concepto").fill("Mate prestado");
    await page.getByLabel("Importe", { exact: true }).fill("2500,50");
    await button("Guardar deuda").click();
    await page.getByRole("alert").filter({ hasText: "Ya hay alguien con ese nombre" }).waitFor();
    check("nombre repetido: pide elegir, no une solo", (await rows()).length === 1);
    await page.getByLabel("Nombre", { exact: true }).fill("Mateo");
    await button("Guardar deuda").click();
    await page.getByRole("heading", { name: "Mateo" }).waitFor();
    r = await rows();
    check("deuda manual con centavos", r.length === 2 && r[1].kind === "manual" && r[1].amount === 250050, r);
    await page.getByText("Mate prestado").click();
    await page.locator("details[open]").getByRole("button", { name: "Registrar cobro" }).click();
    await button("Guardar cobro").click();
    await page.getByRole("heading", { name: "Mateo" }).waitFor({ state: "detached" });
    check("cobro total (saldo precargado): sale de «Con saldo»", (await rows())[1].paid === 250050);
    await page.locator("details.debt > summary").first().click();
    await shot("3-cuentas-escritorio");

    await page.goto(`${origin}/admin/#/cuentas?tab=saldadas`);
    await page.getByText("Mate prestado").click();
    await page.getByText("Historial de cobros (1)").click();
    await button("Anular").click();
    await button("Sí, anular").click();
    await page.getByText("Mate prestado").waitFor({ state: "detached" });
    check("anular un cobro lo devuelve a «Con saldo»", (await rows())[1].paid === 0);

    await page.setViewportSize({ width: 375, height: 800 });
    for (const [hash, name] of [["cuentas", "4-cuentas-celular"], [`pedidos/${order.id}`, "5-pedido-celular"], ["mas", "6-mas-celular"]]) {
      await page.goto(`${origin}/admin/#/${hash}`);
      await page.waitForTimeout(700);
      if (hash === "cuentas") await page.getByText("Mate prestado").click();
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      check(`celular sin desborde horizontal: ${hash}`, overflow <= 0, overflow);
      await shot(name);
    }
    check("sin errores de JavaScript", errors.length === 0, errors);
  } catch (e) {
    fail++;
    console.error(e);
  } finally {
    await browser?.close();
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
    console.log(`\n${ok} OK, ${fail} fallas · capturas en ${SHOTS}`);
    process.exit(fail ? 1 : 0);
  }
})();
