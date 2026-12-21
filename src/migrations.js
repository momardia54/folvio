// Generated from migrations/*.sql by scripts/generate-migrations.mjs.
export default [
  {
    "name": "0001_init.sql",
    "statements": [
      "PRAGMA foreign_keys = ON;",
      "CREATE TABLE sessions (id TEXT PRIMARY KEY, cred TEXT NOT NULL, expires INTEGER NOT NULL);",
      "CREATE INDEX sessions_expiry ON sessions(expires);",
      "CREATE TABLE attempts (id TEXT PRIMARY KEY, count INTEGER NOT NULL, expires INTEGER NOT NULL);",
      "CREATE TABLE collections (id TEXT PRIMARY KEY, token TEXT NOT NULL UNIQUE, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', password TEXT, expires INTEGER, quota INTEGER NOT NULL DEFAULT 1000000000, max_file INTEGER NOT NULL DEFAULT 100000000, create_folder INTEGER NOT NULL DEFAULT 0, rename_own INTEGER NOT NULL DEFAULT 0, upload INTEGER NOT NULL DEFAULT 1, created INTEGER NOT NULL);",
      "CREATE TABLE folders (id TEXT PRIMARY KEY, collection TEXT NOT NULL REFERENCES collections(id), parent TEXT REFERENCES folders(id), name TEXT NOT NULL, creator TEXT NOT NULL, create_folder INTEGER, rename_own INTEGER, upload INTEGER, hidden INTEGER NOT NULL DEFAULT 0);",
      "CREATE INDEX folders_collection ON folders(collection,parent);",
      "CREATE UNIQUE INDEX folder_names ON folders(collection,ifnull(parent,''),name);",
      "CREATE TABLE uploads (id TEXT PRIMARY KEY, collection TEXT NOT NULL REFERENCES collections(id), folder TEXT REFERENCES folders(id), owner TEXT NOT NULL, name TEXT NOT NULL, size INTEGER NOT NULL, object_key TEXT NOT NULL UNIQUE, multipart TEXT, state TEXT NOT NULL DEFAULT 'pending', expires INTEGER NOT NULL, created INTEGER NOT NULL);",
      "CREATE INDEX upload_listing ON uploads(collection,folder,state,id);",
      "CREATE INDEX upload_expiry ON uploads(state,expires);",
      "CREATE INDEX upload_quota ON uploads(collection,state,size);",
      "CREATE TABLE api_keys (id TEXT PRIMARY KEY, name TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, created INTEGER NOT NULL);"
    ]
  },
  {
    "name": "0002_collection_revisions.sql",
    "statements": [
      "ALTER TABLE collections ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;",
      "CREATE TRIGGER collection_revision AFTER UPDATE ON collections WHEN NEW.revision = OLD.revision BEGIN UPDATE collections SET revision=revision+1 WHERE id=NEW.id; END;",
      "CREATE TRIGGER folder_insert_revision AFTER INSERT ON folders BEGIN UPDATE collections SET revision=revision+1 WHERE id=NEW.collection; END;",
      "CREATE TRIGGER folder_update_revision AFTER UPDATE ON folders BEGIN UPDATE collections SET revision=revision+1 WHERE id=NEW.collection; END;",
      "CREATE TRIGGER folder_delete_revision AFTER DELETE ON folders BEGIN UPDATE collections SET revision=revision+1 WHERE id=OLD.collection; END;"
    ]
  },
  {
    "name": "0003_folder_links.sql",
    "statements": [
      "CREATE TABLE folder_links ( token TEXT PRIMARY KEY, collection TEXT NOT NULL REFERENCES collections(id), folder TEXT NOT NULL REFERENCES folders(id) ON DELETE CASCADE, created INTEGER NOT NULL );",
      "CREATE INDEX folder_links_collection ON folder_links(collection,folder);"
    ]
  },
  {
    "name": "0004_workspaces.sql",
    "statements": [
      "CREATE TABLE workspaces ( id TEXT PRIMARY KEY, name TEXT NOT NULL, notify_emails TEXT NOT NULL DEFAULT '[]', origin TEXT, created INTEGER NOT NULL );",
      "INSERT INTO workspaces(id,name,created) VALUES ('default','My workspace',0);",
      "ALTER TABLE collections ADD COLUMN workspace TEXT NOT NULL DEFAULT 'default';",
      "ALTER TABLE collections ADD COLUMN clients TEXT NOT NULL DEFAULT '[]';",
      "CREATE INDEX collections_workspace ON collections(workspace,id);",
      "CREATE INDEX collections_expiry ON collections(expires);",
      "ALTER TABLE api_keys ADD COLUMN workspace TEXT;"
    ]
  },
  {
    "name": "0005_events.sql",
    "statements": [
      "CREATE TABLE events ( seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, workspace TEXT NOT NULL, type TEXT NOT NULL, collection TEXT, collection_name TEXT, actor TEXT NOT NULL, data TEXT NOT NULL DEFAULT '{}', dedupe TEXT UNIQUE, dispatched INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL );",
      "CREATE INDEX events_workspace ON events(workspace,seq);",
      "CREATE INDEX events_waiting ON events(seq) WHERE dispatched=0;",
      "CREATE INDEX events_created ON events(created);",
      "CREATE TABLE smtp ( workspace TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE, host TEXT NOT NULL, port INTEGER NOT NULL, username TEXT NOT NULL, password_enc TEXT NOT NULL, from_name TEXT NOT NULL, from_email TEXT NOT NULL, reply_to TEXT );",
      "CREATE TABLE notification_rules ( workspace TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, event TEXT NOT NULL, team INTEGER NOT NULL DEFAULT 0, client INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (workspace,event) );",
      "INSERT INTO notification_rules(workspace,event,team) VALUES ('default','file.uploaded',1),('default','collection.expiring',1),('default','quota.reached',1);",
      "CREATE TABLE webhooks ( id TEXT PRIMARY KEY, workspace TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, url TEXT NOT NULL, events TEXT NOT NULL, secret_enc TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, created INTEGER NOT NULL );",
      "CREATE INDEX webhooks_workspace ON webhooks(workspace);",
      "CREATE TABLE deliveries ( id TEXT PRIMARY KEY, workspace TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, event TEXT NOT NULL, type TEXT NOT NULL, collection TEXT, kind TEXT NOT NULL, audience TEXT NOT NULL, target TEXT NOT NULL, payload TEXT NOT NULL DEFAULT '{}', count INTEGER NOT NULL DEFAULT 1, group_key TEXT, state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL, lease INTEGER, error TEXT, created INTEGER NOT NULL, updated INTEGER );",
      "CREATE INDEX deliveries_due ON deliveries(state,due);",
      "CREATE INDEX deliveries_workspace ON deliveries(workspace,created,id);",
      "CREATE INDEX deliveries_created ON deliveries(created);",
      "CREATE UNIQUE INDEX deliveries_group ON deliveries(group_key) WHERE group_key IS NOT NULL;"
    ]
  },
  {
    "name": "0006_client_notifications.sql",
    "statements": [
      "INSERT INTO notification_rules(workspace,event,team,client) SELECT id,'collection.created',0,1 FROM workspaces WHERE true ON CONFLICT(workspace,event) DO UPDATE SET client=1;"
    ]
  }
];
