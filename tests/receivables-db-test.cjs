// Cuentas corrientes (20261226): base real, /api/cuentas-corrientes y, si está el
// repo de Patrimonik al lado (o en PATRIMONIK_DIR), SU cliente contra el endpoint.
//   PW=<carpeta con node_modules> node tests/receivables-db-test.cjs
"use strict";
const fs = require("fs"), path = require("path"), http = require("http"), crypto = require("crypto");
const { pathToFileURL } = require("url");
const H = require("./supplier-sync-helpers.cjs");
const { createLocalSupabase } = require("./local-sb.cjs");
const api = require("../api/cuentas-corrientes.js");

let ok = 0, fail = 0;
const check = (n, c, d = "") => { c ? ok++ : fail++; console.log(`${c ? "OK   " : "FALLA"} ${n}${!c && d !== "" ? "  → " + JSON.stringify(d) : ""}`); };
const read = (f) => fs.readFileSync(path.join(H.ROOT, f), "utf8");
const uuid = () => crypto.randomUUID();
const OTHER = "22222222-2222-4222-8222-222222222222";
const TOKEN = "token-local-de-prueba-" + "a".repeat(40);

(async () => {
  const db = await H.startDb({ port: 54372 });
  const { root, as, conn } = db;
  H.USERS.otro = { id: OTHER, email: "otro@test.com" };
  const one = async (sql, p) => (await root.query(sql, p)).rows[0];
  const servers = [];
  try {
    await H.seedCatalog(root);
    await root.query("insert into public.inventory_movements (variant_id, movement_type, quantity, reason) values (6, 'entrada', 100, 'stock de prueba')");
    await root.query("insert into auth.users (id, email) values ($1, $2) on conflict do nothing", [OTHER, H.USERS.otro.email]);
    for (const u of [H.USERS.cliente.id, OTHER]) {
      await root.query(`insert into public.customer_profiles (user_id, email, first_name, last_name) values ($1, $2, 'Lucía', 'Pérez')
                        on conflict (user_id) do update set first_name = 'Lucía', last_name = 'Pérez'`, [u, `${u}@test.com`]);
    }
    const order = async (user, qty = 2) => {
      const r = await as(user, "select public.create_yerba_order($1::jsonb, '1122334455', $2) r", [JSON.stringify([{ variant_id: 6, quantity: qty }]), uuid()]);
      if (!r.ok) throw new Error(r.message);
      return r.val;
    };
    const rpc = (user, name, args) => {
      const keys = Object.keys(args);
      return as(user, `select public.${name}(${keys.map((k, i) => `${k} => $${i + 1}`).join(", ")}) r`, keys.map((k) => args[k]));
    };
    const reg = (id, mode, extra = {}, user = "admin") => rpc(user, "receivable_order_payment", { p_order_id: id, p_mode: mode, p_key: uuid(), ...extra });
    const list = async (estado = "abiertas", user = "admin") => (await rpc(user, "receivable_list", { p_estado: estado, p_limit: 200 })).val.debts;
    const debtOf = async (id) => (await rpc("admin", "receivable_list", { p_order_id: id })).val.debts[0];
    const stockState = async (id) => JSON.stringify(await one(`select o.status, o.stock_applied, v.stock, (select count(*) from public.inventory_movements) m
        from public.orders o, public.product_variants v where o.id = $1 and v.id = 6`, [id]));
    const pending = (d) => d.amount - d.payments.filter((p) => !p.voided).reduce((n, p) => n + p.amount, 0);

    const o1 = await order("cliente"), o2 = await order("otro"), o3 = await order("cliente", 1);
    await as("admin", "select public.admin_set_order_status($1, 'listo')", [o3.id]);

    // Migración: repetible y sin deudas retroactivas
    await root.query(read("supabase/migrations/20261226000000_receivables.sql"));
    check("la migración se puede volver a correr", true);
    check("no crea deudas por los pedidos que ya existían (ni entregando)", Number((await one("select count(*) n from public.receivables")).n) === 0);
    const backup = await root.query(read("supabase/backups/20261226_respaldo_previo_cuentas_corrientes.sql"));
    const saved = backup.at(-1).rows[0];
    check("respaldo previo: completo y fuera de la API", saved.respaldo_completo === true && saved.api_publica_sin_acceso === true, saved);
    const after = (await root.query(read("supabase/checks/20261226_antes_y_despues_cuentas_corrientes.sql"))).rows[0];
    check("controles SQL posteriores: todo true", Object.values(after).every((v) => v === true), after);

    // Permisos
    for (const u of ["cliente", "anon"]) {
      const a = await rpc(u, "receivable_list", { p_estado: "abiertas" });
      const b = await reg(o1.id, "pagado", {}, u);
      check(`${u}: no ve ni anota cuentas`, !a.ok && !b.ok, a.val);
      check(`${u}: no lee las tablas`, !(await as(u, "select * from public.receivables")).ok);
    }
    check("el admin tampoco lee las tablas directo", !(await as("admin", "select * from public.receivable_payments")).ok);
    check("el servidor no puede usar las funciones solo del panel", !(await reg(o1.id, "pagado", {}, "service")).ok);

    // Fiado / parcial / pagado sin tocar entrega ni stock
    const before = await stockState(o1.id);
    let r = await reg(o1.id, "fiado");
    let d = await debtOf(o1.id);
    check("fiado: nace la deuda por el total, sin cobros", r.ok && d.amount === Math.round(o1.total * 100) && d.payments.length === 0, r.message ?? d);
    r = await reg(o1.id, "parcial", { p_amount: 100000 });
    d = await debtOf(o1.id);
    check("pago parcial: un cobro y saldo", r.ok && pending(d) === d.amount - 100000, r.message);
    check("estados de pago en la lista de pedidos", (await rpc("admin", "receivable_order_states", {})).val[String(o1.id)] === "parcial");
    check("el estado de entrega y el stock no cambiaron", before === await stockState(o1.id));
    r = await reg(o3.id, "pagado");
    d = await debtOf(o3.id);
    check("pagado: un cobro por todo el saldo, pedido sigue «listo»", r.ok && pending(d) === 0 && d.payments.length === 1 && (await one("select status from public.orders where id = $1", [o3.id])).status === "listo", r.message);

    // Nombres repetidos
    await reg(o2.id, "fiado");
    let open = await list();
    const labels = open.map((x) => x.debtor), ids = new Set(open.map((x) => x.debtorId));
    check("dos cuentas «Lucía Pérez» no se unen y se distinguen con #id", ids.size === 2 && new Set(labels).size === 2 && labels.every((l) => /^Lucía Pérez #\d+$/.test(l)), labels);
    const create = (debtor, extra = {}, user = "service") => rpc(user, "receivable_create",
      { p_debtor: debtor, p_concept: "Préstamo", p_amount: 5000, p_currency: "ARS", p_date: "2026-01-10", p_due: null, p_key: uuid(), ...extra });
    r = await create("lucia  perez");
    check("API: un nombre ya usado se rechaza en vez de unir", !r.ok && r.e.hint === "deudor_repetido", r.message);
    const chosen = labels[0];
    r = await create(chosen);
    check("API: «Nombre #id» suma a esa persona", r.ok && (await list()).filter((x) => x.debtor === chosen).length === 2, r.message);
    check("API: «Otro #id» que no corresponde se rechaza", !(await create("Juan #" + chosen.split("#")[1])).ok);
    r = await create("Mateo", { p_currency: "USD" });
    check("deuda manual sin pedido", r.ok && (await list()).some((x) => x.id === r.val.id && x.kind === "manual" && x.order === null && x.currency === "USD"));
    const manual = r.val.id;

    // Cobros: saldo, fecha, concurrencia, idempotencia
    const pay = (debt, amount, extra = {}, user = "service") => rpc(user, "receivable_pay", { p_debt: debt, p_amount: amount, p_date: "2026-01-11", p_key: uuid(), ...extra });
    check("no se cobra más que el saldo", (await pay(manual, 5001)).e?.hint === "excede_saldo");
    check("no se cobra con fecha futura", (await pay(manual, 100, { p_date: "2099-01-01" })).e?.hint === "fecha_futura");
    const both = await Promise.all([pay(manual, 3000), pay(manual, 3000)]);
    check("dos cobros simultáneos no superan el total", both.filter((x) => x.ok).length === 1 && both.find((x) => !x.ok).e.hint === "excede_saldo", both.map((x) => x.message));
    const key = uuid();
    const twice = await Promise.all([pay(manual, 500, { p_key: key }), pay(manual, 500, { p_key: key })]);
    const again = await pay(manual, 500, { p_key: key });
    check("la misma clave (simultánea y repetida) cobra una sola vez", twice.every((x) => x.ok) && again.val.id === twice[0].val.id
      && (await list()).find((x) => x.id === manual).payments.length === 2, [twice.map((x) => x.message), again.message]);
    check("la misma clave con otros datos se rechaza", (await pay(manual, 600, { p_key: key })).e?.hint === "clave_reutilizada");

    // Anular y eliminar
    let m = (await list()).find((x) => x.id === manual);
    check("una deuda con cobros no se elimina", (await rpc("service", "receivable_delete", { p_debt: manual, p_key: uuid() })).e?.hint === "tiene_cobros");
    for (const p of m.payments) await rpc("service", "receivable_void_payment", { p_debt: manual, p_payment: p.id, p_key: uuid() });
    m = (await list()).find((x) => x.id === manual);
    check("anular conserva el historial y devuelve el saldo", m.payments.length === 2 && m.payments.every((p) => p.voided) && pending(m) === 5000);
    check("ni con cobros anulados se elimina", (await rpc("service", "receivable_delete", { p_debt: manual, p_key: uuid() })).e?.hint === "tiene_cobros");
    const tmp = (await create("Error de carga")).val.id, dkey = uuid();
    const del = [await rpc("service", "receivable_delete", { p_debt: tmp, p_key: dkey }), await rpc("service", "receivable_delete", { p_debt: tmp, p_key: dkey })];
    check("eliminar una manual sin cobros (y repetir) funciona, sin borrar la fila", del.every((x) => x.ok) && !(await list()).some((x) => x.id === tmp)
      && !!(await one("select cancelled_at from public.receivables where id = $1", [tmp.slice(2)])).cancelled_at);
    check("no se elimina una deuda de pedido", (await rpc("service", "receivable_delete", { p_debt: `o-${o1.id}`, p_key: uuid() })).e?.hint === "no_manual");

    // El total del pedido
    const items = (q) => JSON.stringify([{ variant_id: 6, quantity: q }]);
    await as("admin", "select public.admin_update_order_items($1, $2::jsonb)", [o1.id, items(3)]);
    d = await debtOf(o1.id);
    check("editar el pedido actualiza la deuda no saldada", d.amount === d.orderTotal && d.amount === Math.round(o1.total * 150), d);
    await reg(o1.id, "pagado");
    await as("admin", "select public.admin_update_order_items($1, $2::jsonb)", [o1.id, items(4)]);
    d = await debtOf(o1.id);
    check("saldada: el importe no cambia solo", d.amount !== d.orderTotal && pending(d) === 0, d);
    await rpc("admin", "receivable_sync_amount", { p_order_id: o1.id });
    d = await debtOf(o1.id);
    check("…se actualiza solo si el admin lo pide", d.amount === d.orderTotal && pending(d) > 0);

    // Quitar una marca puesta por error
    const o4 = await order("cliente", 1);
    await reg(o4.id, "fiado");
    check("quitar un fiado sin cobros", (await rpc("admin", "receivable_unregister_order", { p_order_id: o4.id })).ok
      && !(await list()).some((x) => x.id === `o-${o4.id}`));
    await reg(o4.id, "parcial", { p_amount: 100 });
    check("…y volver a anotarlo", (await list()).some((x) => x.id === `o-${o4.id}`));
    check("no se quita si tiene cobros vigentes", (await rpc("admin", "receivable_unregister_order", { p_order_id: o4.id })).e?.hint === "tiene_cobros");

    // Cancelación
    await as("admin", "select public.admin_set_order_status($1, 'cancelado')", [o4.id]);
    d = await debtOf(o4.id);
    check("pedido cancelado: la deuda no se lista, el cobro se conserva", !(await list()).some((x) => x.id === d.id) && !(await list("saldadas")).some((x) => x.id === d.id) && d.payments.length === 1 && d.active === false);
    check("…no admite cobros nuevos", (await pay(d.id, 1)).e?.hint === "deuda_cancelada");
    check("…pero se puede anular (devolución)", (await rpc("admin", "receivable_void_payment", { p_debt: d.id, p_payment: d.payments[0].id, p_key: uuid() })).ok);
    check("…y no se le anota pago", !(await reg(o4.id, "pagado")).ok);
    const o5 = await order("cliente", 1);
    await reg(o5.id, "fiado");
    await root.query("update public.orders set expires_at = now() - interval '1 minute' where id = $1", [o5.id]);
    check("un fiado no vence aunque se toque su vencimiento", (await list()).some((x) => x.id === `o-${o5.id}`));

    // ---------- Reserva de 12 h con pago o deuda anotados ----------
    const row = (id) => one(`select status, stock_applied, auto_cancelled, cancel_reason, reservation_held_at is not null held,
      expires_at > now() + interval '100 years' forever, extract(epoch from expires_at - now()) / 3600 hours from public.orders where id = $1`, [id]);
    const committed = async () => Number((await one("select private.committed_qty(6) q")).q);
    const stock = async () => Number((await one("select stock from public.product_variants where id = 6")).stock);
    // «Pasan 12 horas»: se envejece el pedido (el trigger sostiene los marcados) y corre la tarea real.
    const age = (id) => root.query("update public.orders set created_at = now() - interval '13 hours', expires_at = now() - interval '1 hour' where id = $1", [id]);
    const maintain = () => as("service", "select public.run_order_maintenance()");
    await root.query("update public.orders set status = 'cancelado' where status = 'pendiente'");
    const kept = {};
    for (const [mode, extra] of [["fiado", {}], ["parcial", { p_amount: 100 }], ["pagado", {}]]) {
      const o = await order(mode === "pagado" ? "otro" : "cliente", 1);
      await reg(o.id, mode, extra);
      kept[mode] = o.id;
    }
    const plain = (await order("otro", 1)).id;
    const c0 = await committed(), s0 = await stock();
    for (const id of [...Object.values(kept), plain]) await age(id);
    await maintain();
    for (const [mode, id] of Object.entries(kept)) {
      const o = await row(id);
      check(`${mode}: a las 12 h no se cancela, sigue pendiente y sin descontar`, o.status === "pendiente" && o.held && o.forever && !o.stock_applied && !o.auto_cancelled, o);
      check(`${mode}: la deuda sigue vigente`, (await debtOf(id)).active);
    }
    const pl = await row(plain);
    check("sin marca: se cancela automáticamente como siempre", pl.status === "cancelado" && pl.auto_cancelled && /falta de respuesta/.test(pl.cancel_reason), pl);
    check("stock: solo se libera lo del pedido sin marca", c0 === 4 && await committed() === 3 && await stock() === s0, [c0, await committed()]);
    await root.query("update public.orders set expires_at = created_at + interval '12 hours' where id = $1", [kept.fiado]);
    check("un cambio directo del vencimiento no suelta la reserva sostenida", (await row(kept.fiado)).forever);
    await rpc("admin", "receivable_void_payment", { p_debt: `o-${kept.parcial}`, p_payment: (await debtOf(kept.parcial)).payments[0].id, p_key: uuid() });
    await maintain();
    check("anular el cobro deja la deuda y la reserva", (await row(kept.parcial)).status === "pendiente" && (await row(kept.parcial)).held);

    await as("admin", "select public.admin_set_order_status($1, 'listo')", [kept.fiado]);
    check("«Listo»: descuenta una vez y libera la reserva", await stock() === s0 - 1 && await committed() === 2 && (await debtOf(kept.fiado)).active);
    await root.query("update public.orders set ready_at = now() - interval '25 hours' where id = $1", [kept.fiado]);
    await maintain();
    check("la entrega automática no depende del pago", (await row(kept.fiado)).status === "entregado" && await stock() === s0 - 1);

    await as("admin", "select public.admin_set_order_status($1, 'cancelado')", [kept.pagado]);
    let k = await row(kept.pagado), kd = await debtOf(kept.pagado);
    check("cancelación manual: sin marca de automática, libera reserva, conserva cobros", k.status === "cancelado" && !k.auto_cancelled && k.cancel_reason === null
      && await committed() === 1 && await stock() === s0 - 1 && !kd.active && kd.payments.length === 1 && !kd.payments[0].voided, [k, kd]);
    await as("admin", "select public.admin_set_order_status($1, 'listo')", [kept.parcial]);
    await as("admin", "select public.admin_set_order_status($1, 'cancelado')", [kept.parcial]);
    check("cancelar a mano desde «Listo» devuelve el stock una vez", await stock() === s0 - 1 && !(await debtOf(kept.parcial)).active);

    const undo = (await order("cliente", 1)).id;
    await reg(undo, "fiado");
    await age(undo);
    await rpc("admin", "receivable_unregister_order", { p_order_id: undo });
    let u = await row(undo);
    check("quitar una marca errónea: vuelve a vencer, con 12 h de margen", u.status === "pendiente" && !u.held && u.hours > 11.9 && u.hours <= 12, u);
    await age(undo);
    await maintain();
    check("…y entonces sí se cancela automáticamente", (await row(undo)).auto_cancelled === true);

    // Venta presencial sin cuenta, luego vinculada
    const sale = async (name) => (await rpc("admin", "admin_create_sale", { items: JSON.stringify([{ variant_id: 6, quantity: 1 }]), customer_name: name, client_key: uuid() })).val;
    const s1 = await sale("Rosa"), s2 = await sale("Rosa");
    await reg(s1.id, "fiado");
    r = await reg(s2.id, "fiado");
    check("panel: nombre repetido sin elegir se rechaza", !r.ok && r.e.hint === "deudor_repetido", r.message);
    await reg(s2.id, "fiado", { p_debtor_id: Number((await debtOf(s1.id)).debtorId) });
    check("panel: elegir la persona las agrupa", (await debtOf(s1.id)).debtorId === (await debtOf(s2.id)).debtorId);
    await rpc("admin", "admin_link_order_customer", { order_id: s1.id, customer_id: OTHER });
    check("vincular la venta a una cuenta pasa la deuda a esa cuenta", (await debtOf(s1.id)).debtorId === (await debtOf(o2.id)).debtorId);

    // ---------- Endpoint ----------
    const listen = async (fn) => {
      const server = http.createServer(fn);
      await new Promise((res) => server.listen(0, "127.0.0.1", res));
      servers.push(server);
      return `http://127.0.0.1:${server.address().port}`;
    };
    const sb = createLocalSupabase({ conn, jwtSecret: "j".repeat(64), anonKey: "anon_local", serviceKey: "service_local", users: H.USERS, passwords: {} });
    const sbUrl = await listen(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      await sb(req, res, new URL(req.url, "http://localhost"), Buffer.concat(chunks).toString("utf8"));
    });
    let env = { PATRIMONIK_API_TOKEN: TOKEN, SUPABASE_SECRET_KEY: "service_local" };
    const url = (await listen((req, res) => api(req, res, { env, supabaseUrl: sbUrl }))) + "/api/cuentas-corrientes";
    const call = async (method, { query = "", body, token = TOKEN, key = uuid() } = {}) => {
      const res = await fetch(url + query, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), "Idempotency-Key": key }, body: body && JSON.stringify(body) });
      return { status: res.status, body: await res.json() };
    };
    let x = await call("GET", { token: null });
    check("sin token: 401", x.status === 401);
    check("token incorrecto: 401", (await call("GET", { token: TOKEN.slice(0, -1) + "b" })).status === 401);
    x = await call("GET", { query: "?estado=abiertas&limite=50" });
    check("GET abiertas: contrato v1", x.status === 200 && x.body.version === 1 && x.body.updatedAt && x.body.debts.length > 0, x);
    check("GET limite", (await call("GET", { query: "?limite=1" })).body.debts.length === 1);
    // ---------- Deudores por identificador ----------
    const who = async (q = "") => (await call("GET", { query: "?recurso=deudores" + q })).body;
    const make = (body, key = uuid()) => call("POST", { key, body: { action: "crear", concept: "Fiado", amount: 1000, currency: "ARS", date: "2026-01-12", ...body } });
    await make({ debtor: "Saldado" });
    const sid = (await who("&q=saldado")).debtors[0].id;
    const first = (await call("GET", { query: "?limite=200" })).body.debts.find((i) => i.debtorId === sid);
    await call("POST", { body: { action: "pagar", debt: first.id, amount: 1000, date: "2026-01-12" } });
    let found = await who(`&id=${sid}`);
    check("deudor saldado: se consulta por id, con saldo cero", found.debtors.length === 1 && found.debtors[0].openDebts === 0 && found.debtors[0].pending.ARS === 0, found);
    check("la API no expone email ni cuenta", !("email" in found.debtors[0]) && !("customerId" in found.debtors[0]));
    const count = async () => Number((await one("select count(*) n from public.receivable_debtors")).n);
    const n0 = await count(), k2 = uuid();
    const added = [await make({ debtorId: sid }, k2), await make({ debtorId: sid }, k2)];
    found = await who(`&id=${sid}`);
    check("nueva deuda por debtorId a un saldado: misma persona, sin duplicar", added.every((a) => a.status === 200) && await count() === n0
      && found.debtors[0].openDebts === 1 && found.debtors[0].pending.ARS === 1000, [added, found]);
    let dup = await make({ debtor: "saldado" });
    check("por nombre solo: rechazo, no duplica", dup.status === 409 && await count() === n0, dup);
    check("«Nombre #id» también vale", (await make({ debtor: `Saldado #${sid}` })).status === 200 && await count() === n0);
    await make({ debtor: "Borrado" });
    const bid = (await who("&q=borrado")).debtors[0].id;
    const only = (await call("GET", { query: "?limite=200" })).body.debts.find((i) => i.debtorId === bid);
    await call("POST", { body: { action: "eliminar", debt: only.id } });
    const n1 = await count();
    dup = await make({ debtor: "Borrado" });
    check("con su deuda eliminada sigue identificado: no se duplica", dup.status === 409 && (await who(`&id=${bid}`)).debtors.length === 1
      && (await make({ debtorId: bid })).status === 200 && await count() === n1, dup);
    check("debtorId inexistente: 404", (await make({ debtorId: "999999" })).status === 404);
    check("debtorId inválido: 400", (await make({ debtorId: "abc" })).status === 400);
    const all = (await who("&limite=200")).debtors;
    const paged = [];
    for (let after = ""; ;) {
      const page = await who("&limite=2" + after);
      paged.push(...page.debtors);
      if (!page.nextAfter) break;
      after = "&despues=" + page.nextAfter;
    }
    check("paginado: recorre a todos sin repetir", paged.length === all.length && new Set(paged.map((d) => d.id)).size === all.length && all.length > 3, [all.length, paged.length]);
    check("etiquetas únicas", new Set(all.map((d) => d.label)).size === all.length);
    check("deudores sin token: 401", (await call("GET", { query: "?recurso=deudores", token: null })).status === 401);
    check("cliente con sesión no lista deudores", !(await rpc("cliente", "receivable_debtors", {})).ok);

    check("GET estado inválido: 400", (await call("GET", { query: "?estado=todas" })).status === 400);
    x = await call("POST", { body: { action: "pagar", debt: manual, amount: 999999, date: "2026-01-11", note: "" } });
    check("rechazo con código y mensaje en español", x.status === 409 && x.body.error.code === "excede_saldo" && /saldo/.test(x.body.error.message), x);
    check("deuda inexistente: 404", (await call("POST", { body: { action: "pagar", debt: "m-999999", amount: 1, date: "2026-01-11" } })).status === 404);
    check("importe con decimales: 400", (await call("POST", { body: { action: "pagar", debt: manual, amount: 1.5, date: "2026-01-11" } })).status === 400);
    check("sin Idempotency-Key: 400", (await call("POST", { key: "", body: { action: "eliminar", debt: manual } })).status === 400);
    env = { ...env, VERCEL_ENV: "preview" };
    check("en Preview no atiende", (await call("GET")).status === 403);
    env = { SUPABASE_SECRET_KEY: "service_local" };
    check("sin token configurado: 503", (await call("GET")).status === 503);
    env = { PATRIMONIK_API_TOKEN: TOKEN, SUPABASE_SECRET_KEY: "service_local" };

    // ---------- Cliente real de Patrimonik ----------
    const dir = process.env.PATRIMONIK_DIR || path.join(H.ROOT, "..", "patrimonik");
    if (!fs.existsSync(path.join(dir, "povmatero.mjs"))) console.log("--    Patrimonik no está al lado: se omite su cliente.");
    else {
      // El cliente no usa SQLite, pero lo importa indirectamente: con Node < 22 se reemplaza por un módulo vacío.
      try { require("node:sqlite"); } catch {
        const hook = "export async function resolve(s, c, next) { return s === 'node:sqlite' ? { url: 'data:text/javascript,export class DatabaseSync {}', shortCircuit: true } : next(s, c); }";
        require("module").register("data:text/javascript," + encodeURIComponent(hook));
      }
      const P = await import(pathToFileURL(path.join(dir, "povmatero.mjs")).href);
      const penv = { PATRIMONIK_POVMATERO_URL: url, PATRIMONIK_POVMATERO_TOKEN: TOKEN };
      let got = await P.readPovmatero(penv);
      check("Patrimonik lee y valida la respuesta", got.configured && !got.error && got.data.debts.length > 3, got.error);
      const pkey = uuid();
      const nuevo = { debtor: "Ana", concept: "Préstamo", amount: 200000, currency: "ARS", date: "2026-01-05", due: null };
      await P.writePovmatero("crear", nuevo, pkey, penv);
      await P.writePovmatero("crear", nuevo, pkey, penv);
      let ana = (await P.readPovmatero(penv)).data.debts.filter((i) => i.debtor === "Ana");
      check("Patrimonik crea una deuda (reintento sin duplicar)", ana.length === 1, ana);
      await P.writePovmatero("pagar", { debt: ana[0].id, amount: 50000, date: "2026-01-06", note: "Efectivo" }, uuid(), penv);
      ana = (await P.readPovmatero(penv)).data.debts.filter((i) => i.debtor === "Ana");
      check("Patrimonik cobra una parte", ana[0].paid === 50000 && ana[0].pending === 150000 && ana[0].payments[0].source === "patrimonik", ana[0]);
      await P.writePovmatero("anular-pago", { debt: ana[0].id, payment: ana[0].payments[0].id }, uuid(), penv);
      ana = (await P.readPovmatero(penv)).data.debts.filter((i) => i.debtor === "Ana");
      check("Patrimonik anula el cobro", ana[0].pending === 200000 && ana[0].payments[0].voided);
      let message = "";
      await P.writePovmatero("crear", nuevo, uuid(), penv).catch((e) => { message = e.message; });
      check("Patrimonik muestra el rechazo por nombre repetido", /Ya hay (un deudor con ese nombre|alguien anotado como «Ana»)/.test(message), message);
      // Cliente de Patrimonik con selector de deudores: elige por identificador, aun con todo saldado.
      got = await P.readPovmatero(penv);
      if (!got.data.debtors) console.log("--    Esta versión de Patrimonik no lee deudores: se omite.");
      else {
        const person = got.data.debtors.find((x) => x.name === "Ana");
        const due = got.data.debts.find((x) => x.debtorId === person.id);
        await P.writePovmatero("pagar", { debt: due.id, amount: due.pending, date: "2026-01-07", note: "" }, uuid(), penv);
        got = await P.readPovmatero(penv);
        check("Patrimonik ve al deudor saldado con su id", got.data.debtors.some((x) => x.id === person.id && x.open === 0), got.data.debtors);
        const total = got.data.debtors.length;
        const op = P.povmateroOperation({ action: "pov-debt-save", debtor_id: person.id, newdebtor: "", concept: "Otra vez", amount: "10", currency: "ARS", date: "2026-01-08", due: "" });
        await P.writePovmatero(op.action, op.fields, uuid(), penv);
        got = await P.readPovmatero(penv);
        check("Patrimonik le suma una deuda por id sin duplicarlo", got.data.debtors.length === total
          && got.data.debts.filter((x) => x.debtorId === person.id && x.pending > 0).length === 1);
      }
    }

    // ---------- Rollback ----------
    const rollback = read("supabase/rollbacks/20261226_revertir_cuentas_corrientes.sql");
    let refused = "";
    await root.query(rollback).catch((e) => { refused = e.message; });
    await root.query("rollback");
    check("el rollback se niega si hay deudas", /no se revierte/.test(refused), refused);
    const heldId = (await order("cliente", 1)).id;
    await reg(heldId, "fiado");
    await root.query("set povmatero.borrar_cuentas = 'si'");
    await root.query(rollback);
    check("con confirmación revierte", (await one("select to_regclass('public.receivables') t")).t === null);
    const back = await one("select expires_at < now() + interval '13 hours' finite from public.orders where id = $1", [heldId]);
    check("el rollback devuelve vencimiento a las reservas sostenidas", back.finite);
    check("los pedidos siguen cambiando de estado", (await as("admin", "select public.admin_set_order_status($1, 'entregado')", [o3.id])).ok);
    await root.query(read("supabase/migrations/20261226000000_receivables.sql"));
    check("se puede volver a aplicar", true);
  } catch (e) {
    fail++;
    console.error(e);
  } finally {
    for (const s of servers) { s.closeAllConnections?.(); s.close(); }
    await db.stop().catch(() => {});
    console.log(`\n${ok} OK, ${fail} fallas`);
    process.exit(fail ? 1 : 0);
  }
})();
