import { EVENTS } from "./events.js";
import { LOGO_CID } from "./logo.js";

const INK = "#202024";
const MUTED = "#71717a";
const BORDER = "#e5e5e7";
const SOFT = "#f7f7f8";
const FONT =
  "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

const esc = (v) =>
  String(v ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const line = (v) =>
  String(v ?? "")
    .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
const subjectLine = (v) => {
  const s = line(v);
  return s.length > 150 ? s.slice(0, 149) + "…" : s;
};

function safeLink(value) {
  try {
    const u = new URL(String(value));
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : null;
  } catch {
    return null;
  }
}

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const quoted = (v) => `“${line(v)}”`;

// body: array of paragraphs (plain strings); extra: optional pre-escaped html and text
function layout({
  workspace,
  title,
  paragraphs,
  details = [],
  button,
  link,
  note,
}) {
  const ws = line(workspace) || "Folvio";
  const url = safeLink(link);
  const label = button || "Open";
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title></head><body style="margin:0;padding:0;background:${SOFT};">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${SOFT};"><tr><td align="center" style="padding:32px 12px;">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="width:100%;max-width:560px;font-family:${FONT};">
<tr><td style="padding:0 4px 18px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
<td width="46" style="width:46px;"><img src="cid:${LOGO_CID}" width="36" height="36" alt="Folvio" style="display:block;width:36px;height:36px;border:0;"></td>
<td style="font-size:19px;font-weight:700;letter-spacing:-0.4px;color:${INK};">Folvio</td>
<td align="right" style="font-size:14px;color:${MUTED};">${esc(ws)}</td>
</tr></table></td></tr>
<tr><td style="background:#ffffff;border:1px solid ${BORDER};border-radius:12px;padding:32px;">
<h1 style="margin:0 0 14px;font-size:23px;line-height:1.3;font-weight:700;letter-spacing:-0.4px;color:${INK};">${esc(title)}</h1>
${paragraphs.map((p) => `<p style="margin:0 0 14px;font-size:15px;line-height:1.55;color:${INK};">${p.html ?? esc(p)}</p>`).join("\n")}
${details.length ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 16px;background:${SOFT};border:1px solid ${BORDER};border-radius:7px;"><tr><td style="padding:12px 14px;font-size:14px;line-height:1.5;color:${INK};">${details.map((d) => esc(d)).join("<br>")}</td></tr></table>` : ""}
${
  url
    ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:6px 0 16px;"><tr><td style="background:${INK};border-radius:7px;"><a href="${esc(url)}" style="display:inline-block;padding:11px 20px;font-size:15px;font-weight:600;color:#ffffff;text-decoration:none;font-family:${FONT};">${esc(label)}</a></td></tr></table>
<p style="margin:0 0 8px;font-size:13px;line-height:1.5;color:${MUTED};">Or copy this link into your browser:<br><a href="${esc(url)}" style="color:${MUTED};word-break:break-all;">${esc(url)}</a></p>`
    : ""
}
${note ? `<p style="margin:12px 0 0;font-size:13px;line-height:1.5;color:${MUTED};">${esc(note)}</p>` : ""}
</td></tr>
<tr><td style="padding:16px 4px 0;font-size:12px;line-height:1.5;color:${MUTED};">Sent by ${esc(ws)} via Folvio</td></tr>
</table></td></tr></table></body></html>`;
  const text = [
    title,
    "",
    ...paragraphs.map((p) => p.text ?? p),
    ...(details.length ? ["", ...details] : []),
    ...(url ? ["", `${label}: ${url}`] : []),
    ...(note ? ["", note] : []),
    "",
    "--",
    `Sent by ${ws} via Folvio`,
  ].join("\n");
  return { html, text };
}

const fileName = (d) => line(d?.file?.name) || "a file";
const folderName = (d) => line(d?.folder?.name);

function teamBody(type, { collection, count, names, data }) {
  const c = quoted(collection);
  switch (type) {
    case "file.uploaded": {
      const list = (Array.isArray(names) ? names : [])
        .map(line)
        .filter(Boolean);
      const n = Math.max(Number(count) || 0, list.length) || 1;
      const shown = list.slice(0, 20);
      const rest = n - shown.length;
      const details = shown.length
        ? [...shown, ...(rest > 0 ? [`and ${rest} more`] : [])]
        : [];
      return {
        subject: `${plural(n, "new file", "new files")} in ${line(collection)}`,
        title:
          n === 1 ? "A new file was uploaded" : `${n} new files were uploaded`,
        paragraphs: [
          `${n === 1 ? "A file was" : `${n} files were`} uploaded to ${c}.`,
        ],
        details,
        button: "Open Folvio",
      };
    }
    case "file.requested":
      return {
        subject: `Files requested in ${line(collection)}`,
        title: "Files were requested",
        paragraphs: [
          `An upload request was emailed for ${c}.`,
        ],
      };
    case "file.updated":
      return {
        subject: `File changed in ${line(collection)}`,
        title: "A file was changed",
        paragraphs: [
          `${quoted(fileName(data))} was renamed or moved in ${c}.`,
        ],
      };
    case "file.deleted":
      return {
        subject: `File deleted from ${line(collection)}`,
        title: "A file was deleted",
        paragraphs: [
          `${quoted(fileName(data))} was deleted from ${c}.`,
        ],
      };
    case "quota.reached":
      return {
        subject: `Storage limit reached in ${line(collection)}`,
        title: "An upload was blocked",
        paragraphs: [
          `An upload to ${c} was blocked because it would go over the storage limit. Free up space or raise the limit so people can keep uploading.`,
        ],
      };
    case "collection.expiring":
      return {
        subject: `${line(collection)} expires within 24 hours`,
        title: "A collection is about to expire",
        paragraphs: [
          `${c} expires within the next 24 hours. After that, clients can no longer open or upload to it.`,
        ],
      };
    case "collection.expired":
      return {
        subject: `${line(collection)} has expired`,
        title: "A collection has expired",
        paragraphs: [`${c} has expired. Its link no longer works.`],
      };
    case "link.opened":
      return {
        subject: `A link was opened in ${line(collection)}`,
        title: "A link was opened",
        paragraphs: [
          `Someone opened ${folderName(data) ? `the link to ${quoted(folderName(data))} in` : "a link in"} ${c} for the first time.`,
        ],
      };
    case "folder.created":
      return {
        subject: `Folder created in ${line(collection)}`,
        title: "A folder was created",
        paragraphs: [
          `The folder ${quoted(folderName(data))} was created in ${c}.`,
        ],
      };
    case "folder.updated":
      return {
        subject: `Folder changed in ${line(collection)}`,
        title: "A folder was changed",
        paragraphs: [
          `The folder ${quoted(folderName(data))} was changed in ${c}.`,
        ],
      };
    case "folder.deleted":
      return {
        subject: `Folder deleted from ${line(collection)}`,
        title: "A folder was deleted",
        paragraphs: [
          `The folder ${quoted(folderName(data))} was deleted from ${c}.`,
        ],
      };
    case "link.created":
      return {
        subject: `Folder link created in ${line(collection)}`,
        title: "A folder link was created",
        paragraphs: [
          `A link was created for ${folderName(data) ? `the folder ${quoted(folderName(data))} in ` : "a folder in "}${c}.`,
        ],
      };
    case "link.revoked":
      return {
        subject: `Folder link revoked in ${line(collection)}`,
        title: "A folder link was revoked",
        paragraphs: [
          `A link was revoked for ${folderName(data) ? `the folder ${quoted(folderName(data))} in ` : "a folder in "}${c}. It no longer works.`,
        ],
      };
    case "collection.created":
      return {
        subject: `Collection created: ${line(collection)}`,
        title: "A collection was created",
        paragraphs: [`${c} was created.`],
      };
    case "collection.updated": {
      const changed = Array.isArray(data?.changed)
        ? data.changed.map(line).filter(Boolean)
        : [];
      return {
        subject: `Settings changed for ${line(collection)}`,
        title: "A collection was changed",
        paragraphs: [
          `The settings of ${c} were changed${changed.length ? `: ${changed.join(", ")}` : ""}.`,
        ],
      };
    }
  }
}

export function renderEvent({
  type,
  audience,
  workspace,
  collection,
  link,
  count,
  names,
  data,
}) {
  if (!EVENTS[type]) throw Error("Unknown event type: " + type);
  const ws = line(workspace) || "Folvio";
  if (audience === "client") {
    const c = quoted(collection);
    const n = Math.max(Number(count) || 1, 1);
    const password =
      "If a password is needed to open the page, the sender will give it to you separately.";
    // Never include file or folder names: clients of one collection cannot see each other's files.
    const body = {
      "collection.created": {
        subject: `${ws} shared an upload page with you: ${line(collection)}`,
        title: "Your upload page is ready",
        paragraphs: [
          `${ws} created ${c} for you. Use it to send your files securely, straight from your browser. You do not need an account.`,
        ],
        button: "Open upload page",
        note: password,
      },
      "file.uploaded": {
        subject: `We received your ${n === 1 ? "file" : "files"}`,
        title: `Thank you, we got your ${n === 1 ? "file" : "files"}`,
        paragraphs: [
          `We received ${plural(n, "file", "files")} in ${c}.`,
          "There is nothing else you need to do.",
        ],
        button: "Open upload page",
      },
      "collection.expiring": {
        subject: `${line(collection)} closes soon`,
        title: "This upload page closes soon",
        paragraphs: [
          `The upload page ${c} closes within the next 24 hours. If you still need to send something, please do it before then.`,
        ],
        button: "Upload files",
      },
      "collection.expired": {
        subject: `${line(collection)} is now closed`,
        title: "This upload page is closed",
        paragraphs: [
          `The upload page ${c} has closed and its link no longer works. If you still need to send something, please contact ${ws}.`,
        ],
        link: null,
      },
      "quota.reached": {
        subject: `Uploads are paused for ${line(collection)}`,
        title: "Uploads are paused",
        paragraphs: [
          `${c} has run out of storage space, so a recent upload could not be accepted. Please contact ${ws} before sending more files.`,
        ],
        link: null,
      },
    }[type];
    if (!body) throw Error("Clients cannot be emailed about " + type);
    const { html, text } = layout({ workspace: ws, link, ...body });
    return { subject: subjectLine(body.subject), text, html };
  }
  if (audience !== "team") throw Error("Unknown audience: " + audience);
  const body = teamBody(type, { collection, count, names, data });
  const { html, text } = layout({
    workspace: ws,
    link,
    button: "Open Folvio",
    ...body,
  });
  return { subject: subjectLine(`[${ws}] ${body.subject}`), text, html };
}

export function renderRequest({
  workspace,
  collection,
  folder,
  link,
  message,
}) {
  const ws = line(workspace) || "Folvio";
  const msg =
    typeof message === "string" ? message.replace(/\r\n?/g, "\n").trim() : "";
  const paragraphs = [
    `${ws} would like you to send some files${folder ? ` for the folder ${quoted(folder)}` : ""}.`,
  ];
  if (msg)
    paragraphs.push({
      html: `<span style="display:block;padding:10px 14px;border-left:3px solid ${BORDER};color:${INK};">${esc(msg).replace(/\n/g, "<br>")}</span>`,
      text: msg
        .split("\n")
        .map((l) => "> " + l)
        .join("\n"),
    });
  paragraphs.push(
    "Use the button below to upload them. You do not need an account.",
  );
  const { html, text } = layout({
    workspace: ws,
    title: `${ws} is asking for files`,
    paragraphs,
    details: [
      `Collection: ${line(collection)}`,
      ...(folder ? [`Folder: ${line(folder)}`] : []),
    ],
    button: "Upload files",
    link,
    note: "If a password is needed to open the page, the sender will give it to you separately.",
  });
  return {
    subject: subjectLine(`${ws} is asking for files: ${line(collection)}`),
    text,
    html,
  };
}

export function renderTest({ workspace }) {
  const ws = line(workspace) || "Folvio";
  const { html, text } = layout({
    workspace: ws,
    title: "Your email settings work",
    paragraphs: [
      "This is a test message from Folvio. If you can read it, notifications and upload requests will reach people.",
    ],
  });
  return { subject: subjectLine(`Test email from ${ws}`), text, html };
}
