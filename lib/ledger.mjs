/**
 * Durable dispatch ledger: which Session asked which Session to do what.
 *
 * The ledger is deliberately *not* a roster. It never grants or reserves a
 * slot, it never blocks a Session from existing, and closing an entry only
 * releases a counter. The Session log stays the source of truth; this file
 * exists so that (a) a child can answer "who dispatched me" without knowing
 * anything about its own parentage, (b) a parent can list and close what it
 * dispatched in an earlier process, and (c) a Session can tell whether it is
 * itself a dispatched Session, which is what makes the one-layer dispatch rule
 * enforceable without any depth field.
 *
 * The file is append-only JSONL: every mutation appends the complete merged
 * record, so the newest line for a child id wins and the history stays
 * readable. A corrupt line only loses that line.
 */

import path from 'node:path';

import { appendJsonlSync, readJsonlSync, readJsonlTailSync, resolveHome } from './util.mjs';

const LEDGER_LIMIT = 4_000;

/**
 * A dispatch holds a slot only while the child still owes an answer: not
 * closed, and not reported yet. An entry that reported and went idle is
 * finished work whose only remaining step is bookkeeping, so it must never
 * keep a parent from dispatching again.
 */
function isPending(entry) {
  return entry.closedAt === undefined && entry.reportedAt === undefined;
}

export function createLedger(ctx) {
  const file = path.join(resolveHome(ctx), 'workspace', 'dispatch-ledger.jsonl');
  const byChild = new Map();
  // child -> parent, built from the whole file rather than the tail window.
  // The one-layer rule and `session_message` targeting both hang off this map,
  // and a child that fell out of a 4000-line window would silently look like a
  // top-level Session again. Two short strings per line is cheap to keep; the
  // full records below stay bounded by the tail window.
  const parentIndex = new Map();

  for (const record of readJsonlSync(file)) {
    if (typeof record?.childSessionId !== 'string' || record.childSessionId.length === 0) continue;
    if (typeof record.parentSessionId === 'string' && record.parentSessionId.length > 0) {
      parentIndex.set(record.childSessionId, record.parentSessionId);
    }
  }
  for (const record of readJsonlTailSync(file, LEDGER_LIMIT)) {
    if (typeof record?.childSessionId !== 'string' || record.childSessionId.length === 0) continue;
    const previous = byChild.get(record.childSessionId) ?? {};
    byChild.set(record.childSessionId, { ...previous, ...record });
  }

  function write(entry) {
    byChild.set(entry.childSessionId, entry);
    appendJsonlSync(file, entry);
    return entry;
  }

  return {
    file,

    recordDispatch(entry) {
      const previous = byChild.get(entry.childSessionId) ?? {};
      // A reused Session id starts a new dispatch: clear the marks of the old
      // one, or the new child would inherit them.
      const { reportedAt, closedAt, timedOutAt, ...rest } = previous;
      return write({
        ...rest,
        ...entry,
        dispatchedAt: entry.dispatchedAt ?? new Date().toISOString(),
      });
    },

    markReported(childSessionId, at = new Date().toISOString()) {
      const previous = byChild.get(childSessionId);
      if (previous === undefined) return undefined;
      return write({ ...previous, childSessionId, reportedAt: at });
    },

    markClosed(childSessionId, at = new Date().toISOString()) {
      const previous = byChild.get(childSessionId) ?? { childSessionId };
      return write({ ...previous, childSessionId, closedAt: at });
    },

    /** Record that the watchdog cancelled this child for running too long. */
    markTimedOut(childSessionId, at = new Date().toISOString()) {
      const previous = byChild.get(childSessionId) ?? { childSessionId };
      return write({ ...previous, childSessionId, timedOutAt: at });
    },

    entry(childSessionId) {
      return byChild.get(childSessionId);
    },

    /** Every dispatch this Session ever recorded, newest state per child. */
    entries() {
      return [...byChild.values()];
    },

    /** The Session that dispatched this one, if it is known to this host. */
    parentOf(childSessionId) {
      return byChild.get(childSessionId)?.parentSessionId ?? parentIndex.get(childSessionId);
    },

    /** Open (not closed) dispatches recorded for one parent Session. */
    openForParent(parentSessionId) {
      return [...byChild.values()].filter(
        (entry) => entry.parentSessionId === parentSessionId && entry.closedAt === undefined,
      );
    },

    /** Dispatches that still owe this parent an answer. These are the ones that count. */
    pendingForParent(parentSessionId) {
      return [...byChild.values()].filter(
        (entry) => entry.parentSessionId === parentSessionId && isPending(entry),
      );
    },

    /** Dispatches this parent reported on but never closed: closable bookkeeping. */
    reportedForParent(parentSessionId) {
      return [...byChild.values()].filter(
        (entry) =>
          entry.parentSessionId === parentSessionId
          && entry.closedAt === undefined
          && entry.reportedAt !== undefined,
      );
    },

    /**
     * How many dispatches count against the parent quota, or against the host
     * quota. Reported entries do not count: the answer already arrived, so the
     * slot it occupied is free. Whether such a child is still running is a
     * question for the caller (see activeDispatchCount in dispatch.mjs), which
     * only pays for a state lookup when the cheap count is already at the limit.
     */
    openCount(parentSessionId) {
      let total = 0;
      for (const entry of byChild.values()) {
        if (!isPending(entry)) continue;
        if (parentSessionId !== undefined && entry.parentSessionId !== parentSessionId) continue;
        total += 1;
      }
      return total;
    },
  };
}
