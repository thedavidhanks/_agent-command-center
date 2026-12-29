// Connects the alert service to the event bus (spec sections 5 item 10, 6.7,
// 6.8, and 6.9). Other modules publish events, and this file turns them into
// alerts. It imports no code from those modules. docs/build/DEVELOPING.md
// lists every event and its payload under "Events".
//
// Dedupe keys:
//   1. prompt:<promptId> for a question or a permission prompt. Each prompt
//      is a new alert, so a new prompt from a conversation is never postponed
//      (spec section 6.9, item 11).
//   2. conversation-error:<conversationId> for a conversation stopped by an error.
//   3. signin:gcloud:<share> for a Google sign-in. Runtimes that share the
//      gcloud-config volume share one key (spec section 6.8, item 4).
//   4. closing-question:<conversationId> for a reply that ended with a question.
//   5. runtime-failed:<runtimeId>, task-done:<taskId>, and
//      container-choice:<projectId> for the other kinds.
import type { EventBus, ServerEvent } from '../../shared/events.js';
import type { ProjectsStore } from '../projects-store.js';
import type { AlertService } from './alert-service.js';

const GOOGLE_FIX_COMMAND = 'gcloud auth login --update-adc';

export interface AlertWiringDeps {
  bus: EventBus;
  alerts: AlertService;
  store?: ProjectsStore;
  /** The Google sign-in key for a runtime. The auth monitor provides it. */
  gcloudKeyFor?: (runtimeId: string | null | undefined) => string;
  /** Called when a conversation needs a Google sign-in, so the monitor can check its runtime now. */
  onSigninNeeded?: (runtimeId: string | null | undefined) => void;
  /** Called when a runtime starts or restarts. */
  onRuntimeReady?: (runtimeId: string) => void;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

export const promptKey = (promptId: number) => `prompt:${promptId}`;
export const conversationErrorKey = (conversationId: number) => `conversation-error:${conversationId}`;
export const runtimeFailedKey = (runtimeId: string) => `runtime-failed:${runtimeId}`;
export const closingQuestionKey = (conversationId: number) => `closing-question:${conversationId}`;
export const taskDoneKey = (taskId: number) => `task-done:${taskId}`;
export const containerChoiceKey = (projectId: number) => `container-choice:${projectId}`;

/** Raises a container-choice alert for each project that waits on one, and resolves the rest. */
export function syncContainerChoices(store: ProjectsStore, alerts: AlertService): void {
  const pending = store.list().filter((p) => p.containerChoicePending);
  const pendingIds = new Set(pending.map((p) => p.id));
  for (const p of pending) {
    if (alerts.findOpen(containerChoiceKey(p.id))) continue;
    alerts.raise({
      kind: 'container_choice',
      title: `Choose a container for ${p.relPath}`,
      body:
        'This project now has its own dev container. ' +
        'Choose on the project page whether to use it or to keep the ACC container (spec section 6.4).',
      projectId: p.id,
      dedupeKey: containerChoiceKey(p.id),
    });
  }
  for (const a of alerts.openWhere({ kind: 'container_choice' })) {
    if (a.projectId === null || !pendingIds.has(a.projectId)) alerts.resolve(a.id);
  }
}

/** Subscribes to the bus. Returns a function that unsubscribes. */
export function connectAlertEvents(deps: AlertWiringDeps): () => void {
  const { alerts, store } = deps;
  const gcloudKeyFor = deps.gcloudKeyFor ?? ((id) => (id ? `signin:gcloud:runtime:${id}` : 'signin:gcloud:unknown'));
  const projectName = (id: number | null | undefined): string => {
    if (id === null || id === undefined) return 'an outside session';
    return store?.get(id)?.relPath ?? `project ${id}`;
  };

  const handle = (event: ServerEvent): void => {
    switch (event.type) {
      case 'prompt.created': {
        const e = event.data;
        const where = projectName(e.projectId);
        const title =
          e.kind === 'question'
            ? `Question from ${where}`
            : `Permission needed in ${where}${e.toolName ? `: ${e.toolName}` : ''}`;
        alerts.raise({
          kind: e.kind,
          title,
          body: e.summary ?? null,
          projectId: e.projectId,
          conversationId: e.conversationId,
          promptId: e.promptId,
          helpersActive: e.helpersActive,
          dedupeKey: promptKey(e.promptId),
          meta: { source: e.source ?? 'acc' },
        });
        break;
      }
      case 'prompt.updated': {
        const e = event.data;
        // An update that only says ACC's explanation arrived changes nothing in the alert (spec 6.7, item 24).
        if (e.helpersActive === undefined && e.answerInVscode === undefined) break;
        const open = alerts.findOpen(promptKey(e.promptId));
        if (!open) break;
        alerts.update(open.id, {
          helpersActive: e.helpersActive,
          meta: e.answerInVscode === undefined ? undefined : { answerInVscode: e.answerInVscode },
        });
        break;
      }
      case 'prompt.answered':
        alerts.resolveByKey(promptKey(event.data.promptId));
        break;
      case 'conversation.helpers':
        alerts.setHelpersActive(event.data.conversationId, event.data.activeHelpers > 0);
        break;
      case 'conversation.state': {
        const e = event.data;
        if (e.activeHelpers !== undefined) alerts.setHelpersActive(e.conversationId, e.activeHelpers > 0);
        if (e.state === 'error') {
          alerts.raise({
            kind: 'conversation_error',
            title: `A conversation stopped with an error in ${projectName(e.projectId)}`,
            body: e.error ?? null,
            projectId: e.projectId,
            conversationId: e.conversationId,
            runtimeId: e.runtimeId ?? null,
            dedupeKey: conversationErrorKey(e.conversationId),
            meta: { error: e.error },
          });
        } else if (e.state === 'needs_signin') {
          raiseConversationSignin(e.conversationId, e.projectId, e.runtimeId, e.errorCode, e.error);
        } else if (e.state === 'running' || e.state === 'waiting' || e.state === 'idle' || e.state === 'in_vscode') {
          // The conversation moved on, so its error alert no longer applies.
          alerts.resolveByKey(conversationErrorKey(e.conversationId));
          alerts.resolveByKey(`signin:conversation:${e.conversationId}`);
        }
        // Dave replied here, or he took the conversation to VS Code.
        if (e.state === 'running' || e.state === 'in_vscode') alerts.resolveByKey(closingQuestionKey(e.conversationId));
        break;
      }
      case 'runtime.failed': {
        const e = event.data;
        alerts.raise({
          kind: 'runtime_failed',
          title: `Runtime ${e.runtimeId} failed`,
          body: e.error,
          fixCommand: e.fixCommand ?? null,
          projectId: e.projectId ?? null,
          runtimeId: e.runtimeId,
          dedupeKey: runtimeFailedKey(e.runtimeId),
          meta: { error: e.error },
        });
        break;
      }
      case 'runtime.ready':
        alerts.resolveByKey(runtimeFailedKey(event.data.runtimeId));
        deps.onRuntimeReady?.(event.data.runtimeId);
        break;
      case 'task.done': {
        const e = event.data;
        alerts.raise({
          kind: 'task_done',
          title: `Ready to review: ${e.title}`,
          body: 'The agent finished its reply, and nothing is blocked. Read the result, then send a new instruction or mark it reviewed.',
          projectId: e.projectId,
          taskId: e.taskId,
          dedupeKey: taskDoneKey(e.taskId),
        });
        break;
      }
      case 'conversation.question': {
        const e = event.data;
        alerts.raise({
          kind: 'question',
          title: `Question from ${projectName(e.projectId)}`,
          body: e.question,
          projectId: e.projectId,
          conversationId: e.conversationId,
          taskId: e.taskId,
          dedupeKey: closingQuestionKey(e.conversationId),
          meta: { source: 'acc', closingQuestion: true },
        });
        break;
      }
      case 'task.updated': {
        const e = event.data;
        // Dave sent a new message, or he closed the task, so its result needs no review.
        if (e.status !== 'waiting') alerts.resolveByKey(taskDoneKey(e.taskId));
        if (e.status !== 'done') break;
        for (const a of alerts.openWhere({ kind: 'question', dedupePrefix: 'closing-question:' })) if (a.taskId === e.taskId) alerts.resolve(a.id);
        break;
      }
      case 'project.updated':
      case 'index.finished':
        if (store) syncContainerChoices(store, alerts);
        break;
      default:
        break;
    }
  };

  /** Spec section 6.8, item 1. */
  function raiseConversationSignin(
    conversationId: number,
    projectId: number | null | undefined,
    runtimeId: string | undefined,
    errorCode: string | undefined,
    error: string | undefined,
  ): void {
    if (errorCode === 'oauth_org_not_allowed') {
      alerts.raise({
        kind: 'signin',
        title: `Claude sign-in is not allowed for this organization in ${projectName(projectId)}`,
        body: error ?? 'The conversation stopped because its Claude login belongs to an organization that is not allowed.',
        projectId,
        conversationId,
        runtimeId: runtimeId ?? null,
        dedupeKey: `signin:conversation:${conversationId}`,
        meta: { conversations: [conversationId], error },
      });
      return;
    }
    const key = gcloudKeyFor(runtimeId);
    const open = alerts.findOpen(key);
    if (open) {
      alerts.update(open.id, { meta: { conversations: [conversationId] } });
    } else {
      alerts.raise({
        kind: 'signin',
        title: 'Sign in to Google Cloud',
        body:
          `A conversation in ${projectName(projectId)} stopped because the Google sign-in failed` +
          (runtimeId ? ` in ${runtimeId}.` : '.') +
          ' Run the fix command in a terminal for that runtime.',
        fixCommand: GOOGLE_FIX_COMMAND,
        projectId,
        conversationId,
        runtimeId: runtimeId ?? null,
        dedupeKey: key,
        meta: { conversations: [conversationId], check: 'gcloud', runtimes: runtimeId ? [runtimeId] : [], error },
      });
    }
    deps.onSigninNeeded?.(runtimeId);
  }

  return deps.bus.subscribe((event) => {
    try {
      handle(event);
    } catch (err) {
      deps.log?.('alert wiring failed for an event', { type: event.type, error: String(err) });
    }
  });
}
