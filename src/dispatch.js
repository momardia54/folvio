import { EVENTS, envelope } from "./events.js";
import { fail, hmac, unseal } from "./security.js";
import { transport } from "./smtp.js";
import { renderEvent, renderRequest } from "./email.js";

const DAY = 86400000;
const GROUP_WAIT = 120000;
const GROUP_CAP = 900000;
const LEASE = 300000;
const MAX_ATTEMPTS = 6;
const BACKOFF = [60e3, 300e3, 1800e3, 7200e3, 43200e3];
const CLIENT_TYPES = Object.keys(EVENTS).filter((t) => EVENTS[t].client);
const permanent = (message) =>
  Object.assign(Error(message), { permanent: true });
const oneLine = (text) =>
  String(text ?? "Delivery failed.")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);

const INSERT =
  "INSERT INTO deliveries(id,workspace,event,type,collection,kind,audience,target,payload,count,group_key,state,attempts,due,created)";
const ID = "lower(hex(randomblob(12)))";
// Malformed JSON in a settings column must not stall every later event.
const list = (column) =>
  `json_each(CASE WHEN json_valid(${column}) THEN ${column} ELSE '[]' END)`;
const NAME = "coalesce(json_extract(e.data,'$.file.name'),json_extract(e.data,'$.name'))";
const UPLOAD_PAYLOAD = `CASE WHEN ${NAME} IS NULL THEN '{"names":[]}' ELSE json_object('names',json_array(${NAME})) END`;
// WHERE is required before ON CONFLICT or SQLite reads it as part of the join.
const UPSERT = `ON CONFLICT(group_key) WHERE group_key IS NOT NULL DO UPDATE SET count=deliveries.count+1, due=min(deliveries.created+${GROUP_CAP},?), updated=?, payload=CASE WHEN json_array_length(deliveries.payload,'$.names')<20 AND json_extract(excluded.payload,'$.names[0]') IS NOT NULL THEN json_insert(deliveries.payload,'$.names[#]',json_extract(excluded.payload,'$.names[0]')) ELSE deliveries.payload END`;

const select = (kind, audience, target, payload, key, due) =>
  `SELECT ${ID},e.workspace,e.id,e.type,e.collection,'${kind}','${audience}',${target},${payload},1,${key},'pending',0,${due},?`;
const key = (audience) =>
  `e.workspace||':'||ifnull(e.collection,'')||':${audience}:'||j.value`;
const TEAM_FROM = `FROM events e JOIN smtp s ON s.workspace=e.workspace JOIN notification_rules r ON r.workspace=e.workspace AND r.event=e.type AND r.team=1 JOIN workspaces w ON w.id=e.workspace, ${list("w.notify_emails")} j`;
const CLIENT_FROM = `FROM events e JOIN smtp s ON s.workspace=e.workspace JOIN notification_rules r ON r.workspace=e.workspace AND r.event=e.type AND r.client=1 AND e.type IN (SELECT value FROM json_each(?)) JOIN collections c ON c.id=e.collection AND c.workspace=e.workspace, ${list("c.clients")} j`;

async function fanOut(e, now) {
  const top = await e.DB.prepare(
    "SELECT max(seq) AS seq FROM (SELECT seq FROM events WHERE dispatched=0 ORDER BY seq LIMIT 50)",
  ).first();
  const last = top?.seq;
  if (!last) return;
  const wait = now + GROUP_WAIT;
  const clientTypes = JSON.stringify(CLIENT_TYPES);
  const single = (audience, from, extra) =>
    e.DB.prepare(
      `${INSERT} ${select("email", audience, "j.value", "'{}'", "NULL", "?")} ${from} WHERE e.dispatched=0 AND e.seq<=? AND e.type<>'file.uploaded' ORDER BY e.seq`,
    ).bind(now, now, ...extra, last);
  const grouped = (audience, from, payload, extra) =>
    e.DB.prepare(
      `${INSERT} ${select("email", audience, "j.value", payload, key(audience), "?")} ${from} WHERE e.dispatched=0 AND e.seq<=? AND e.type='file.uploaded' ORDER BY e.seq ${UPSERT}`,
    ).bind(wait, now, ...extra, last, wait, now);
  await e.DB.batch([
    e.DB.prepare(
      `${INSERT} ${select("webhook", "webhook", "w.id", "'{}'", "NULL", "?")} FROM events e JOIN webhooks w ON w.workspace=e.workspace AND w.enabled=1 WHERE e.dispatched=0 AND e.seq<=? AND CASE WHEN json_valid(w.events) THEN EXISTS (SELECT 1 FROM json_each(w.events) k WHERE k.value IN (e.type,'*')) END ORDER BY e.seq`,
    ).bind(now, now, last),
    single("team", TEAM_FROM, []),
    single("client", CLIENT_FROM, [clientTypes]),
    grouped("team", TEAM_FROM, UPLOAD_PAYLOAD, []),
    grouped("client", CLIENT_FROM, "'{}'", [clientTypes]),
    e.DB.prepare("UPDATE events SET dispatched=1 WHERE dispatched=0 AND seq<=?").bind(last),
  ]);
}

async function claim(e, limit, now) {
  const dead = `state='sending' AND attempts>=${MAX_ATTEMPTS}`;
  const { results } = await e.DB.prepare(
    `UPDATE deliveries SET state=CASE WHEN ${dead} THEN 'failed' ELSE 'sending' END, lease=CASE WHEN ${dead} THEN NULL ELSE ? END, attempts=CASE WHEN ${dead} THEN attempts ELSE attempts+1 END, error=CASE WHEN ${dead} THEN 'Gave up after repeated attempts.' ELSE error END, group_key=NULL, updated=? WHERE id IN (SELECT id FROM deliveries WHERE (state='pending' AND due<=?) OR (state='sending' AND lease<?) ORDER BY due LIMIT ?) RETURNING *`,
  )
    .bind(now + LEASE, now, now, now, limit)
    .all();
  return results.filter((row) => row.state === "sending");
}

const loadBy = (e, table, column, ids) =>
  ids.length
    ? e.DB.prepare(
        `SELECT * FROM ${table} WHERE ${column} IN (SELECT value FROM json_each(?))`,
      )
        .bind(JSON.stringify(ids))
        .all()
        .then((r) => new Map(r.results.map((x) => [x[column], x])))
    : Promise.resolve(new Map());
const unique = (rows, field) => [
  ...new Set(rows.map((r) => r[field]).filter(Boolean)),
];

export async function dispatch(e, { limit = 3, now = Date.now() } = {}) {
  await fanOut(e, now);
  const rows = await claim(e, limit, now);
  if (!rows.length) return { sent: 0, failed: 0, retried: 0 };
  const emails = rows.filter((r) => r.kind === "email");
  const hooks = rows.filter((r) => r.kind === "webhook");
  const clients = emails.filter((r) => r.audience === "client");
  const [events, webhooks, smtps, spaces, collections] = await Promise.all([
    loadBy(e, "events", "id", unique(rows, "event")),
    loadBy(e, "webhooks", "id", unique(hooks, "target")),
    loadBy(e, "smtp", "workspace", unique(emails, "workspace")),
    loadBy(e, "workspaces", "id", unique(emails, "workspace")),
    loadBy(e, "collections", "id", unique(clients, "collection")),
  ]);
  const passwords = new Map();
  const password = (workspace, sealed) => {
    if (!passwords.has(workspace))
      passwords.set(workspace, unseal(e, "smtp:" + workspace, sealed));
    return passwords.get(workspace);
  };
  async function attempt(row) {
    const event = events.get(row.event);
    if (!event) throw permanent("The event for this delivery no longer exists.");
    if (row.kind === "webhook") {
      const hook = webhooks.get(row.target);
      if (!hook || !hook.enabled) throw permanent("Webhook was removed or paused.");
      return sendWebhook(e, hook, envelope(event), row.id);
    }
    const smtp = smtps.get(row.workspace);
    const space = spaces.get(row.workspace);
    if (!smtp || !space) throw permanent("Email is not set up for this workspace.");
    const secret = await password(row.workspace, smtp.password_enc);
    if (secret === null) throw permanent("Enter the SMTP password again.");
    const origin = space.origin ? space.origin.replace(/\/+$/, "") : null;
    const payload = JSON.parse(row.payload || "{}");
    let mail;
    if (row.audience === "request")
      mail = renderRequest({
        workspace: space.name,
        collection: event.collection_name,
        folder: payload.folder ?? null,
        link: payload.link ?? null,
        message: payload.message,
      });
    else {
      const token = collections.get(row.collection)?.token;
      const client = row.audience === "client";
      mail = renderEvent({
        type: row.type,
        audience: row.audience,
        workspace: space.name,
        collection: event.collection_name,
        link: client ? (origin && token ? `${origin}/s/${token}` : null) : origin,
        count: row.count,
        names: client ? [] : Array.isArray(payload.names) ? payload.names.slice(0, 20) : [],
        data: JSON.parse(event.data || "{}"),
      });
    }
    await transport.send(
      {
        host: smtp.host,
        port: smtp.port,
        username: smtp.username,
        password: secret,
        from_name: smtp.from_name,
        from_email: smtp.from_email,
        reply_to: smtp.reply_to || null,
      },
      { to: row.target, ...mail },
    );
  }
  const stats = { sent: 0, failed: 0, retried: 0 };
  async function record(row, error) {
    const guard = "WHERE id=? AND state='sending' AND lease=?";
    const args = [row.id, row.lease];
    let statement;
    if (!error) {
      stats.sent++;
      statement = e.DB.prepare(
        `UPDATE deliveries SET state='done', lease=NULL, error=NULL, payload='{}', updated=? ${guard}`,
      ).bind(now, ...args);
    } else {
      const final = error.permanent || row.attempts >= MAX_ATTEMPTS;
      final ? stats.failed++ : stats.retried++;
      statement = e.DB.prepare(
        `UPDATE deliveries SET state=?, due=?, lease=NULL, error=?, updated=? ${guard}`,
      ).bind(
        final ? "failed" : "pending",
        final ? row.due : now + BACKOFF[Math.min(row.attempts, BACKOFF.length) - 1],
        oneLine(error.message),
        now,
        ...args,
      );
    }
    // If this write is lost the lease lapses and the delivery is retried.
    await statement.run().catch(() => {});
  }
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(4, rows.length) }, async () => {
      while (next < rows.length) {
        const row = rows[next++];
        let error = null;
        try {
          await attempt(row);
        } catch (caught) {
          error = caught instanceof Error ? caught : Error(String(caught));
        }
        await record(row, error);
      }
    }),
  );
  return stats;
}

const BAD_HOST =
  /(^|\.)(localhost|local|internal|localdomain|home\.arpa)$/;
export function webhookUrl(value) {
  const message =
    "Enter a public https:// address, such as https://example.com/hooks/folvio.";
  if (typeof value !== "string" || value.length > 2000) fail(400, message);
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    fail(400, message);
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  const port = url.port === "" ? 443 : Number(url.port);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    !(port === 443 || port >= 1024) ||
    host.startsWith("[") ||
    !host.includes(".") ||
    /^[0-9.]+$/.test(host) ||
    /\.(0x[0-9a-f]*|[0-9]+)$/.test(host) ||
    BAD_HOST.test(host)
  )
    fail(400, message);
  url.hash = "";
  return url.href;
}

export async function sendWebhook(e, hook, payload, deliveryId) {
  let url;
  try {
    url = webhookUrl(hook.url);
  } catch (error) {
    throw permanent(error.message);
  }
  const secret = await unseal(e, "webhook:" + hook.id, hook.secret_enc);
  if (secret === null) throw permanent("Create a new secret for this webhook.");
  const body = JSON.stringify(payload);
  const t = Math.floor(Date.now() / 1000);
  const response = await fetch(url, {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(10000),
    headers: {
      "Content-Type": "application/json",
      "User-Agent": "Folvio-Webhook/1",
      "X-Folvio-Event": String(payload.type),
      "X-Folvio-Event-Id": String(payload.id),
      "X-Folvio-Delivery": String(deliveryId),
      "X-Folvio-Signature": `t=${t},v1=${await hmac(secret, `${t}.${body}`)}`,
    },
    body,
  });
  await response.body?.cancel().catch(() => {});
  if (response.status < 200 || response.status > 299)
    throw Object.assign(Error("HTTP " + response.status), {
      permanent: response.status === 410,
    });
  return response.status;
}

export async function schedule(e, now = Date.now()) {
  const statement = (type, from, to) =>
    e.DB.prepare(
      `INSERT INTO events(id,workspace,type,collection,collection_name,actor,data,dedupe,created) SELECT 'evt_'||${ID},c.workspace,?1,c.id,c.name,'system',json_object('expires',c.expires),?1||':'||c.id||':'||c.expires,?2 FROM collections c WHERE c.expires>?3 AND c.expires<=?4 AND NOT EXISTS (SELECT 1 FROM events p WHERE p.dedupe=?1||':'||c.id||':'||c.expires) ORDER BY c.expires LIMIT 100 ON CONFLICT(dedupe) DO NOTHING`,
    ).bind(type, now, from, to);
  await e.DB.batch([
    statement("collection.expiring", now, now + DAY),
    statement("collection.expired", now - DAY, now),
  ]);
}

export async function purge(e, now = Date.now()) {
  const cutoff = now - 30 * DAY;
  await e.DB.batch([
    e.DB.prepare(
      "DELETE FROM events WHERE seq IN (SELECT seq FROM events WHERE created<? AND dispatched=1 LIMIT 1000)",
    ).bind(cutoff),
    e.DB.prepare(
      "DELETE FROM deliveries WHERE id IN (SELECT id FROM deliveries WHERE created<? AND state IN ('done','failed') LIMIT 1000)",
    ).bind(cutoff),
  ]);
}
