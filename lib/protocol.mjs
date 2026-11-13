/**
 * Message envelopes for cross-Session dispatch.
 *
 * Both directions travel through `sessionController.prompt`, whose Remote layer
 * always records `source.kind === 'user'`. The XML envelope is therefore the
 * only signal that a message came from another Session instead of the human.
 * Keep these strings stable: a Session that was dispatched reads the seed text
 * and follows it literally.
 *
 * Brevity is part of the protocol, not a style preference. The receiving side
 * reads these messages as chat turns: every extra line costs prompt budget,
 * makes the transcript unreadable, and feeds the Session title generator. So the
 * seed asks for a fixed three-line shape (Result / Values / Details) and points
 * at a file on disk for anything longer, and the envelope carries that file's
 * path in a `detail` attribute.
 */

import { oneLine } from './util.mjs';

const SEED_TEMPLATE = [
  '<session_task>',
  'You are an independent Session dispatched by another Session, not a subagent.',
  'Parent session: {parent}',
  'Working directory: {path}',
  '',
  'Task:',
  '{task}',
  '',
  'One layer only: you cannot dispatch another Session. Do the work yourself, and',
  'if part of it needs a project you cannot reach, say exactly that in the report',
  'instead of handing the task on.',
  '',
  'When the task is finished, or when you are blocked and cannot continue, report back',
  'by calling session_message once with final true and target "{parent}", in this shape:',
  '',
  '  Result: <one line that answers what was asked>',
  '  Values: <the exact values the parent needs, one per line: paths, commands, URLs, keys>',
  '  Details: <absolute path of a document you wrote, or none>',
  '',
  'Keep the report under {limit} characters. The parent reads it as a chat message,',
  'not as a report:',
  '- Do not restate your exploration, quote files, paste logs or paste code.',
  '- Anything longer goes into a file first; put that file on the Details line and',
  '  keep the message short. If you already wrote a task document, link it there.',
  '- Write the answer, not a description of what you did.',
  '',
  'Send a progress message with final false only when the parent must know',
  'something before you finish. Do not ask the user for confirmation unless a',
  'decision is genuinely missing. Do not send a message merely to ask whether the',
  'parent is there: it arrives on its own.',
  '</session_task>',
].join('\n');

/**
 * Build the first turn of a dispatched Session.
 * @param {{parentSessionId: string, task: string, path: string, limit?: number}} request
 * @returns {string} prompt text
 */
export function buildSeedTask({ parentSessionId, task, path, limit = 3_000 }) {
  return SEED_TEMPLATE
    .replaceAll('{parent}', String(parentSessionId))
    .replaceAll('{path}', String(path))
    .replaceAll('{limit}', String(limit))
    .replaceAll('{task}', String(task).trim());
}

/**
 * Wrap one inter-Session message so the receiver can tell it apart from a
 * human turn. `detailPath` points at a file that holds anything too long to
 * inline, so the receiver can open it instead of asking for a re-explanation.
 * @param {{childSessionId: string, childTitle?: string, final: boolean, text: string, detailPath?: string}} request
 * @returns {string} prompt text
 */
export function buildReportEnvelope({ childSessionId, childTitle, final, text, detailPath }) {
  const title = oneLine(childTitle ?? '', 80);
  const detail = oneLine(detailPath ?? '', 240);
  const attributes = [
    `from="${String(childSessionId)}"`,
    ...(title.length > 0 ? [`title="${escapeAttribute(title)}"`] : []),
    ...(detail.length > 0 ? [`detail="${escapeAttribute(detail)}"`] : []),
    `final="${final ? 'true' : 'false'}"`,
  ];
  return [
    `<session_report ${attributes.join(' ')}>`,
    String(text).trim(),
    '</session_report>',
  ].join('\n');
}

function escapeAttribute(value) {
  return value.replaceAll('"', "'");
}
