/**
 * Cross-Session dispatch: hand a task to an independent Session that runs in
 * another directory, and get the answer back as a message.
 *
 * Everything here is built on host capabilities that already exist:
 * `sessionController.create` (creates a real Session with a chosen workspace),
 * `sessionController.prompt` (delivers the seed prompt into the new Session),
 * `sessionController.resolveAgent` + `Agent.followup`/`Agent.steer` (delivers a
 * report as an agent message, so it does not look like something the human
 * typed), and a background watcher (see watch.mjs) that reports a child which
 * stops without reporting.
 *
 * Two rules shape the whole file:
 *
 * 1. Dispatch is exactly one layer deep. A Session that was itself dispatched
 *    cannot dispatch: the ledger already knows every child, so `parentOf` is
 *    the whole test. No depth field, no configuration, no exceptions.
 * 2. There is no waiting. A report reaches the parent as a message and starts
 *    a turn by itself, so a parent that blocks or polls only burns its own
 *    turns. Reports are always delivered as interruptions (steer into a running
 *    receiver, followup when it is idle) instead of queueing behind work.
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { buildReportEnvelope, buildSeedTask } from './protocol.mjs';
import { callingCwd, expandPath, log, oneLine, resolveHome } from './util.mjs';
import { startDispatchWatch, stopDispatchWatch } from './watch.mjs';

function requireText(value, label, maximum) {
  if (typeof value !== 'string') throw new Error(label + ' must be a string');
  const text = value.trim();
  if (text.length === 0) throw new Error(label + ' is required');
  if (text.length > maximum) {
    throw new Error(label + ' is ' + text.length + ' characters; the maximum is ' + maximum);
  }
  return text;
}

function deriveTitle(task) {
  const first = task.split(/\r?\n/).map((line) => line.trim()).find((line) => line.length > 0);
  return first === undefined ? undefined : oneLine(first, 60);
}

function normalizeTitle(value, config, label) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new Error(label + ' must be a string');
  const title = value.replace(/[\r\n]+/g, ' ').trim();
  if (title.length === 0) return undefined;
  if (title.length > config.maxTitleChars) {
    throw new Error(label + ' is ' + title.length + ' characters; the maximum is ' + config.maxTitleChars);
  }
  return title;
}

/** Validate that a directory exists and is a directory; never creates one. */
function requireDirectory(target) {
  let info;
  try {
    info = fs.statSync(target);
  } catch {
    info = undefined;
  }
  if (info === undefined) throw new Error('directory does not exist: ' + target);
  if (!info.isDirectory()) throw new Error('path is not a directory: ' + target);
  return fs.realpathSync(target);
}

/** Live "is this child still working" probe. Unknown state counts as not running. */
async function sessionRunning(ctx, sessionId, signal) {
  try {
    const state = await ctx.sessionController.state({ sessionId }, signal);
    return state?.running === true;
  } catch {
    return false;
  }
}

const ONE_LAYER_DENIAL = [
  'this Session was dispatched by another Session, and dispatch is one layer only:',
  'a dispatched Session cannot dispatch further Sessions. Do the work here and report back',
  'with session_message; if the work needs a project you cannot reach, say so in the report',
  'and let the Session that dispatched you decide.',
].join(' ');

/**
 * Refuse a dispatch from a Session that is itself a dispatched child.
 * Exported so the tool layer can apply the same rule before doing any work.
 */
export function assertDispatchable(ledger, callerSessionId) {
  if (ledger.parentOf(callerSessionId) !== undefined) throw new Error(ONE_LAYER_DENIAL);
}

/**
 * Count the dispatches that occupy a slot for this parent.
 *
 * An entry counts while it still owes an answer. A reported child normally
 * stops there, which is why a reported-and-idle entry does not count and can
 * wait for `session_close` without blocking new work. The exception is a child
 * that reported and kept running: it still holds the slot, so the live state is
 * checked — but only when the cheap count is already near the limit, because a
 * state call per reported child is not worth paying on every dispatch.
 */
async function dispatchLoad(ctx, ledger, parentSessionId, limit, signal) {
  const pending = ledger.openCount(parentSessionId);
  if (pending >= limit) return pending;
  const reported = parentSessionId === undefined
    ? ledger.entries().filter((entry) => entry.closedAt === undefined && entry.reportedAt !== undefined)
    : ledger.reportedForParent(parentSessionId);
  if (reported.length === 0) return pending;
  if (pending + reported.length < limit) return pending;
  let live = 0;
  for (const entry of reported) {
    if (await sessionRunning(ctx, entry.childSessionId, signal)) live += 1;
  }
  return pending + live;
}

async function enforceQuota(ctx, config, ledger, parentSessionId, signal) {
  const perParent = config.dispatch.maxDispatchedPerParent;
  const load = await dispatchLoad(ctx, ledger, parentSessionId, perParent, signal);
  if (load >= perParent) {
    throw new Error('this Session already has ' + load + ' dispatches in flight; the maximum is ' + perParent + '. Close a finished one with session_close first');
  }
  const totalLimit = config.dispatch.maxDispatchedTotal;
  const total = await dispatchLoad(ctx, ledger, undefined, totalLimit, signal);
  if (total >= totalLimit) {
    throw new Error(total + ' dispatches are in flight on this host; the maximum is ' + totalLimit + '. Close a finished one with session_close first');
  }
}

async function resolveDispatchWorkspace(ctx, config, agent, input, warnings) {
  const workspaceId = typeof input.workspace_id === 'string' ? input.workspace_id.trim() : '';
  const pathInput = typeof input.path === 'string' ? input.path.trim() : '';
  if ((workspaceId.length === 0) === (pathInput.length === 0)) {
    throw new Error('provide exactly one of workspace_id or path');
  }
  if (workspaceId.length > 0) {
    const workspace = ctx.workspaceRegistry.get(workspaceId);
    if (workspace === undefined) throw new Error('workspace "' + workspaceId + '" was not found');
    return { workspace, created: false, canonical: workspace.path };
  }
  const target = expandPath(pathInput, callingCwd(ctx, agent));
  const canonical = requireDirectory(target);
  const existing = await ctx.workspaceRegistry.resolveByPath(canonical).catch(() => undefined);
  if (existing !== undefined) {
    if (input.title !== undefined) {
      warnings.push('workspace already existed with title "' + existing.title + '"; title applies only to a new workspace');
    }
    return { workspace: existing, created: false, canonical };
  }
  const register = input.register === false ? false : config.dispatch.registerWorkspace;
  if (!register) {
    throw new Error('no workspace is registered at ' + canonical + '; pass register true or call workspace_create first');
  }
  const workspace = await ctx.workspaceRegistry.create(canonical, normalizeTitle(input.title, config, 'title'));
  return { workspace, created: true, canonical };
}

/**
 * Create a Session in another workspace and seed it with a task.
 * @returns dispatch identity plus whether the seed prompt was accepted.
 */
export async function dispatchSession(ctx, config, agent, ledger, args, signal) {
  const parentSessionId = agent.session.id;
  // One layer only, checked before anything else so a dispatched Session can
  // never create a Session of its own.
  assertDispatchable(ledger, parentSessionId);

  const input = args ?? {};
  const task = requireText(input.task, 'task', config.dispatch.maxTaskChars);

  await enforceQuota(ctx, config, ledger, parentSessionId, signal);

  const warnings = [];
  const { workspace, created, canonical } = await resolveDispatchWorkspace(ctx, config, agent, input, warnings);

  const agentPreset = typeof input.agent_preset === 'string' && input.agent_preset.trim().length > 0
    ? input.agent_preset.trim()
    : undefined;

  const createdSession = await ctx.sessionController.create({
    workspaceId: workspace.id,
    ...agentPreset === undefined ? {} : { agentPreset },
  });
  const sessionId = createdSession.sessionId;

  const title = normalizeTitle(input.title, config, 'title') ?? deriveTitle(task);
  let renamed = false;
  if (title !== undefined) {
    try {
      await ctx.sessionController.rename({ sessionId, title });
      renamed = true;
    } catch (error) {
      warnings.push('Session was created but not renamed: ' + String(error?.message ?? error));
    }
  }

  ledger.recordDispatch({
    parentSessionId,
    childSessionId: sessionId,
    childTitle: title,
    path: canonical,
    workspaceId: workspace.id,
    agentPreset: createdSession.agentPreset ?? agentPreset,
    task: oneLine(task, 200),
  });

  const seed = buildSeedTask({
    parentSessionId,
    task,
    path: canonical,
    limit: config.dispatch.maxReportChars,
  });
  let promptQueued = false;
  let promptError;
  try {
    await ctx.sessionController.prompt({
      requestId: 'dispatch-' + randomUUID(),
      sessionId,
      mode: 'queue',
      content: [{ type: 'text', text: seed }],
    }, signal);
    promptQueued = true;
  } catch (error) {
    promptError = String(error?.code ?? error?.message ?? error);
    warnings.push('Session was created but the seed prompt was rejected: ' + promptError);
  }

  log(ctx, 'info', 'dispatched ' + sessionId + ' into ' + canonical + (promptQueued ? '' : ' without a seed prompt'));
  // Watch for the one ending the parent cannot see: a child that goes quiet
  // without a final report. A normal report stops this watcher by itself.
  const watching = promptQueued && config.dispatch.watchSilentStop;
  if (watching) {
    startDispatchWatch(ctx, config, ledger, { parentSessionId, childSessionId: sessionId, childTitle: title });
  }
  return {
    parentSessionId,
    sessionId,
    title,
    renamed,
    path: canonical,
    workspace: { id: workspace.id, title: workspace.title, created },
    agentPreset: createdSession.agentPreset,
    promptQueued,
    promptError,
    watching,
    warnings,
  };
}
/**
 * Deliver one message into another Session, wrapped in the report envelope.
 *
 * `text` is capped by `dispatch.maxReportChars` on purpose. The receiving side
 * reads this as a chat turn, so an unbounded report is a real cost there (prompt
 * budget, readability, title generation). The cap refuses the message instead of
 * truncating it: a silent cut would let the sender believe the parent got the
 * whole answer.
 *
 * Delivery never queues behind work. A report that waited for the receiver to
 * finish could sit behind a long turn, and a parent that knows a report is
 * coming keeps checking instead of ending its turn. So the message is steered
 * into a running receiver and used as a followup when it is idle. Both paths
 * wake the receiver; neither can lose the message.
 */
export async function sendSessionMessage(ctx, config, agent, ledger, args, signal) {
  const input = args ?? {};
  const maximum = config.dispatch.maxReportChars;
  const text = requireText(input.text, 'text', maximum);
  const final = input.final === true;
  const detailPath = typeof input.detail_path === 'string' ? input.detail_path.trim() : '';
  const callerId = agent.session.id;

  const dispatcher = ledger.parentOf(callerId);
  let target = typeof input.target === 'string' ? input.target.trim() : '';
  if (target.length === 0) {
    target = dispatcher ?? '';
    if (target.length === 0) {
      throw new Error('target is required: this Session has no recorded dispatcher to answer. Pass target with an explicit session id');
    }
  }
  if (target === callerId) throw new Error('a Session cannot send a message to itself');
  // A dispatched Session has exactly one correspondent: the Session that
  // dispatched it. Anything else would be a second conversation the one-layer
  // rule never accounted for.
  if (dispatcher !== undefined && target !== dispatcher) {
    throw new Error('a dispatched Session may only answer the Session that dispatched it (' + dispatcher + '); it cannot message ' + target);
  }

  const envelope = buildReportEnvelope({
    childSessionId: callerId,
    childTitle: ledger.entry(callerId)?.childTitle,
    final,
    text,
    detailPath: detailPath.length > 0 ? detailPath : undefined,
  });
  // Deliver as an agent message, not as a prompt: `sessionController.prompt`
  // hard-codes a user source, so a report would sit in the parent's queue
  // looking exactly like something the human typed. Going through the live
  // Agent lets the parent see who reported and keeps the queue readable.
  const message = {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: envelope }],
    source: { kind: 'agent-message', form: 'relay', senderSessionId: callerId },
  };
  let delivery;
  try {
    const resolved = await ctx.sessionController.resolveAgent(target);
    if (resolved?.error !== undefined) {
      throw new Error(String(resolved.error.code ?? 'session/not-found'));
    }
    const receiver = resolved.agent;
    if (receiver === undefined || typeof receiver.followup !== 'function') {
      throw new Error('session/not-found');
    }
    const running = await sessionRunning(ctx, target, signal);
    if (running && typeof receiver.steer === 'function') {
      receiver.steer(message);
      delivery = 'steered';
    } else {
      receiver.followup(message);
      delivery = 'followup';
    }
  } catch (error) {
    throw new Error('message was not delivered to ' + target + ': ' + String(error?.code ?? error?.message ?? error));
  }

  let reportedAt;
  if (final) {
    reportedAt = ledger.markReported(callerId)?.reportedAt;
    // The dispatch ended normally; the watchdog has nothing left to report.
    stopDispatchWatch(callerId, 'reported');
  }
  log(ctx, 'info', 'session ' + callerId + ' sent a ' + (final ? 'final' : 'progress') + ' message to ' + target + ' (' + delivery + ')');
  return {
    from: callerId,
    target,
    delivery,
    final,
    detailPath: detailPath.length > 0 ? detailPath : undefined,
    reportedAt,
  };
}

/** Report live state for the named Sessions, or for everything this Session dispatched. */
export async function sessionStatuses(ctx, config, agent, ledger, args, signal) {
  const input = args ?? {};
  const callerId = agent.session.id;
  const explicit = Array.isArray(input.session_ids)
    ? input.session_ids.filter((id) => typeof id === 'string' && id.trim().length > 0).map((id) => id.trim())
    : [];
  const entries = explicit.length > 0
    ? explicit.map((sessionId) => ledger.entry(sessionId) ?? { childSessionId: sessionId, parentSessionId: undefined })
    : ledger.openForParent(callerId);
  if (entries.length === 0) return { rows: [], callerId };

  const rows = await Promise.all(entries.map(async (entry) => {
    let running;
    let pendingInput = [];
    let queued;
    let error;
    try {
      const state = await ctx.sessionController.state({ sessionId: entry.childSessionId }, signal);
      running = state?.running === true;
      pendingInput = Array.isArray(state?.pendingInput) ? state.pendingInput : [];
      queued = Array.isArray(state?.queue) ? state.queue.length : 0;
    } catch (caught) {
      error = String(caught?.code ?? caught?.message ?? caught);
    }
    return {
      sessionId: entry.childSessionId,
      title: entry.childTitle,
      path: entry.path,
      parentSessionId: entry.parentSessionId,
      dispatchedAt: entry.dispatchedAt,
      reportedAt: entry.reportedAt,
      closedAt: entry.closedAt,
      timedOutAt: entry.timedOutAt,
      running,
      pendingInput,
      queued,
      error,
    };
  }));
  return { rows, callerId };
}

/** One word for what a row is doing, so a parent can act without parsing flags. */
export function statusLabel(row) {
  if (row.error !== undefined) return 'unreachable';
  if (row.closedAt !== undefined) return 'closed';
  if (row.reportedAt !== undefined) {
    return row.running === true ? 'reported-still-running' : 'reported-idle';
  }
  if (row.running === true) return 'working';
  return 'silent';
}

/**
 * Take the reports this child still has queued in the parent's inbox.
 *
 * A report normally arrives as an agent message, but one that was queued while
 * the parent was busy still sits in the queue as a user-role turn. Dropping
 * them at close time silently loses content the parent may never have read, so
 * they are returned to the caller instead: inline when short, written to a file
 * under the DSH home when long. The queue items are removed either way, because
 * a closed dispatch must not wake the parent later.
 */
async function rescueQueuedReports(ctx, parentSessionId, childSessionId, signal) {
  const reports = [];
  const warnings = [];
  let queue;
  try {
    const state = await ctx.sessionController.state({ sessionId: parentSessionId }, signal);
    queue = Array.isArray(state?.queue) ? state.queue : [];
  } catch (error) {
    warnings.push('queued reports were not inspected: ' + String(error?.code ?? error?.message ?? error));
    return { reports, warnings };
  }
  const marker = 'from="' + childSessionId + '"';
  for (const item of queue) {
    if (item?.placement !== 'queued') continue;
    const text = Array.isArray(item.content)
      ? item.content.filter((part) => part?.type === 'text').map((part) => part.text).join('\n')
      : '';
    if (!text.includes('<session_report') || !text.includes(marker)) continue;
    try {
      await ctx.sessionController.updateQueue({
        sessionId: parentSessionId,
        itemId: item.id,
        action: { kind: 'remove' },
      }, signal);
      reports.push({ itemId: item.id, text });
    } catch (error) {
      const code = String(error?.code ?? '');
      if (code !== 'session/queue-item-not-found') {
        warnings.push('one queued report was not removed: ' + (code || String(error?.message ?? error)));
      }
    }
  }
  return { reports, warnings };
}

/** Write rescued reports to disk when they are too long to hand back inline. */
function spilledReportFile(ctx, sessionId, reports) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = path.join(resolveHome(ctx), 'workspace', 'closed-reports', sessionId + '-' + stamp + '.md');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const body = reports.map((report) => '## ' + report.itemId + '\n\n' + report.text.trim()).join('\n\n---\n\n');
  fs.writeFileSync(file, body + '\n', { encoding: 'utf8' });
  return path.normalize(file);
}

async function closeOne(ctx, config, agent, ledger, sessionId, options, signal) {
  const warnings = [];
  const entry = ledger.entry(sessionId);
  if (entry === undefined || entry.parentSessionId !== agent.session.id) {
    warnings.push('this Session did not dispatch ' + sessionId + '; closing it anyway');
  }

  let cancelled = false;
  if (options.skipCancel !== true) {
    try {
      await ctx.sessionController.cancel({ sessionId });
      cancelled = true;
    } catch (error) {
      const code = String(error?.code ?? '');
      if (code !== 'session/not-found') {
        warnings.push('the running turn was not cancelled: ' + (code || String(error?.message ?? error)));
      }
    }
  }

  let archived = false;
  if (options.archive !== false) {
    try {
      const controller = ctx.get?.('workspaceController');
      if (controller !== undefined && typeof controller.archiveSession === 'function') {
        await controller.archiveSession({ sessionId, stopActivity: true });
      } else {
        await ctx.workspaceRegistry.archiveSession(sessionId, { stopActivity: true });
      }
      archived = true;
    } catch (error) {
      warnings.push('the Session was not archived: ' + String(error?.code ?? error?.message ?? error));
    }
  }

  const closedAt = ledger.markClosed(sessionId)?.closedAt ?? new Date().toISOString();
  // Nothing to watch any more: a closed Session must not raise an alert later.
  stopDispatchWatch(sessionId, 'closed');

  const rescued = await rescueQueuedReports(ctx, agent.session.id, sessionId, signal);
  warnings.push(...rescued.warnings);
  const reports = rescued.reports;
  const inlineLength = reports.reduce((total, report) => total + report.text.length, 0);
  const inline = inlineLength <= config.dispatch.maxReportChars;
  const reportFile = reports.length > 0 && !inline ? spilledReportFile(ctx, sessionId, reports) : undefined;

  log(ctx, 'info', 'closed ' + sessionId + (archived ? ' and archived it' : '') + (reports.length > 0 ? ' and rescued ' + reports.length + ' report(s)' : ''));
  return {
    sessionId,
    title: entry?.childTitle,
    cancelled,
    archived,
    closedAt,
    reports: inline ? reports : [],
    reportCount: reports.length,
    reportFile,
    warnings,
  };
}

/**
 * Close one Session, several Sessions, or every dispatch this Session already
 * has an answer from.
 *
 * The batch forms exist because the old contract made bookkeeping a per-child
 * chore: a parent that dispatched eight children had to call the tool eight
 * times just to release slots it no longer needed.
 */
export async function closeSession(ctx, config, agent, ledger, args, signal) {
  const input = args ?? {};
  const archive = input.archive !== false;
  const warnings = [];

  const single = typeof input.session_id === 'string' ? input.session_id.trim() : '';
  const many = Array.isArray(input.session_ids)
    ? [...new Set(input.session_ids.filter((id) => typeof id === 'string' && id.trim().length > 0).map((id) => id.trim()))]
    : [];
  if (single.length > 0 && many.length > 0) {
    throw new Error('session_id and session_ids are mutually exclusive; pass one of them');
  }
  if (input.reported_idle === true && (single.length > 0 || many.length > 0)) {
    throw new Error('reported_idle closes every reported dispatch; do not combine it with session_id or session_ids');
  }

  const targets = [];
  const idle = [];
  if (input.reported_idle === true) {
    for (const entry of ledger.reportedForParent(agent.session.id)) {
      targets.push(entry.childSessionId);
      const running = await sessionRunning(ctx, entry.childSessionId, signal);
      if (!running) idle.push(entry.childSessionId);
    }
    if (targets.length === 0) {
      return { sessions: [], warnings, note: 'no dispatch of this Session reported and is waiting to be closed' };
    }
  } else {
    targets.push(...(single.length > 0 ? [single] : many));
  }
  if (targets.length === 0) throw new Error('session_id, session_ids or reported_idle is required');

  const sessions = [];
  for (const sessionId of targets) {
    if (sessionId === agent.session.id) {
      warnings.push('a Session cannot close itself; skipped');
      continue;
    }
    try {
      const result = await closeOne(ctx, config, agent, ledger, sessionId, {
        archive,
        skipCancel: idle.includes(sessionId),
      }, signal);
      sessions.push(result);
      warnings.push(...result.warnings);
    } catch (error) {
      warnings.push('closing ' + sessionId + ' failed: ' + String(error?.code ?? error?.message ?? error));
    }
  }
  return { sessions, warnings };
}

/** The ledger file this plugin appends to, for diagnostics. */
export function ledgerFileOf(ledger) {
  return path.normalize(ledger.file);
}
