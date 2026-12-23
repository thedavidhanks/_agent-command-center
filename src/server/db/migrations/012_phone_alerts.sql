-- Phase 7, milestone M25, GitHub issue #1. A phone push goes out for a
-- project's alert only when phone alerts are on both globally (the Settings
-- switch, kept outside SQLite with the ntfy topic and token) and for that
-- project. Dave decided on 2026-12-23 at 19:43 UTC that phone alerts start
-- OFF for every project, including every project that already existed, so
-- this column defaults to 0. This is a plain non-secret boolean, so it lives
-- in SQLite like the rest of a project's settings.
ALTER TABLE projects ADD COLUMN phone_alerts_enabled INTEGER NOT NULL DEFAULT 0;
