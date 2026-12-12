// Sincronización mayorista: costos de las yerbas desde Yerbas de la Buena Mayorista.
//
//   1. CONSULTAR al mayorista (lee precios publicados; no cambia nada acá).
//   2. APLICAR en povmatero (cambia costo y precio de venta de lo que aprobás).
//
// Pestañas (#/sincronizacion-mayorista?tab=…): pendientes · vinculaciones ·
// mayorista · historial.
import { h, mount, formatPrice, errorMessage, toast } from "../ui.js";
import { yerbaPrice } from "../api/quickEdit.js";
import { getCurrentUserId } from "../api/inventory.js";
import {
  loadSupplierSync, runSupplierSync, applyChanges, rejectChanges, revertChange, linkVariant,
  excludeVariant, unlinkVariant, setProductIgnored, updateSettings, listSupplierPriceHistory, suggestFor, IS_PREVIEW,
} from "../api/supplierSync.js";

const ROUTE = "#/sincronizacion-mayorista";
const TABS = [
  ["pendientes", "Pendientes"],
  ["vinculaciones", "Vinculaciones"],
  ["mayorista", "Precios del mayorista"],
  ["historial", "Historial"],
];
const FLAG = {
  variacion_alta: ["Variación mayor al 25 %", "sync-flag sync-flag-red"],
  agotado: ["Agotada en el mayorista", "sync-flag sync-flag-yellow"],
  sin_costo_anterior: ["Sin costo anterior", "sync-flag sync-flag-yellow"],
  precio_manual: ["Precio manual: se respeta", "sync-flag sync-flag-yellow"],
};
// Cualquier alerta (precio manual incluido) deja la propuesta para revisión.
const BLOCKING = ["variacion_alta", "agotado", "sin_costo_anterior", "precio_manual"];
const RUN_STATUS = {
  ok: ["Completa", "badge-ok"],
  incompleto: ["Incompleta · no se cambió nada", "badge-warn"],
  error: ["Error · no se cambió nada", "badge-error"],
  running: ["En curso…", "badge-warn"],
};
const SKIP_TEXT = {
  en_curso: "Ya hay una consulta en curso.",
  muy_seguido: "Hubo una consulta hace menos de 2 minutos: esperá un momento.",
};

const dateFmt = new Intl.DateTimeFormat("es-AR", { dateStyle: "short", timeStyle: "short", timeZone: "America/Argentina/Buenos_Aires" });
const when = (iso) => (iso ? dateFmt.format(new Date(iso)) : "—");
const pct = (from, to) => (from ? (to - from) / from : null);
function pctText(p) {
  if (p == null || !Number.isFinite(p)) return "—";
  const v = Math.round(p * 1000) / 10;
  return `${v > 0 ? "+" : ""}${String(v).replace(".", ",")} %`;
}
const badge = (text, cls = "") => h("span", { class: `badge ${cls}` }, text);
function pctEl(p) {
  const flat = p == null || !Number.isFinite(p) || Math.abs(p) < 0.0005;
  return h("small", { class: flat ? "muted" : p > 0 ? "sync-up" : "sync-down" }, `${flat ? "" : p > 0 ? "▲ " : "▼ "}${pctText(p)}`);
}
const deaccent = (t) => String(t ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

// Buscador + filtros sobre filas ya dibujadas (no redibuja: no se pierde el foco).
//   items: [{ tr, text, brand, dir (1 sube / -1 baja / 0), alert }]
function filterBar(state, items, { kinds, label }) {
  const brands = [...new Set(items.map((i) => i.brand).filter(Boolean))].sort((a, b) => a.localeCompare(b, "es"));
  const search = h("input", { type: "search", class: "input", placeholder: "Buscar por producto, marca o SKU", "aria-label": `Buscar en ${label}`, value: state.q ?? "" });
  const brand = h("select", { class: "input", "aria-label": "Filtrar por marca" },
    h("option", { value: "" }, "Todas las marcas"), brands.map((b) => h("option", { value: b, selected: state.brand === b }, b)));
  const kind = h("select", { class: "input", "aria-label": "Filtrar por tipo de cambio" },
    kinds.map(([k, t]) => h("option", { value: k, selected: (state.kind ?? "") === k }, t)));
  const count = h("small", { class: "muted sync-count", role: "status" });
  const test = { "": () => true, sube: (i) => i.dir > 0, baja: (i) => i.dir < 0, alertas: (i) => i.alert, limpias: (i) => !i.alert };
  function draw() {
    state.q = search.value; state.brand = brand.value; state.kind = kind.value;
    const words = deaccent(state.q).split(/\s+/).filter(Boolean);
    let shown = 0;
    for (const i of items) {
      const ok = (!state.brand || i.brand === state.brand) && (test[state.kind] ?? test[""])(i) && words.every((w) => i.text.includes(w));
      i.tr.hidden = !ok;
      if (ok) shown++;
    }
    count.textContent = shown === items.length ? `${items.length} en total` : `Mostrando ${shown} de ${items.length}`;
  }
  search.addEventListener("input", draw);
  brand.addEventListener("change", draw);
  kind.addEventListener("change", draw);
  draw();
  return h("div", { class: "toolbar sync-filters" }, search, brand, kind, count);
}
const direction = (from, to) => (from == null || to == null || from === to ? 0 : to > from ? 1 : -1);
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

export async function renderSupplierSync(view, query = {}) {
  const tab = TABS.some(([k]) => k === query.tab) ? query.tab : "pendientes";
  mount(view, h("div", { class: "page-header" }, h("h1", {}, "Sincronización mayorista")), h("p", { class: "muted" }, "Cargando…"));

  let data, me = null;
  try {
    [data, me] = await Promise.all([loadSupplierSync(), getCurrentUserId()]);
  } catch (err) {
    console.error(err);
    mount(view, h("div", { class: "page-header" }, h("h1", {}, "Sincronización mayorista")), h("p", { class: "form-error" }, errorMessage(err)));
    return;
  }
  const reload = () => renderSupplierSync(view, { ...query, tab });
  const who = (c) => (c.auto_applied ? "automático" : c.decided_by && c.decided_by === me ? "vos" : c.decided_by ? "otro admin" : "—");

  // Estado actual de cada presentación (para detectar cambios hechos a mano después de la consulta).
  const changedSince = (c) => {
    const v = data.variantById.get(Number(c.variant_id));
    return v && (v.cost !== c.old_cost || v.price !== c.old_price);
  };
  const pending = data.open.filter((c) => c.status === "pendiente");
  const conflicts = data.open.filter((c) => c.status === "conflicto").slice(0, 20);
  const lastRun = data.runs[0] ?? null;
  const lastOk = data.runs.find((r) => r.status === "ok") ?? null;

  // ---------- Alertas ----------
  const alerts = [];
  if (IS_PREVIEW) alerts.push(h("li", {}, h("strong", {}, "Vista previa (Preview): solo lectura. "), "Usa la misma base que el sitio publicado, así que acá no se consulta al mayorista ni se cambian precios."));
  if (lastRun && (lastRun.status === "incompleto" || lastRun.status === "error")) {
    alerts.push(h("li", {}, h("strong", {}, `Última consulta ${lastRun.status === "error" ? "con error" : "incompleta"} (${when(lastRun.started_at)}): `), String(lastRun.message ?? "").replace(/\.+$/, ""), ". No se cambió nada."));
  }
  for (const l of data.links.filter((x) => x.mode === "sync")) {
    const sp = data.productById.get(Number(l.supplier_product_id));
    const v = data.variantById.get(Number(l.variant_id));
    if (!sp || !v) continue;
    if (sp.missing_since) {
      const repl = data.products.find((p) => p.id !== sp.id && !p.missing_since && p.sku && p.sku === sp.sku && p.grams === sp.grams);
      alerts.push(h("li", {}, h("strong", {}, v.label), ` · «${sp.name}» ya no aparece en el mayorista desde el ${when(sp.missing_since)}. Se conserva su precio.`,
        repl ? h("button", { type: "button", class: "btn-ghost btn-sm", onClick: () => doLink(v, repl) }, `Vincular a ${repl.sku} ${repl.name}`) : null));
    } else if (sp.unit_price == null && sp.last_seen_at && lastOk) {
      alerts.push(h("li", {}, h("strong", {}, v.label), ` · el mayorista publicó un precio inválido (${sp.raw_price ?? "vacío"}). Se conserva su precio.`));
    }
  }
  const unlinkedCount = data.variants.filter((v) => !data.linkByVariant.has(v.id)).length;
  if (unlinkedCount) alerts.push(h("li", {}, `${plural(unlinkedCount, "presentación de yerba sin vincular", "presentaciones de yerba sin vincular")}. `, h("a", { href: `${ROUTE}?tab=vinculaciones&f=sin` }, "Vincular")));
  if (conflicts.length) alerts.push(h("li", {}, `${plural(conflicts.length, "cambio no se aplicó", "cambios no se aplicaron")} por conflicto (alguien los cambió a mano después de la consulta). Se vuelven a proponer en la próxima consulta.`));

  // ---------- 1. Consultar ----------
  const consultBtn = h("button", { type: "button", class: "btn-primary btn-inline" }, "Consultar precios ahora");
  const consultMsg = h("p", { class: "muted", role: "status" });
  consultBtn.addEventListener("click", async () => {
    consultBtn.disabled = true;
    consultMsg.textContent = "Leyendo el catálogo del mayorista (unos 30 segundos)…";
    try {
      const r = await runSupplierSync();
      if (r?.skip) { toast(r.message ?? SKIP_TEXT[r.skip] ?? r.skip, "error"); consultMsg.textContent = r.message ?? ""; consultBtn.disabled = false; return; }
      if (r?.status === "ok") toast(`Consulta completa: ${r.extracted} de ${r.declared} productos. ${plural(r.stats?.pendientes ?? 0, "cambio pendiente", "cambios pendientes")}.`);
      else toast(`Consulta incompleta: ${String(r?.message ?? "sin detalle").replace(/\.+$/, "")}. No se cambió nada.`, "error");
      reload();
    } catch (err) {
      console.error(err);
      consultMsg.textContent = "";
      toast(errorMessage(err), "error");
      consultBtn.disabled = false;
    }
  });
  const autoFetch = h("input", { type: "checkbox", checked: !!data.settings.auto_fetch });
  autoFetch.addEventListener("change", () => saveSetting({ autoFetch: autoFetch.checked }, autoFetch.checked ? "Consulta diaria activada." : "Consulta diaria desactivada."));

  // ---------- 2. Aplicar ----------
  const autoApply = h("input", { type: "checkbox", checked: !!data.settings.auto_apply });
  const autoApplyConfirm = h("div");
  autoApply.addEventListener("change", () => {
    if (!autoApply.checked) { saveSetting({ autoApply: false }, "Aplicación automática desactivada."); return; }
    autoApply.checked = false;
    mount(autoApplyConfirm, h("div", { class: "confirm-box" },
      h("p", {}, h("strong", {}, "¿Activar la aplicación automática de precios?")),
      h("ul", { class: "change-list" },
        h("li", {}, "Después de cada consulta completa (la diaria entre las 8:00 y las 9:00, o «Consultar precios ahora») se cambian solos el costo y el precio de venta de las yerbas vinculadas cuyo cambio NO tiene alertas."),
        h("li", {}, "Precio de venta = costo × 1,20 redondeado hacia arriba a $50."),
        h("li", {}, "Siempre quedan para tu revisión: variaciones mayores al 25 %, yerbas agotadas en el mayorista, presentaciones sin costo anterior, presentaciones con precio manual y lo que se editó a mano después de la consulta."),
        h("li", {}, "Si la consulta queda incompleta o falla, no se cambia nada. Nunca se tocan stock, nombres, imágenes, descripciones, mates ni accesorios."),
        h("li", {}, "Cada cambio queda en Historial y se puede revertir. Podés desactivarla cuando quieras desde esta misma casilla.")),
      h("div", { class: "actions" },
        h("button", { type: "button", class: "btn-primary btn-inline", onClick: () => saveSetting({ autoApply: true }, "Aplicación automática activada.") }, "Activar"),
        h("button", { type: "button", class: "btn-ghost", onClick: () => mount(autoApplyConfirm) }, "Cancelar"))));
  });

  async function saveSetting(values, message) {
    try { await updateSettings(values); toast(message); }
    catch (err) { toast(errorMessage(err), "error"); }
    reload();
  }

  const runLine = lastRun
    ? h("p", {}, `Última consulta al mayorista: ${when(lastRun.started_at)} (${lastRun.trigger === "cron" ? "automática" : "manual"}) `,
        badge(...(RUN_STATUS[lastRun.status] ?? [lastRun.status])),
        lastRun.extracted_count != null ? h("span", { class: "muted" }, ` · ${lastRun.extracted_count} de ${lastRun.declared_count ?? "?"} productos · ${lastRun.requests ?? "?"} pedidos`) : null)
    : h("p", { class: "muted" }, "Todavía no se consultó al mayorista.");

  const header = [
    h("div", { class: "page-header" }, h("h1", {}, "Sincronización mayorista")),
    h("p", { class: "muted" }, "Costos de las yerbas desde Yerbas de la Buena Mayorista. Precio de venta = costo × 1,20 redondeado hacia arriba a $50. Nunca cambia stock, nombres, imágenes ni descripciones."),
    h("div", { class: "sync-split" },
      h("section", { class: "card", "aria-labelledby": "sync-consult" },
        h("h3", { id: "sync-consult" }, "1. Consultar al mayorista"),
        h("p", { class: "muted" }, "Lee los precios publicados y arma propuestas. ", h("strong", {}, "No cambia nada en povmatero.")),
        runLine,
        lastOk && lastOk !== lastRun ? h("p", { class: "muted" }, `Última completa: ${when(lastOk.started_at)}`) : null,
        h("div", { class: "actions" }, consultBtn),
        consultMsg,
        h("label", { class: "check-line" }, autoFetch, h("span", {}, "Consulta automática todos los días entre las 8:00 y las 9:00"))),
      h("section", { class: "card", "aria-labelledby": "sync-apply" },
        h("h3", { id: "sync-apply" }, "2. Aplicar en povmatero"),
        h("p", { class: "muted" }, "Cambia costo y precio de venta ", h("strong", {}, "solo de lo que aprobás"), ". Si algo se editó a mano después de la consulta, no se pisa."),
        h("p", {}, h("strong", { class: "sync-big" }, String(pending.length)), " ", pending.length === 1 ? "cambio pendiente de revisión" : "cambios pendientes de revisión",
          pending.length ? h("span", { class: "muted" }, ` · ${pending.filter((c) => c.flags.some((f) => BLOCKING.includes(f))).length} con alertas`) : null),
        data.lastApplied
          ? h("p", { class: "sync-applied" }, "Última actualización de precios aplicada en povmatero: ", h("strong", {}, when(data.lastApplied.at)),
              h("span", { class: "muted" }, ` · ${plural(data.lastApplied.count, "precio", "precios")} · ${data.lastApplied.auto ? "automática" : "aprobada a mano"}`))
          : h("p", { class: "muted sync-applied" }, "Todavía no se aplicó ningún precio desde esta sección."),
        h("label", { class: "check-line" }, autoApply, h("span", {}, "Aplicación automática (solo cambios sin alertas)")),
        autoApplyConfirm)),
    alerts.length ? h("section", { class: "notice-warn sync-alerts", role: "alert" }, h("strong", {}, "Para revisar"), h("ul", { class: "change-list" }, alerts)) : null,
    h("nav", { class: "segmented", "aria-label": "Secciones de sincronización" },
      TABS.map(([k, label]) => h("a", { href: `${ROUTE}?tab=${k}`, class: k === tab ? "active" : "", "aria-current": k === tab ? "page" : null },
        k === "pendientes" && pending.length ? `${label} (${pending.length})` : label))),
  ];
  const body = h("div", { class: "page" });
  mount(view, header, body);

  if (tab === "pendientes") renderPending();
  else if (tab === "vinculaciones") renderLinks();
  else if (tab === "mayorista") renderSupplier();
  else renderHistory();

  // ======================= Pendientes =======================
  function renderPending(confirming = null) {
    const selected = renderPending.selected ??= new Set();
    const formula = renderPending.formula ??= new Set();
    for (const id of [...selected]) if (!pending.some((c) => c.id === id)) selected.delete(id);

    if (!pending.length) {
      mount(body, h("div", { class: "empty-box" }, h("p", {}, "No hay cambios pendientes."),
        h("p", { class: "muted" }, lastOk ? `Los costos coinciden con la última consulta completa (${when(lastOk.started_at)}).` : "Consultá al mayorista para ver si hay cambios.")),
        conflictsSection());
      return;
    }

    const rows = pending
      .map((c) => ({ c, v: data.variantById.get(Number(c.variant_id)), sp: data.productById.get(Number(c.supplier_product_id)) }))
      .sort((a, b) => (a.v?.label ?? "").localeCompare(b.v?.label ?? "", "es"));

    const items = [];
    const tr = rows.map(({ c, v, sp }) => {
      const box = h("input", { type: "checkbox", checked: selected.has(c.id), "aria-label": `Seleccionar ${v?.label ?? c.variant_id}` });
      box.addEventListener("change", () => { box.checked ? selected.add(c.id) : selected.delete(c.id); renderPending(); });
      const stale = changedSince(c);
      const manual = c.price_mode === "manual";
      const fPrice = yerbaPrice(c.new_cost);
      const useF = h("input", { type: "checkbox", checked: formula.has(c.id) });
      useF.addEventListener("change", () => { useF.checked ? formula.add(c.id) : formula.delete(c.id); renderPending(); });
      const newPrice = manual ? (formula.has(c.id) ? fPrice : c.old_price) : c.new_price;
      const costP = pct(c.old_cost, c.new_cost), priceP = pct(c.old_price, newPrice);
      const alert = c.flags.some((f) => BLOCKING.includes(f)) || stale;
      const row = h("tr", { class: alert ? "row-dirty" : "" },
        h("td", { class: "center" }, box),
        h("td", { class: "sync-name" }, v ? h("a", { href: `#/productos/${v.product.id}?tab=precios` }, v.label) : `Presentación ${c.variant_id}`,
          sp ? h("small", { class: "muted sync-sup" }, h("a", { href: sp.url, target: "_blank", rel: "noopener noreferrer", title: sp.name }, sp.sku ?? "mayorista"), ` · ${sp.name}`) : null),
        h("td", { class: "num sync-move" },
          h("span", {}, c.old_cost == null ? h("span", { class: "muted" }, "sin costo") : formatPrice(c.old_cost), " → ", h("strong", {}, formatPrice(c.new_cost))),
          pctEl(costP)),
        h("td", { class: "num sync-move" },
          manual && !formula.has(c.id)
            ? [h("span", {}, formatPrice(c.old_price)), h("small", { class: "muted" }, "se respeta")]
            : [h("span", {}, formatPrice(c.old_price), " → ", h("strong", {}, formatPrice(newPrice))), pctEl(priceP)]),
        h("td", {},
          c.flags.map((f) => badge(...(FLAG[f] ?? [f]))),
          stale ? badge("Cambió desde la consulta: no se va a aplicar", "sync-flag sync-flag-red") : null,
          manual ? h("label", { class: "check-line check-sm" }, useF, h("span", {}, `Usar fórmula (${formatPrice(fPrice)})`)) : null),
        h("td", {}, h("div", { class: "actions" },
          h("button", { type: "button", class: "btn-ghost btn-sm", onClick: () => renderPending({ ids: [c.id] }) }, "Aprobar"),
          h("button", { type: "button", class: "btn-ghost btn-sm", onClick: () => doReject([c.id]) }, "Descartar"))));
      items.push({ tr: row, alert, brand: v?.product.brand ?? null,
        dir: direction(c.old_cost, c.new_cost) || direction(c.old_price, newPrice),
        text: deaccent(`${v?.label ?? ""} ${v?.product.brand ?? ""} ${v?.sku ?? ""} ${v?.product.sku ?? ""} ${sp?.sku ?? ""} ${sp?.name ?? ""}`) });
      return row;
    });
    const pendingFilters = filterBar(renderPending.filters ??= {}, items, { label: "cambios pendientes",
      kinds: [["", "Todos los cambios"], ["sube", "Aumentos"], ["baja", "Disminuciones"], ["alertas", "Con alertas"], ["limpias", "Sin alertas"]] });

    const clean = pending.filter((c) => !c.flags.some((f) => BLOCKING.includes(f)) && !changedSince(c)).map((c) => c.id);
    const selectClean = h("button", { type: "button", class: "btn-ghost btn-sm" }, `Seleccionar los ${clean.length} sin alertas`);
    selectClean.addEventListener("click", () => { selected.clear(); clean.forEach((id) => selected.add(id)); renderPending(); });
    const selectNone = h("button", { type: "button", class: "btn-ghost btn-sm", disabled: !selected.size }, "Quitar selección");
    selectNone.addEventListener("click", () => { selected.clear(); renderPending(); });

    const confirmIds = confirming?.ids ?? null;
    const confirmBox = confirmIds ? (() => {
      const list = pending.filter((c) => confirmIds.includes(c.id));
      const withAlerts = list.filter((c) => c.flags.some((f) => BLOCKING.includes(f))).length;
      return h("div", { class: "confirm-box", role: "alertdialog", "aria-label": "Confirmar cambios" },
        h("p", {}, h("strong", {}, `Aplicar ${plural(list.length, "cambio", "cambios")} en povmatero.`), " Cambia costo y precio de venta en la tienda."),
        withAlerts ? h("p", {}, `${plural(withAlerts, "tiene", "tienen")} alertas: revisalos antes de confirmar.`) : null,
        h("p", { class: "muted" }, "Si alguno se editó a mano después de la consulta, no se aplica (queda como conflicto)."),
        h("div", { class: "actions" },
          h("button", { type: "button", class: "btn-primary btn-inline", onClick: () => doApply(confirmIds) }, "Confirmar y aplicar"),
          h("button", { type: "button", class: "btn-ghost", onClick: () => renderPending() }, "Cancelar")));
    })() : null;

    mount(body,
      h("section", { class: "card" },
        h("div", { class: "panel-head" }, h("h3", {}, "Cambios propuestos"),
          h("div", { class: "actions" }, selectClean, selectNone,
            h("button", { type: "button", class: "btn-primary btn-sm", disabled: !selected.size || !!confirming, onClick: () => renderPending({ ids: [...selected] }) },
              selected.size ? `Aprobar ${selected.size}` : "Aprobar"))),
        h("p", { class: "muted" }, "Costo nuevo = precio final vigente por unidad que publica el mayorista (si está rebajado, el rebajado; nunca el tachado ni descuentos por cantidad o medio de pago). Nada se aplica hasta que aprobás."),
        pendingFilters,
        h("div", { class: "table-wrap" }, h("table", { class: "table sync-table" },
          h("thead", {}, h("tr", {}, ["", "Yerba · producto del mayorista", "Costo", "Precio de venta", "Alertas", ""].map((t) => h("th", {}, t)))),
          h("tbody", {}, tr))),
        h("div", { class: "actions sync-bulk" },
          h("button", { type: "button", class: "btn-primary btn-inline", disabled: !selected.size || !!confirming, onClick: () => renderPending({ ids: [...selected] }) },
            selected.size ? `Aprobar ${plural(selected.size, "seleccionado", "seleccionados")}` : "Aprobar seleccionados"),
          h("button", { type: "button", class: "btn-ghost", disabled: !selected.size || !!confirming, onClick: () => doReject([...selected]) }, "Descartar seleccionados")),
        confirmBox),
      conflictsSection());
    if (confirmBox) confirmBox.scrollIntoView?.({ block: "nearest" });

    async function doApply(ids) {
      const formulaIds = ids.filter((id) => formula.has(id));
      mount(body, h("p", { class: "muted" }, "Aplicando…"));
      try {
        const res = await applyChanges(ids, formulaIds);
        const count = (r) => res.filter((x) => x.result === r).length;
        const okN = count("aplicado"), conf = count("conflicto"), bad = res.length - okN - conf;
        toast(`${plural(okN, "cambio aplicado", "cambios aplicados")}${conf ? ` · ${conf} con conflicto (no se aplicaron)` : ""}${bad ? ` · ${bad} sin aplicar` : ""}.`, conf || bad ? "error" : "ok");
        selected.clear(); formula.clear();
      } catch (err) {
        console.error(err);
        toast(errorMessage(err), "error");
      }
      reload();
    }
  }

  async function doReject(ids) {
    try { const n = await rejectChanges(ids); toast(`${plural(n, "cambio descartado", "cambios descartados")}. Se vuelven a proponer si el mayorista cambia de precio.`); }
    catch (err) { toast(errorMessage(err), "error"); }
    renderPending.selected?.clear();
    reload();
  }

  function conflictsSection() {
    if (!conflicts.length) return null;
    return h("section", { class: "card" },
      h("h3", {}, "Conflictos recientes"),
      h("p", { class: "muted" }, "No se aplicaron porque el costo o el precio cambió después de la consulta. No se tocó nada."),
      h("ul", { class: "change-list" }, conflicts.map((c) => h("li", {}, h("strong", {}, data.variantById.get(Number(c.variant_id))?.label ?? `Presentación ${c.variant_id}`), ` · ${when(c.decided_at)} · ${c.detail ?? ""}`))));
  }

  // ======================= Vinculaciones =======================
  async function doLink(v, sp) {
    try {
      await linkVariant(v.id, Number(sp.id));
      toast(`${v.label} vinculada a ${sp.sku ?? ""} ${sp.name}. Revisá la propuesta en Pendientes.`);
    } catch (err) { toast(errorMessage(err), "error"); }
    reload();
  }

  function renderLinks() {
    const filter = query.f ?? "todas";
    const state = (v) => {
      const l = data.linkByVariant.get(v.id);
      return !l ? "sin" : l.mode === "manual" ? "excluida" : "vinculada";
    };
    const counts = { todas: data.variants.length, vinculada: 0, sin: 0, excluida: 0 };
    for (const v of data.variants) counts[state(v)]++;
    const filters = [["todas", "Todas"], ["vinculada", "Vinculadas"], ["sin", "Sin vincular"], ["excluida", "Excluidas"]];
    const list = data.variants.filter((v) => filter === "todas" || state(v) === filter);

    const rows = list.map((v) => {
      const l = data.linkByVariant.get(v.id);
      const st = state(v);
      const sp = l?.supplier_product_id ? data.productById.get(Number(l.supplier_product_id)) : null;
      const cell = h("td", {});
      const actions = h("td", {});

      function showPicker(current = null) {
        const options = suggestFor(v, data);
        if (current) options.unshift(current);
        const select = h("select", { class: "input", "aria-label": `Producto del mayorista para ${v.label}` },
          h("option", { value: "" }, options.length ? "Elegí el producto del mayorista…" : "No hay productos libres de ese peso"),
          options.map((p) => h("option", { value: String(p.id) }, `${p.sku ?? ""} · ${p.name} · ${p.unit_price == null ? "sin precio" : formatPrice(p.unit_price)}${p.available ? "" : " · agotado"}`)));
        const go = h("button", { type: "button", class: "btn-primary btn-sm", disabled: true }, "Vincular");
        select.addEventListener("change", () => { go.disabled = !select.value; });
        go.addEventListener("click", () => doLink(v, data.productById.get(Number(select.value))));
        mount(cell, h("div", { class: "sync-picker" }, select, go,
          current ? h("button", { type: "button", class: "btn-ghost btn-sm", onClick: () => renderLinks() }, "Cancelar") : null),
          h("small", { class: "hint" }, "Solo se listan yerbas del mismo peso que no están vinculadas. Elegí con cuidado la variedad."));
      }

      function showExclude() {
        const note = h("input", { class: "input", maxlength: "200", placeholder: "Motivo (opcional)", "aria-label": "Motivo de la exclusión" });
        mount(actions, h("div", { class: "sync-picker" }, note,
          h("button", { type: "button", class: "btn-primary btn-sm", onClick: async () => {
            try { await excludeVariant(v.id, note.value.trim() || null); toast(`${v.label}: precio manual, sin sincronización.`); }
            catch (err) { toast(errorMessage(err), "error"); }
            reload();
          } }, "Excluir"),
          h("button", { type: "button", class: "btn-ghost btn-sm", onClick: () => renderLinks() }, "Cancelar")));
      }

      async function doUnlink(message) {
        try { await unlinkVariant(v.id); toast(message); } catch (err) { toast(errorMessage(err), "error"); }
        reload();
      }

      if (st === "vinculada") {
        mount(cell, sp ? h("a", { href: sp.url, target: "_blank", rel: "noopener noreferrer" }, `${sp.sku ?? ""} ${sp.name}`) : "—",
          sp?.missing_since ? badge("Ya no aparece", "badge-error") : null,
          sp && !sp.available ? badge("Agotada", "badge-warn") : null);
        mount(actions, h("div", { class: "actions" },
          h("button", { type: "button", class: "btn-ghost btn-sm", onClick: () => showPicker(sp) }, "Cambiar"),
          h("button", { type: "button", class: "btn-ghost btn-sm", onClick: showExclude }, "Excluir"),
          h("button", { type: "button", class: "btn-ghost btn-sm", onClick: () => doUnlink(`${v.label}: vinculación quitada.`) }, "Quitar")));
      } else if (st === "excluida") {
        mount(cell, h("span", { class: "muted" }, l.note || "Precio manual"));
        mount(actions, h("button", { type: "button", class: "btn-ghost btn-sm", onClick: () => doUnlink(`${v.label}: vuelve a «sin vincular».`) }, "Volver a sincronizar"));
      } else {
        showPicker();
        mount(actions, h("button", { type: "button", class: "btn-ghost btn-sm", onClick: showExclude }, "Excluir"));
      }

      return h("tr", {},
        h("td", {}, h("a", { href: `#/productos/${v.product.id}?tab=precios` }, v.label), v.product.is_active ? null : h("small", { class: "muted" }, " · borrador")),
        h("td", {}, st === "vinculada" ? badge("Vinculada", "badge-ok") : st === "excluida" ? badge("Excluida", "chip-general") : badge("Sin vincular", "badge-warn")),
        cell,
        h("td", { class: "num" }, sp?.unit_price == null ? "—" : formatPrice(sp.unit_price)),
        h("td", { class: "num" }, v.cost == null ? h("span", { class: "muted" }, "sin costo") : formatPrice(v.cost)),
        h("td", { class: "num" }, formatPrice(v.price)),
        actions);
    });

    mount(body,
      h("nav", { class: "segmented", "aria-label": "Filtrar presentaciones" },
        filters.map(([k, label]) => h("a", { href: `${ROUTE}?tab=vinculaciones&f=${k}`, class: k === filter ? "active" : "" }, `${label} (${counts[k]})`))),
      h("section", { class: "card" },
        h("p", { class: "muted" }, "Cada presentación se vincula a un producto del mayorista por su código persistente (id de Tiendanube y SKU). Vincular solo crea una propuesta: no cambia precios hasta que la aprobás."),
        h("div", { class: "table-wrap" }, h("table", { class: "table sync-table" },
          h("thead", {}, h("tr", {}, ["Presentación", "Estado", "Producto del mayorista", "Precio mayorista", "Costo actual", "Precio actual", ""].map((t) => h("th", {}, t)))),
          h("tbody", {}, rows.length ? rows : h("tr", {}, h("td", { class: "empty", colspan: "7" }, "Nada en esta lista.")))))));
  }

  // ======================= Precios del mayorista =======================
  function renderSupplier() {
    const filter = query.f ?? "yerbas";
    const search = h("input", { type: "search", class: "input", placeholder: "Buscar por nombre o SKU", "aria-label": "Buscar en el catálogo del mayorista", value: query.q ?? "" });
    const filters = [["yerbas", "Yerbas"], ["sin", "Sin vincular"], ["vinculados", "Vinculados"], ["agotados", "Agotados"], ["ignorados", "No los vendemos"], ["accesorios", "Accesorios (excluidos)"], ["desaparecidos", "Ya no aparecen"]];
    const test = {
      yerbas: (p) => p.kind === "yerba" && !p.missing_since,
      sin: (p) => p.kind === "yerba" && !p.ignored && !p.missing_since && !data.linkBySupplier.has(Number(p.id)),
      vinculados: (p) => data.linkBySupplier.has(Number(p.id)),
      agotados: (p) => !p.available && !p.missing_since,
      ignorados: (p) => p.ignored,
      accesorios: (p) => p.kind === "accesorio",
      desaparecidos: (p) => !!p.missing_since,
    };
    const tbody = h("tbody");
    function draw() {
      const q = search.value.trim().toLowerCase();
      const list = data.products.filter((p) => (test[filter] ?? test.yerbas)(p) && (!q || `${p.sku ?? ""} ${p.name}`.toLowerCase().includes(q)));
      mount(tbody, list.length ? list.map((p) => {
        const link = data.linkBySupplier.get(Number(p.id));
        const v = link ? data.variantById.get(Number(link.variant_id)) : null;
        const histCell = h("td", {});
        const histBtn = h("button", { type: "button", class: "btn-ghost btn-sm" }, "Historial");
        histBtn.addEventListener("click", async () => {
          histBtn.disabled = true;
          try {
            const rows = await listSupplierPriceHistory(p.id);
            mount(histCell, h("ul", { class: "change-list sync-hist" }, rows.map((r) => h("li", {}, `${when(r.observed_at)} · ${r.unit_price == null ? "inválido" : formatPrice(r.unit_price)}${r.available ? "" : " · agotado"}`))));
          } catch (err) { toast(errorMessage(err), "error"); histBtn.disabled = false; }
        });
        mount(histCell, histBtn);
        const ign = p.kind === "yerba" && !link
          ? h("button", { type: "button", class: "btn-ghost btn-sm", onClick: async () => {
              try { await setProductIgnored(p.id, !p.ignored); toast(p.ignored ? "Vuelve a la lista de sin vincular." : "Marcado como «no lo vendemos»."); }
              catch (err) { toast(errorMessage(err), "error"); }
              reload();
            } }, p.ignored ? "Lo vendemos" : "No lo vendemos")
          : null;
        return h("tr", {},
          h("td", {}, p.sku ?? "—"),
          h("td", {}, h("a", { href: p.url, target: "_blank", rel: "noopener noreferrer" }, p.name),
            p.missing_since ? badge(`Ya no aparece (${when(p.missing_since)})`, "badge-error") : null),
          h("td", { class: "num" }, p.grams ? (p.grams >= 1000 ? `${String(p.grams / 1000).replace(".", ",")} kg` : `${p.grams} g`) : "—"),
          h("td", { class: "num" }, p.unit_price == null ? h("span", { class: "form-error" }, `inválido (${p.raw_price ?? "vacío"})`) : h("strong", {}, formatPrice(p.unit_price))),
          h("td", {}, p.quantity_promo ? h("span", { class: "muted" }, `${p.quantity_promo} (no se aplica)`) : "—"),
          h("td", {}, p.available ? "Disponible" : badge("Agotado", "badge-warn")),
          h("td", {}, v ? h("a", { href: `${ROUTE}?tab=vinculaciones` }, v.label) : p.kind === "accesorio" ? h("span", { class: "muted" }, "Accesorio: no se sincroniza") : p.ignored ? h("span", { class: "muted" }, "No lo vendemos") : h("span", { class: "muted" }, "Sin vincular")),
          histCell,
          h("td", {}, ign));
      }) : h("tr", {}, h("td", { class: "empty", colspan: "9" }, "Sin resultados.")));
    }
    search.addEventListener("input", draw);
    mount(body,
      h("nav", { class: "segmented", "aria-label": "Filtrar catálogo del mayorista" },
        filters.map(([k, label]) => h("a", { href: `${ROUTE}?tab=mayorista&f=${k}`, class: k === filter ? "active" : "" }, label))),
      h("section", { class: "card" },
        h("p", { class: "muted" }, lastOk
          ? `Precios de la última consulta completa (${when(lastOk.started_at)}). Esto es solo lo que publica el mayorista: no cambia nada en povmatero.`
          : "Todavía no hay una consulta completa: los precios aparecen después de la primera."),
        h("div", { class: "toolbar" }, search),
        h("div", { class: "table-wrap" }, h("table", { class: "table sync-table" },
          h("thead", {}, h("tr", {}, ["SKU", "Producto", "Peso", "Precio unitario", "Descuento por cantidad", "Stock", ["En ", h("span", { class: "brand-name" }, "povmatero")], "", ""].map((t) => h("th", {}, t)))),
          tbody))));
    draw();
  }

  // ======================= Historial =======================
  function renderHistory() {
    const runRows = data.runs.map((r) => h("tr", {},
      h("td", {}, when(r.started_at)),
      h("td", {}, r.trigger === "cron" ? "Automática" : "Manual"),
      h("td", {}, badge(...(RUN_STATUS[r.status] ?? [r.status]))),
      h("td", { class: "num" }, r.extracted_count == null ? "—" : `${r.extracted_count} / ${r.declared_count ?? "?"}`),
      h("td", { class: "num" }, r.requests ?? "—"),
      h("td", {}, r.status === "ok"
        ? `${r.stats?.propuestas ?? 0} propuestas · ${r.stats?.nuevos ?? 0} productos nuevos · ${r.stats?.desaparecidos ?? 0} desaparecidos${r.stats?.aplicados_auto ? ` · ${r.stats.aplicados_auto} aplicados solos` : ""}`
        : h("span", { class: "muted" }, r.message ?? ""))));

    const histItems = [];
    const changeRows = data.history.map((c) => {
      const v = data.variantById.get(Number(c.variant_id));
      const sp = data.productById.get(Number(c.supplier_product_id));
      const status = { aplicado: ["Aplicado", "badge-ok"], rechazado: ["Descartado", "chip-general"], revertido: ["Revertido", "badge-warn"] }[c.status];
      const revertCell = h("td", {});
      if (c.status === "aplicado") {
        const btn = h("button", { type: "button", class: "btn-ghost btn-sm" }, "Revertir");
        btn.addEventListener("click", () => mount(revertCell, h("div", { class: "sync-picker" },
          h("span", {}, `¿Volver a ${c.old_cost == null ? "sin costo" : formatPrice(c.old_cost)} / ${formatPrice(c.old_price)}?`),
          h("button", { type: "button", class: "btn-primary btn-sm", onClick: async () => {
            try {
              const r = await revertChange(c.id);
              if (r.result === "revertido") toast(`${v?.label ?? "Presentación"}: revertido.`);
              else toast(r.detail ?? "No se pudo revertir.", "error");
            } catch (err) { toast(errorMessage(err), "error"); }
            reload();
          } }, "Revertir"),
          h("button", { type: "button", class: "btn-ghost btn-sm", onClick: () => mount(revertCell, btn) }, "Cancelar"))));
        mount(revertCell, btn);
      }
      const row = h("tr", {},
        h("td", {}, when(c.reverted_at ?? c.decided_at ?? c.created_at)),
        h("td", {}, v?.label ?? `Presentación ${c.variant_id}`),
        h("td", { class: "num sync-move" }, h("span", {}, `${c.old_cost == null ? "sin costo" : formatPrice(c.old_cost)} → ${formatPrice(c.new_cost)}`), pctEl(pct(c.old_cost, c.new_cost))),
        h("td", { class: "num sync-move" }, c.new_price == null ? h("span", { class: "muted" }, `${formatPrice(c.old_price)} (se respetó)`) : [h("span", {}, `${formatPrice(c.old_price)} → ${formatPrice(c.new_price)}`), pctEl(pct(c.old_price, c.new_price))]),
        h("td", {}, badge(...status), c.status === "rechazado" ? null : h("small", { class: "muted" }, ` · ${who(c)}`)),
        revertCell);
      histItems.push({ tr: row, alert: false, brand: v?.product.brand ?? null, dir: direction(c.old_cost, c.new_cost),
        text: deaccent(`${v?.label ?? ""} ${v?.product.brand ?? ""} ${v?.sku ?? ""} ${sp?.sku ?? ""} ${sp?.name ?? ""}`) });
      return row;
    });

    mount(body,
      h("section", { class: "card" },
        h("h3", {}, "Consultas al mayorista"),
        h("div", { class: "table-wrap" }, h("table", { class: "table sync-table" },
          h("thead", {}, h("tr", {}, ["Fecha", "Origen", "Resultado", "Productos", "Pedidos", "Detalle"].map((t) => h("th", {}, t)))),
          h("tbody", {}, runRows.length ? runRows : h("tr", {}, h("td", { class: "empty", colspan: "6" }, "Todavía no hay consultas.")))))),
      h("section", { class: "card" },
        h("h3", {}, "Actualizaciones en povmatero"),
        h("p", { class: "muted" }, "Revertir vuelve al costo y precio anteriores solo si nadie los cambió después; si cambiaron, no se pisa nada."),
        histItems.length ? filterBar(renderHistory.filters ??= {}, histItems, { label: "actualizaciones", kinds: [["", "Todas"], ["sube", "Aumentos"], ["baja", "Disminuciones"]] }) : null,
        h("div", { class: "table-wrap" }, h("table", { class: "table sync-table" },
          h("thead", {}, h("tr", {}, ["Fecha", "Yerba", "Costo", "Precio de venta", "Estado", ""].map((t) => h("th", {}, t)))),
          h("tbody", {}, changeRows.length ? changeRows : h("tr", {}, h("td", { class: "empty", colspan: "6" }, "Todavía no hay actualizaciones.")))))));
  }
}
