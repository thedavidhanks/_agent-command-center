// Runtime routes under /api/projects/:id/runtime (spec sections 6.4 and 6.16).
import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import { ACC_ADDONS, ACC_TEMPLATES, type AccAddon, type AccTemplate, type RuntimeKind } from '../../shared/runtime.js';
import { RuntimeError, type RuntimeManager } from './manager.js';

export interface RuntimeRoutesOptions {
  runtime: RuntimeManager;
}

type IdParams = { Params: { id: string } };

function sendError(reply: FastifyReply, err: unknown) {
  if (err instanceof RuntimeError) return reply.code(err.statusCode).send({ error: err.message, hint: err.hint });
  const e = err as Error & { hint?: string };
  return reply.code(500).send({ error: e.message ?? String(err), hint: e.hint ?? null });
}

export const runtimeRoutes: FastifyPluginAsync<RuntimeRoutesOptions> = async (app, { runtime }) => {
  const base = '/api/projects/:id/runtime';

  // The project page's runtime panel.
  app.get<IdParams>(base, async (req, reply) => {
    try {
      return { status: await runtime.status(Number(req.params.id)) };
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // The last capability check result. It may be null before the first check.
  app.get<IdParams>(`${base}/capability`, async (req, reply) => {
    try {
      await runtime.status(Number(req.params.id));
      return { capability: runtime.lastCapability(Number(req.params.id)) };
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // Runs the capability check now. It may start or build the repo dev container.
  app.post<IdParams>(`${base}/capability`, async (req, reply) => {
    try {
      return { capability: await runtime.checkCapability(Number(req.params.id)) };
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // Starts the container. A build can take minutes, so the route answers 202
  // at once and reports progress on the event bus. Add ?wait=1 to wait.
  app.post<IdParams & { Querystring: { wait?: string } }>(`${base}/start`, async (req, reply) => {
    const id = Number(req.params.id);
    try {
      await runtime.status(id);
    } catch (err) {
      return sendError(reply, err);
    }
    const started = runtime.ensureRunning(id);
    if (req.query.wait === '1') {
      try {
        const handle = await started;
        return { handle, status: await runtime.status(id) };
      } catch (err) {
        return sendError(reply, err);
      }
    }
    started.catch(() => {
      // The manager stores and publishes the failure.
    });
    return reply.code(202).send({ status: await runtime.status(id) });
  });

  // Stops the container, within the instance-safety rules (spec 6.17, item 4).
  app.post<IdParams & { Body: { force?: boolean } | undefined }>(`${base}/stop`, async (req, reply) => {
    try {
      const result = await runtime.stop(Number(req.params.id), { force: req.body?.force === true });
      return { result, status: await runtime.status(Number(req.params.id)) };
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // Dave's container choice (spec 6.4, "A project with both kinds of container").
  app.put<IdParams & { Body: { choice: RuntimeKind } }>(
    `${base}/choice`,
    {
      schema: {
        body: {
          type: 'object',
          required: ['choice'],
          additionalProperties: false,
          properties: { choice: { type: 'string', enum: ['devcontainer', 'acc'] } },
        },
      },
    },
    async (req, reply) => {
      try {
        runtime.chooseContainer(Number(req.params.id), req.body.choice);
        return { status: await runtime.status(Number(req.params.id)) };
      } catch (err) {
        return sendError(reply, err);
      }
    },
  );

  // The template and add-ons (spec 6.4, item 4). Without confirm: true the
  // route only returns a preview of the files. With it, ACC writes them in
  // containers/<slug>/ (spec section 10, item 5).
  app.put<IdParams & { Body: { template: AccTemplate | null; addons?: AccAddon[]; confirm?: boolean } }>(
    `${base}/definition`,
    {
      schema: {
        body: {
          type: 'object',
          required: ['template'],
          additionalProperties: false,
          properties: {
            template: { anyOf: [{ type: 'string', enum: [...ACC_TEMPLATES] }, { type: 'null' }] },
            addons: { type: 'array', maxItems: 10, items: { type: 'string', enum: [...ACC_ADDONS] } },
            confirm: { type: 'boolean' },
          },
        },
      },
    },
    async (req, reply) => {
      try {
        const id = Number(req.params.id);
        const result = runtime.setDefinition(id, req.body.template, req.body.addons ?? [], req.body.confirm === true);
        return { ...result, status: await runtime.status(id) };
      } catch (err) {
        return sendError(reply, err);
      }
    },
  );
};
