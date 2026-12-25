// The result of a save on a settings form.
export type Msg = { text: string; error: boolean } | null;

export function Message({ msg, testId }: { msg: Msg; testId?: string }) {
  if (!msg) return null;
  return (
    <p role={msg.error ? 'alert' : 'status'} className={msg.error ? 'error' : 'saved-note'} data-testid={testId}>
      {msg.text}
    </p>
  );
}
