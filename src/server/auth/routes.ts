// Routes for sign-in settings and checks (spec sections 6.8 and 6.16, item 7).
import type { FastifyPluginAsync } from 'fastify';
import { systemClock, type Clock } from '../alerts/clock.js';
import type { AuthModule } from './index.js';
import { SigninSettingsError } from './signin-settings.js';
import { systemTimeZone } from './time.js';

export interface SigninRoutesOptions {
  auth: AuthModule;
  clock?: Clock;
}

export const signinRoutes: FastifyPluginAsync<SigninRoutesOptions> = async (app, { auth, clock = systemClock }) => {
  const snapshot = () => ({
    settings: auth.settings.get(),
    effectiveTimeZone: auth.settings.effectiveTimeZone(),
    systemTimeZone: systemTimeZone(),
    lastSignInAt: auth.settings.lastSignInAt(),
    signInEndsAt: auth.settings.signInEndsAt()?.toISOString() ?? null,
    reminder: auth.reminders.current(),
    monitor: auth.monitor.status(),
  });

  app.get('/api/settings/signin', async () => snapshot());

  app.put<{ Body: Record<string, unknown> }>(
    '/api/settings/signin',
    {
      schema: {
        body: {
          // Unknown keys reach validateSigninPatch, which rejects them with a 400.
          type: 'object',
          properties: {
            lifetimeHours: { type: 'number' },
            eveningTime: { type: 'string', maxLength: 5 },
            morningTime: { type: 'string', maxLength: 5 },
            timeZone: { type: 'string', maxLength: 64 },
            checkIntervalMinutes: { type: 'integer' },
          },
        },
      },
    },
    async (req, reply) => {
      try {
        auth.settings.set(req.body ?? {});
      } catch (err) {
        if (err instanceof SigninSettingsError) return reply.code(400).send({ error: err.message });
        throw err;
      }
      auth.reminders.tick();
      return snapshot();
    },
  );

  /**
   * Dave says that he just signed in to Google (spec section 6.8, item 5).
   * The browser terminal from milestone M21 records the time itself when its
   * sign-in command exits with code 0, so this button covers sign-ins that
   * Dave makes elsewhere.
   */
  app.post('/api/settings/signin/signed-in', async () => {
    auth.reminders.recordSignIn(clock.now(), 'manual');
    return snapshot();
  });

  /** Runs the auth checks in every running runtime now. */
  app.post('/api/settings/signin/check', async () => {
    const outcomes = await auth.monitor.runAll();
    return { outcomes, ...snapshot() };
  });
};
