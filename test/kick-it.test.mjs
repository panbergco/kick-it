import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pi, { audit } from '../kick-it.ts';
import omp from '../omp.ts';
import { stop } from '../stop.mjs';

const user = (id, content) => ({ id, type: 'message', message: { role: 'user', content } });
const reply = (id, content) => ({
  id,
  type: 'message',
  message: { role: 'assistant', stopReason: 'stop', content },
});
const question = user('q', 'Which change do you recommend?');
const offer = reply('proposal', 'Should I create result.txt containing "ready"?');
const answer = user('approval', 'yes');
const repeat = reply('repeat', 'Please confirm again before I proceed.');
const example = [question, offer, answer, repeat];
const order = user('task', 'Fix the invoice export.');
const unfinished = reply('r', 'The export is still broken.');
const tool = (toolCallId, toolName, content, isError = false) => ({
  id: toolCallId,
  type: 'message',
  message: { role: 'toolResult', toolName, toolCallId, content, isError },
});
function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'kick-it-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function fixture(t, rows) {
  const dir = temp(t),
    path = join(dir, 'chat.jsonl');
  writeFileSync(path, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return {
    hook_event_name: 'Stop',
    session_id: 'session',
    cwd: dir,
    transcript_path: path,
    last_assistant_message: repeat.message.content,
    stop_hook_active: false,
  };
}
function register(factory, log = []) {
  const hooks = {};
  factory({
    on: (key, fn) => (hooks[key] = fn),
    registerCommand: (key, spec) => (hooks[key] = spec.handler),
    appendEntry: (customType, data) => log.push({ type: 'custom', customType, data }),
    sendMessage: (m, o) => {
      assert(o.triggerTurn);
      log.push(m);
    },
  });
  return hooks;
}
const ctx = (branch, cwd) => ({
  cwd,
  mode: 'tui',
  ui: { setStatus() {}, notify() {} },
  hasPendingMessages: () => false,
  isIdle: () => true,
  sessionManager: {
    getBranch: () => branch,
    getEntries: () => branch,
    getSessionId: () => 'main',
    getHeader: () => null,
    getSessionDir: () => cwd,
  },
});
const clock = () => ({ entries: [], outcome: 'completed', context: { pendingMessages: [] } });

test('Pi defaults off even after an old load; only an explicit interactive request turns it on', async (t) => {
  const log = [order, unfinished, { type: 'custom', customType: 'kick-it', data: { event: 'loaded' } }];
  const h = register(pi, log),
    c = ctx(log, temp(t));
  let chip;
  c.ui.setStatus = (_, value) => {
    chip = value;
  };
  const prompt = () => {
    const e = { prompt: 'Fix it', systemPromptOptions: { sections: {} } };
    h.before_agent_start(e, c);
    return e.systemPromptOptions.sections['kick-it'];
  };
  await h.session_start({ reason: 'reload' }, c);
  assert.equal(prompt(), undefined);
  assert.equal(h.agent_before_settle(clock(), c), undefined);
  await h['kick-it']('', c);
  assert.equal(log.length, 3);
  for (const e of [
    { source: 'extension', text: 'activate kick it' },
    { source: 'rpc', text: 'activate kick it' },
    { source: 'interactive', text: 'Can you explain how to activate kick it?' },
    { source: 'interactive', text: 'do not activate kick it' },
  ])
    assert.notEqual((await h.input(e, c))?.action, 'handled');
  assert.equal(prompt(), undefined);
  assert.equal((await h.input({ source: 'interactive', text: 'Please activate kick it.' }, c)).action, 'handled');
  assert.match(prompt(), /same work/);
  assert.equal(h.agent_before_settle(clock(), c), undefined, 'do not reissue a stale order on activation');
  assert.match(chip, /0 open/);
  log.push(user('new', 'Fix the login form.'), unfinished);
  assert.equal(h.agent_before_settle(clock(), c).entries[0].details.id, 'new');
  await h.session_start({ reason: 'reload' }, c);
  assert.match(prompt(), /same work/);
  const other = ctx([...log], c.cwd);
  other.sessionManager.getSessionId = () => 'fork';
  await h.session_start({ reason: 'fork' }, other);
  assert.equal(h.agent_before_settle(clock(), other), undefined);
  await h.session_start({ reason: 'resume' }, c);
  await h['kick-it']('off', c);
  assert.equal(chip, undefined);
  await h.session_start({ reason: 'reload' }, c);
  assert.equal(prompt(), undefined);
  assert.equal(h.agent_before_settle(clock(), c), undefined);
});

test('Pi reports each reply once, independently of the footer, without another model message', async (t) => {
  const log = [],
    h = register(pi, log),
    c = ctx(log, temp(t)),
    reports = [];
  c.ui.notify = (text) => reports.push(text);
  const finish = () => {
    const result = h.agent_before_settle(clock(), c);
    if (result) log.push(...result.entries);
    if (!result?.continue) h.agent_settled({}, c);
    return result;
  };
  log.push(question, offer);
  finish();
  assert.deepEqual(reports, []);
  await h['kick-it']('on', c);
  reports.length = 0;
  log.push(user('side', 'What is 2+2?'), reply('sum', 'Four.'));
  assert.equal(finish(), undefined);
  assert.match(reports[0], /NO TASK.*\n0 outstanding.*no wake/i);
  log.push(user('save', 'Create result.txt containing "ready"'), repeat);
  assert.equal(finish().continue, true);
  assert.match(reports[1], /CONTINUING.*save.*confirmation.*\n1 outstanding.*attempt 1/i);
  writeFileSync(join(c.cwd, 'result.txt'), 'ready');
  log.push(tool('w', 'write', 'saved'), reply('ok', 'Done.'));
  assert.equal(finish(), undefined);
  assert.match(reports[2], /VERIFIED.*save.*file matches.*\n0 outstanding.*no wake/i);
  log.push(
    user('lookup', 'Fix the password screen'),
    tool('look', 'bash', 'sensitive tool response'),
    reply('claim', 'Done.'),
  );
  assert.equal(finish(), undefined);
  assert.match(reports[3], /UNVERIFIED.*lookup.*\n1 outstanding/i);
  log.push(user('refused', 'Run the export'), tool('d', 'bash', 'permission denied', true), repeat);
  assert.equal(finish().continue, false);
  assert.match(reports[4], /BLOCKED.*refused.*denied/i);
  log.push(user('halt', 'Stop'), reply('ack', 'Stopped.'));
  finish();
  assert.match(reports[5], /PAUSED.*\n0 outstanding.*no wake/i);
  assert.equal(reports.length, 6);
  assert.doesNotMatch(reports.join(' '), /password|sensitive tool response/);
  assert.equal(log.filter((e) => e.details?.kind === 'kick').length, 1);
  await h['kick-it']('off', c);
  reports.length = 0;
  finish();
  assert.deepEqual(reports, []);
});

test('tool rounds update the enabled footer; missing history pauses follow-up but still reports', async (t) => {
  const log = [],
    h = register(pi, log),
    c = ctx(log, temp(t)),
    reports = [];
  let footer;
  c.ui.setStatus = (_, value) => {
    footer = value;
  };
  c.ui.notify = (text) => reports.push(text);
  const round = { turnIndex: 0, toolResults: [{ isError: false }, { isError: true }] };
  h.turn_end(round, c);
  assert.equal(footer, undefined);
  c.sessionManager.getHeader = () => ({ parentSession: join(c.cwd, 'missing.jsonl') });
  await h['kick-it']('on', c);
  reports.length = 0;
  h.turn_end(round, c);
  assert.match(footer, /turn 1.*2 tool results.*1 failed/i);
  assert.deepEqual(reports, []);
  log.push(order, unfinished);
  assert.equal(h.agent_before_settle(clock(), c), undefined);
  h.agent_settled({}, c);
  assert.equal(reports.length, 1);
  assert.match(reports[0], /PAUSED.*missing session history\n1 outstanding.*no wake/);
});

test('turning off cancels a scheduled Pi wake without sending a provider turn', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const log = [],
    h = register(pi, log),
    c = ctx(log, temp(t));
  await h['kick-it']('on', c);
  log.push(order, unfinished);
  h.agent_settled({}, c);
  assert.equal((await h.input({ source: 'interactive', text: 'deactivate kick-it' }, c)).action, 'handled');
  const n = log.length;
  t.mock.timers.tick(3600000);
  assert.equal(log.length, n);
  assert.equal(h.agent_before_settle(clock(), c), undefined);
});

test('after opting in a normal request loads the portable skill once, without replacing host instructions', async (t) => {
  const file = readFileSync(new URL('../skills/kick-it/SKILL.md', import.meta.url), 'utf8');
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
  assert.match(file, /^---\nname: kick-it\ndescription:/);
  const body = file.split('---\n').at(-1).trim();
  assert.match(body, /same work/);
  assert.deepEqual(pkg.pi.skills, ['./skills']);
  const event = { prompt: order.message.content, systemPromptOptions: { sections: { existing: 'keep' } } };
  assert.match(file, /disable-model-invocation: true/);
  const log = [],
    hooks = register(pi, log),
    c = ctx(log, temp(t));
  await hooks['kick-it']('on', c);
  hooks.before_agent_start(event, c);
  hooks.before_agent_start(event, c);
  assert.deepEqual(event.systemPromptOptions.sections, { existing: 'keep', 'kick-it': body });
  const original = ['keep'];
  const prepare = register(omp).before_agent_start;
  const prompt = prepare({ prompt: order.message.content, systemPrompt: original }).systemPrompt;
  assert.deepEqual(prompt, ['keep', body]);
  assert.equal(prepare({ prompt: order.message.content, systemPrompt: prompt }), undefined);
  assert.deepEqual(original, ['keep']);
});

test('Pi skill markup is guidance, not a separate instruction or a substitute for approval', () => {
  const skill = '<skill name="kick-it" location="skills/kick-it/SKILL.md">\nRun the approved work.\n</skill>';
  assert.equal(audit([user('s', skill), repeat]).all.length, 0);
  const s = audit([offer, user('s', skill + '\n\nyes'), repeat]);
  assert.equal(s.target.proposalId, 'proposal');
  assert.equal(s.action, 'continue');
});

test('one yes is bound to one proposal; current file bytes, not a claim, settle it', (t) => {
  const dir = temp(t);
  const check = () => audit(example, Date.now(), dir);
  assert.equal(check().target.proposalId, 'proposal');
  assert.equal(check().action, 'continue');
  writeFileSync(join(dir, 'result.txt'), 'ready');
  assert.equal(check().all[0].state, 'verified');
  writeFileSync(join(dir, 'result.txt'), 'wrong');
  assert.equal(check().action, 'continue');
});
test('one numbered choice excludes its sibling; factual or ambiguous yes is not an order', () => {
  const options = reply('p', '1. Create one.txt containing "a"\n2. Create two.txt containing "b"');
  assert.equal(audit([options, user('a', '2'), repeat]).target.ask, 'Create two.txt containing "b"');
  for (const p of [options, reply('p', 'Is it Tuesday?'), reply('p', 'Should I build A or build B?')])
    assert.equal(audit([p, answer, repeat]).action, undefined);
});
test('side questions, automation and compaction cannot erase an earlier request', () => {
  const s = audit([
    order,
    unfinished,
    { type: 'compaction' },
    user('side', 'What time is it?'),
    reply('now', 'Noon.'),
    user('bot', '[Wakeup] cancel it'),
  ]);
  assert.equal(s.compactions, 1);
  assert.equal(s.human, 2);
  assert.equal(s.candidate.id, 'task');
  assert.equal(s.action, undefined);
});
test('permission denial stays blocked; cancellation and handoff are not proof', () => {
  const denied = audit([order, tool('a', 'bash', 'permission denied', true), repeat]);
  assert.equal(denied.target.state, 'blocked');
  assert.equal(denied.candidate, undefined);
  const missing = audit([order, tool('b', 'bash', 'This session holds no role for this assignment.'), unfinished]);
  assert.equal(missing.action, 'restricted');
  const cancelled = audit([order, unfinished, user('end', 'Cancel it'), reply('a', 'Stopped.')]);
  assert.equal(cancelled.all[0].state, 'cancelled');
  assert.equal(cancelled.action, undefined);
  const handed = audit([
    order,
    unfinished,
    user('end', 'Another team will take over the invoice export'),
    reply('a', 'Understood.'),
  ]);
  assert.equal(handed.target.parked, true);
  assert.equal(handed.candidate, undefined);
});
test('only the requested test command and a passing result count', () => {
  const run = (command, result) =>
    audit([
      user('a', 'Run `node --test`'),
      {
        id: 'call',
        type: 'message',
        message: {
          role: 'assistant',
          stopReason: 'toolUse',
          content: [{ type: 'toolCall', id: 'c', name: 'bash', arguments: { command } }],
        },
      },
      tool('c', 'bash', result),
      reply('d', 'Done.'),
    ]);
  assert.equal(run('node --test', 'pass 3').all[0].state, 'verified');
  assert.equal(run('node --test', 'skipping running files.').action, 'continue');
  assert.equal(run('pwd', 'pass 3').action, 'continue');
});
test('Pi continues before idle even when a reminder exists and preserves other queued work', async (t) => {
  const log = [],
    hooks = register(pi, log),
    c = ctx(log, temp(t));
  await hooks['kick-it']('on', c);
  const h = hooks.agent_before_settle;
  log.push(
    order,
    { type: 'custom', customType: 'wakeup_scheduled', data: { id: 'a', fireAtMs: Date.now() + 60000 } },
    unfinished,
  );
  const result = h(clock(), c);
  assert.equal(result.continue, true);
  assert.equal(result.entries[0].details.id, 'task');
  for (const change of [
    { outcome: 'aborted' },
    { outcome: 'error' },
    { continue: true },
    { context: { pendingMessages: [order] } },
  ])
    assert.equal(h({ ...clock(), ...change }, c), undefined);
});
test('Pi stops immediate retries on empty turns, and wakes once from idle without a prompt', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const log = [],
    hooks = register(pi, log),
    c = ctx(log, temp(t));
  await hooks['kick-it']('on', c);
  log.push(order, unfinished);
  for (let i = 0; i < 2; i++) {
    const r = hooks.agent_before_settle(clock(), c);
    assert(r.continue);
    log.push(...r.entries, unfinished);
  }
  const reports = [];
  c.ui.notify = (text) => reports.push(text);
  const r = hooks.agent_before_settle(clock(), c);
  assert.equal(r.continue, false);
  log.push(...r.entries);
  hooks.agent_settled({}, c);
  assert.equal(reports.length, 1);
  assert.match(reports[0], /STALLED.*2.*\n1 outstanding.*wake.*task.*1 min/i);
  t.mock.timers.tick(60000);
  assert.equal(log.at(-1).details.kind, 'wake');
  hooks.session_shutdown();
});
const nextStep = reply('plan', 'The totals disagree.\n\n## Next\n\nCorrect the rounding and repeat the check.');
function change(id, value, isError = false) {
  const args = { path: 'math.ts', edits: [{ oldText: 'x', newText: value }] };
  const call = { type: 'toolCall', id, name: 'edit', arguments: args };
  const result = tool(id, 'edit', 'edited', isError);
  result.message.details = { diff: `-x\n+${value}` };
  return [{ type: 'message', message: { role: 'assistant', stopReason: 'toolUse', content: [call] } }, result];
}

test('an explicit remaining step continues through fresh edits without naming files in the request', async (t) => {
  const log = [], h = register(pi, log), c = ctx(log, temp(t));
  await h['kick-it']('on', c);
  log.push(order, unfinished);
  for (let i = 0; i < 8; i++) {
    const result = h.agent_before_settle(clock(), c);
    assert.equal(result?.continue, true, `attempt ${i + 1}`);
    log.push(...result.entries, ...change(`edit${i}`, String(i)), nextStep);
  }
  assert.equal(audit(log).action, 'stalled', 'edits cannot extend the hard cap');
  for (const text of ['Done. Next time, run a sample.', 'Next steps (optional)\nRun a demo.', 'NEXT\nIf approved, fix the tax.', 'Done.\nNEXT\nRun the optional demo.']) {
    assert.equal(audit([order, ...change('a', '1'), reply('r', text)]).action, undefined);
  }
  assert.equal(audit([question, nextStep]).candidate, undefined);
  assert.equal(audit([order, user('stop', 'Stop'), nextStep]).candidate, undefined);
});

test('only new successful edits reset idle delay; the overall wake budget and visible clock survive replay', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: new Date(2030, 0, 1, 8, 30).getTime() });
  const log = [], h = register(pi, log), c = ctx(log, temp(t)), reports = [];
  c.ui.notify = text => reports.push(text);
  await h['kick-it']('on', c);
  const kick = { type: 'custom_message', customType: 'kick-it', details: { id: 'task', kind: 'kick' } };
  log.push(order, unfinished, kick, unfinished, kick, unfinished);
  function wake(minutes) {
    h.agent_settled({}, c);
    const n = log.length;
    t.mock.timers.tick(minutes * 60000 - 1);
    assert.equal(log.length, n);
    t.mock.timers.tick(1);
    assert.equal(log.at(-1).details.kind, 'wake');
  }
  wake(1);
  assert.match(reports.at(-1), /08:31:00/);
  log.push(...change('a', '1'), ...change('b', '1'), unfinished);
  assert.equal(h.agent_before_settle(clock(), c).continue, true);
  log.push(kick, ...change('c', '1'), unfinished, kick, ...change('d', '2', true), unfinished);
  assert.equal(audit(log).action, 'stalled');
  wake(1);
  log.push(tool('read', 'bash', 'status'), unfinished);
  wake(5);
  log.push(...change('new', '3'), unfinished, kick, unfinished, kick, unfinished);
  wake(1);
  log.push(unfinished);
  assert.equal(audit(log).candidate, undefined);
  h.session_shutdown();
});

test('OMP requests one continuation and honors an abort or existing continuation', (t) => {
  const h = register(omp).session_stop,
    c = ctx(example, temp(t));
  const e = { last_assistant_message: repeat.message, signal: { aborted: false }, stop_hook_active: false };
  assert.equal(h(e, c).continue, true);
  assert.equal(h({ ...e, stop_hook_active: true }, c), undefined);
  assert.equal(h({ ...e, signal: { aborted: true } }, c), undefined);
});
const claudeRows = example.map((e, i) => ({
  type: e.message.role,
  uuid: e.id,
  parentUuid: example[i - 1]?.id ?? null,
  sessionId: 'session',
  message: e.message,
}));
const codexRows = example.map(({ message: m }) => ({
  type: 'event_msg',
  payload: {
    type: 'item_completed',
    item: {
      type: m.role === 'user' ? 'UserMessage' : 'AgentMessage',
      content: [{ type: m.role === 'user' ? 'text' : 'Text', text: m.content }],
    },
  },
}));
for (const [host, rows] of [
  ['claude', claudeRows],
  ['codex', codexRows],
]) {
  test(`${host}: generated config loads the skill on the first request, before a transcript exists`, () => {
    const cli = fileURLToPath(new URL('../stop.mjs', import.meta.url));
    const { hooks } = JSON.parse(
      spawnSync(process.execPath, [cli, host, '--config'], { encoding: 'utf8' }).stdout,
    );
    assert.deepEqual(Object.keys(hooks).sort(), ['Stop', 'UserPromptSubmit']);
    assert.equal(hooks.UserPromptSubmit[0].hooks[0].command, hooks.Stop[0].hooks[0].command);
    const input = JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt: 'Please prepare the invoices' });
    const out = JSON.parse(spawnSync(process.execPath, [cli, host], { input, encoding: 'utf8' }).stdout);
    assert.equal(out.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
    const body = readFileSync(new URL('../skills/kick-it/SKILL.md', import.meta.url), 'utf8')
      .split('---\n')
      .at(-1)
      .trim();
    assert.equal(out.hookSpecificOutput.additionalContext, body);
    assert.equal(out.decision, undefined);
  });
  test(`${host}: executable Stop hook picks up a lagging transcript and blocks exactly once`, (t) => {
    const data = fixture(t, rows.slice(0, -1));
    const invoke = (input) => {
      const run = spawnSync(process.execPath, [fileURLToPath(new URL('../stop.mjs', import.meta.url)), host], {
        input: JSON.stringify(input),
        encoding: 'utf8',
      });
      assert.equal(run.status, 0);
      assert.equal(run.stderr, '');
      return JSON.parse(run.stdout);
    };
    const action = invoke(data);
    assert.equal(action.decision, 'block');
    assert.match(action.reason, /selected the action/);
    assert.doesNotMatch(action.reason, /result\.txt/);
    assert.deepEqual(invoke({ ...data, stop_hook_active: true }), {});
    writeFileSync(join(data.cwd, 'result.txt'), 'ready');
    assert.deepEqual(invoke(data), {});
  });
  test(`${host}: no transcript, side agent, or background work never starts another request`, async (t) => {
    const data = fixture(t, rows);
    for (const overrides of [
      { transcript_path: null },
      { agent_id: 'child' },
      { background_tasks: [{}] },
      { hook_event_name: 'SubagentStop' },
    ])
      assert.deepEqual(await stop(host, { ...data, ...overrides }), {});
  });
}
test('Codex legacy events and Claude tool results distinguish a command from permission denial', async (t) => {
  const old = fixture(t, [
    { type: 'event_msg', payload: { type: 'user_message', message: order.message.content } },
  ]);
  assert.equal((await stop('codex', old)).decision, 'block');
  const denied = fixture(t, [
    ...claudeRows.slice(0, 3),
    {
      uuid: 'call',
      parentUuid: 'approval',
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', name: 'Bash', id: 'tool', input: { command: 'pwd' } }],
      },
    },
    {
      uuid: 'result',
      parentUuid: 'call',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tool', is_error: true, content: 'permission denied' }],
      },
    },
  ]);
  assert.deepEqual(await stop('claude', denied), {});
});
