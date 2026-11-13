import { describeConfig } from './config.mjs';
import { createLedger } from './ledger.mjs';
import {
  assertDispatchable,
  closeSession,
  dispatchSession,
  sendSessionMessage,
  sessionStatuses,
  statusLabel,
} from './dispatch.mjs';
import { listWorkspaces, provisionSession, provisionWorkspace } from './provision.mjs';
import { stopAllDispatchWatches } from './watch.mjs';

const STRING_OUTPUT = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: String(value) }],
};

function rootAgent(ctx, exec) {
  const agent = exec?.agent;
  if (agent === undefined || agent.session === undefined) {
    throw new Error('workspace tools require a calling Agent');
  }
  if (!ctx.agents.roots().includes(agent)) {
    throw new Error('workspace tools are available only to a top-level Agent');
  }
  return agent;
}

/** The caller of a dispatch-only tool: a root Agent that is not itself dispatched. */
function dispatchingAgent(ctx, exec, ledger) {
  const agent = rootAgent(ctx, exec);
  assertDispatchable(ledger, agent.session.id);
  return agent;
}

function warningBlock(warnings) {
  return warnings.length === 0 ? [] : ['', 'Warnings:', ...warnings.map((warning) => '- ' + warning)];
}

function formatWorkspaceCreate(result) {
  const lines = [
    result.created ? 'Workspace created.' : 'Workspace already registered.',
    '- workspace: ' + result.workspace.id,
    '- title: ' + result.workspace.title,
    '- path: ' + result.workspace.path,
    '- directory: ' + (result.directoryCreated ? 'created' : 'existing'),
    '- sessions: ' + result.workspace.sessions,
  ];
  if (result.session !== undefined) {
    lines.push('- session: ' + result.session.sessionId);
    if (result.session.promptQueued) lines.push('- seed prompt: queued as the first turn');
    else if (result.session.promptError !== undefined) lines.push('- seed prompt: failed (' + result.session.promptError + ')');
    else lines.push('- seed prompt: none');
  } else if (result.sessionError !== undefined) {
    lines.push('- session: failed (' + result.sessionError + ')');
  } else {
    lines.push('- session: none');
  }
  lines.push(...warningBlock(result.warnings));
  return lines.join('\n');
}

function formatSessionCreate(result) {
  const lines = [
    'Session created.',
    '- session: ' + result.session.sessionId,
    '- workspace: ' + result.workspace.id + ' (' + result.workspace.title + ')',
    '- path: ' + result.workspace.path,
  ];
  if (result.session.title !== undefined) lines.push('- title: ' + result.session.title);
  if (result.session.promptQueued) lines.push('- seed prompt: queued as the first turn');
  else if (result.session.promptError !== undefined) lines.push('- seed prompt: failed (' + result.session.promptError + ')');
  else lines.push('- seed prompt: none');
  lines.push(...warningBlock(result.session.warnings));
  return lines.join('\n');
}

function formatDispatch(result) {
  const lines = [
    'Session dispatched.',
    '- session: ' + result.sessionId,
    '- path: ' + result.path,
    '- workspace: ' + result.workspace.id + ' (' + result.workspace.title + ')' + (result.workspace.created ? ', adopted for this dispatch' : ''),
  ];
  if (result.title !== undefined) lines.push('- title: ' + result.title);
  if (result.promptQueued) lines.push('- seed prompt: queued as the first turn');
  else if (result.promptError !== undefined) lines.push('- seed prompt: failed (' + result.promptError + ')');
  lines.push(
    '',
    'The Session answers with session_message, which arrives as a message from ' + result.sessionId + ' and starts a new turn by itself. Do not wait for it and do not poll session_status for it: end this turn now.' + (result.watching ? ' A watchdog also reports it if it stops without answering.' : ''),
  );
  lines.push(...warningBlock(result.warnings));
  return lines.join('\n');
}

function formatSessionMessage(result) {
  const lines = [
    'Message delivered.',
    '- from: ' + result.from,
    '- to: ' + result.target,
    '- delivery: ' + result.delivery,
    '- final: ' + (result.final ? 'yes' : 'no'),
  ];
  if (result.detailPath !== undefined) lines.push('- detail: ' + result.detailPath);
  return lines.join('\n');
}

function formatStatuses(result) {
  if (result.rows.length === 0) {
    return 'No open dispatches from ' + result.callerId + '.';
  }
  return [
    'Dispatches: ' + result.rows.length,
    ...result.rows.map((row) => {
      const parts = [row.sessionId, row.title ?? '(untitled)', statusLabel(row)];
      if (row.error !== undefined) {
        parts.push('error=' + row.error);
      } else {
        parts.push('running=' + (row.running === true ? 'yes' : 'no'));
        parts.push('pending=' + (row.pendingInput.length === 0 ? 'none' : row.pendingInput.join('+')));
        parts.push('queued=' + (row.queued ?? 0));
      }
      if (row.parentSessionId !== undefined) parts.push('parent=' + row.parentSessionId);
      parts.push('dispatched=' + (row.dispatchedAt ?? '?'));
      if (row.reportedAt !== undefined) parts.push('reported=' + row.reportedAt);
      if (row.timedOutAt !== undefined) parts.push('timed-out=' + row.timedOutAt);
      if (row.closedAt !== undefined) parts.push('closed=' + row.closedAt);
      parts.push(row.path ?? '?');
      return parts.join(' | ');
    }),
    '',
    'reported-idle means the answer already arrived and only the slot is left: release it with session_close, or close every such dispatch at once with reported_idle true. A child that reported and kept running shows reported-still-running.',
  ].join('\n');
}

function formatClose(result) {
  const sessions = result.sessions ?? [];
  if (sessions.length === 0) {
    return [result.note ?? 'Nothing was closed.', ...warningBlock(result.warnings)].join('\n');
  }
  const lines = [sessions.length === 1 ? 'Session closed.' : 'Sessions closed: ' + sessions.length];
  for (const session of sessions) {
    lines.push('- ' + [
      session.sessionId,
      session.cancelled ? 'cancelled' : 'was not running',
      session.archived ? 'archived' : 'not archived',
      session.closedAt,
    ].join(', '));
    if (session.reportCount > 0) {
      if (session.reportFile !== undefined) {
        lines.push('  ' + session.reportCount + ' report(s) were still waiting in the queue; they are saved at ' + session.reportFile);
      } else {
        for (const report of session.reports) {
          lines.push('  Report that had not been read yet (' + report.itemId + '):');
          lines.push(report.text.split('\n').map((line) => '    ' + line).join('\n'));
        }
      }
    }
  }
  lines.push(...warningBlock(result.warnings));
  return lines.join('\n');
}

function formatWorkspaceList(rows, config) {
  if (rows.length === 0) return 'No workspaces are registered.';
  return [
    'Workspaces: ' + rows.length,
    ...rows.map((row) => row.id + ' | ' + row.title + ' | ' + row.path + ' | sessions=' + row.sessions),
    '',
    'Config: ' + describeConfig(config),
  ].join('\n');
}

/** Shell text that exists only to wait. Ordinary long commands are not matched. */
const BLOCKING_TEXT = [
  /\bstart-sleep\b/i,
  /\bsleep\s+(?:\d|\$|"|')/i,
  /\bwait-job\b/i,
  /\bwait-process\b/i,
  /\bwait-event\b/i,
  /\bwhile\s*\(\s*(?:!?\s*\$true|1)\s*\)/i,
];

function argumentText(args) {
  const parts = [];
  for (const field of ['command', 'script', 'text', 'expression']) {
    const value = args?.[field];
    if (typeof value === 'string') parts.push(value);
  }
  return parts.join('\n');
}

function isBlockingCall(name, args) {
  if (name === 'job_output') return args?.wait === true || args?.wait === 'true';
  if (name === 'pwsh' || name === 'bash' || name === 'terminal_send' || name === 'terminal_open') {
    const text = argumentText(args);
    if (text.length === 0) return false;
    return BLOCKING_TEXT.some((pattern) => pattern.test(text));
  }
  return false;
}

const WAIT_DENIAL = 'this Session is waiting on a dispatch, and a dispatch answers by itself: the report arrives as a message and starts a new turn. Do not sleep, poll, or wait for it - end the turn now and the report wakes this Session.';

function statusDenial(limit) {
  return 'session_status was already called ' + limit + ' time(s) for the dispatch this Session is waiting on, and calling it again cannot make the answer arrive sooner. End the turn: the report starts a new turn by itself.';
}

/**
 * Deny the calls with which a waiting parent wastes its own turn.
 *
 * A dispatch has no waiting step: the report arrives as a message and starts a
 * turn. Anything that blocks instead - a sleep in a shell command, a job waited
 * on, a status poll after the report was already promised - only burns turns
 * and produces the polling loops this plugin exists to remove. The guard decides
 * per call:
 *
 * - only a Session with a dispatch that still owes an answer is affected, so a
 *   dispatched child (which cannot dispatch) and any idle Session are untouched;
 * - only explicitly blocking calls are denied, never ordinary long commands;
 * - session_status stays available for dispatch.statusPollLimit calls, because
 *   one look at a stuck child is legitimate.
 *
 * @returns the guard disposer, or undefined when the host has no guard hook.
 */
function registerWaitingGuard(ctx, config, ledger) {
  if (config.dispatch.preventWaiting !== true) return undefined;
  if (typeof ctx.tools?.guard !== 'function') return undefined;
  const limit = config.dispatch.statusPollLimit;
  const polls = new Map();
  try {
    return ctx.tools.guard((exec) => {
      try {
        const agent = exec?.agent;
        const callerId = agent?.session?.id;
        if (typeof callerId !== 'string' || callerId.length === 0) return undefined;
        // Only the Session's own top-level Agent waits on a dispatch; a
        // subagent it spawned is doing its own work and may legitimately
        // sleep or wait on a job.
        try {
          if (!ctx.agents.roots().includes(agent)) return undefined;
        } catch {
          return undefined;
        }
        if (ledger.openCount(callerId) === 0) {
          polls.delete(callerId);
          return undefined;
        }
        const name = String(exec?.name ?? '');
        if (name === 'session_dispatch') {
          // A new dispatch starts a new wait: the poll budget starts over.
          polls.delete(callerId);
          return undefined;
        }
        if (name === 'session_status') {
          // Only a poll of this Session's own dispatches counts. Looking at an
          // unrelated Session by id is not waiting for a report.
          const requested = Array.isArray(exec?.arguments?.session_ids)
            ? exec.arguments.session_ids.filter((id) => typeof id === 'string')
            : [];
          const own = requested.length === 0
            || requested.some((id) => ledger.parentOf(id) === callerId);
          if (!own) return undefined;
          const used = (polls.get(callerId) ?? 0) + 1;
          polls.set(callerId, used);
          return used > limit ? statusDenial(limit) : undefined;
        }
        if (isBlockingCall(name, exec?.arguments)) return WAIT_DENIAL;
        return undefined;
      } catch {
        return undefined;
      }
    });
  } catch {
    return undefined;
  }
}

/** Register the workspace provisioning tools and return one disposer for the group. */
export function registerTools(ctx, config) {
  const disposers = [];
  const ledger = createLedger(ctx);

  // The guard only matters while dispatch is on: without dispatch tools there is
  // no dispatch to wait for, and an always-on denial would be a trap.
  const guardDisposer = config.dispatch.enabled === true
    ? registerWaitingGuard(ctx, config, ledger)
    : undefined;
  if (guardDisposer !== undefined) disposers.push(guardDisposer);
  disposers.push(ctx.tools.register({
    name: 'workspace_create',
    description: 'Create or adopt a workspace for a directory. With create_directory true, create the directory and missing parents first, subject to this Session\'s sandbox policy. With create_session true, also create a blank Session in the workspace and optionally seed it with initial_prompt. Use when the user asks to set up a workspace or start work in a directory. Available to a top-level Agent only.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: {
          type: 'string',
          description: 'Directory for the workspace. Absolute, or relative to the calling Agent\'s working directory; ~ is expanded.',
        },
        title: {
          type: 'string',
          description: 'Workspace title used only when a new workspace is created; defaults to the directory name.',
        },
        create_directory: {
          type: 'boolean',
          description: 'Create the directory and missing parents when absent. Default false. Honors the Session sandbox policy.',
        },
        create_session: {
          type: 'boolean',
          description: 'Also create a blank Session in the workspace. Default false.',
        },
        session_title: {
          type: 'string',
          description: 'Title for the new Session; requires create_session. Defaults to the first line of initial_prompt.',
        },
        agent_preset: {
          type: 'string',
          description: 'Preset id for the new Session; requires create_session. Defaults to the deployment default.',
        },
        initial_prompt: {
          type: 'string',
          description: 'Task text seeded as the new Session\'s first turn. Requires create_session.',
        },
      },
      required: ['path'],
    },
    output: STRING_OUTPUT,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const agent = rootAgent(ctx, exec);
      const result = await provisionWorkspace(ctx, config, agent, args);
      return formatWorkspaceCreate(result);
    },
  }));

  disposers.push(ctx.tools.register({
    name: 'workspace_list',
    description: 'List registered workspaces with their ids, titles, paths, and session counts. Use it to find a workspace_id for workspace_session_create.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
    output: STRING_OUTPUT,
    isConcurrencySafe: () => true,
    async execute(_args, exec) {
      rootAgent(ctx, exec);
      return formatWorkspaceList(listWorkspaces(ctx), config);
    },
  }));

  disposers.push(ctx.tools.register({
    name: 'workspace_session_create',
    description: 'Create a blank Session in an existing workspace, addressed by workspace_id or path, and optionally seed it with initial_prompt. Available to a top-level Agent only.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        workspace_id: {
          type: 'string',
          description: 'Exact workspace id from workspace_list. Exclusive with path.',
        },
        path: {
          type: 'string',
          description: 'Directory of a registered workspace. Exclusive with workspace_id.',
        },
        session_title: {
          type: 'string',
          description: 'Title for the new Session; defaults to the first line of initial_prompt.',
        },
        agent_preset: {
          type: 'string',
          description: 'Preset id for the new Session; defaults to the deployment default.',
        },
        initial_prompt: {
          type: 'string',
          description: 'Task text seeded as the new Session\'s first turn.',
        },
      },
    },
    output: STRING_OUTPUT,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const agent = rootAgent(ctx, exec);
      const result = await provisionSession(ctx, config, agent, args);
      return formatSessionCreate(result);
    },
  }));

  if (config.dispatch.enabled) {
    disposers.push(ctx.tools.register({
      name: 'session_dispatch',
      description: 'Hand a task to a new independent Session running in another directory\'s workspace, so it picks up that project\'s own rules. It answers back with session_message, which arrives as a message from that Session and starts a new turn: do not wait for it, end this turn and the report comes to you. Dispatch is one layer only - a Session that was itself dispatched cannot call this. Use when the answer depends on another project\'s layout, rules, or credentials that this Session cannot see. Available to a top-level Agent only.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          task: {
            type: 'string',
            description: 'The task for the new Session, kept short: what to find or do, and what to hand back. It cannot see this conversation, so include the exact question and the answer shape you need. Do not paste large file contents or logs; point at paths instead.',
          },
          path: {
            type: 'string',
            description: 'Directory of the target project. Must already exist. Absolute, or relative to this Session\'s working directory; ~ is expanded. Exclusive with workspace_id.',
          },
          workspace_id: {
            type: 'string',
            description: 'Exact workspace id from workspace_list. Exclusive with path.',
          },
          title: {
            type: 'string',
            description: 'Title for the new Session; defaults to the first line of task, or to the existing workspace title when the directory is already registered.',
          },
          agent_preset: {
            type: 'string',
            description: 'Preset id for the new Session; defaults to the deployment default.',
          },
          register: {
            type: 'boolean',
            description: 'When path names an unregistered directory, adopt it as a workspace so the Session is visible in the workspace list. Defaults to the configured dispatch.registerWorkspace.',
          },
        },
        required: ['task'],
      },
      output: STRING_OUTPUT,
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const agent = dispatchingAgent(ctx, exec, ledger);
        return formatDispatch(await dispatchSession(ctx, config, agent, ledger, args, exec.signal));
      },
    }));

    disposers.push(ctx.tools.register({
      name: 'session_message',
      description: 'Send a message to another Session. A dispatched Session uses this to report its result to the Session that dispatched it; a dispatching Session uses it to follow up with more instructions. The message is wrapped in a session_report envelope that names the sender, so the receiver can tell it apart from its user. Delivery interrupts rather than queues: it reaches a running receiver at its next step and wakes an idle one immediately.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: {
            type: 'string',
            description: 'Message body, kept short: the conclusion plus the exact values the receiver needs, then a detail_path for anything longer. Do not restate your exploration, quote files, paste logs, or paste code. Capped by dispatch.maxReportChars (default 3000); an over-long message is rejected, so write the details to a file and pass its path instead.',
          },
          detail_path: {
            type: 'string',
            description: 'Absolute path of a document holding the long-form details, if you wrote one. It is recorded on the envelope as a detail attribute so the receiver can open it instead of asking you again.',
          },
          target: {
            type: 'string',
            description: 'Session id to deliver to. Omit it from inside a dispatched Session to answer whoever dispatched it; a dispatched Session may only answer that Session.',
          },
          final: {
            type: 'boolean',
            description: 'Mark this message as the final report of a dispatch. Default false reports progress only.',
          },
        },
        required: ['text'],
      },
      output: STRING_OUTPUT,
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const agent = rootAgent(ctx, exec);
        return formatSessionMessage(await sendSessionMessage(ctx, config, agent, ledger, args, exec.signal));
      },
    }));

    disposers.push(ctx.tools.register({
      name: 'session_status',
      description: 'List the Sessions this Session dispatched that are not closed yet, each tagged working / silent / reported-idle / reported-still-running / unreachable, with running state, pending input, and report times. Pass session_ids to inspect specific Sessions instead. Checking it once is enough: the report arrives by itself, and repeated polls are refused while a dispatch is still owed.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          session_ids: {
            type: 'array',
            items: { type: 'string' },
            description: 'Session ids to inspect. Omit to list every open dispatch from this Session.',
          },
        },
      },
      output: STRING_OUTPUT,
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const agent = rootAgent(ctx, exec);
        return formatStatuses(await sessionStatuses(ctx, config, agent, ledger, args, exec.signal));
      },
    }));

    disposers.push(ctx.tools.register({
      name: 'session_close',
      description: 'Cancel a Session\'s current turn, release its dispatch slot, and archive it out of the workspace list. Pass session_ids to close several at once, or reported_idle true to close every dispatch of this Session whose report already arrived and which is no longer running. Any report still sitting unread in the queue is returned instead of dropped. Works on Sessions that already died, so a failed dispatch can always be cleaned up.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          session_id: {
            type: 'string',
            description: 'Session id to close. Exclusive with session_ids and reported_idle.',
          },
          session_ids: {
            type: 'array',
            items: { type: 'string' },
            description: 'Session ids to close in one call. Exclusive with session_id and reported_idle.',
          },
          reported_idle: {
            type: 'boolean',
            description: 'Close every dispatch of this Session that reported and is not running. Default false. Exclusive with session_id and session_ids.',
          },
          archive: {
            type: 'boolean',
            description: 'Archive the Sessions so they leave the workspace session list while their logs stay on disk. Default true.',
          },
        },
      },
      output: STRING_OUTPUT,
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const agent = rootAgent(ctx, exec);
        return formatClose(await closeSession(ctx, config, agent, ledger, args, exec.signal));
      },
    }));
  }

  return () => {
    stopAllDispatchWatches('unloaded');
    while (disposers.length > 0) {
      const dispose = disposers.pop();
      try {
        dispose();
      } catch {
        /* unload must continue */
      }
    }
  };
}
