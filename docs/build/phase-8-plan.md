# Phase 8 build plan

This plan splits the Phase 8 spec into work packages. The spec is
[../superpowers/specs/2026-12-24-first-run-setup-and-accounts-design.md](../superpowers/specs/2026-12-24-first-run-setup-and-accounts-design.md).
Where this plan and the spec differ, the spec wins, except for the calls in
"Decisions for the builder" below, which spec section 10 also records.

## Contracts

`src/shared/account-model.ts` and `src/shared/setup.ts` hold the types.
`Project` carries `vcAccountId` and `asanaAccountId` in place of `account`.
All errors use the existing `{ error }` body.

Account routes:

1. `GET /api/accounts` returns `{ accounts: AccountView[] }`.
2. `POST /api/accounts` takes `AccountInput` and returns `AccountResult`. A
   duplicate identifier or label answers 409. For Asana with several
   workspaces and no `workspaceGid`, the account is saved without a workspace
   and `workspaces` lists the choices.
3. `PATCH /api/accounts/:id` takes `AccountPatch` and returns `AccountResult`.
4. `POST /api/accounts/:id/check` runs the kind's check and returns
   `AccountResult`. A failed check is a 200 with `lastCheck.ok` false.
5. `GET /api/accounts/:id/removal` returns `AccountRemovalPreview`.
   `DELETE /api/accounts/:id` takes `{ planKey }`.
6. `GET /api/accounts/:id/fill` returns `AccountFillPreview`.
   `POST /api/accounts/:id/fill` takes `{ planKey }` and returns
   `AccountResult`. GitHub and Bitbucket only.
7. `GET /api/accounts/:id/nas-key`, `POST /api/accounts/:id/nas-key` with
   `{ replace? }`, `GET /api/accounts/:id/host-key`, and
   `POST /api/accounts/:id/host-key` with `{ fingerprint }` keep the types in
   `src/shared/creation.ts`. NAS only.
8. `GET` and `PUT /api/accounts/owner-map` use `{ ownerMap: OwnerMap }`.
9. `PUT /api/projects/:id/accounts` takes
   `{ vcAccountId?, asanaAccountId? }`, where null means none, and returns
   `{ project }`. A kind mismatch answers 400.
10. The add, clone, and create bodies take `vcAccountId` and
    `asanaAccountId` in place of `account`. Previews return
    `suggestedVcAccountId` and `remoteKind: RemoteKind`.
11. The terminal purpose `github-volume` takes an account ID as its `id`.
12. The Asana task routes take an account ID.
13. `GET /api/accounts/image` reports the image that account checks run from,
    and `POST /api/accounts/image` builds it.
14. `DELETE /api/accounts/:id/host-key` forgets a NAS account's trusted host
    key.
15. `POST /api/remote-account` takes `{ remote }` and returns
    `RemoteAccountMatch`. It is a POST so that a URL never lands in a log.

Setup routes:

1. `GET /api/setup/status` returns `SetupStatus`.
2. `POST /api/setup/check` takes `{ checks?: ReadinessCheckId[] }`, runs those
   checks (all of them when omitted), and returns `SetupStatus`.
3. `POST /api/setup/skip` takes `{ item, skipped }` and returns `SetupStatus`.
4. `POST /api/setup/complete` sets the flag. It answers 409 with
   `NotReadyBody` while a check does not pass.
5. The routes that add, clone, create, or import a project answer 409 with
   `NotReadyBody` while readiness fails.
6. The provider is saved through the existing provider settings route.

## Decisions for the builder

1. Migration 013 (SQL) creates `accounts` and adds the two project columns.
   `src/server/accounts/migrate.ts` then converts the old data in one
   transaction and drops `projects.account` in that same transaction. The
   presence of that column means the conversion has not run.
2. The conversion runs only on a database that existed before this start. A
   fresh database gets no account from the private defaults file.
3. The project ID and region count as set on a fresh instance only after
   Dave saves them. An instance with setup complete accepts the effective
   value, whatever its source.
4. Readiness stores its results. The provider result is tied to a
   fingerprint of the project ID, region, and model, so a change makes it
   unchecked. Adding a project never repeats a passing model call. At
   startup, an instance with setup complete runs any unchecked check.
5. NAS keys stay in ACC's own SSH volume, one folder per account
   (`acc-nas-<id>/`). Dave confirmed this on 2026-12-25 (Q1).
6. The Salesforce add-on no longer depends on the account. Dave confirmed this on 2026-12-25 (Q2).
7. The Bitbucket API needs the Atlassian email as well as the token, so the
   account form asks for the email, and ACC reads the username from the API.
8. Bitbucket API tokens and Asana tokens stay in mode 0600 files in the data
   folder, version 2, keyed by account ID, for ACC's own API calls.

## Work packages

1. **A, accounts server.** Migration, store, checks, routes, runtime mounts,
   sessions, creation, add-project, tasks, terminal, and their tests.
2. **B, setup server.** Readiness, host path detection, setup routes, the 409
   guard, smoke test, and their tests.
3. **C, front end.** Setup screen, Accounts section, pickers, banner, and the
   web unit tests.
4. **D, integration.** Merge, browser tests, live and Docker tests, docs.
5. **E, review.** An independent review against the spec's section 11.
