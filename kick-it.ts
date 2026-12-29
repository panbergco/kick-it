// kick-it — replay Pi's active history, not its compacted model context.
import type { ExtensionAPI, ExtensionContext, SessionEntry, SessionHeader } from '@earendil-works/pi-coding-agent';
import { readFile, realpath, stat } from 'node:fs/promises';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';

const tag = 'kick-it';
// Use the packaged skill, never a similarly named file in the user's working directory.
export const guidance = readFileSync(new URL('./skills/kick-it/SKILL.md', import.meta.url), 'utf8')
  .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '')
  .trim();
const backoff = [60, 300, 900, 3600]; // Seconds. Exhaustion parks work visibly; it never completes it.
type State = 'open' | 'blocked' | 'unverified' | 'verified' | 'cancelled' | 'superseded';
type Work = {
  id: string;
  ask: string;
  proposalId?: string;
  promises: Map<string, string>;
  state: State;
  proof?: string;
  lastResult?: string;
  checks: number;
  failed: Set<string>;
  denied: boolean;
  pending: boolean;
  reason?: string;
  kicks: number;
  dry: number;
  wakes: number;
  idleStreak: number;
  notice: boolean;
  parked: boolean;
};
const active = (w: Work) => ['open', 'unverified', 'blocked'].includes(w.state);
const testCommand = /^(?:npm test|bun test|node --test|pytest|cargo test)(?: [\w./-]+)*$/;
function requestedTest(ask: string) {
  const command = ask.match(/^(?:please )?run `([^`]+)`[.!]?$/i)?.[1];
  return command && testCommand.test(command) ? command : undefined;
}
function testRan(output: string) {
  if (
    /skipping running files|no tests? (?:found|ran|collected)|(?:^|\s)0 (?:tests?|passed)\b|(?:^|\s)(?:pass|tests)\s+0\b/im.test(
      output,
    )
  )
    return false;
  return /(?:^|\s)(?:ok\b|pass\s+[1-9]\d*|[1-9]\d* (?:passed|pass)\b|✔\s+\S)/im.test(output);
}
const automation =
  /^(?:kick-it · (?:wake|kick) ·|\[MACP delivery|\[(?:scheduled )?wakeup\]|\[background task|\(woken by |<system-reminder>|<task-notification>|<local-command|<command-name>|scheduled wakeup|the following is a <system_message>|the conversation history before this point was compacted)|\(scheduled wakeup —/i;
const stop =
  /^(?:please\s+)?(?:stop|cancel|pause|hold|wait|never mind|don['’]t|do not)\b|\b(?:report only|no changes|do not continue|don['’]t continue)\b/i;
const question =
  /^(?:just tell|explain|show me|what|where|why|how|when|status|and now|who|which|is|are|did|does)\b|, (?:why|how|what) (?:do|does|is|are)\b/i;
const resume =
  /^(?:please\s+)?(?:follow[-\s]+thr(?:ough|u)|continue|keep going|finish it|carry on|resume|go ahead)\b/i;
const instruction =
  /\b(?:make sure|fix|finish|implement|repair|deliver|build|publish|deploy|convert|complete|test|install|verify|create|write|save|run|update|rename|change|remove|add|take care of|handle everything|do it|follow[-\s]+thr(?:ough|u)|make it work|you (?:must|need to)|it has to)\b/i;
// Only an actual offer can be accepted. Keep the user's answer and the offered
// action separately; a number never accepts the other alternatives.
function acceptedAction(answer: string, proposal: string) {
  const choices = [...proposal.matchAll(/^\s*(\d+)[.)]\s+(.+)$/gm)];
  const pick = answer.match(/^(?:option\s+)?(\d+)[.!]?$/i)?.[1];
  if (pick) {
    const selected = choices.filter((c) => c[1] === pick);
    if (selected.length === 1 && instruction.test(selected[0][2])) return selected[0][2].trim();
    return;
  }
  if (!/^(?:go|go ahead|yes|do it|approved)[.!]?$/i.test(answer) || choices.length) return;
  const offered = proposal.match(
    /^(?:shall I|should I|do you want me to|would you like me to|can I)\s+([^?\n]+)\?$/i,
  )?.[1];
  if (offered && instruction.test(offered) && !/\b(?:or|instead)\b/i.test(offered)) return offered;
}
// A new proposal at the end of a completed job isn't a request to repeat a decision.
const asksAgain =
  /\b(?:(?:please|can you|could you|will you) (?:re-?)?(?:approve|confirm|authorize) (?:again|this now|before I (?:proceed|continue|start))|(?:permission|approval|confirmation) (?:again|to (?:proceed|continue|start))|shall i (?:proceed|continue|start))\b/i;
const promise = /\bI(?:['’]ll| will|['’]m going to| am going to)\s+(?!(?:not|never|stop|avoid|wait)\b)[^\n.!?]+/i;
function commitment(reply: string) {
  for (const line of reply.split('\n')) {
    if (
      /\b(?:if|when you|once|say|reply|send me|from you|on request|upon approval|future|from here on|only publish|unless|when the|when it|as soon as)\b/i.test(
        line,
      )
    )
      continue;
    const offered = line.match(promise)?.[0];
    if (offered) return offered;
  }
}
// A concrete next step is evidence about an existing assignment, never a new order.
function remainingStep(reply: string) {
  const step = reply.match(
    /^[^\p{L}\p{N}\n]*(?:what['’]s )?next(?: steps?)?[ \t*]*[:\n]\s*(?:[-*]|\d+[.)])?\s*((?:correct|fix|implement|repair|finish|resolve|rerun|continue|complete|verify|rebuild|repeat|run)\b[^\n]*)/imu,
  )?.[1];
  return !!step && !/\?|\b(?:optional|if|once|unless|approval|approved|permission|yourself|you)\b/i.test(step);
}
const unfinished =
  /\b(?:still (?:idle|stalled|broken|failing|blocked|pending|not|fail)|not (?:yet |been )?(?:fixed|finished|complete|done|deployed|delivered|installed|implemented|resolved|verified|published)|(?:\d+|checks?|tests?) (?:still )?fail(?:ed|ing)?|unresolved|unfinished|incomplete|outstanding|remain(?:s)? (?:idle|blocked|unfinished|stalled|open)|(?:does|did) not (?:fix|finish|work)|no (?:additional |further )?monitoring scheduled)\b/i;
function text(m: { content: string | readonly { type: string; text?: string }[] }) {
  return (
    typeof m.content === 'string'
      ? m.content
      : m.content
          .filter((p) => p.type === 'text')
          .map((p) => p.text)
          .join(' ')
  ).trim();
}

// Fork and clone already copy the selected path. For a linked fresh session, only
// accept same-project parents as they stood at handoff. Never chase UUIDs in prose.
export async function ancestors(header: SessionHeader | null, branch: SessionEntry[], sessionDir: string) {
  const prior: SessionEntry[] = [],
    seen = new Set<string>(),
    ids = new Set(branch.map((e) => e.id));
  while (header?.parentSession) {
    const path = await realpath(header.parentSession).catch(() => realpath(header!.parentSession + '.moved'));
    if (
      seen.has(path) ||
      !path.startsWith((await realpath(dirname(sessionDir))) + sep) ||
      !path.match(/\.jsonl(?:\.moved)?$/) ||
      !(await stat(path)).isFile()
    )
      throw Error('Unsafe or cyclic parent');
    seen.add(path);
    const [parent, ...rows] = (await readFile(path, 'utf8'))
      .trimEnd()
      .split('\n')
      .map((s) => JSON.parse(s)) as [SessionHeader, ...SessionEntry[]];
    if (parent.type !== 'session' || parent.cwd !== header.cwd) throw Error('Different project');
    if (!rows.some((e) => ids.has(e.id))) {
      const index = new Map(rows.map((e) => [e.id, e]));
      const selected: SessionEntry[] = [];
      let e = rows.findLast((e) => e.type !== 'usage' && e.timestamp <= header!.timestamp);
      while (e) {
        if (ids.has(e.id)) throw Error('Broken history');
        ids.add(e.id);
        selected.push(e);
        e = e.parentId ? index.get(e.parentId) : undefined;
      }
      prior.unshift(...selected.reverse());
    }
    header = parent;
  }
  return prior;
}

// A file is a proof only for the narrow outcome the human specified, not for
// broader requests like “fix this file and deploy”. Never execute transcript text.
function verifyFile(w: Work, cwd: string) {
  const match = w.ask.match(
    /^(?:please )?(?:create|write|save) (?:a file |file )?`?([\w./-]+\.[\w-]+)`? (?:containing|with content) ["`]([^\n]+?)["`][.!]?$/i,
  );
  if (!match || !active(w)) return;
  try {
    const path = realpathSync(resolve(cwd, match[1]));
    if (!path.startsWith(realpathSync(cwd) + sep)) return;
    const file = statSync(path);
    if (file.isFile() && file.size <= 65536 && readFileSync(path, 'utf8') === match[2]) {
      w.state = 'verified';
      w.proof = 'current file matches requested bytes';
      return;
    }
  } catch {
    /* Absent or unreadable is not verified. */
  }
  if (w.state !== 'blocked') {
    w.state = 'open';
    w.pending = true;
  }
}

export function audit(entries: SessionEntry[], now = Date.now(), cwd = process.cwd()) {
  const jobs = new Map<string, Work>(),
    calls = new Map<string, string>(),
    timers = new Map<string, number>();
  let automaticWakes = 0;
  const actionable = new Set<string>();
  const testReceipts = new Map<string, Work>();
  const changes = new Map<string, { key: string; named: boolean }>(),
    seenChanges = new Set<string>();
  const edits = new Map(
    entries.flatMap((e) => (e.type === 'context_edit' ? [[e.targetId, e.replacement] as const] : [])),
  );
  let human = 0,
    compactions = 0,
    paused = false,
    side = false,
    ended = false,
    current: Work | undefined,
    ask = '',
    askId = '',
    proposal = '',
    proposalId = '';
  function open(id: string, request: string) {
    const w: Work = {
      id,
      ask: request,
      promises: new Map(),
      state: 'open',
      checks: 0,
      failed: new Set(),
      denied: false,
      pending: true,
      kicks: 0,
      dry: 0,
      wakes: 0,
      idleStreak: 0,
      notice: false,
      parked: false,
    };
    jobs.set(id, w);
    return w;
  }
  for (const [i, e] of entries.entries()) {
    const id = e.id ?? String(i);
    if (e.type === 'compaction' || e.type === 'branch_summary') {
      compactions++;
      continue;
    }
    if (e.type === 'custom') {
      const data = e.data as { id?: string; all?: boolean; fireAtMs?: number; state?: State; event?: string };
      if (e.customType === 'wakeup_scheduled' && data?.id) timers.set(data.id, Number(data.fireAtMs));
      if (/^wakeup_(?:cancelled|fired|delivery_failed)$/.test(e.customType)) {
        if (data?.all) timers.clear();
        else if (data?.id) timers.delete(data.id);
      }
      // Keep history for review, but turning on is not a request to retry old jobs.
      if (e.customType === tag && data?.event === 'mode') {
        for (const w of jobs.values()) w.parked = true;
        current = undefined;
        automaticWakes = 0;
      }
      if (e.customType === tag && data?.id && data.state) {
        const w = jobs.get(data.id);
        if (w) {
          w.state = data.state;
          w.proof = 'operator ' + id;
        }
      }
      continue;
    }
    if (e.type === 'custom_message' && e.customType === tag) {
      const d = e.details as { id: string; kind: string };
      current = jobs.get(d?.id);
      if (!current || !active(current)) continue;
      if (d.kind === 'notice') {
        current.notice = true;
        continue;
      }
      if (d.kind === 'wake') {
        current.wakes++;
        current.idleStreak++;
        automaticWakes++;
      }
      current.kicks++;
      current.dry++;
      side = false;
      ended = false;
      continue;
    }
    if (e.type !== 'message') continue;
    const m = e.message;
    if (m.role === 'system') continue;
    if (m.role === 'user') {
      const replacement = edits.get(id);
      // Pi expands /skill:kick-it in the user message. Only its arguments are a request.
      const raw = replacement === undefined ? text(m) : replacement ? text(replacement) : '';
      const input = raw
        .replace(/^<skill name="kick-it" location="[^"]+">\n[\s\S]*?\n<\/skill>(?:\n\n|$)/, '')
        .trim();
      if (!input || automation.test(input)) continue;
      // A mid-turn change of subject is not a completed job. Retain it for
      // review, but don't independently execute guesses from stale history.
      if (current && current.state === 'open' && !actionable.has(current.id)) current.state = 'unverified';
      human++;
      ended = false;
      ask = input;
      askId = id;
      const previous = [...jobs.values()].findLast(active);
      if (stop.test(input)) {
        for (const w of jobs.values()) w.parked = true;
        paused = true;
        side = true;
        current = undefined;
        if (previous && /^(?:cancel (?:it|that|this|the task)|never mind)[.!]?$/i.test(input))
          previous.state = 'cancelled';
        continue;
      }
      // A transfer is a stop for the named work here, not a completion receipt.
      const transfer = input.match(
        /\b(?:will (?:then )?|is going to |has )?(?:take over|taken over|takes over)\b(.+)/i,
      );
      if (transfer) {
        const terms =
          transfer[1]
            .toLowerCase()
            .match(/[a-z0-9-]+/g)
            ?.filter(
              (x) => x.length > 1 && !/^(?:the|my|it|of|on|and|will|all|related|fixes|ones|task|work)$/.test(x),
            ) ?? [];
        const matches = [...jobs.values()].filter((w) => {
          const words: string[] = w.ask.toLowerCase().match(/[a-z0-9-]+/g) ?? [];
          return terms.some(
            (t) => words.includes(t) || (t.length === 2 && words.some((v, i) => v[0] + words[i + 1]?.[0] === t)),
          );
        });
        for (const w of matches.length ? matches : previous ? [previous] : []) w.parked = true;
        current = undefined;
        side = true;
        continue;
      }
      const accepted = acceptedAction(input, proposal);
      const renew = !accepted && resume.test(input);
      const short = /^(?:yes|approved|go|do it|(?:option\s+)?\d+)[.!]?$/i.test(input);
      side =
        !renew &&
        !accepted &&
        (short ||
          question.test(input) ||
          /\b(?:give|show|tell|send)\s+me\s+(?:(?:the|a|all|full)\s+)*(?:links?|urls?|list|status|summary)\b/i.test(
            input,
          ) ||
          !instruction.test(input));
      proposal = '';
      if (side) {
        current = undefined;
        continue;
      }
      paused = false;
      automaticWakes = 0;
      if (previous && /^(?:instead|replace that|scratch that)[,: ]/i.test(input)) previous.state = 'superseded';
      current = renew && previous ? previous : open(id, accepted ?? input);
      if (accepted) current.proposalId = proposalId;
      current.kicks = current.dry = current.wakes = current.idleStreak = current.checks = 0;
      current.notice = current.parked = false;
      current.pending = true;
      if (renew) {
        current.denied = false;
        current.failed.clear();
        current.state = 'open';
      }
      timers.clear();
      continue;
    }
    if (m.role === 'assistant') {
      ended = m.stopReason === 'stop';
      if (m.stopReason === 'aborted' || m.stopReason === 'error') {
        paused = true;
        continue;
      }
      if (edits.has(id)) continue;
      const reply = text(m),
        promised = commitment(reply);
      if (ended) {
        proposal = reply;
        proposalId = id;
      }
      if (promised && !paused && askId) {
        if (!current) current = open(askId, ask);
        current.promises.set(id, promised);
        current.pending = true;
        current.checks = 0;
      }
      if (Array.isArray(m.content))
        for (const p of m.content)
          if (p.type === 'toolCall') {
            if (p.name === 'bash') calls.set(p.id, String(p.arguments.command));
            if ((p.name === 'write' || p.name === 'edit') && current && typeof p.arguments.path === 'string') {
              const path = p.arguments.path;
              if (path) changes.set(p.id, {
                key: JSON.stringify([current.id, p.name, p.arguments]),
                named: current.ask.includes(path),
              });
            }
          }
      if (!current || !active(current) || !ended) continue;
      const blocked =
        /\b(?:(?:only|sole)(?: remaining)?|all remaining) (?:action|blocker|steps?)\b.*\b(?:permission|approval|external|credentials|access)\b/i.test(
          reply,
        );
      // A promise made while answering a question is an obligation to review,
      // not permission to act on a quoted example, status report or suggestion.
      if (side) {
        current.state = 'unverified';
        continue;
      }
      const unsupported =
        !current.checks &&
        (!current.kicks ||
          current.promises.size > 0 ||
          /^(?:done|fixed|finished|completed|all done)[.! ]*$/i.test(reply));
      current.reason = current.failed.size
        ? 'a check failed'
        : asksAgain.test(reply)
          ? 'asked for confirmation again'
          : requestedTest(current.ask)
            ? 'requested test has no passing result'
            : unfinished.test(reply) || remainingStep(reply)
              ? 'reply reports unfinished work'
              : promised
                ? 'commitment still open'
                : unsupported
                  ? 'no supporting tool result'
                  : undefined;
      current.pending = !!current.reason;
      current.state =
        current.denied && (blocked || current.failed.size > 0 || current.kicks > 0)
          ? 'blocked'
          : current.pending
            ? 'open'
            : 'unverified';
      if (current.pending || current.kicks || /^(?:done|fixed|finished|completed|all done)[.! ]*$/i.test(reply))
        actionable.add(current.id);
    } else if (m.role === 'toolResult') {
      if (['schedule_wakeup', 'cancel_wakeup'].includes(m.toolName)) continue;
      const cmd = calls.get(m.toolCallId);
      if (!m.isError && ['write', 'edit'].includes(m.toolName)) {
        for (const w of testReceipts.values()) {
          w.state = 'unverified';
          w.proof = 'test predates a later edit';
        }
        testReceipts.clear();
      }
      const receipt = cmd ? testReceipts.get(cmd) : undefined;
      if (receipt && m.isError) {
        receipt.state = 'open';
        receipt.proof = 'later test failed · ' + id;
        actionable.add(receipt.id);
        testReceipts.delete(cmd!);
      }
      if (!current || !active(current)) continue;
      const denied =
        (m.toolName === 'bash' || m.toolName === 'macp_send') &&
        /^(?:[^\n]{0,140})(?:operation refused|refused →|permission denied|not authori[sz]ed|access denied|holds no (?:lane|role|grant|permission)\b)/im.test(
          text(m),
        );
      current.denied ||= denied;
      if (!['bash', 'write', 'edit'].includes(m.toolName)) continue;
      current.lastResult = `${m.toolName} ${denied ? 'denied' : m.isError ? 'failed' : 'returned'} · ${id}`;
      current.checks++;
      // A failed test stays failed until that check succeeds. A failed exploratory
      // command, unlike a check, may legitimately be replaced by a different one.
      current.failed.delete('last');
      const check = cmd && testCommand.test(cmd) ? cmd : 'last';
      if (m.isError) current.failed.add(check);
      else current.failed.delete(check);
      const change = changes.get(m.toolCallId);
      if (change && !m.isError && !denied && !seenChanges.has(change.key)) {
        const diff = (m.details as { diff?: string } | undefined)?.diff;
        // A new patch can advance a broad request. Polls and duplicate edits cannot.
        if (change.named || (m.toolName === 'edit' && typeof diff === 'string' && diff.trim())) {
          seenChanges.add(change.key);
          current.dry = current.idleStreak = 0;
        }
      }
      if (
        cmd &&
        requestedTest(current.ask) === cmd &&
        m.toolName === 'bash' &&
        m.isError === false &&
        !denied &&
        testRan(text(m))
      ) {
        current.state = 'verified';
        current.proof = 'requested test ran and passed · ' + id;
        testReceipts.set(cmd, current);
      }
    }
  }
  for (const w of jobs.values()) {
    const earlier = w.state;
    verifyFile(w, cwd);
    if (w.state === 'open' && earlier !== 'open') actionable.add(w.id);
  }
  const all = [...jobs.values()],
    outstanding = all.filter(active);
  const target = current && active(current) ? current : outstanding.findLast((w) => w.state === 'open');
  // Never replay old free-form orders on installation. After a side question the
  // interrupted job, not the question, is eligible for an independent wake.
  const due = outstanding.filter((w) => !w.parked && actionable.has(w.id) && w.state !== 'blocked');
  // Share the hard budget across jobs, not the penalty for an idle streak.
  const candidate =
    paused || automaticWakes >= backoff.length ? undefined : due.sort((a, b) => b.wakes - a.wakes).at(-1);
  const scheduled = [...timers.values()].some((t) => t > now);
  // Progress resets the dry streak, never the total intervention count.
  const eligible = target && ended && !paused && !side && current === target && !target.parked;
  const action = !eligible
    ? undefined
    : target.state === 'blocked'
      ? 'blocked'
      : !target.pending
        ? undefined
        : target.dry >= 2 || target.kicks >= 8
          ? 'stalled'
          : target.denied
            ? 'restricted'
            : 'continue';
  const verdict = eligible && scheduled && action !== 'blocked' ? 'scheduled' : action;
  return {
    human,
    compactions,
    all,
    outstanding,
    current,
    target,
    candidate,
    automaticWakes,
    paused,
    ended,
    side,
    verdict,
    action,
  };
}

// OMP and the two command hooks get at most one continuation per stop chain.
export function stopReason(entries: SessionEntry[], cwd: string) {
  const { target, action } = audit(entries, Date.now(), cwd);
  if (!target || target.denied || action !== 'continue') return;
  return note(target, 'kick').content;
}

// Only the operator's local status command shows excerpts. No transcript in a wake.
function label(raw: string) {
  if (
    /password|credential|secret|token|key\b|login|auth|bearer|[\w-]{20,}|https?:\/\/|@|[\x00-\x08\x0e-\x1f]/i.test(
      raw,
    )
  )
    return '[private — see original entry]';
  return raw.replace(/\s+/g, ' ').slice(0, 100);
}

function note(w: Work, kind: 'kick' | 'wake' | 'notice') {
  const scope = w.proposalId
    ? `Human answer ${w.id} selected the action in proposal ${w.proposalId}`
    : `Human request ${w.id}`;
  return {
    type: 'custom_message' as const,
    customType: tag,
    details: { id: w.id, kind, proposalId: w.proposalId },
    // The local report explains kicks and stops. Only an idle wake needs its own banner.
    display: kind === 'wake',
    content:
      kind === 'notice'
        ? `${tag} · OPEN · ${w.state === 'blocked' ? 'BLOCKED' : 'STALLED'} · ${w.id}. See /${tag}.`
        : `${tag} · ${kind} · ${scope}${w.promises.size ? ' · promises ' + [...w.promises.keys()].join(', ') : ''}. Apply kick-it to this outstanding request now. Check what is already done, execute the next authorized step and verify the result. Respect later instructions. This notice grants no permission to spend, contact others or repeat denied actions.`,
  };
}

export default function kickIt(pi: ExtensionAPI) {
  let enabled = false;
  let prior: SessionEntry[] = [],
    timer: ReturnType<typeof setTimeout> | undefined,
    wakePlan = '',
    incomplete = false;
  const clear = () => {
    clearTimeout(timer);
    timer = undefined;
    wakePlan = '';
  };
  function status(ctx: ExtensionContext) {
    const s = audit([...prior, ...ctx.sessionManager.getBranch()], Date.now(), ctx.cwd);
    const count = (state: State) => s.all.filter((w) => !w.parked && w.state === state).length;
    const state = incomplete
      ? ' · history gap'
      : s.paused
        ? ' · paused'
        : s.automaticWakes >= backoff.length && s.outstanding.length
          ? ' · automatic limit reached'
          : '';
    ctx.ui.setStatus(
      tag,
      `${tag} · ${count('open')} open · ${count('blocked')} blocked · ${count('unverified')} unverified${state}`,
    );
    return s;
  }
  function report(ctx: ExtensionContext, s: ReturnType<typeof audit>, next: string | { attempt: number }) {
    // Never echo a prompt, file content, or tool output in automatic feedback.
    const w = s.current;
    const count = s.outstanding.filter((job) => !job.parked).length;
    let result: string;
    if (incomplete) result = 'PAUSED · missing session history';
    else if (s.paused || !s.ended) result = 'PAUSED · stopped or interrupted';
    else if (!w || w.parked) result = 'NO TASK · no active request this turn';
    else if (w.state === 'verified') result = `VERIFIED · ${w.id} · ${w.proof}`;
    else if (w.state === 'blocked') result = `BLOCKED · ${w.id} · permission denied`;
    else if (s.action === 'stalled')
      result = `STALLED · ${w.id} · ${w.kicks} follow-ups · ${w.reason ?? 'proof missing'}`;
    else if (typeof next !== 'string' && w.denied) result = `RESTRICTED · ${w.id} · denied step excluded`;
    else if (typeof next !== 'string')
      result = `CONTINUING · ${w.id} · ${w.reason ?? 'requested file not verified'}`;
    else result = `UNVERIFIED · ${w.id} · ${w.proof ?? w.reason ?? 'outcome not confirmed'}`;
    const plan = typeof next === 'string' ? next : `attempt ${next.attempt} now`;
    ctx.ui.notify(`${tag} · ${result}\n${count} outstanding · ${plan}`, 'info');
  }
  function arm(ctx: ExtensionContext, s: ReturnType<typeof audit>) {
    clear();
    const w = s.candidate;
    if (incomplete || !s.ended || s.paused || !w) return;
    const delay = backoff[Math.min(w.idleStreak, s.automaticWakes)] * 1000;
    const at = new Date(Date.now() + delay).toTimeString().slice(0, 8);
    wakePlan = `wake ${w.id} at ${at}`;
    timer = setTimeout(() => {
      clear();
      try {
        if (!enabled) return;
        const next = status(ctx);
        if (!ctx.isIdle() || ctx.hasPendingMessages() || next.paused || !next.ended) return;
        if (next.candidate?.id !== w.id) {
          arm(ctx, next);
          return;
        }
        pi.sendMessage(note(w, 'wake'), { triggerTurn: true, deliverAs: 'followUp' });
      } catch {
        console.error(`${tag}: wake failed; assignment remains open.`);
      }
    }, delay);
    timer.unref?.();
    return `${wakePlan} · in ${delay / 60000} min`;
  }
  function reset() {
    clear();
    enabled = false;
    prior = [];
    incomplete = false;
  }
  async function activate(ctx: ExtensionContext) {
    const sm = ctx.sessionManager;
    enabled = true;
    incomplete = true;
    try {
      prior = await ancestors(sm.getHeader(), sm.getBranch(), sm.getSessionDir());
      incomplete = false;
    } catch {
      ctx.ui.notify(`${tag}: parent unavailable. Automatic continuation paused.`, 'warning');
    }
    if (enabled) arm(ctx, status(ctx));
  }
  async function toggle(on: boolean, ctx: ExtensionContext) {
    if (ctx.mode !== 'tui') return;
    if (enabled !== on) {
      pi.appendEntry(tag, { event: 'mode', session: ctx.sessionManager.getSessionId(), enabled: on });
      if (on) await activate(ctx);
      else {
        reset();
        ctx.ui.setStatus(tag, undefined);
      }
    }
    ctx.ui.notify(`${tag}: ${enabled ? 'on' : 'off'} for this session.`, 'info');
  }
  pi.on('session_start', async (_, ctx) => {
    reset();
    if (ctx.mode !== 'tui') return;
    const sm = ctx.sessionManager;
    // A fork can copy the source transcript, but must not inherit its consent.
    const entries = sm.getEntries();
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i];
      if (entry.type !== 'custom' || entry.customType !== tag) continue;
      const mode = entry.data as { event?: string; session?: string; enabled?: boolean };
      if (mode?.event !== 'mode' || mode.session !== sm.getSessionId()) continue;
      if (mode.enabled === true) await activate(ctx);
      break;
    }
  });
  pi.on('input', async (event, ctx) => {
    if (ctx.mode !== 'tui' || event.source !== 'interactive' || event.images?.length) return;
    const request = event.text
      .trim()
      .match(
        /^(?:please +)?(activate|enable|deactivate|disable) +kick[- ]it(?: +(?:in|for) this session)?[.!]?$/i,
      );
    if (!request) return;
    await toggle(/^(activate|enable)$/i.test(request[1]), ctx);
    return { action: 'handled' };
  });
  pi.on('before_agent_start', (event, ctx) => {
    if (enabled && ctx.mode === 'tui' && !event.prompt.includes(guidance))
      event.systemPromptOptions.sections[tag] = guidance;
  });
  pi.on('session_shutdown', reset);
  pi.on('agent_start', clear);
  pi.on('turn_end', (event, ctx) => {
    if (!enabled || ctx.mode !== 'tui' || !event.toolResults.length) return;
    const failed = event.toolResults.filter((r) => r.isError).length;
    ctx.ui.setStatus(
      tag,
      `${tag} · turn ${event.turnIndex + 1} · ${event.toolResults.length} tool results · ${failed} failed`,
    );
  });
  pi.on('agent_settled', (_, ctx) => {
    if (!enabled || ctx.mode !== 'tui') return;
    const s = status(ctx);
    const wake = arm(ctx, s);
    report(ctx, s, wake ?? (s.automaticWakes >= backoff.length ? 'no wake · limit reached' : 'no wake scheduled'));
  });
  pi.on('agent_before_settle', (e, ctx) => {
    if (
      !enabled ||
      incomplete ||
      ctx.mode !== 'tui' ||
      e.outcome !== 'completed' ||
      e.continue ||
      e.context.pendingMessages.length ||
      ctx.signal?.aborted
    )
      return;
    const s = status(ctx);
    const { target, action } = s;
    if (!target || !action) return;
    const again = action === 'continue' || action === 'restricted';
    if (again) report(ctx, s, { attempt: target.kicks + 1 });
    if (!again && target.notice) return;
    return { entries: [...e.entries, note(target, again ? 'kick' : 'notice')], continue: again };
  });
  pi.registerCommand(tag, {
    description: `${tag} [on|off]: control this session only. Show commitments or mark verified|cancelled|superseded ID`,
    handler: async (args, ctx) => {
      const mode = args.trim().toLowerCase();
      if (mode === 'on' || mode === 'off') return toggle(mode === 'on', ctx);
      if (!enabled) return ctx.ui.notify(`${tag}: off. Use /${tag} on or say “activate kick it”.`, 'info');
      let s = status(ctx);
      if (args.trim()) {
        const [state, id, ...rest] = args.trim().split(/\s+/);
        if (
          !['verified', 'cancelled', 'superseded'].includes(state) ||
          rest.length ||
          !s.outstanding.some((w) => w.id === id)
        )
          return ctx.ui.notify('Use /kick-it [on|off] or /kick-it verified|cancelled|superseded ID', 'warning');
        pi.appendEntry(tag, { id, state });
        s = status(ctx);
        arm(ctx, s);
      }
      const lines = s.all.map(
        (w) =>
          `${w.id}${w.proposalId ? ' · approved ' + w.proposalId : ''} · ${w.state}${w.parked && active(w) ? ' (parked)' : ''} · ${label(w.ask)}\n  ${w.proof ?? 'Unconfirmed'}${w.lastResult ? ' · ' + w.lastResult : ''} · ${w.kicks} interventions (${w.wakes} from idle)${[...w.promises].map(([id, p]) => `\n  ${id} · ${label(p)}`).join('')}`,
      );
      ctx.ui.notify(
        [
          `${tag}: on · ${s.human} human turns · ${s.compactions} compactions · ${s.outstanding.filter((w) => !w.parked).length} outstanding · ${s.outstanding.filter((w) => w.parked).length} parked`,
          ...(wakePlan ? [wakePlan] : []),
          ...lines,
        ].join('\n'),
        'info',
      );
    },
  });
}
