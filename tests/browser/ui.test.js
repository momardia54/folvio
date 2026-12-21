import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir, mkdir } from "node:fs/promises";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import puppeteer from "puppeteer-core";
test("desktop and mobile collection wizard, folder controls, recipient permissions", async () => {
  const password = crypto.randomUUID();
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
    const db = await mf.getD1Database("DB");
    browser = await puppeteer.launch({
      headless: true,
      executablePath:
        process.env.CHROME_PATH ||
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    });
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    const origin = (await mf.ready).origin;
    await page.goto(origin);
    await page.waitForSelector("#login");
    await page.type("[name=username]", "admin");
    await page.type("[name=password]", password);
    await page.click("#login button");
    await page.waitForSelector("#new");
    await page.click("#new");
    await page.type("[name=name]", "Harbor Studio");
    await page.type("[name=description]", "Project files");
    await page.click("#wizard .primary");
    await page.waitForSelector("[name=quota_mb]");
    await page.click("#wizard .primary");
    await page.waitForSelector("#draft-add");
    async function add(name, parent = "") {
      await page.click("#draft-add");
      await page.waitForSelector("dialog[open]");
      await page.type("dialog [name=name]", name);
      if (parent) await page.select("dialog [name=parent]", parent);
      await page.click("#modal-form .primary");
      await page.waitForSelector("dialog[open]", { hidden: true });
    }
    await add("Branding");
    const parent = await page.$eval("[data-draft]", (e) => e.dataset.draft);
    await add("Logos", parent);
    await page.click("#wizard .primary");
    assert.equal(
      await page.$eval("[name=create_folder]", (e) => e.checked),
      false,
    );
    await page.click("#wizard .primary");
    await page.click("#wizard .primary");
    await page.waitForSelector("#share");
    await page.waitForSelector("dialog[open]");
    await page.click("#cancel");
    const c = await db.prepare("SELECT * FROM collections").first();
    const folder = await db
      .prepare("SELECT * FROM folders WHERE name='Logos'")
      .first();
    assert.ok(folder.parent);
    await page.click('[data-folder="' + folder.id + '"]');
    await page.waitForSelector("#edit-folder");
    await page.click("#edit-folder");
    await page.$eval("dialog [name=name]", (e) => (e.value = ""));
    await page.type("dialog [name=name]", "Logo files");
    await page.click("#modal-form .primary");
    await page.waitForSelector("dialog[open]", { hidden: true });
    assert.equal(
      (
        await db
          .prepare("SELECT name FROM folders WHERE id=?")
          .bind(folder.id)
          .first()
      ).name,
      "Logo files",
    );
    const context = await browser.createBrowserContext(),
      recipient = await context.newPage();
    await recipient.goto(origin + "/s/" + c.token);
    await recipient.waitForSelector("#upload");
    assert.equal(await recipient.$("#add-folder"), null);
    assert.equal(await recipient.$("#edit-folder"), null);
    await page.click("#settings-tab");
    await page.waitForSelector("#settings-form");
    await page.click("#settings-form [name=create_folder]");
    await page.click("#settings-form [name=rename_own]");
    await page.click("#settings-form .primary");
    await page.waitForFunction(
      () => document.querySelector("#notice").textContent === "Settings saved",
    );
    await recipient.reload();
    await recipient.waitForSelector("#add-folder");
    await recipient.click("#add-folder");
    await recipient.type("dialog [name=name]", "Client folder");
    await recipient.click("#modal-form .primary");
    await recipient.waitForSelector("dialog[open]", { hidden: true });
    assert.ok(
      await db
        .prepare("SELECT id FROM folders WHERE name='Client folder'")
        .first(),
    );
    await page.click("#files-tab");
    await page.waitForSelector("#upload");
    await page.evaluate(() => {
      const dt = new DataTransfer();
      dt.items.add(
        new File(["Project brand guidelines"], "Brand guidelines.txt"),
      );
      const input = document.querySelector("#upload");
      input.files = dt.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await page.waitForFunction(() =>
      document
        .querySelector("#file-list")
        ?.textContent.includes("Brand guidelines.txt"),
    );
    const received = await db
      .prepare("SELECT id FROM uploads WHERE name='Brand guidelines.txt'")
      .first();
    assert.ok(received);
    await page.click("#folder-link");
    await page.waitForSelector("dialog[open] .linkbox");
    const scopedURL = await page.$eval("dialog .linkbox", (e) => e.textContent);
    await page.click("#cancel");
    const scopedPage = await context.newPage();
    await scopedPage.goto(scopedURL);
    await scopedPage.waitForSelector("#upload");
    assert.equal(
      await scopedPage.$$eval("[data-folder]", (es) => es.length),
      1,
    );
    await scopedPage.close();
    await mkdir("test-results", { recursive: true });
    await page.click("#files-tab");
    await page.waitForSelector("#upload");
    for (const width of [1440, 390]) {
      await page.setViewport({ width, height: 900 });
      await page.screenshot({
        path: `test-results/dashboard-${width}.png`,
        fullPage: true,
      });
      assert.equal(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
        true,
      );
    }

    await page.setViewport({ width: 1440, height: 900 });
    await page.click("#theme");
    assert.equal(
      await page.$eval("body", (e) => e.classList.contains("dark")),
      true,
    );
    await page.screenshot({
      path: "test-results/dashboard-dark.png",
      fullPage: true,
    });
    await page.click("#theme");
    await page.click('[data-folder="' + folder.id + '"]');
    await page.waitForSelector('[data-manage="' + received.id + '"]');
    await page.click('[data-manage="' + received.id + '"]');
    await page.$eval("dialog [name=name]", (e) => (e.value = ""));
    await page.type("dialog [name=name]", "Approved guidelines.txt");
    await page.select("dialog [name=folder]", "");
    await page.click("#modal-form .primary");
    await page.waitForSelector("dialog[open]", { hidden: true });
    const moved = await db
      .prepare("SELECT name,folder FROM uploads WHERE id=?")
      .bind(received.id)
      .first();
    assert.equal(moved.name, "Approved guidelines.txt");
    assert.equal(moved.folder, null);
    await page.click("#edit-folder");
    await page.select("dialog [name=parent]", "");
    await page.click("#modal-form .primary");
    await page.waitForSelector("dialog[open]", { hidden: true });
    assert.equal(
      (
        await db
          .prepare("SELECT parent FROM folders WHERE id=?")
          .bind(folder.id)
          .first()
      ).parent,
      null,
    );
    await page.click("#edit-folder");
    await page.click("#delete-folder");
    await page.waitForSelector("dialog[open]", { hidden: true });
    assert.equal(
      await db
        .prepare("SELECT id FROM folders WHERE id=?")
        .bind(folder.id)
        .first(),
      null,
    );
    await page.click("#nav-api");
    await page.waitForSelector("#new-key");
    await page.click("#new-key");
    await page.type("dialog [name=name]", "Browser integration");
    await page.click("#modal-form .primary");
    await page.waitForFunction(() =>
      document
        .querySelector("dialog[open] .linkbox")
        ?.textContent.startsWith("fv_"),
    );
    assert.equal(
      (await db.prepare("SELECT count(*) AS n FROM api_keys").first()).n,
      1,
    );
    await page.click("#cancel");
    await page.click("[data-revoke]");
    await page.click("#modal-form .primary");
    await page.waitForSelector("dialog[open]", { hidden: true });
    assert.equal(
      (await db.prepare("SELECT count(*) AS n FROM api_keys").first()).n,
      0,
    );
    await page.click("#nav-collections");
    await page.waitForSelector("[data-collection]");
    assert.equal(await page.$$eval("[data-collection]", (es) => es.length), 1);
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    await mf.dispose();
  }
});

test("workspaces, notifications, webhooks, requests and activity", async () => {
  const password = crypto.randomUUID();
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
    const db = await mf.getD1Database("DB");
    browser = await puppeteer.launch({
      headless: true,
      executablePath:
        process.env.CHROME_PATH ||
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    });
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("console", (m) => {
      if (/Content Security Policy/i.test(m.text())) errors.push(m.text());
    });
    await page.evaluateOnNewDocument(() =>
      document.addEventListener("securitypolicyviolation", (e) =>
        console.error("Content Security Policy: " + e.violatedDirective),
      ),
    );
    await page.setViewport({ width: 1440, height: 900 });
    const origin = (await mf.ready).origin;
    const api = (path, method = "GET", data) =>
      page.evaluate(
        async (path, method, data) => {
          const r = await fetch("/api/" + path, {
            method,
            headers: data ? { "Content-Type": "application/json" } : {},
            body: data ? JSON.stringify(data) : undefined,
          });
          return r.json();
        },
        path,
        method,
        data,
      );
    const closeDialog = async () => {
      await page.click("#cancel");
      await page.waitForSelector("dialog[open]", { hidden: true });
    };
    const text = () => page.evaluate(() => document.body.innerText);
    await page.goto(origin);
    await page.waitForSelector("#login");
    assert.equal(await page.$$eval(".login svg.mark", (e) => e.length), 1);
    await page.type("[name=username]", "admin");
    await page.type("[name=password]", password);
    await page.click("#login button");
    await page.waitForSelector("#new");

    // logo
    assert.equal(await page.$$eval(".sidebar svg.mark", (e) => e.length), 1);
    assert.equal(await page.$eval(".logo-tile", (e) => getComputedStyle(e).fill), "rgb(32, 32, 36)");
    assert.equal((await text()).includes("ƒ"), false);

    // workspaces
    assert.equal(await page.$eval("#workspace", (e) => e.value), "default");
    assert.equal(await page.$eval("label[for=workspace]", (e) => e.textContent), "Workspace");
    const first = await api("collections", "POST", { name: "Annual report" });
    assert.ok(first.id);
    await page.select("#workspace", "__new");
    await page.waitForSelector("dialog[open] [name=name]");
    await page.type("dialog [name=name]", "Harbor & Co");
    await page.click("#modal-form .primary");
    await page.waitForSelector("dialog[open]", { hidden: true });
    await page.waitForSelector(".empty");
    const harbor = await db
      .prepare("SELECT id FROM workspaces WHERE name='Harbor & Co'")
      .first();
    assert.ok(harbor);
    assert.equal(await page.$eval("#workspace", (e) => e.value), harbor.id);
    assert.equal(await page.evaluate(() => localStorage.getItem("workspace")), harbor.id);
    assert.equal(await page.$$eval("[data-collection]", (e) => e.length), 0);
    await api("collections", "POST", { name: "Brand assets", workspace: harbor.id });
    await page.click("#nav-collections");
    await page.waitForSelector("[data-collection]");
    assert.deepEqual(await page.$$eval("[data-collection] h2", (e) => e.map((x) => x.textContent)), ["Brand assets"]);
    await page.select("#workspace", "default");
    await page.waitForFunction(() => document.querySelector("[data-collection] h2")?.textContent === "Annual report");
    assert.equal(await page.$$eval("[data-collection]", (e) => e.length), 1);
    await page.select("#workspace", harbor.id);
    await page.waitForFunction(() => document.querySelector("[data-collection] h2")?.textContent === "Brand assets");
    await page.reload();
    await page.waitForSelector("[data-collection]");
    assert.equal(await page.$eval("#workspace", (e) => e.value), harbor.id);
    assert.equal(await page.$eval("[data-collection] h2", (e) => e.textContent), "Brand assets");
    await page.evaluate(() => localStorage.setItem("workspace", "gone"));
    await page.reload();
    await page.waitForSelector("[data-collection]");
    assert.equal(await page.$eval("#workspace", (e) => e.value), "default");

    // workspace settings and email
    await page.click("#nav-settings");
    await page.waitForSelector("#smtp-form");
    assert.match(await text(), /Port 25 is blocked/);
    await page.type("#general-form [name=notify]", "owner@example.com, team@example.com");
    await page.click("#general-form .primary");
    await page.waitForFunction(() => document.querySelector("#notice").textContent === "Settings saved");
    await page.waitForSelector("#smtp-form");
    assert.deepEqual(
      JSON.parse((await db.prepare("SELECT notify_emails FROM workspaces WHERE id='default'").first()).notify_emails),
      ["owner@example.com", "team@example.com"],
    );
    assert.equal(await page.$eval("#smtp-form [name=origin]", (e) => e.value), origin);
    assert.equal(await page.$eval("#smtp-test", (e) => e.disabled), true);
    const secret = "correct horse battery";
    await page.$eval("#smtp-form [name=origin]", (e) => (e.value = "https://files.example.com"));
    await page.type("#smtp-form [name=host]", "localhost");
    await page.$eval("#smtp-form [name=port]", (e) => (e.value = "2"));
    await page.type("#smtp-form [name=username]", "mailer");
    await page.type("#smtp-form [name=password]", secret);
    await page.type("#smtp-form [name=from_email]", "files@example.com");
    await page.click("#smtp-form .primary");
    await page.waitForFunction(() => document.querySelector("#notice").textContent === "Email settings saved");
    await page.waitForSelector("#smtp-remove");
    const saved = await db.prepare("SELECT host,port,username,password_enc FROM smtp WHERE workspace='default'").first();
    assert.equal(saved.host, "localhost");
    assert.equal(saved.port, 2);
    assert.notEqual(saved.password_enc, secret);
    assert.equal(await page.$eval("#smtp-form [name=password]", (e) => e.value), "");
    assert.equal((await text()).includes(secret), false);
    assert.match(await page.$eval("#smtp-form", (e) => e.textContent), /Leave blank to keep the saved password/);
    await page.click("#smtp-test");
    await page.type("dialog [name=to]", "client@example.com");
    await page.click("#modal-form .primary");
    await page.waitForFunction(() => document.querySelector("#modal-error")?.textContent.length > 5, { timeout: 40000 });
    assert.equal(await page.$eval("#modal-form .primary", (e) => e.disabled), false);
    await closeDialog();

    // notifications
    await page.click("#nav-notifications");
    await page.waitForSelector("#rules-form");
    assert.equal(await page.$(".banner"), null);
    assert.equal(await page.$$eval("[data-client]", (e) => e.length), 5);
    assert.deepEqual(
      await page.$$eval("#rules-form td .fixed", (e) => [...new Set(e.map((x) => x.textContent))].sort()),
      ["Always sent", "Team only"],
    );
    assert.equal(await page.$eval('[data-client="collection.created"]', (e) => e.checked), true);
    assert.match(await text(), /2 to 4 minutes/);
    await page.click('[data-team="folder.created"]');
    await page.click('[data-team="file.uploaded"]');
    await page.click('[data-client="file.uploaded"]');
    await page.click("#rules-form .primary");
    await page.waitForFunction(() => document.querySelector("#notice").textContent === "Notification settings saved");
    const rule = (event) =>
      db.prepare("SELECT team,client FROM notification_rules WHERE workspace='default' AND event=?").bind(event).first();
    assert.deepEqual(await rule("folder.created"), { team: 1, client: 0 });
    assert.deepEqual(await rule("file.uploaded"), { team: 0, client: 1 });

    // webhooks
    await page.click("#nav-webhooks");
    await page.waitForSelector("#new-hook");
    await page.click("#new-hook");
    await page.type("dialog [name=url]", "https://hooks.example.com/folvio");
    await page.click("#modal-form .primary");
    await page.waitForFunction(() =>
      document.querySelector("dialog[open] .linkbox")?.textContent.startsWith("whsec_"),
    );
    assert.ok(await page.$("dialog #copy-secret"));
    await closeDialog();
    await page.waitForSelector("[data-test]");
    assert.equal((await db.prepare("SELECT count(*) AS n FROM webhooks").first()).n, 1);
    await page.reload();
    await page.waitForSelector("#workspace");
    await page.click("#nav-webhooks");
    await page.waitForSelector("[data-test]");
    assert.equal((await text()).includes("whsec_"), false);
    assert.match(await text(), /All events/);
    await page.click("[data-test]");
    await page.waitForFunction(() => /answered|failed/.test(document.querySelector("dialog[open] p")?.textContent || ""), { timeout: 40000 });
    await closeDialog();
    await page.click("[data-toggle]");
    await page.waitForFunction(() => document.querySelector(".badge")?.textContent === "Off");

    // collection clients and request files
    await page.click("#nav-collections");
    await page.waitForSelector("[data-collection]");
    await page.click("[data-collection]");
    await page.waitForSelector("#request");
    await page.click("#settings-tab");
    await page.waitForSelector("#settings-form");
    assert.ok(await page.$("#settings-form [name=workspace]"));
    await page.type("#settings-form [name=clients]", "client@example.com\nteam2@example.com");
    await page.click("#settings-form .primary");
    await page.waitForFunction(() => document.querySelector("#notice").textContent === "Settings saved");
    assert.deepEqual(
      JSON.parse((await db.prepare("SELECT clients FROM collections WHERE name='Annual report'").first()).clients),
      ["client@example.com", "team2@example.com"],
    );
    await page.click("#files-tab");
    await page.waitForSelector("#request");
    await page.click("#request");
    await page.waitForSelector("dialog [name=to]");
    assert.equal(await page.$eval("dialog [name=to]", (e) => e.value), "client@example.com\nteam2@example.com");
    await page.type("dialog [name=message]", "Please upload the signed contract.");
    await page.click("#modal-form .primary");
    await page.waitForFunction(() => document.querySelector("#notice").textContent === "Request queued for 2 people");
    assert.equal(
      (await db.prepare("SELECT count(*) AS n FROM deliveries WHERE audience='request'").first()).n,
      2,
    );
    await db.prepare("DELETE FROM smtp").run();
    await page.click("#request");
    await page.waitForSelector("dialog [name=to]");
    await page.click("#modal-form .primary");
    await page.waitForFunction(() => /email/i.test(document.querySelector("#modal-error")?.textContent));
    await closeDialog();

    // activity
    await page.click("#nav-activity");
    await page.waitForSelector(".feed");
    const feed = await text();
    assert.match(feed, /Files requested/);
    assert.match(feed, /Annual report/);
    assert.match(feed, /You/);
    await page.click("#tab-deliveries");
    await page.waitForSelector("#state-filter");
    assert.match(await text(), /Upload request email · client@example.com/);

    // no horizontal overflow on any new page at 390px
    await page.setViewport({ width: 390, height: 844 });
    const pages = [
      ["#nav-collections"],
      ["#nav-notifications"],
      ["#nav-webhooks"],
      ["#nav-activity"],
      ["#nav-activity", "#tab-events"],
      ["#nav-activity", "#tab-deliveries"],
      ["#nav-api"],
      ["#nav-settings"],
      ["#nav-collections", "[data-collection]", "#settings-tab"],
      ["#nav-collections", "[data-collection]", "#files-tab"],
    ];
    for (const steps of pages) {
      for (const sel of steps) {
        await page.waitForSelector(sel);
        await page.click(sel);
        await page.waitForNetworkIdle({ idleTime: 150 });
      }
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        true,
        "overflow at 390px after " + steps.join(" > "),
      );
    }
    await page.click("#nav-webhooks");
    await page.waitForSelector("[data-edit]");
    await page.click("[data-edit]");
    await page.waitForSelector("dialog[open]");
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
    );
    await closeDialog();
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    await mf.dispose();
  }
});
