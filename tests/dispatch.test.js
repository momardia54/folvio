import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { Miniflare } from "./harness.js";
import { ensureMigrated } from "../src/migrate.js";
import { seal } from "../src/security.js";
import { transport } from "../src/smtp.js";
import {
  dispatch,
  sendWebhook,
  webhookUrl,
  schedule,
  purge,
} from "../src/dispatch.js";

const T0 = 1_800_000_000_000;
const MIN = 60000;

async function setup() {
  const instance = new Miniflare({ bindings: {} });
  await ensureMigrated(instance.DB);
  const e = { DB: instance.DB, SESSION_SECRET: "test-secret", ADMIN_PASSWORD: "x" };
  const sql = (q, ...a) => instance.db.prepare(q).run(...a);
  const all = (q, ...a) => instance.db.prepare(q).all(...a).map((r) => ({ ...r }));
  const get = (q, ...a) => instance.db.prepare(q).get(...a);
  sql("INSERT INTO workspaces(id,name,notify_emails,origin,created) VALUES ('w2','Other','[\"other@x.com\"]','https://other.example',0)");
  sql("UPDATE workspaces SET notify_emails='[\"team@x.com\",\"boss@x.com\"]', origin='https://app.example/' WHERE id='default'");
  for (const w of ["default", "w2"])
    sql(
      "INSERT INTO smtp VALUES (?,?,?,?,?,?,?,NULL)",
      w, "smtp.x.com", 587, "u", await seal(e, "smtp:" + w, "pw-" + w), "Folvio", "from@x.com",
    );
  sql("DELETE FROM notification_rules");
  sql("INSERT INTO notification_rules VALUES ('default','file.requested',1,1),('default','file.uploaded',1,1),('default','collection.expiring',1,1),('w2','file.uploaded',1,0)");
  sql("UPDATE notification_rules SET client=1 WHERE workspace='default' AND event='collection.expiring'");
  sql("INSERT INTO collections(id,token,name,created,clients,workspace) VALUES ('c1','tok1','Photos',0,'[\"client@y.com\"]','default'),('c2','tok2','Other photos',0,'[\"x@y.com\"]','w2')");
  let seq = 0;
  const event = (type, o = {}) => {
    seq++;
    sql(
      "INSERT INTO events(id,workspace,type,collection,collection_name,actor,data,created) VALUES (?,?,?,?,?,?,?,?)",
      o.id || "evt_" + seq, o.workspace || "default", type, o.collection === undefined ? "c1" : o.collection,
      o.name || "Photos", o.actor || "recipient", JSON.stringify(o.data || {}), o.created || T0,
    );
    return o.id || "evt_" + seq;
  };
  const hook = async (id, events, o = {}) =>
    sql(
      "INSERT INTO webhooks VALUES (?,?,?,?,?,?,0)",
      id, o.workspace || "default", o.url || "https://hooks.example.com/" + id,
      JSON.stringify(events), await seal(e, "webhook:" + id, o.secret || "s3cret-" + id), o.enabled ?? 1,
    );
  return { instance, e, sql, all, get, event, hook };
}

function stub() {
  const sent = [];
  const calls = [];
  const original = { send: transport.send, fetch: globalThis.fetch };
  const ctl = { fail: null, status: 204, redirect: false };
  transport.send = async (config, mail) => {
    sent.push({ config, mail });
    if (ctl.fail) throw ctl.fail(mail);
  };
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return new Response(null, { status: ctl.status });
  };
  return { sent, calls, ctl, restore: () => Object.assign(transport, { send: original.send }) && (globalThis.fetch = original.fetch) };
}

// Counts every D1 statement the way the platform does, one per prepared statement.
function counted(e) {
  const count = { n: 0 };
  const DB = {
    prepare(sql) {
      const s = e.DB.prepare(sql);
      return new Proxy(s, {
        get(t, k) {
          if (["run", "all", "first"].includes(k)) return (...a) => (count.n++, t[k](...a));
          if (k === "bind") return (...a) => (t.bind(...a), new Proxy(t, this));
          return t[k];
        },
      });
    },
    batch(list) {
      // the harness runs each (counted) statement itself
      return e.DB.batch(list);
    },
  };
  return { e: { ...e, DB }, count };
}

const withEnv = async (t, fn) => {
  const s = await setup();
  const st = stub();
  try {
    await fn(s, st);
  } finally {
    st.restore();
    await s.instance.dispose();
  }
};

test("fan-out matrix: hooks, wildcard, disabled, other workspaces, client-only types", () =>
  withEnv(null, async (s, st) => {
    await s.hook("h1", ["file.uploaded"]);
    await s.hook("h2", ["*"]);
    await s.hook("h3", ["file.deleted"]);
    await s.hook("h4", ["*"], { enabled: 0 });
    await s.hook("hx", ["*"], { workspace: "w2" });
    s.event("file.uploaded", { data: { file: { name: "a.jpg" } } });
    s.event("collection.expiring", { data: { expires: 1 } });
    s.event("file.requested", { data: {} }); // client=1 but not client-allowed
    await dispatch(s.e, { limit: 0, now: T0 });
    const rows = s.all("SELECT kind,audience,target,type,workspace FROM deliveries ORDER BY type,kind,audience,target");
    const pick = (f) => rows.filter(f).map((r) => r.target).sort();
    assert.deepEqual(pick((r) => r.kind === "webhook" && r.type === "file.uploaded"), ["h1", "h2"]);
    assert.deepEqual(pick((r) => r.kind === "webhook" && r.type === "collection.expiring"), ["h2"]);
    assert.ok(!rows.some((r) => ["h3", "h4", "hx"].includes(r.target)));
    assert.deepEqual(pick((r) => r.audience === "team" && r.type === "file.uploaded"), ["boss@x.com", "team@x.com"]);
    assert.deepEqual(pick((r) => r.audience === "client" && r.type === "file.uploaded"), ["client@y.com"]);
    assert.deepEqual(pick((r) => r.audience === "client" && r.type === "collection.expiring"), ["client@y.com"]);
    assert.deepEqual(pick((r) => r.audience === "client" && r.type === "file.requested"), []);
    assert.deepEqual(pick((r) => r.audience === "team" && r.type === "file.requested"), ["boss@x.com", "team@x.com"]);
    assert.ok(!rows.some((r) => ["other@x.com", "x@y.com"].includes(r.target)));
    assert.ok(rows.every((r) => r.workspace === "default"));
    assert.equal(s.get("SELECT count(*) c FROM events WHERE dispatched=0").c, 0);
    await dispatch(s.e, { limit: 0, now: T0 });
    assert.equal(s.get("SELECT count(*) c FROM deliveries").c, rows.length);
  }));

test("other workspace's events only reach its own rules and addresses", () =>
  withEnv(null, async (s, st) => {
    s.event("file.uploaded", { workspace: "w2", collection: "c2", data: { file: { name: "z" } } });
    await dispatch(s.e, { limit: 0, now: T0 });
    const rows = s.all("SELECT audience,target FROM deliveries");
    assert.deepEqual(rows.map((r) => r.target), ["other@x.com"]);
  }));

test("five concurrent dispatchers send each delivery once", () =>
  withEnv(null, async (s, st) => {
    await s.hook("h1", ["*"]);
    for (let i = 0; i < 6; i++) s.event("file.deleted");
    // The in-memory harness has one connection; real D1 serialises batches itself.
    let chain = Promise.resolve();
    const e = { ...s.e, DB: { prepare: (q) => s.e.DB.prepare(q), batch: (l) => (chain = chain.then(() => s.e.DB.batch(l))) } };
    await Promise.all(Array.from({ length: 5 }, () => dispatch(e, { limit: 15, now: T0 })));
    assert.equal(st.calls.length, 6);
    assert.equal(s.get("SELECT count(*) c FROM deliveries WHERE state='done'").c, 6);
    assert.equal(s.get("SELECT count(*) c FROM deliveries").c, 6);
  }));

test("40 uploads become one team email with 20 names and one client email without names", () =>
  withEnv(null, async (s, st) => {
    for (let i = 0; i < 40; i++) s.event("file.uploaded", { data: { file: { name: `secret-file-${i}.jpg` } } });
    await dispatch(s.e, { limit: 15, now: T0 });
    assert.equal(st.sent.length, 0, "waits for quiet period");
    const rows = s.all("SELECT * FROM deliveries ORDER BY audience,target");
    assert.equal(rows.length, 3);
    const team = rows.filter((r) => r.audience === "team");
    assert.ok(team.every((r) => r.count === 40 && JSON.parse(r.payload).names.length === 20));
    assert.deepEqual(JSON.parse(team[0].payload).names.slice(0, 2), ["secret-file-0.jpg", "secret-file-1.jpg"]);
    const client = rows.find((r) => r.audience === "client");
    assert.equal(client.count, 40);
    assert.equal(client.payload, "{}");
    await dispatch(s.e, { limit: 15, now: T0 + 2 * MIN + 1 });
    assert.equal(st.sent.length, 3);
    const clientMail = st.sent.find((x) => x.mail.to === "client@y.com").mail;
    assert.ok(!/secret-file/.test(JSON.stringify(clientMail)));
    assert.match(clientMail.subject + clientMail.text, /40/);
    assert.match(clientMail.text, /https:\/\/app\.example\/s\/tok1/);
    const teamMail = st.sent.find((x) => x.mail.to === "team@x.com").mail;
    assert.match(teamMail.text, /secret-file-0\.jpg/);
    assert.doesNotMatch(teamMail.text, /secret-file-20\.jpg/);
    assert.ok(s.all("SELECT payload FROM deliveries").every((r) => r.payload === "{}"));
    assert.equal(st.sent[0].config.password.startsWith("pw-"), true);
  }));

test("steady uploads cannot postpone a grouped email beyond 15 minutes", () =>
  withEnv(null, async (s, st) => {
    let now = T0;
    for (let i = 0; i < 20; i++) {
      s.event("file.uploaded", { data: { file: { name: "f" + i } } });
      await dispatch(s.e, { limit: 0, now });
      now += MIN;
    }
    const row = s.get("SELECT due,created,count FROM deliveries WHERE audience='client'");
    assert.equal(row.due, T0 + 15 * MIN);
    assert.equal(row.count, 20);
    await dispatch(s.e, { limit: 15, now: T0 + 15 * MIN });
    assert.equal(st.sent.length, 3);
  }));

test("uploads after a group is claimed start a new group", () =>
  withEnv(null, async (s, st) => {
    s.event("file.uploaded", { data: { file: { name: "a" } } });
    await dispatch(s.e, { limit: 0, now: T0 });
    await dispatch(s.e, { limit: 15, now: T0 + 3 * MIN });
    assert.equal(st.sent.length, 3);
    s.event("file.uploaded", { data: { file: { name: "b" } } });
    await dispatch(s.e, { limit: 15, now: T0 + 4 * MIN });
    assert.equal(st.sent.length, 3);
    const pending = s.all("SELECT count,payload FROM deliveries WHERE state='pending' AND audience='team'");
    assert.equal(pending.length, 2);
    assert.ok(pending.every((r) => r.count === 1 && JSON.parse(r.payload).names[0] === "b"));
  }));

test("retries follow the schedule and fail after six attempts", () =>
  withEnv(null, async (s, st) => {
    await s.hook("h1", ["*"]);
    s.event("file.deleted");
    st.ctl.status = 500;
    let now = T0;
    const delays = [];
    for (let i = 1; i <= 6; i++) {
      await dispatch(s.e, { limit: 3, now });
      const row = s.get("SELECT * FROM deliveries");
      assert.equal(row.attempts, i);
      assert.equal(row.error, "HTTP 500");
      assert.equal(row.lease, null);
      if (i < 6) {
        assert.equal(row.state, "pending");
        delays.push(row.due - now);
        await dispatch(s.e, { limit: 3, now: now + 1 });
        assert.equal(s.get("SELECT attempts a FROM deliveries").a, i, "not due yet");
        now = row.due;
      } else assert.equal(row.state, "failed");
    }
    assert.deepEqual(delays, [60e3, 300e3, 1800e3, 7200e3, 43200e3]);
    assert.equal(st.calls.length, 6);
    await dispatch(s.e, { limit: 3, now: now + 1e9 });
    assert.equal(st.calls.length, 6);
  }));

test("permanent errors fail at once and keep the payload; email password errors are reported", () =>
  withEnv(null, async (s, st) => {
    await s.hook("h1", ["file.deleted"]);
    s.event("file.deleted");
    st.ctl.status = 410;
    await dispatch(s.e, { limit: 3, now: T0 });
    assert.deepEqual(s.all("SELECT state,attempts FROM deliveries"), [{ state: "failed", attempts: 1 }]);
    // SMTP auth failure
    s.sql("DELETE FROM deliveries");
    s.event("file.requested");
    st.ctl.fail = () => Object.assign(Error("535 bad\nlogin " + "x".repeat(400)), { permanent: true });
    await dispatch(s.e, { limit: 9, now: T0 });
    const rows = s.all("SELECT state,error FROM deliveries WHERE kind='email'");
    assert.ok(rows.every((r) => r.state === "failed" && r.error.length <= 300 && !r.error.includes("\n")));
    // missing and unreadable SMTP settings
    s.sql("DELETE FROM deliveries");
    s.sql("DELETE FROM smtp WHERE workspace='default'");
    s.event("file.requested");
    await dispatch(s.e, { limit: 9, now: T0 });
    assert.ok(s.all("SELECT error FROM deliveries WHERE kind='email'").every((r) => r.error === "Email is not set up for this workspace."));
    s.sql("DELETE FROM deliveries");
    s.sql("INSERT INTO smtp VALUES ('default','h',587,'u',?,'F','f@x.com',NULL)", await seal({ SESSION_SECRET: "old" }, "smtp:default", "pw"));
    s.event("file.requested");
    await dispatch(s.e, { limit: 9, now: T0 });
    assert.ok(s.all("SELECT error,state FROM deliveries WHERE kind='email'").every((r) => r.error === "Enter the SMTP password again." && r.state === "failed"));
  }));

test("request emails are rendered from their payload", () =>
  withEnv(null, async (s, st) => {
    s.event("file.requested");
    s.sql("DELETE FROM deliveries");
    s.sql(
      "INSERT INTO deliveries(id,workspace,event,type,collection,kind,audience,target,payload,due,created) VALUES ('d1','default','evt_1','file.requested','c1','email','request','c@y.com',?,?,?)",
      JSON.stringify({ link: "https://app.example/s/TOKEN", folder: "Receipts", message: "Hello there" }), T0, T0,
    );
    await dispatch(s.e, { limit: 3, now: T0 });
    const mail = st.sent.find((x) => x.mail.to === "c@y.com").mail;
    assert.match(mail.text, /https:\/\/app\.example\/s\/TOKEN/);
    assert.match(mail.text, /Hello there/);
    assert.equal(s.get("SELECT payload p, state FROM deliveries WHERE id='d1'").p, "{}");
  }));

test("lapsed leases are recovered once, then given up", () =>
  withEnv(null, async (s, st) => {
    await s.hook("h1", ["*"]);
    s.event("file.deleted");
    await dispatch(s.e, { limit: 0, now: T0 });
    s.sql("UPDATE deliveries SET state='sending', lease=?, attempts=1", T0 + 1000);
    await dispatch(s.e, { limit: 3, now: T0 + 500 });
    assert.equal(st.calls.length, 0, "lease still held");
    await dispatch(s.e, { limit: 3, now: T0 + 1001 });
    assert.equal(st.calls.length, 1);
    assert.deepEqual(s.all("SELECT state,attempts FROM deliveries"), [{ state: "done", attempts: 2 }]);
    s.sql("UPDATE deliveries SET state='sending', lease=?, attempts=6", T0 + 1000);
    await dispatch(s.e, { limit: 3, now: T0 + 5000 });
    assert.equal(st.calls.length, 1);
    assert.equal(s.get("SELECT state s FROM deliveries").s, "failed");
  }));

test("a finished claim is not overwritten by a late result from a lapsed worker", () =>
  withEnv(null, async (s, st) => {
    await s.hook("h1", ["*"]);
    s.event("file.deleted");
    let release;
    globalThis.fetch = async () => (await new Promise((r) => (release = r)), new Response(null, { status: 204 }));
    const slow = dispatch(s.e, { limit: 3, now: T0 });
    while (!release) await new Promise((r) => setTimeout(r, 1));
    s.sql("UPDATE deliveries SET lease=lease+7");
    release();
    await slow;
    assert.equal(s.get("SELECT state s FROM deliveries").s, "sending");
  }));

test("webhook signature verifies independently and headers are set", () =>
  withEnv(null, async (s, st) => {
    await s.hook("h1", ["*"], { secret: "topsecret" });
    s.event("file.deleted", { data: { a: 1 } });
    await dispatch(s.e, { limit: 3, now: T0 });
    const { url, init } = st.calls[0];
    assert.equal(url, "https://hooks.example.com/h1");
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "manual");
    assert.ok(init.signal instanceof AbortSignal);
    const h = init.headers;
    assert.equal(h["Content-Type"], "application/json");
    assert.equal(h["User-Agent"], "Folvio-Webhook/1");
    assert.equal(h["X-Folvio-Event"], "file.deleted");
    assert.equal(h["X-Folvio-Event-Id"], "evt_1");
    assert.equal(h["X-Folvio-Delivery"], s.get("SELECT id FROM deliveries").id);
    const [, t, v1] = h["X-Folvio-Signature"].match(/^t=(\d+),v1=([0-9a-f]{64})$/);
    assert.equal(v1, createHmac("sha256", "topsecret").update(`${t}.${init.body}`).digest("hex"));
    const body = JSON.parse(init.body);
    assert.deepEqual(body, { id: "evt_1", type: "file.deleted", created: T0, workspace: "default", collection: { id: "c1", name: "Photos" }, actor: "recipient", data: { a: 1 } });
    assert.doesNotMatch(JSON.stringify(s.all("SELECT * FROM deliveries")), /topsecret/);
  }));

test("redirects and timeouts are failures; the body is cancelled unread", () =>
  withEnv(null, async (s, st) => {
    await s.hook("h1", ["*"]);
    const hook = s.get("SELECT * FROM webhooks");
    let cancelled = false;
    globalThis.fetch = async () => ({ status: 302, body: { cancel: async () => (cancelled = true) }, text: () => assert.fail("read") });
    await assert.rejects(sendWebhook(s.e, hook, { id: "i", type: "t" }, "d"), /HTTP 302/);
    assert.ok(cancelled);
    globalThis.fetch = async () => { throw Object.assign(Error("The operation was aborted due to timeout"), { name: "TimeoutError" }); };
    await assert.rejects(sendWebhook(s.e, hook, { id: "i", type: "t" }, "d"), /timeout/);
    s.sql("UPDATE webhooks SET url='https://localhost/x'");
    globalThis.fetch = async () => assert.fail("must not call");
    await assert.rejects(sendWebhook(s.e, s.get("SELECT * FROM webhooks"), { id: "i", type: "t" }, "d"), (e) => e.permanent);
  }));

test("a paused or removed webhook fails its pending deliveries", () =>
  withEnv(null, async (s, st) => {
    await s.hook("h1", ["*"]);
    s.event("file.deleted");
    await dispatch(s.e, { limit: 0, now: T0 });
    s.sql("UPDATE webhooks SET enabled=0");
    await dispatch(s.e, { limit: 3, now: T0 });
    assert.deepEqual(s.all("SELECT state,error FROM deliveries"), [{ state: "failed", error: "Webhook was removed or paused." }]);
    assert.equal(st.calls.length, 0);
    s.sql("UPDATE deliveries SET state='pending', attempts=0");
    s.sql("DELETE FROM webhooks");
    await dispatch(s.e, { limit: 3, now: T0 });
    assert.equal(s.get("SELECT error e FROM deliveries").e, "Webhook was removed or paused.");
  }));

test("webhookUrl rejects unsafe addresses", () => {
  const bad = [
    "http://example.com/", "ftp://example.com/", "https://user:pw@example.com/", "https://user@example.com/",
    "https://localhost/", "https://localhost./", "https://a.localhost/", "https://a.local/", "https://x.internal/",
    "https://x.home.arpa/", "https://x.home.arpa./", "https://intranet/", "https://127.0.0.1/", "https://2130706433/",
    "https://0x7f000001/", "https://0177.0.0.1/", "https://127.1/", "https://[::1]/", "https://[::ffff:127.0.0.1]/",
    "https://10.0.0.1/", "https://example.com:80/", "https://example.com:8/", "https://example.com:1023/",
    "https://" + "a".repeat(2000) + ".com/", "not a url", "", null, 5, "javascript:alert(1)", "https://1.2.3.4./",
  ];
  for (const value of bad) assert.throws(() => webhookUrl(value), (e) => e.status === 400, String(value).slice(0, 60));
  assert.equal(webhookUrl("https://Example.com/hook?a=1#frag"), "https://example.com/hook?a=1");
  assert.equal(webhookUrl("https://example.com:443/x"), "https://example.com/x");
  assert.equal(webhookUrl("https://example.com:8443/x"), "https://example.com:8443/x");
  assert.equal(webhookUrl("https://hooks.n8n.cloud./w"), "https://hooks.n8n.cloud./w");
  assert.equal(webhookUrl("https://xn--bcher-kva.example/"), "https://xn--bcher-kva.example/");
});

test("idle dispatch costs two queries; budgets hold for limits 15 and 3", () =>
  withEnv(null, async (s, st) => {
    let c = counted(s.e);
    await dispatch(c.e, { limit: 3, now: T0 });
    assert.ok(c.count.n <= 2, "idle used " + c.count.n);
    // 15 deliveries: worst mix of webhook and email, with events fanned out in the same call
    for (let i = 0; i < 4; i++) await s.hook("h" + i, ["*"]);
    for (let i = 0; i < 3; i++) s.event("file.requested");
    s.event("collection.expiring", { data: { expires: 1 } });
    s.event("file.uploaded", { data: { file: { name: "a" } } });
    c = counted(s.e);
    let fetches = 0;
    const real = globalThis.fetch;
    globalThis.fetch = async (...a) => (fetches++, real(...a));
    const sends0 = st.sent.length;
    await dispatch(c.e, { limit: 15, now: T0 });
    const sends = st.sent.length - sends0;
    assert.equal(fetches + sends, 15);
    assert.ok(c.count.n + fetches + sends <= 45, `limit 15 used ${c.count.n + fetches + sends}`);
    s.sql("UPDATE deliveries SET state='pending', due=0");
    s.event("file.deleted");
    c = counted(s.e);
    fetches = 0;
    const before = st.sent.length;
    await dispatch(c.e, { limit: 3, now: T0 + 1 });
    assert.ok(c.count.n + fetches + (st.sent.length - before) <= 20, `limit 3 used ${c.count.n + fetches + st.sent.length - before}`);
  }));

test("schedule publishes expiring and expired once, and again when expires changes", () =>
  withEnv(null, async (s) => {
    const now = T0;
    s.sql("UPDATE collections SET expires=? WHERE id='c1'", now + 3600e3);
    s.sql("UPDATE collections SET expires=? WHERE id='c2'", now - 3600e3);
    s.sql("INSERT INTO collections(id,token,name,created,expires) VALUES ('c3','t3','Far',0,?),('c4','t4','Old',0,?)", now + 3 * 86400e3, now - 3 * 86400e3);
    await schedule(s.e, now);
    await schedule(s.e, now + 1000);
    const evs = s.all("SELECT type,collection,actor,data,dedupe,workspace FROM events ORDER BY type");
    assert.equal(evs.length, 2);
    assert.deepEqual(evs.map((x) => [x.type, x.collection, x.workspace, x.actor]), [
      ["collection.expired", "c2", "w2", "system"],
      ["collection.expiring", "c1", "default", "system"],
    ]);
    assert.equal(JSON.parse(evs[1].data).expires, now + 3600e3);
    assert.equal(evs[1].dedupe, `collection.expiring:c1:${now + 3600e3}`);
    s.sql("UPDATE collections SET expires=? WHERE id='c1'", now + 7200e3);
    await schedule(s.e, now + 2000);
    assert.equal(s.get("SELECT count(*) c FROM events WHERE type='collection.expiring'").c, 2);
  }));

test("schedule's LIMIT does not starve collections behind already published ones", () =>
  withEnv(null, async (s) => {
    for (let i = 0; i < 130; i++)
      s.sql("INSERT INTO collections(id,token,name,created,expires) VALUES (?,?,?,0,?)", "k" + i, "kt" + i, "K", T0 + 1000 + i);
    await schedule(s.e, T0);
    assert.equal(s.get("SELECT count(*) c FROM events").c, 100);
    await schedule(s.e, T0);
    assert.equal(s.get("SELECT count(*) c FROM events").c, 130);
  }));

test("purge is bounded and only removes old dispatched events and finished deliveries", () =>
  withEnv(null, async (s) => {
    const old = T0 - 31 * 86400e3;
    for (let i = 0; i < 1100; i++)
      s.sql("INSERT INTO events(id,workspace,type,actor,dispatched,created) VALUES (?,'default','file.deleted','api',1,?)", "o" + i, old);
    s.sql("INSERT INTO events(id,workspace,type,actor,dispatched,created) VALUES ('undisp','default','file.deleted','api',0,?),('new','default','file.deleted','api',1,?)", old, T0);
    for (let i = 0; i < 1100; i++)
      s.sql("INSERT INTO deliveries(id,workspace,event,type,kind,audience,target,state,due,created) VALUES (?,'default','e','t','webhook','webhook','h','done',0,?)", "d" + i, old);
    for (const [id, state] of [["p", "pending"], ["s", "sending"], ["f", "failed"]])
      s.sql("INSERT INTO deliveries(id,workspace,event,type,kind,audience,target,state,due,created) VALUES (?,'default','e','t','webhook','webhook','h',?,0,?)", id, state, old);
    await purge(s.e, T0);
    assert.equal(s.get("SELECT count(*) c FROM events").c, 102);
    assert.equal(s.get("SELECT count(*) c FROM deliveries").c, 103);
    await purge(s.e, T0);
    assert.equal(s.get("SELECT count(*) c FROM events").c, 2);
    assert.deepEqual(s.all("SELECT id FROM deliveries ORDER BY id").map((r) => r.id), ["p", "s"]);
  }));

test("done rows lose their stored links", () =>
  withEnv(null, async (s, st) => {
    s.event("file.requested");
    s.sql("DELETE FROM deliveries");
    s.sql("INSERT INTO deliveries(id,workspace,event,type,collection,kind,audience,target,payload,due,created) VALUES ('d1','default','evt_1','file.requested','c1','email','request','c@y.com','{\"link\":\"https://x/s/T\"}',0,0)");
    await dispatch(s.e, { limit: 3, now: T0 });
    assert.equal(s.get("SELECT state,payload,error,lease FROM deliveries WHERE id='d1'").payload, "{}");
    assert.equal(s.get("SELECT state s FROM deliveries WHERE id='d1'").s, "done");
  }));
