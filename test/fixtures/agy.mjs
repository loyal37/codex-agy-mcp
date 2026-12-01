import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';

const args = process.argv.slice(2);
const arg = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
const line = event => console.log(JSON.stringify(event));

if (args[0] === '--version') { console.log('1.5.20-fixture'); process.exit(0); }
if (args[0] === '--help') {
  console.log('--input-format --output-format --conversation --sandbox --json-schema');
  process.exit(0);
}
if (args[0] === 'models') { console.log('gemini-fixture   Fixture model'); process.exit(0); }
if (args.includes('--dangerously-skip-permissions')) process.exit(19);
if (arg('--input-format') !== 'stream-json' || arg('--output-format') !== 'stream-json') process.exit(20);

let request = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) request += chunk;
const input = JSON.parse(request);
if (input.event !== 'user' || typeof input.message?.content !== 'string') process.exit(21);
const prompt = input.message.content;
if (arg('--mode') === 'plan' && (args.includes('--disable-slash-commands') ||
    JSON.parse(arg('--settings') ?? '{}').disableSlashCommands !== false || prompt.startsWith('simulate ignored plan'))) {
  console.error('warning: --mode plan has no effect while slash command expansion is disabled.');
  await pause(300);
}
if (prompt.startsWith('simulate auth')) {
  console.error('Authentication required. Please visit https://accounts.google.com/oauth?state=fixture');
  await pause(20_000);
  process.exit(1);
}

const existing = arg('--conversation');
const conversation_id = existing ?? randomUUID();
line({ event: 'init', conversation_id, init: { permission_mode: 'request-review', model: arg('--model') } });
if (prompt.startsWith('slow task')) await pause(20_000);
if (prompt.startsWith('no terminal result')) process.exit(0);
if (prompt.startsWith('edit files')) {
  await writeFile('tracked.txt', 'from AGY fixture\n');
  await writeFile('new file.txt', 'new content\n');
}
const blocked = prompt.startsWith('simulate blocked git');
if (blocked) {
  line({ event: 'step_update', step_update: {
    step_type: 'tool', state: 'DONE', tool_name: 'run_command',
    tool_info: { error: { type: 'TOOL_ERROR', message: 'Permission check failed for git diff: user denied permission' } },
  } });
  console.error('jetski: no output produced — a tool required the "command" permission that headless mode cannot prompt for, so it was auto-denied.');
}
if (prompt.startsWith('simulate denial')) console.error('Permission denied: tool requires approval.');
let text = `输出 ${prompt}`;
if (prompt.startsWith('Reply exactly AGY_MCP_OK')) text = 'AGY_MCP_OK';
if (prompt.startsWith('simulate blank answer') || blocked) text = ' \n';
if (prompt.startsWith('verify large patch')) {
  const addedDir = arg('--add-dir');
  const patch = addedDir ? await readFile(path.join(addedDir, 'changes.patch'), 'utf8') : '';
  if (patch.length < 4 * 1024 * 1024 || !patch.endsWith('+END-OF-TEST-PATCH\n')) process.exit(22);
  text = 'Full patch reachable through the added directory';
}
line({ event: 'step_update', step_update: { step_type: 'agent_response', state: 'DONE', text_delta: text } });
line({ event: 'result', result: {
  conversation_id, status: 'SUCCESS', response: text, duration_seconds: 0.1, num_turns: existing ? 2 : 1,
  usage: { total_tokens: 17 }, structured_output: arg('--json-schema') ? { answer: 'fixture' } : undefined,
} });
