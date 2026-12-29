# kick-it

**You already said yes. Why is the coding agent asking again?**

**Pi starts off.** Say `activate kick it` or use `/kick-it on` in the session you want. Then ask for the work once. The **skill** loads before the agent answers. The **stop check** looks for unfinished work and can send the same agent back to execute the next authorized step.

![One approval: the agent asks again, kick-it finds the original yes, and the agent writes and checks result.txt without another prompt.](docs/one-yes.svg)

In the example above, a scripted model deliberately asks twice. In a real Pi session the extension requested one more turn, Pi ran its normal write and read tools, and the file contained the five requested bytes. **One yes, one write, zero idle timers.** The agent still chooses its actions. The extension cannot make a model competent or give it permissions it lacks.

## Why both a skill and a hook?

[SKILL.md](skills/kick-it/SKILL.md) tells the agent to recover the agreed scope, do the work and check the result. A skill installed by itself depends on the model choosing to read it. It cannot run after the model stops.

When enabled, the integrations below supply that same short text automatically on input. Pi and OMP use `before_agent_start`; Codex and Claude Code use `UserPromptSubmit`. A separate event checks the attempted stop. A question is still a question, and a stop is still a stop. The skill grants no permissions.

## How it works across harnesses

![Pi's pre-settlement event, OMP's session stop event, and the Codex and Claude Code Stop hooks use the same local review. The host either continues or lets the turn end.](docs/harnesses.svg)

| Host | When kick-it runs | What a continuation means |
| --- | --- | --- |
| [Pi](#pi) | `agent_before_settle` in the terminal UI | Pi makes another request in this session. Includes `/kick-it` status and bounded idle follow-up. |
| [Oh My Pi (OMP)](#oh-my-pi-omp) | `session_stop` | OMP adds the reason to the next turn. One request per stop chain. |
| [Codex CLI](#codex-cli) | `Stop` command hook | Codex interprets `decision: "block"` as **continue**, using the reason as a prompt. |
| [Claude Code](#claude-code) | `Stop` command hook | Claude Code receives the same decision and reason before it stops. |

Each host reads **its own session**. Codex and Claude Code can request one more turn per stop chain, not an idle wake. All four hosts share decision logic, not transcripts, task queues or permissions. Installing it for Codex does not teach Claude Code what you told Codex.

### What counts as done?

1. **Find the request.** Replay the available conversation, including earlier turns. Keep the original request, later promises, explicit stops and changes of direction separate. A side question isn't a cancellation.
2. **Resolve the answer.** A simple “yes” to “Should I create result.txt containing \"ready\"?” refers to that proposal. Answering `2` to a numbered list selects the second action, not the whole list. A factual question isn't an offer.
3. **Check the outcome.** For an exact request such as `Create result.txt containing "ready"`, compare the current file contents. For a recognized test command, match the tool call to its result and look for passing output. A reminder, an unrelated successful command and the word “done” aren't proof.
4. **Continue or stand down.** If a next step remains, ask the host for another turn. A human stop takes precedence. A denial is not permission to retry the denied action. The extension never executes a command copied from a conversation.

**The limits matter.** Request and promise detection uses English patterns, not a second model. It can miss an assignment or flag a finished one. The automatic checks cover narrow file requests and selected test runners, not arbitrary business outcomes. “The tests passed” doesn't establish that a release reached customers. An unverified item can stay on the list without triggering a retry.

## Install

For Pi, use the Git install below. For OMP, Codex CLI or Claude Code, clone once:

```sh
git clone https://github.com/panbergco/kick-it.git "$HOME/kick-it"
```

Review the source first. Use **one installation per host**. A continuation is a normal model turn and may use your subscription or incur the usual provider charges. No separate service, API key or database is required by kick-it.

### Pi

```sh
pi install git:github.com/panbergco/kick-it
```

This installs the controls, not an always-on assistant. For an existing install, run `pi update git:github.com/panbergco/kick-it`. Start Pi, or run `/reload` in an existing session to replace the old code.

| In the Pi terminal | Effect |
| --- | --- |
| `/kick-it on` or `activate kick it` | Enable the skill and checks for this session. |
| `/kick-it` | Show whether it is on and, if enabled, the review. |
| `/kick-it off` or `deactivate kick it` | Cancel the pending timer and stop adding guidance or requesting turns. |

Send the phrase as a message by itself. The switch runs locally without a model call. New sessions and forks start **off**. Reloading or resuming the same session remembers your choice. Enabling does not automatically restart older assignments. Turning it off does not interrupt a running response or erase earlier conversation. The Pi switch does not change OMP, Codex or Claude Code; those integrations run when you explicitly configure them.

**What you see after each reply.** While enabled, Pi prints a local two-line report below the answer, even when nothing needs doing. It explains the decision, the number of outstanding requests, and whether another attempt is immediate, scheduled or not planned. For example:

```text
kick-it · CONTINUING · 460aaef7 · asked for confirmation again
1 outstanding · attempt 1 now

kick-it · VERIFIED · 460aaef7 · current file matches requested bytes
0 outstanding · no wake scheduled
```

`NO TASK` means no active assignment was detected on this turn. `UNVERIFIED` means there isn't enough evidence to call it done. `STALLED` shows when another check is scheduled, if any. Tool rounds update the footer while the agent works. These reports are terminal feedback, not model messages. They don't request extra turns or include the text of a prompt or tool result. Use `/kick-it` for the request behind an ID.

Pi walks the active branch through compactions and can read same-project parent sessions. A missing or unsafe parent pauses automatic continuation. The status is reconstructed from the session log. These optional commands record a human ruling on one item:

```text
/kick-it verified ID
/kick-it cancelled ID
/kick-it superseded ID
```

A concrete action under **Next** can flag unfinished work on an existing assignment. It does not authorize new work. Two follow-ups without progress pause immediate retries. A distinct successful edit with a reported diff counts even if the request didn't name the file, as does a new successful edit or write to a named target. Polling and repeated identical edits don't reset the delay.

Pi shows the next wake time on the local clock, also available via `/kick-it`. Idle waits increase from 1 to 5, 15 and 60 minutes without progress. Progress resets the delay to 1 minute, not the safety limits: immediate retries stop after eight interventions on the request, and at most four idle wakes are shared across tasks until a new instruction. Exhaustion does not mark anything done. Closing Pi stops its timers. Loading the session again rebuilds the review; kick-it never launches a new process to resurrect a closed agent.

### Oh My Pi (OMP)

Run OMP with the adapter (the examples here use a POSIX shell):

```sh
omp -e "$HOME/kick-it/omp.ts"
```

To load it every time, add the absolute path to `omp.ts` under `extensions:` in `~/.omp/agent/config.yml`. Keep the checkout together; `omp.ts` imports the shared engine. OMP uses its own active session branch. It does not install Pi's status command or timers.

### Codex CLI

Use **Node.js 22.18+** with native TypeScript support. From the checkout, print the configuration for your actual install path:

```sh
node "$HOME/kick-it/stop.mjs" codex --config
```

Merge the printed `hooks.UserPromptSubmit` and `hooks.Stop` entries into `~/.codex/hooks.json` (or `$CODEX_HOME/hooks.json`). For one trusted project use `.codex/hooks.json` instead. **Don't overwrite existing hooks.** Start Codex and review the new command under `/hooks`. It must show as active. The adapter recognizes both `item_completed` messages and older user/agent events in Codex rollout JSONL.

### Claude Code

Use the same checkout and Node version. Generate the Claude Code command:

```sh
node "$HOME/kick-it/stop.mjs" claude --config
```

Merge `hooks.UserPromptSubmit` and `hooks.Stop` into `~/.claude/settings.json` or the project's `.claude/settings.local.json`. Restart Claude Code and check `/hooks`. The adapter follows message parents, ignores sidechains and reads tool results separately from human messages.

**Upgrading from a Stop-only install?** Update the checkout, then add just the missing `UserPromptSubmit` entry. Don't register `Stop` twice. Review the new hook in your host. Keep the `skills/` directory with the code.

**At stop time:** the host supplies the transcript path and last assistant message. The hook prints a decision on stdout. Without a usable transcript, during a background task, or when `stop_hook_active` is already true, it allows the session to stop. There is no polling process. Move the checkout? Regenerate the command with the new path. To remove it, delete both kick-it entries from the host's settings.

## Privacy and permissions

The review runs locally. It reads session history and may read a small, explicitly named file under the working directory to verify an exact content request. Continuation notes refer to turn IDs rather than pasting old prompts. Pi's local status display can show excerpts. Your existing host still sends normal model context to its provider. Never treat this extension as an access-control system: keep your harness's approval policy and sandbox enabled.

## Verify it

```sh
cd "$HOME/kick-it"
npm test
```

No dependency install or provider login is needed for the test suite. The tests exercise all four interfaces, including the two JSON command hooks as subprocesses. The examples are synthetic. Integration checks used Pi 0.87.1, OMP 18.2.11, Codex CLI 0.155.1 and Claude Code 2.1.358 with local scripted responses, not paid inference.

Source: [shared review and Pi](kick-it.ts) · [OMP adapter](omp.ts) · [Codex and Claude Code](stop.mjs) · [tests](test/kick-it.test.mjs)

Host contracts: [Pi extensions](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md) · [OMP extensions](https://github.com/can1357/oh-my-pi/blob/main/docs/extensions.md) · [Codex hooks](https://developers.openai.com/codex/hooks/) · [Claude Code hooks](https://docs.anthropic.com/en/docs/claude-code/hooks#stop)
