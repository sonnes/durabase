// The HTML page of the studio. It has no build step: plain JavaScript that
// calls POST <base>/rpc and the auth routes in CONFIG.auth. The page writes
// each value with textContent, so a value from a table cannot run as HTML.

import type { AuthRoute } from "../auth/routes";

export type AuthUrls = Record<AuthRoute, { method: "GET" | "POST"; url: string }>;

export function page(config: { realm: string; base: string; auth: AuthUrls }): string {
  const json = JSON.stringify(config).replace(/</g, "\\u003c");
  return HTML.replace("__CONFIG__", json);
}

const HTML = /* html */ `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Durabase Studio</title>
<style>
:root {
  --bg: #fafaf9; --panel: #ffffff; --fg: #1c1917; --dim: #78716c; --line: #e7e5e4; --hover: #f5f5f4;
  --accent: #c2410c; --accent-fg: #ffffff; --ok: #15803d; --warn: #b45309; --bad: #b91c1c; --sel: #fff7ed;
  --mono: ui-monospace, SFMono-Regular, Menlo, monospace;
}
@media (prefers-color-scheme: dark) {
  :root { --bg: #0c0a09; --panel: #1c1917; --fg: #f5f5f4; --dim: #a8a29e; --line: #292524; --hover: #292524;
    --accent: #fb923c; --accent-fg: #0c0a09; --ok: #4ade80; --warn: #fbbf24; --bad: #f87171; --sel: #2a1a10; }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg); font: 13px/1.45 ui-sans-serif, system-ui, -apple-system, sans-serif; }
button, input, select, textarea { font: inherit; color: inherit; }
button { padding: 5px 11px; border: 1px solid var(--line); border-radius: 6px; background: var(--panel); cursor: pointer; }
button:hover { background: var(--hover); }
button.pri { background: var(--accent); border-color: var(--accent); color: var(--accent-fg); }
button.danger { color: var(--bad); }
button:disabled { opacity: .5; cursor: default; }
input, select, textarea { padding: 5px 8px; border: 1px solid var(--line); border-radius: 6px; background: var(--panel); min-width: 0; }
textarea { font-family: var(--mono); font-size: 12px; width: 100%; }
.mono { font-family: var(--mono); font-size: 12px; }
.dim { color: var(--dim); }
.app { display: grid; grid-template-columns: 200px 1fr; min-height: 100vh; }
.side { border-right: 1px solid var(--line); background: var(--panel); padding: 14px 10px; }
.brand { font-weight: 650; padding: 0 8px 14px; } .brand small { color: var(--dim); font-weight: 400; }
.nav a { display: block; padding: 6px 8px; border-radius: 6px; color: inherit; text-decoration: none; }
.nav a:hover { background: var(--hover); }
.nav a.on { background: var(--sel); color: var(--accent); font-weight: 600; }
.who { margin-top: 18px; padding: 10px 8px 0; border-top: 1px solid var(--line); color: var(--dim); overflow-wrap: anywhere; }
.who button { margin-top: 8px; width: 100%; }
main { padding: 18px 22px; min-width: 0; }
h1 { font-size: 17px; margin: 0 0 2px; }
.sub { color: var(--dim); margin: 0 0 14px; }
.bar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 12px; }
.bar .grow { flex: 1; }
.card { background: var(--panel); border: 1px solid var(--line); border-radius: 8px; overflow: hidden; }
.split { display: grid; grid-template-columns: 210px 1fr; gap: 12px; align-items: start; }
.list a { display: flex; justify-content: space-between; gap: 8px; padding: 7px 10px; color: inherit; text-decoration: none; border-bottom: 1px solid var(--line); }
.list a:hover { background: var(--hover); } .list a.on { background: var(--sel); color: var(--accent); }
.scroll { overflow: auto; max-height: calc(100vh - 200px); }
table { border-collapse: collapse; width: 100%; }
th, td { text-align: left; padding: 6px 10px; border-bottom: 1px solid var(--line); vertical-align: top; white-space: nowrap; max-width: 320px; overflow: hidden; text-overflow: ellipsis; }
th { position: sticky; top: 0; background: var(--panel); font-weight: 600; color: var(--dim); font-size: 12px; }
tbody tr:hover { background: var(--hover); } tbody tr.click { cursor: pointer; }
td.null { color: var(--dim); font-style: italic; }
.pill { display: inline-block; padding: 1px 8px; border-radius: 99px; font-size: 11px; font-weight: 600; border: 1px solid currentColor; }
.ready, .sent { color: var(--ok); } .creating, .outbox, .deleting { color: var(--warn); } .failed { color: var(--bad); } .inbox, .trash { color: var(--dim); }
.pager { display: flex; gap: 8px; align-items: center; padding: 8px 10px; }
.empty { padding: 28px; text-align: center; color: var(--dim); }
.toast { position: fixed; right: 16px; bottom: 16px; max-width: 420px; padding: 10px 14px; border-radius: 8px; background: var(--fg); color: var(--bg); box-shadow: 0 6px 24px rgba(0,0,0,.2); }
.toast.bad { background: var(--bad); color: #fff; }
dialog { border: 1px solid var(--line); border-radius: 10px; background: var(--panel); color: var(--fg); padding: 0; width: min(560px, calc(100vw - 32px)); }
dialog::backdrop { background: rgba(0,0,0,.35); }
dialog form { padding: 16px; } dialog h2 { margin: 0 0 12px; font-size: 15px; }
.field { display: grid; grid-template-columns: 150px 1fr; gap: 8px; align-items: center; margin-bottom: 8px; }
.field label { color: var(--dim); overflow-wrap: anywhere; }
.actions { display: flex; gap: 8px; justify-content: flex-end; margin-top: 14px; } .actions .grow { flex: 1; }
.signin { max-width: 340px; margin: 12vh auto; background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 22px; }
.signin h1 { margin-bottom: 4px; } .signin input { width: 100%; margin: 10px 0; } .signin button { width: 100%; }
.msg { white-space: pre-wrap; padding: 12px; border-top: 1px solid var(--line); font-family: var(--mono); font-size: 12px; max-height: 300px; overflow: auto; }
.stats { display: flex; gap: 16px; color: var(--dim); }
@media (max-width: 760px) {
  .app { grid-template-columns: 1fr; } .side { border-right: 0; border-bottom: 1px solid var(--line); }
  .nav { display: flex; flex-wrap: wrap; } .who { display: none; }
  .split { grid-template-columns: 1fr; } main { padding: 14px 16px; }
}
</style>
</head>
<body>
<div id="root"></div>
<script id="config" type="application/json">__CONFIG__</script>
<script>
"use strict";
const CONFIG = JSON.parse(document.getElementById("config").textContent);
const root = document.getElementById("root");
const SECTIONS = [
  ["database", "Database"], ["auth", "Auth"],
  ["mail", "Mail"], ["files", "Files"], ["audit", "Audit"],
];
const PAGE = 50;
let me = null;
// The URI that the page shows. A view sets it, so render() can offer to
// create a database, a realm or a mailbox that does not exist.
let current = "";
const NOT_FOUND = -32007;
const NOUNS = { db: "database", auth: "realm", mail: "mailbox" };

// h("tag.class", { attr }, ...children): a DOM element. Text goes in with
// textContent, so data never runs as HTML.
function h(tag, attrs, ...kids) {
  const [name, ...classes] = tag.split(".");
  const el = document.createElement(name);
  if (classes.length) el.className = classes.join(" ");
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "value") el.value = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false) el.append(kid instanceof Node ? kid : String(kid));
  return el;
}

function toast(text, bad) {
  const t = h("div.toast" + (bad ? ".bad" : ""), {}, text);
  document.body.append(t);
  setTimeout(() => t.remove(), bad ? 6000 : 2500);
}

class Failed extends Error { constructor(e, signin) { super(e.message); this.code = e.code; this.signin = signin === true; } }

async function rpc(method, params) {
  const res = await fetch(CONFIG.base + "/rpc", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ method, params: params || {} }),
  });
  const body = await res.json().catch(() => ({ error: { message: "HTTP " + res.status } }));
  if (res.status === 401) { signIn(); throw new Failed(body.error, true); }
  if (body.error) throw new Failed(body.error);
  return body.result;
}

async function authCall(route, params) {
  const { method, url } = CONFIG.auth[route];
  const init = { method };
  if (params) { init.headers = { "content-type": "application/json" }; init.body = JSON.stringify(params); }
  const res = await fetch(url, init);
  if (res.status === 204) return null;
  const body = await res.json().catch(() => ({ message: "HTTP " + res.status }));
  if (!res.ok) throw new Failed(body);
  return body;
}

// Runs an action and shows its error.
async function run(fn) {
  try { return await fn(); } catch (e) { if (!e.signin) toast(e.message, true); }
}

function fmt(v) {
  if (v === null || v === undefined) return "null";
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}
function when(ms) { return ms ? new Date(ms).toLocaleString() : ""; }
function bytes(n) { return n < 1024 ? n + " B" : n < 1048576 ? (n / 1024).toFixed(1) + " KB" : (n / 1048576).toFixed(1) + " MB"; }
function pill(state) { return h("span.pill." + state, {}, state); }

function grid(columns, rows, opts) {
  opts = opts || {};
  if (!rows.length) return h("div.empty", {}, opts.empty || "No rows.");
  return h("div.scroll", {}, h("table", {},
    h("thead", {}, h("tr", {}, columns.map((c) => h("th", {}, c.label !== undefined ? c.label : c)))),
    h("tbody", {}, rows.map((r) => h("tr" + (opts.onclick ? ".click" : ""), { onclick: opts.onclick && (() => opts.onclick(r)) },
      columns.map((c) => {
        const key = c.key || c;
        const v = c.render ? c.render(r) : r[key];
        if (v instanceof Node) return h("td", {}, v);
        return h("td" + (v === null || v === undefined ? ".null" : "") + (c.mono ? ".mono" : ""), { title: fmt(v) }, fmt(v));
      }))))));
}

function pager(offset, count, go) {
  return h("div.pager", {},
    h("button", { disabled: offset === 0, onclick: () => go(Math.max(0, offset - PAGE)) }, "Previous"),
    h("span.dim", {}, count ? (offset + 1) + "–" + (offset + count) : "none"),
    h("button", { disabled: count < PAGE, onclick: () => go(offset + PAGE) }, "Next"));
}

// The URIs of one scheme that the studio options name.
function known(scheme) {
  const names = scheme === "db" ? me.databases : scheme === "auth" ? me.realms : me.mailboxes;
  return names.map((n) => scheme + "://" + n);
}

// A picker of one scheme, with Create and Remove. The admin can also type a
// URI that the options do not name.
function picker(scheme, uri, section) {
  const id = "pick-" + scheme;
  const input = h("input.mono", { list: id, value: uri || "", placeholder: scheme + "://name", size: 34 });
  const open = () => { const v = input.value.trim(); if (v) go(section, { uri: v }); };
  input.addEventListener("change", open);
  const removeIt = () => run(async () => {
    const typed = prompt("This erases all data and the audit log of " + uri + ". Type the URI to remove it.");
    if (typed !== uri) return;
    await uriCall("remove", uri);
    toast("Removed " + uri);
    render();
  });
  return h("div.bar", {}, input, h("datalist", { id }, known(scheme).map((u) => h("option", { value: u }))),
    h("button", { onclick: open }, "Open"),
    h("button", { onclick: () => createIt(input.value.trim()) }, "Create"),
    uri ? h("button.danger", { onclick: removeIt }, "Remove") : null);
}

// databases.create, realms.create or mailboxes.create, from the scheme of the URI.
function uriCall(verb, uri) {
  const [scheme, name] = uri.split("://");
  if (scheme === "db") return rpc("databases." + verb, { database: name });
  if (scheme === "auth") return rpc("realms." + verb, { realm: name });
  if (scheme === "mail") return rpc("mailboxes." + verb, { mailbox: name });
  return Promise.reject(new Error("not a URI of a database, a realm or a mailbox: " + uri));
}

// A where with an eq filter for each column of the key of a row.
function keyWhere(table, row) {
  const key = keyOf(table, row);
  return Object.fromEntries(Object.entries(key).map(([k, v]) => [k, { eq: v }]));
}

function createIt(uri) {
  return run(async () => {
    const out = await uriCall("create", uri);
    toast(out.created ? "Created " + uri : uri + " exists");
    const section = uri.startsWith("db://") ? "database" : uri.split("://")[0];
    go(section, { uri });
    render();
  });
}

// The state of the page lives in the hash: #database?uri=db://shop&table=orders
function route() {
  const [name, query] = location.hash.slice(1).split("?");
  return { section: SECTIONS.some((s) => s[0] === name) ? name : "database", q: new URLSearchParams(query || "") };
}
function go(section, q) {
  const s = new URLSearchParams(q || {}).toString();
  location.hash = section + (s ? "?" + s : "");
}

function shell(section, ...content) {
  root.replaceChildren(h("div.app", {},
    h("aside.side", {},
      h("div.brand", {}, "durabase ", h("small", {}, "studio")),
      h("nav.nav", {}, SECTIONS.map(([key, label]) => h("a" + (key === section ? ".on" : ""), { href: "#" + key }, label))),
      h("div.who", {}, me ? me.email : "", h("button", { onclick: signOut }, "Sign out"))),
    h("main", {}, ...content)));
}

async function render() {
  if (!me) return;
  const { section, q } = route();
  const view = VIEWS[section];
  shell(section, h("div.empty", {}, "Loading…"));
  current = "";
  try { shell(section, ...(await view(q))); }
  catch (e) {
    if (e.signin) return;
    if (e.code === NOT_FOUND && current) {
      const scheme = current.split("://")[0];
      shell(section, h("h1", {}, current), picker(scheme, "", section),
        h("div.empty", {}, h("p", {}, "Nobody created the " + NOUNS[scheme] + " " + current + ". It refuses each call until you create it."),
          h("button.pri", { onclick: () => createIt(current) }, "Create " + current)));
      return;
    }
    shell(section, h("div.empty", {}, e.message));
  }
}

const VIEWS = {
  async database(q) {
    const uri = q.get("uri") || known("db")[0] || "";
    current = uri;
    const head = [h("h1", {}, "Database"), h("p.sub", {}, "Browse and edit the rows of one database. Type auth:// or mail:// to read those tables."),
      picker(uri.split("://")[0] || "db", uri, "database")];
    if (!uri) return [...head, h("div.empty", {}, "Type the name of a database, then open or create it.")];
    const info = await rpc("databases.describe", { database: uri });
    const table = info.tables.find((t) => t.name === q.get("table")) || info.tables[0];
    const offset = Number(q.get("offset") || 0);
    head.push(h("div.bar.stats", {}, h("span", {}, "Size " + bytes(info.size)), h("span", {}, "Schema version " + info.version),
      h("span", {}, info.writable ? "Rows are editable" : "Read-only: change these rows with the functions of the DO")));
    const tables = h("div.card.list", {}, info.tables.map((t) =>
      h("a" + (table && t.name === table.name ? ".on" : ""), { href: "#database?" + new URLSearchParams({ uri, table: t.name }) },
        h("span.mono", {}, t.name), h("span.dim", {}, t.rows))));
    if (!table) return [...head, h("div.empty", {}, "This database has no tables.")];
    const editable = info.writable && !table.key.includes("rowid");
    const order = table.key.includes("rowid") ? undefined : table.key.map((k) => [k, "asc"]);
    const rows = await rpc("rows.select", { database: uri, table: table.name, limit: PAGE, offset, order });
    const edit = (row) => rowDialog(uri, table, row, editable);
    return [...head, h("div.split", {}, tables, h("div.card", {},
      h("div.bar", { style: "padding:8px 10px;margin:0;border-bottom:1px solid var(--line)" },
        h("strong.mono", {}, table.name), h("span.dim", {}, table.rows + " rows · key " + table.key.join(", ")), h("span.grow"),
        editable ? h("button.pri", { onclick: () => rowDialog(uri, table, null, true) }, "Insert row") : null),
      grid(table.columns.map((c) => ({ key: c.name, label: c.name, mono: true })), rows, { onclick: edit }),
      pager(offset, rows.length, (o) => go("database", { uri, table: table.name, offset: o }))))];
  },

  async auth(q) {
    const uri = q.get("uri") || known("auth")[0] || "auth://" + CONFIG.realm;
    current = uri;
    const offset = Number(q.get("offset") || 0);
    const realm = uri.split("://")[1];
    const users = await rpc("users.list", { realm, limit: PAGE, offset });
    const userId = q.get("user");
    const user = users.find((u) => u.id === userId);
    const out = [h("h1", {}, "Auth"), h("p.sub", {}, "The users and sessions of one realm."),
      picker("auth", uri, "auth"),
      h("div.card", {}, grid([
        { key: "email", label: "Email" },
        { label: "Groups", render: (u) => JSON.parse(u.groups).join(", ") || "—" },
        { label: "Created", render: (u) => when(u.created_at) },
        { label: "Last sign-in", render: (u) => when(u.last_sign_in_at) },
      ], users, { onclick: (u) => go("auth", { uri, user: u.id }), empty: "No users yet." }),
      pager(offset, users.length, (o) => go("auth", { uri, offset: o })))];
    if (user) {
      const sessions = await rpc("sessions.list", { realm, user_id: user.id, limit: 100 });
      const groups = h("input.mono", { value: JSON.parse(user.groups).join(", "), size: 30 });
      const saveGroups = () => run(async () => {
        const list = groups.value.split(",").map((s) => s.trim()).filter(Boolean);
        await rpc("users.set_groups", { realm, id: user.id, groups: list });
        toast("Saved the groups. The next access token of the user carries them.");
        render();
      });
      const revoke = (s) => run(async () => { await rpc("sessions.revoke", { realm, sid: s.id }); toast("Revoked the session"); render(); });
      out.push(h("h1", { style: "margin-top:20px" }, user.email),
        h("div.bar", {}, h("span.dim", {}, "Groups"), groups, h("button", { onclick: saveGroups }, "Save")),
        h("div.card", {}, grid([
          { key: "id", label: "Session", mono: true },
          { label: "Created", render: (s) => when(s.created_at) },
          { label: "Refreshed", render: (s) => when(s.refreshed_at) },
          { label: "Ends", render: (s) => when(s.not_after) },
          { label: "", render: (s) => s.revoked_at ? h("span.dim", {}, "revoked " + when(s.revoked_at)) : h("button.danger", { onclick: () => revoke(s) }, "Revoke") },
        ], sessions, { empty: "No sessions." })));
    }
    return out;
  },

  async mail(q) {
    const uri = q.get("uri") || known("mail")[0] || "";
    current = uri;
    const folder = q.get("folder") || "inbox";
    const head = [h("h1", {}, "Mail"), h("p.sub", {}, "The messages of one mailbox. Send a failed message again."),
      picker("mail", uri, "mail")];
    if (!uri) return [...head, h("div.empty", {}, "Type the address of a mailbox, then open or create it.")];
    const offset = Number(q.get("offset") || 0);
    const mailbox = uri.split("://")[1];
    const rows = await rpc("messages.list", { mailbox, folder, limit: PAGE, offset });
    const open = q.get("id");
    const msg = rows.some((m) => m.id === open) ? await rpc("messages.get", { mailbox, id: open }) : undefined;
    const retry = (m) => run(async () => { await rpc("messages.retry", { mailbox, id: m.id }); toast("Moved to the outbox. The alarm sends it."); go("mail", { uri, folder: "outbox" }); });
    return [...head,
      h("div.bar", {}, ["inbox", "outbox", "sent", "failed", "trash"].map((f) =>
        h("button" + (f === folder ? ".pri" : ""), { onclick: () => go("mail", { uri, folder: f }) }, f))),
      h("div.card", {}, grid([
        { key: "subject", label: "Subject" },
        { label: folder === "inbox" || folder === "trash" ? "From" : "To", render: (m) => folder === "inbox" || folder === "trash" ? m.from_address : JSON.parse(m.to_addresses).join(", ") },
        { label: "Created", render: (m) => when(m.created_at) },
        { key: "attempts", label: "Attempts" },
        { key: "error", label: "Error" },
        { label: "", render: (m) => m.folder === "failed" ? h("button", { onclick: (e) => { e.stopPropagation(); retry(m); } }, "Retry") : "" },
      ], rows, { onclick: (m) => go("mail", { uri, folder, id: m.id }), empty: "No messages in " + folder + "." }),
      pager(offset, rows.length, (o) => go("mail", { uri, folder, offset: o })),
      msg ? h("div.msg", {}, "Subject: " + msg.subject + "\\n\\n" + (msg.text || msg.html || "")) : null)];
  },

  async files(q) {
    const buckets = await rpc("buckets.list");
    const bucket = q.get("bucket") || (buckets[0] || {}).name;
    const head = [h("h1", {}, "Files"), h("p.sub", {}, "The files of each bucket. R2 keeps the bytes.")];
    if (!bucket) return [...head, h("div.empty", {}, "The Worker has no buckets.")];
    const prefix = q.get("prefix") || "";
    const offset = Number(q.get("offset") || 0);
    const files = await rpc("files.list", { bucket, prefix, limit: PAGE, offset });
    const info = buckets.find((b) => b.name === bucket) || {};
    const filter = h("input.mono", { value: prefix, placeholder: "prefix, such as avatars/", size: 28 });
    filter.addEventListener("change", () => go("files", { bucket, prefix: filter.value }));
    const del = (f) => run(async () => {
      if (!confirm("Delete " + f.name + "?")) return;
      await rpc("files.remove", { bucket, names: [f.name] });
      toast("Deleted " + f.name);
      render();
    });
    return [...head,
      h("div.bar", {}, buckets.map((b) => h("button" + (b.name === bucket ? ".pri" : ""), { onclick: () => go("files", { bucket: b.name }) }, b.name)),
        h("span.grow"), filter),
      h("div.bar.stats", {}, h("span", {}, info.public ? "Public" : "Private"),
        info.maxSize ? h("span", {}, "Up to " + bytes(info.maxSize)) : null,
        info.types ? h("span", {}, (info.types || []).join(", ")) : null),
      h("div.card", {}, grid([
        { key: "name", label: "Name", mono: true },
        { label: "Size", render: (f) => bytes(f.size) },
        { key: "type", label: "Type" },
        { label: "Updated", render: (f) => when(f.updated_at) },
        { label: "Owner", render: (f) => f.owner_id || "service" },
        { label: "", render: (f) => h("button.danger", { onclick: () => del(f) }, "Delete") },
      ], files, { empty: "No files." }), pager(offset, files.length, (o) => go("files", { bucket, prefix, offset: o })))];
  },

  async audit(q) {
    const all = [...known("db"), ...known("auth"), ...known("mail"), "files"];
    const uri = q.get("uri") || all[0];
    const path = q.get("path") || "";
    current = uri === "files" ? "" : uri;
    const before = q.get("before") ? Number(q.get("before")) : undefined;
    const rows = await rpc("audit.list", { uri, path: path || undefined, before, limit: PAGE });
    const pick = h("input.mono", { list: "pick-audit", value: uri, size: 34 });
    const filter = h("input.mono", { value: path, placeholder: "a path, such as orders", size: 24 });
    const open = () => go("audit", { uri: pick.value.trim(), ...(filter.value ? { path: filter.value.trim() } : {}) });
    pick.addEventListener("change", open);
    filter.addEventListener("change", open);
    return [h("h1", {}, "Audit"), h("p.sub", {}, "The changes to one database, realm or mailbox, or to the files, the newest first."),
      h("div.bar", {}, pick, h("datalist", { id: "pick-audit" }, all.map((u) => h("option", { value: u }))), filter),
      h("div.card", {}, grid([
        { label: "When", render: (a) => when(a.at) },
        { key: "actor", label: "Who", render: (a) => a.actor || "app code" },
        { key: "action", label: "Action" },
        { key: "path", label: "Path", mono: true, render: (a) => a.path || "(" + (uri === "files" ? "files" : uri) + ")" },
        { key: "detail", label: "Detail", mono: true, render: (a) => a.detail ?? "" },
      ], rows, { empty: "No changes yet." }),
      h("div.pager", {}, rows.length === PAGE ? h("button", { onclick: () => go("audit", { uri, ...(path ? { path } : {}), before: rows[rows.length - 1].id }) }, "Older") : null))];
  },
};

// The dialog of one row. A key column cannot change.
function rowDialog(uri, table, row, editable) {
  const inputs = {};
  const dlg = h("dialog");
  const isNew = row === null;
  const close = () => { dlg.close(); dlg.remove(); };
  const value = (c) => {
    const raw = inputs[c.name].value;
    if (raw === "" && !c.notnull) return null;
    if (/INT|REAL|NUM/i.test(c.type) && raw !== "" && !isNaN(Number(raw))) return Number(raw);
    return raw;
  };
  const save = (e) => run(async () => {
    e.preventDefault();
    if (isNew) {
      const r = {};
      for (const c of table.columns) if (inputs[c.name].value !== "") r[c.name] = value(c);
      await rpc("rows.insert", { database: uri, table: table.name, rows: [r] });
    } else {
      const set = {};
      for (const c of table.columns) if (!table.key.includes(c.name) && fmt(row[c.name]) !== inputs[c.name].value) set[c.name] = value(c);
      if (!Object.keys(set).length) return close();
      await rpc("rows.update", { database: uri, table: table.name, where: keyWhere(table, row), set });
    }
    toast("Saved");
    close();
    render();
  });
  const del = () => run(async () => {
    if (!confirm("Delete this row?")) return;
    await rpc("rows.delete", { database: uri, table: table.name, where: keyWhere(table, row) });
    toast("Deleted");
    close();
    render();
  });
  dlg.append(h("form", { onsubmit: save },
    h("h2", {}, (isNew ? "Insert into " : "Row of ") + table.name),
    table.columns.map((c) => {
      const v = isNew ? "" : row[c.name] === null ? "" : fmt(row[c.name]);
      const locked = !editable || (!isNew && table.key.includes(c.name));
      const long = typeof v === "string" && (v.length > 60 || v.includes("\\n"));
      inputs[c.name] = long ? h("textarea", { rows: 4, disabled: locked }) : h("input.mono", { value: v, disabled: locked, placeholder: c.notnull ? "" : "null" });
      if (long) inputs[c.name].value = v;
      return h("div.field", {}, h("label.mono", {}, c.name + " ", h("span.dim", {}, c.type.toLowerCase())), inputs[c.name]);
    }),
    h("div.actions", {},
      !isNew && editable ? h("button.danger", { type: "button", onclick: del }, "Delete") : null,
      h("span.grow"),
      h("button", { type: "button", onclick: close }, editable ? "Cancel" : "Close"),
      editable ? h("button.pri", { type: "submit" }, isNew ? "Insert" : "Save") : null)));
  document.body.append(dlg);
  dlg.showModal();
}

function keyOf(table, row) { return Object.fromEntries(table.key.map((k) => [k, row[k]])); }

function signIn() {
  me = null;
  const email = h("input", { type: "email", placeholder: "you@example.com", required: true, autocomplete: "email" });
  const code = h("input.mono", { inputmode: "numeric", placeholder: "6-digit code", autocomplete: "one-time-code" });
  const box = h("div.signin");
  const step1 = () => box.replaceChildren(h("h1", {}, "Durabase Studio"), h("p.sub", {}, "Sign in with the email of an admin."),
    h("form", { onsubmit: (e) => { e.preventDefault(); run(async () => {
      await authCall("otp", { email: email.value, next: CONFIG.base });
      step2();
    }); } }, email, h("button.pri", { type: "submit" }, "Email me a code")));
  const step2 = () => box.replaceChildren(h("h1", {}, "Check your email"), h("p.sub", {}, "Type the code that we sent to " + email.value + ", or open the link."),
    h("form", { onsubmit: (e) => { e.preventDefault(); run(async () => {
      await authCall("verify", { email: email.value, code: code.value.trim() });
      await start();
    }); } }, code, h("button.pri", { type: "submit" }, "Sign in")),
    h("p", {}, h("a", { href: "#", onclick: (e) => { e.preventDefault(); step1(); } }, "Use another email")));
  step1();
  root.replaceChildren(box);
}

async function signOut() {
  await run(() => authCall("logout"));
  signIn();
}

async function start() {
  try { me = await rpc("me"); }
  catch (e) {
    if (!e.signin) {
      root.replaceChildren(h("div.signin", {}, h("h1", {}, "No access"), h("p.sub", {}, e.message), h("button", { onclick: signOut }, "Sign out")));
    }
    return;
  }
  render();
}

window.addEventListener("hashchange", render);
start();
</script>
</body>
</html>`;
