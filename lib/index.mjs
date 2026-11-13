import { resolveConfig } from './config.mjs';
import { registerTools } from './tools.mjs';

export const name = 'workspace-tools';

export const inject = ['agents', 'tools', 'workspaceRegistry', 'sessionController', 'systemPrompt'];

const GUIDANCE = [
  'Workspace tools:',
  '- Use workspace_create when the user asks to set up a project directory, adopt an existing directory, or start a new Session in a workspace. Set create_directory true only when the user wants a missing directory created; it honors the Session sandbox policy.',
  '- Use workspace_list to find workspace ids, and workspace_session_create to add a Session to an existing workspace.',
  '- Use session_dispatch when a question needs another project\'s own rules, files, or configuration: it starts an independent Session in that directory and the answer comes back as a message from that Session.',
  '- Dispatch is one layer only: a Session that was itself dispatched cannot dispatch further Sessions. It does the work itself or says in its report why it cannot, and the Session that dispatched it decides what to do next.',
  '- A dispatch has no waiting step. The report arrives as a message and starts a new turn, so end the turn after session_dispatch instead of sleeping, polling session_status, or waiting on a background job. Repeated status polls are refused while a report is still owed.',
  '- Check a dispatch at most once with session_status when it looks stuck, send follow-up work with session_message, and release the slot with session_close. A dispatch whose report already arrived and is no longer running shows as reported-idle: close it, or close the whole set with session_close reported_idle true.',
].join('\n');

export function apply(ctx, rawConfig = {}) {
  const config = resolveConfig(rawConfig);
  if (!config.enabled) return;

  ctx.effect(() => registerTools(ctx, config), 'workspace-tools: tools');

  if (config.guidance) {
    let order = 2407;
    try {
      order = ctx.systemPrompt.getSectionOrder('TOOL_GOAL') + 7;
    } catch {
      /* numeric fallback stays stable across anchor renames */
    }
    ctx.effect(() => ctx.systemPrompt.section({
      name: 'tool:workspace',
      order,
      text: (context) => {
        const scope = context?.scope;
        if (scope === undefined) return '';
        try {
          return ctx.agents.roots().includes(scope) ? GUIDANCE : '';
        } catch {
          return '';
        }
      },
    }), 'workspace-tools: guidance');
  }
}
