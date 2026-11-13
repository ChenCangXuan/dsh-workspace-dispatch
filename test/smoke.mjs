import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { resolveConfig } from '../lib/config.mjs';
import { buildReportEnvelope, buildSeedTask } from '../lib/protocol.mjs';
import {
  assertDispatchable,
  closeSession,
  dispatchSession,
  sendSessionMessage,
  sessionStatuses,
  statusLabel,
} from '../lib/dispatch.mjs';
import { registerTools } from '../lib/tools.mjs';
import { createLedger } from '../lib/ledger.mjs';
import { listWorkspaces, provisionSession, provisionWorkspace } from '../lib/provision.mjs';
import { runDispatchWatch, stopAllDispatchWatches } from '../lib/watch.mjs';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-workspace-dispatch-test-'));
process.env.DSH_HOME = path.join(tempRoot, 'dsh-home');
// Dispatch tests must not leave a detached watchdog behind; the watchdog has
// its own group that awaits it deterministically.
const config = resolveConfig({ dispatch: { watchSilentStop: false } });
const watchConfig = resolveConfig({});

function makeRegistry() {
  const byPath = new Map();
  const byId = new Map();
  const archived = new Set();
  return {
    byPath,
    byId,
    archived,
    async resolveByPath(target) {
      return byPath.get(target);
    },
    async create(target, title) {
      const existing = byPath.get(target);
      if (existing !== undefined) return existing;
      const workspace = {
        id: `ws-${byId.size + 1}`,
        title: title ?? path.basename(target),
        path: target,
        sessionIds: [],
      };
      byPath.set(target, workspace);
      byId.set(workspace.id, workspace);
      return workspace;
    },
    get(id) {
      return byId.get(id);
    },
    list() {
      return [...byId.values()];
    },
    async archiveSession(sessionId, options) {
      if (options?.stopActivity !== true) {
        throw new Error('unexpected archive without stopActivity');
      }
      archived.add(sessionId);
    },
  };
}

function makeController(registry) {
  const captured = { prompts: [], waits: [], cancels: [], renamed: [], removed: [], messages: [], alerts: [] };
  const states = new Map();
  // Reasons the next `wait` calls should report, in order. Empty means "idle".
  const waitReasons = [];
  let counter = 0;
  const controller = {
    async create(request) {
      assert.equal(typeof request.workspaceId, 'string');
      counter += 1;
      const sessionId = `session-${counter}`;
      const workspace = registry.get(request.workspaceId);
      workspace.sessionIds.push(sessionId);
      captured.sessionId = sessionId;
      captured.workspaceId = request.workspaceId;
      captured.agentPreset = request.agentPreset;
      return { sessionId, agentPreset: request.agentPreset ?? 'standard' };
    },
    async rename(request) {
      captured.renamed.push(request);
      return { title: request.title, seq: 1 };
    },
    async resolveAgent(sessionId) {
      if (sessionId === 'missing-session') {
        return { error: { code: 'session/not-found' } };
      }
      return {
        agent: {
          followup(message) {
            captured.message = message;
            captured.messages.push({ sessionId, message });
          },
          steer(message) {
            captured.message = message;
            captured.messages.push({ sessionId, message, steer: true });
          },
        },
      };
    },
    async prompt(request) {
      captured.prompts.push(request);
      return { accepted: true };
    },
    async updateQueue(request) {
      captured.removed.push(request);
      return { accepted: true };
    },
    async state(request) {
      return states.get(request.sessionId) ?? {
        cursor: 1,
        active: true,
        running: false,
        queue: [],
        pendingInput: [],
      };
    },
    async wait(request) {
      captured.waits.push(request);
      const next = waitReasons.shift();
      if (next === 'timeout') {
        const error = new Error('wait timed out');
        error.code = 'session/wait-timeout';
        throw error;
      }
      return {
        reason: next ?? 'idle',
        state: { cursor: 2, active: true, running: false, queue: [], pendingInput: [] },
        output: {
          records: [{
            type: 'event',
            event: {
              type: 'assistant/message',
              data: { message: { content: [{ type: 'text', text: 'REPORT-OK' }] } },
            },
          }],
          truncated: false,
        },
      };
    },
    async cancel(request) {
      captured.cancels.push(request);
      return { accepted: true };
    },
  };
  return { controller, captured, states, waitReasons };
}

/**
 * Minimal stand-in for the host tool service: register() keeps the tool,
 * guard() keeps the pipeline guard, and check() replays the host rule
 * (first guard that returns a string denies the call).
 */
function makeToolHost() {
  const guards = [];
  const registered = [];
  return {
    guards,
    registered,
    service: {
      register(tool) {
        registered.push(tool);
        return () => {};
      },
      guard(fn) {
        guards.push(fn);
        return () => {};
      },
    },
    check(exec) {
      for (const guard of guards) {
        const reason = guard(exec);
        if (reason !== undefined) return reason;
      }
      return undefined;
    },
    tool(name) {
      return registered.find((tool) => tool.name === name);
    },
  };
}

function makeCtx({ mode = 'danger-full-access', workspaceRoot = tempRoot, registry, controller, tools }) {
  return {
    workspaceRegistry: registry,
    sessionController: controller,
    ...(tools === undefined ? {} : { tools }),
    get(name) {
      if (name === 'sandboxPolicy') {
        return {
          resolve() {
            return { mode, workspaceRoot, additionalWritableRoots: [] };
          },
        };
      }
      if (name === 'workspaceRegistry') return registry;
      if (name === 'sessionController') return controller;
      if (name === 'workingDirectory') return { get: () => tempRoot };
      if (name === 'dshHomePath') return () => process.env.DSH_HOME;
      return undefined;
    },
  };
}

const agent = { session: { header: { cwd: tempRoot } } };

try {
  // 1. Missing directory under danger-full-access.
  {
    const registry = makeRegistry();
    const { controller } = makeController(registry);
    const ctx = makeCtx({ registry, controller });
    const target = path.join(tempRoot, 'new-workspace');
    const result = await provisionWorkspace(ctx, config, agent, {
      path: target,
      create_directory: true,
      title: 'New workspace',
    });
    assert.equal(fs.existsSync(target), true);
    assert.equal(result.directoryCreated, true);
    assert.equal(result.created, true);
    assert.equal(result.workspace.title, 'New workspace');
    assert.equal(result.session, undefined);
  }
  console.log('workspace create ok');

  // 2. Missing directory without create_directory.
  {
    const registry = makeRegistry();
    const { controller } = makeController(registry);
    const ctx = makeCtx({ registry, controller });
    const target = path.join(tempRoot, 'must-not-exist');
    await assert.rejects(
      () => provisionWorkspace(ctx, config, agent, { path: target }),
      /directory does not exist/,
    );
    assert.equal(fs.existsSync(target), false);
  }

  // 3. Read-only refuses directory creation.
  {
    const registry = makeRegistry();
    const { controller } = makeController(registry);
    const ctx = makeCtx({ registry, controller, mode: 'read-only' });
    const target = path.join(tempRoot, 'readonly-dir');
    await assert.rejects(
      () => provisionWorkspace(ctx, config, agent, { path: target, create_directory: true }),
      /read-only/,
    );
    assert.equal(fs.existsSync(target), false);
  }

  // 4. workspace-write inside and outside the root.
  {
    const registry = makeRegistry();
    const { controller } = makeController(registry);
    const inside = path.join(tempRoot, 'inside-root');
    const ctx = makeCtx({ registry, controller, mode: 'workspace-write', workspaceRoot: tempRoot });
    const result = await provisionWorkspace(ctx, config, agent, { path: inside, create_directory: true });
    assert.equal(result.directoryCreated, true);

    const outside = path.join(os.tmpdir(), `dsh-workspace-dispatch-outside-${Date.now()}`);
    await assert.rejects(
      () => provisionWorkspace(ctx, config, agent, { path: outside, create_directory: true }),
      /writable roots/,
    );
    assert.equal(fs.existsSync(outside), false);
  }
  console.log('directory policy ok');

  // 5. Existing directory is adopted, not recreated.
  {
    const registry = makeRegistry();
    const { controller } = makeController(registry);
    const existing = path.join(tempRoot, 'existing-workspace');
    fs.mkdirSync(existing, { recursive: true });
    const canonical = fs.realpathSync(existing);
    await registry.create(canonical, 'Existing');
    const ctx = makeCtx({ registry, controller });
    const result = await provisionWorkspace(ctx, config, agent, {
      path: existing,
      create_directory: false,
      title: 'Ignored title',
    });
    assert.equal(result.directoryCreated, false);
    assert.equal(result.created, false);
    assert.equal(result.workspace.title, 'Existing');
    assert.ok(result.warnings.some((warning) => warning.includes('title applies only')));
  }
  console.log('adopt ok');

  // 6. Session creation and seed prompt.
  {
    const registry = makeRegistry();
    const { controller, captured } = makeController(registry);
    const ctx = makeCtx({ registry, controller });
    const target = path.join(tempRoot, 'with-session');
    const result = await provisionWorkspace(ctx, config, agent, {
      path: target,
      create_directory: true,
      create_session: true,
      session_title: 'Seed session',
      agent_preset: 'standard',
      initial_prompt: 'Reply WORKSPACE-OK and stop.',
    });
    assert.equal(result.session.promptQueued, true);
    assert.equal(captured.workspaceId, result.workspace.id);
    assert.equal(captured.agentPreset, 'standard');
    assert.equal(captured.renamed.at(-1).title, 'Seed session');
    assert.equal(captured.message.source.kind, 'workspace-provision');
    assert.match(captured.message.content[0].text, /WORKSPACE-OK/);
  }
  console.log('session seed ok');

  // 7. Session creation in an existing workspace by id and by path.
  {
    const registry = makeRegistry();
    const { controller } = makeController(registry);
    const target = path.join(tempRoot, 'session-only');
    fs.mkdirSync(target, { recursive: true });
    const canonical = fs.realpathSync(target);
    const workspace = await registry.create(canonical, 'Session only');
    const ctx = makeCtx({ registry, controller });
    const byId = await provisionSession(ctx, config, agent, {
      workspace_id: workspace.id,
      initial_prompt: 'Do the seeded task.',
    });
    assert.equal(byId.session.promptQueued, true);
    const byPath = await provisionSession(ctx, config, agent, {
      path: canonical,
      session_title: 'By path',
    });
    assert.equal(byPath.session.title, 'By path');
    await assert.rejects(
      () => provisionSession(ctx, config, agent, {}),
      /exactly one of workspace_id or path/,
    );
    const rows = listWorkspaces(ctx);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].sessions, 2);
  }
  console.log('session create ok');

  // 8. Dispatch: path validation and exclusive arguments.
  {
    const registry = makeRegistry();
    const { controller } = makeController(registry);
    const ctx = makeCtx({ registry, controller });
    const ledger = createLedger(ctx);
    const parent = { session: { id: 'parent-a', header: { cwd: tempRoot } } };
    await assert.rejects(
      () => dispatchSession(ctx, config, parent, ledger, { task: 'x' }),
      /exactly one of workspace_id or path/,
    );
    await assert.rejects(
      () => dispatchSession(ctx, config, parent, ledger, { task: 'x', path: path.join(tempRoot, 'nope') }),
      /directory does not exist/,
    );
    const file = path.join(tempRoot, 'a-file.txt');
    fs.writeFileSync(file, 'x');
    await assert.rejects(
      () => dispatchSession(ctx, config, parent, ledger, { task: 'x', path: file }),
      /not a directory/,
    );
    await assert.rejects(
      () => dispatchSession(ctx, config, parent, ledger, { path: tempRoot }),
      /task must be a string|task is required/,
    );
  }
  console.log('dispatch validation ok');

  // 9. Dispatch: unregistered directory without register flag.
  {
    const registry = makeRegistry();
    const { controller } = makeController(registry);
    const ctx = makeCtx({ registry, controller });
    const relogged = createLedger(ctx);
    const parent = { session: { id: 'parent-b', header: { cwd: tempRoot } } };
    const target = path.join(tempRoot, 'unregistered');
    fs.mkdirSync(target, { recursive: true });
    await assert.rejects(
      () => dispatchSession(ctx, config, parent, relogged, { task: 'do it', path: target, register: false }),
      /pass register true or call workspace_create first/,
    );
  }
  console.log('dispatch register gate ok');

  // 10. Dispatch: full happy path, seed protocol, ledger, and reported/closed marks.
  {
    const registry = makeRegistry();
    const { controller, captured, states } = makeController(registry);
    const ctx = makeCtx({ registry, controller });
    const ledger = createLedger(ctx);
    const parent = { session: { id: 'parent-c', header: { cwd: tempRoot } } };
    const target = path.join(tempRoot, 'target-project');
    fs.mkdirSync(target, { recursive: true });
    const canonical = fs.realpathSync(target);
    const result = await dispatchSession(ctx, config, parent, ledger, {
      task: 'Find the proxy URL and API key.',
      path: target,
      title: 'Lookup',
    });
    assert.equal(result.promptQueued, true);
    assert.equal(result.path, canonical);
    assert.equal(result.workspace.created, true);
    assert.equal(result.title, 'Lookup');
    const prompt = captured.prompts.at(-1);
    assert.equal(prompt.mode, 'queue');
    assert.match(prompt.content[0].text, /<session_task>/);
    assert.match(prompt.content[0].text, /parent-c/);
    assert.match(prompt.content[0].text, /session_message/);
    assert.equal(ledger.parentOf(result.sessionId), 'parent-c');
    assert.equal(ledger.openCount('parent-c'), 1);

    const reply = await sendSessionMessage(ctx, config, { session: { id: result.sessionId } }, ledger, {
      text: 'URL: http://x, key: y',
      final: true,
    });
    assert.equal(reply.target, 'parent-c');
    assert.equal(reply.delivery, 'followup');
    // A report is delivered as an agent message, not as a user prompt: the
    // parent must be able to tell a peer apart from the human.
    const report = captured.messages.at(-1);
    assert.equal(report.sessionId, 'parent-c');
    assert.equal(report.message.source.kind, 'agent-message');
    assert.equal(report.message.source.senderSessionId, result.sessionId);
    assert.match(report.message.content[0].text, /<session_report/);
    assert.match(report.message.content[0].text, /final="true"/);
    assert.equal(ledger.entry(result.sessionId).reportedAt !== undefined, true);

    const statuses = await sessionStatuses(ctx, config, parent, ledger, {});
    assert.equal(statuses.rows.length, 1);
    assert.equal(statuses.rows[0].running, false);
    assert.equal(statusLabel(statuses.rows[0]), 'reported-idle');

    // A queued report from this child is dropped when the child is closed;
    // an unrelated queued message survives.
    states.set('parent-c', {
      cursor: 5,
      active: true,
      running: false,
      queue: [
        { id: 'msg-report', placement: 'queued', content: [{ type: 'text', text: `<session_report from="${result.sessionId}" final="false">x</session_report>` }] },
        { id: 'msg-human', placement: 'queued', content: [{ type: 'text', text: 'a real question' }] },
      ],
      pendingInput: [],
    });

    const closed = await closeSession(ctx, config, parent, ledger, { session_id: result.sessionId });
    const closedOne = closed.sessions[0];
    assert.equal(closedOne.sessionId, result.sessionId);
    assert.equal(closedOne.cancelled, true);
    assert.equal(closedOne.archived, true);
    // The unread report is handed back instead of being dropped.
    assert.equal(closedOne.reportCount, 1);
    assert.match(closedOne.reports[0].text, /<session_report/);
    assert.equal(captured.removed.at(-1).itemId, 'msg-report');
    assert.equal(captured.removed.at(-1).action.kind, 'remove');
    assert.equal(ledger.openCount('parent-c'), 0);
    const selfClose = await closeSession(ctx, config, parent, ledger, { session_id: parent.session.id });
    assert.equal(selfClose.sessions.length, 0);
    assert.ok(selfClose.warnings.some((warning) => warning.includes('cannot close itself')));
  }
  console.log('dispatch happy path ok');

  // 11. Dispatch quota, task length, and a dead target.
  {
    const registry = makeRegistry();
    const { controller } = makeController(registry);
    const ctx = makeCtx({ registry, controller });
    const ledger = createLedger(ctx);
    const parent = { session: { id: 'parent-d', header: { cwd: tempRoot } } };
    const target = path.join(tempRoot, 'quota-project');
    fs.mkdirSync(target, { recursive: true });
    const tight = resolveConfig({ dispatch: { maxDispatchedPerParent: 1 } });
    const first = await dispatchSession(ctx, tight, parent, ledger, { task: 'one', path: target });
    await assert.rejects(
      () => dispatchSession(ctx, tight, parent, ledger, { task: 'two', path: target }),
      /dispatches in flight; the maximum is 1/,
    );
    await closeSession(ctx, tight, parent, ledger, { session_id: first.sessionId });
    const again = await dispatchSession(ctx, tight, parent, ledger, { task: 'three', path: target });
    assert.equal(ledger.openCount('parent-d'), 1);
    await closeSession(ctx, tight, parent, ledger, { session_id: again.sessionId });

    await assert.rejects(
      () => dispatchSession(ctx, resolveConfig({ dispatch: { maxTaskChars: 1000 } }), parent, ledger, { task: 'x'.repeat(1001), path: target }),
      /the maximum is 1000/,
    );

    // Reports are capped too: an over-long reply is refused, never truncated.
    const tightReport = resolveConfig({ dispatch: { maxReportChars: 200 } });
    await assert.rejects(
      () => sendSessionMessage(ctx, tightReport, parent, ledger, { target: 'someone', text: 'x'.repeat(201) }),
      /text is 201 characters; the maximum is 200/,
    );

    const missing = await closeSession(ctx, config, parent, ledger, { session_id: 'never-started' });
    assert.equal(missing.sessions[0].archived, true);
    assert.ok(missing.warnings.some((warning) => warning.includes('did not dispatch')));

    // A dead target is reported as a delivery failure, not silently accepted.
    await assert.rejects(
      () => sendSessionMessage(ctx, config, parent, ledger, { target: 'missing-session', text: 'hi' }),
      /message was not delivered to missing-session: session\/not-found/,
    );
    await assert.rejects(
      () => sendSessionMessage(ctx, config, parent, ledger, { text: 'hi' }),
      /target is required/,
    );
    await assert.rejects(
      () => sendSessionMessage(ctx, config, parent, ledger, { target: parent.session.id, text: 'hi' }),
      /cannot send a message to itself/,
    );
  }
  console.log('dispatch quota ok');

  // 12. Report envelope and seed task rendering.
  {
    const seed = buildSeedTask({ parentSessionId: 'p1', task: 'T', path: 'C:\\p', limit: 2_500 });
    assert.match(seed, /^<session_task>/);
    assert.match(seed, /Parent session: p1/);
    assert.match(seed, /Result: </);
    assert.match(seed, /Details: </);
    assert.match(seed, /under 2500 characters/);
    assert.match(seed, /cannot dispatch another Session/);
    assert.equal(seed.includes('{parent}'), false);
    assert.equal(seed.includes('{limit}'), false);

    const envelope = buildReportEnvelope({ childSessionId: 'c1', childTitle: 'A "quoted" title', final: false, text: 'body' });
    assert.match(envelope, /^<session_report from="c1"/);
    assert.match(envelope, /final="false"/);
    assert.match(envelope, /body/);
    assert.equal(envelope.includes('"quoted"'), false);
    assert.equal(envelope.includes('detail='), false);

    const detailed = buildReportEnvelope({
      childSessionId: 'c2',
      final: true,
      text: 'Result: ok',
      detailPath: 'D:\\Tasks\\note.md',
    });
    assert.ok(detailed.includes('detail="D:\\Tasks\\note.md"'));
  }
  console.log('protocol ok');

  // 13. Watchdog: a normal final report suppresses the alert, a silent stop and
  // a child blocked on input each raise exactly one alert on the parent.
  {
    const registry = makeRegistry();
    const { controller, captured, waitReasons } = makeController(registry);
    const ctx = makeCtx({ registry, controller });
    const ledger = createLedger(ctx);
    const parent = { session: { id: 'parent-w', header: { cwd: tempRoot } } };
    const target = path.join(tempRoot, 'watch-project');
    fs.mkdirSync(target, { recursive: true });

    // (a) The child reports final=true before the watchdog sees it stop.
    const reported = await dispatchSession(ctx, config, parent, ledger, { task: 'report', path: target });
    await sendSessionMessage(ctx, config, { session: { id: reported.sessionId } }, ledger, { text: 'done', final: true });
    await runDispatchWatch(ctx, watchConfig, ledger, {
      parentSessionId: 'parent-w',
      childSessionId: reported.sessionId,
      childTitle: reported.title,
    }, new AbortController().signal, { pollMs: 1 });
    assert.equal(captured.messages.filter((item) => String(item.message.content[0].text).includes('<session_alert')).length, 0);

    // (b) The child goes idle without ever reporting.
    const silent = await dispatchSession(ctx, config, parent, ledger, { task: 'silent', path: target });
    waitReasons.push('idle');
    await runDispatchWatch(ctx, watchConfig, ledger, {
      parentSessionId: 'parent-w',
      childSessionId: silent.sessionId,
      childTitle: silent.title,
    }, new AbortController().signal, { pollMs: 1 });
    const stopped = captured.messages.at(-1);
    assert.equal(stopped.sessionId, 'parent-w');
    assert.equal(stopped.message.source.kind, 'agent-message');
    assert.equal(stopped.message.source.senderSessionId, silent.sessionId);
    assert.match(stopped.message.content[0].text, /<session_alert/);
    assert.match(stopped.message.content[0].text, /state="stopped-without-report"/);
    assert.match(stopped.message.content[0].text, /reported="no"/);
    assert.match(stopped.message.content[0].text, /REPORT-OK/);

    // (c) The child blocks on an approval prompt.
    const blocked = await dispatchSession(ctx, config, parent, ledger, { task: 'blocked', path: target });
    waitReasons.push('input-required');
    await runDispatchWatch(ctx, watchConfig, ledger, {
      parentSessionId: 'parent-w',
      childSessionId: blocked.sessionId,
      childTitle: blocked.title,
    }, new AbortController().signal, { pollMs: 1 });
    const waiting = captured.messages.at(-1);
    assert.equal(waiting.sessionId, 'parent-w');
    assert.match(waiting.message.content[0].text, /state="waiting-for-input"/);

    // (d) A closed child is not watched at all.
    const closedChild = await dispatchSession(ctx, config, parent, ledger, { task: 'closed', path: target });
    await closeSession(ctx, config, parent, ledger, { session_id: closedChild.sessionId });
    const before = captured.messages.length;
    await runDispatchWatch(ctx, watchConfig, ledger, {
      parentSessionId: 'parent-w',
      childSessionId: closedChild.sessionId,
      childTitle: closedChild.title,
    }, new AbortController().signal, { pollMs: 1 });
    assert.equal(captured.messages.length, before);

    // (e) The watcher stops polling once the dispatch is marked reported.
    const late = await dispatchSession(ctx, config, parent, ledger, { task: 'late', path: target });
    waitReasons.push('timeout', 'timeout');
    const latePromise = runDispatchWatch(ctx, watchConfig, ledger, {
      parentSessionId: 'parent-w',
      childSessionId: late.sessionId,
      childTitle: late.title,
    }, new AbortController().signal, { pollMs: 1 });
    ledger.markReported(late.sessionId);
    await latePromise;
    const after = captured.messages.length;
    await runDispatchWatch(ctx, watchConfig, ledger, {
      parentSessionId: 'parent-w',
      childSessionId: late.sessionId,
      childTitle: late.title,
    }, new AbortController().signal, { pollMs: 1 });
    assert.equal(captured.messages.length, after);

    stopAllDispatchWatches('test');
  }
  console.log('dispatch watchdog ok');

  // 14. Dispatch is one layer only, at the session layer and at the tool layer.
  {
    const registry = makeRegistry();
    const { controller } = makeController(registry);
    const ctx = makeCtx({ registry, controller });
    const ledger = createLedger(ctx);
    const parent = { session: { id: 'parent-layer', header: { cwd: tempRoot } } };
    const target = path.join(tempRoot, 'layer-project');
    fs.mkdirSync(target, { recursive: true });
    const first = await dispatchSession(ctx, config, parent, ledger, { task: 'top', path: target });
    const child = { session: { id: first.sessionId, header: { cwd: target } } };
    await assert.rejects(
      () => dispatchSession(ctx, config, child, ledger, { task: 'nested', path: target }),
      /dispatch is one layer only/,
    );
    assert.throws(() => assertDispatchable(ledger, first.sessionId), /one layer only/);
    assert.equal(assertDispatchable(ledger, 'parent-layer'), undefined);

    // The tool layer refuses before any Session is created.
    const host = makeToolHost();
    const toolCtx = makeCtx({ registry, controller, tools: host.service });
    toolCtx.agents = { roots: () => [parent, child] };
    const dispose = registerTools(toolCtx, config);
    const dispatchTool = host.tool('session_dispatch');
    assert.ok(dispatchTool !== undefined);
    await assert.rejects(
      () => dispatchTool.execute({ task: 'nested', path: target }, { agent: child }),
      /dispatch is one layer only/,
    );
    dispose();
  }
  console.log('one-layer gate ok');

  // 15. A reported dispatch stops holding a slot, unless it is still running.
  {
    const registry = makeRegistry();
    const { controller, states } = makeController(registry);
    const ctx = makeCtx({ registry, controller });
    const ledger = createLedger(ctx);
    const parent = { session: { id: 'parent-slot', header: { cwd: tempRoot } } };
    const target = path.join(tempRoot, 'slot-project');
    fs.mkdirSync(target, { recursive: true });
    const one = resolveConfig({ dispatch: { maxDispatchedPerParent: 1 } });
    const first = await dispatchSession(ctx, one, parent, ledger, { task: 'first', path: target });
    await sendSessionMessage(ctx, one, { session: { id: first.sessionId } }, ledger, { text: 'done', final: true });
    assert.equal(ledger.openCount('parent-slot'), 0);
    assert.equal(ledger.reportedForParent('parent-slot').length, 1);
    // Reported and idle: the slot is free, so the next dispatch is allowed
    // while the old entry is still open bookkeeping.
    const second = await dispatchSession(ctx, one, parent, ledger, { task: 'second', path: target });
    assert.equal(second.sessionId !== first.sessionId, true);

    // Reported but still running: it does hold the slot back.
    await sendSessionMessage(ctx, one, { session: { id: second.sessionId } }, ledger, { text: 'done', final: true });
    states.set(second.sessionId, { cursor: 1, active: true, running: true, queue: [], pendingInput: [] });
    await assert.rejects(
      () => dispatchSession(ctx, one, parent, ledger, { task: 'third', path: target }),
      /dispatches in flight; the maximum is 1/,
    );
    states.set(second.sessionId, { cursor: 1, active: true, running: false, queue: [], pendingInput: [] });
  }
  console.log('reported slot release ok');

  // 16. A dispatched Session answers only its dispatcher, and delivery steers a
  // running receiver instead of queueing behind its turn.
  {
    const registry = makeRegistry();
    const { controller, states, captured } = makeController(registry);
    const ctx = makeCtx({ registry, controller });
    const ledger = createLedger(ctx);
    const parent = { session: { id: 'parent-narrow', header: { cwd: tempRoot } } };
    const target = path.join(tempRoot, 'narrow-project');
    fs.mkdirSync(target, { recursive: true });
    const first = await dispatchSession(ctx, config, parent, ledger, { task: 'report me', path: target });
    const child = { session: { id: first.sessionId } };
    await assert.rejects(
      () => sendSessionMessage(ctx, config, child, ledger, { target: 'somebody-else', text: 'hi' }),
      /may only answer the Session that dispatched it/,
    );
    // Progress reports are steered into a busy parent and never queued.
    states.set('parent-narrow', { cursor: 3, active: true, running: true, queue: [], pendingInput: [] });
    const progress = await sendSessionMessage(ctx, config, child, ledger, { text: 'halfway' });
    assert.equal(progress.delivery, 'steered');
    assert.equal(captured.messages.at(-1).steer, true);
    states.set('parent-narrow', { cursor: 3, active: true, running: false, queue: [], pendingInput: [] });
    const idleReport = await sendSessionMessage(ctx, config, child, ledger, { text: 'done', final: true });
    assert.equal(idleReport.delivery, 'followup');
  }
  console.log('report delivery ok');

  // 17. The wait guard denies sleeps, blocking jobs, and surplus status polls
  // only while a dispatch still owes an answer.
  {
    const registry = makeRegistry();
    const { controller } = makeController(registry);
    const host = makeToolHost();
    const ctx = makeCtx({ registry, controller, tools: host.service });
    const parent = { session: { id: 'parent-guard', header: { cwd: tempRoot } } };
    ctx.agents = { roots: () => [parent] };
    const target = path.join(tempRoot, 'guard-project');
    fs.mkdirSync(target, { recursive: true });
    const dispose = registerTools(ctx, config);
    const exec = (name, args) => ({ name, arguments: args, agent: parent });

    // Nothing is owed yet, so nothing is denied.
    assert.equal(host.check(exec('pwsh', { command: 'Start-Sleep -Seconds 30' })), undefined);
    await host.tool('session_dispatch').execute({ task: 'sleep on it', path: target }, { agent: parent });

    assert.match(
      host.check(exec('pwsh', { command: 'Start-Sleep -Seconds 30' })) ?? '',
      /Do not sleep, poll, or wait/,
    );
    assert.match(host.check(exec('bash', { command: 'sleep 30' })) ?? '', /Do not sleep/);
    assert.match(host.check(exec('pwsh', { command: 'Wait-Job -Id 3' })) ?? '', /Do not sleep/);
    assert.match(host.check(exec('job_output', { job_id: 'j1', wait: true })) ?? '', /Do not sleep/);
    // Ordinary commands are untouched.
    assert.equal(host.check(exec('pwsh', { command: 'npm test' })), undefined);
    assert.equal(host.check(exec('job_output', { job_id: 'j1', wait: false })), undefined);
    // A subagent of the waiting Session is doing its own work and may wait.
    const subagent = { session: { id: 'parent-guard' } };
    assert.equal(host.check({ name: 'pwsh', arguments: { command: 'Start-Sleep -Seconds 30' }, agent: subagent }), undefined);
    // Looking at a Session this one did not dispatch is not waiting for a report.
    assert.equal(host.check(exec('session_status', { session_ids: ['unrelated-session'] })), undefined);
    // Two status looks are allowed, the third is refused.
    assert.equal(host.check(exec('session_status', {})), undefined);
    assert.equal(host.check(exec('session_status', {})), undefined);
    assert.match(host.check(exec('session_status', {})) ?? '', /already called 2 time/);
    // A new dispatch restarts the poll budget (the guard sees the call first).
    assert.equal(host.check(exec('session_dispatch', { task: 'again', path: target })), undefined);
    assert.equal(host.check(exec('session_status', {})), undefined);
    await host.tool('session_dispatch').execute({ task: 'again', path: target }, { agent: parent });
    // Closing the dispatches releases the guard completely.
    const open = await host.tool('session_status').execute({}, { agent: parent });
    assert.match(open, /parent=parent-guard/);
    const pendingIds = [...open.matchAll(/^(session-\d+)/gm)].map((match) => match[1]);
    assert.equal(pendingIds.length, 2);
    await host.tool('session_close').execute({ session_ids: pendingIds }, { agent: parent });
    assert.equal(host.check(exec('pwsh', { command: 'Start-Sleep -Seconds 30' })), undefined);
    dispose();
  }
  console.log('wait guard ok');

  // 18. reported_idle closes every answered dispatch in one call and leaves the
  // ones still working alone.
  {
    const registry = makeRegistry();
    const { controller } = makeController(registry);
    const ctx = makeCtx({ registry, controller });
    const ledger = createLedger(ctx);
    const parent = { session: { id: 'parent-batch', header: { cwd: tempRoot } } };
    const target = path.join(tempRoot, 'batch-project');
    fs.mkdirSync(target, { recursive: true });
    const a = await dispatchSession(ctx, config, parent, ledger, { task: 'a', path: target });
    const b = await dispatchSession(ctx, config, parent, ledger, { task: 'b', path: target });
    const c = await dispatchSession(ctx, config, parent, ledger, { task: 'c', path: target });
    await sendSessionMessage(ctx, config, { session: { id: a.sessionId } }, ledger, { text: 'A done', final: true });
    await sendSessionMessage(ctx, config, { session: { id: b.sessionId } }, ledger, { text: 'B done', final: true });

    const empty = await closeSession(ctx, config, { session: { id: 'parent-nobody' } }, ledger, { reported_idle: true });
    assert.equal(empty.sessions.length, 0);
    assert.match(empty.note, /no dispatch of this Session reported/);

    const batch = await closeSession(ctx, config, parent, ledger, { reported_idle: true });
    assert.equal(batch.sessions.length, 2);
    assert.deepEqual(batch.sessions.map((item) => item.sessionId).sort(), [a.sessionId, b.sessionId].sort());
    // Reported and idle means there is nothing left to cancel.
    assert.equal(batch.sessions.every((item) => item.cancelled === false), true);
    assert.equal(batch.sessions.every((item) => item.archived === true), true);
    assert.equal(ledger.pendingForParent('parent-batch').length, 1);
    assert.equal(ledger.pendingForParent('parent-batch')[0].childSessionId, c.sessionId);

    const both = await closeSession(ctx, config, parent, ledger, { session_ids: [c.sessionId, c.sessionId] });
    assert.equal(both.sessions.length, 1);
    assert.equal(ledger.openCount('parent-batch'), 0);
    await assert.rejects(
      () => closeSession(ctx, config, parent, ledger, { session_id: a.sessionId, session_ids: [b.sessionId] }),
      /mutually exclusive/,
    );
    await assert.rejects(
      () => closeSession(ctx, config, parent, ledger, { reported_idle: true, session_id: a.sessionId }),
      /do not combine it/,
    );
  }
  console.log('batch close ok');

  // 19. watchTimeoutAction interrupt cancels the child, records timedOutAt, and
  // tells the parent it was interrupted instead of merely still running.
  {
    const registry = makeRegistry();
    const { controller, captured } = makeController(registry);
    const ctx = makeCtx({ registry, controller });
    const ledger = createLedger(ctx);
    const parent = { session: { id: 'parent-timeout', header: { cwd: tempRoot } } };
    const target = path.join(tempRoot, 'timeout-project');
    fs.mkdirSync(target, { recursive: true });
    const child = await dispatchSession(ctx, config, parent, ledger, { task: 'slow', path: target });
    // A deadline that has already passed, so the first loop iteration decides.
    const tiny = { dispatch: { watchSilentStop: true, watchMaxSeconds: -1, watchTimeoutAction: 'interrupt' } };
    await runDispatchWatch(ctx, tiny, ledger, {
      parentSessionId: 'parent-timeout',
      childSessionId: child.sessionId,
      childTitle: child.title,
    }, new AbortController().signal, { pollMs: 1 });
    assert.equal(captured.cancels.some((item) => item.sessionId === child.sessionId), true);
    assert.equal(typeof ledger.entry(child.sessionId).timedOutAt, 'string');
    const alert = captured.messages.at(-1);
    assert.match(alert.message.content[0].text, /state="interrupted"/);

    // The same deadline with the default action only alerts.
    const quiet = await dispatchSession(ctx, config, parent, ledger, { task: 'slow too', path: target });
    await runDispatchWatch(ctx, { dispatch: { watchSilentStop: true, watchMaxSeconds: -1, watchTimeoutAction: 'alert' } }, ledger, {
      parentSessionId: 'parent-timeout',
      childSessionId: quiet.sessionId,
      childTitle: quiet.title,
    }, new AbortController().signal, { pollMs: 1 });
    assert.equal(captured.cancels.some((item) => item.sessionId === quiet.sessionId), false);
    assert.match(captured.messages.at(-1).message.content[0].text, /state="still-running"/);
  }
  console.log('watchdog timeout action ok');

  // 20. A dispatch that fell out of the tail window still knows its parent: the
  // one-layer rule reads the whole ledger, not just the last 4000 lines.
  {
    const home = path.join(tempRoot, 'dsh-home-old');
    const ctx = makeCtx({
      registry: makeRegistry(),
      controller: makeController(makeRegistry()).controller,
    });
    const file = path.join(home, 'workspace', 'dispatch-ledger.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const lines = [JSON.stringify({
      parentSessionId: 'ancient-parent',
      childSessionId: 'ancient-child',
      childTitle: 'old',
      path: tempRoot,
      dispatchedAt: '2026-01-01T00:00:00.000Z',
    })];
    for (let index = 0; index < 4200; index += 1) {
      lines.push(JSON.stringify({
        parentSessionId: 'filler-parent',
        childSessionId: 'filler-' + index,
        path: tempRoot,
        dispatchedAt: '2026-01-02T00:00:00.000Z',
      }));
    }
    fs.writeFileSync(file, lines.join('\n') + '\n', { encoding: 'utf8' });
    const oldCtx = {
      ...ctx,
      get(name) {
        if (name === 'dshHomePath') return () => home;
        return ctx.get(name);
      },
    };
    const oldLedger = createLedger(oldCtx);
    assert.equal(oldLedger.parentOf('ancient-child'), 'ancient-parent');
    assert.equal(oldLedger.entry('ancient-child'), undefined);
    assert.throws(() => assertDispatchable(oldLedger, 'ancient-child'), /dispatch is one layer only/);
  }
  console.log('old ledger row still known');
  console.log('ALL OK');
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
