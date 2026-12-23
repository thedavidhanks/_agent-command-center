// Catalog and permission bundle routes (spec section 5, items 7 and 8, and
// section 6.12, items 1 to 3).
import type { FastifyError, FastifyPluginAsync, FastifyReply } from 'fastify';
import type { CatalogFilter, CatalogKind, ReviewState } from '../../shared/catalog.js';
import { ConflictError, InvalidInputError, NotFoundError, UnavailableError } from '../git/errors.js';
import type { BundleInput, BundlePatch } from './bundles.js';
import { normalizeRules, RuleValidationError, validateRules } from './rules.js';
import type { CatalogService } from './service.js';

export interface CatalogRoutesOptions {
  catalog: CatalogService;
}

const KINDS: CatalogKind[] = ['plugin', 'skill', 'agent', 'mcp_server'];
const STATES: ReviewState[] = ['unreviewed', 'approved', 'rejected'];

// The rule length limit lives in rules.ts. The schema allows a little more,
// so a long rule gets the plain-English message instead of a schema error.
const ruleList = { type: 'array', maxItems: 1000, items: { type: 'string', maxLength: 2000 } } as const;
const nullableText = (max: number) => ({ type: ['string', 'null'], maxLength: max });

function idOf(raw: string): number {
  const id = Number(raw);
  if (!Number.isInteger(id) || id < 1) throw new NotFoundError('Not found.');
  return id;
}

function sendError(err: FastifyError | Error, reply: FastifyReply) {
  if (err instanceof RuleValidationError) {
    return reply.code(400).send({ error: err.message, problems: err.problems });
  }
  if (
    err instanceof InvalidInputError ||
    err instanceof NotFoundError ||
    err instanceof ConflictError ||
    err instanceof UnavailableError
  ) {
    const details = err instanceof ConflictError ? err.details : undefined;
    return reply.code(err.status).send({ error: err.message, ...(details ? { details } : {}) });
  }
  if ((err as FastifyError).validation) return reply.code(400).send({ error: err.message });
  return reply.send(err);
}

export const catalogRoutes: FastifyPluginAsync<CatalogRoutesOptions> = async (app, { catalog }) => {
  app.setErrorHandler((err, _req, reply) => sendError(err as FastifyError, reply));

  // ---- Catalog ----

  app.get<{ Querystring: { kind?: CatalogKind; state?: ReviewState; plugin?: string; q?: string; includeMissing?: string } }>(
    '/api/catalog',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            kind: { type: 'string', enum: KINDS },
            state: { type: 'string', enum: STATES },
            plugin: { type: 'string', maxLength: 300 },
            q: { type: 'string', maxLength: 200 },
            includeMissing: { type: 'string', enum: ['0', '1', 'true', 'false'] },
          },
        },
      },
    },
    async (req) => {
      catalog.ensureScanned();
      const { kind, state, plugin, q, includeMissing } = req.query;
      const filter: CatalogFilter = {
        ...(kind ? { kind } : {}),
        ...(state ? { state } : {}),
        ...(plugin ? { plugin } : {}),
        ...(q ? { q } : {}),
        includeMissing: includeMissing === '1' || includeMissing === 'true',
      };
      return { items: catalog.list(filter), lastScan: catalog.lastScan() };
    },
  );

  app.post('/api/catalog/scan', async () => ({ result: catalog.scan() }));

  app.get<{ Params: { id: string } }>('/api/catalog/:id', async (req) => {
    const item = catalog.get(idOf(req.params.id));
    const children = item.kind === 'plugin' ? catalog.list({ plugin: item.key, includeMissing: !item.present }) : [];
    return { item, children };
  });

  app.put<{ Params: { id: string }; Body: { state: ReviewState; note?: string | null } }>(
    '/api/catalog/:id/review',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['state'],
          properties: {
            state: { type: 'string', enum: STATES },
            note: nullableText(2000),
          },
        },
      },
    },
    async (req) => ({ item: catalog.setReview(idOf(req.params.id), req.body.state, req.body.note) }),
  );

  // ---- Permission bundles ----

  app.get('/api/bundles', async () => ({ bundles: catalog.bundles.list() }));

  app.get<{ Params: { id: string } }>('/api/bundles/:id', async (req) => {
    const id = idOf(req.params.id);
    const bundle = catalog.bundles.get(id);
    if (!bundle) throw new NotFoundError(`The permission bundle with id ${id} doesn't exist.`);
    return { bundle };
  });

  app.post<{ Body: BundleInput }>(
    '/api/bundles',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['name'],
          properties: {
            name: { type: 'string', maxLength: 200 },
            description: nullableText(4000),
            allow: ruleList,
            deny: ruleList,
          },
        },
      },
    },
    async (req, reply) => {
      const bundle = catalog.bundles.create({
        name: req.body.name,
        description: req.body.description ?? null,
        allow: req.body.allow ?? [],
        deny: req.body.deny ?? [],
      });
      return reply.code(201).send({ bundle });
    },
  );

  app.patch<{ Params: { id: string }; Body: BundlePatch }>(
    '/api/bundles/:id',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            name: { type: 'string', maxLength: 200 },
            description: nullableText(4000),
            allow: ruleList,
            deny: ruleList,
          },
        },
      },
    },
    async (req) => ({ bundle: catalog.bundles.update(idOf(req.params.id), req.body ?? {}) }),
  );

  app.delete<{ Params: { id: string } }>('/api/bundles/:id', async (req) => {
    catalog.bundles.delete(idOf(req.params.id));
    return { deleted: true };
  });

  app.post<{ Body: { allow?: string[]; deny?: string[] } }>(
    '/api/bundles/validate',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          properties: { allow: ruleList, deny: ruleList },
        },
      },
    },
    async (req) => {
      const allow = req.body?.allow ?? [];
      const deny = req.body?.deny ?? [];
      const { problems, warnings } = validateRules(allow, deny);
      return { problems, warnings, normalized: { allow: normalizeRules(allow), deny: normalizeRules(deny) } };
    },
  );
};
