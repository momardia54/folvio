import { readFile, readdir } from "node:fs/promises";
import { Miniflare } from "./harness.js";
export async function setup(t, { migrate = true, limit = 100000 } = {}) {
  const password = crypto.randomUUID();
  const mf = new Miniflare({
    bindings: {
      ADMIN_USERNAME: "admin",
      ADMIN_PASSWORD: password,
      STORAGE_LIMIT_BYTES: String(limit),
    },
  });
  t.after(() => mf.dispose());
  if (migrate)
    for (const file of (await readdir("migrations")).sort())
      await mf.DB.exec(await readFile("migrations/" + file, "utf8"));
  const raw = async (path, method, data, headers) => {
    const r = await mf.dispatchFetch("https://test.example/api/" + path, {
      method,
      headers: { "content-type": "application/json", ...headers },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    return {
      status: r.status,
      data: await r.json(),
      cookie: r.headers.get("set-cookie")?.split(";")[0],
    };
  };
  let adminCookie = "";
  const req = (path, method = "GET", data, cookie = adminCookie) =>
    raw(path, method, data, { cookie: cookie || "" });
  const bearer = (key) => (path, method = "GET", data) =>
    raw(path, method, data, { authorization: "Bearer " + key });
  if (migrate)
    adminCookie = (await req("session", "POST", { username: "admin", password }))
      .cookie;
  const all = async (sql, ...a) =>
    (await mf.DB.prepare(sql).bind(...a).all()).results;
  return { mf, req, bearer, all, password, adminCookie };
}
// Finishes an upload through the R2 double, returning the complete response.
export async function finish(mf, req, base, id, cookie, calls = 1) {
  const row = await mf.DB.prepare("SELECT * FROM uploads WHERE id=?").bind(id).first();
  const part = await mf.FILES.resumeMultipartUpload(row.object_key, row.multipart).uploadPart(
    1,
    new Uint8Array(row.size),
  );
  return Promise.all(
    Array.from({ length: calls }, () =>
      req(base + "/uploads/" + id + "/complete", "POST", { parts: [part] }, cookie),
    ),
  );
}
