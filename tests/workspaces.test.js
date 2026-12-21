import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { setup, finish } from "./support.js";
import { hash } from "../src/security.js";
import { transport } from "../src/smtp.js";
import { dispatch } from "../src/dispatch.js";
const smtp = {
  host: "smtp.example.com", port: 587, username: "mailer", password: "hunter2",
  from_name: "Folvio", from_email: "no-reply@example.com",
};
test("upgrading a populated 0003 database keeps collections and old keys", async (t) => {
  const s = await setup(t, { migrate: false });
  for (const f of ["0001_init", "0002_collection_revisions", "0003_folder_links"])
    await s.mf.DB.exec(await readFile(`migrations/${f}.sql`, "utf8"));
  await s.mf.DB.prepare("INSERT INTO collections(id,token,name,created) VALUES ('old','tok','Old',1)").run();
  await s.mf.DB.prepare("INSERT INTO api_keys VALUES ('k','legacy',?,1)").bind(await hash("fv_old")).run();
  const old = s.bearer("fv_old");
  const list = await old("collections");
  assert.equal(list.status, 200);
  assert.deepEqual(list.data.map((x) => x.id), ["old"]);
  assert.equal((await old("keys")).data[0].workspace, null);
  assert.equal((await old("workspaces")).data.length, 1);
  const w = await old("workspaces", "POST", { name: "Two" });
  assert.equal(w.status, 201);
  assert.equal((await old("collections", "POST", { name: "N", workspace: w.data.id })).status, 201);
  assert.equal((await old("collections?workspace=" + w.data.id)).data.length, 1);
  assert.equal((await old("collections")).data.length, 1);
});
test("workspace keys are confined to their workspace on every route", async (t) => {
  const { req, bearer, mf } = await setup(t);
  const b = (await req("workspaces", "POST", { name: "B" })).data.id;
  const a = (await req("collections", "POST", { name: "A" })).data;
  const mine = (await req("collections", "POST", { name: "Mine", workspace: b })).data;
  const key = (await req("keys", "POST", { name: "k", workspace: b })).data;
  const k = bearer(key.key);
  assert.equal((await req("keys?workspace=" + b)).data.length, 1);
  const base = "collections/" + a.id;
  const folder = (await req(base + "/folders", "POST", { name: "F" })).data.id;
  const init = await req(base + "/uploads", "POST", { name: "x", size: 5 });
  await finish(mf, req, base, init.data.id);
  const file = init.data.id;
  const foreign = [
    ["GET", ""], ["PATCH", "", { name: "z" }], ["PATCH", "", { workspace: b }],
    ["GET", "/links"], ["POST", "/links", { folder }], ["DELETE", "/links/tok"],
    ["POST", "/folders", { name: "q" }], ["PATCH", "/folders/" + folder, { name: "q" }],
    ["DELETE", "/folders/" + folder], ["GET", "/files"], ["GET", "/files/" + file],
    ["PATCH", "/files/" + file, { name: "q" }], ["DELETE", "/files/" + file],
    ["POST", "/uploads", { name: "n", size: 1 }], ["POST", "/uploads/" + file + "/part", { part: 1 }],
    ["POST", "/uploads/" + file + "/complete", { parts: [] }], ["DELETE", "/uploads/" + file],
    ["POST", "/requests", { to: ["a@b.co"] }],
  ];
  for (const [m, path, body] of foreign) {
    const r = await k(base + path, m, body);
    assert.equal(r.status, 404, `${m} ${path}`);
    assert.equal(r.data.error, "Collection not found.");
  }
  const w = "workspaces/default";
  for (const [m, path, body] of [
    ["GET", ""], ["PATCH", "", { name: "x" }], ["DELETE", ""], ["GET", "/smtp"], ["PUT", "/smtp", smtp],
    ["GET", "/notifications"], ["PUT", "/notifications", { rules: [] }], ["GET", "/webhooks"],
    ["POST", "/webhooks", { url: "https://a.example.com/h", events: ["*"] }], ["GET", "/events"],
    ["GET", "/deliveries"], ["POST", "/deliveries/x/retry", {}],
  ])
    assert.equal((await k(w + path, m, body)).status, 404, `${m} ${path}`);
  assert.equal((await k("collections?workspace=default")).status, 404);
  assert.equal((await k("collections", "POST", { name: "n", workspace: "default" })).status, 404);
  assert.equal((await k("collections/" + mine.id)).status, 200);
  assert.deepEqual((await k("collections")).data.map((x) => x.id), [mine.id]);
  assert.equal((await k("collections", "POST", { name: "ok" })).status, 201);
  assert.equal((await k("collections/" + mine.id, "PATCH", { workspace: "default" })).status, 403);
  const own = "workspaces/" + b;
  for (const path of ["", "/notifications", "/webhooks", "/events", "/deliveries"])
    assert.equal((await k(own + path)).status, 200, path);
  assert.equal((await k("workspaces")).data.length, 1);
  for (const [m, path, body] of [
    ["GET", "/smtp"], ["PUT", "/smtp", smtp], ["POST", "/smtp/test", { to: "a@b.co" }],
    ["PUT", "/notifications", { rules: [] }], ["PATCH", "", { name: "x" }], ["DELETE", ""],
  ])
    assert.equal((await k(own + path, m, body)).status, 403, `${m} ${path}`);
  for (const [m, path] of [["POST", "workspaces"], ["GET", "keys"], ["POST", "keys"]])
    assert.equal((await k(path, m, m === "GET" ? undefined : { name: "n" })).status, 403, path);
  assert.equal((await req("keys", "POST", { name: "x", workspace: "nope" })).status, 404);
});
test("recipients never see clients or workspace", async (t) => {
  const { req } = await setup(t);
  const c = (await req("collections", "POST", { name: "C" })).data;
  await req("collections/" + c.id, "PATCH", { clients: ["a@b.co"] });
  const admin = await req("collections/" + c.id);
  assert.deepEqual(admin.data.clients, ["a@b.co"]);
  assert.equal(admin.data.workspace, "default");
  const opened = await req("share/" + c.token + "/open", "POST", {}, "");
  const seen = await req("share/" + c.token, "GET", undefined, opened.cookie);
  assert.equal(seen.status, 200);
  assert.ok(!("clients" in seen.data) && !("workspace" in seen.data));
  assert.equal((await req("collections/" + c.id, "PATCH", { clients: ["bad"] })).status, 400);
  assert.equal((await req("collections/" + c.id, "PATCH", { clients: Array(21).fill("a@b.co") })).status, 400);
});
test("SMTP settings: password rules, port 25, nothing secret returned", async (t) => {
  const { req, mf } = await setup(t);
  const put = (x) => req("workspaces/default/smtp", "PUT", { ...smtp, ...x });
  assert.equal((await req("workspaces/default/smtp")).data, null);
  assert.equal((await put({ password: undefined })).status, 400);
  assert.equal((await put({ port: 25 })).status, 400);
  assert.equal((await put({ host: "https://smtp.example.com" })).status, 400);
  assert.equal((await put({ host: "a b" })).status, 400);
  assert.equal((await put({ username: "a\nb" })).status, 400);
  assert.equal((await put({ from_name: "A\r\nBcc: x@y.co" })).status, 400);
  assert.equal((await put({ reply_to: "bad" })).status, 400);
  const ok = await put({ origin: "https://files.example.com/path" });
  assert.equal(ok.status, 200);
  assert.ok(!JSON.stringify(ok.data).includes("hunter2"));
  assert.equal(ok.data.password_set, true);
  assert.equal(ok.data.password_readable, true);
  assert.equal((await req("workspaces/default")).data.origin, "https://files.example.com");
  const row = await mf.DB.prepare("SELECT password_enc FROM smtp").first();
  assert.ok(!row.password_enc.includes("hunter2"));
  assert.equal((await put({ password: undefined, from_name: "New" })).status, 200);
  for (const change of [{ host: "other.example.com" }, { port: 465 }, { username: "x" }])
    assert.equal((await put({ ...change, password: undefined })).status, 400);
  assert.equal((await put({ host: "other.example.com", password: "n" })).status, 200);
  const sent = [];
  const original = transport.send;
  transport.send = async (config, message) => sent.push({ config, message });
  t.after(() => (transport.send = original));
  assert.equal((await req("workspaces/default/smtp/test", "POST", { to: "me@example.com" })).data.ok, true);
  assert.equal(sent[0].config.password, "n");
  transport.send = async () => { throw new Error("535 bad login"); };
  const bad = await req("workspaces/default/smtp/test", "POST", { to: "me@example.com" });
  assert.equal(bad.status, 502);
  assert.equal(bad.data.error, "535 bad login");
  await mf.DB.prepare("UPDATE smtp SET password_enc='00.00'").run();
  assert.equal((await req("workspaces/default/smtp")).data.password_readable, false);
  assert.equal((await req("workspaces/default/smtp/test", "POST", { to: "me@example.com" })).status, 409);
  assert.equal((await req("workspaces/default/smtp", "DELETE")).status, 200);
  assert.equal((await req("workspaces/default/smtp")).data, null);
});
test("workspaces: create, cap, edit, delete rules", async (t) => {
  const { req, all } = await setup(t);
  assert.equal((await req("workspaces/default", "DELETE")).status, 409);
  const id = (await req("workspaces", "POST", { name: "Co" })).data.id;
  const rules = await all("SELECT event FROM notification_rules WHERE workspace=? ORDER BY event", id);
  assert.deepEqual(rules.map((x) => x.event), ["collection.created", "collection.expiring", "file.uploaded", "quota.reached"]);
  const defaults = (await req(`workspaces/${id}/notifications`)).data;
  assert.deepEqual(defaults.filter((x) => x.client).map((x) => x.event), ["collection.created"]);
  assert.deepEqual((await req("workspaces/default/notifications")).data.filter((x) => x.client).map((x) => x.event), ["collection.created"]);
  assert.equal((await req("workspaces/" + id, "PATCH", { origin: "ftp://x" })).status, 400);
  assert.equal((await req("workspaces/" + id, "PATCH", { notify_emails: ["a@b.co"], origin: "https://x.example.com/a" })).status, 200);
  const got = (await req("workspaces/" + id)).data;
  assert.deepEqual([got.notify_emails, got.origin], [["a@b.co"], "https://x.example.com"]);
  assert.equal((await req("workspaces/" + id, "PATCH", { notify_emails: Array(11).fill("a@b.co") })).status, 400);
  await req("keys", "POST", { name: "k", workspace: id });
  await req("collections", "POST", { name: "c", workspace: id });
  assert.equal((await req("workspaces/" + id, "DELETE")).status, 409);
  await all("DELETE FROM collections WHERE workspace=?", id);
  assert.equal((await req("workspaces/" + id, "DELETE")).status, 200);
  assert.equal((await all("SELECT * FROM api_keys WHERE workspace=?", id)).length, 0);
  assert.equal((await all("SELECT * FROM notification_rules WHERE workspace=?", id)).length, 0);
  assert.equal((await all("SELECT * FROM events WHERE workspace=?", id)).length, 0);
  assert.equal((await req("workspaces/" + id)).status, 404);
  for (let i = 0; i < 49; i++) assert.equal((await req("workspaces", "POST", { name: "w" + i })).status, 201);
  assert.equal((await req("workspaces", "POST", { name: "over" })).status, 409);
});
test("notification rules validate events and client eligibility", async (t) => {
  const { req } = await setup(t);
  const put = (rules) => req("workspaces/default/notifications", "PUT", { rules });
  assert.equal((await put([{ event: "nope", team: true }])).status, 400);
  assert.equal((await put([{ event: "folder.created", client: true }])).status, 400);
  const ok = await put([{ event: "file.uploaded", team: false, client: true }, { event: "folder.created", team: true }]);
  assert.equal(ok.status, 200);
  const row = (x) => ok.data.find((y) => y.event === x);
  assert.deepEqual([row("file.uploaded").team, row("file.uploaded").client, row("file.uploaded").client_allowed], [false, true, true]);
  assert.equal(row("folder.created").team, true);
  assert.equal(row("folder.created").client_allowed, false);
  assert.equal(row("quota.reached").team, true);
  assert.ok(ok.data.length >= 15);
});
test("webhooks: secret shown once, limits, test and rotate", async (t) => {
  const { req, all } = await setup(t);
  const base = "workspaces/default/webhooks";
  assert.equal((await req(base, "POST", { url: "http://a.example.com", events: ["*"] })).status, 400);
  assert.equal((await req(base, "POST", { url: "https://a.example.com/h", events: ["nope"] })).status, 400);
  const made = await req(base, "POST", { url: "https://a.example.com/h", events: ["file.uploaded"] });
  assert.equal(made.status, 201);
  assert.match(made.data.secret, /^whsec_/);
  const list = (await req(base)).data;
  assert.deepEqual(list[0].events, ["file.uploaded"]);
  assert.equal(list[0].enabled, true);
  assert.ok(!JSON.stringify(list).includes(made.data.secret) && !("secret_enc" in list[0]));
  assert.equal((await req(`${base}/${made.data.id}`, "PATCH", { enabled: false, events: ["*"] })).status, 200);
  assert.equal((await req(base))  .data[0].enabled, false);
  const before = (await all("SELECT secret_enc FROM webhooks"))[0].secret_enc;
  const rotated = await req(`${base}/${made.data.id}/secret`, "POST", {});
  assert.notEqual(rotated.data.secret, made.data.secret);
  assert.notEqual((await all("SELECT secret_enc FROM webhooks"))[0].secret_enc, before);
  const fetchOriginal = globalThis.fetch;
  globalThis.fetch = async () => new Response(null, { status: 204 });
  t.after(() => (globalThis.fetch = fetchOriginal));
  const test1 = await req(`${base}/${made.data.id}/test`, "POST", {});
  assert.deepEqual(test1.data, { ok: true, status: 204 });
  globalThis.fetch = async () => new Response("no", { status: 500 });
  assert.equal((await req(`${base}/${made.data.id}/test`, "POST", {})).status, 502);
  for (let i = 0; i < 19; i++) assert.equal((await req(base, "POST", { url: "https://a.example.com/" + i, events: ["*"] })).status, 201);
  assert.equal((await req(base, "POST", { url: "https://a.example.com/x", events: ["*"] })).status, 409);
  assert.equal((await req(`${base}/${made.data.id}`, "DELETE")).status, 200);
  assert.equal((await req(`${base}/${made.data.id}`, "PATCH", {})).status, 404);
});
test("only folder-name conflicts get the folder message; successful changes trigger dispatch", async (t) => {
  const { req, mf } = await setup(t);
  const c = (await req("collections", "POST", { name: "C" })).data;
  await req(`collections/${c.id}/folders`, "POST", { name: "same" });
  const dup = await req(`collections/${c.id}/folders`, "POST", { name: "same" });
  assert.equal(dup.status, 409);
  assert.equal(dup.data.error, "A folder with that name already exists.");
  // ctx.waitUntil receives one dispatch after a mutation, none after GET or reservations
  const worker = (await import("../src/index.js")).default;
  const waits = [];
  const ctx = { waitUntil: (p) => waits.push(p) };
  const cookie = (await req("session", "POST", { username: "admin", password: mf.env.ADMIN_PASSWORD })).cookie;
  const call = (path, method, data) =>
    worker.fetch(new Request("https://test.example/api/" + path, { method, headers: { cookie, "content-type": "application/json" }, body: data && JSON.stringify(data) }), mf.env, ctx);
  await call("collections", "GET");
  assert.equal(waits.length, 0);
  await call(`collections/${c.id}/uploads`, "POST", { name: "a", size: 1 });
  assert.equal(waits.length, 0);
  await call(`collections/${c.id}/folders`, "POST", { name: "other" });
  assert.equal(waits.length, 1);
  await Promise.all(waits);
});

test("creating a collection emails its clients the upload link", async (t) => {
  const { req, mf } = await setup(t);
  assert.equal((await req("workspaces/default/smtp", "PUT", { ...smtp, origin: "https://files.example.com" })).status, 200);
  const sent = [];
  const original = transport.send;
  transport.send = async (config, message) => void sent.push(message);
  t.after(() => (transport.send = original));
  const made = await req("collections", "POST", { name: "Spring shoot", clients: ["a@client.co", "b@client.co"], password: "hush-hush" });
  await req("collections", "POST", { name: "Internal" });
  await dispatch(mf.env, { limit: 15 });
  assert.deepEqual(sent.map((m) => m.to).sort(), ["a@client.co", "b@client.co"]);
  for (const m of sent) {
    assert.ok(m.html.includes(`https://files.example.com/s/${made.data.token}`));
    assert.ok(m.html.includes("cid:logo@folvio"));
    assert.ok(!m.html.includes("hush-hush") && !m.text.includes("hush-hush"));
  }
  await req("workspaces/default/notifications", "PUT", { rules: [{ event: "collection.created", team: false, client: false }] });
  await req("collections", "POST", { name: "Quiet", clients: ["a@client.co"] });
  await dispatch(mf.env, { limit: 15 });
  assert.equal(sent.length, 2);
});
