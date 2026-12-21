import {
  random,
  fail,
  name,
  emailAddress,
  emailList,
  seal,
  unseal,
} from "./security.js";
import { EVENTS, envelope } from "./events.js";
import { transport, smtpPort } from "./smtp.js";
import { renderTest } from "./email.js";
import { sendWebhook, webhookUrl } from "./dispatch.js";
const one = (e, sql, ...args) =>
  e.DB.prepare(sql)
    .bind(...args)
    .first();
const rows = async (e, sql, ...args) =>
  (
    await e.DB.prepare(sql)
      .bind(...args)
      .all()
  ).results;
const control = /[\x00-\x1f\x7f]/;
const MAX_WORKSPACES = 50;
const MAX_WEBHOOKS = 20;
const DELIVERY_STATES = ["pending", "sending", "done", "failed"];
const view = (w) => ({
  id: w.id,
  name: w.name,
  notify_emails: JSON.parse(w.notify_emails || "[]"),
  origin: w.origin,
  created: w.created,
});
function origin(value) {
  if (value === null || value === "") return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    url = null;
  }
  if (
    typeof value !== "string" ||
    !url ||
    url.username ||
    url.password ||
    !(
      url.protocol === "https:" ||
      (url.protocol === "http:" && url.hostname === "localhost")
    )
  )
    fail(
      400,
      "Enter the public address as https://example.com (http://localhost is allowed for testing).",
    );
  return url.origin;
}
function text(value, label, max, { optional = false } = {}) {
  if (optional && (value === undefined || value === null || value === ""))
    return null;
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > max ||
    control.test(value)
  )
    fail(400, `${label} must be 1–${max} characters without line breaks.`);
  return value;
}
function eventList(value) {
  if (!Array.isArray(value) || !value.length || value.length > 50)
    fail(400, "Choose at least one event, or [\"*\"] for all events.");
  const list = [...new Set(value)];
  if (list.includes("*")) {
    if (list.length > 1) fail(400, "Use [\"*\"] on its own for all events.");
    return list;
  }
  for (const type of list)
    if (typeof type !== "string" || !Object.hasOwn(EVENTS, type))
      fail(400, "Unknown event type.");
  return list;
}
const hookView = (h) => ({
  id: h.id,
  url: h.url,
  events: JSON.parse(h.events),
  enabled: !!h.enabled,
  created: h.created,
});
async function notifications(e, id) {
  const saved = new Map(
    (
      await rows(
        e,
        "SELECT event,team,client FROM notification_rules WHERE workspace=?",
        id,
      )
    ).map((x) => [x.event, x]),
  );
  return Object.entries(EVENTS).map(([event, info]) => ({
    event,
    label: info.label,
    team: !!saved.get(event)?.team,
    client: !!saved.get(event)?.client,
    client_allowed: !!info.client,
  }));
}
function cursor(value, label) {
  if (value === null) return null;
  if (!/^\d{1,15}$/.test(value)) fail(400, `Invalid ${label}.`);
  return Number(value);
}
export async function workspaces(r, e, { u, p, method, access, json, body }) {
  const scoped = access.workspace;
  const id = p[2];
  if (!id) {
    if (method === "GET")
      return json(
        (
          await rows(
            e,
            `SELECT * FROM workspaces ${scoped ? "WHERE id=?" : ""} ORDER BY created, id LIMIT 100`,
            ...(scoped ? [scoped] : []),
          )
        ).map(view),
      );
    if (method === "POST") {
      if (scoped) fail(403, "This key cannot create workspaces.");
      const b = await body(r),
        label = name(b.name),
        wid = random().slice(0, 24);
      const rules = Object.entries(EVENTS)
        .filter(([, x]) => x.team || x.client === "on")
        .map(([event, x]) => [event, x.team ? 1 : 0, x.client === "on" ? 1 : 0]);
      const [created] = await e.DB.batch([
        e.DB.prepare(
          `INSERT INTO workspaces(id,name,created) SELECT ?,?,? WHERE (SELECT count(*) FROM workspaces)<${MAX_WORKSPACES}`,
        ).bind(wid, label, Date.now()),
        e.DB.prepare(
          "INSERT INTO notification_rules(workspace,event,team,client) SELECT ?,json_extract(value,'$[0]'),json_extract(value,'$[1]'),json_extract(value,'$[2]') FROM json_each(?) WHERE EXISTS(SELECT 1 FROM workspaces WHERE id=?)",
        ).bind(wid, JSON.stringify(rules), wid),
      ]);
      if (!created.meta.changes)
        fail(409, `You can have up to ${MAX_WORKSPACES} workspaces.`);
      return json({ id: wid }, 201);
    }
    fail(405, "Unsupported operation.");
  }
  if (scoped && id !== scoped) fail(404, "Workspace not found.");
  const ws = await one(e, "SELECT * FROM workspaces WHERE id=?", id);
  if (!ws) fail(404, "Workspace not found.");
  const sub = p[3];
  const full = () => {
    if (scoped) fail(403, "This key cannot change workspace settings.");
  };
  if (!sub) {
    if (method === "GET") return json(view(ws));
    if (method === "PATCH") {
      full();
      const b = await body(r);
      const next = {
        name: "name" in b ? name(b.name) : ws.name,
        notify: JSON.stringify(
          "notify_emails" in b
            ? emailList(b.notify_emails, 10)
            : JSON.parse(ws.notify_emails || "[]"),
        ),
        origin: "origin" in b ? origin(b.origin) : ws.origin,
      };
      await e.DB.prepare(
        "UPDATE workspaces SET name=?,notify_emails=?,origin=? WHERE id=?",
      )
        .bind(next.name, next.notify, next.origin, id)
        .run();
      return json({ ok: true });
    }
    if (method === "DELETE") {
      full();
      if (id === "default")
        fail(409, "The default workspace cannot be deleted.");
      const empty = "NOT EXISTS(SELECT 1 FROM collections WHERE workspace=?)";
      const [, , deleted] = await e.DB.batch([
        e.DB.prepare(
          `DELETE FROM events WHERE workspace=? AND ${empty}`,
        ).bind(id, id),
        e.DB.prepare(
          `DELETE FROM api_keys WHERE workspace=? AND ${empty}`,
        ).bind(id, id),
        e.DB.prepare(`DELETE FROM workspaces WHERE id=? AND ${empty}`).bind(
          id,
          id,
        ),
      ]);
      if (!deleted.meta.changes)
        fail(409, "Move or delete this workspace's collections first.");
      return json({ ok: true });
    }
    fail(405, "Unsupported operation.");
  }
  if (sub === "smtp") {
    full();
    const row = () => one(e, "SELECT * FROM smtp WHERE workspace=?", id);
    const show = async (s) =>
      s && {
        host: s.host,
        port: s.port,
        username: s.username,
        from_name: s.from_name,
        from_email: s.from_email,
        reply_to: s.reply_to,
        password_set: true,
        password_readable:
          (await unseal(e, "smtp:" + id, s.password_enc)) !== null,
      };
    if (!p[4]) {
      if (method === "GET") return json((await show(await row())) ?? null);
      if (method === "PUT") {
        const b = await body(r),
          old = await row();
        const host = text(b.host, "Host", 253).trim().toLowerCase();
        if (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(host))
          fail(400, "Enter the server name only, such as smtp.example.com.");
        const port = smtpPort(b.port),
          username = text(b.username, "Username", 254),
          from_name = text(b.from_name, "Sender name", 100),
          from_email = emailAddress(b.from_email),
          reply_to = text(b.reply_to, "Reply-to", 254, { optional: true }),
          site = "origin" in b ? origin(b.origin) : ws.origin;
        if (reply_to) emailAddress(reply_to);
        const given =
          b.password === undefined || b.password === ""
            ? null
            : text(b.password, "Password", 512);
        let sealed = old?.password_enc;
        if (given === null) {
          if (
            !old ||
            old.host !== host ||
            old.port !== port ||
            old.username !== username
          )
            fail(
              400,
              old
                ? "Enter the password again when you change the server, port or username."
                : "Enter the SMTP password.",
            );
        } else sealed = await seal(e, "smtp:" + id, given);
        await e.DB.batch([
          e.DB.prepare(
            "INSERT INTO smtp(workspace,host,port,username,password_enc,from_name,from_email,reply_to) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(workspace) DO UPDATE SET host=excluded.host,port=excluded.port,username=excluded.username,password_enc=excluded.password_enc,from_name=excluded.from_name,from_email=excluded.from_email,reply_to=excluded.reply_to",
          ).bind(id, host, port, username, sealed, from_name, from_email, reply_to),
          e.DB.prepare("UPDATE workspaces SET origin=? WHERE id=?").bind(
            site,
            id,
          ),
        ]);
        return json(await show(await row()));
      }
      if (method === "DELETE") {
        await e.DB.prepare("DELETE FROM smtp WHERE workspace=?").bind(id).run();
        return json({ ok: true });
      }
      fail(405, "Unsupported operation.");
    }
    if (p[4] === "test" && method === "POST") {
      const b = await body(r),
        to = emailAddress(b.to),
        s = await row();
      if (!s) fail(409, "Save your email settings first.");
      const password = await unseal(e, "smtp:" + id, s.password_enc);
      if (password === null)
        fail(409, "The saved password can no longer be read. Enter it again and save.");
      try {
        await transport.send(
          {
            host: s.host,
            port: s.port,
            username: s.username,
            password,
            from_name: s.from_name,
            from_email: s.from_email,
            reply_to: s.reply_to,
          },
          { to, ...renderTest({ workspace: ws.name }) },
        );
      } catch (error) {
        fail(502, String(error?.message || "The mail server refused the message."));
      }
      return json({ ok: true });
    }
    fail(404, "Endpoint not found.");
  }
  if (sub === "notifications") {
    if (method === "GET") return json(await notifications(e, id));
    if (method === "PUT") {
      full();
      const b = await body(r);
      if (!Array.isArray(b.rules) || b.rules.length > 100)
        fail(400, "Expected a list of rules.");
      const rules = new Map();
      for (const x of b.rules) {
        if (!x || typeof x.event !== "string" || !Object.hasOwn(EVENTS, x.event))
          fail(400, "Unknown event.");
        for (const k of ["team", "client"])
          if (x[k] !== undefined && typeof x[k] !== "boolean")
            fail(400, "Notification settings must be true or false.");
        if (x.client && !EVENTS[x.event].client)
          fail(400, "Clients cannot be notified about this event.");
        rules.set(x.event, {
          event: x.event,
          team: x.team ? 1 : 0,
          client: x.client ? 1 : 0,
        });
      }
      await e.DB.prepare(
        "INSERT INTO notification_rules(workspace,event,team,client) SELECT ?,json_extract(value,'$.event'),json_extract(value,'$.team'),json_extract(value,'$.client') FROM json_each(?) WHERE true ON CONFLICT(workspace,event) DO UPDATE SET team=excluded.team,client=excluded.client",
      )
        .bind(id, JSON.stringify([...rules.values()]))
        .run();
      return json(await notifications(e, id));
    }
    fail(405, "Unsupported operation.");
  }
  if (sub === "webhooks") {
    const wid = p[4];
    if (!wid) {
      if (method === "GET")
        return json(
          (
            await rows(
              e,
              "SELECT id,url,events,enabled,created FROM webhooks WHERE workspace=? ORDER BY created,id LIMIT 100",
              id,
            )
          ).map(hookView),
        );
      if (method === "POST") {
        const b = await body(r),
          url = webhookUrl(b.url),
          events = eventList(b.events),
          hid = random().slice(0, 24),
          secret = "whsec_" + random();
        const sealed = await seal(e, "webhook:" + hid, secret);
        const made = await e.DB.prepare(
          `INSERT INTO webhooks(id,workspace,url,events,secret_enc,enabled,created) SELECT ?,?,?,?,?,1,? WHERE (SELECT count(*) FROM webhooks WHERE workspace=?)<${MAX_WEBHOOKS}`,
        )
          .bind(hid, id, url, JSON.stringify(events), sealed, Date.now(), id)
          .run();
        if (!made.meta.changes)
          fail(409, `You can have up to ${MAX_WEBHOOKS} webhooks per workspace.`);
        return json({ id: hid, secret }, 201);
      }
      fail(405, "Unsupported operation.");
    }
    const hook = await one(
      e,
      "SELECT * FROM webhooks WHERE id=? AND workspace=?",
      wid,
      id,
    );
    if (!hook) fail(404, "Webhook not found.");
    if (!p[5]) {
      if (method === "PATCH") {
        const b = await body(r);
        if ("enabled" in b && typeof b.enabled !== "boolean")
          fail(400, "Enabled must be true or false.");
        await e.DB.prepare(
          "UPDATE webhooks SET url=?,events=?,enabled=? WHERE id=? AND workspace=?",
        )
          .bind(
            "url" in b ? webhookUrl(b.url) : hook.url,
            "events" in b ? JSON.stringify(eventList(b.events)) : hook.events,
            "enabled" in b ? Number(b.enabled) : hook.enabled,
            wid,
            id,
          )
          .run();
        return json({ ok: true });
      }
      if (method === "DELETE") {
        await e.DB.prepare("DELETE FROM webhooks WHERE id=? AND workspace=?")
          .bind(wid, id)
          .run();
        return json({ ok: true });
      }
      fail(405, "Unsupported operation.");
    }
    if (p[5] === "secret" && method === "POST") {
      const secret = "whsec_" + random();
      await e.DB.prepare(
        "UPDATE webhooks SET secret_enc=? WHERE id=? AND workspace=?",
      )
        .bind(await seal(e, "webhook:" + wid, secret), wid, id)
        .run();
      return json({ secret });
    }
    if (p[5] === "test" && method === "POST") {
      const sample = {
        id: "evt_test_" + random().slice(0, 16),
        type: "webhook.test",
        created: Date.now(),
        workspace: id,
        collection: null,
        actor: access.actor,
        data: {},
      };
      try {
        const status = await sendWebhook(
          e,
          hook,
          sample,
          "test_" + random().slice(0, 16),
        );
        return json({ ok: true, status });
      } catch (error) {
        fail(502, String(error?.message || "The webhook did not respond."));
      }
    }
    fail(404, "Endpoint not found.");
  }
  if (sub === "events" && method === "GET") {
    const limit = (() => {
      const raw = u.searchParams.get("limit");
      if (raw === null) return 50;
      if (!/^\d{1,4}$/.test(raw) || Number(raw) < 1)
        fail(400, "Limit must be a whole number from 1 to 100.");
      return Math.min(100, Number(raw));
    })();
    const type = u.searchParams.get("type");
    const desc = u.searchParams.get("order") === "desc";
    const after = cursor(u.searchParams.get(desc ? "before" : "after"), "cursor");
    const found = await rows(
      e,
      `SELECT * FROM events WHERE workspace=? AND seq${desc ? "<" : ">"}? ${type ? "AND type=?" : ""} ORDER BY seq ${desc ? "DESC" : "ASC"} LIMIT ?`,
      id,
      after ?? (desc ? Number.MAX_SAFE_INTEGER : 0),
      ...(type ? [type] : []),
      limit,
    );
    return json({
      events: found.map((row) => ({ ...envelope(row), seq: row.seq })),
      next: found.length ? found[found.length - 1].seq : after,
    });
  }
  if (sub === "deliveries") {
    if (!p[4] && method === "GET") {
      const state = u.searchParams.get("state");
      if (state && !DELIVERY_STATES.includes(state))
        fail(400, "Unknown delivery state.");
      const before = u.searchParams.get("before");
      let created = null,
        last = null;
      if (before) {
        const m = /^(\d{1,16})_(.{1,64})$/.exec(before);
        if (!m) fail(400, "Invalid cursor.");
        [created, last] = [Number(m[1]), m[2]];
      }
      const found = await rows(
        e,
        `SELECT id,event,type,kind,audience,target,count,state,attempts,due,error,created,updated FROM deliveries WHERE workspace=? ${state ? "AND state=?" : ""} ${before ? "AND (created<? OR (created=? AND id<?))" : ""} ORDER BY created DESC, id DESC LIMIT 51`,
        id,
        ...(state ? [state] : []),
        ...(before ? [created, created, last] : []),
      );
      const page = found.slice(0, 50);
      return json({
        deliveries: page,
        next:
          found.length > 50
            ? `${page[49].created}_${page[49].id}`
            : null,
      });
    }
    if (p[4] && p[5] === "retry" && method === "POST") {
      const now = Date.now();
      const retried = await e.DB.prepare(
        "UPDATE deliveries SET state='pending',attempts=0,due=?,error=NULL,lease=NULL,updated=? WHERE id=? AND workspace=? AND state='failed'",
      )
        .bind(now, now, p[4], id)
        .run();
      if (!retried.meta.changes) {
        if (
          !(await one(
            e,
            "SELECT id FROM deliveries WHERE id=? AND workspace=?",
            p[4],
            id,
          ))
        )
          fail(404, "Delivery not found.");
        fail(409, "Only failed deliveries can be retried.");
      }
      return json({ ok: true });
    }
  }
  fail(404, "Endpoint not found.");
}
