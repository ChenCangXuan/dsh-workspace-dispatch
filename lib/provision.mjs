import fs from 'node:fs';
import path from 'node:path';
import {
  callingCwd,
  expandPath,
  log,
  oneLine,
  service,
  userNotice,
} from './util.mjs';

function normalizeTitle(value, config, label) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new Error(`${label} must be a string`);
  const title = value.replace(/[\r\n]+/g, ' ').trim();
  if (title.length === 0) return undefined;
  if (title.length > config.maxTitleChars) {
    throw new Error(`${label} is ${title.length} characters; the maximum is ${config.maxTitleChars}`);
  }
  return title;
}

function normalizePrompt(value, config) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new Error('initial_prompt must be a string');
  const prompt = value.trim();
  if (prompt.length === 0) return undefined;
  if (prompt.length > config.maxPromptChars) {
    throw new Error(`initial_prompt is ${prompt.length} characters; the maximum is ${config.maxPromptChars}`);
  }
  return prompt;
}

function canonicalProspective(target) {
  let current = path.resolve(target);
  const missing = [];
  for (;;) {
    try {
      const real = fs.realpathSync(current);
      return path.join(real, ...missing.reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(target);
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

function within(root, target) {
  if (process.platform === 'win32') {
    const rel = path.relative(root.toLowerCase(), target.toLowerCase());
    return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
  }
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

function writableRoots(policy) {
  return [policy.workspaceRoot, ...(policy.additionalWritableRoots ?? [])]
    .filter((root) => typeof root === 'string' && root.length > 0)
    .map((root) => canonicalProspective(root));
}

function assertDirectoryCreationAllowed(ctx, agent, target) {
  const sandboxPolicy = service(ctx, 'sandboxPolicy');
  if (sandboxPolicy === undefined) {
    throw new Error('directory creation requires the sandboxPolicy service in this deployment');
  }
  const policy = sandboxPolicy.resolve({ session: agent.session });
  if (policy.mode === 'read-only') {
    throw new Error(`the Session is read-only; cannot create directory ${target}`);
  }
  if (policy.mode === 'workspace-write') {
    const prospective = canonicalProspective(target);
    const roots = writableRoots(policy);
    if (!roots.some((root) => within(root, prospective))) {
      throw new Error(`directory creation is outside this Session's writable roots: ${target}`);
    }
  }
  return policy;
}

function ensureDirectory(ctx, agent, target, config, allowCreate) {
  let info;
  try {
    info = fs.statSync(target);
  } catch {
    info = undefined;
  }
  if (info !== undefined) {
    if (!info.isDirectory()) throw new Error(`path exists but is not a directory: ${target}`);
    return false;
  }
  if (!allowCreate) {
    throw new Error(`directory does not exist: ${target}; pass create_directory true to create it`);
  }
  if (!config.directoryCreation) {
    throw new Error('directory creation is disabled by config; create the directory first or enable directoryCreation');
  }
  const policy = assertDirectoryCreationAllowed(ctx, agent, target);
  fs.mkdirSync(target, { recursive: true });
  const canonical = fs.realpathSync(target);
  const after = fs.statSync(canonical);
  if (!after.isDirectory()) throw new Error(`path is not a directory after creation: ${canonical}`);
  if (policy.mode === 'workspace-write') {
    const roots = writableRoots(policy);
    if (!roots.some((root) => within(root, canonical))) {
      throw new Error(`created directory resolves outside this Session's writable roots: ${canonical}`);
    }
  }
  return true;
}

function deriveTitle(prompt) {
  if (prompt === undefined) return undefined;
  const first = prompt.split(/\r?\n/).map((line) => line.trim()).find((line) => line.length > 0);
  return first === undefined ? undefined : oneLine(first, 60);
}

function buildSeedNotice(prompt, workspace) {
  const text = `<workspace_task>
This Session was created by the workspace plugin in workspace "${workspace.title}" (${workspace.path}).
The requesting agent seeded this task:
${prompt}

Start by reading the workspace rules and relevant files, then do the work. Do not ask for confirmation unless a decision is genuinely missing.
</workspace_task>`;
  return userNotice(text, `seed task in ${oneLine(workspace.title, 80)}`);
}

async function createWorkspaceSession(ctx, workspace, options) {
  const created = await ctx.sessionController.create({
    workspaceId: workspace.id,
    ...options.agentPreset === undefined ? {} : { agentPreset: options.agentPreset },
  });
  const sessionId = created.sessionId;
  const title = options.sessionTitle ?? deriveTitle(options.prompt);
  const warnings = [];
  let renamed = false;
  if (title !== undefined) {
    try {
      await ctx.sessionController.rename({ sessionId, title });
      renamed = true;
    } catch (error) {
      warnings.push(`Session was created but not renamed: ${String(error?.message ?? error)}`);
    }
  }
  let promptQueued = false;
  let promptError;
  if (options.prompt !== undefined) {
    try {
      const resolved = await ctx.sessionController.resolveAgent(sessionId);
      if (resolved !== null && typeof resolved === 'object' && 'error' in resolved) {
        throw new Error(`Session activation failed: ${resolved.error?.code ?? 'unknown'}`);
      }
      const agent = resolved?.agent;
      if (agent === undefined) throw new Error('the new Session has no live Agent');
      agent.followup(buildSeedNotice(options.prompt, workspace));
      promptQueued = true;
    } catch (error) {
      promptError = String(error?.message ?? error);
      warnings.push(`Session was created but the seed prompt was not queued: ${promptError}`);
    }
  }
  return {
    sessionId,
    agentPreset: created.agentPreset,
    title,
    renamed,
    promptQueued,
    promptError,
    warnings,
  };
}

/**
 * Create or adopt a workspace and optionally a Session in it.
 * @returns workspace identity, creation flags, and an optional session result.
 */
export async function provisionWorkspace(ctx, config, agent, args) {
  const input = args ?? {};
  const pathInput = typeof input.path === 'string' ? input.path : '';
  if (pathInput.trim().length === 0) throw new Error('path is required');
  const createDirectory = input.create_directory === true;
  const createSession = input.create_session === true;
  const title = normalizeTitle(input.title, config, 'title');
  const sessionTitle = normalizeTitle(input.session_title, config, 'session_title');
  const agentPreset = typeof input.agent_preset === 'string' && input.agent_preset.trim().length > 0
    ? input.agent_preset.trim()
    : undefined;
  const prompt = normalizePrompt(input.initial_prompt, config);
  if (!createSession && (prompt !== undefined || sessionTitle !== undefined || agentPreset !== undefined)) {
    throw new Error('session_title, agent_preset, and initial_prompt require create_session true');
  }

  const cwd = callingCwd(ctx, agent);
  const target = expandPath(pathInput, cwd);
  const directoryCreated = ensureDirectory(ctx, agent, target, config, createDirectory);
  const canonical = fs.realpathSync(target);
  const existing = await ctx.workspaceRegistry.resolveByPath(canonical).catch(() => undefined);
  const workspace = await ctx.workspaceRegistry.create(canonical, title);
  const created = existing === undefined;
  const warnings = [];
  if (!created && title !== undefined && workspace.title !== title) {
    warnings.push(`workspace already existed with title "${workspace.title}"; title applies only to a new workspace`);
  }

  let session;
  let sessionError;
  if (createSession) {
    try {
      session = await createWorkspaceSession(ctx, workspace, {
        agentPreset,
        sessionTitle,
        prompt,
      });
      warnings.push(...session.warnings);
    } catch (error) {
      sessionError = String(error?.message ?? error);
    }
  }

  log(ctx, 'info', `workspace ${workspace.id} ${created ? 'created' : 'adopted'} at ${workspace.path}${session === undefined ? '' : ` with session ${session.sessionId}`}`);
  return {
    workspace: {
      id: workspace.id,
      title: workspace.title,
      path: workspace.path,
      sessions: workspace.sessionIds.length,
    },
    created,
    directoryCreated,
    session,
    sessionError,
    warnings,
  };
}

/** Create one Session inside an existing workspace, addressed by id or path. */
export async function provisionSession(ctx, config, agent, args) {
  const input = args ?? {};
  const workspaceId = typeof input.workspace_id === 'string' ? input.workspace_id.trim() : '';
  const pathInput = typeof input.path === 'string' ? input.path.trim() : '';
  if ((workspaceId.length === 0) === (pathInput.length === 0)) {
    throw new Error('provide exactly one of workspace_id or path');
  }
  const sessionTitle = normalizeTitle(input.session_title, config, 'session_title');
  const agentPreset = typeof input.agent_preset === 'string' && input.agent_preset.trim().length > 0
    ? input.agent_preset.trim()
    : undefined;
  const prompt = normalizePrompt(input.initial_prompt, config);

  let workspace;
  if (workspaceId.length > 0) {
    workspace = ctx.workspaceRegistry.get(workspaceId);
    if (workspace === undefined) throw new Error(`workspace "${workspaceId}" was not found`);
  } else {
    const target = expandPath(pathInput, callingCwd(ctx, agent));
    let info;
    try {
      info = fs.statSync(target);
    } catch {
      info = undefined;
    }
    if (info === undefined) throw new Error(`directory does not exist: ${target}`);
    if (!info.isDirectory()) throw new Error(`path is not a directory: ${target}`);
    const canonical = fs.realpathSync(target);
    workspace = await ctx.workspaceRegistry.resolveByPath(canonical).catch(() => undefined);
    if (workspace === undefined) {
      throw new Error(`no workspace is registered at ${canonical}; use workspace_create to adopt it`);
    }
  }

  const session = await createWorkspaceSession(ctx, workspace, {
    agentPreset,
    sessionTitle,
    prompt,
  });
  log(ctx, 'info', `session ${session.sessionId} created in workspace ${workspace.id}`);
  return {
    workspace: {
      id: workspace.id,
      title: workspace.title,
      path: workspace.path,
      sessions: workspace.sessionIds.length,
    },
    session,
  };
}

/** Read-only workspace catalog for model discovery. */
export function listWorkspaces(ctx) {
  return ctx.workspaceRegistry.list().map((workspace) => ({
    id: workspace.id,
    title: oneLine(workspace.title, 120),
    path: workspace.path,
    sessions: workspace.sessionIds.length,
  }));
}