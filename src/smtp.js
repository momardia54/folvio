import { fail } from "./security.js";
import { LOGO_CID, LOGO_PNG } from "./logo.js";

const encoder = new TextEncoder();
const MAX_REPLY = 64 * 1024;
const unsafe = /[\r\n\0]/;

export function smtpPort(port) {
  const n =
    typeof port === "string" && /^\d+$/.test(port) ? Number(port) : port;
  if (!Number.isInteger(n) || n < 1 || n > 65535)
    fail(400, "Enter a port number between 1 and 65535.");
  if (n === 25)
    fail(
      400,
      "Port 25 cannot be used because Cloudflare blocks it. Use port 465 (TLS) or 587 (STARTTLS) instead.",
    );
  return n;
}

const base64 = (bytes) => {
  let out = "";
  for (let i = 0; i < bytes.length; i += 0x8000)
    out += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(out);
};
const b64 = (text) => base64(encoder.encode(text));
const wrap = (text) => text.replace(/.{1,76}/g, "$&\r\n");
const hexId = (n) =>
  [...crypto.getRandomValues(new Uint8Array(n))]
    .map((x) => x.toString(16).padStart(2, "0"))
    .join("");

function clean(text, max = 200) {
  const out = String(text ?? "")
    .replace(/[\x00-\x1f\x7f-\x9f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return out.length > max ? out.slice(0, max - 1) + "…" : out;
}

function fault(message, extra = {}) {
  return Object.assign(new Error(message), extra);
}

// Splits text into chunks of at most `bytes` UTF-8 bytes without cutting a code point.
function chunks(text, bytes) {
  const out = [];
  let current = "";
  let size = 0;
  for (const char of text) {
    const n = encoder.encode(char).length;
    if (size + n > bytes) {
      out.push(current);
      current = "";
      size = 0;
    }
    current += char;
    size += n;
  }
  if (current) out.push(current);
  return out;
}

// RFC 2047 encoded-words, each at most 75 characters, joined with header folding.
export function encodeWords(text) {
  return chunks(text, 45)
    .map((part) => `=?UTF-8?B?${b64(part)}?=`)
    .join("\r\n ");
}

const plain = (text) => /^[\x20-\x7e]*$/.test(text);

function checkAddress(value, label) {
  if (
    typeof value !== "string" ||
    !/^[^\s<>@"\\\x00-\x1f\x7f-\uffff]+@[^\s<>@"\\\x00-\x1f\x7f-\uffff]+$/.test(
      value,
    )
  )
    throw fault(`The ${label} is not a valid email address.`);
  return value;
}

function checkText(value, label) {
  if (typeof value !== "string" || unsafe.test(value))
    throw fault(`The ${label} contains a line break or invalid character.`);
  return value;
}

export function buildMime(config, message, now = Date.now()) {
  const domain = config.from_email.slice(
    config.from_email.lastIndexOf("@") + 1,
  );
  const name = config.from_name || "";
  const from = name
    ? plain(name)
      ? `"${name.replace(/["\\]/g, "\\$&")}" <${config.from_email}>`
      : `\r\n ${encodeWords(name)}\r\n <${config.from_email}>`
    : config.from_email;
  const subject =
    plain(message.subject) && message.subject.length <= 70
      ? message.subject
      : "\r\n " + encodeWords(message.subject);
  const boundary = "=_fv_" + hexId(12);
  const date = new Date(now).toUTCString().replace("GMT", "+0000");
  const part = (type, body, edge = boundary) =>
    `--${edge}\r\nContent-Type: ${type}; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrap(b64(body))}`;
  // Mail apps block SVG and remote images, so the logo travels with the message.
  const related = "=_fr_" + hexId(12);
  const html = message.html.includes("cid:" + LOGO_CID)
    ? `--${boundary}\r\nContent-Type: multipart/related; type="text/html"; boundary="${related}"\r\n\r\n` +
      part("text/html", message.html, related) +
      `--${related}\r\nContent-Type: image/png; name="folvio.png"\r\nContent-Transfer-Encoding: base64\r\nContent-ID: <${LOGO_CID}>\r\nContent-Disposition: inline; filename="folvio.png"\r\n\r\n${wrap(LOGO_PNG)}--${related}--\r\n`
    : part("text/html", message.html);
  return (
    [
      `From: ${from}`,
      `To: ${message.to}`,
      config.reply_to ? `Reply-To: ${config.reply_to}` : null,
      `Subject: ${subject}`,
      `Date: ${date}`,
      `Message-ID: <${hexId(12)}@${domain}>`,
      "MIME-Version: 1.0",
      "Auto-Submitted: auto-generated",
      `Content-Type: multipart/alternative; boundary="${boundary}"`,
    ]
      .filter(Boolean)
      .join("\r\n") +
    "\r\n\r\n" +
    part("text/plain", message.text) +
    html +
    `--${boundary}--\r\n`
  );
}

export const dotStuff = (data) =>
  data.replace(/\r?\n/g, "\r\n").replace(/(^|\r\n)\./g, "$1..");

// One TCP connection (or its TLS-upgraded successor) with a strict reply parser.
class Wire {
  constructor(socket) {
    this.socket = socket;
    this.reader = socket.readable.getReader();
    this.writer = socket.writable.getWriter();
    this.decoder = new TextDecoder();
    this.buffer = "";
  }
  parse() {
    const lines = this.buffer.split("\r\n");
    const text = [];
    let used = 0;
    let code = 0;
    for (let i = 0; i < lines.length - 1; i++) {
      const m = /^(\d{3})([ -]|$)(.*)$/.exec(lines[i]);
      if (!m)
        throw fault("The mail server sent a reply that is not valid SMTP.");
      used += lines[i].length + 2;
      code = Number(m[1]);
      text.push(m[3]);
      if (m[2] !== "-") {
        this.buffer = this.buffer.slice(used);
        return { code, lines: text, text: text.join(" ") };
      }
    }
    return null;
  }
  async reply() {
    for (;;) {
      const found = this.parse();
      if (found) return found;
      if (this.buffer.length > MAX_REPLY)
        throw fault("The mail server sent a reply that is too large.");
      const { value, done } = await this.reader.read();
      if (done)
        throw fault("The mail server closed the connection unexpectedly.");
      this.buffer += this.decoder.decode(value, { stream: true });
    }
  }
  send(text) {
    return this.writer.write(encoder.encode(text));
  }
  async command(text) {
    await this.send(text + "\r\n");
    return this.reply();
  }
  release() {
    try {
      this.reader.releaseLock();
    } catch {}
    try {
      this.writer.releaseLock();
    } catch {}
  }
  async dispose() {
    try {
      await this.reader.cancel();
    } catch {}
    this.release();
  }
}

function unexpected(stage, reply, extra = {}) {
  return fault(
    `The mail server did not accept ${stage} (${reply.code} ${clean(reply.text)})`,
    extra,
  );
}

async function session(config, c, options, state) {
  const { host, port } = c;
  const connect =
    options.connect ?? (await import("cloudflare:sockets")).connect;
  const implicit = port === 465;
  const open = async (socket) => {
    state.socket = socket;
    socket.closed?.catch(() => {});
    try {
      await socket.opened;
    } catch (error) {
      throw fault(
        `Could not connect to ${host}:${port} (${clean(error?.message || error, 100)})`,
      );
    }
  };
  let socket;
  try {
    socket = connect(
      { hostname: host, port },
      { secureTransport: implicit ? "on" : "starttls", allowHalfOpen: false },
    );
  } catch (error) {
    throw fault(
      `Could not connect to ${host}:${port} (${clean(error?.message || error, 100)})`,
    );
  }
  await open(socket);
  let wire = (state.wire = new Wire(socket));
  const greeting = await wire.reply();
  if (greeting.code !== 220) throw unexpected("the connection", greeting);
  const ehlo = async () => {
    const r = await wire.command(`EHLO ${c.domain}`);
    if (r.code !== 250) throw unexpected("the greeting (EHLO)", r);
    return r.lines.map((x) => x.toUpperCase());
  };
  let caps = await ehlo();
  if (!implicit) {
    if (!caps.some((x) => x === "STARTTLS"))
      throw fault(
        `The mail server at ${host}:${port} does not support STARTTLS, so Folvio will not send your password. Use port 465 or a server with encryption.`,
        { permanent: true },
      );
    const r = await wire.command("STARTTLS");
    if (r.code !== 220) throw unexpected("encryption (STARTTLS)", r);
    if (wire.buffer.length)
      throw fault(
        "The mail server sent unexpected data while starting encryption.",
      );
    wire.release();
    socket = socket.startTls();
    await open(socket);
    wire = state.wire = new Wire(socket);
    caps = await ehlo();
  }
  const auth = caps.find((x) => /^AUTH[ =]/.test(x));
  const mechanisms = auth ? auth.slice(5).split(/\s+/) : [];
  const rejected = (r) =>
    r.code >= 500
      ? fault(
          `The mail server rejected the username or password (${r.code} ${clean(r.text)})`,
          { permanent: true },
        )
      : unexpected("the login", r);
  if (mechanisms.includes("PLAIN")) {
    const r = await wire.command(
      "AUTH PLAIN " + b64(`\0${config.username}\0${config.password}`),
    );
    if (r.code !== 235) throw rejected(r);
  } else if (mechanisms.includes("LOGIN")) {
    let r = await wire.command("AUTH LOGIN");
    if (r.code !== 334) throw rejected(r);
    r = await wire.command(b64(config.username));
    if (r.code !== 334) throw rejected(r);
    r = await wire.command(b64(config.password));
    if (r.code !== 235) throw rejected(r);
  } else
    throw fault(
      `The mail server at ${host}:${port} does not offer a supported login method (it offered: ${clean(mechanisms.join(", ") || "none", 60)}).`,
      { permanent: true },
    );
  let r = await wire.command(`MAIL FROM:<${config.from_email}>`);
  if (r.code !== 250) throw unexpected("the sender address", r);
  r = await wire.command(`RCPT TO:<${c.to}>`);
  if (r.code !== 250 && r.code !== 251)
    throw unexpected("the recipient address", r, { permanent: r.code >= 500 });
  r = await wire.command("DATA");
  if (r.code !== 354) throw unexpected("the message (DATA)", r);
  await wire.send(
    dotStuff(c.mime) + (c.mime.endsWith("\n") ? "" : "\r\n") + ".\r\n",
  );
  r = await wire.reply();
  if (r.code < 200 || r.code > 299) throw unexpected("the message", r);
  try {
    await wire.send("QUIT\r\n");
  } catch {}
}

export async function sendMail(config, message, options = {}) {
  let c;
  let secrets = [];
  {
    const port = smtpPort(config.port);
    const host = checkText(config.host, "mail server name");
    if (!host || /[\s/]/.test(host))
      throw fault("The mail server name is not valid.");
    checkAddress(config.from_email, "from address");
    checkText(config.from_name || "", "sender name");
    if (config.reply_to) checkAddress(config.reply_to, "reply-to address");
    checkAddress(message.to, "recipient address");
    checkText(message.subject, "subject");
    checkText(config.username, "username");
    checkText(config.password, "password");
    c = {
      host,
      port,
      to: message.to,
      domain: config.from_email.slice(config.from_email.lastIndexOf("@") + 1),
    };
    secrets = [
      config.password,
      b64(config.password),
      b64(config.username),
      b64(`\0${config.username}\0${config.password}`),
    ].filter((x) => x && x.length >= 3);
    c.mime = buildMime(config, message, options.now ?? Date.now());
  }
  const state = {};
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          fault(
            `The mail server at ${c.host}:${c.port} did not respond in time.`,
          ),
        ),
      options.timeout ?? 15000,
    );
  });
  const work = session(config, c, options, state);
  work.catch(() => {});
  try {
    await Promise.race([work, deadline]);
  } catch (error) {
    let text = String(error?.message || "The email could not be sent.");
    for (const s of secrets) text = text.split(s).join("***");
    text = clean(text, 290);
    throw fault(text, { permanent: error?.permanent === true });
  } finally {
    clearTimeout(timer);
    // Closing must not outlast the deadline if the peer has gone quiet.
    const closing = (async () => {
      await state.wire?.dispose();
      await state.socket?.close();
    })().catch(() => {});
    let grace;
    await Promise.race([
      closing,
      new Promise((resolve) => (grace = setTimeout(resolve, 1000))),
    ]);
    clearTimeout(grace);
  }
}

export const transport = { send: sendMail };
