import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent';
import { stopReason } from './kick-it.ts';

/** OMP runs session_stop before settling and owns the continuation turn. */
export default function kickIt(omp: ExtensionAPI) {
  omp.on('session_stop', (event, ctx) => {
    if (event.stop_hook_active || event.signal.aborted || ctx.hasPendingMessages()) return;
    const last = event.last_assistant_message;
    if (last?.role !== 'assistant' || last.stopReason !== 'stop') return;
    const branch = ctx.sessionManager.getBranch();
    const reason = stopReason(branch as Parameters<typeof stopReason>[0], ctx.cwd);
    if (reason) return { continue: true, additionalContext: reason };
  });
}
