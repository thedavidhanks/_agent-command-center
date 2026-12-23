// The terminal's WebSocket route (milestone M21, spec sections 6.8 item 3
// and 10).
//
// The app-wide onRequest hook in security.ts already rejects a foreign Host
// or Origin on every request, and @fastify/websocket runs that hook before
// it upgrades. A terminal is a shell in a container, so this route adds a
// stricter rule: the upgrade must carry an Origin, and that Origin must be
// the same host and port that the request addressed. A page that another
// local server serves, such as one on localhost:3000, therefore can't open a
// terminal.
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { MAX_TERMINAL_INPUT, TERMINAL_WS_PATH, type TerminalClientMessage } from '../../shared/terminal.js';
import { isLocalHost, isLocalOrigin } from '../security.js';
import type { TerminalService } from './service.js';
import { parseTerminalRequest, TerminalRefused } from './targets.js';

export interface TerminalRoutesOptions {
  terminals: TerminalService;
}

/** True when the Origin is local and names exactly the host and port that the request addressed. */
export function isSameLocalOrigin(host: string | undefined, origin: string | undefined): boolean {
  if (!host || !origin) return false;
  if (!isLocalHost(host) || !isLocalOrigin(origin)) return false;
  try {
    return new URL(origin).host.toLowerCase() === host.toLowerCase();
  } catch {
    return false;
  }
}

async function sameOriginOnly(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (!isSameLocalOrigin(req.headers.host, req.headers.origin)) {
    await reply.code(403).send({ error: 'A terminal opens only from the ACC page itself.' });
  }
}

/** The bytes that one browser message may hold: the input limit in UTF-8 plus room for the JSON. */
const MAX_MESSAGE_BYTES = MAX_TERMINAL_INPUT * 4 + 256;

export const terminalRoutes: FastifyPluginAsync<TerminalRoutesOptions> = async (app, { terminals }) => {
  app.get(TERMINAL_WS_PATH, { websocket: true, onRequest: sameOriginOnly }, (socket, req) => {
    const io = {
      sendJson: (m: unknown) => {
        if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(m));
      },
      sendBytes: (b: Buffer) => {
        if (socket.readyState === socket.OPEN) socket.send(b, { binary: true });
      },
      close: (code: number) => {
        if (socket.readyState === socket.OPEN || socket.readyState === socket.CONNECTING) socket.close(code);
      },
    };

    let request;
    try {
      request = parseTerminalRequest(req.query as Record<string, unknown>);
    } catch (err) {
      io.sendJson({ type: 'error', message: err instanceof TerminalRefused ? err.message : 'ACC refused the terminal.' });
      io.close(1008);
      return;
    }
    const q = req.query as Record<string, unknown>;
    const handle = terminals.open(request, io, { cols: Number(q.cols), rows: Number(q.rows) });

    socket.on('message', (raw: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => {
      if (isBinary) return;
      const text = Buffer.isBuffer(raw) ? raw : Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw);
      if (text.length > MAX_MESSAGE_BYTES) {
        io.sendJson({ type: 'error', message: 'ACC dropped a paste that was larger than 64 KB.' });
        return;
      }
      let msg: TerminalClientMessage;
      try {
        msg = JSON.parse(text.toString('utf8')) as TerminalClientMessage;
      } catch {
        return;
      }
      if (msg?.type === 'input' && typeof msg.data === 'string') handle.input(msg.data);
      else if (msg?.type === 'resize') handle.resize(Number(msg.cols), Number(msg.rows));
    });
    const end = () => void handle.end();
    socket.on('close', end);
    socket.on('error', end);
  });
};
