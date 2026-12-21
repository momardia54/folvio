import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, finish } from "./support.js";
const types = async (all, w = "default") =>
  (await all("SELECT type FROM events WHERE workspace=? ORDER BY seq", w)).map((x) => x.type);
async function open(t) {
  const s = await setup(t);
  const c = (await s.req("collections", "POST", { name: "Acme", max_file: 50, quota: 60 })).data;
  return { ...s, c, base: "collections/" + c.id, share: "share/" + c.token };
}
test("each action publishes exactly one event with safe data", async (t) => {
  const { req, all, mf, c, base, share } = await open(t);
  const f = (await req(base + "/folders", "POST", { name: "Inbox" })).data;
  await req(base + "/folders/" + f.id, "PATCH", { name: "Inbox2" });
  await req(base + "/folders/" + f.id, "PATCH", { name: "Inbox2" }); // no change, no event
  const link = (await req(base + "/links", "POST", { folder: f.id })).data;
  const open1 = await req(share + "/open", "POST", {}, "");
  assert.equal(open1.status, 200);
  await req(share + "/open", "POST", {}, open1.cookie);
  const init = await req(base + "/uploads", "POST", { name: "a.txt", size: 5, folder: f.id });
  const [done] = await finish(mf, req, base, init.data.id);
  assert.equal(done.status, 200);
  await req(base + "/files/" + init.data.id, "PATCH", { name: "b.txt" });
  await req(base + "/files/" + init.data.id, "DELETE");
  await req(base + "/links/" + link.token, "DELETE");
  await req(base + "/links/" + link.token, "DELETE");
  await req(base + "/folders/" + f.id, "DELETE");
  await req(base, "PATCH", { name: "Acme 2", password: "secret" });
  await req(base, "PATCH", { name: "Acme 2" });
  assert.deepEqual(await types(all), [
    "collection.created", "folder.created", "folder.updated", "link.created", "link.opened",
    "file.uploaded", "file.updated", "file.deleted", "link.revoked", "folder.deleted",
    "collection.updated",
  ]);
  const ev = await all("SELECT * FROM events ORDER BY seq");
  const by = (x) => JSON.parse(ev.find((y) => y.type === x).data);
  assert.deepEqual(by("collection.updated"), { changed: ["name", "password"] });
  assert.deepEqual(by("folder.updated").previous, { name: "Inbox", parent: null });
  assert.deepEqual(by("file.uploaded").file, { id: init.data.id, name: "a.txt", size: 5, folder: f.id });
  assert.deepEqual(by("file.updated").previous, { name: "a.txt", folder: f.id });
  assert.deepEqual(by("link.opened"), { folder: null });
  const blob = JSON.stringify(ev);
  for (const secret of [c.token, link.token, "secret", "uploads/" + c.id])
    assert.ok(!blob.includes(secret), secret);
  assert.ok(ev.every((x) => x.actor === (x.type === "link.opened" ? "recipient" : "admin")));
});
test("stale revisions and repeated completes publish nothing extra", async (t) => {
  const { req, all, mf, base } = await open(t);
  const racing = await Promise.all(
    Array.from({ length: 4 }, (_, i) => req(base + "/folders", "POST", { name: "r" + i })),
  );
  const made = racing.filter((x) => x.status === 201).length;
  assert.equal((await all("SELECT count(*) n FROM folders"))[0].n, made);
  assert.equal((await all("SELECT count(*) n FROM events WHERE type='folder.created'"))[0].n, made);
  const init = await req(base + "/uploads", "POST", { name: "a", size: 5 });
  const results = await finish(mf, req, base, init.data.id, undefined, 5);
  assert.ok(results.some((x) => x.status === 200));
  const row = await mf.DB.prepare("SELECT * FROM uploads WHERE id=?").bind(init.data.id).first();
  const again = await req(base + "/uploads/" + init.data.id + "/complete", "POST", {
    parts: [{ partNumber: 1, etag: "etag-1" }],
  });
  assert.equal(again.status, 200);
  assert.equal(row.state, "complete");
  assert.equal((await all("SELECT * FROM events WHERE type='file.uploaded'")).length, 1);
});
test("quota.reached is published once per day", async (t) => {
  const { req, all, base } = await open(t);
  for (let i = 0; i < 3; i++) {
    const r = await req(base + "/uploads", "POST", { name: "big", size: 50 });
    if (i) assert.equal(r.status, 409);
  }
  await req(base + "/uploads", "POST", { name: "big", size: 50 });
  const q = await all("SELECT data FROM events WHERE type='quota.reached'");
  assert.equal(q.length, 1);
  assert.deepEqual(JSON.parse(q[0].data), { requested: 50 });
});
test("event cursor paging and filters", async (t) => {
  const { req, base, c } = await open(t);
  for (let i = 0; i < 5; i++) await req(base + "/folders", "POST", { name: "f" + i });
  const first = await req("workspaces/default/events?limit=3");
  assert.equal(first.data.events.length, 3);
  assert.equal(first.data.events[0].type, "collection.created");
  assert.equal(first.data.events[0].collection.id, c.id);
  const second = await req("workspaces/default/events?limit=100&after=" + first.data.next);
  assert.equal(second.data.events.length, 3);
  assert.ok(second.data.events[0].seq > first.data.next);
  const end = await req("workspaces/default/events?after=" + second.data.next);
  assert.deepEqual(end.data, { events: [], next: second.data.next });
  const newest = await req("workspaces/default/events?order=desc&limit=2");
  assert.ok(newest.data.events[0].seq > newest.data.events[1].seq);
  const typed = await req("workspaces/default/events?type=folder.created");
  assert.equal(typed.data.events.length, 5);
  assert.equal((await req("workspaces/default/events?limit=0")).status, 400);
});
test("file requests queue one delivery per client without leaking payload", async (t) => {
  const { req, all, base, c } = await open(t);
  assert.equal((await req(base + "/requests", "POST", {})).status, 400);
  await req(base, "PATCH", { clients: ["a@x.com", "b@x.com", "A@x.com"] });
  assert.equal((await req(base + "/requests", "POST", {})).status, 409);
  await req("workspaces/default/smtp", "PUT", {
    host: "smtp.example.com", port: 587, username: "u", password: "p",
    from_name: "Me", from_email: "me@example.com",
  });
  const f = (await req(base + "/folders", "POST", { name: "Docs" })).data;
  const sent = await req(base + "/requests", "POST", { folder: f.id, message: "hi" });
  assert.equal(sent.status, 201);
  assert.deepEqual(sent.data, { queued: 2 });
  await req(base + "/requests", "POST", { folder: f.id });
  const d = await all("SELECT * FROM deliveries WHERE audience='request'");
  assert.equal(d.length, 4);
  assert.equal((await all("SELECT token FROM folder_links")).length, 1);
  assert.match(JSON.parse(d[0].payload).link, /^https:\/\/test\.example\/s\//);
  const ev = await all("SELECT data FROM events WHERE type='file.requested'");
  assert.equal(ev.length, 2);
  assert.deepEqual(JSON.parse(ev[0].data), { folder: f.id, recipients: 2 });
  assert.ok(!JSON.stringify(ev).includes("x.com"));
  const list = await req("workspaces/default/deliveries");
  assert.equal(list.data.deliveries.length, 4);
  assert.ok(list.data.deliveries.every((x) => !("payload" in x)));
  await req(base, "PATCH", { upload: false });
  assert.equal((await req(base + "/requests", "POST", {})).status, 400);
  assert.equal((await req(base + "/requests", "POST", { folder: "nope" })).status, 404);
  const share = await req("share/" + c.token + "/requests", "POST", {}, "");
  assert.equal(share.status, 403);
});
test("retry resets failed deliveries only", async (t) => {
  const { req, all, mf } = await open(t);
  const row = (id, state) => mf.DB.prepare("INSERT INTO deliveries(id,workspace,event,type,kind,audience,target,state,attempts,due,error,created) VALUES (?,'default','e','file.uploaded','email','team','a@x.com',?,5,1,'boom',?)").bind(id, state, 10).run();
  await row("d1", "failed");
  await row("d2", "done");
  assert.equal((await req("workspaces/default/deliveries/d2/retry", "POST", {})).status, 409);
  assert.equal((await req("workspaces/default/deliveries/zz/retry", "POST", {})).status, 404);
  assert.equal((await req("workspaces/default/deliveries/d1/retry", "POST", {})).status, 200);
  const d = (await all("SELECT * FROM deliveries WHERE id='d1'"))[0];
  assert.deepEqual([d.state, d.attempts, d.error], ["pending", 0, null]);
  const page = await req("workspaces/default/deliveries?state=done");
  assert.equal(page.data.deliveries.length, 1);
  assert.equal(page.data.next, null);
});
