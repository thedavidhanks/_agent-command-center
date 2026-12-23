// Carries a new task's first message from the start form to the task page
// (spec section 6.13, item 1.2). The task preview returns `firstMessageSeed`,
// which holds the title, the description, the done criteria, and the Asana
// link. The project page stores it when the task starts. The chat panel then
// pre-fills its composer with it until the first conversation starts.
//
// The text lives in sessionStorage, so it stays in this browser tab only.

const key = (taskId: number) => `acc.firstMessage.${taskId}`;

export function saveFirstMessage(taskId: number, text: string | null | undefined): void {
  if (!text?.trim()) return;
  try {
    sessionStorage.setItem(key(taskId), text);
  } catch {
    // Storage may be full or turned off. The composer then starts empty.
  }
}

export function peekFirstMessage(taskId: number): string | null {
  try {
    return sessionStorage.getItem(key(taskId));
  } catch {
    return null;
  }
}

export function clearFirstMessage(taskId: number): void {
  try {
    sessionStorage.removeItem(key(taskId));
  } catch {
    // Nothing to clear.
  }
}
