# Phase 8 message log

The build agent keeps this log (Phase 8 spec, section 8.2, item 4). Times are
UTC. The log never holds the ntfy topic.

| Number | Sent | Message | Default | Dave's answer |
|---|---|---|---|---|
| Q1 | 2026-12-25 | Where does each NAS account's SSH key live? A) A folder per account in ACC's own SSH volume. B) A Docker volume per account, as section 5.1 says. Only ACC's server uses the key, and it can't read a volume that it doesn't mount. | A | A, on 2026-12-25 in the Claude Code session |
| Q2 | 2026-12-25 | The Salesforce add-on was limited to "work" projects, and that category goes away. A) Any project can choose the add-on. B) Remove the add-on's limit only for projects that Dave lists in Settings. | A | A, on 2026-12-25 in the Claude Code session |
| Q3 | 2026-12-25 | Which account can a project use when its git remote is not GitHub, Bitbucket, or a known NAS? A) Any version-control account, or none, and the migration keeps the old one. B) None only. | A | A, on 2026-12-25 in the Claude Code session |
| R1 | 2026-12-25 | Look at the setup screen and Settings, Accounts, on the dev instance on port 4318. It starts as a new instance with empty data. | None | R1 change, on 2026-12-25 in the Claude Code session: the clone URL picks the version-control account. R1 change, on 2026-12-26 in the same session: each conversation has its own permission mode. Dave approved the changes and asked for the merge into main on 2026-12-26 in the same session. |

## Messages from Dave without a number

| Received | Message | What the agent did |
|---|---|---|
| 2026-12-25 03:16 | "I'm here." | Confirmed that replies arrive. No change to the build. |
| 2026-12-25 05:49 | "Thank you. I will review in the morning. Stop your routine." | Stopped the 15-minute checks and the hourly reports. R1 stays open. |
