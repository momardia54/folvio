import { random } from "./security.js";
// Every event Folvio publishes. `team` is the default for new workspaces;
// `client` marks the only events that may be emailed to clients: "on" is also their default.
export const EVENTS = {
  "file.uploaded": { label: "File uploaded", team: true, client: "off" },
  "file.requested": { label: "Files requested" },
  "file.updated": { label: "File renamed or moved" },
  "file.deleted": { label: "File deleted" },
  "collection.created": { label: "Collection created", client: "on" },
  "collection.updated": { label: "Collection settings changed" },
  "collection.expiring": {
    label: "Collection expires within 24 hours",
    team: true,
    client: "off",
  },
  "collection.expired": { label: "Collection expired", client: "off" },
  "folder.created": { label: "Folder created" },
  "folder.updated": { label: "Folder changed" },
  "folder.deleted": { label: "Folder deleted" },
  "link.created": { label: "Folder link created" },
  "link.revoked": { label: "Folder link revoked" },
  "link.opened": { label: "Link opened by a new recipient" },
  "quota.reached": {
    label: "Upload blocked by storage limit",
    team: true,
    client: "off",
  },
};
export const eventId = () => "evt_" + random().slice(0, 24);
// Builds, but does not run, the insert for one event. Put it BEFORE the change in the same
// DB.batch and pass the same guard, so a rejected change can never publish.
// `data` is sent to webhooks: never include tokens, passwords, object keys, email
// addresses or recipient cookie IDs.
export function publish(e, event, guard = "1=1", guardArgs = []) {
  if (!EVENTS[event.type]) throw Error("Unknown event: " + event.type);
  return e.DB.prepare(
    `INSERT INTO events(id,workspace,type,collection,collection_name,actor,data,dedupe,created) SELECT ?,?,?,?,?,?,?,?,? WHERE ${guard} ON CONFLICT(dedupe) DO NOTHING`,
  ).bind(
    event.id || eventId(),
    event.collection.workspace,
    event.type,
    event.collection.id,
    event.collection.name,
    event.actor,
    JSON.stringify(event.data || {}),
    event.dedupe || null,
    event.created || Date.now(),
    ...guardArgs,
  );
}
// The public shape shared by the events API and webhooks.
export const envelope = (row) => ({
  id: row.id,
  type: row.type,
  created: row.created,
  workspace: row.workspace,
  collection: row.collection
    ? { id: row.collection, name: row.collection_name }
    : null,
  actor: row.actor,
  data: JSON.parse(row.data),
});
