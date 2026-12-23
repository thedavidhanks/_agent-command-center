// Copies the SQL migrations next to the compiled server, because tsc copies
// only TypeScript output.
import { cpSync, mkdirSync } from 'node:fs';

const from = new URL('../src/server/db/migrations/', import.meta.url);
const to = new URL('../dist/node/server/db/migrations/', import.meta.url);
mkdirSync(to, { recursive: true });
cpSync(from, to, { recursive: true });
