// Pure logic for the first-run setup screen and the "Setup needs attention"
// banner (Phase 8 spec section 4). test/web-setup.test.ts covers it.
import type { AccountView } from '../../shared/account-model.js';
import {
  OPTIONAL_ITEMS,
  SYSTEM_CHECKS,
  type NotReadyBody,
  type OptionalItem,
  type ReadinessCheck,
  type ReadinessCheckId,
  type SetupStatus,
  type SetupStepId,
} from '../../shared/setup.js';
import { isVcKind } from './accounts-logic.js';

export interface SetupStep {
  id: SetupStepId;
  title: string;
  required: boolean;
}

export const SETUP_STEPS: readonly SetupStep[] = [
  { id: 'system', title: 'System', required: true },
  { id: 'provider', title: 'Model provider', required: true },
  { id: 'version-control', title: 'Version control', required: true },
  { id: 'optional', title: 'Optional settings', required: false },
  { id: 'first-project', title: 'First project', required: false },
];

export const stepTitle = (id: SetupStepId): string => SETUP_STEPS.find((s) => s.id === id)!.title;

/** The step that fixes a check. */
export function stepOfCheck(id: ReadinessCheckId): SetupStepId {
  return id === 'provider' || id === 'version-control' ? id : 'system';
}

export const setupPath = (step?: SetupStepId): string => (step ? `/setup?step=${step}` : '/setup');

/** The checks that decide a required step. An optional step has none. */
export function stepChecks(status: SetupStatus, step: SetupStepId): ReadinessCheck[] {
  const ids: readonly ReadinessCheckId[] = step === 'system' ? SYSTEM_CHECKS : step === 'provider' || step === 'version-control' ? [step] : [];
  return status.checks.filter((c) => ids.includes(c.id));
}

export function stepPassed(status: SetupStatus, step: SetupStepId): boolean {
  const checks = stepChecks(status, step);
  return checks.length > 0 && checks.every((c) => c.state === 'pass');
}

/** What the browser knows about the parts that the setup status does not hold. */
export interface SetupFacts {
  accounts: AccountView[];
  ownerCount: number;
  phoneAlerts: boolean;
  projectCount: number;
}

/** True while the browser waits for the check, or while the server still works on it, such as an image build. */
export const isRunning = (c: Pick<ReadinessCheck, 'id' | 'running'>, running: ReadonlySet<ReadinessCheckId>): boolean => running.has(c.id) || c.running === true;

/**
 * Why the Google sign-in terminal can't open yet, or null. It runs in a
 * container from the agent base image, so that check must pass first.
 */
export function signinBlocked(status: SetupStatus | null): string | null {
  const image = status?.checks.find((c) => c.id === 'runner-image');
  if (!image || image.state === 'pass') return null;
  return image.running
    ? 'The terminal opens once ACC has built the agent base image. That takes a few minutes.'
    : 'The terminal needs the agent base image. Fix that check in the System step first.';
}

export type ItemState = 'done' | 'skipped' | 'open';

/** The state of one optional item. A saved value counts as done, even after a skip. */
export function itemState(item: OptionalItem, status: Pick<SetupStatus, 'skipped'>, facts: SetupFacts): ItemState {
  const done =
    item === 'more-accounts'
      ? facts.accounts.filter((a) => isVcKind(a.kind)).length > 1
      : item === 'asana'
        ? facts.accounts.some((a) => a.kind === 'asana')
        : item === 'phone-alerts'
          ? facts.phoneAlerts
          : facts.ownerCount > 0;
  return done ? 'done' : status.skipped.includes(item) ? 'skipped' : 'open';
}

export const openItems = (status: Pick<SetupStatus, 'skipped'>, facts: SetupFacts): OptionalItem[] =>
  OPTIONAL_ITEMS.filter((i) => itemState(i, status, facts) === 'open');

export type StepState = 'done' | 'needs-you' | 'failed' | 'skipped' | 'checking';
export const STEP_STATE_LABEL: Record<StepState, string> = {
  done: 'Done',
  'needs-you': 'Needs you',
  failed: 'Failed',
  skipped: 'Skipped',
  checking: 'Checking',
};
/** A step that Dave can't open yet neither needs him nor failed him, even when a blocked add already ran its check. */
export const stepLabel = (state: StepState, open: boolean): string => (!open && (state === 'needs-you' || state === 'failed') ? 'Not yet' : STEP_STATE_LABEL[state]);

export function stepState(status: SetupStatus, step: SetupStepId, facts: SetupFacts, running: ReadonlySet<ReadinessCheckId>): StepState {
  const checks = stepChecks(status, step);
  if (checks.length > 0) {
    if (checks.every((c) => c.state === 'pass')) return 'done';
    if (checks.some((c) => isRunning(c, running))) return 'checking';
    return checks.some((c) => c.state === 'fail') ? 'failed' : 'needs-you';
  }
  if (step === 'optional') {
    const states = OPTIONAL_ITEMS.map((i) => itemState(i, status, facts));
    if (states.includes('open')) return 'needs-you';
    return states.includes('done') ? 'done' : 'skipped';
  }
  if (facts.projectCount > 0) return 'done';
  // Setup can only be complete without a project when Dave pressed Later.
  return status.complete ? 'skipped' : 'needs-you';
}

/**
 * Dave can't move past a required step until its check passes (section 4.2,
 * item 2). Once setup is complete, a banner can link straight to a later
 * required step, so every required step stays open.
 */
export function canOpenStep(status: SetupStatus, step: SetupStepId): boolean {
  for (const s of SETUP_STEPS) {
    if (s.id === step) return true;
    if (s.required && !stepPassed(status, s.id) && !(status.complete && SETUP_STEPS.find((x) => x.id === step)!.required)) return false;
  }
  return false;
}

/** The first required step that has not passed, or null. */
export function firstBlockedStep(status: SetupStatus): SetupStepId | null {
  return SETUP_STEPS.find((s) => s.required && !stepPassed(status, s.id))?.id ?? null;
}

/** The step to show: the one in the address when Dave may open it, else the first one that needs him. */
export function resolveStep(status: SetupStatus, requested: string | null): SetupStepId {
  const known = SETUP_STEPS.find((s) => s.id === requested)?.id;
  if (known && canOpenStep(status, known)) return known;
  return firstBlockedStep(status) ?? (status.complete ? 'system' : 'optional');
}

export function nextStep(step: SetupStepId): SetupStepId | null {
  return SETUP_STEPS[SETUP_STEPS.findIndex((s) => s.id === step) + 1]?.id ?? null;
}
export function previousStep(step: SetupStepId): SetupStepId | null {
  return SETUP_STEPS[SETUP_STEPS.findIndex((s) => s.id === step) - 1]?.id ?? null;
}

/**
 * What a page route shows (section 4.1, items 2, 4, and 5). `settings-part`
 * is Settings with only the sections that setup links to. An unreadable
 * status shows the page itself, because the server is the guard.
 */
export type RouteMode = 'setup' | 'settings-part' | 'page';
export function routeMode(pathname: string, status: Pick<SetupStatus, 'complete'> | null): RouteMode {
  if (/^\/setup\/?$/.test(pathname)) return 'setup';
  if (!status || status.complete) return 'page';
  return /^\/settings\/?$/.test(pathname) ? 'settings-part' : 'setup';
}

/** The checks that the banner names. It stays away until setup is complete, and an unchecked check raises nothing. */
export function failingChecks(status: SetupStatus | null): ReadinessCheck[] {
  return status?.complete ? status.checks.filter((c) => c.state === 'fail') : [];
}

/** The body of a 409 that readiness raised, or null for any other error (section 4.1, item 3). */
export function notReadyBody(body: unknown): NotReadyBody | null {
  const b = body as Partial<NotReadyBody> | null | undefined;
  return b?.code === 'setup-not-ready' && Array.isArray(b.failing) ? (b as NotReadyBody) : null;
}

/** Where a pre-filled provider came from, in the words of section 4.2, item 3. */
export function prefillText(source: 'private-defaults' | 'acc-environment'): string {
  return source === 'private-defaults' ? 'From your private defaults file' : "From ACC's environment";
}
