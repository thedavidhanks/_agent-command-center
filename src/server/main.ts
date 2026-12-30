// Starts the ACC server. It listens on 127.0.0.1 (spec section 10, item 1).
// Only the daily instance's container may bind 0.0.0.0, and only after the
// check in listen-host.ts passes (spec section 6.17).
import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { createContext } from './context.js';
import { assertPublishedOnLoopback } from './listen-host.js';

async function main(): Promise<void> {
  const config = loadConfig();
  if (config.listen.warning) console.warn(config.listen.warning);
  if (config.listen.verifyPublishedPort) {
    await assertPublishedOnLoopback({ port: config.port, containerRef: process.env.ACC_SELF_CONTAINER });
  }
  const ctx = createContext(config, {
    log: (msg, extra) => console.warn(msg, extra ?? ''),
  });
  const app = await buildApp({ ...ctx, logger: true });

  const shutdown = async (signal: string) => {
    app.log.info(`received ${signal}, shutting down`);
    await app.close();
    await ctx.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await app.listen({ host: config.listen.host, port: config.port });
  app.log.info(
    { instance: config.instance, db: config.dbPath, workspace: config.workspaceDir },
    'Agent Command Center is running',
  );

  // Refresh the added projects at startup and every 10 minutes (spec section 6.3).
  // ACC never scans the workspace for new projects (milestone M19).
  ctx.indexer.run('startup').catch((err: unknown) => app.log.error(err, 'startup index failed'));
  ctx.indexer.start();

  // Stop idle ACC-started containers (spec section 6.4, "Idle containers").
  ctx.runtime.start();
  // Auth checks every 15 minutes and sign-in reminders (spec section 6.8).
  ctx.auth.start();
  // Labels outside prompts whose hook stopped calling (spec section 6.7, item 11).
  ctx.hook.start();
  // Warning signs after restart and the judge's schedule (spec section 6.19).
  ctx.review.start();
  // Usage outcomes, trial cleanup after a restart, the weekly advisor, and adoption checks (spec section 6.20).
  ctx.trials.start().catch((err: unknown) => app.log.error(err, 'trials start failed'));
  // The readiness checks of an instance whose setup is complete (Phase 8 plan, builder decision 4).
  ctx.setup.start();
  // Removes the empty worktrees of idle tasks once an hour (spec section 6.13, item 13).
  ctx.emptyWorktrees.start();
  // Removes sign-in terminal containers that a crash left behind (milestone M21).
  ctx.terminals.sweep().catch((err: unknown) => app.log.error(err, 'terminal sweep failed'));
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
