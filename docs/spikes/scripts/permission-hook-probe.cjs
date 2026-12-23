// Spike for spec sections 6.7 and 11.9.
// A PermissionRequest hook that records its input and timing, waits
// HOOK_SLEEP seconds, then prints the decision named by HOOK_MODE.
// HOOK_MODE: allow, deny, ask (answers AskUserQuestion), none (exit 0, no output).
const fs = require('fs');
const log = (m) => fs.appendFileSync('/tmp/hook.log', `${new Date().toISOString()} ${m}\n`);
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  fs.writeFileSync(`/tmp/hook-input-${Date.now()}.json`, input);
  const sleep = Number(process.env.HOOK_SLEEP || 0);
  const mode = process.env.HOOK_MODE || 'allow';
  log(`start mode=${mode} sleep=${sleep}`);
  process.on('SIGTERM', () => { log('got SIGTERM'); process.exit(0); });
  setTimeout(() => {
    log('end');
    const call = JSON.parse(input);
    let decision;
    if (mode === 'none') return;
    if (mode === 'deny') decision = { behavior: 'deny', message: 'Denied by probe' };
    else if (mode === 'ask') {
      const answers = {};
      for (const q of call.tool_input.questions) answers[q.question] = q.options[0].label;
      decision = { behavior: 'allow', updatedInput: { ...call.tool_input, answers } };
    } else decision = { behavior: 'allow' };
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } }));
  }, sleep * 1000);
});
