-- Clients are told when a collection is created for them, unless this is switched off.
INSERT INTO notification_rules(workspace,event,team,client) SELECT id,'collection.created',0,1 FROM workspaces WHERE true ON CONFLICT(workspace,event) DO UPDATE SET client=1;
