// Regenerates assets/screenshots/*.png against a local Miniflare copy of Folvio with fictional data.
// Run `npm run build` first (it creates dist/), then `node scripts/screenshots.mjs`.
import { readFile, mkdir } from "node:fs/promises";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import puppeteer from "puppeteer-core";
import { renderRequest } from "../src/email.js";
import { LOGO_CID, LOGO_PNG } from "../src/logo.js";

const out = "assets/screenshots/";
const password = crypto.randomUUID();
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const mf = new Miniflare(
  convertV4MiniflareOptions({
    modules: true,
    scriptPath: "dist/index.js",
    compatibilityDate: "2026-01-01",
    d1Databases: ["DB"],
    r2Buckets: ["FILES"],
    bindings: { ADMIN_USERNAME: "admin", ADMIN_PASSWORD: password },
    serviceBindings: {
      ASSETS: async (r) => {
        const path = new URL(r.url).pathname;
        const file = ["/app.js", "/workspace.js", "/style.css", "/favicon.svg"].includes(path)
          ? path
          : "/index.html";
        return new Response(await readFile("public" + file), {
          headers: {
            "content-type": file.endsWith(".js")
              ? "text/javascript"
              : file.endsWith(".css")
                ? "text/css"
                : file.endsWith(".svg")
                  ? "image/svg+xml"
                  : "text/html",
          },
        });
      },
    },
  }),
);
let browser;
try {
  await mkdir(out, { recursive: true });
  const db = await mf.getD1Database("DB");
  const origin = (await mf.ready).origin;
  browser = await puppeteer.launch({
    headless: true,
    executablePath:
      process.env.CHROME_PATH ||
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });
  await page.goto(origin);
  await page.waitForSelector("#login");
  await page.type("[name=username]", "admin");
  await page.type("[name=password]", password);
  await page.click("#login button");
  await page.waitForSelector("#new");

  const api = (path, method = "GET", data) =>
    page.evaluate(
      async (path, method, data) => {
        const r = await fetch("/api/" + path, {
          method,
          headers: data ? { "Content-Type": "application/json" } : {},
          body: data ? JSON.stringify(data) : undefined,
        });
        const b = await r.json();
        if (!r.ok) throw new Error(path + ": " + b.error);
        return b;
      },
      path,
      method,
      data,
    );
  // Uploads through the same multipart flow the app uses; images are drawn on a canvas.
  const upload = (p, base, folder, name, spec) =>
    p.evaluate(
      async (base, folder, name, spec) => {
        const call = async (path, data) => {
          const r = await fetch("/api/" + path, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(data),
          });
          const b = await r.json();
          if (!r.ok) throw new Error(path + ": " + b.error);
          return b;
        };
        let blob;
        if (spec.kind) {
          const c = document.createElement("canvas");
          c.width = 480;
          c.height = 320;
          const g = c.getContext("2d");
          const h = spec.hue;
          if (spec.kind === "mark") {
            g.fillStyle = `hsl(${h} 25% 96%)`;
            g.fillRect(0, 0, 480, 320);
            g.fillStyle = `hsl(${h} 55% 38%)`;
            g.beginPath();
            g.roundRect(150, 60, 180, 180, 44);
            g.fill();
            g.fillStyle = `hsl(${h} 60% 90%)`;
            g.fillRect(200, 100, 80, 20);
            g.fillRect(200, 100, 24, 100);
            g.fillRect(200, 140, 60, 18);
            g.fillStyle = `hsl(${(h + 40) % 360} 70% 60%)`;
            g.fillRect(260, 190, 34, 22);
          } else if (spec.kind === "photo") {
            const s = g.createLinearGradient(0, 0, 0, 320);
            s.addColorStop(0, `hsl(${h} 70% 72%)`);
            s.addColorStop(0.6, `hsl(${(h + 30) % 360} 80% 82%)`);
            s.addColorStop(1, `hsl(${(h + 30) % 360} 60% 90%)`);
            g.fillStyle = s;
            g.fillRect(0, 0, 480, 320);
            g.fillStyle = `hsl(${(h + 30) % 360} 90% 78%)`;
            g.beginPath();
            g.arc(340, 110, 38, 0, 7);
            g.fill();
            for (const [i, lightness] of [[0, 42], [1, 32], [2, 24]]) {
              g.fillStyle = `hsl(${h + 120} 30% ${lightness}%)`;
              g.beginPath();
              g.moveTo(0, 250 - i * 30);
              g.bezierCurveTo(120, 170 - i * 20, 260, 300 - i * 40, 480, 200 - i * 20);
              g.lineTo(480, 320);
              g.lineTo(0, 320);
              g.fill();
            }
          } else {
            g.fillStyle = `hsl(${h} 30% 94%)`;
            g.fillRect(0, 0, 480, 320);
            for (let x = 0; x < 8; x++)
              for (let y = 0; y < 5; y++) {
                g.fillStyle = `hsl(${(h + x * 9 + y * 14) % 360} 55% ${52 + ((x + y) % 3) * 10}%)`;
                g.beginPath();
                g.arc(30 + x * 60, 32 + y * 64, 22 - ((x * y) % 5), 0, 7);
                g.fill();
              }
          }
          blob = await new Promise((r) =>
            c.toBlob(r, /\.jpe?g$/i.test(name) ? "image/jpeg" : "image/png", 0.9),
          );
        } else blob = new Blob([spec.text.repeat(40)], { type: "application/octet-stream" });
        const init = await call(base + "/uploads", { folder, name, size: blob.size });
        const parts = [];
        for (let n = 1; n <= init.parts; n++) {
          const auth = await call(base + "/uploads/" + init.id + "/part", { part: n });
          const r = await fetch(auth.url, {
            method: "PUT",
            body: blob.slice((n - 1) * init.part_size, n * init.part_size),
          });
          parts.push(await r.json());
        }
        await call(base + "/uploads/" + init.id + "/complete", { parts });
      },
      base,
      folder,
      name,
      spec,
    );

  // ---- seed ----
  const north = "default",
    team = ["maya@northlight.example.com", "ben@northlight.example.com"];
  await api("workspaces/default", "PATCH", { name: "Northlight Studio", notify_emails: team });
  const harbor = (await api("workspaces", "POST", { name: "Harbor & Co" })).id;
  await api(`workspaces/${north}/smtp`, "PUT", {
    host: "smtp.example.com",
    port: 587,
    username: "mailer@northlight.example.com",
    password: "not-a-real-password",
    from_name: "Northlight Studio",
    from_email: "files@northlight.example.com",
    reply_to: "hello@northlight.example.com",
    origin: "https://files.northlight.example.com",
  });
  const col = async (name, description, ws = north, extra = {}) =>
    (await api("collections", "POST", { name, description, workspace: ws, ...extra })).id;
  const brand = await col("Brand identity", "Logos, colours and photography for the 2027 refresh", north, {
    clients: ["priya@clientco.example.com", "tom@clientco.example.com"],
  });
  const onboarding = await col("Client onboarding", "Contracts and access details from new clients", north, {
    clients: ["priya@clientco.example.com"],
  });
  const web = await col("Website redesign", "Wireframes, copy and page assets");
  await col("Q4 campaign", "Banners and social cards for the winter launch");
  await col("Packaging samples", "Dielines and print proofs");
  await col("Annual report 2026", "Charts, photography and signed-off copy");
  await col("Harbor catalog", "Product shots for the spring catalog", harbor);
  await col("Press kit", "Logos and approved boilerplate", harbor);
  const folder = async (id, name, parent = null) =>
    (await api(`collections/${id}/folders`, "POST", { name, parent })).id;
  const logos = await folder(brand, "Logos"),
    primary = await folder(brand, "Primary marks", logos),
    icons = await folder(brand, "Icons", logos),
    photos = await folder(brand, "Photography"),
    guides = await folder(brand, "Guidelines");
  await folder(brand, "Print", guides);
  const base = (id) => "collections/" + id;
  const imgs = [
    [primary, "Northlight primary.png", "mark", 232],
    [primary, "Northlight stacked.png", "mark", 205],
    [primary, "Northlight mono.png", "mark", 250],
    [logos, "Wordmark light.png", "mark", 190],
    [logos, "Wordmark dark.png", "mark", 215],
    [icons, "App icon.png", "mark", 160],
    [photos, "Studio at dawn.jpg", "photo", 18],
    [photos, "Team workshop.jpg", "photo", 200],
    [photos, "Material samples.jpg", "photo", 340],
    [photos, "Office entrance.jpg", "photo", 260],
    [photos, "Colour palette.png", "pattern", 20],
  ];
  for (const [f, name, kind, hue] of imgs)
    await upload(page, base(brand), f, name, { kind, hue });
  await upload(page, base(brand), guides, "Brand guidelines v3.pdf", { text: "Brand guidelines. " });
  await upload(page, base(web), null, "Homepage wireframes.pdf", { text: "Wireframes. " });
  await upload(page, base(web), null, "Hero banner.jpg", { kind: "photo", hue: 190 });
  await folder(web, "Copy decks");
  // a client uploads, and an API key creates a folder
  const token = (await api(base(onboarding))).token;
  const guest = await (await browser.createBrowserContext()).newPage();
  await guest.goto(origin + "/s/" + token);
  await guest.waitForSelector("#upload");
  await upload(guest, "share/" + token, null, "Signed agreement.pdf", { text: "Agreement. " });
  await upload(guest, "share/" + token, null, "Company logo.png", { kind: "mark", hue: 12 });
  await guest.close();
  const key = (await api("keys", "POST", { name: "Zapier", workspace: north })).key;
  await mf.dispatchFetch(origin + `/api/collections/${web}/folders`, {
    method: "POST",
    headers: { authorization: "Bearer " + key, "content-type": "application/json" },
    body: JSON.stringify({ name: "Exports" }),
  });
  await api("keys", "POST", { name: "Zapier (older)", workspace: north });
  await api(`workspaces/${north}/notifications`, "PUT", {
    rules: [
      ["file.uploaded", 1, 1],
      ["collection.expiring", 1, 1],
      ["quota.reached", 1, 0],
      ["collection.created", 1, 1],
      ["folder.created", 0, 0],
    ].map(([event, t, c]) => ({ event, team: !!t, client: !!c })),
  });
  await api(`workspaces/${north}/webhooks`, "POST", {
    url: "https://hooks.example.com/folvio",
    events: ["file.uploaded", "collection.created", "quota.reached"],
  });
  await api(`workspaces/${north}/webhooks`, "POST", {
    url: "https://automations.example.com/n8n/webhook/folvio-all",
    events: ["*"],
  });
  await api(`collections/${brand}/requests`, "POST", {
    to: ["priya@clientco.example.com", "tom@clientco.example.com"],
    folder: photos,
    message: "Hi Priya, please send the product photos for the spring shoot when you can.",
  });
  await api(`workspaces/${harbor}/webhooks`, "POST", { url: "https://hooks.example.com/harbor", events: ["*"] });

  // ---- freeze the activity so the shots are stable and believable ----
  await wait(3000);
  const now = Date.now();
  await db.prepare("UPDATE events SET dispatched=1").run();
  await db.prepare("DELETE FROM deliveries").run();
  const max = (await db.prepare("SELECT max(seq) AS m FROM events").first()).m;
  await db
    .prepare("UPDATE events SET created=? - (?-seq)*540000")
    .bind(now - 120000, max)
    .run();
  const hook = (await db.prepare("SELECT id FROM webhooks WHERE url=?").bind("https://hooks.example.com/folvio").first()).id;
  const evs = (await db.prepare("SELECT id,type,collection,created FROM events WHERE workspace=? ORDER BY seq DESC").bind(north).all()).results;
  const insert = db.prepare(
    "INSERT INTO deliveries(id,workspace,event,type,collection,kind,audience,target,count,state,attempts,due,error,created,updated) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
  );
  const rows = [];
  let n = 0;
  const add = (ev, kind, audience, target, count, state, attempts, error, due) =>
    rows.push(
      insert.bind(
        "dlv_" + ++n,
        north,
        ev.id,
        ev.type,
        ev.collection,
        kind,
        audience,
        target,
        count,
        state,
        attempts,
        due ?? ev.created,
        error ?? null,
        ev.created + 60000,
        ev.created + 90000,
      ),
    );
  const uploads = evs.filter((e) => e.type === "file.uploaded");
  const requested = evs.find((e) => e.type === "file.requested");
  const createdEv = evs.filter((e) => e.type === "collection.created");
  for (const to of ["priya@clientco.example.com", "tom@clientco.example.com"])
    add(requested, "email", "request", to, 1, "done", 1);
  uploads.slice(0, 2).forEach((ev, i) => {
    add(ev, "email", "team", team[0], i ? 1 : 3, "done", 1);
    add(ev, "webhook", "webhook", hook, 1, "done", 1);
  });
  add(uploads[0], "email", "client", "priya@clientco.example.com", 2, "done", 1);
  add(uploads[2], "webhook", "webhook", hook, 1, "failed", 6, "HTTP 502");
  add(uploads[3], "webhook", "webhook", hook, 1, "pending", 2, "HTTP 503", now + 8 * 60000);
  add(createdEv[0], "webhook", "webhook", hook, 1, "done", 1);
  add(createdEv[1], "email", "team", team[1], 1, "failed", 6, "Mailbox unavailable: 550 5.1.1 Recipient address rejected");
  await db.batch(rows);

  // ---- shots ----
  const clearToast = () => page.evaluate(() => (document.querySelector("#notice").textContent = ""));
  const shot = async (name, options = {}) => {
    await page.waitForNetworkIdle({ idleTime: 400 });
    await clearToast();
    await page.screenshot({ path: out + name, ...options });
  };
  const press = async (selector) => {
    await page.waitForSelector(selector);
    await page.evaluate((s) => document.querySelector(s).click(), selector);
  };
  // The sidebar is fixed, so size the window to the page instead of taking a full-page shot.
  const fit = async (name, minimum = 700, maximum = 1600) => {
    await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });
    const height = await page.evaluate(() => document.querySelector(".main").scrollHeight);
    await page.setViewport({ width: 1440, height: Math.max(minimum, Math.min(height, maximum)), deviceScaleFactor: 2 });
    await shot(name);
    await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });
  };
  const open = async () => {
    await wait(500);
    await press("#nav-collections");
    await wait(500);
    await page.waitForSelector("[data-collection]");
    await page.evaluate(() => {
      [...document.querySelectorAll("[data-collection]")]
        .find((el) => el.textContent.includes("Brand identity"))
        .click();
    });
    await page.waitForSelector("#request");
    await page.evaluate((id) => document.querySelector(`[data-folder="${id}"]`).click(), photos);
    await page.waitForSelector(".file-preview");
  };
  await page.reload();
  await page.waitForSelector("#workspace");
  await page.select("#workspace", north);
  await page.waitForSelector("[data-collection]");
  await open();
  await page.waitForFunction(() => [...document.images].every((i) => i.complete));
  await shot("dashboard.png");
  await page.click("#theme");
  await shot("dashboard-dark.png");
  await page.click("#theme");

  await press("#nav-notifications");
  await page.waitForSelector("#rules-form");
  await fit("notifications.png");
  await press("#nav-webhooks");
  await page.waitForSelector("[data-test]");
  await fit("webhooks.png", 560);
  await press("#nav-activity");
  await press("#tab-deliveries");
  await page.waitForSelector("#state-filter");
  await fit("activity.png", 700, 900);

  await open();
  await page.click('[data-folder="' + photos + '"]');
  await page.waitForSelector("#folder-request");
  await page.click("#folder-request");
  await page.waitForSelector("dialog [name=message]");
  await page.type(
    "dialog [name=message]",
    "Hi Priya, please send the product photos for the spring shoot when you can.",
  );
  await page.waitForNetworkIdle({ idleTime: 300 });
  const box = await (await page.$("dialog")).boundingBox();
  await page.screenshot({
    path: out + "request.png",
    clip: {
      x: Math.max(0, box.x - 40),
      y: Math.max(0, box.y - 40),
      width: Math.min(1440, box.width + 80),
      height: box.height + 80,
    },
  });
  await page.click("#cancel");

  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2 });
  await page.click("#nav-collections");
  await page.waitForSelector("[data-collection]");
  await shot("mobile.png");
  await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });

  const mail = renderRequest({
    workspace: "Northlight Studio",
    collection: "Brand identity",
    folder: "Photography",
    link: "https://files.northlight.example.com/s/3f9c1a7e2b4d",
    message: "Hi Priya, please send the product photos for the spring shoot when you can.",
  });
  const sheet = await browser.newPage();
  await sheet.setViewport({ width: 640, height: 700, deviceScaleFactor: 2 });
  await sheet.setContent(mail.html.replace("cid:" + LOGO_CID, "data:image/png;base64," + LOGO_PNG));
  const card = await (await sheet.$("table table")).boundingBox();
  await sheet.screenshot({
    path: out + "email.png",
    clip: { x: card.x - 16, y: card.y - 16, width: card.width + 32, height: card.height + 32 },
  });
  console.log("Screenshots written to " + out);
} finally {
  await browser?.close();
  await mf.dispose();
}
