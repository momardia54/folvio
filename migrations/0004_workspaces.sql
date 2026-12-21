CREATE TABLE workspaces (
 id TEXT PRIMARY KEY,
 name TEXT NOT NULL,
 notify_emails TEXT NOT NULL DEFAULT '[]',
 origin TEXT,
 created INTEGER NOT NULL
);
INSERT INTO workspaces(id,name,created) VALUES ('default','My workspace',0);
ALTER TABLE collections ADD COLUMN workspace TEXT NOT NULL DEFAULT 'default';
ALTER TABLE collections ADD COLUMN clients TEXT NOT NULL DEFAULT '[]';
CREATE INDEX collections_workspace ON collections(workspace,id);
CREATE INDEX collections_expiry ON collections(expires);
-- NULL marks keys created before workspaces existed; they keep full access.
ALTER TABLE api_keys ADD COLUMN workspace TEXT;
