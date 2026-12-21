import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes } from "node:crypto";
import net from "node:net";
import * as miniflare from "miniflare";
const { Miniflare } = miniflare;
const options = miniflare.convertV4MiniflareOptions || ((x) => x);

const HOOK = "https://hooks.example.com/folvio";
const FAILING = "https://failing.example.com/folvio";
const GONE = "https://gone.example.com/folvio";

// A mail server that never offers STARTTLS but advertises AUTH, so any client that
// sends credentials in the clear would show up in `lines`.
function plainSmtp() {
  const lines = [];
  const server = net.createServer((socket) => {
    socket.write("220 plain.test ESMTP\r\n");
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("latin1");
      let end;
      while ((end = buffer.indexOf("\r\n")) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        lines.push(line);
        if (/^EHLO/i.test(line))
          socket.write("250-plain.test\r\n250-AUTH PLAIN LOGIN\r\n250 8BITMIME\r\n");
        else if (/^QUIT/i.test(line)) socket.end("221 bye\r\n");
        else socket.write("502 not implemented\r\n");
      }
    });
    socket.on("error", () => {});
  });
  return new Promise((resolve) =>
    server.listen(0, () => resolve({ server, lines, port: server.address().port })),
  );
}

async function until(check, label, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error("Timed out waiting for " + label);
    await new Promise((r) => setTimeout(r, 50));
  }
}

test("migrations, events, workspace keys, webhooks, retries and SMTP on the Workers runtime", async () => {
  const password = randomBytes(24).toString("hex");
  const hooks = [];
  const mail = await plainSmtp();
  const mf = new Miniflare(
    options({
      modules: true,
      scriptPath: "dist/index.js",
      compatibilityDate: "2026-01-01",
      d1Databases: ["DB"],
      r2Buckets: ["FILES"],
      bindings: {
        ADMIN_USERNAME: "admin",
        ADMIN_PASSWORD: password,
        STORAGE_LIMIT_BYTES: "100000",
      },
      // Every outbound fetch from the Worker lands here; nothing leaves the machine.
      outboundService: async (request) => {
        const url = request.url;
        hooks.push({
          url,
          headers: Object.fromEntries(request.headers),
          body: await request.text(),
        });
        if (url === FAILING) return new Response("boom", { status: 500 });
        if (url === GONE) return new Response("gone", { status: 410 });
        return new Response("ok", { status: 200 });
      },
    }),
  );
  try {
    const db = await mf.getD1Database("DB");
    const count = async (sql, ...args) =>
      (await db.prepare(sql).bind(...args).first()).n;

    async function api(path, { method = "GET", data, cookie, key } = {}) {
      const response = await mf.dispatchFetch("http://localhost/api/" + path, {
        method,
        headers: {
          "content-type": "application/json",
          ...(cookie ? { cookie } : {}),
          ...(key ? { authorization: "Bearer " + key } : {}),
        },
        body: data ? JSON.stringify(data) : undefined,
      });
      const text = await response.text();
      return {
        status: response.status,
        data: text ? JSON.parse(text) : null,
        cookie: response.headers.get("set-cookie")?.split(";")[0],
      };
    }
    const scheduled = async () => {
      const worker = await mf.getWorker();
      // Minute 2 is not the hourly cleanup minute, so this is the plain delivery run.
      return worker.scheduled({
        scheduledTime: new Date("2030-01-01T12:02:00Z"),
        cron: "*/2 * * * *",
      });
    };

    // 1. Migrations apply on first request.
    const login = await api("session", {
      method: "POST",
      data: { username: "admin", password },
    });
    assert.equal(login.status, 200);
    const admin = login.cookie;
    const tables = (
      await db
        .prepare("SELECT name FROM sqlite_master WHERE type='table'")
        .all()
    ).results.map((x) => x.name);
    for (const t of ["workspaces", "events", "smtp", "notification_rules", "webhooks", "deliveries"])
      assert.ok(tables.includes(t), "missing table " + t);
    assert.equal(await count("SELECT count(*) n FROM d1_migrations"), 5);
    assert.equal(await count("SELECT count(*) n FROM workspaces WHERE id='default'"), 1);

    // 2. Create publishes exactly one event; same-batch guard and meta.changes work in D1.
    const made = await api("collections", {
      method: "POST",
      data: { name: "Harbor" },
      cookie: admin,
    });
    assert.equal(made.status, 201);
    const cid = made.data.id;
    assert.equal(
      await count("SELECT count(*) n FROM events WHERE type='collection.created' AND collection=?", cid),
      1,
    );
    // Unknown workspace: nothing is inserted and nothing is published.
    const before = await count("SELECT count(*) n FROM events");
    const missing = await api("collections", {
      method: "POST",
      data: { name: "Ghost", workspace: "nope" },
      cookie: admin,
    });
    assert.equal(missing.status, 404);
    assert.equal(await count("SELECT count(*) n FROM events"), before);

    // Competing edits read the same revision: every accepted edit publishes one event,
    // every rejected edit publishes none.
    const edits = await Promise.all(
      [1, 2, 3, 4, 5, 6].map((i) =>
        api("collections/" + cid, {
          method: "PATCH",
          data: { description: "edit " + i },
          cookie: admin,
        }),
      ),
    );
    const accepted = edits.filter((x) => x.status === 200).length;
    assert.ok(accepted >= 1);
    for (const x of edits) assert.ok([200, 409].includes(x.status), String(x.status));
    assert.equal(
      await count("SELECT count(*) n FROM events WHERE type='collection.updated' AND collection=?", cid),
      accepted,
    );

    // 3. Workspace B, a key limited to it, and isolation.
    const wsB = (await api("workspaces", { method: "POST", data: { name: "Studio B" }, cookie: admin })).data.id;
    const keyB = (await api("keys", { method: "POST", data: { name: "b", workspace: wsB }, cookie: admin })).data.key;
    // New keys are always limited to one workspace, here the default one.
    const keyDefault = (await api("keys", { method: "POST", data: { name: "d" }, cookie: admin })).data;
    assert.equal(keyDefault.workspace, "default");
    // An older key, as created before workspaces existed, has workspace NULL.
    const legacy = "fv_" + randomBytes(32).toString("hex");
    await db
      .prepare("INSERT INTO api_keys(id,name,hash,created,workspace) VALUES (?,?,?,?,NULL)")
      .bind("legacy", "old", createHash("sha256").update(legacy).digest("hex"), Date.now())
      .run();
    const keyAll = { key: legacy };
    const cB = (await api("collections", { method: "POST", data: { name: "B project" }, key: keyB })).data;
    assert.ok(cB.id);
    assert.equal((await api("collections/" + cid, { key: keyB })).status, 404);
    assert.equal((await api("collections?workspace=default", { key: keyB })).status, 404);
    assert.equal((await api("workspaces/default/events", { key: keyB })).status, 404);
    assert.equal((await api("workspaces/default/webhooks", { key: keyB })).status, 404);
    assert.equal((await api("keys", { key: keyB })).status, 403);
    assert.equal((await api("workspaces/" + wsB + "/smtp", { key: keyB })).status, 403);
    assert.equal((await api("workspaces", { method: "POST", data: { name: "x" }, key: keyB })).status, 403);
    assert.equal((await api("collections/" + cB.id, { method: "PATCH", data: { workspace: "default" }, key: keyB })).status, 403);
    const listB = await api("collections", { key: keyB });
    assert.deepEqual(listB.data.map((x) => x.id), [cB.id]);
    const own = await api(`workspaces/${wsB}/events`, { key: keyB });
    assert.equal(own.status, 200);
    assert.deepEqual(own.data.events.map((x) => x.type), ["collection.created"]);
    assert.ok(own.data.events.every((x) => x.workspace === wsB));
    // The default workspace's events never reach workspace B's feed or hooks.
    assert.equal(
      await count("SELECT count(*) n FROM events WHERE workspace=? AND collection=?", wsB, cid),
      0,
    );

    // 4. Webhooks: real POST from the Worker, signature checked independently.
    const hook = (
      await api("workspaces/default/webhooks", {
        method: "POST",
        data: { url: HOOK, events: ["*"] },
        cookie: admin,
      })
    ).data;
    assert.match(hook.secret, /^whsec_/);
    const failing = (
      await api("workspaces/default/webhooks", {
        method: "POST",
        data: { url: FAILING, events: ["folder.created"] },
        cookie: admin,
      })
    ).data;
    const gone = (
      await api("workspaces/default/webhooks", {
        method: "POST",
        data: { url: GONE, events: ["folder.created"] },
        cookie: admin,
      })
    ).data;
    const folder = await api(`collections/${cid}/folders`, {
      method: "POST",
      data: { name: "Branding" },
      cookie: admin,
    });
    assert.equal(folder.status, 201);
    const fid = folder.data.id;

    const delivered = await until(
      () => hooks.find((x) => x.url === HOOK && JSON.parse(x.body).type === "folder.created"),
      "webhook POST",
    );
    const payload = JSON.parse(delivered.body);
    assert.equal(payload.workspace, "default");
    assert.equal(payload.collection.id, cid);
    assert.equal(payload.actor, "admin");
    const [t, v1] = delivered.headers["x-folvio-signature"]
      .split(",")
      .map((x) => x.split("=")[1]);
    const expected = createHmac("sha256", hook.secret).update(`${t}.${delivered.body}`).digest("hex");
    assert.equal(v1, expected);
    assert.ok(Math.abs(Number(t) - Date.now() / 1000) < 120);
    assert.equal(delivered.headers["x-folvio-event"], "folder.created");
    assert.equal(delivered.headers["x-folvio-event-id"], payload.id);
    assert.ok(delivered.headers["x-folvio-delivery"]);
    assert.equal(delivered.headers["content-type"], "application/json");
    assert.ok(!delivered.body.includes(made.data.token), "share token leaked into a webhook");
    // A wrong secret does not verify.
    assert.notEqual(createHmac("sha256", failing.secret).update(`${t}.${delivered.body}`).digest("hex"), v1);

    // Each hook got its own delivery row for the folder event; fan-out wrote one per target.
    await until(
      async () => (await count("SELECT count(*) n FROM deliveries WHERE event=?", payload.id)) === 3,
      "fan-out of one event to three hooks",
    );

    // 5. Failure handling: 500 is retryable, 410 is final, both record only the error.
    await until(
      async () => (await count("SELECT count(*) n FROM deliveries WHERE event=? AND state IN ('pending','failed') AND error IS NOT NULL", payload.id)) === 2,
      "failed deliveries to be recorded",
    );
    const bad = await db.prepare("SELECT * FROM deliveries WHERE event=? AND target=?").bind(payload.id, failing.id).first();
    assert.equal(bad.state, "pending");
    assert.equal(bad.error, "HTTP 500");
    assert.equal(bad.attempts, 1);
    assert.ok(bad.due > Date.now() + 30000, "retry should be scheduled in the future");
    const dead = await db.prepare("SELECT * FROM deliveries WHERE event=? AND target=?").bind(payload.id, gone.id).first();
    assert.equal(dead.state, "failed");
    assert.equal(dead.error, "HTTP 410");
    const listed = await api("workspaces/default/deliveries?state=failed", { cookie: admin });
    assert.ok(listed.data.deliveries.some((x) => x.id === dead.id && x.error === "HTTP 410"));
    assert.ok(!JSON.stringify(listed.data).includes(gone.secret));

    // The scheduled handler picks up a delivery whose retry time has passed.
    const seen = hooks.filter((x) => x.url === FAILING).length;
    await db.prepare("UPDATE deliveries SET due=? WHERE id=?").bind(Date.now() - 1000, bad.id).run();
    const run = await scheduled();
    assert.equal(run.outcome, "ok");
    await until(async () => hooks.filter((x) => x.url === FAILING).length > seen, "retry through the scheduled handler");
    await until(
      async () => (await db.prepare("SELECT attempts FROM deliveries WHERE id=?").bind(bad.id).first()).attempts === 2,
      "second attempt recorded",
    );
    // A retry of the same delivery carries the same event ID, so receivers can dedupe.
    const sameEvent = hooks.filter((x) => x.url === FAILING).map((x) => JSON.parse(x.body).id);
    assert.equal(new Set(sameEvent).size, 1);

    // Manual retry of a failed delivery, after the receiver recovers.
    assert.equal((await api(`workspaces/default/deliveries/${bad.id}/retry`, { method: "POST", cookie: admin })).status, 409);
    await api(`workspaces/default/webhooks/${gone.id}`, { method: "PATCH", data: { url: "https://gone.example.com/ok" }, cookie: admin });
    assert.equal((await api(`workspaces/default/deliveries/${dead.id}/retry`, { method: "POST", cookie: admin })).status, 200);
    await scheduled();
    await until(
      async () => (await db.prepare("SELECT state FROM deliveries WHERE id=?").bind(dead.id).first()).state === "done",
      "manual retry to succeed",
    );
    assert.equal((await db.prepare("SELECT payload FROM deliveries WHERE id=?").bind(dead.id).first()).payload, "{}");

    // Test button posts a webhook.test event and reports the status.
    const test = await api(`workspaces/default/webhooks/${hook.id}/test`, { method: "POST", cookie: admin });
    assert.deepEqual(test.data, { ok: true, status: 200 });
    // Workspace B's key can use its own webhooks route but never sees the default workspace's hooks.
    assert.deepEqual((await api(`workspaces/${wsB}/webhooks`, { key: keyB })).data, []);

    // 6. Events API: cursor paging, filter, newest-first.
    const first = await api("workspaces/default/events?limit=2", { cookie: admin });
    assert.equal(first.data.events.length, 2);
    const second = await api(`workspaces/default/events?limit=2&after=${first.data.next}`, { cookie: admin });
    assert.ok(second.data.events[0].seq > first.data.events[1].seq);
    const filtered = await api("workspaces/default/events?type=folder.created", { cookie: admin });
    assert.ok(filtered.data.events.length === 1 && filtered.data.events[0].id === payload.id);
    const newest = await api("workspaces/default/events?order=desc&limit=1", { cookie: admin });
    assert.ok(newest.data.events[0].seq >= second.data.events[0].seq);

    // 7. Upload and complete: exactly one file.uploaded, even when completion is repeated at once.
    async function upload(name, body) {
      const init = await api(`collections/${cid}/uploads`, {
        method: "POST",
        data: { name, size: body.length, folder: fid },
        cookie: admin,
      });
      assert.equal(init.status, 201, JSON.stringify(init));
      const part = await api(`collections/${cid}/uploads/${init.data.id}/part`, {
        method: "POST",
        data: { part: 1 },
        cookie: admin,
      });
      const put = await mf.dispatchFetch(part.data.url, {
        method: "PUT",
        headers: { cookie: admin, "content-length": String(body.length) },
        body: new TextEncoder().encode(body),
      });
      assert.equal(put.status, 200, await put.clone().text());
      const piece = await put.json();
      return { id: init.data.id, parts: [{ partNumber: piece.partNumber, etag: piece.etag }] };
    }
    const completeUrl = (u) => `collections/${cid}/uploads/${u.id}/complete`;
    const one = await upload("one.txt", "hello");
    const results = await Promise.all(
      [1, 2, 3].map(() => api(completeUrl(one), { method: "POST", data: { parts: one.parts }, cookie: admin })),
    );
    assert.ok(results.some((x) => x.status === 200));
    assert.equal(
      await count("SELECT count(*) n FROM events WHERE type='file.uploaded' AND collection=?", cid),
      1,
    );
    // A completed upload that is completed again stays at one event.
    await api(completeUrl(one), { method: "POST", data: { parts: one.parts }, cookie: admin });
    assert.equal(await count("SELECT count(*) n FROM events WHERE type='file.uploaded' AND collection=?", cid), 1);
    // Aborting after completion publishes nothing and does not touch the file.
    assert.equal((await api(`collections/${cid}/uploads/${one.id}`, { method: "DELETE", cookie: admin })).status, 409);

    // Quota: blocked upload publishes quota.reached once per day.
    for (let i = 0; i < 2; i++)
      assert.equal(
        (await api(`collections/${cid}/uploads`, { method: "POST", data: { name: "huge" + i, size: 200000, folder: fid }, cookie: admin })).status,
        409,
      );
    assert.equal(await count("SELECT count(*) n FROM events WHERE type='quota.reached' AND collection=?", cid), 1);

    // 8. SMTP over real cloudflare:sockets, plain server, no STARTTLS.
    const smtp = {
      host: "localhost",
      port: mail.port,
      username: "mailer",
      password: "s3cret-smtp-pass",
      from_name: "Folvio",
      from_email: "files@example.com",
    };
    const saved = await api("workspaces/default/smtp", { method: "PUT", data: smtp, cookie: admin });
    assert.equal(saved.status, 200, JSON.stringify(saved.data));
    assert.ok(!JSON.stringify(saved.data).includes(smtp.password));
    const stored = await db.prepare("SELECT password_enc FROM smtp WHERE workspace='default'").first();
    assert.ok(!stored.password_enc.includes(smtp.password));
    const sent = await api("workspaces/default/smtp/test", { method: "POST", data: { to: "me@example.com" }, cookie: admin });
    assert.equal(sent.status, 502, JSON.stringify(sent.data));
    assert.match(sent.data.error, /STARTTLS/);
    assert.ok(mail.lines.some((l) => /^EHLO/i.test(l)), "the Worker never reached the server");
    // Changing the server without re-entering the password is refused.
    assert.equal(
      (await api("workspaces/default/smtp", { method: "PUT", data: { ...smtp, password: "", host: "other.example.com" }, cookie: admin })).status,
      400,
    );

    // The same refusal happens in the background pipeline, and uploads are grouped into one email.
    await api("workspaces/default", { method: "PATCH", data: { notify_emails: ["team@example.com"] }, cookie: admin });
    for (const name of ["two.txt", "three.txt", "four.txt"]) {
      const up = await upload(name, "data");
      assert.equal((await api(completeUrl(up), { method: "POST", data: { parts: up.parts }, cookie: admin })).status, 200);
    }
    await until(
      async () => (await count("SELECT count(*) n FROM events WHERE dispatched=0 AND workspace='default'")) === 0,
      "fan-out of all events",
    );
    const group = await db.prepare("SELECT * FROM deliveries WHERE kind='email' AND audience='team' AND type='file.uploaded'").all();
    // The first upload happened before email was configured; the three after it share one delivery.
    assert.equal(group.results.length, 1);
    assert.equal(group.results[0].count, 3);
    assert.equal(group.results[0].state, "pending");
    assert.ok(group.results[0].due > Date.now() + 60000, "the group should wait for quiet");
    assert.deepEqual(JSON.parse(group.results[0].payload).names.sort(), ["four.txt", "three.txt", "two.txt"]);
    await db.prepare("UPDATE deliveries SET due=? WHERE id=?").bind(Date.now() - 1, group.results[0].id).run();
    await scheduled();
    const mailed = await until(async () => {
      const row = await db.prepare("SELECT * FROM deliveries WHERE id=?").bind(group.results[0].id).first();
      return row.state === "failed" ? row : null;
    }, "email delivery to fail");
    assert.match(mailed.error, /STARTTLS/);
    assert.equal(mailed.attempts, 1);
    // The decisive security property: the password was never offered to a server without TLS.
    const wire = mail.lines.join("\n");
    assert.ok(!/^AUTH/im.test(wire), "AUTH was sent over a plaintext connection:\n" + wire);
    assert.ok(!wire.includes(Buffer.from("\0mailer\0" + smtp.password).toString("base64")));
    assert.ok(!wire.includes(smtp.password));

    // 9. Older full-access keys reach every workspace; the list defaults to the default one.
    assert.equal((await api("keys", { key: legacy })).status, 200);
    const everything = await api("workspaces", { key: keyAll.key });
    assert.ok(everything.data.length >= 2);
    assert.deepEqual((await api("collections", { key: keyAll.key })).data.map((x) => x.id), [cid]);
    assert.deepEqual((await api(`collections?workspace=${wsB}`, { key: keyAll.key })).data.map((x) => x.id), [cB.id]);
  } finally {
    await mf.dispose();
    mail.server.close();
  }
});
