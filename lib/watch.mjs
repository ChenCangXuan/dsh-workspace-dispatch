/**
 * Silent-stop watchdog for dispatched Sessions.
 *
 * A dispatch has one normal ending: the child calls session_message with
 * final: true, and that report wakes the parent by itself. Nothing has to wait
 * for it.
 *
 * The abnormal endings are the problem: the child stops because it hit an
 * approval prompt, because its turn errored, or because it simply forgot to
 * report. In all three cases the parent would sit forever believing work is in
 * flight. This module closes that hole without giving the parent a waiting
 * tool: it watches in the background and, only when a child goes quiet without
 * a final report, pushes one alert into the parent's inbox through the same
 * relay channel a report uses.
 *
 * The watcher never blocks a turn and never touches model context unless it has
 * something to say.
 *
 * dispatch.watchTimeoutAction decides what happens when a child outlives
 * watchMaxSeconds. The default, alert, only reports it: a long task is often a
 * good task, and cancelling it would throw away work the parent never asked to
 * lose. interrupt cancels the child, records timedOutAt in the ledger, and tells
 * the parent what happened - for deployments that would rather have a bounded
 * run than an open one.
 */

import { randomUUID } from 'node:crypto';

import { log, oneLine } from './util.mjs';

/** Per-child watcher handles, so session_close and plugin disposal can stop them. */
const watchers = new Map();

const POLL_MS = 60_000;

function buildAlertEnvelope({ childSessionId, childTitle, kind, reason, running, pendingInput, lastOutput }) {
  const title = oneLine(childTitle ?? '', 80);
  const attributes = [
    'from="' + String(childSessionId) + '"',
    ...(title.length > 0 ? ['title="' + title.replaceAll('"', "'") + '"'] : []),
    'state="' + kind + '"',
    'reported="no"',
  ];
  const lines = ['<session_alert ' + attributes.join(' ') + '>'];
  if (kind === 'stopped-without-report') {
    lines.push('The dispatched Session stopped without sending a final report.');
  } else if (kind === 'waiting-for-input') {
    lines.push('The dispatched Session is waiting for input and cannot continue on its own.');
  } else if (kind === 'interrupted') {
    lines.push('The dispatched Session ran past the watchdog deadline and was cancelled.');
  } else {
    lines.push('The dispatched Session is still running past the watchdog deadline.');
  }
  lines.push('- reason: ' + reason);
  lines.push('- running: ' + (running ? 'yes' : 'no'));
  const pending = Array.isArray(pendingInput) && pendingInput.length > 0 ? pendingInput.join(', ') : 'none';
  lines.push('- pending input: ' + pending);
  lines.push('- last output: ' + (lastOutput.length === 0 ? 'none' : lastOutput));
  lines.push('');
  lines.push('Give it more work with session_message, or release it with session_close.');
  lines.push('</session_alert>');
  return lines.join('\n');
}

function lastAssistantLine(output) {
  const records = Array.isArray(output?.records) ? output.records : [];
  for (const record of records) {
    const content = record?.event?.data?.message?.content;
    if (!Array.isArray(content)) continue;
    const text = content
      .filter((part) => part?.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join(' ')
      .trim();
    if (text.length > 0) return oneLine(text, 200);
  }
  return '';
}

async function deliverAlert(ctx, { parentSessionId, childSessionId, childTitle, kind, reason, state, output }) {
  let receiver;
  try {
    const resolved = await ctx.sessionController.resolveAgent(parentSessionId);
    if (resolved?.error !== undefined) {
      log(ctx, 'warn', 'watchdog could not reach ' + parentSessionId + ': ' + String(resolved.error.code));
      return false;
    }
    receiver = resolved.agent;
  } catch (error) {
    log(ctx, 'warn', 'watchdog could not resolve ' + parentSessionId + ': ' + String(error?.code ?? error));
    return false;
  }
  if (receiver === undefined || typeof receiver.followup !== 'function') return false;

  const text = buildAlertEnvelope({
    childSessionId,
    childTitle,
    kind,
    reason,
    running: state?.running === true,
    pendingInput: state?.pendingInput,
    lastOutput: lastAssistantLine(output),
  });
  // Same delivery path a report uses, so the parent sees one kind of traffic
  // and the alert does not look like something the human typed.
  receiver.followup({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'agent-message', form: 'relay', senderSessionId: childSessionId },
  });
  log(ctx, 'info', 'watchdog alerted ' + parentSessionId + ' about ' + childSessionId + ' (' + kind + ')');
  return true;
}

/** Cancel a child that outlived the deadline and record why. */
async function interrupt(ctx, ledger, childSessionId) {
  try {
    await ctx.sessionController.cancel({ sessionId: childSessionId });
  } catch (error) {
    log(ctx, 'warn', 'watchdog could not cancel ' + childSessionId + ': ' + String(error?.code ?? error?.message ?? error));
  }
  ledger.markTimedOut(childSessionId);
  log(ctx, 'info', 'watchdog interrupted ' + childSessionId);
}

async function watch(ctx, config, ledger, target, signal, pollMs) {
  const { parentSessionId, childSessionId, childTitle } = target;
  const deadline = Date.now() + config.dispatch.watchMaxSeconds * 1000;

  while (!signal.aborted) {
    const entry = ledger.entry(childSessionId);
    // A final report or a close already ended this dispatch normally.
    if (entry === undefined || entry.closedAt !== undefined || entry.reportedAt !== undefined) return;

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      const reason = 'no quiescence within ' + config.dispatch.watchMaxSeconds + 's';
      if (config.dispatch.watchTimeoutAction === 'interrupt') {
        await interrupt(ctx, ledger, childSessionId);
        await deliverAlert(ctx, {
          parentSessionId,
          childSessionId,
          childTitle,
          kind: 'interrupted',
          reason,
          state: undefined,
          output: undefined,
        });
      } else {
        await deliverAlert(ctx, {
          parentSessionId,
          childSessionId,
          childTitle,
          kind: 'still-running',
          reason,
          state: undefined,
          output: undefined,
        });
      }
      return;
    }

    let waited;
    try {
      waited = await ctx.sessionController.wait({
        sessionId: childSessionId,
        timeoutMs: Math.min(remaining, pollMs),
        afterSeq: -1,
        maxMessages: 1,
      }, signal);
    } catch (error) {
      if (signal.aborted) return;
      const code = String(error?.code ?? '');
      // A timeout means "still working"; anything else means we cannot observe
      // the child, which is not worth an alert of its own.
      if (code === 'session/wait-timeout') continue;
      log(ctx, 'warn', 'watchdog stopped observing ' + childSessionId + ': ' + (code || String(error?.message ?? error)));
      return;
    }

    const after = ledger.entry(childSessionId);
    if (after === undefined || after.closedAt !== undefined || after.reportedAt !== undefined) return;

    if (waited.reason === 'idle') {
      await deliverAlert(ctx, {
        parentSessionId,
        childSessionId,
        childTitle,
        kind: 'stopped-without-report',
        reason: 'idle',
        state: waited.state,
        output: waited.output,
      });
      return;
    }
    if (waited.reason === 'input-required') {
      await deliverAlert(ctx, {
        parentSessionId,
        childSessionId,
        childTitle,
        kind: 'waiting-for-input',
        reason: 'input-required',
        state: waited.state,
        output: waited.output,
      });
      return;
    }
    // reason === 'timeout': keep watching.
  }
}

/**
 * Run one watchdog loop to completion. Exported so a test can await it instead
 * of racing a detached promise.
 * @param {{pollMs?: number}} options
 */
export async function runDispatchWatch(ctx, config, ledger, target, signal, options = {}) {
  await watch(ctx, config, ledger, target, signal, options.pollMs ?? POLL_MS);
}

/**
 * Start watching one dispatched Session. Returns a stopper; calling it twice is
 * harmless. Only one watcher exists per child.
 */
export function startDispatchWatch(ctx, config, ledger, target) {
  if (!config.dispatch.watchSilentStop) return () => {};
  const { childSessionId } = target;
  if (watchers.has(childSessionId)) return watchers.get(childSessionId).stop;

  const controller = new AbortController();
  const handle = {
    stop(reason = 'stopped') {
      if (controller.signal.aborted) return;
      controller.abort(reason);
      watchers.delete(childSessionId);
    },
  };
  watchers.set(childSessionId, handle);

  // Detached on purpose: the dispatch tool returns immediately and the parent
  // turn ends. Nothing awaits this promise.
  void runDispatchWatch(ctx, config, ledger, target, controller.signal)
    .catch((error) => {
      log(ctx, 'warn', 'watchdog for ' + childSessionId + ' failed: ' + String(error?.message ?? error));
    })
    .finally(() => {
      if (watchers.get(childSessionId) === handle) watchers.delete(childSessionId);
    });

  return handle.stop;
}

/** Stop watching one child, if a watcher is running for it. */
export function stopDispatchWatch(childSessionId, reason = 'closed') {
  watchers.get(childSessionId)?.stop(reason);
}

/** Stop every watcher; used when the plugin unloads. */
export function stopAllDispatchWatches(reason = 'disposed') {
  for (const handle of [...watchers.values()]) handle.stop(reason);
  watchers.clear();
}
