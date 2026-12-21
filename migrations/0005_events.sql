CREATE TABLE events (
 seq INTEGER PRIMARY KEY AUTOINCREMENT,
 id TEXT NOT NULL UNIQUE,
 workspace TEXT NOT NULL,
 type TEXT NOT NULL,
 collection TEXT,
 collection_name TEXT,
 actor TEXT NOT NULL,
 data TEXT NOT NULL DEFAULT '{}',
 dedupe TEXT UNIQUE,
 dispatched INTEGER NOT NULL DEFAULT 0,
 created INTEGER NOT NULL
);
CREATE INDEX events_workspace ON events(workspace,seq);
CREATE INDEX events_waiting ON events(seq) WHERE dispatched=0;
CREATE INDEX events_created ON events(created);
CREATE TABLE smtp (
 workspace TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
 host TEXT NOT NULL,
 port INTEGER NOT NULL,
 username TEXT NOT NULL,
 password_enc TEXT NOT NULL,
 from_name TEXT NOT NULL,
 from_email TEXT NOT NULL,
 reply_to TEXT
);
CREATE TABLE notification_rules (
 workspace TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
 event TEXT NOT NULL,
 team INTEGER NOT NULL DEFAULT 0,
 client INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY (workspace,event)
);
INSERT INTO notification_rules(workspace,event,team) VALUES ('default','file.uploaded',1),('default','collection.expiring',1),('default','quota.reached',1);
CREATE TABLE webhooks (
 id TEXT PRIMARY KEY,
 workspace TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
 url TEXT NOT NULL,
 events TEXT NOT NULL,
 secret_enc TEXT NOT NULL,
 enabled INTEGER NOT NULL DEFAULT 1,
 created INTEGER NOT NULL
);
CREATE INDEX webhooks_workspace ON webhooks(workspace);
-- target is an email address or a webhook ID. audience is team, client, request or webhook.
-- group_key collects several uploads into one waiting email and is cleared when claimed.
CREATE TABLE deliveries (
 id TEXT PRIMARY KEY,
 workspace TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
 event TEXT NOT NULL,
 type TEXT NOT NULL,
 collection TEXT,
 kind TEXT NOT NULL,
 audience TEXT NOT NULL,
 target TEXT NOT NULL,
 payload TEXT NOT NULL DEFAULT '{}',
 count INTEGER NOT NULL DEFAULT 1,
 group_key TEXT,
 state TEXT NOT NULL DEFAULT 'pending',
 attempts INTEGER NOT NULL DEFAULT 0,
 due INTEGER NOT NULL,
 lease INTEGER,
 error TEXT,
 created INTEGER NOT NULL,
 updated INTEGER
);
CREATE INDEX deliveries_due ON deliveries(state,due);
CREATE INDEX deliveries_workspace ON deliveries(workspace,created,id);
CREATE INDEX deliveries_created ON deliveries(created);
CREATE UNIQUE INDEX deliveries_group ON deliveries(group_key) WHERE group_key IS NOT NULL;
