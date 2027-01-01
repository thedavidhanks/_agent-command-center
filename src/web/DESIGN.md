---
name: Agent Command Center
description: A calm, dense operator tool for answering agents across every project.
colors:
  ground: "oklch(0.972 0.006 250)"
  panel: "oklch(0.995 0.002 250)"
  panel-2: "oklch(0.952 0.009 250)"
  panel-3: "oklch(0.925 0.012 250)"
  ink: "oklch(0.24 0.025 262)"
  ink-2: "oklch(0.45 0.022 262)"
  line: "oklch(0.885 0.012 255)"
  line-strong: "oklch(0.78 0.016 255)"
  rail: "oklch(0.285 0.06 260)"
  rail-ink: "oklch(0.97 0.01 250)"
  rail-hot: "oklch(0.86 0.12 85)"
  accent: "oklch(0.49 0.15 258)"
  accent-soft: "oklch(0.935 0.035 255)"
  focus: "oklch(0.56 0.19 258)"
  ok: "oklch(0.47 0.12 150)"
  warn: "oklch(0.48 0.11 65)"
  danger: "oklch(0.5 0.18 27)"
  holder-signin: "oklch(0.925 0.05 5)"
  holder-question: "oklch(0.93 0.07 88)"
  holder-permission: "oklch(0.925 0.045 250)"
  holder-failure: "oklch(0.925 0.05 40)"
  holder-container: "oklch(0.925 0.045 305)"
  holder-done: "oklch(0.925 0.05 155)"
typography:
  page-title:
    fontFamily: "system-ui, -apple-system, Segoe UI, Roboto, Helvetica Neue, Arial, sans-serif"
    fontSize: "1.375rem"
    fontWeight: 650
    lineHeight: 1.25
    letterSpacing: "-0.01em"
  panel-title:
    fontFamily: "system-ui, -apple-system, Segoe UI, Roboto, Helvetica Neue, Arial, sans-serif"
    fontSize: "1rem"
    fontWeight: 650
    lineHeight: 1.25
  body:
    fontFamily: "system-ui, -apple-system, Segoe UI, Roboto, Helvetica Neue, Arial, sans-serif"
    fontSize: "0.875rem"
    fontWeight: 400
    lineHeight: 1.45
  meta:
    fontFamily: "system-ui, -apple-system, Segoe UI, Roboto, Helvetica Neue, Arial, sans-serif"
    fontSize: "0.8125rem"
    fontWeight: 400
    lineHeight: 1.45
  holder-label:
    fontFamily: "system-ui, -apple-system, Segoe UI, Roboto, Helvetica Neue, Arial, sans-serif"
    fontSize: "0.75rem"
    fontWeight: 700
    letterSpacing: "0.05em"
  code:
    fontFamily: "ui-monospace, Cascadia Mono, SF Mono, Menlo, Consolas, monospace"
    fontSize: "0.8125rem"
    lineHeight: 1.5
rounded:
  sm: "4px"
  md: "6px"
  pill: "999px"
spacing:
  s1: "4px"
  s2: "8px"
  s3: "12px"
  s4: "16px"
  s5: "24px"
  s6: "32px"
components:
  button:
    backgroundColor: "{colors.panel}"
    textColor: "{colors.ink}"
    rounded: "{rounded.md}"
    padding: "5px 13px"
    height: "32px"
  button-primary:
    backgroundColor: "{colors.accent}"
    textColor: "{colors.panel}"
    rounded: "{rounded.md}"
    padding: "5px 13px"
    height: "32px"
  tag:
    backgroundColor: "{colors.panel-2}"
    textColor: "{colors.ink-2}"
    rounded: "{rounded.pill}"
    height: "20px"
  strip-holder:
    width: "100px"
    typography: "{typography.holder-label}"
---

# Design System: Agent Command Center

This file records the visual system that the M7 front end ships.
Milestone M13 extended it for the Phase 3 pages: Catalog, New project, Project settings, and the new Settings sections.
Milestone M16 extended it for the Phase 6 pages: agent suggestions, trials, Apply, adopted agents, and the usage records.
Milestone M21 added the terminal dock for sign-in.
`PRODUCT.md` beside it records the product facts that the design serves.
The tokens live in `styles/tokens.css`. The frontmatter repeats the light values, and `tokens.css` holds the dark values.

## Overview

**Creative North Star: "The strip bay"**

Air traffic controllers track each flight on a paper strip in a coloured holder.
The strips sit in a bay in the order that they need attention, and a controller moves a strip to another rack when its state changes.
ACC treats everything that needs Dave the same way.
Each alert is a strip, and the needs-you list is the bay.
Later moves a strip to a lower rack.

The world lends ACC four things: type, palette, density, and the strip.
Navigation, forms, tabs, and tables stay the standard web controls, so the tool disappears into the work.
The page refuses the grey admin card grid and the dark terminal dashboard with one neon accent.

**Key Characteristics:**

1. An ink-blue rail carries the shell in both modes.
2. Content sits on cool paper grounds in light mode and on cool slate in dark mode.
3. Each strip has a tinted holder cell that names its kind in words.
4. One system sans carries everything, and mono appears only for code, paths, branches, and diffs.
5. The layout is dense, with 14px body text and a 4px spacing step.

## Colors

The palette is restrained, with tinted cool neutrals, one blue accent, and six holder tints that each do one job.

### Primary

- **Ink-blue rail** (`--rail`): The header band. It holds navigation, search, and the counts.
- **Signal blue** (`--accent`): Primary buttons, links, the current tab, and selected options. It is never decoration.
- **Rail amber** (`--rail-hot`): The header count when something needs Dave. It is the only warm field in the shell.

### Neutral

- **Paper** (`--ground`): The page.
- **Sheet** (`--panel`): Panels and strips.
- **Shelf** (`--panel-2`, `--panel-3`): Code blocks, previews, the Later rack, and the bay behind the strips.
- **Ink** (`--ink`, `--ink-2`): Text. Secondary text keeps at least 4.5:1 against every ground.
- **Rule** (`--line`, `--line-strong`): Borders and row separators.

### Holders

- **Rose** (`--h-signin-*`): Sign-in alerts and reminders.
- **Buff** (`--h-question-*`): Agent questions, tasks that wait on Dave, and catalog items that wait on his review.
- **Blue** (`--h-permission-*`): Permission prompts and modified files.
- **Brick** (`--h-failure-*`): Failed runtimes, conversation errors, and deleted files.
- **Violet** (`--h-container-*`): Container choices and renamed files.
- **Green** (`--h-done-*`): Replies that are ready to review, finished tasks, active tasks, added files, and approved catalog items.

### Named Rules

**The Holder Rule.** A holder tint always sits behind a word that names the kind. Colour never carries meaning alone.

**The One Warm Field Rule.** Only the header count turns amber, and only while something needs Dave.

## Typography

**UI font:** the system sans stack. It reads as the operating system itself, which suits a tool that Dave keeps open all day.
**Code font:** the system mono stack. It marks text that a machine reads, such as commands, paths, branches, and diffs.

### Hierarchy

- **Page title** (650, 22px, 1.25): One per page.
- **Panel title** (650, 16px, 1.25): Each panel's heading.
- **Body** (400, 14px, 1.45, at most 75ch for prose): Chat text, descriptions, and alert bodies.
- **Meta** (400, 13px): Hints, tables, strip metadata, and counts. Counts use tabular numerals.
- **Holder label** (700, 12px, uppercase, 0.05em tracking): Only inside a strip holder.

## Layout

1. Pages sit in a 96rem container with 16px gutters.
2. Home fills the window with two panes that scroll by themselves. The list is 20rem to 26rem wide, and the conversation takes the rest.
   Under 1100px the list and the conversation take turns. Under 720px the page scrolls instead of the panes.
3. The project page splits 7 to 4 between tasks and the runtime side column.
4. The task page splits 2 to 1 between the chat and the prompts and usage column. Branch files span the full width below.
5. The catalog splits 7 to 4 between the catalog and the permission bundles.
6. The new project form splits 7 to 5 between the project facts and the container, catalog, and bundle choices.
   Its preview step fills the width, with a sticky 22rem create panel on the right.
7. Project settings split 7 to 5 between the file sections and the settings that live in ACC's database.
8. The trial pages split 7 to 4 between the cases or results and a side column. The draft's cost panel is sticky in the side column.
9. The setup screen puts a 17rem progress list left of one step panel (Phase 8). Its header shows no navigation until setup is complete.
10. Every split collapses to one column under 1100px. Under 860px the rail wraps and the search takes its own row.
11. Space follows a 4px step. Groups use 4px to 8px, and panels use 16px.

## Elevation & Depth

The system is flat. Borders and tonal layers carry depth.
Two shadows exist.

1. `--shadow` is for small raised controls.
2. `--shadow-raised` lifts only the open strip, so Dave sees which alert he is answering.

## Shapes

1. Panels, strips, and buttons use a 6px radius. Inputs, code, and kbd keys use 4px.
2. Tags and the header count are pills.
3. Placeholder panels use a dashed border, which marks work that a later milestone fills.

## Components

### Strips (the signature component)

1. A strip is a three-column row: the holder cell (100px), the title and metadata, and the waiting time in tabular numerals.
2. The title is a button that opens the strip in place. An open strip lifts and continues its holder tint down the left side.
3. The Later rack drops the holder tint to a quiet grey, so postponed strips recede.
4. Task rows on the project page use the same strip with a status holder.
5. An alert card is an open strip without the button. Home shows it above the message box, or alone for an alert without a conversation.

### Conversation rows

1. A row on Home is a small strip. Its header holds the topic, the project in a lighter weight, and the waiting time.
2. A small holder tag names the kind or the state in a word. The tint never stands without its word.
3. The latest words follow the tag, cut at three lines. A question that ends the agent's reply follows in full, in the ink colour.
4. The selected row takes the accent border and the soft accent ground. No row uses a coloured side bar.

### Message box

1. The mode and the model sit side by side under the text, as quiet buttons that show the current choice without a label. A chevron points to where the menu opens.
   The menu grows out of its button in the top layer. Each option holds a name, a line of detail, and a check on the current one.
2. The command menu opens in the page flow above the text. The arrow keys move in it, Tab completes a name, Enter runs it, and Escape closes it.
3. "Helpers and usage" is one folded row under the header, with the tokens and the cost on its summary line.

### Review strips (milestone M13)

1. A catalog item is a strip whose holder names its review state in words.
2. Approved takes the green holder. Unreviewed takes the buff holder, because the item waits on Dave.
3. Rejected keeps a quiet grey holder on the shelf ground, so a rejected item recedes like a Later strip.
4. The review buttons sit in the strip's third column, where a queue strip shows its waiting time.
5. A plugin strip opens in place to list its skills, agents, and MCP servers.
   Each child row carries a state tag, which is a small holder-tinted label that names the state.

### Previews that name the change (milestone M13)

1. A preview lists its actions as numbered sentences first, then the problems, then the warnings.
2. The creation preview shows every file's full contents, every command in a code block under its sentence, the remote, the first push, and the container definition.
3. The create button names the folder, the remote, and the single push.
4. A GitHub remote adds a confirm field. The create button stays off until Dave types the exact owner/name.
5. A stale plan shows a notice above the new preview. ACC never acts on a plan that Dave did not see.
6. Project settings gather file changes into one draft.
   A row marked for the draft takes the accent-soft tint, and a removed rule is struck through.
7. A sticky change bar offers "Preview the change" while the draft holds anything.
   The apply button names each file that it writes, such as "Apply: write .claude/settings.json".
8. A panel whose settings live only in ACC's database carries a "saves at once" tag.
   After a save, a green note says in full sentences what changed.

### Findings (milestone M15)

1. A finding is a strip whose holder names what Dave can do with it.
   1. Proposed takes the buff holder, because the change waits on Dave.
   2. Check takes the buff holder too. ACC waits for Dave's manual change.
   3. Allow takes the permission holder. It marks an "Always allow" proposal.
   4. Flagged takes the failure holder. It marks Dave's own flag before the judge reads it.
   5. No change takes the neutral holder. The judge found a problem but proposed nothing.
2. A global file change carries a warn tag that says "you edit it by hand".
3. The proposed text sits in a quote block. The preview shows "Now" and "After the change" side by side.

### Went wrong (milestone M15)

1. Each chat message has a quiet "Went wrong" button in a third column beside the message.
2. The button shows on hover and on focus. A touch screen shows it always.
3. The open form spans the whole row under the message, so the message keeps its width.
4. A targeted message from a finding's link takes a focus-blue outline.

### Handoff boxes (milestone M15)

1. A handoff box is a shelf-toned decision box inside the chat panel.
2. It lists the effect in numbered sentences before the button.
3. The button names the effect, such as "Move to VS Code: end ACC's Claude process".
4. An unverified link carries a warn tag that says "unverified link".

### History strips (milestone M15)

1. An outside conversation is a strip with a Host or Container holder in the neutral tone.
2. A live record carries a warn tag. A continued record carries a green tag.
3. In a side column, an open strip drops the holder stripe so the text keeps its width.

### Suggestion strips (milestone M16)

1. An agent suggestion is a strip whose holder names its state in words.
   1. Suggested takes the buff holder, because the suggestion waits on Dave.
   2. In trial takes the permission holder while a trial runs.
   3. Failed takes the failure holder after a trial that did not pass.
   4. Passed and Applied take the green holder.
   5. Dismissed suggestions move to a Dismissed rack with the quiet grey of the Later rack.
2. The evidence sits in a row of meters: calls, median cost, median time, median tokens, and projects. The server's sentences follow as a plain list.
3. An adoption finding without a proposal takes the failure holder with the words "Below trial".

### Trials (milestone M16)

1. A case is a shelf-toned box with a strong rule. It names its project, its commit in mono, and its original agent type and model above the prompt field.
2. A past call is a row with a checkbox. A picked row takes the accent-soft tint, and a call that can't be a case sits on the shelf with its reason under it.
3. The cost estimate leads with a main meter for the total. The actions follow as numbered sentences, as in every preview.
4. The confirm button names the runs and the cost, such as "Confirm: start 6 runs for about $1.42".
5. A running trial shows a native progress bar in the accent colour and a live sentence such as "2 of 6 runs are finished".
6. The recommended row of the results table takes the accent-soft tint and a "recommended" tag. The recommendation sits in a decision box with the reason sentences.
7. A grade is a tag: pass is green, partial is warn, and fail is danger.

### Wide tables (milestone M16)

1. A table with more than four columns sits in a scroll region with a name and `tabindex="0"`. The region scrolls sideways, and the page never does.
2. A grid child that holds such a region gets `min-width: 0`, so the region can shrink below the table's width.

### Focus below the rail (milestone M16)

1. The rail wraps onto several lines on a phone, so its height is not fixed.
2. `Shell.tsx` measures the rail with a ResizeObserver and writes the height to `--rail-live` on the root element.
3. The `html` rule uses `--rail-live` for `scroll-padding-top` at every width. The browser therefore scrolls a focused control clear of the rail, which WCAG 2.2 criterion 2.4.11 requires.
4. A sticky part below the rail must not assume that the rail is `--rail-h` tall on a phone.

### Field errors (milestone M16)

1. A field with an error sets `aria-invalid="true"` and names its error with `aria-describedby`.
2. The shared field rule gives such a field a danger border, two pixels thick. The danger token has at least 5.7:1 contrast against every field surface in both schemes.
3. A form message may then say "the fields marked in red", because the red border is real.

### Terminal dock (milestone M21)

1. The sign-in terminal docks at the bottom of the window. It sits at the end of the page and sticks to the window's bottom edge, so it never covers the end of a page.
2. The dock is a sheet with a strong top rule and the raised shadow. Its content keeps the 96rem page width.
3. The head holds the terminal icon, the title, a state tag, and "Close the terminal" on the right. The tag names the state in words: Connecting, Connected, "Ended with exit code N", or Error.
4. A facts row names the container in mono with a tag that says "project runtime" or "throwaway, removed on close". It also names the user and the command in mono.
5. A full sentence under the facts names the account or volume that the sign-in changes.
6. The terminal screen is a framed box in the mono stack. xterm.js needs plain colours, so its two themes use hex values. Every foreground keeps at least 4.5:1 against its background.
7. The screen takes the focus ring while the terminal has focus.
8. Under the screen, a hint says how to leave the terminal, a real link opens the last https link that the command printed, and a status line says the state in full sentences.
9. The dock is not a modal. Escape leaves the terminal, and the rest of the page stays reachable.

### Scope notes

A scope note is a shelf-toned box with a strong rule. It gives context that is not a warning, such as where ACC project rules apply.
It never uses the warm warn tint.

### Steps

The new project page names its steps in a row of pills. The current step takes the accent-soft fill and a numbered signal-blue dot.

### Buttons

1. The default button is a sheet with a strong rule. The primary button is signal blue. The danger button is brick.
2. A quiet button has no border until hover.
3. Buttons that have a keyboard shortcut show it in a kbd key, such as "Later l".

### Prompt answers

1. A permission prompt shows the command in a code block, then Allow once, Allow always, and Deny.
2. Allow always and Deny open an inline form in place. Neither uses a modal.
3. A question shows each option as a full-width selectable row. The recommended option carries a blue "Recommended" tag and a blue outline.
4. "Other" is always the last option, and it reveals a text field.

### Inputs

Inputs are 32px tall with a strong rule. Focus draws a 2px focus-blue ring.

### Navigation

The rail's current page gets a lighter tab with an underline in rail ink.
The rail starts with the Home tab, which is its one tab for Home. It shows no mark and no app name.
Only the setup screen, which has no tabs, shows the name "Agent Command Center", as plain text.

### Setup steps (Phase 8)

1. Each step is a strip whose holder cell names its state: Done, Needs you, Failed, Skipped, or Checking.
2. A step that Dave can't open yet says "Not yet" in a neutral cell and is not a link.
3. Each check shows its result, one sentence, and, after a failure, how to fix it. New results arrive in a polite live region.
4. A value from the private defaults file carries the tag "From your private defaults file" and a sentence that says ACC has not saved it.
5. Moving to another step puts focus on that step's heading.

### Accounts (Phase 8)

1. The Accounts section lists GitHub, Bitbucket, NAS, and Asana accounts under one heading each. Rows are divided by hairlines and never boxed.
2. The tag beside the name gives the account's state in words, such as "check passed" or "needs a sign-in".
3. Fill and Remove open their preview in place. The confirm button names the volume or the account.
4. Every version control picker shows the kind after the name, as in "Volunteer (GitHub)". "Add an account" opens the same form below the picker.
5. The setup banner names each failed check and links to its step. It is the only banner about settings.

### Focus

Every interactive element shows a 2px focus ring with a 2px offset. Inside a strip or a file row, the ring sits inset.

## Do's and Don'ts

### Do:

- **Do** put a word in every holder, such as "Question" or "Ready to review".
- **Do** show the waiting time and every count in tabular numerals.
- **Do** keep standard controls: native radios, checkboxes, selects, and buttons.
- **Do** name the change on every button that changes a file, such as "Start: create branch x in .claude/worktrees/x".
- **Do** check new colours against both modes with axe.
- **Do** keep a saved token, key, or secret out of every field after a save. Show only its status.

### Don't:

- **Don't** draw a thin coloured bar down one side of a box. Use a holder cell, a tint, or a full border.
- **Don't** use mono for anything a person wrote, such as descriptions or chat text.
- **Don't** add a modal for a task that can happen in place.
- **Don't** add a heading label above a heading.
- **Don't** use unicode symbols or emoji as icons. The icons in `components/icons.tsx` share one 1.5px stroke.
