import {ensureMigrated} from "./migrate.js";
import {
  random,
  hash,
  hmac,
  equal,
  cookieValue,
  cookie,
  fingerprint,
  fail,
  name,
  integer,
  permissions,
  emailList,
} from "./security.js";
import { publish, eventId } from "./events.js";
import { workspaces } from "./workspaces.js";
import { dispatch, schedule, purge } from "./dispatch.js";
const PART = 16 * 1024 * 1024;
const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...headers,
    },
  });
const one = (e, sql, ...args) =>
  e.DB.prepare(sql)
    .bind(...args)
    .first();
const run = (e, sql, ...args) =>
  e.DB.prepare(sql)
    .bind(...args)
    .run();
const rows = async (e, sql, ...args) =>
  (
    await e.DB.prepare(sql)
      .bind(...args)
      .all()
  ).results;
async function body(r) {
  const reader = r.body?.getReader();
  let text = "",
    total = 0;
  const decoder = new TextDecoder();
  if (reader) {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > 32000) {
        await reader.cancel();
        fail(413, "Request too large.");
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
  }
  try {
    const value = JSON.parse(text);
    if (!value || typeof value !== "object" || Array.isArray(value))
      fail(400, "Expected a JSON object.");
    return value;
  } catch {
    fail(400, "Invalid JSON.");
  }
}
// Returns null, or {actor, workspace}. workspace null means access to every workspace.
async function admin(r, e) {
  const bearer = r.headers.get("authorization");
  if (bearer?.startsWith("Bearer ")) {
    const key = await one(
      e,
      "SELECT workspace FROM api_keys WHERE hash=?",
      await hash(bearer.slice(7)),
    );
    return key ? { actor: "api", workspace: key.workspace } : null;
  }
  const token = cookieValue(r, "fv_session");
  if (!token || !e.ADMIN_PASSWORD || !e.ADMIN_USERNAME) return null;
  const s = await one(
    e,
    "SELECT cred FROM sessions WHERE id=? AND expires>?",
    await hash(token),
    Date.now(),
  );
  return s && equal(s.cred, await fingerprint(e))
    ? { actor: "admin", workspace: null }
    : null;
}
async function workspaceFor(e, access, requested) {
  if (requested !== undefined && requested !== null && typeof requested !== "string")
    fail(400, "Workspace must be an ID.");
  const id = requested || access.workspace || "default";
  if (
    (access.workspace && id !== access.workspace) ||
    !(await one(e, "SELECT id FROM workspaces WHERE id=?", id))
  )
    fail(404, "Workspace not found.");
  return id;
}
const eventFor = (e, type, c, actor, data, guard, args, dedupe) =>
  publish(
    e,
    {
      type,
      collection: { id: c.id, name: c.name, workspace: c.workspace },
      actor,
      data,
      dedupe,
    },
    guard,
    args,
  );
async function throttle(r, e, scope) {
  const id = await hash(
    `${scope}:${r.headers.get("cf-connecting-ip") || "local"}`,
  );
  const now = Date.now();
  const a = await one(
    e,
    "INSERT INTO attempts(id,count,expires) VALUES (?,1,?) ON CONFLICT(id) DO UPDATE SET count=CASE WHEN expires<? THEN 1 ELSE count+1 END, expires=CASE WHEN expires<? THEN excluded.expires ELSE expires END RETURNING count",
    id,
    now + 900000,
    now,
    now,
  );
  if (a.count > 30) fail(429, "Too many attempts. Try again in 15 minutes.");
}
async function recipient(r, e, c) {
  const value = cookieValue(r, "fv_" + c.id);
  if (!value) return null;
  const [id, sig] = value.split(".");
  if (!id || !sig) return null;
  const expected = await hmac(
    e.SESSION_SECRET || e.ADMIN_PASSWORD,
    `${c.id}:${c.password || ""}:${id}`,
  );
  return equal(sig, expected) ? id : null;
}
async function publicCollection(e, token) {
  return (
    (await one(
      e,
      "SELECT *, NULL AS folder_root FROM collections WHERE token=?",
      token,
    )) ||
    (await one(
      e,
      "SELECT c.*, l.folder AS folder_root FROM collections c JOIN folder_links l ON l.collection=c.id WHERE l.token=?",
      token,
    ))
  );
}
function within(ctx, folder) {
  if (!ctx.c.folder_root) return true;
  const seen = new Set();
  while (folder && !seen.has(folder)) {
    if (folder === ctx.c.folder_root) return true;
    seen.add(folder);
    folder = ctx.folders.find((f) => f.id === folder)?.parent;
  }
  return false;
}
async function collectionContext(r, e, id, access) {
  const isAdmin = !!access;
  const c = isAdmin
    ? await one(e, "SELECT * FROM collections WHERE id=?", id)
    : await publicCollection(e, id);
  if (!c || (access?.workspace && c.workspace !== access.workspace))
    fail(404, "Collection not found.");
  let owner = "admin";
  if (!isAdmin) {
    if (c.expires && c.expires < Date.now())
      fail(410, "This collection has expired.");
    owner = await recipient(r, e, c);
    if (!owner) fail(401, "Open this collection to continue.");
  }
  const folders = await rows(
    e,
    "SELECT * FROM folders WHERE collection=?",
    c.id,
  );
  return { c, folders, owner };
}
function authorize(ctx, folder, action, isAdmin) {
  if (!isAdmin && !within(ctx, folder))
    fail(403, "This link does not allow access to that folder.");
  const p = permissions(ctx.c, ctx.folders, folder);
  if (!isAdmin && (p.hidden || !p[action]))
    fail(403, "You do not have permission for this folder.");
  return p;
}
const LINK_GUARD =
  "EXISTS(SELECT 1 FROM folders WHERE id=? AND collection=?)";
function settings(b, c = {}) {
  const out = { ...c };
  for (const k of ["create_folder", "rename_own", "upload"])
    if (k in b) {
      if (typeof b[k] !== "boolean")
        fail(400, "Permissions must be true or false.");
      out[k] = Number(b[k]);
    }
  if ("name" in b) out.name = name(b.name);
  if ("description" in b) {
    if (typeof b.description !== "string" || b.description.length > 2000)
      fail(400, "Description is too long.");
    out.description = b.description;
  }
  if ("clients" in b) out.clients = JSON.stringify(emailList(b.clients, 20));
  if ("quota" in b) out.quota = integer(b.quota, 1, 8000000000);
  if ("max_file" in b) out.max_file = integer(b.max_file, 1, 2000000000);
  if ("expires" in b)
    out.expires =
      b.expires === null ? null : integer(b.expires, 1, 9007199254740991);
  return out;
}
async function api(r, e) {
  await ensureMigrated(e.DB);
  const u = new URL(r.url),
    p = u.pathname.split("/").filter(Boolean),
    method = r.method;
  if (
    !["GET", "HEAD"].includes(method) &&
    r.headers.get("origin") &&
    r.headers.get("origin") !== u.origin
  )
    fail(403, "Cross-origin request blocked.");
  const binaryPart =
    method === "PUT" && p.length === 6 && p[3] === "uploads" && p[5] === "part";
  if (
    Number(r.headers.get("content-length") || 0) > (binaryPart ? PART : 32000)
  )
    fail(413, "Request too large.");
  if (p[1] === "session") {
    if (method === "GET")
      return json({
        configured: !!(e.ADMIN_USERNAME && e.ADMIN_PASSWORD),
        username: (await admin(r, e)) ? e.ADMIN_USERNAME : null,
      });
    if (method === "DELETE") {
      const t = cookieValue(r, "fv_session");
      if (t) await run(e, "DELETE FROM sessions WHERE id=?", await hash(t));
      return json({ ok: true }, 200, {
        "Set-Cookie": cookie(r, "fv_session", "", 0),
      });
    }
    if (method === "POST") {
      if (!e.ADMIN_USERNAME || !e.ADMIN_PASSWORD)
        fail(
          503,
          "Configure ADMIN_USERNAME and ADMIN_PASSWORD in Worker secrets.",
        );
      await throttle(r, e, "login");
      const b = await body(r);
      const [a, z, x, y] = await Promise.all([
        hash(String(b.username || "")),
        hash(e.ADMIN_USERNAME),
        hash(String(b.password || "")),
        hash(e.ADMIN_PASSWORD),
      ]);
      if (!equal(a, z) || !equal(x, y))
        fail(401, "Invalid username or password.");
      const token = random();
      await run(
        e,
        "INSERT INTO sessions VALUES (?,?,?)",
        await hash(token),
        await fingerprint(e),
        Date.now() + 604800000,
      );
      return json({ ok: true }, 200, {
        "Set-Cookie": cookie(r, "fv_session", token),
      });
    }
  }
  const access = await admin(r, e);
  if (p[1] === "keys") {
    if (!access) fail(401, "Sign in required.");
    if (access.workspace) fail(403, "This key cannot manage API keys.");
    if (method === "GET") {
      const wanted = u.searchParams.get("workspace");
      if (wanted && !(await one(e, "SELECT id FROM workspaces WHERE id=?", wanted)))
        fail(404, "Workspace not found.");
      return json(
        await rows(
          e,
          `SELECT id,name,created,workspace FROM api_keys ${wanted ? "WHERE workspace=? OR workspace IS NULL" : ""} ORDER BY created DESC LIMIT 100`,
          ...(wanted ? [wanted] : []),
        ),
      );
    }
    if (method === "POST") {
      const b = await body(r),
        key = "fv_" + random(),
        id = random().slice(0, 24),
        workspace = await workspaceFor(e, access, b.workspace);
      await run(
        e,
        "INSERT INTO api_keys(id,name,hash,created,workspace) VALUES (?,?,?,?,?)",
        id,
        name(b.name),
        await hash(key),
        Date.now(),
        workspace,
      );
      return json({ id, key, workspace }, 201);
    }
    if (method === "DELETE") {
      await run(e, "DELETE FROM api_keys WHERE id=?", p[2] || "");
      return json({ ok: true });
    }
  }
  if (p[1] === "workspaces") {
    if (!access) fail(401, "Sign in required.");
    return workspaces(r, e, { u, p, method, access, json, body });
  }
  if (p[1] === "collections") {
    if (!access) fail(401, "Sign in required.");
    if (p.length === 2 && method === "GET") {
      const workspace = await workspaceFor(
        e,
        access,
        u.searchParams.get("workspace"),
      );
      return json(
        await rows(
          e,
          "SELECT id,name,description,created,token FROM collections WHERE workspace=? AND id>? ORDER BY id LIMIT 51",
          workspace,
          u.searchParams.get("after") || "",
        ),
      );
    }
    if (p.length === 2 && method === "POST") {
      const b = await body(r),
        s = settings(b, {
          description: "",
          expires: null,
          quota: 1000000000,
          max_file: 100000000,
          create_folder: 0,
          rename_own: 0,
          upload: 1,
          clients: "[]",
        });
      if (!s.name) fail(400, "Collection name required.");
      const workspace = await workspaceFor(e, access, b.workspace);
      const id = random().slice(0, 24),
        token = random();
      const password = b.password
        ? await hmac(e.SESSION_SECRET || e.ADMIN_PASSWORD, String(b.password))
        : null;
      const guard = "EXISTS(SELECT 1 FROM workspaces WHERE id=?)";
      const [, inserted] = await e.DB.batch([
        eventFor(
          e,
          "collection.created",
          { id, name: s.name, workspace },
          access.actor,
          {},
          guard,
          [workspace],
        ),
        e.DB.prepare(
          `INSERT INTO collections(id,token,name,description,password,expires,quota,max_file,create_folder,rename_own,upload,clients,workspace,created) SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE ${guard}`,
        ).bind(
          id,
          token,
          s.name,
          s.description,
          password,
          s.expires,
          s.quota,
          s.max_file,
          s.create_folder,
          s.rename_own,
          s.upload,
          s.clients,
          workspace,
          Date.now(),
          workspace,
        ),
      ]);
      if (!inserted.meta.changes) fail(404, "Workspace not found.");
      return json({ id, token }, 201);
    }
  }
  const publicRoute = p[1] === "share";
  if (!publicRoute && p[1] !== "collections") fail(404, "Endpoint not found.");
  if (!publicRoute && !access) fail(401, "Sign in required.");
  const acc = publicRoute ? null : access,
    adminMode = !!acc,
    actor = acc ? acc.actor : "recipient",
    id = p[2];
  if (!id) fail(404, "Collection not found.");
  if (publicRoute && p[3] === "open" && method === "POST") {
    await throttle(r, e, "open");
    const c = await publicCollection(e, id);
    if (!c) fail(404, "Collection not found.");
    if (c.expires && c.expires < Date.now())
      fail(410, "This collection has expired.");
    const b = await body(r);
    if (
      c.password &&
      !equal(
        c.password,
        await hmac(
          e.SESSION_SECRET || e.ADMIN_PASSWORD,
          String(b.password || ""),
        ),
      )
    )
      fail(401, "Collection password required or incorrect.");
    const known = await recipient(r, e, c);
    const owner = known || random();
    if (!known)
      await eventFor(
        e,
        "link.opened",
        c,
        "recipient",
        { folder: c.folder_root || null },
        "1=1",
        [],
      ).run();
    const sig = await hmac(
      e.SESSION_SECRET || e.ADMIN_PASSWORD,
      `${c.id}:${c.password || ""}:${owner}`,
    );
    return json({ ok: true }, 200, {
      "Set-Cookie": cookie(r, "fv_" + c.id, owner + "." + sig),
    });
  }
  if (p[3] === "requests" && !adminMode)
    fail(403, "Administrator access required.");
  const ctx = await collectionContext(r, e, id, acc),
    { c, folders, owner } = ctx;
  if (p.length === 3) {
    if (method === "GET") {
      const visible = folders
        .filter(
          (f) =>
            adminMode ||
            (within(ctx, f.id) && !permissions(c, folders, f.id).hidden),
        )
        .map((f) => ({
          ...f,
          permissions: permissions(c, folders, f.id),
          own: f.creator === owner,
          creator: undefined,
        }));
      const { password, clients, workspace, ...safe } = c;
      return json({
        ...safe,
        ...(adminMode
          ? { clients: JSON.parse(clients || "[]"), workspace }
          : {}),
        token: adminMode ? c.token : id,
        password_set: !!password,
        folders: visible,
        permissions: permissions(c, folders, c.folder_root || null),
      });
    }
    if (method === "PATCH" && adminMode) {
      const b = await body(r),
        s = settings(b, c);
      let password = c.password;
      if ("password" in b)
        password = b.password
          ? await hmac(e.SESSION_SECRET || e.ADMIN_PASSWORD, String(b.password))
          : null;
      let workspace = c.workspace;
      if ("workspace" in b) {
        if (acc.workspace) fail(403, "This key cannot move collections.");
        workspace = await workspaceFor(e, acc, b.workspace);
      }
      const changed = [
        "name",
        "description",
        "expires",
        "quota",
        "max_file",
        "create_folder",
        "rename_own",
        "upload",
        "clients",
      ].filter((k) => s[k] !== c[k]);
      if (password !== c.password) changed.push("password");
      if (workspace !== c.workspace) changed.push("workspace");
      const guard = "(SELECT revision FROM collections WHERE id=?)=?";
      const [, updated] = await e.DB.batch([
        changed.length
          ? eventFor(e, "collection.updated", c, actor, { changed }, guard, [
              c.id,
              c.revision,
            ])
          : e.DB.prepare("SELECT 1"),
        e.DB.prepare(
          "UPDATE collections SET name=?,description=?,password=?,expires=?,quota=?,max_file=?,create_folder=?,rename_own=?,upload=?,clients=?,workspace=? WHERE id=? AND revision=? AND EXISTS(SELECT 1 FROM workspaces WHERE id=?)",
        ).bind(
          s.name,
          s.description,
          password,
          s.expires,
          s.quota,
          s.max_file,
          s.create_folder,
          s.rename_own,
          s.upload,
          s.clients,
          workspace,
          c.id,
          c.revision,
          workspace,
        ),
      ]);
      if (!updated.meta.changes)
        fail(409, "Collection changed. Refresh and try again.");
      return json({ ok: true });
    }
  }
  if (p[3] === "requests" && p.length === 4 && method === "POST") {
    const b = await body(r);
    if (c.expires && c.expires < Date.now())
      fail(409, "This collection has expired. Extend it before requesting files.");
    const to =
      b.to === undefined ? JSON.parse(c.clients || "[]") : emailList(b.to, 20);
    if (!to.length)
      fail(400, "Add at least one client email address first.");
    if (to.length > 20) fail(400, "Send to at most 20 addresses.");
    if (
      b.message !== undefined &&
      b.message !== null &&
      (typeof b.message !== "string" || b.message.length > 2000)
    )
      fail(400, "The message must be text of at most 2000 characters.");
    const folder = b.folder || null;
    const permitted = permissions(c, folders, folder);
    if (permitted.hidden || !permitted.upload)
      fail(400, "Uploads are not allowed in that folder.");
    const workspace = await one(
      e,
      "SELECT w.origin, (SELECT 1 FROM smtp WHERE workspace=w.id) AS smtp FROM workspaces w WHERE w.id=?",
      c.workspace,
    );
    if (!workspace?.smtp)
      fail(409, "Set up outgoing email in the workspace settings first.");
    const statements = [];
    let token = c.token;
    if (folder) {
      const link = await one(
        e,
        "SELECT token FROM folder_links WHERE collection=? AND folder=? ORDER BY created DESC, rowid DESC LIMIT 1",
        c.id,
        folder,
      );
      token = link?.token;
      if (!token) {
        token = random();
        statements.push(
          eventFor(e, "link.created", c, actor, { folder }, LINK_GUARD, [
            folder,
            c.id,
          ]),
          e.DB.prepare(
            `INSERT INTO folder_links(token,collection,folder,created) SELECT ?,?,?,? WHERE ${LINK_GUARD}`,
          ).bind(token, c.id, folder, Date.now(), folder, c.id),
        );
      }
    }
    const link = `${workspace.origin || u.origin}/s/${token}`;
    const event = eventId();
    statements.push(
      publish(
        e,
        {
          id: event,
          type: "file.requested",
          collection: { id: c.id, name: c.name, workspace: c.workspace },
          actor,
          data: { folder, recipients: to.length },
        },
        "1=1",
      ),
      e.DB.prepare(
        "INSERT INTO deliveries(id,workspace,event,type,collection,kind,audience,target,payload,count,state,attempts,due,created) SELECT 'dlv_'||lower(hex(randomblob(12))),?,?,'file.requested',?,'email','request',value,?,1,'pending',0,?,? FROM json_each(?) WHERE EXISTS(SELECT 1 FROM events WHERE id=?)",
      ).bind(
        c.workspace,
        event,
        c.id,
        JSON.stringify({
          link,
          folder: folder ? folders.find((x) => x.id === folder).name : null,
          message: b.message || "",
        }),
        Date.now(),
        Date.now(),
        JSON.stringify(to),
        event,
      ),
    );
    await e.DB.batch(statements);
    return json({ queued: to.length }, 201);
  }
  if (p[3] === "links") {
    if (!adminMode) fail(403, "Administrator access required.");
    if (method === "POST") {
      const b = await body(r);
      if (!b.folder) fail(400, "Choose a folder.");
      permissions(c, folders, b.folder);
      const token = random();
      const [, made] = await e.DB.batch([
        eventFor(e, "link.created", c, actor, { folder: b.folder }, LINK_GUARD, [
          b.folder,
          c.id,
        ]),
        e.DB.prepare(
          `INSERT INTO folder_links(token,collection,folder,created) SELECT ?,?,?,? WHERE ${LINK_GUARD}`,
        ).bind(token, c.id, b.folder, Date.now(), b.folder, c.id),
      ]);
      if (!made.meta.changes)
        fail(409, "Folder changed. Refresh and try again.");
      return json({ token, folder: b.folder }, 201);
    }
    if (method === "GET")
      return json(
        await rows(
          e,
          "SELECT token,folder,created FROM folder_links WHERE collection=? ORDER BY created DESC LIMIT 100",
          c.id,
        ),
      );
    if (method === "DELETE" && p[4]) {
      const link = await one(
        e,
        "SELECT folder FROM folder_links WHERE token=? AND collection=?",
        p[4],
        c.id,
      );
      if (link)
        await e.DB.batch([
          eventFor(
            e,
            "link.revoked",
            c,
            actor,
            { folder: link.folder },
            "EXISTS(SELECT 1 FROM folder_links WHERE token=? AND collection=?)",
            [p[4], c.id],
          ),
          e.DB.prepare(
            "DELETE FROM folder_links WHERE token=? AND collection=?",
          ).bind(p[4], c.id),
        ]);
      return json({ ok: true });
    }
  }
  if (p[3] === "folders") {
    const target = p[4];
    if (method === "POST" && !target) {
      const b = await body(r),
        parent = b.parent || c.folder_root || null;
      authorize(ctx, parent, "create_folder", adminMode);
      if (folders.length >= 200)
        fail(409, "Limit of 200 folders per collection reached.");
      let depth = 0;
      for (let f = parent; f; f = folders.find((x) => x.id === f)?.parent)
        if (++depth >= 19) fail(400, "Maximum folder depth reached.");
      const fid = random().slice(0, 24);
      const folderName = name(b.name);
      const guard =
        "(SELECT revision FROM collections WHERE id=?)=? AND (SELECT count(*) FROM folders WHERE collection=?)<200";
      const args = [c.id, c.revision, c.id];
      const [, inserted] = await e.DB.batch([
        eventFor(
          e,
          "folder.created",
          c,
          actor,
          { folder: { id: fid, name: folderName, parent } },
          guard,
          args,
        ),
        e.DB.prepare(
          `INSERT INTO folders(id,collection,parent,name,creator) SELECT ?,?,?,?,? WHERE ${guard}`,
        ).bind(fid, c.id, parent, folderName, owner, ...args),
      ]);
      if (!inserted.meta.changes)
        fail(409, "Collection changed. Refresh and try again.");
      return json({ id: fid }, 201);
    }
    const f = folders.find((x) => x.id === target);
    if (!f) fail(404, "Folder not found.");
    if (method === "PATCH") {
      const b = await body(r);
      authorize(ctx, f.id, "rename_own", adminMode);
      if (
        !adminMode &&
        (f.creator !== owner || Object.keys(b).some((k) => k !== "name"))
      )
        fail(403, "You can only rename folders you created.");
      const parent = "parent" in b ? b.parent || null : f.parent;
      if (parent) permissions(c, folders, parent);
      let cursor = parent;
      while (cursor) {
        if (cursor === f.id) fail(400, "Cannot move a folder into itself.");
        cursor = folders.find((x) => x.id === cursor)?.parent;
      }
      const revised = folders.map((x) =>
        x.id === f.id ? { ...x, parent } : x,
      );
      for (const x of revised) permissions(c, revised, x.id);
      const changes = {
        ...f,
        parent,
        name: "name" in b ? name(b.name) : f.name,
      };
      for (const k of ["upload", "create_folder", "rename_own", "hidden"])
        if (k in b) {
          if (b[k] !== null && typeof b[k] !== "boolean")
            fail(400, "Invalid permission.");
          changes[k] = b[k] === null ? null : Number(b[k]);
        }
      if (changes.hidden === null) changes.hidden = 0;
      // Serialize competing moves and permission edits with an optimistic snapshot check.
      const differs = ["parent", "name", "upload", "create_folder", "rename_own", "hidden"].some(
        (k) => (changes[k] ?? null) !== (f[k] ?? null),
      );
      const guard =
        "EXISTS(SELECT 1 FROM folders WHERE id=?) AND (SELECT revision FROM collections WHERE id=?)=?";
      const [, result] = await e.DB.batch([
        differs
          ? eventFor(
              e,
              "folder.updated",
              c,
              actor,
              {
                folder: { id: f.id, name: changes.name, parent: changes.parent },
                previous: { name: f.name, parent: f.parent },
              },
              guard,
              [f.id, c.id, c.revision],
            )
          : e.DB.prepare("SELECT 1"),
        e.DB.prepare(
          "UPDATE folders SET parent=?,name=?,upload=?,create_folder=?,rename_own=?,hidden=? WHERE id=? AND (SELECT revision FROM collections WHERE id=?)=?",
        ).bind(
          changes.parent,
          changes.name,
          changes.upload,
          changes.create_folder,
          changes.rename_own,
          changes.hidden,
          f.id,
          c.id,
          c.revision,
        ),
      ]);
      if (!result.meta.changes)
        fail(409, "Folders changed. Refresh and try again.");
      return json({ ok: true });
    }
    if (method === "DELETE") {
      if (!adminMode) fail(403, "Only administrators can delete folders.");
      if (
        folders.some((x) => x.parent === f.id) ||
        (await one(e, "SELECT id FROM uploads WHERE folder=? LIMIT 1", f.id))
      )
        fail(409, "Move or delete the contents first.");
      const empty =
        "EXISTS(SELECT 1 FROM folders WHERE id=?) AND NOT EXISTS(SELECT 1 FROM folders WHERE parent=?) AND NOT EXISTS(SELECT 1 FROM uploads WHERE folder=?)";
      const [, deleted] = await e.DB.batch([
        eventFor(
          e,
          "folder.deleted",
          c,
          actor,
          { folder: { id: f.id, name: f.name } },
          empty,
          [f.id, f.id, f.id],
        ),
        e.DB.prepare(
          `DELETE FROM folders WHERE id=? AND ${empty}`,
        ).bind(f.id, f.id, f.id, f.id),
      ]);
      if (!deleted.meta.changes) fail(409, "Move or delete the contents first.");
      return json({ ok: true });
    }
  }
  if (p[3] === "files" && p.length === 4 && method === "GET") {
    const folder = u.searchParams.get("folder") || c.folder_root || null;
    if (!adminMode && !within(ctx, folder))
      fail(403, "This link does not allow access to that folder.");
    const permission = permissions(c, folders, folder);
    if (!adminMode && permission.hidden) fail(404, "Folder not found.");
    const files = await rows(
      e,
      `SELECT id,name,size,created FROM uploads WHERE collection=? AND folder IS ? AND state='complete' ${adminMode ? "" : "AND owner=?"} AND id>? ORDER BY id LIMIT 51`,
      ...[
        c.id,
        folder,
        ...(adminMode ? [] : [owner]),
        u.searchParams.get("after") || "",
      ],
    );
    return json(files);
  }
  if (p[3] === "files" && p[4]) {
    if (!adminMode) fail(403, "Administrator access required.");
    const file = await one(
      e,
      "SELECT * FROM uploads WHERE id=? AND collection=? AND state='complete'",
      p[4],
      c.id,
    );
    if (!file) fail(404, "File not found.");
    if (method === "DELETE") {
      await e.FILES.delete(file.object_key);
      const guard =
        "EXISTS(SELECT 1 FROM uploads WHERE id=? AND state='complete')";
      await e.DB.batch([
        eventFor(
          e,
          "file.deleted",
          c,
          actor,
          {
            file: {
              id: file.id,
              name: file.name,
              size: file.size,
              folder: file.folder,
            },
          },
          guard,
          [file.id],
        ),
        e.DB.prepare("DELETE FROM uploads WHERE id=?").bind(file.id),
      ]);
      return json({ ok: true });
    }
    if (method === "PATCH") {
      const b = await body(r);
      const destination = "folder" in b ? b.folder || null : file.folder;
      permissions(c, folders, destination);
      const newName = "name" in b ? name(b.name) : file.name;
      if (newName === file.name && destination === file.folder)
        return json({ ok: true });
      const guard =
        "EXISTS(SELECT 1 FROM uploads WHERE id=? AND state='complete' AND name=? AND folder IS ?)";
      const args = [file.id, file.name, file.folder];
      const [, moved] = await e.DB.batch([
        eventFor(
          e,
          "file.updated",
          c,
          actor,
          {
            file: { id: file.id, name: newName, folder: destination },
            previous: { name: file.name, folder: file.folder },
          },
          guard,
          args,
        ),
        e.DB.prepare(
          "UPDATE uploads SET name=?,folder=? WHERE id=? AND state='complete' AND name=? AND folder IS ?",
        ).bind(newName, destination, ...args),
      ]);
      if (!moved.meta.changes)
        fail(409, "File changed. Refresh and try again.");
      return json({ ok: true });
    }
    if (method === "GET") {
      if (
        u.searchParams.get("download") !== "1" &&
        u.searchParams.get("preview") !== "1"
      )
        return json({ url: u.origin + u.pathname + "?download=1" });
      const object = await e.FILES.get(file.object_key);
      if (!object) fail(404, "Stored file not found.");
      const mimeTypes = {
        png: "image/png",
        jpg: "image/jpeg",
        jpeg: "image/jpeg",
        gif: "image/gif",
        webp: "image/webp",
        avif: "image/avif",
      };
      const extension = file.name.split(".").pop().toLowerCase();
      const mime = Object.hasOwn(mimeTypes,extension) ? mimeTypes[extension] : null;
      const preview = u.searchParams.get("preview") === "1";
      if (preview && (!mime || file.size > 10000000))
        fail(400, "Preview unavailable for this file.");
      return new Response(object.body, {
        headers: {
          "Content-Type": preview ? mime : "application/octet-stream",
          "Content-Length": String(object.size),
          "Content-Disposition": `${preview ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(file.name)}`,
          "Cache-Control": "private, no-store",
        },
      });
    }
  }
  if (p[3] === "uploads") {
    if (method === "POST" && !p[4]) {
      const b = await body(r),
        folder = b.folder || c.folder_root || null;
      authorize(ctx, folder, "upload", adminMode);
      const size = integer(b.size, 1, c.max_file),
        uid = random().slice(0, 24),
        key = `uploads/${c.id}/${uid}`,
        now = Date.now();
      const inserted = await run(
        e,
        "INSERT INTO uploads(id,collection,folder,owner,name,size,object_key,expires,created) SELECT ?,?,?,?,?,?,?,?,? WHERE (SELECT coalesce(sum(size),0) FROM uploads WHERE collection=?) + ? <= ? AND (SELECT coalesce(sum(size),0) FROM uploads) + ? <= ?",
        uid,
        c.id,
        folder,
        owner,
        name(b.name),
        size,
        key,
        now + 3600000,
        now,
        c.id,
        size,
        c.quota,
        size,
        Number(e.STORAGE_LIMIT_BYTES || 8000000000),
      );
      if (!inserted.meta.changes) {
        await eventFor(
          e,
          "quota.reached",
          c,
          actor,
          { requested: size },
          "1=1",
          [],
          `quota:${c.id}:${new Date().toISOString().slice(0, 10)}`,
        ).run();
        fail(409, "Storage quota reached, including reserved uploads.");
      }
      try {
        const mp = await e.FILES.createMultipartUpload(key);
        await run(
          e,
          "UPDATE uploads SET multipart=? WHERE id=?",
          mp.uploadId,
          uid,
        );
      } catch (error) {
        await run(e, "DELETE FROM uploads WHERE id=?", uid);
        throw error;
      }
      return json(
        { id: uid, part_size: PART, parts: Math.ceil(size / PART) },
        201,
      );
    }
    const up = await one(
      e,
      "SELECT * FROM uploads WHERE id=? AND collection=?",
      p[4] || "",
      c.id,
    );
    if (!up || (!adminMode && up.owner !== owner))
      fail(404, "Upload not found.");
    authorize(ctx, up.folder, "upload", adminMode);
    if (up.state === "complete" && p[5] === "complete" && method === "POST")
      return json({ ok: true });
    if (up.expires < Date.now()) fail(410, "Upload authorization expired.");
    if (p[5] === "part" && method === "POST") {
      if (up.state !== "pending") fail(409, "Upload is being completed.");
      const b = await body(r),
        part = integer(b.part, 1, Math.ceil(up.size / PART)),
        size = Math.min(PART, up.size - (part - 1) * PART);
      return json({ url: u.origin + u.pathname + "?part=" + part, size });
    }
    if (p[5] === "part" && method === "PUT") {
      if (up.state !== "pending") fail(409, "Upload is being completed.");
      const part = integer(
        Number(u.searchParams.get("part")),
        1,
        Math.ceil(up.size / PART),
      );
      const expected = Math.min(PART, up.size - (part - 1) * PART);
      if (!r.headers.has("content-length"))
        fail(411, "Content-Length is required.");
      if (Number(r.headers.get("content-length")) !== expected || !r.body)
        fail(400, "Part size does not match the reserved size.");
      // Pass the fixed-length HTTP body directly to R2. Never buffer file contents in JS.
      const uploaded = await e.FILES.resumeMultipartUpload(
        up.object_key,
        up.multipart,
      ).uploadPart(part, r.body);
      return json({ partNumber: uploaded.partNumber, etag: uploaded.etag });
    }
    if (p[5] === "complete" && method === "POST") {
      const b = await body(r);
      if (
        !Array.isArray(b.parts) ||
        b.parts.length !== Math.ceil(up.size / PART) ||
        b.parts.some(
          (x, i) =>
            !x ||
            x.partNumber !== i + 1 ||
            typeof x.etag !== "string" ||
            x.etag.length > 256,
        )
      )
        fail(400, "Invalid part manifest.");
      const claimed = await run(
        e,
        "UPDATE uploads SET state='completing' WHERE id=? AND state IN ('pending','completing')",
        up.id,
      );
      if (!claimed.meta.changes)
        fail(409, "Upload is no longer available for completion.");
      let object = await e.FILES.head(up.object_key);
      if (!object) {
        try {
          await e.FILES.resumeMultipartUpload(
            up.object_key,
            up.multipart,
          ).complete(b.parts);
        } catch (error) {
          object = await e.FILES.head(up.object_key);
          if (!object) throw error;
        }
        object = await e.FILES.head(up.object_key);
      }
      if (!object || object.size !== up.size) {
        await e.FILES.delete(up.object_key);
        await run(e, "DELETE FROM uploads WHERE id=?", up.id);
        fail(400, "Uploaded size does not match reserved size.");
      }
      const guard =
        "EXISTS(SELECT 1 FROM uploads WHERE id=? AND state='completing')";
      await e.DB.batch([
        eventFor(
          e,
          "file.uploaded",
          c,
          actor,
          {
            file: { id: up.id, name: up.name, size: up.size, folder: up.folder },
          },
          guard,
          [up.id],
        ),
        e.DB.prepare(
          "UPDATE uploads SET state='complete' WHERE id=? AND state='completing'",
        ).bind(up.id),
      ]);
      return json({ ok: true });
    }
    if (method === "DELETE") {
      if (up.state !== "pending")
        fail(409, "Only pending uploads can be cancelled.");
      const claimed = await run(
        e,
        "UPDATE uploads SET state='cancelling' WHERE id=? AND state='pending'",
        up.id,
      );
      if (!claimed.meta.changes)
        fail(409, "Upload state changed. Refresh and try again.");
      await e.FILES.resumeMultipartUpload(up.object_key, up.multipart).abort();
      await e.FILES.delete(up.object_key);
      await run(e, "DELETE FROM uploads WHERE id=?", up.id);
      return json({ ok: true });
    }
  }
  fail(405, "Unsupported operation.");
}
export async function cleanup(e) {
  await ensureMigrated(e.DB);
  const expired = await rows(
    e,
    "SELECT * FROM uploads WHERE state!='complete' AND expires<? LIMIT 5",
    Date.now() - 600000,
  );
  for (const up of expired) {
    try {
      if (up.multipart)
        await e.FILES.resumeMultipartUpload(
          up.object_key,
          up.multipart,
        ).abort();
      await e.FILES.delete(up.object_key);
      await run(
        e,
        "DELETE FROM uploads WHERE id=? AND state!='complete'",
        up.id,
      );
    } catch {
      /* Keep reservation and retry next run. R2 lifecycle is the fallback. */
    }
  }
  await e.DB.batch([
    e.DB.prepare(
      "DELETE FROM sessions WHERE id IN (SELECT id FROM sessions WHERE expires<? LIMIT 200)",
    ).bind(Date.now()),
    e.DB.prepare(
      "DELETE FROM attempts WHERE id IN (SELECT id FROM attempts WHERE expires<? LIMIT 200)",
    ).bind(Date.now()),
  ]);
}
// Only successful changes that may have published an event trigger a quick delivery attempt.
function mayDispatch(r, p) {
  if (["GET", "HEAD"].includes(r.method) || p[1] === "session") return false;
  if (p[5] === "part" || (p[3] === "uploads" && r.method === "POST" && !p[4]))
    return false;
  return !(p[1] === "workspaces" && p[3] === "smtp" && p[4] === "test");
}
async function tick(event, e) {
  const minute = new Date(event?.scheduledTime ?? Date.now()).getUTCMinutes();
  const step = async (fn) => {
    try {
      await fn();
    } catch (error) {
      console.error("scheduled step failed:", error?.message);
    }
  };
  await step(() => ensureMigrated(e.DB));
  if (minute === 0) {
    await step(() => cleanup(e));
    await step(() => purge(e));
    await step(() => schedule(e));
    await step(() => dispatch(e, { limit: 5 }));
  } else {
    if (minute % 10 === 0) await step(() => schedule(e));
    await step(() => dispatch(e, { limit: 15 }));
  }
}
export default {
  async fetch(r, e, ctx) {
    try {
      const path = new URL(r.url).pathname;
      const response = path.startsWith("/api/")
        ? await api(r, e)
        : await e.ASSETS.fetch(r);
      if (
        ctx?.waitUntil &&
        path.startsWith("/api/") &&
        response.status < 400 &&
        mayDispatch(r, path.split("/").filter(Boolean))
      )
        ctx.waitUntil(dispatch(e, { limit: 3 }).catch(() => {}));
      const result = new Response(response.body, response);
      result.headers.set("X-Content-Type-Options", "nosniff");
      result.headers.set("Referrer-Policy", "no-referrer");
      result.headers.set(
        "Content-Security-Policy",
        "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'",
      );
      return result;
    } catch (error) {
      const text = String(error);
      const folderConflict = /UNIQUE[^\n]*(folder_names|folders)/i.test(text);
      return json(
        {
          error: error.status
            ? error.message
            : folderConflict
              ? "A folder with that name already exists."
              : text.includes("UNIQUE")
                ? "That conflicts with something that already exists. Refresh and try again."
                : "Request failed. Please retry.",
        },
        error.status || (text.includes("UNIQUE") ? 409 : 500),
      );
    }
  },
  scheduled(event, e, ctx) {
    ctx.waitUntil(tick(event, e));
  },
};
