import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

/** Resolve the DSH home the same way the host does. */
export function resolveHome(ctx) {
  try {
    const getter = ctx?.get?.('dshHomePath');
    if (typeof getter === 'function') {
      const value = getter();
      if (typeof value === 'string' && value.length > 0) return value;
    }
  } catch {
    /* fall through to the environment */
  }
  if (typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.length > 0) {
    return process.env.DSH_HOME;
  }
  return path.join(os.homedir(), '.dsh');
}

/** Append one JSON line, creating the parent directory. */
export function appendJsonlSync(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(value)}\n`, { encoding: 'utf8' });
}

/** Read every JSONL record, oldest first. Malformed lines are skipped. */
export function readJsonlSync(file) {
  try {
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
    return lines.flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
  } catch {
    return [];
  }
}
/** Read the newest JSONL records, newest last. Malformed lines are skipped. */
export function readJsonlTailSync(file, limit) {
  try {
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
    return lines.slice(Math.max(0, lines.length - limit)).flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
  } catch {
    return [];
  }
}

/** Sleep that resolves early when the signal aborts. */
export function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(done, Math.max(0, ms));
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}

export function service(ctx, name) {
  try {
    return ctx.get(name);
  } catch {
    return undefined;
  }
}

export function log(ctx, level, message) {
  const sink = ctx?.logger?.[level];
  if (typeof sink === 'function') {
    try {
      sink.call(ctx.logger, `[workspace] ${message}`);
    } catch {
      /* logging is best-effort */
    }
  }
}

export function clip(value, maximum) {
  const text = typeof value === 'string' ? value : String(value ?? '');
  if (text.length <= maximum) return text;
  let end = maximum;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}…`;
}

export function oneLine(value, maximum = 120) {
  return clip(String(value ?? '').replace(/\s+/g, ' ').trim(), maximum);
}

export function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value)) deepFreeze(child);
  return value;
}

export function userNotice(text, summary) {
  return deepFreeze({
    id: `workspace-provision-${randomUUID()}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind: 'workspace-provision',
      form: 'notice',
      summary: clip(summary, 120),
    },
  });
}

/** Resolve a model-supplied path against the calling Agent's working directory. */
export function expandPath(input, base) {
  let value = typeof input === 'string' ? input.trim() : '';
  if (value === '') throw new Error('path is required');
  if (value === '~') value = os.homedir();
  else if (value.startsWith('~/') || value.startsWith('~\\')) value = path.join(os.homedir(), value.slice(2));
  if (value.includes('\0')) throw new Error('path must not contain a NUL character');
  if (!path.isAbsolute(value)) value = path.resolve(base, value);
  return path.normalize(value);
}

export function callingCwd(ctx, agent) {
  const workingDirectory = service(ctx, 'workingDirectory');
  if (workingDirectory !== undefined) {
    try {
      const value = workingDirectory.get(agent.session);
      if (typeof value === 'string' && value.length > 0) return value;
    } catch {
      /* fall through to the header */
    }
  }
  if (typeof agent.session.header.cwd === 'string' && agent.session.header.cwd.length > 0) {
    return agent.session.header.cwd;
  }
  return process.cwd();
}