// Task, branch, and file routes (spec sections 5, item 3, 6.13, and 6.16,
// items 2 and 3).
import type { FastifyError, FastifyPluginAsync, FastifyReply } from 'fastify';
import { ConflictError, InvalidInputError, NotFoundError, UnavailableError } from '../git/errors.js';
import { GitError } from '../git/exec.js';
import type { TaskCreateInput, TaskService, TaskStartInput } from '../tasks/service.js';

export interface TaskRoutesOptions {
  tasks: TaskService;
}

const nullableText = (max: number) => ({ type: ['string', 'null'], maxLength: max });

const startProps = {
  name: { type: 'string', maxLength: 200 },
  description: nullableText(20000),
  doneCriteria: nullableText(4000),
  asanaUrl: nullableText(500),
  asanaTaskGid: nullableText(30),
  modelPin: nullableText(100),
  mode: { type: 'string', enum: ['worktree', 'main_checkout'] },
  branch: nullableText(100),
  base: nullableText(250),
  issue: {
    type: ['object', 'null'],
    additionalProperties: false,
    required: ['number', 'title'],
    properties: {
      number: { type: 'integer', minimum: 1 },
      title: { type: 'string', maxLength: 500 },
      url: nullableText(500),
      body: nullableText(20000),
    },
  },
} as const;

function idOf(raw: string): number {
  const id = Number(raw);
  if (!Number.isInteger(id) || id < 1) throw new NotFoundError('Not found.');
  return id;
}

function sendError(err: FastifyError | Error, reply: FastifyReply) {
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
  if (err instanceof GitError) return reply.code(500).send({ error: err.message });
  return reply.send(err);
}

export const taskRoutes: FastifyPluginAsync<TaskRoutesOptions> = async (app, { tasks }) => {
  app.setErrorHandler((err, _req, reply) => sendError(err as FastifyError, reply));

  // ---- Project scope ----

  app.get<{ Params: { id: string } }>('/api/projects/:id/tasks', async (req) => ({
    tasks: tasks.list(idOf(req.params.id)),
  }));

  app.post<{ Params: { id: string }; Body: TaskStartInput }>(
    '/api/projects/:id/tasks/preview',
    { schema: { body: { type: 'object', additionalProperties: false, properties: startProps } } },
    async (req) => ({ preview: await tasks.preview(idOf(req.params.id), { ...req.body, name: req.body?.name ?? '' }) }),
  );

  app.post<{ Params: { id: string }; Body: TaskCreateInput }>(
    '/api/projects/:id/tasks',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['name', 'planKey'],
          properties: { ...startProps, planKey: { type: 'string', maxLength: 64 } },
        },
      },
    },
    async (req, reply) => {
      const task = await tasks.create(idOf(req.params.id), req.body);
      return reply.code(201).send({ task, workingFolder: tasks.workingFolder(task.id) });
    },
  );

  app.get<{ Params: { id: string } }>('/api/projects/:id/branches', async (req) => ({
    branches: await tasks.branches(idOf(req.params.id)),
  }));

  app.get<{ Params: { id: string } }>('/api/projects/:id/worktrees', async (req) => ({
    worktrees: await tasks.worktrees(idOf(req.params.id)),
  }));

  app.get<{ Params: { id: string } }>('/api/projects/:id/issues', async (req) => ({
    issues: await tasks.issues(idOf(req.params.id)),
  }));

  // ---- Task scope ----

  app.get<{ Params: { id: string } }>('/api/tasks/:id', async (req) => {
    const id = idOf(req.params.id);
    return { task: tasks.task(id), workingFolder: tasks.workingFolder(id) };
  });

  app.patch<{ Params: { id: string }; Body: Parameters<TaskService['update']>[1] }>(
    '/api/tasks/:id',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            name: { type: 'string', maxLength: 200 },
            description: nullableText(20000),
            doneCriteria: nullableText(4000),
            modelPin: nullableText(100),
            asanaUrl: nullableText(500),
            // "done" goes through POST /api/tasks/:id/done, which reports unpushed commits.
            status: { type: 'string', enum: ['active', 'waiting'] },
          },
        },
      },
    },
    async (req) => ({ task: tasks.update(idOf(req.params.id), req.body ?? {}) }),
  );

  app.post<{ Params: { id: string } }>('/api/tasks/:id/done', async (req) => tasks.markDone(idOf(req.params.id)));

  app.get<{ Params: { id: string } }>('/api/tasks/:id/done-report', async (req) =>
    tasks.doneReport(tasks.task(idOf(req.params.id))),
  );

  app.post<{ Params: { id: string }; Body: { confirm: true } }>(
    '/api/tasks/:id/worktree/remove',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['confirm'],
          properties: { confirm: { const: true } },
        },
      },
    },
    async (req) => tasks.removeWorktree(idOf(req.params.id)),
  );

  app.get<{ Params: { id: string } }>('/api/tasks/:id/changes', async (req) => ({
    changes: await tasks.changes(idOf(req.params.id)),
  }));

  app.get<{ Params: { id: string }; Querystring: { path?: string } }>('/api/tasks/:id/diff', async (req) =>
    tasks.diff(idOf(req.params.id), req.query.path || undefined),
  );

  app.get<{ Params: { id: string }; Querystring: { path?: string; ref?: string } }>('/api/tasks/:id/tree', async (req) =>
    tasks.tree(idOf(req.params.id), req.query.path, req.query.ref || undefined),
  );

  app.get<{ Params: { id: string }; Querystring: { path?: string; ref?: string } }>('/api/tasks/:id/file', async (req) => {
    if (!req.query.path) throw new InvalidInputError('The path is missing.');
    return tasks.file(idOf(req.params.id), req.query.path, req.query.ref || undefined);
  });
};
