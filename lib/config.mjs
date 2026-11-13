const DEFAULTS = Object.freeze({
  enabled: true,
  guidance: true,
  directoryCreation: true,
  maxPromptChars: 24_000,
  maxTitleChars: 120,
});

const DISPATCH_DEFAULTS = Object.freeze({
  enabled: true,
  registerWorkspace: true,
  maxDispatchedPerParent: 8,
  maxDispatchedTotal: 32,
  watchSilentStop: true,
  watchMaxSeconds: 3_600,
  watchTimeoutAction: 'alert',
  preventWaiting: true,
  statusPollLimit: 2,
  maxTaskChars: 24_000,
  maxReportChars: 3_000,
});

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function bool(value, fallback) {
  if (typeof value === 'boolean') return value;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return fallback;
}

function number(value, fallback, minimum, maximum) {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.trunc(parsed)));
}

function resolveDispatch(raw) {
  const root = isRecord(raw) ? raw : {};
  return {
    enabled: bool(root.enabled, DISPATCH_DEFAULTS.enabled),
    registerWorkspace: bool(root.registerWorkspace, DISPATCH_DEFAULTS.registerWorkspace),
    maxDispatchedPerParent: number(
      root.maxDispatchedPerParent,
      DISPATCH_DEFAULTS.maxDispatchedPerParent,
      1,
      64,
    ),
    maxDispatchedTotal: number(root.maxDispatchedTotal, DISPATCH_DEFAULTS.maxDispatchedTotal, 1, 256),
    watchSilentStop: bool(root.watchSilentStop, DISPATCH_DEFAULTS.watchSilentStop),
    watchMaxSeconds: number(root.watchMaxSeconds, DISPATCH_DEFAULTS.watchMaxSeconds, 60, 86_400),
    // What the watchdog does when a child outlives watchMaxSeconds: alert the
    // parent and keep the child (default), or cancel the child and report that
    // it was interrupted. Interrupting is destructive, so it is opt-in.
    watchTimeoutAction: root.watchTimeoutAction === 'interrupt' ? 'interrupt' : 'alert',
    // Deny blocking waits (sleeps, job_output wait, session_status polling)
    // in a Session that is itself waiting for a dispatch report.
    preventWaiting: bool(root.preventWaiting, DISPATCH_DEFAULTS.preventWaiting),
    statusPollLimit: number(root.statusPollLimit, DISPATCH_DEFAULTS.statusPollLimit, 0, 20),
    maxTaskChars: number(root.maxTaskChars, DISPATCH_DEFAULTS.maxTaskChars, 1_000, 100_000),
    maxReportChars: number(root.maxReportChars, DISPATCH_DEFAULTS.maxReportChars, 200, 100_000),
  };
}

export function resolveConfig(raw) {
  const root = isRecord(raw) ? raw : {};
  return {
    enabled: bool(root.enabled, DEFAULTS.enabled),
    guidance: bool(root.guidance, DEFAULTS.guidance),
    directoryCreation: bool(root.directoryCreation, DEFAULTS.directoryCreation),
    maxPromptChars: number(root.maxPromptChars, DEFAULTS.maxPromptChars, 1_000, 100_000),
    maxTitleChars: number(root.maxTitleChars, DEFAULTS.maxTitleChars, 1, 200),
    dispatch: resolveDispatch(root.dispatch),
  };
}

export function describeConfig(config) {
  const lines = [
    [
      `directoryCreation=${config.directoryCreation ? 'on' : 'off'}`,
      `maxPrompt=${config.maxPromptChars}`,
      `maxTitle=${config.maxTitleChars}`,
    ].join(', '),
  ];
  const dispatch = config.dispatch;
  lines.push(
    dispatch.enabled
      ? `dispatch=on, registerWorkspace=${dispatch.registerWorkspace ? 'on' : 'off'}, maxPerParent=${dispatch.maxDispatchedPerParent}, maxTotal=${dispatch.maxDispatchedTotal}, watch=${dispatch.watchSilentStop ? `${dispatch.watchMaxSeconds}s/${dispatch.watchTimeoutAction}` : 'off'}, preventWaiting=${dispatch.preventWaiting ? 'on' : 'off'}, maxReport=${dispatch.maxReportChars}`
      : 'dispatch=off',
  );
  return lines.join('; ');
}
