import test from "node:test";
import assert from "node:assert/strict";
import { sendMail, smtpPort, dotStuff, buildMime } from "../src/smtp.js";

const enc = new TextEncoder();
const dec = new TextDecoder();

// Scripted fake SMTP server speaking over a socket made of web streams.
function fake(o = {}) {
  const s = {
    log: [],
    data: "",
    tls: false,
    sockets: [],
    caps: o.caps ?? ["STARTTLS", "AUTH PLAIN LOGIN"],
    replies: o.replies ?? {},
  };
  let inData = false;
  let input = "";
  const out = (text) => {
    if (o.silent) return;
    const c = s.current;
    for (const part of o.bytewise
      ? [...enc.encode(text)].map((b) => new Uint8Array([b]))
      : [enc.encode(text)])
      c.ctrl.enqueue(part);
  };
  const ehlo = () =>
    "250-mail.test\r\n" +
    s.caps
      .map((x, i) => `250${i === s.caps.length - 1 ? " " : "-"}${x}`)
      .join("\r\n") +
    "\r\n";
  const handle = (line) => {
    s.log.push({ line, tls: s.tls });
    const key = Object.keys(s.replies).find((k) => line.startsWith(k));
    if (key) return out(s.replies[key]);
    if (line.startsWith("EHLO"))
      out(s.caps.length ? ehlo() : "250 mail.test\r\n");
    else if (line === "STARTTLS")
      out("220 Go ahead" + (o.inject ? "\r\n" + o.inject : "\r\n"));
    else if (line.startsWith("AUTH PLAIN")) out("235 ok\r\n");
    else if (line === "AUTH LOGIN") out("334 VXNlcm5hbWU6\r\n");
    else if (s.loginStep === 1)
      ((s.loginStep = 2), out("334 UGFzc3dvcmQ6\r\n"));
    else if (s.loginStep === 2) ((s.loginStep = 0), out("235 ok\r\n"));
    else if (line === "DATA") ((inData = true), out("354 go\r\n"));
    else if (line === "QUIT") out("221 bye\r\n");
    else out("250 ok\r\n");
    if (line === "AUTH LOGIN") s.loginStep = 1;
  };
  const make = () => {
    const sock = { ctrl: null, locked: false };
    sock.readable = new ReadableStream({ start: (c) => (sock.ctrl = c) });
    sock.writable = new WritableStream({
      write(chunk) {
        input += dec.decode(chunk);
        if (inData) {
          const end = input.indexOf("\r\n.\r\n");
          if (end < 0) return;
          s.data = input.slice(0, end + 2);
          input = input.slice(end + 5);
          inData = false;
          return out(s.replies["."] ?? "250 queued\r\n");
        }
        let i;
        while (!inData && (i = input.indexOf("\r\n")) >= 0) {
          const line = input.slice(0, i);
          input = input.slice(i + 2);
          handle(line);
        }
      },
    });
    sock.opened = Promise.resolve();
    sock.closed = new Promise(() => {});
    sock.close = async () => (sock.isClosed = true);
    sock.startTls = () => {
      if (sock.readable.locked || sock.writable.locked)
        throw Error("streams are locked");
      s.tls = true;
      s.current = make();
      return s.current;
    };
    s.sockets.push(sock);
    return sock;
  };
  s.connect = (addr, opts) => {
    s.addr = addr;
    s.opts = opts;
    s.current = make();
    s.tls = opts.secureTransport === "on";
    if (o.refuse) {
      s.current.opened = Promise.reject(Error("connection refused"));
      return s.current;
    }
    out("220 mail.test ESMTP\r\n");
    return s.current;
  };
  return s;
}

const config = {
  host: "mail.test",
  port: 587,
  username: "me@example.com",
  password: "s3cret-pass",
  from_name: "Acme",
  from_email: "hello@acme.test",
  reply_to: null,
};
const message = {
  to: "client@x.test",
  subject: "Hi",
  text: "Plain body",
  html: "<p>Hi</p>",
};
const run = (s, c = {}, m = {}, opts = {}) =>
  sendMail(
    { ...config, ...c },
    { ...message, ...m },
    { connect: s.connect, ...opts },
  );
const b64 = (t) => Buffer.from(t).toString("base64");

function parse(data) {
  const [head, ...rest] = data.split("\r\n\r\n");
  const unfolded = head.replace(/\r\n[ \t]/g, " ");
  const headers = Object.fromEntries(
    unfolded
      .split("\r\n")
      .map((l) => [
        l.slice(0, l.indexOf(":")),
        l.slice(l.indexOf(":") + 1).trim(),
      ]),
  );
  const parts = [
    ...rest
      .join("\r\n\r\n")
      .matchAll(
        /Content-Type: ([^;]+); charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n([\s\S]*?)--=_/g,
      ),
  ].map((m) => ({
    type: m[1],
    body: Buffer.from(m[2].replace(/\s/g, ""), "base64").toString("utf8"),
    lines: m[2].split("\r\n").filter(Boolean),
  }));
  return { headers, parts, raw: head };
}
const words = (v) =>
  v.replace(/=\?UTF-8\?B\?([^?]*)\?=\s*/g, (_, x) =>
    Buffer.from(x, "base64").toString("utf8"),
  );

test("implicit TLS on 465", async () => {
  const s = fake();
  await run(s, { port: 465 });
  assert.equal(s.opts.secureTransport, "on");
  assert.equal(s.opts.allowHalfOpen, false);
  assert.ok(!s.log.some((x) => x.line === "STARTTLS"));
  assert.deepEqual(
    s.log.map((x) => x.line.split(" ")[0]).filter((x) => x !== "QUIT"),
    ["EHLO", "AUTH", "MAIL", "RCPT", "DATA"],
  );
  assert.equal(
    s.log.find((x) => x.line.startsWith("EHLO")).line,
    "EHLO acme.test",
  );
  assert.ok(s.sockets.every((x) => x.isClosed));
});

test("STARTTLS upgrades before AUTH and re-sends EHLO", async () => {
  const s = fake();
  await run(s);
  assert.equal(s.opts.secureTransport, "starttls");
  const names = s.log.map((x) => x.line.split(" ")[0]);
  assert.deepEqual(names.slice(0, 5), [
    "EHLO",
    "STARTTLS",
    "EHLO",
    "AUTH",
    "MAIL",
  ]);
  assert.equal(s.log.find((x) => x.line.startsWith("AUTH")).tls, true);
  assert.equal(s.log.find((x) => x.line === "STARTTLS").tls, false);
  assert.equal(
    s.log.find((x) => x.line.startsWith("AUTH")).line,
    "AUTH PLAIN " + b64("\0me@example.com\0s3cret-pass"),
  );
  assert.ok(s.log.find((x) => x.line === "QUIT"));
});

test("a server without STARTTLS never sees AUTH", async () => {
  const s = fake({ caps: ["AUTH PLAIN"] });
  await assert.rejects(run(s), /does not support STARTTLS/);
  assert.ok(!s.log.some((x) => x.line.startsWith("AUTH")));
  assert.ok(s.sockets.every((x) => x.isClosed));
});

test("bytes injected before the TLS upgrade are rejected", async () => {
  const s = fake({ inject: "250 injected\r\n" });
  await assert.rejects(run(s), /unexpected data/);
  assert.ok(!s.log.some((x) => x.line.startsWith("AUTH")));
});

test("falls back to AUTH LOGIN", async () => {
  const s = fake({ caps: ["STARTTLS", "AUTH LOGIN"] });
  await run(s);
  const lines = s.log.map((x) => x.line);
  const i = lines.indexOf("AUTH LOGIN");
  assert.equal(lines[i + 1], b64("me@example.com"));
  assert.equal(lines[i + 2], b64("s3cret-pass"));
});

test("no supported login method is a clear error", async () => {
  const s = fake({ caps: ["STARTTLS", "AUTH XOAUTH2"] });
  await assert.rejects(run(s), /does not offer a supported login method/);
});

test("535 is a permanent login error", async () => {
  const s = fake({
    replies: { "AUTH PLAIN": "535 5.7.8 Authentication failed\r\n" },
  });
  await assert.rejects(run(s), (e) => {
    assert.match(
      e.message,
      /^The mail server rejected the username or password \(535 5\.7\.8 Authentication failed\)$/,
    );
    assert.equal(e.permanent, true);
    return true;
  });
});

test("RCPT 550 is permanent, 450 is not", async () => {
  await assert.rejects(
    run(fake({ replies: { RCPT: "550 no such user\r\n" } })),
    (e) => e.permanent === true && /550 no such user/.test(e.message),
  );
  await assert.rejects(
    run(fake({ replies: { RCPT: "450 try later\r\n" } })),
    (e) => e.permanent === false && /450/.test(e.message),
  );
});

test("times out, closes the socket and leaves nothing running", async () => {
  const s = fake({ silent: true });
  const t = Date.now();
  await assert.rejects(
    run(s, {}, {}, { timeout: 60 }),
    /did not respond in time/,
  );
  assert.ok(Date.now() - t < 1000);
  assert.ok(s.sockets.every((x) => x.isClosed));
});

test("connection failures mention host:port", async () => {
  const s = fake({ refuse: true });
  await assert.rejects(
    run(s),
    /Could not connect to mail\.test:587 \(connection refused\)/,
  );
});

test("byte-by-byte multi-line replies", async () => {
  const s = fake({ bytewise: true });
  await run(s);
  assert.ok(s.data.includes("Subject: Hi"));
});

test("several replies in one chunk are not lost", async () => {
  const s = fake();
  await run(s, { port: 465 });
  assert.ok(s.data);
});

test("a server echoing credentials is scrubbed", async () => {
  const echo = b64("\0me@example.com\0s3cret-pass");
  const s = fake({
    replies: {
      "AUTH PLAIN": `535 bad ${echo} and s3cret-pass and ${b64("s3cret-pass")}\r\n`,
    },
  });
  await assert.rejects(run(s), (e) => {
    assert.ok(!e.message.includes("s3cret-pass"));
    assert.ok(!e.message.includes(echo));
    assert.ok(!e.message.includes(b64("s3cret-pass")));
    return true;
  });
});

test("long replies are capped and control characters removed", async () => {
  const s = fake({
    replies: { RCPT: "550 " + "x".repeat(5000) + "\x07\x1b[31m\r\n" },
  });
  await assert.rejects(
    run(s),
    (e) => e.message.length < 300 && !/[\x00-\x1f]/.test(e.message),
  );
});

test("oversized replies are refused", async () => {
  const s = fake({ replies: { RCPT: "550-" + "y".repeat(70000) + "\r\n" } });
  await assert.rejects(run(s), /too large/);
});

test("CR, LF and NUL are rejected before connecting", async () => {
  for (const [c, m] of [
    [{ from_name: "A\r\nBcc: x@y.z" }, {}],
    [{}, { subject: "Hi\nBcc: x@y.z" }],
    [{}, { to: "a@b.test\r\nRCPT TO:<c@d.test>" }],
    [{ host: "mail.test\r\nQUIT" }, {}],
    [{ from_email: "a@b.test\0" }, {}],
    [{ reply_to: "a@b.test\r\nX: y" }, {}],
  ]) {
    const s = fake();
    await assert.rejects(run(s, c, m));
    assert.equal(s.log.length, 0);
    assert.equal(s.addr, undefined);
  }
});

test("dot-stuffing", async () => {
  assert.equal(dotStuff("a\r\n.b\r\n..c\r\n"), "a\r\n..b\r\n...c\r\n");
  assert.equal(dotStuff(".x"), "..x");
});

test("non-ASCII names and subjects decode back exactly, emoji never split", async () => {
  const subject = "Ünïcödé 😀".repeat(8) + " done 👩‍👩‍👧‍👦";
  const s = fake();
  await run(s, { from_name: 'Zoë "Z" \\ Café 😀' }, { subject });
  const { headers } = parse(s.data);
  assert.equal(words(headers.Subject), subject);
  assert.match(headers.From, /<hello@acme\.test>$/);
  assert.equal(
    words(headers.From.replace(/ <hello@acme\.test>$/, "")),
    'Zoë "Z" \\ Café 😀',
  );
  const raw = parse(s.data).raw;
  for (const w of raw.match(/=\?UTF-8\?B\?[^?]*\?=/g)) {
    assert.ok(w.length <= 75);
    assert.ok(
      !Buffer.from(w.slice(10, -2), "base64")
        .toString("utf8")
        .includes("\ufffd"),
    );
  }
  for (const l of raw.split("\r\n")) assert.ok(l.length <= 78, l);
});

test("ASCII names are quoted and escaped", async () => {
  const s = fake();
  await run(s, { from_name: 'A "Q" \\ B' });
  assert.equal(
    parse(s.data).headers.From,
    '"A \\"Q\\" \\\\ B" <hello@acme.test>',
  );
});

test("message structure", async () => {
  const s = fake();
  await run(
    s,
    { reply_to: "reply@acme.test" },
    { text: "Zażółć 😀 text", html: "<p>é</p>" },
    { now: Date.UTC(2026, 0, 2, 3, 4, 5) },
  );
  const { headers, parts } = parse(s.data);
  assert.equal(headers.Date, "Fri, 02 Jan 2026 03:04:05 +0000");
  assert.match(headers["Message-ID"], /^<[0-9a-f]{24}@acme\.test>$/);
  assert.equal(headers["MIME-Version"], "1.0");
  assert.equal(headers["Auto-Submitted"], "auto-generated");
  assert.equal(headers["Reply-To"], "reply@acme.test");
  assert.equal(headers.To, "client@x.test");
  assert.match(headers["Content-Type"], /^multipart\/alternative; boundary=/);
  assert.deepEqual(
    parts.map((p) => [p.type, p.body]),
    [
      ["text/plain", "Zażółć 😀 text"],
      ["text/html", "<p>é</p>"],
    ],
  );
  assert.ok(!/(^|[^\r])\n/.test(s.data));
});

test("long bodies are wrapped at 76 characters and dots survive", async () => {
  const s = fake();
  await run(s, {}, { text: ("." + "a".repeat(200) + "\n").repeat(30) });
  const p = parse(s.data).parts[0];
  assert.ok(p.lines.every((l) => l.length <= 76));
  assert.ok(p.body.startsWith(".aaa"));
});

test("smtpPort", () => {
  assert.equal(smtpPort(587), 587);
  assert.equal(smtpPort("465"), 465);
  for (const bad of [25, 0, 70000, 1.5, "x", null])
    assert.throws(
      () => smtpPort(bad),
      (e) => e.status === 400,
    );
  assert.throws(() => smtpPort(25), /Cloudflare blocks/);
});

test("the logo is sent inside the message, only when the HTML uses it", () => {
  const config = { from_email: "a@b.co", from_name: "A" };
  const make = (html) =>
    buildMime(config, { to: "x@y.co", subject: "s", text: "t", html }, 0);
  assert.ok(!make("<p>x</p>").includes("image/png"));
  const mime = make('<img src="cid:logo@folvio">');
  const outer = mime.match(/multipart\/alternative; boundary="([^"]+)"/)[1];
  const inner = mime.match(/multipart\/related;[^\r]*boundary="([^"]+)"/)[1];
  const parts = mime.split(`--${inner}`);
  assert.equal(parts.length, 4);
  assert.match(parts[1], /Content-Type: text\/html/);
  assert.match(parts[2], /Content-ID: <logo@folvio>/);
  const png = Buffer.from(parts[2].split("\r\n\r\n")[1], "base64");
  assert.equal(png.subarray(1, 4).toString(), "PNG");
  assert.ok(parts[3].endsWith(`--${outer}--\r\n`));
  assert.ok(mime.split("\r\n").every((l) => l.length <= 100));
});
