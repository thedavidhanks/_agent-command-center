// Routes for the accounts (Phase 8 spec section 5).
//
// A token travels only in the body of POST /api/accounts and PATCH
// /api/accounts/:id. No route returns it. Fastify's request log records the
// method and the URL, never the body, and the error handler never passes a
// raw error to Fastify, because a JSON parse error can quote part of the body.
import type { FastifyError, FastifyPluginAsync, FastifyReply } from 'fastify';
import { ACCOUNT_KINDS, type AccountInput, type AccountPatch, type OwnerMap } from '../../shared/account-model.js';
import { ConflictError, InvalidInputError, NotFoundError, UnavailableError } from '../git/errors.js';
import type { ProjectAccounts } from '../projects-store.js';
import type { AccountsService } from './service.js';

export interface AccountRoutesOptions {
  accounts: AccountsService;
}

function sendError(err: FastifyError | Error, reply: FastifyReply) {
  if (err instanceof InvalidInputError || err instanceof NotFoundError || err instanceof ConflictError || err instanceof UnavailableError) {
    const details = err instanceof ConflictError ? err.details : undefined;
    return reply.code(err.status).send({ error: err.message, ...(details && typeof details === 'object' ? details : {}) });
  }
  // Schema messages name the field and the rule, never the value.
  if ((err as FastifyError).validation) return reply.code(400).send({ error: err.message });
  const status = (err as FastifyError).statusCode;
  if (typeof status === 'number' && status >= 400 && status < 500) {
    return reply.code(status).send({ error: 'The request is not valid. Send a JSON body that matches the form.' });
  }
  reply.log.error({ errName: err.name }, 'The accounts route failed.');
  return reply.code(500).send({ error: 'The accounts request failed inside ACC.' });
}

const text = (maxLength: number) => ({ type: 'string', maxLength });
const orNull = (maxLength: number) => ({ type: ['string', 'null'], maxLength });

const fields = {
  // The service counts the label's characters after it trims them.
  label: orNull(200),
  login: text(60),
  commitName: text(200),
  commitEmail: text(254),
  email: text(254),
  token: text(1000),
  workspace: text(62),
  projectKey: orNull(64),
  host: text(253),
  user: text(32),
  port: { type: 'integer', minimum: 1, maximum: 65535 },
  basePath: text(250),
} as const;

const gid = '^[0-9]{1,30}$';
const planKeyBody = { type: 'object', additionalProperties: false, required: ['planKey'], properties: { planKey: { type: 'string', minLength: 1, maxLength: 64 } } } as const;

type WithId = { Params: { id: string } };

export const accountRoutes: FastifyPluginAsync<AccountRoutesOptions> = async (app, { accounts }) => {
  app.setErrorHandler((err, _req, reply) => sendError(err as FastifyError, reply));

  app.get('/api/accounts', async () => ({ accounts: accounts.list() }));

  app.post<{ Body: AccountInput }>(
    '/api/accounts',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['kind'],
          properties: { kind: { type: 'string', enum: [...ACCOUNT_KINDS] }, ...fields, workspaceGid: { type: ['string', 'null'], pattern: gid } },
        },
      },
    },
    async (req, reply) => reply.code(201).send(await accounts.create(req.body)),
  );

  app.patch<WithId & { Body: AccountPatch }>(
    '/api/accounts/:id',
    { schema: { body: { type: 'object', additionalProperties: false, properties: { ...fields, workspaceGid: { type: 'string', pattern: gid } } } } },
    async (req) => accounts.patch(req.params.id, req.body ?? {}),
  );

  app.post<WithId>('/api/accounts/:id/check', async (req) => accounts.check(req.params.id));

  // Removing an account, with a preview (Phase 8 spec section 5.2, item 3).
  app.get<WithId>('/api/accounts/:id/removal', async (req) => accounts.removalPreview(req.params.id));
  app.delete<WithId & { Body: { planKey: string } }>('/api/accounts/:id', { schema: { body: planKeyBody } }, async (req) =>
    accounts.remove(req.params.id, req.body.planKey),
  );

  // Filling a GitHub or Bitbucket login volume, with a preview (spec section 6.10, item 1a).
  app.get<WithId>('/api/accounts/:id/fill', async (req) => accounts.fillPreview(req.params.id));
  app.post<WithId & { Body: { planKey: string } }>('/api/accounts/:id/fill', { schema: { body: planKeyBody } }, async (req) =>
    accounts.fill(req.params.id, req.body.planKey),
  );

  // The image of the throwaway containers. A fill or a check builds it when it
  // is missing, and these routes let the page start and follow a build.
  app.get('/api/accounts/image', async () => ({ image: await accounts.imageStatus() }));
  app.post('/api/accounts/image', async (_req, reply) => reply.code(202).send({ image: await accounts.buildImage() }));

  // The NAS key and the pinned host key (spec section 6.11, item 5, and section 12, item 73).
  app.get<WithId>('/api/accounts/:id/nas-key', async (req) => accounts.nasKey(req.params.id));
  app.post<WithId & { Body: { replace?: boolean } | undefined }>(
    '/api/accounts/:id/nas-key',
    { schema: { body: { type: ['object', 'null'], additionalProperties: false, properties: { replace: { type: 'boolean' } } } } },
    async (req, reply) => reply.code(201).send(accounts.makeNasKey(req.params.id, req.body?.replace === true)),
  );
  app.get<WithId>('/api/accounts/:id/host-key', async (req) => accounts.hostKey(req.params.id));
  app.post<WithId & { Body: { fingerprint: string } }>(
    '/api/accounts/:id/host-key',
    {
      schema: {
        body: { type: 'object', additionalProperties: false, required: ['fingerprint'], properties: { fingerprint: { type: 'string', minLength: 1, maxLength: 200 } } },
      },
    },
    async (req) => accounts.trustHostKey(req.params.id, req.body.fingerprint),
  );
  app.delete<WithId>('/api/accounts/:id/host-key', async (req) => accounts.forgetHostKey(req.params.id));

  // A POST, because a pasted URL can hold a token, and the server logs request URLs.
  app.post<{ Body: { remote: string } }>(
    '/api/remote-account',
    { schema: { body: { type: 'object', additionalProperties: false, required: ['remote'], properties: { remote: text(500) } } } },
    async (req) => accounts.match(req.body.remote.trim()),
  );

  // Which account an owner suggests (Phase 8 spec section 5.5).
  app.get('/api/accounts/owner-map', async () => ({ ownerMap: accounts.ownerMap() }));
  app.put<{ Body: { ownerMap: OwnerMap } }>(
    '/api/accounts/owner-map',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['ownerMap'],
          properties: { ownerMap: { type: 'object', maxProperties: 500, additionalProperties: text(40) } },
        },
      },
    },
    async (req) => ({ ownerMap: accounts.setOwnerMap(req.body.ownerMap) }),
  );

  // A project's accounts (Phase 8 spec section 5.4). A field that is left out keeps its value.
  app.put<WithId & { Body: Partial<ProjectAccounts> }>(
    '/api/projects/:id/accounts',
    { schema: { body: { type: 'object', additionalProperties: false, properties: { vcAccountId: orNull(40), asanaAccountId: orNull(40) } } } },
    async (req) => ({ project: await accounts.setProjectAccounts(Number(req.params.id), req.body ?? {}) }),
  );
};
