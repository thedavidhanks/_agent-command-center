// Copies the SQL migrations next to the compiled server, because tsc copies
// only TypeScript output. It also copies the outside-session hook program
// (milestone M10), which the server installs from dist/node/hook.
import { cpSync, mkdirSync } from 'node:fs';

const from = new URL('../src/server/db/migrations/', import.meta.url);
const to = new URL('../dist/node/server/db/migrations/', import.meta.url);
mkdirSync(to, { recursive: true });
cpSync(from, to, { recursive: true });

const hookTo = new URL('../dist/node/hook/', import.meta.url);
mkdirSync(hookTo, { recursive: true });
cpSync(new URL('../src/hook/permission-hook.cjs', import.meta.url), new URL('permission-hook.cjs', hookTo));
