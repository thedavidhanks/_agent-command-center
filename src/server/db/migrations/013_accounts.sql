-- Migration 013: accounts (Phase 8 spec sections 5.1 and 5.4).
--
-- This file only adds the new table and the two project columns. The code in
-- src/server/accounts/migrate.ts then converts the "personal" and "work"
-- data and drops projects.account, all in one transaction. The presence of
-- projects.account means that the conversion has not run yet.
--
-- No secret ever goes in this table. Tokens live in files in the data folder,
-- and logins live in Docker volumes and in ACC's SSH folder.
CREATE TABLE accounts (
  -- A stable short ID that ACC generates. Volume names use it.
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('github', 'bitbucket', 'nas', 'asana')),
  label TEXT,
  -- The GitHub login, Bitbucket username, NAS user@host:port, or Asana
  -- workspace GID. A Bitbucket account holds its email here until ACC has read
  -- the username. An Asana account without a workspace holds ''.
  identifier TEXT NOT NULL,
  commit_name TEXT,
  commit_email TEXT,
  -- Settings of the account's own kind that are not secret.
  settings_json TEXT NOT NULL DEFAULT '{}',
  -- Where the account's login lives: a Docker volume for GitHub and Bitbucket,
  -- and a folder inside ACC's SSH folder for a NAS key, where '.' means the SSH
  -- folder itself. A migrated account keeps its old name. Null for Asana.
  login_store TEXT,
  -- 1 once ACC filled the login volume or saw a login in it.
  login_filled INTEGER NOT NULL DEFAULT 0,
  last_check_at TEXT,
  -- JSON with "ok" and "message".
  last_check_result TEXT,
  created_at TEXT NOT NULL
);

-- Two accounts of one kind never share a label, and two version-control
-- accounts of one kind never share an identifier (Phase 8 spec sections 5.1,
-- item 1.3, and 5.2, item 4).
CREATE UNIQUE INDEX accounts_label ON accounts(kind, label COLLATE NOCASE) WHERE label IS NOT NULL;
CREATE UNIQUE INDEX accounts_identifier ON accounts(kind, identifier COLLATE NOCASE) WHERE kind <> 'asana';
-- No two accounts share a login volume or a key folder.
CREATE UNIQUE INDEX accounts_login_store ON accounts(kind, login_store) WHERE login_store IS NOT NULL;

-- Null means none.
ALTER TABLE projects ADD COLUMN vc_account_id TEXT REFERENCES accounts(id);
ALTER TABLE projects ADD COLUMN asana_account_id TEXT REFERENCES accounts(id);
