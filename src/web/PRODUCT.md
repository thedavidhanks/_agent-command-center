# Product

<!-- impeccable:product-schema 1 -->

Dave was away when this file was written. Every fact below comes from the design spec
(`docs/superpowers/specs/2026-12-22-agent-command-center-design.md`) and the repo's
`CLAUDE.md`. Facts marked "(inferred)" are the builder's reading and need Dave's confirmation.

## Platform

web

## Users

1. Dave is the only user (spec section 2).
2. He runs Claude Code agents across about 60 folders in `~/workspace`.
3. He keeps ACC open in a browser tab all day, beside VS Code and his other work tools (inferred).
4. He uses a Windows 11 desktop and a MacBook Air M2.
5. His job in ACC is to notice what needs him, answer it fast, and get back to his own work.

## Product Purpose

1. ACC is Dave's single place to operate agents, so he can stop depending on VS Code for agent work (spec section 1).
2. It finds any project by name, description, or related words.
3. It shows agents grouped by project and then by task.
4. It lets Dave chat with a task's lead agent and answer every question or permission prompt within seconds.
5. It raises sign-in problems before they kill sessions overnight.
6. It shows the files and changes on each task's branch.
7. Success means no agent waits on a question without Dave knowing (anti-goal 4).
8. Success also means Dave spends less of his own time per finished task (spec goal 9).

## Positioning

1. ACC orders everything that needs Dave by how much it blocks (spec section 6.9).
   A sign-in comes first, because one sign-in unblocks every conversation.
2. After Dave answers a prompt, its conversation stays open, and Next takes him to the next item (spec section 6.9, item 7). He can clear a queue without going back to a list.
3. Every agent runs inside its own project's container, and ACC never lets one project reach another's files or GitHub account.

## Operating Context

1. Requests reach Dave through Zoom, Slack, Asana, Jira, email, and RT (spec section 6.13).
2. Dave tracks most work in Asana and uses GitHub issues for some projects.
3. Alerts live only in the page and the tab title. ACC sends no desktop notification and plays no sound (spec section 6.9, item 3).
4. Dave works by day in an office and sometimes in the evening (inferred from the evening and morning sign-in reminders).

## Capabilities and Constraints

1. ACC runs locally and listens only on `127.0.0.1`.
2. ACC must not edit a file outside its own `projects/` folder until Dave confirms a preview that names the change.
3. ACC never merges and never pushes to a base branch.
4. Terms: project, runtime, task, conversation, helper agent, prompt, alert, Later, outside session (spec section 5).
5. The stack is React and Vite with plain CSS. The front end has no UI library.

## Brand Commitments

1. The product name is "Agent Command Center", shortened to "ACC".
2. Dave asked that the pages be designed with the impeccable skill (spec section 6.16).
3. Dave's writing style rules apply to all copy: one idea per sentence, full sentences, and numbered lists of complete sentences.

## Evidence on Hand

1. Project names come from the folders and git origins that Dave adds, such as `sample-notes/trip-assistant`. ACC never scans `~/workspace` (milestone M19).
2. No screenshots, logos, or brand assets exist.

## Product Principles

1. Never let an agent wait without Dave knowing.
2. Spend as little of Dave's attention as possible on each task.
3. Name every change before making it, and let Dave's button press be the approval.
4. Keep projects isolated from each other.

## Accessibility & Inclusion

1. WCAG 2.2 AA contrast and focus states are required (milestone M7 brief).
2. Dave must be able to clear the "needs you" queue from the keyboard.
3. The page follows the system light or dark setting.
