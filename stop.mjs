// Prompt and stop hooks for Claude Code and Codex. JSON in and out, no transcript writes.
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { guidance, stopReason } from './kick-it.ts';

const text = (content) =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content
          .filter((p) => p.type === 'text')
          .map((p) => p.text)
          .join('\n')
      : '';
const message = (id, role, content, rest = {}) => ({ type: 'message', id, message: { role, content, ...rest } });
const result = (id, toolCallId, toolName, content, isError) =>
  message(id, 'toolResult', content, { toolCallId, toolName, isError });
const call = (id, name, args) => ({ type: 'toolCall', id, name, arguments: args });

// Follow Claude's active chain rather than reviving abandoned branches. Metadata
// (including compact boundaries) may link two ordinary messages.
function claude(rows) {
  const index = new Map(rows.filter((r) => r.uuid).map((r) => [r.uuid, r]));
  const seen = new Set(),
    ordered = [],
    tools = new Map(),
    entries = [];
  let row = rows.findLast((r) => ['user', 'assistant'].includes(r.message?.role));
  while (row && !seen.has(row.uuid)) {
    seen.add(row.uuid);
    ordered.push(row);
    row = index.get(row.parentUuid ?? row.logicalParentUuid);
  }
  for (const r of ordered.reverse()) {
    const m = r.message,
      id = r.uuid;
    if (!m || r.isSidechain || r.isMeta || r.isCompactSummary) continue;
    const parts = Array.isArray(m.content) ? m.content : [];
    if (m.role === 'assistant') {
      const content = [{ type: 'text', text: text(m.content) }];
      for (const p of parts)
        if (p.type === 'tool_use') {
          const name = p.name.toLowerCase();
          tools.set(p.id, name);
          content.push(call(p.id, name, { command: p.input?.command, path: p.input?.file_path }));
        }
      entries.push(message(id, 'assistant', content, { stopReason: content.length > 1 ? 'toolUse' : 'stop' }));
    } else if (m.role === 'user') {
      const results = parts.filter((p) => p.type === 'tool_result');
      for (const p of results)
        entries.push(result(id, p.tool_use_id, tools.get(p.tool_use_id), text(p.content), !!p.is_error));
      if (!results.length && text(m.content)) entries.push(message(id, 'user', text(m.content)));
    }
  }
  return entries;
}

// Codex records a user prompt both as an event and as model input. Only the
// event is human input: model input also contains environment and policy text.
function codex(rows) {
  const entries = [],
    tools = new Map();
  const completed = rows.some((r) => r.type === 'event_msg' && r.payload?.item?.type === 'UserMessage');
  for (const [i, { type, payload: p }] of rows.entries()) {
    if (!p) continue;
    const id = `event-${i + 1}`;
    if (type === 'event_msg') {
      if (completed && p.type === 'item_completed') {
        const item = p.item;
        if (item?.type === 'UserMessage') entries.push(message(id, 'user', text(item.content)));
        if (item?.type === 'AgentMessage')
          entries.push(
            message(
              id,
              'assistant',
              item.content
                .filter((part) => part.type === 'Text')
                .map((part) => part.text)
                .join('\n'),
              { stopReason: item.phase === 'commentary' ? 'toolUse' : 'stop' },
            ),
          );
      } else if (!completed) {
        if (p.type === 'user_message') entries.push(message(id, 'user', p.message));
        if (p.type === 'agent_message')
          entries.push(
            message(id, 'assistant', p.message, { stopReason: p.phase === 'commentary' ? 'toolUse' : 'stop' }),
          );
      }
    } else if (type === 'response_item') {
      if (p.type === 'function_call' || p.type === 'custom_tool_call') {
        const name = ['exec_command', 'shell_command'].includes(p.name)
          ? 'bash'
          : p.name === 'apply_patch'
            ? 'edit'
            : p.name;
        tools.set(p.call_id, name);
        const args = name === 'bash' ? JSON.parse(p.arguments) : {};
        entries.push(
          message(id, 'assistant', [call(p.call_id, name, { command: args.cmd ?? args.command })], {
            stopReason: 'toolUse',
          }),
        );
      } else if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') {
        const output = typeof p.output === 'string' ? p.output : '';
        const status = output.match(/^Process exited with code (\d+)\s*$/m)?.[1];
        entries.push(
          result(id, p.call_id, tools.get(p.call_id), output, status === undefined ? undefined : status !== '0'),
        );
      }
    }
  }
  return entries;
}

export async function stop(host, input) {
  if (
    !['claude', 'codex'].includes(host) ||
    input.hook_event_name !== 'Stop' ||
    input.stop_hook_active !== false ||
    input.agent_id ||
    input.background_tasks?.length ||
    !input.transcript_path ||
    !input.cwd ||
    !input.session_id ||
    typeof input.last_assistant_message !== 'string' ||
    !input.last_assistant_message.trim()
  )
    return {};
  if (!(await stat(input.transcript_path)).isFile()) return {};
  const rows = [];
  const lines = createInterface({
    input: createReadStream(input.transcript_path, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });
  for await (const line of lines) {
    if (!line.trim()) continue;
    const r = JSON.parse(line);
    if (host === 'claude') {
      if (r.sessionId && r.sessionId !== input.session_id) return {};
      if (r.uuid && !r.isSidechain) rows.push(r);
    } else if (r.type === 'session_meta' && r.payload?.id !== input.session_id) return {};
    else if (
      r.type === 'event_msg' ||
      (r.type === 'response_item' &&
        ['function_call', 'function_call_output', 'custom_tool_call', 'custom_tool_call_output'].includes(
          r.payload?.type,
        ))
    )
      rows.push(r);
  }
  const branch = host === 'claude' ? claude(rows) : codex(rows);
  if (!branch.some((e) => e.message.role === 'user')) return {};
  // Both hosts can invoke Stop before the last assistant record reaches disk.
  const last = branch.at(-1)?.message;
  if (
    last?.role !== 'assistant' ||
    last.stopReason !== 'stop' ||
    text(last.content) !== input.last_assistant_message
  )
    branch.push(message('stop', 'assistant', input.last_assistant_message, { stopReason: 'stop' }));
  const reason = stopReason(branch, input.cwd);
  return reason ? { decision: 'block', reason } : {};
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const host = process.argv[2];
  if (!['codex', 'claude'].includes(host)) {
    console.error('Usage: node stop.mjs codex|claude [--config]');
    process.exitCode = 1;
  } else if (process.argv[3] === '--config') {
    const path = fileURLToPath(import.meta.url).replaceAll("'", "'\\''");
    const command = `node '${path}' ${host}`;
    const handler = [{ hooks: [{ type: 'command', command, timeout: 15 }] }];
    console.log(JSON.stringify({ hooks: { UserPromptSubmit: handler, Stop: handler } }, null, 2));
  } else {
    try {
      let json = '';
      process.stdin.setEncoding('utf8');
      for await (const chunk of process.stdin) json += chunk;
      const input = JSON.parse(json);
      const output =
        input.hook_event_name === 'UserPromptSubmit'
          ? { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: guidance } }
          : await stop(host, input);
      console.log(JSON.stringify(output));
    } catch {
      console.error('kick-it: unable to review this transcript; allowing stop.');
      console.log('{}');
    }
  }
}
