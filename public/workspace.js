const when = (t) =>
  new Date(t).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const who = { admin: "You", api: "API", recipient: "Client" };

function head(h, title, text, action = "") {
  return `<header class="top"><div><h1>${h.escape(title)}</h1><span class="muted">${h.escape(text)}</span></div>${action}</header>`;
}
function workspaceName(h) {
  return h.spaces.find((w) => w.id === h.workspace)?.name || "Workspace";
}
const path = (h, rest = "") => `workspaces/${encodeURIComponent(h.workspace)}${rest}`;

// ---------- Workspace settings ----------
export async function settings(h) {
  const [ws, smtp] = await Promise.all([
    h.api(path(h)),
    h.api(path(h, "/smtp")),
  ]);
  const e = h.escape;
  const mail = smtp || {};
  h.shell(
    `${head(h, "Workspace settings", ws.name)}
<form class="panel form" id="general-form"><h2>General</h2>
<label>Workspace name<input name="name" required maxlength="100" value="${e(ws.name)}"></label>
<label>Team notification emails<textarea name="notify" placeholder="one address per line">${e(ws.notify_emails.join("\n"))}</textarea><small>These people receive the team notifications you choose under Notifications. One per line or separated by commas. Up to 10.</small></label>
<button class="primary">Save</button></form>
<form class="panel form" id="smtp-form"><h2>Outgoing email</h2>
<p class="muted">Folvio sends notifications and file requests through your own mail account, so messages come from your address.</p>
${smtp && !smtp.password_readable ? '<div class="banner bad" role="alert">The saved email password can no longer be read. Enter it again and save.</div>' : ""}
<div class="two"><label>Mail server<input name="host" required placeholder="smtp.example.com" autocomplete="off" value="${e(mail.host)}"></label><label>Port<input name="port" type="number" min="1" max="65535" required list="ports" value="${e(mail.port || 587)}"><datalist id="ports"><option value="587"><option value="465"><option value="2525"></datalist></label></div>
<small class="after">Port 25 is blocked by Cloudflare. Use 465 (secure from the start) or 587 (secure after connecting).</small>
<div class="pair"><label>Username<input name="username" required autocomplete="off" value="${e(mail.username)}"></label><label>Password<input name="password" type="password" autocomplete="new-password" ${smtp ? "" : "required"}><small>${smtp ? "Leave blank to keep the saved password." : "Stored encrypted. It is never shown again."}</small></label></div>
<div class="pair"><label>Sender name<input name="from_name" required maxlength="100" placeholder="Northlight Studio" value="${e(mail.from_name || ws.name)}"></label><label>Sender email<input name="from_email" type="email" required placeholder="files@example.com" value="${e(mail.from_email)}"></label></div>
<label>Reply-to (optional)<input name="reply_to" type="email" placeholder="hello@example.com" value="${e(mail.reply_to)}"></label>
<label>Public address<input name="origin" type="url" required value="${e(ws.origin || location.origin)}"><small>The address used in links inside emails. Use the address clients open in their browser.</small></label>
<div class="actions"><button class="primary">Save email settings</button><button type="button" id="smtp-test" ${smtp ? "" : "disabled"}>Send test email</button>${smtp ? '<button type="button" id="smtp-remove" class="danger">Remove email settings</button>' : ""}</div></form>
${ws.id === "default" ? "" : '<section class="panel zone"><h2>Delete workspace</h2><p class="muted">A workspace can only be deleted once it has no collections. Its email settings, webhooks and activity are removed with it.</p><button class="danger" id="delete-workspace">Delete workspace</button></section>'}`,
    "settings",
  );
  h.bind("general-form", "submit", async (ev) => {
    ev.preventDefault();
    const d = new FormData(ev.target);
    await h.api(path(h), "PATCH", {
      name: d.get("name"),
      notify_emails: h.emails(d.get("notify")),
    });
    await h.reload();
    h.notice("Settings saved");
    await settings(h);
  });
  h.bind("smtp-form", "submit", async (ev) => {
    ev.preventDefault();
    const d = new FormData(ev.target),
      body = Object.fromEntries(d);
    body.port = Number(body.port);
    if (!body.password) delete body.password;
    await h.api(path(h, "/smtp"), "PUT", body);
    h.notice("Email settings saved");
    await settings(h);
  });
  h.bind("smtp-test", "click", () =>
    h.modal(
      "Send test email",
      '<p class="muted">Sends a short message using the saved email settings. If it fails, the mail server\'s answer is shown here.</p><label>Send to<input name="to" type="email" required autofocus placeholder="you@example.com"></label>',
      async (data) => {
        await h.api(path(h, "/smtp/test"), "POST", { to: data.get("to") });
        h.notice("Test email sent to " + data.get("to"));
      },
      "Send test",
    ),
  );
  h.bind("smtp-remove", "click", () =>
    h.modal(
      "Remove email settings",
      "<p>Folvio will stop sending email for this workspace until you add settings again.</p>",
      async () => {
        await h.api(path(h, "/smtp"), "DELETE");
        await settings(h);
      },
      "Remove",
      { danger: true },
    ),
  );
  h.bind("delete-workspace", "click", () =>
    h.modal(
      "Delete workspace",
      `<p>Delete <strong>${e(ws.name)}</strong>? This cannot be undone.</p>`,
      async () => {
        await h.api(path(h), "DELETE");
        await h.leave("default");
      },
      "Delete",
      { danger: true },
    ),
  );
}

// ---------- Notifications ----------
export async function notifications(h) {
  const [rules, ws, smtp] = await Promise.all([
    h.api(path(h, "/notifications")),
    h.api(path(h)),
    h.api(path(h, "/smtp")),
  ]);
  const e = h.escape;
  const missing = !smtp || !ws.notify_emails.length;
  h.shell(
    `${head(h, "Notifications", "Choose who is emailed when something happens.")}
${missing ? `<div class="banner"><span>${!smtp ? "Outgoing email is not set up yet, so nothing can be sent." : "No team email addresses are set yet, so team notifications have nobody to go to."}</span><button id="to-settings">Open Workspace settings</button></div>` : ""}
<form class="panel narrow" id="rules-form"><div class="table-wrap"><table class="list tight"><thead><tr><th>Event</th><th class="center">Team</th><th class="center">Client</th></tr></thead><tbody>${rules
      .map(
        (r) =>
          `<tr><td>${e(r.label)}</td><td class="center"><input type="checkbox" data-team="${e(r.event)}" aria-label="Notify team: ${e(r.label)}" ${r.team ? "checked" : ""}></td><td class="center">${r.client_allowed ? `<input type="checkbox" data-client="${e(r.event)}" aria-label="Notify client: ${e(r.label)}" ${r.client ? "checked" : ""}>` : `<span class="muted fixed">${r.event === "file.requested" ? "Always sent" : "Team only"}</span>`}</td></tr>`,
      )
      .join("")}</tbody></table></div>
<small>Several uploads are grouped into one email, sent about 2 to 4 minutes after the last file. Client emails go to the addresses saved on each collection. They never contain file names, because clients of the same collection cannot see each other’s files. “Team only” events are internal changes.</small>
<div class="actions after"><button class="primary">Save</button></div></form>`,
    "notifications",
  );
  h.bind("to-settings", "click", () => settings(h));
  h.bind("rules-form", "submit", async (ev) => {
    ev.preventDefault();
    const box = (k, id) =>
      !!ev.target.querySelector(`[data-${k}="${id}"]`)?.checked;
    await h.api(path(h, "/notifications"), "PUT", {
      rules: rules.map((r) => ({
        event: r.event,
        team: box("team", r.event),
        client: r.client_allowed && box("client", r.event),
      })),
    });
    h.notice("Notification settings saved");
  });
}

// ---------- Webhooks ----------
export async function webhooks(h) {
  const [hooks, rules] = await Promise.all([
    h.api(path(h, "/webhooks")),
    h.api(path(h, "/notifications")),
  ]);
  const e = h.escape,
    labels = new Map(rules.map((r) => [r.event, r.label]));
  const summary = (hook) =>
    hook.events.includes("*")
      ? "All events"
      : hook.events.length <= 2
        ? hook.events.map((x) => labels.get(x) || x).join(", ")
        : `${labels.get(hook.events[0]) || hook.events[0]} and ${hook.events.length - 1} more`;
  h.shell(
    `${head(h, "Webhooks", "Send each event to another app, such as n8n, Zapier or Make.", '<button class="primary" id="new-hook">Add webhook</button>')}
<div class="panel">${
      hooks
        .map(
          (k) =>
            `<div class="row wrap"><div class="grow"><code>${e(k.url)}</code><small>${e(summary(k))}</small></div><span class="badge ${k.enabled ? "ok" : ""}">${k.enabled ? "On" : "Off"}</span><div class="actions"><button data-edit="${k.id}">Edit</button><button data-test="${k.id}">Send test</button><button data-toggle="${k.id}">${k.enabled ? "Turn off" : "Turn on"}</button><button data-secret="${k.id}">New secret</button><button class="danger" data-delete="${k.id}">Delete</button></div></div>`,
        )
        .join("") ||
      '<p class="muted">No webhooks yet. Add one to let another app react to uploads, new collections and more.</p>'
    }</div>
<p class="muted">Each request is signed with a secret so your app can check it came from Folvio.</p>`,
    "webhooks",
  );
  const find = (id) => hooks.find((x) => x.id === id);
  const form = (hook) => {
    const all = !hook || hook.events.includes("*");
    return `<label>Address<input name="url" type="url" required placeholder="https://hooks.example.com/folvio" value="${e(hook?.url)}"><small>Must start with https://</small></label><label class="check"><input type="checkbox" name="all" id="all-events" ${all ? "checked" : ""}>All events</label><div class="events-list" id="event-list">${rules.map((r) => `<label class="check"><input type="checkbox" name="event" value="${e(r.event)}" ${!all && hook.events.includes(r.event) ? "checked" : ""} ${all ? "disabled" : ""}>${e(r.label)}</label>`).join("")}</div>`;
  };
  const wire = () => {
    const all = document.querySelector("#all-events");
    all.onchange = () =>
      document
        .querySelectorAll("#event-list input")
        .forEach((i) => (i.disabled = all.checked));
  };
  const events = (data) => {
    if (data.has("all")) return ["*"];
    const list = data.getAll("event");
    if (!list.length) throw Error("Choose at least one event.");
    return list;
  };
  h.bind("new-hook", "click", () => {
    h.modal(
      "Add webhook",
      form(null),
      async (data) => {
        const made = await h.api(path(h, "/webhooks"), "POST", {
          url: data.get("url"),
          events: events(data),
        });
        await webhooks(h);
        setTimeout(
          () =>
            h.secretModal(
              "Save your signing secret",
              "This secret is shown only once. Your app uses it to check the <code>X-Folvio-Signature</code> header.",
              made.secret,
            ),
          0,
        );
      },
      "Add webhook",
    );
    wire();
  });
  const each = (attr, fn) =>
    document.querySelectorAll(`[data-${attr}]`).forEach((el) =>
      el.addEventListener("click", async () => {
        try {
          await fn(find(el.dataset[attr]));
        } catch (error) {
          h.notice(error.message);
        }
      }),
    );
  each("edit", (hook) => {
    h.modal(
      "Edit webhook",
      form(hook),
      async (data) => {
        await h.api(path(h, "/webhooks/" + hook.id), "PATCH", {
          url: data.get("url"),
          events: events(data),
        });
        await webhooks(h);
      },
    );
    wire();
  });
  each("toggle", async (hook) => {
    await h.api(path(h, "/webhooks/" + hook.id), "PATCH", {
      enabled: !hook.enabled,
    });
    await webhooks(h);
  });
  each("test", async (hook) => {
    let text;
    try {
      const r = await h.api(path(h, `/webhooks/${hook.id}/test`), "POST", {});
      text = `The webhook answered with status ${r.status}.`;
    } catch (error) {
      text = "The test failed: " + error.message;
    }
    h.modal(
      "Webhook test",
      `<p>${e(text)}</p>`,
      async () => {},
      null,
    );
  });
  each("secret", (hook) =>
    h.modal(
      "New secret",
      "<p>Create a new signing secret? The old one stops working immediately, so update your app right after.</p>",
      async () => {
        const made = await h.api(
          path(h, `/webhooks/${hook.id}/secret`),
          "POST",
          {},
        );
        setTimeout(
          () =>
            h.secretModal(
              "Save your signing secret",
              "This secret is shown only once.",
              made.secret,
            ),
          0,
        );
      },
      "Create new secret",
    ),
  );
  each("delete", (hook) =>
    h.modal(
      "Delete webhook",
      `<p>Stop sending events to <code>${e(hook.url)}</code>?</p>`,
      async () => {
        await h.api(path(h, "/webhooks/" + hook.id), "DELETE");
        await webhooks(h);
      },
      "Delete",
      { danger: true },
    ),
  );
}

// ---------- Activity ----------
let view = "events",
  stateFilter = "";
const stateLabel = {
  pending: ["Waiting", "warn"],
  sending: ["Sending", "warn"],
  done: ["Sent", "ok"],
  failed: ["Failed", "bad"],
};
const audienceLabel = {
  team: "Email to team",
  client: "Email to client",
  request: "Upload request email",
  webhook: "Webhook",
};

function detail(ev) {
  const d = ev.data || {};
  if (d.file?.name) {
    if (ev.type === "file.updated" && d.previous?.name && d.previous.name !== d.file.name)
      return `${d.previous.name} → ${d.file.name}`;
    return d.file.name;
  }
  if (d.folder && typeof d.folder === "object") return d.folder.name;
  if (ev.type === "file.requested")
    return plural(d.recipients || 0, "recipient", "recipients");
  if (ev.type === "collection.updated" && d.changed?.length)
    return "Changed: " + d.changed.join(", ");
  return "";
}

export async function activity(h) {
  const e = h.escape;
  h.shell(
    `${head(h, "Activity", "Everything that happened in " + workspaceName(h) + ", and where it was sent.")}
<div class="tabs" role="tablist"><button id="tab-events" role="tab" class="${view === "events" ? "active" : ""}">Events</button><button id="tab-deliveries" role="tab" class="${view === "deliveries" ? "active" : ""}">Deliveries</button></div>
<div class="panel" id="activity-body"></div>`,
    "activity",
  );
  h.bind("tab-events", "click", () => {
    view = "events";
    return activity(h);
  });
  h.bind("tab-deliveries", "click", () => {
    view = "deliveries";
    return activity(h);
  });
  const body = document.querySelector("#activity-body");
  if (view === "events") {
    const rules = await h.api(path(h, "/notifications")),
      labels = new Map(rules.map((r) => [r.event, r.label]));
    const items = [];
    const load = async (before) => {
      const page = await h.api(
        path(h, "/events?order=desc&limit=50" + (before ? "&before=" + before : "")),
      );
      if (!body.isConnected) return;
      items.push(...page.events);
      body.innerHTML = `${
        items.length
          ? `<ul class="feed">${items
              .map((ev) => {
                const extra = detail(ev);
                return `<li><div class="what"><strong>${e(labels.get(ev.type) || ev.type)}</strong><small>${e(ev.collection?.name || "Workspace")}${extra ? " · " + e(extra) : ""}</small></div><div class="meta"><span class="badge">${e(who[ev.actor] || "Folvio")}</span><small>${e(when(ev.created))}</small></div></li>`;
              })
              .join("")}</ul>`
          : '<p class="muted">Nothing has happened yet. Uploads, new collections and other changes will appear here.</p>'
      }${page.events.length === 50 ? '<div class="actions after"><button id="more-events">Load more</button></div>' : ""}`;
      h.bind("more-events", "click", () => load(page.next));
    };
    return load();
  }
  const hooks = new Map(
    (await h.api(path(h, "/webhooks"))).map((k) => [k.id, k.url]),
  );
  const labels = new Map(
    (await h.api(path(h, "/notifications"))).map((r) => [r.event, r.label]),
  );
  const rows = [];
  const load = async (before) => {
    const page = await h.api(
      path(
        h,
        "/deliveries?" +
          [
            stateFilter && "state=" + stateFilter,
            before && "before=" + encodeURIComponent(before),
          ]
            .filter(Boolean)
            .join("&"),
      ),
    );
    if (!body.isConnected) return;
    rows.push(...page.deliveries);
    body.innerHTML = `<div class="toolbar"><label>Show<select id="state-filter" aria-label="State">${[
      ["", "All"],
      ["pending", "Waiting"],
      ["sending", "Sending"],
      ["done", "Sent"],
      ["failed", "Failed"],
    ]
      .map(
        ([v, t]) =>
          `<option value="${v}" ${v === stateFilter ? "selected" : ""}>${t}</option>`,
      )
      .join("")}</select></label></div>${
      rows.length
        ? `<ul class="feed">${rows
            .map((d) => {
              const [text, tone] = stateLabel[d.state] || [d.state, ""];
              const target =
                d.kind === "webhook"
                  ? hooks.get(d.target) || "Deleted webhook"
                  : d.target;
              const note = [
                d.attempts ? plural(d.attempts, "attempt", "attempts") : "",
                d.state === "pending" && d.attempts
                  ? "next try " + when(d.due)
                  : "",
              ]
                .filter(Boolean)
                .join(" · ");
              return `<li><div class="what"><strong>${e(labels.get(d.type) || d.type)}</strong><small>${e(audienceLabel[d.audience] || d.kind)} · ${e(target)}${d.count > 1 ? " · " + e(plural(d.count, "file", "files")) : ""}</small>${note ? `<small>${e(note)}</small>` : ""}${d.error ? `<small class="error">${e(d.error)}</small>` : ""}</div><div class="meta"><span class="badge ${tone}">${text}</span><small>${e(when(d.created))}</small>${d.state === "failed" ? `<button data-retry="${e(d.id)}">Retry</button>` : ""}</div></li>`;
            })
            .join("")}</ul>`
        : '<p class="muted">No deliveries to show.</p>'
    }${page.next ? '<div class="actions after"><button id="more-deliveries">Load more</button></div>' : ""}`;
    h.bind("more-deliveries", "click", () => load(page.next));
    document.querySelector("#state-filter").onchange = (ev) => {
      stateFilter = ev.target.value;
      activity(h).catch((error) => h.notice(error.message));
    };
    document.querySelectorAll("[data-retry]").forEach(
      (el) =>
        (el.onclick = async () => {
          try {
            await h.api(
              path(h, `/deliveries/${el.dataset.retry}/retry`),
              "POST",
              {},
            );
            h.notice("Delivery will be tried again shortly");
            await activity(h);
          } catch (error) {
            h.notice(error.message);
          }
        }),
    );
  };
  return load();
}
