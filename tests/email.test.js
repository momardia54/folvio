import test from "node:test";
import assert from "node:assert/strict";
import { renderEvent, renderRequest, renderTest } from "../src/email.js";
import { EVENTS } from "../src/events.js";

const base = {
  workspace: "Acme",
  collection: "Tax 2026",
  link: "https://app.test/s/abc",
};
const team = (type, extra = {}) =>
  renderEvent({ type, audience: "team", ...base, ...extra });

test("every event type renders for the team", () => {
  for (const type of Object.keys(EVENTS)) {
    const m = team(type, {
      count: 2,
      names: ["a.pdf", "b.pdf"],
      data: {
        file: { id: "1", name: "x.pdf", size: 1, folder: "F" },
        folder: { id: "1", name: "Invoices" },
        changed: ["name"],
      },
    });
    assert.ok(m.subject && m.text && m.html, type);
    assert.ok(!/[\r\n]/.test(m.subject));
    assert.ok(m.html.includes("Sent by Acme via Folvio"));
    assert.ok(m.html.includes('href="https://app.test/s/abc"'));
    assert.ok(!/<script|<img|<link|@import/i.test(m.html));
  }
});

test("file.uploaded counts and lists names, up to 20", () => {
  const one = team("file.uploaded", { count: 1, names: ["a.pdf"] });
  assert.match(one.text, /A file was uploaded/);
  assert.ok(one.text.includes("a.pdf"));
  const names = Array.from({ length: 20 }, (_, i) => `f${i}.pdf`);
  const many = team("file.uploaded", { count: 45, names });
  assert.match(many.text, /45 files were uploaded/);
  assert.match(many.text, /and 25 more/);
  assert.ok(many.text.includes("f19.pdf"));
  assert.match(many.subject, /45 new files/);
});

test("client emails never show file names", () => {
  const m = renderEvent({
    type: "file.uploaded",
    audience: "client",
    ...base,
    count: 3,
    names: ["secret-passport.pdf"],
  });
  assert.match(m.text, /We received 3 files in “Tax 2026”/);
  assert.ok(
    !m.text.includes("secret-passport") && !m.html.includes("secret-passport"),
  );
  const e = renderEvent({
    type: "collection.expiring",
    audience: "client",
    ...base,
  });
  assert.match(e.text, /24 hours/);
});

test("client emails throw for other types", () => {
  for (const type of [
    "file.deleted",
    "quota.reached",
    "link.opened",
    "collection.expired",
  ])
    assert.throws(() => renderEvent({ type, audience: "client", ...base }));
  assert.throws(() => renderEvent({ type: "nope", audience: "team", ...base }));
});

test("hostile values are escaped in HTML", () => {
  const evil = "<img src=x onerror=alert(1)>\"'&";
  const m = renderEvent({
    type: "file.uploaded",
    audience: "team",
    workspace: evil,
    collection: evil,
    link: 'https://a.test/?q="><script>',
    count: 1,
    names: [evil],
  });
  assert.ok(!m.html.includes("<img src=x"));
  assert.ok(!m.html.includes("<script"));
  assert.ok(m.html.includes("&lt;img src=x onerror=alert(1)&gt;"));
  const r = renderRequest({
    ...base,
    workspace: evil,
    folder: evil,
    message: evil,
  });
  assert.ok(!r.html.includes("<img"));
});

test("only http(s) links are rendered", () => {
  for (const link of [
    "javascript:alert(1)",
    "data:text/html,x",
    "  ",
    "not a url",
    null,
  ]) {
    const m = team("collection.expired", { link });
    assert.ok(!m.html.includes("href="), String(link));
    assert.ok(!m.text.includes("javascript:"));
  }
});

test("subjects lose control characters and are capped", () => {
  const m = renderEvent({
    type: "collection.created",
    audience: "team",
    workspace: "A\r\nBcc: x@y.z",
    collection: "x".repeat(400),
    link: null,
  });
  assert.ok(!/[\r\n]/.test(m.subject));
  assert.ok(m.subject.length <= 150);
});

test("request email", () => {
  const m = renderRequest({
    ...base,
    folder: "Invoices",
    message: "Hello\nPlease send <b>them</b>",
  });
  assert.match(m.html, /Upload files/);
  assert.match(m.html, /Hello<br>Please send &lt;b&gt;them&lt;\/b&gt;/);
  assert.ok(m.text.includes("https://app.test/s/abc"));
  assert.match(m.text, /Acme/);
  assert.match(m.text, /Tax 2026/);
  assert.match(m.text, /Invoices/);
  assert.match(m.text, /password is needed.*separately/);
  assert.match(m.text, /> Hello\n> Please send/);
  assert.match(
    renderRequest({ ...base, folder: null }).text,
    /^Acme is asking for files/,
  );
});

test("test email", () => {
  const m = renderTest({ workspace: "Acme" });
  assert.match(m.subject, /Test/);
  assert.match(m.html, /Sent by Acme via Folvio/);
});
