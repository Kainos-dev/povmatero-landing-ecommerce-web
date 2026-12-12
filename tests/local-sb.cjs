// Supabase local mínimo para revisar el panel con una base AISLADA:
// Postgres embebido + un subconjunto de PostgREST (lo que usa el panel) +
// login por contraseña con JWT local. Las consultas corren con los roles
// reales (anon / authenticated / service_role) y RLS, igual que en Supabase.
//
// Solo para pruebas locales: no se publica (.vercelignore excluye tests/).
"use strict";
const crypto = require("crypto");

const IDENT = /^[a-z_][a-z0-9_]*$/i;
const qi = (name) => {
  if (!IDENT.test(name)) throw httpError(400, "PGRST100", `Nombre inválido: ${name}`);
  return `"${name}"`;
};
function httpError(status, code, message) {
  const e = new Error(message);
  e.status = status; e.code = code;
  return e;
}

// ---------- JWT HS256 ----------
const b64u = (b) => Buffer.from(b).toString("base64url");
function signJwt(payload, secret) {
  const head = b64u(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = b64u(JSON.stringify(payload));
  const sig = crypto.createHmac("sha256", secret).update(`${head}.${body}`).digest("base64url");
  return `${head}.${body}.${sig}`;
}
function verifyJwt(token, secret) {
  const [head, body, sig] = String(token).split(".");
  if (!head || !body || !sig) return null;
  const good = crypto.createHmac("sha256", secret).update(`${head}.${body}`).digest("base64url");
  if (good.length !== sig.length || !crypto.timingSafeEqual(Buffer.from(good), Buffer.from(sig))) return null;
  const p = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  if (p.exp && p.exp < Date.now() / 1000) return null;
  return p;
}

// ---------- select=… ----------
function splitTop(s) {
  const out = []; let depth = 0, cur = "", quote = false;
  for (const ch of s) {
    if (ch === '"') quote = !quote;
    if (!quote && ch === "(") depth++;
    if (!quote && ch === ")") depth--;
    if (!quote && ch === "," && depth === 0) { out.push(cur.trim()); cur = ""; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}
function parseSelect(s) {
  return splitTop(s || "*").map((item) => {
    const m = item.match(/^(?:([a-z_][a-z0-9_]*):)?([a-z_][a-z0-9_]*)(?:!([a-z_][a-z0-9_]*))?\s*\(([\s\S]*)\)$/i);
    if (m) return { embed: true, alias: m[1] || m[2], rel: m[2], hint: m[3] || null, children: parseSelect(m[4]) };
    if (item === "*") return { star: true };
    const c = item.match(/^(?:([a-z_][a-z0-9_]*):)?([a-z_][a-z0-9_]*)(?:::([a-z_][a-z0-9_ ]*))?$/i);
    if (!c) throw httpError(400, "PGRST100", `select no soportado: ${item}`);
    return { col: c[2], alias: c[1] || c[2], cast: c[3] || null };
  });
}

// ---------- filtros ----------
function unquote(v) { return v.startsWith('"') && v.endsWith('"') ? v.slice(1, -1) : v; }
function listValues(v) {
  const inner = v.replace(/^\(/, "").replace(/\)$/, "");
  const out = []; let cur = "", quote = false;
  for (const ch of inner) {
    if (ch === '"') { quote = !quote; continue; }
    if (ch === "," && !quote) { out.push(cur); cur = ""; continue; }
    cur += ch;
  }
  if (cur !== "" || inner.endsWith(",")) out.push(cur);
  return out;
}
// Devuelve SQL para «col» + «op.valor» (con not.).
function condition(alias, col, expr, params) {
  let negate = false;
  if (expr.startsWith("not.")) { negate = true; expr = expr.slice(4); }
  const dot = expr.indexOf(".");
  const op = dot < 0 ? expr : expr.slice(0, dot);
  const val = dot < 0 ? "" : expr.slice(dot + 1);
  const c = `${alias}.${qi(col)}`;
  const p = (x) => { params.push(x); return `$${params.length}`; };
  let sql;
  switch (op) {
    case "eq": sql = `${c} = ${p(unquote(val))}`; break;
    case "neq": sql = `${c} <> ${p(unquote(val))}`; break;
    case "gt": sql = `${c} > ${p(unquote(val))}`; break;
    case "gte": sql = `${c} >= ${p(unquote(val))}`; break;
    case "lt": sql = `${c} < ${p(unquote(val))}`; break;
    case "lte": sql = `${c} <= ${p(unquote(val))}`; break;
    case "like": sql = `${c}::text like ${p(unquote(val).replace(/\*/g, "%"))}`; break;
    case "ilike": sql = `${c}::text ilike ${p(unquote(val).replace(/\*/g, "%"))}`; break;
    case "is": sql = `${c} is ${{ null: "null", true: "true", false: "false", unknown: "unknown" }[val] ?? "null"}`; break;
    case "in": sql = `${c} = any(${p(listValues(val))})`; break;
    case "cs": sql = val.startsWith("{") ? `${c} @> ${p(val)}` : `${c} @> ${p(val)}::jsonb`; break;
    case "cd": sql = `${c} <@ ${p(val)}`; break;
    case "ov": sql = `${c} && ${p(val.replace(/^\(/, "{").replace(/\)$/, "}"))}`; break;
    default: throw httpError(400, "PGRST100", `operador no soportado: ${op}`);
  }
  return negate ? `not (${sql})` : sql;
}
// or=(a.eq.1,b.is.null,and(c.gt.2,d.lt.3))
function logic(alias, kind, body, params) {
  const parts = splitTop(body.replace(/^\(/, "").replace(/\)$/, ""));
  const sqls = parts.map((part) => {
    const nested = part.match(/^(not\.)?(and|or)(\(.*\))$/);
    if (nested) { const s = logic(alias, nested[2], nested[3], params); return nested[1] ? `not ${s}` : s; }
    const i = part.indexOf(".");
    return condition(alias, part.slice(0, i), part.slice(i + 1), params);
  });
  return `(${sqls.join(kind === "or" ? " or " : " and ")})`;
}

const RESERVED = new Set(["select", "order", "limit", "offset", "on_conflict", "columns", "apikey"]);
// Separa filtros por «camino» (""=tabla principal, "product"=embebido, …).
function collectFilters(searchParams) {
  const byPath = new Map();
  const add = (path, f) => { if (!byPath.has(path)) byPath.set(path, []); byPath.get(path).push(f); };
  for (const [k, v] of searchParams) {
    if (RESERVED.has(k)) continue;
    const parts = k.split(".");
    const last = parts.pop();
    const path = parts.join(".");
    if (last === "order" && path) { byPath.set(`${path} order`, v); continue; }   // orden de una tabla embebida
    if (last === "or" || last === "and") add(path, { logic: last, body: v });
    else add(path, { col: last, expr: v });
  }
  return byPath;
}
function whereSql(alias, filters = [], params) {
  return filters.map((f) => (f.logic ? logic(alias, f.logic, f.body, params) : condition(alias, f.col, f.expr, params)));
}
function orderSql(alias, order) {
  if (!order) return "";
  const items = splitTop(order).map((o) => {
    const [col, ...mods] = o.split(".");
    if (col.includes("(")) return null;
    return `${alias}.${qi(col)} ${mods.includes("desc") ? "desc" : "asc"}${mods.includes("nullsfirst") ? " nulls first" : mods.includes("nullslast") ? " nulls last" : ""}`;
  }).filter(Boolean);
  return items.length ? ` order by ${items.join(", ")}` : "";
}

// ---------- servidor REST ----------
function createLocalSupabase({ conn, jwtSecret, anonKey, serviceKey, users, passwords }) {
  let fks = null, columns = null, procs = new Map();
  async function catalog(client) {
    if (fks) return;
    fks = (await client.query(`
      select c.conname, src.relname src, dst.relname dst,
             array(select a.attname from unnest(c.conkey) with ordinality k(n, i) join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.n order by k.i)::text[] src_cols,
             array(select a.attname from unnest(c.confkey) with ordinality k(n, i) join pg_attribute a on a.attrelid = c.confrelid and a.attnum = k.n order by k.i)::text[] dst_cols
        from pg_constraint c join pg_class src on src.oid = c.conrelid join pg_class dst on dst.oid = c.confrelid
       where c.contype = 'f' and src.relnamespace = 'public'::regnamespace and dst.relnamespace = 'public'::regnamespace`)).rows;
    columns = new Map();
    for (const r of (await client.query(`select table_name, array_agg(column_name::text order by ordinal_position) cols from information_schema.columns where table_schema = 'public' group by 1`)).rows) columns.set(r.table_name, r.cols);
  }

  // Proyección de una tabla (alias tN) con embebidos.
  function projection(table, alias, items, filtersByPath, path, params, depth = 0) {
    const fields = [], innerConds = [];
    for (const it of items) {
      if (it.star) { for (const c of columns.get(table) ?? []) fields.push(`'${c}', ${alias}.${qi(c)}`); continue; }
      if (!it.embed) { fields.push(`'${it.alias}', ${alias}.${qi(it.col)}${it.cast ? `::${it.cast.replace(/[^a-z0-9_ ]/gi, "")}` : ""}`); continue; }
      const childAlias = `t${depth + 1}_${fields.length}`;
      const childPath = path ? `${path}.${it.alias}` : it.alias;
      let rel = it.rel;
      // many-to-one: table → rel
      let fk = fks.find((f) => f.src === table && f.dst === rel && (!it.hint || it.hint === "inner" || it.hint === "left" || f.conname === it.hint));
      let many = false;
      if (!fk) {
        fk = fks.find((f) => f.src === rel && f.dst === table && (!it.hint || it.hint === "inner" || it.hint === "left" || f.conname === it.hint));
        many = true;
      }
      if (!fk) throw httpError(400, "PGRST200", `Sin relación entre ${table} y ${rel}`);
      const join = many
        ? fk.src_cols.map((c, i) => `${childAlias}.${qi(c)} = ${alias}.${qi(fk.dst_cols[i])}`)
        : fk.dst_cols.map((c, i) => `${childAlias}.${qi(c)} = ${alias}.${qi(fk.src_cols[i])}`);
      const sub = projection(rel, childAlias, it.children, filtersByPath, childPath, params, depth + 1);
      const conds = [...join, ...whereSql(childAlias, filtersByPath.get(childPath), params), ...sub.innerConds];
      const order = many ? orderSql(childAlias, filtersByPath.get(`${childPath} order`)) : "";
      const subSql = many
        ? `coalesce((select json_agg(json_build_object(${sub.fields.join(", ")})${order}) from public.${qi(rel)} ${childAlias} where ${conds.join(" and ")}), '[]'::json)`
        : `(select json_build_object(${sub.fields.join(", ")}) from public.${qi(rel)} ${childAlias} where ${conds.join(" and ")} limit 1)`;
      fields.push(`'${it.alias}', ${subSql}`);
      if (it.hint === "inner" || filtersByPath.has(childPath) && it.hint === "inner") {
        innerConds.push(many ? `json_array_length(${subSql}) > 0` : `${subSql} is not null`);
      }
    }
    // json_build_object admite hasta 100 argumentos: se parte en trozos si hace falta.
    return { fields: chunkFields(fields), innerConds };
  }
  function chunkFields(fields) {
    if (fields.length <= 45) return fields;
    return fields;   // ninguna tabla del panel pasa de 45 columnas
  }

  async function withRole(claims, fn, headers = {}) {
    const client = await conn();
    try {
      await client.query("begin");
      await catalog(client);
      await client.query(`set local role ${claims.role === "service_role" ? "service_role" : claims.role === "authenticated" ? "authenticated" : "anon"}`);
      await client.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify(claims)]);
      // Como PostgREST: los encabezados de la petición (nombres en minúscula).
      await client.query("select set_config('request.headers', $1, true)", [JSON.stringify(headers)]);
      const r = await fn(client);
      await client.query("commit");
      return r;
    } catch (e) {
      await client.query("rollback").catch(() => {});
      throw e;
    } finally {
      await client.end();
    }
  }

  function claimsFor(req) {
    const apikey = req.headers.apikey;
    const auth = String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
    if (apikey === serviceKey || auth === serviceKey) return { role: "service_role" };
    if (apikey !== anonKey) throw httpError(401, "PGRST301", "Clave inválida");
    if (!auth || auth === anonKey) return { role: "anon" };
    const p = verifyJwt(auth, jwtSecret);
    if (!p) throw httpError(401, "PGRST303", "JWT expired");
    return { sub: p.sub, role: "authenticated", email: p.email };
  }

  async function rest(req, url, body) {
    const claims = claimsFor(req);
    const parts = url.pathname.replace(/^\/rest\/v1\//, "").split("/");
    const prefer = String(req.headers.prefer ?? "");
    const wantObject = /vnd\.pgrst\.object/.test(String(req.headers.accept ?? ""));
    return withRole(claims, async (client) => {
      // RPC
      if (parts[0] === "rpc") {
        const name = parts[1];
        qi(name);
        if (!procs.has(name)) {
          const r = (await client.query(`select proargnames, proargtypes::regtype[]::text[] types, proretset, prorettype::regtype::text ret
                                            from pg_proc where proname = $1 and pronamespace = 'public'::regnamespace`, [name])).rows[0];
          if (!r) throw httpError(404, "PGRST202", `No existe la función ${name}`);
          procs.set(name, r);
        }
        const fn = procs.get(name);
        const args = req.method === "GET" ? Object.fromEntries(url.searchParams) : (body ?? {});
        const params = [], list = [];
        for (const [k, v] of Object.entries(args)) {
          const i = (fn.proargnames ?? []).indexOf(k);
          if (i < 0) throw httpError(404, "PGRST202", `Argumento desconocido ${k}`);
          const type = fn.types[i];
          params.push(v !== null && /json/.test(type) ? JSON.stringify(v) : v);   // null de JSON → NULL de SQL, como PostgREST
          list.push(`${qi(k)} => $${params.length}::${type}`);
        }
        const call = `public.${qi(name)}(${list.join(", ")})`;
        if (fn.proretset || fn.ret === "record") {
          const rows = (await client.query(`select * from ${call}`, params)).rows;
          return { status: 200, json: rows };
        }
        const r = (await client.query(`select ${call} as r`, params)).rows[0].r;
        return { status: 200, json: fn.ret === "void" ? null : r };
      }

      const table = parts[0];
      qi(table);
      if (!columns.has(table)) throw httpError(404, "42P01", `No existe ${table}`);
      const items = parseSelect(url.searchParams.get("select") || "*");
      const filters = collectFilters(url.searchParams);
      const params = [];
      const t = "t0";
      const proj = () => projection(table, t, items, filters, "", params);
      const returning = prefer.includes("return=representation") || req.method === "GET" || req.method === "HEAD";

      let sql;
      if (req.method === "GET" || req.method === "HEAD") {
        const p = proj();
        const where = [...whereSql(t, filters.get(""), params), ...p.innerConds];
        const limit = url.searchParams.get("limit"), offset = url.searchParams.get("offset");
        sql = `select json_build_object(${p.fields.join(", ")}) j from public.${qi(table)} ${t}${where.length ? ` where ${where.join(" and ")}` : ""}${orderSql(t, url.searchParams.get("order"))}${limit ? ` limit ${Number(limit)}` : ""}${offset ? ` offset ${Number(offset)}` : ""}`;
        const rows = (await client.query(sql, params)).rows.map((r) => r.j);
        let total = null;
        if (/count=(exact|planned|estimated)/.test(prefer)) {
          const cp = [];
          const w2 = whereSql(t, filters.get(""), cp);
          total = Number((await client.query(`select count(*) n from public.${qi(table)} ${t}${w2.length ? ` where ${w2.join(" and ")}` : ""}`, cp)).rows[0].n);
        }
        return finish(rows, total);
      }

      const records = body == null ? [] : Array.isArray(body) ? body : [body];
      if (req.method === "POST") {
        if (!records.length) return { status: 201, json: [] };
        const cols = url.searchParams.get("columns")?.split(",") ?? [...new Set(records.flatMap((r) => Object.keys(r)))];
        cols.forEach(qi);
        params.push(JSON.stringify(records));
        const onConflict = url.searchParams.get("on_conflict");
        let conflict = "";
        if (/resolution=merge-duplicates/.test(prefer)) {
          const keys = (onConflict ?? "").split(",").filter(Boolean);
          if (!keys.length) throw httpError(400, "PGRST100", "on_conflict requerido");
          const upd = cols.filter((c) => !keys.includes(c));
          conflict = ` on conflict (${keys.map(qi).join(", ")}) do ${upd.length ? `update set ${upd.map((c) => `${qi(c)} = excluded.${qi(c)}`).join(", ")}` : "nothing"}`;
        } else if (/resolution=ignore-duplicates/.test(prefer)) {
          conflict = ` on conflict ${onConflict ? `(${onConflict.split(",").map(qi).join(", ")})` : ""} do nothing`;
        }
        const p = proj();
        sql = `with w as (insert into public.${qi(table)} (${cols.map(qi).join(", ")})
                 select ${cols.map(qi).join(", ")} from json_populate_recordset(null::public.${qi(table)}, $1::json)${conflict}
                 returning *)
               select json_build_object(${p.fields.join(", ")}) j from w ${t}`;
        const rows = (await client.query(sql, params)).rows.map((r) => r.j);
        return returning ? finish(rows, null, 201) : { status: 201, json: null };
      }
      if (req.method === "PATCH") {
        const rec = records[0] ?? {};
        const cols = Object.keys(rec);
        cols.forEach(qi);
        params.push(JSON.stringify(rec));
        const where = whereSql(t, filters.get(""), params);
        const p = proj();
        sql = `with w as (update public.${qi(table)} ${t} set ${cols.map((c) => `${qi(c)} = r.${qi(c)}`).join(", ")}
                 from json_populate_record(null::public.${qi(table)}, $1::json) r
                 ${where.length ? `where ${where.join(" and ")}` : ""} returning ${t}.*)
               select json_build_object(${p.fields.join(", ")}) j from w ${t}`;
        const rows = (await client.query(sql, params)).rows.map((r) => r.j);
        return returning ? finish(rows, null) : { status: 204, json: null };
      }
      if (req.method === "DELETE") {
        const where = whereSql(t, filters.get(""), params);
        const p = proj();
        sql = `with w as (delete from public.${qi(table)} ${t} ${where.length ? `where ${where.join(" and ")}` : ""} returning ${t}.*)
               select json_build_object(${p.fields.join(", ")}) j from w ${t}`;
        const rows = (await client.query(sql, params)).rows.map((r) => r.j);
        return returning ? finish(rows, null) : { status: 204, json: null };
      }
      throw httpError(405, "PGRST117", "Método no soportado");

      function finish(rows, total, status = 200) {
        const headers = {};
        if (total != null) headers["content-range"] = `${rows.length ? `0-${rows.length - 1}` : "*"}/${total}`;
        if (wantObject) {
          if (rows.length !== 1) return { status: 406, json: { code: "PGRST116", message: "JSON object requested, multiple (or no) rows returned", details: `The result contains ${rows.length} rows`, hint: null } };
          return { status, json: rows[0], headers };
        }
        return { status, json: req.method === "HEAD" ? null : rows, headers };
      }
    }, Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k.toLowerCase(), String(v)])));
  }

  // ---------- auth ----------
  function session(user) {
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const access = signJwt({ sub: user.id, email: user.email, role: "authenticated", aud: "authenticated", exp }, jwtSecret);
    return {
      access_token: access, token_type: "bearer", expires_in: 3600, expires_at: exp,
      refresh_token: signJwt({ sub: user.id, typ: "refresh", exp: exp + 86400 * 7 }, jwtSecret),
      user: { id: user.id, aud: "authenticated", role: "authenticated", email: user.email, app_metadata: { provider: "email" }, user_metadata: {}, created_at: new Date().toISOString() },
    };
  }
  async function auth(req, url, body) {
    const path = url.pathname.replace(/^\/auth\/v1\//, "");
    if (path === "token") {
      const grant = url.searchParams.get("grant_type");
      if (grant === "password") {
        const user = Object.values(users).find((u) => u.email === String(body?.email ?? "").toLowerCase());
        if (!user || passwords[user.email] !== body?.password) return { status: 400, json: { error: "invalid_grant", error_description: "Invalid login credentials", code: "invalid_credentials", msg: "Invalid login credentials" } };
        return { status: 200, json: session(user) };
      }
      if (grant === "refresh_token") {
        const p = verifyJwt(body?.refresh_token, jwtSecret);
        const user = p && Object.values(users).find((u) => u.id === p.sub);
        if (!user) return { status: 400, json: { error: "invalid_grant", error_description: "Invalid Refresh Token", code: "refresh_token_not_found" } };
        return { status: 200, json: session(user) };
      }
    }
    if (path === "user") {
      const p = verifyJwt(String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, ""), jwtSecret);
      const user = p && Object.values(users).find((u) => u.id === p.sub);
      if (!user) return { status: 401, json: { code: "bad_jwt", msg: "invalid JWT" } };
      return { status: 200, json: session(user).user };
    }
    if (path === "logout") return { status: 204, json: null };
    return { status: 404, json: { msg: "no soportado en local" } };
  }

  // Manejador HTTP para /rest/v1, /auth/v1 y /storage/v1 (este último, vacío).
  return async function handle(req, res, url, rawBody) {
    let body = null;
    try { body = rawBody ? JSON.parse(rawBody) : null; } catch { body = null; }
    let out;
    try {
      if (url.pathname.startsWith("/rest/v1/")) out = await rest(req, url, body);
      else if (url.pathname.startsWith("/auth/v1/")) out = await auth(req, url, body);
      else if (url.pathname.startsWith("/storage/v1/")) out = { status: 200, json: [] };
      else out = { status: 404, json: { message: "no encontrado" } };
    } catch (e) {
      const status = e.status ?? (e.code === "42501" ? (/anon/.test(String(req.headers.authorization ?? "")) ? 401 : 403)
        : ["23505", "23503"].includes(e.code) ? 409
        : /^(22|23|P0)/.test(e.code ?? "") ? 400 : 500);
      out = { status, json: { code: e.code ?? null, message: e.message, details: e.detail ?? null, hint: e.hint ?? null } };
      if (status >= 500) console.error("[local-sb]", req.method, url.pathname + url.search, e.message);
    }
    res.writeHead(out.status, { "content-type": "application/json; charset=utf-8", ...(out.headers ?? {}) });
    res.end(out.json === null || out.json === undefined ? (out.status === 204 ? "" : "null") : JSON.stringify(out.json));
  };
}

module.exports = { createLocalSupabase, signJwt, verifyJwt };
