import {
  enrichSessionPrStatuses,
  fetchOpenPullRequests,
  isStatusCacheEntryFresh,
  testGitHubToken,
} from './github.js';
import {
  enrichGitLabMrStatuses,
  fetchOpenGitLabMergeRequests,
  isGitLabStatusCacheEntryFresh,
  testGitLabToken,
} from './gitlab.js';
import {
  DEFAULT_SETTINGS,
  derivePrViews,
  normalizeGitLabOrigin,
  normalizeMutedMap,
  parseItemUrl,
  sanitizeSettingsPatch,
  validateExtraQuery,
} from './pr-utils.js';

const SYNC_ALARM_NAME = 'live-prs-sync';
const DEBOUNCE_ALARM_NAME = 'live-prs-debounced-sync';
const MAX_DISMISSALS_PER_VIEWER = 200;
const DISMISSAL_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;
const AUTH_FAILURE_CODES = new Set(['NOT_LOGGED_IN', 'INVALID_TOKEN', 'MISSING_PERMISSION']);

const STORAGE_KEYS = {
  SETTINGS: 'settings',
  TOKEN: 'githubToken',
  GITLAB_TOKEN: 'gitlabToken',
  LAST_SYNC: 'lastSync',
  DISMISSALS: 'dismissalsByViewer',
  STATUS_CACHE: 'statusCacheByViewer',
  GITLAB_STATUS_CACHE: 'gitlabStatusCacheByViewer',
  LEGACY_MUTED: 'mutedKeys',
  LEGACY_STATE: 'state',
};

const DEFAULT_LAST_SYNC = {
  allPrs: [],
  lastSyncedAt: null,
  viewerLogin: null,
  authMode: 'session',
  truncated: false,
  error: null,
  errorCode: null,
  debug: null,
  gitlabPrs: [],
  gitlabViewerLogin: null,
  gitlabAuthMode: 'session',
  gitlabOrigin: 'https://gitlab.com',
  gitlabTruncated: false,
  gitlabError: null,
  gitlabErrorCode: null,
  gitlabDebug: null,
};

let mutationQueue = Promise.resolve();
function withMutationLock(fn) {
  const next = mutationQueue.then(fn, fn);
  mutationQueue = next.catch(() => {});
  return next;
}

let syncGeneration = 0;
let activeSyncPromise = null;
let pendingSync = false;
let pendingForceRefresh = false;

// --- Storage Accessors ---

async function readSettingsAndTokens() {
  const res = await chrome.storage.local.get([
    STORAGE_KEYS.SETTINGS,
    STORAGE_KEYS.TOKEN,
    STORAGE_KEYS.GITLAB_TOKEN,
  ]);
  const rawSettings = res[STORAGE_KEYS.SETTINGS] || {};
  let token = typeof res[STORAGE_KEYS.TOKEN] === 'string' ? res[STORAGE_KEYS.TOKEN] : '';
  const gitlabToken =
    typeof res[STORAGE_KEYS.GITLAB_TOKEN] === 'string' ? res[STORAGE_KEYS.GITLAB_TOKEN] : '';

  if (!token && typeof rawSettings.githubToken === 'string' && rawSettings.githubToken.trim()) {
    token = rawSettings.githubToken.trim();
    const cleaned = sanitizeSettingsPatch(rawSettings, DEFAULT_SETTINGS);
    await chrome.storage.local.set({
      [STORAGE_KEYS.SETTINGS]: cleaned,
      [STORAGE_KEYS.TOKEN]: token,
    });
    return { settings: cleaned, token, gitlabToken: gitlabToken.trim() };
  }

  return {
    settings: sanitizeSettingsPatch(rawSettings, DEFAULT_SETTINGS),
    token: token.trim(),
    gitlabToken: gitlabToken.trim(),
  };
}

async function readLastSync() {
  const res = await chrome.storage.local.get([STORAGE_KEYS.LAST_SYNC, STORAGE_KEYS.LEGACY_STATE]);
  if (res[STORAGE_KEYS.LAST_SYNC]) {
    return { ...DEFAULT_LAST_SYNC, ...res[STORAGE_KEYS.LAST_SYNC] };
  }
  const legacy = res[STORAGE_KEYS.LEGACY_STATE];
  if (legacy && typeof legacy === 'object') {
    return {
      ...DEFAULT_LAST_SYNC,
      allPrs: Array.isArray(legacy.prs) ? legacy.prs : [],
      lastSyncedAt: legacy.lastSyncedAt || null,
      viewerLogin: legacy.viewerLogin || null,
      authMode: legacy.mode || 'session',
    };
  }
  return { ...DEFAULT_LAST_SYNC };
}

async function writeLastSync(patch) {
  const current = await readLastSync();
  const next = { ...current, ...patch };
  await chrome.storage.local.set({ [STORAGE_KEYS.LAST_SYNC]: next });
  return next;
}

function viewerBucketKey(viewerLogin) {
  return viewerLogin ? viewerLogin.toLowerCase() : '_default';
}

function gitlabBucketKey(origin, viewerLogin) {
  const norm = normalizeGitLabOrigin(origin);
  const resolvedOrigin = norm.ok ? norm.origin : 'https://gitlab.com';
  return `gitlab:${resolvedOrigin}:${viewerBucketKey(viewerLogin)}`;
}

function isGitLabItemKey(key) {
  return typeof key === 'string' && key.startsWith('gitlab:');
}

async function readDismissals(bucketKey, { allowLegacy = false } = {}) {
  const res = await chrome.storage.local.get([
    STORAGE_KEYS.DISMISSALS,
    STORAGE_KEYS.LEGACY_MUTED,
  ]);
  const byViewer = res[STORAGE_KEYS.DISMISSALS];

  if (byViewer && typeof byViewer === 'object' && byViewer[bucketKey]) {
    return normalizeMutedMap(byViewer[bucketKey]);
  }
  if (allowLegacy && res[STORAGE_KEYS.LEGACY_MUTED] && (!byViewer || !byViewer[bucketKey])) {
    return normalizeMutedMap(res[STORAGE_KEYS.LEGACY_MUTED]);
  }
  return {};
}

async function writeDismissals(bucketKey, map) {
  const now = Date.now();
  const normalized = normalizeMutedMap(map);
  const entries = Object.entries(normalized)
    .filter(([, v]) => !v.mutedAt || now - v.mutedAt <= DISMISSAL_MAX_AGE_MS)
    .sort((a, b) => (b[1].mutedAt || 0) - (a[1].mutedAt || 0))
    .slice(0, MAX_DISMISSALS_PER_VIEWER);

  const pruned = Object.fromEntries(entries);
  const res = await chrome.storage.local.get(STORAGE_KEYS.DISMISSALS);
  const byViewer = { ...(res[STORAGE_KEYS.DISMISSALS] || {}) };
  byViewer[bucketKey] = pruned;
  await chrome.storage.local.set({ [STORAGE_KEYS.DISMISSALS]: byViewer });
  return pruned;
}

async function readStatusCache(viewerLogin) {
  const res = await chrome.storage.local.get(STORAGE_KEYS.STATUS_CACHE);
  const byViewer = res[STORAGE_KEYS.STATUS_CACHE];
  const key = viewerBucketKey(viewerLogin);
  return byViewer && typeof byViewer[key] === 'object' ? byViewer[key] : {};
}

async function writeStatusCache(viewerLogin, cache) {
  const res = await chrome.storage.local.get(STORAGE_KEYS.STATUS_CACHE);
  const byViewer = { ...(res[STORAGE_KEYS.STATUS_CACHE] || {}) };
  byViewer[viewerBucketKey(viewerLogin)] = cache || {};
  await chrome.storage.local.set({ [STORAGE_KEYS.STATUS_CACHE]: byViewer });
}

async function readGitLabStatusCache(origin, viewerLogin) {
  const res = await chrome.storage.local.get(STORAGE_KEYS.GITLAB_STATUS_CACHE);
  const byViewer = res[STORAGE_KEYS.GITLAB_STATUS_CACHE];
  const key = gitlabBucketKey(origin, viewerLogin);
  return byViewer && typeof byViewer[key] === 'object' ? byViewer[key] : {};
}

async function writeGitLabStatusCache(origin, viewerLogin, cache) {
  const res = await chrome.storage.local.get(STORAGE_KEYS.GITLAB_STATUS_CACHE);
  const byViewer = { ...(res[STORAGE_KEYS.GITLAB_STATUS_CACHE] || {}) };
  byViewer[gitlabBucketKey(origin, viewerLogin)] = cache || {};
  await chrome.storage.local.set({ [STORAGE_KEYS.GITLAB_STATUS_CACHE]: byViewer });
}

async function hasHostPermission(origin) {
  if (origin === 'https://gitlab.com' || origin === 'https://github.com') return true;
  try {
    return await chrome.permissions.contains({ origins: [`${origin}/*`] });
  } catch {
    return false;
  }
}

// --- Open / Active Tab Awareness (uses host_permissions only — no "tabs" permission!) ---

async function getOpenTabSnapshot(settings = null) {
  try {
    const resolvedSettings = settings || (await readSettingsAndTokens()).settings;
    const gitlabOrigin = resolvedSettings.gitlabEnabled ? resolvedSettings.gitlabUrl : null;
    const patterns = ['https://github.com/*'];
    if (gitlabOrigin && (await hasHostPermission(gitlabOrigin))) {
      patterns.push(`${gitlabOrigin}/*`);
    }

    const [tabs, focusedWin] = await Promise.all([
      chrome.tabs.query({ url: patterns }).catch(() => []),
      chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null),
    ]);
    const openPrKeys = new Set();
    let activePrKey = null;

    for (const tab of tabs) {
      const parsed = parseItemUrl(tab.url || tab.pendingUrl || '', { gitlabOrigin });
      if (!parsed) continue;
      openPrKeys.add(parsed.key);
      if (tab.active && focusedWin && tab.windowId === focusedWin.id) {
        activePrKey = parsed.key;
      }
    }
    return { openPrKeys: [...openPrKeys], activePrKey };
  } catch {
    return { openPrKeys: [], activePrKey: null };
  }
}

async function focusOrOpenPr(pr, { background = false, gitlabOrigin = null } = {}) {
  let originPattern = 'https://github.com/*';
  try {
    originPattern = `${new URL(pr.url).origin}/*`;
  } catch {
    // Default to github.com
  }

  const tabs = await chrome.tabs.query({ url: originPattern }).catch(() => []);
  const existing = tabs.find((t) => {
    const parsed = parseItemUrl(t.url || t.pendingUrl || '', { gitlabOrigin });
    return parsed?.key === pr.key;
  });

  if (existing && !background) {
    await chrome.windows.update(existing.windowId, { focused: true });
    await chrome.tabs.update(existing.id, { active: true });
    return { tabId: existing.id };
  }

  let windowId = null;
  try {
    const focused = await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
    windowId = focused?.id ?? null;
  } catch {
    const all = await chrome.windows.getAll({ windowTypes: ['normal'] });
    windowId = all[0]?.id ?? null;
  }

  if (windowId === null) {
    const win = await chrome.windows.create({ url: pr.url, focused: !background });
    return { tabId: win.tabs?.[0]?.id ?? null };
  }

  const tab = await chrome.tabs.create({
    windowId,
    url: pr.url,
    active: !background,
  });
  if (!background) {
    await chrome.windows.update(windowId, { focused: true });
  }
  return { tabId: tab.id };
}

// --- Derived UI State & Badge ---

async function buildUiPayload() {
  const [{ settings, token, gitlabToken }, lastSync] = await Promise.all([
    readSettingsAndTokens(),
    readLastSync(),
  ]);
  const [tabSnap, ghDismissals, glDismissals] = await Promise.all([
    getOpenTabSnapshot(settings),
    readDismissals(viewerBucketKey(lastSync.viewerLogin), { allowLegacy: true }),
    settings.gitlabEnabled
      ? readDismissals(gitlabBucketKey(settings.gitlabUrl, lastSync.gitlabViewerLogin))
      : Promise.resolve({}),
  ]);

  const combinedAll = settings.gitlabEnabled
    ? [...(lastSync.allPrs || []), ...(lastSync.gitlabPrs || [])]
    : [...(lastSync.allPrs || [])];
  const mergedDismissals = { ...ghDismissals, ...glDismissals };
  const { activePrs, mutedPrs } = derivePrViews(combinedAll, settings, mergedDismissals);

  return {
    settings,
    hasToken: Boolean(token),
    hasGitLabToken: Boolean(gitlabToken),
    state: {
      prs: activePrs,
      mutedPrs,
      openPrKeys: tabSnap.openPrKeys,
      activePrKey: tabSnap.activePrKey,
      lastSyncedAt: lastSync.lastSyncedAt,
      syncing: activeSyncPromise !== null,
      mode: token ? 'token' : 'session',
      viewerLogin: lastSync.viewerLogin,
      truncated: Boolean(lastSync.truncated),
      error: lastSync.error,
      errorCode: lastSync.errorCode,
      syncDebug: lastSync.debug,
      gitlabMode: gitlabToken ? 'token' : 'session',
      gitlabViewerLogin: lastSync.gitlabViewerLogin,
      gitlabOrigin: settings.gitlabUrl,
      gitlabTruncated: Boolean(lastSync.gitlabTruncated),
      gitlabError: settings.gitlabEnabled ? lastSync.gitlabError : null,
      gitlabErrorCode: settings.gitlabEnabled ? lastSync.gitlabErrorCode : null,
      gitlabDebug: settings.gitlabEnabled ? lastSync.gitlabDebug : null,
    },
  };
}

async function updateBadge(settings, uiState) {
  if (!settings.showBadge || !settings.enabled) {
    await chrome.action.setBadgeText({ text: '' });
    return;
  }

  const ghHardError =
    uiState.errorCode === 'NOT_LOGGED_IN' ||
    uiState.errorCode === 'INVALID_TOKEN' ||
    uiState.errorCode === 'INVALID_QUERY';
  const glHealthy = settings.gitlabEnabled && !uiState.gitlabError;

  if (ghHardError && !glHealthy) {
    await chrome.action.setBadgeText({ text: '!' });
    await chrome.action.setBadgeBackgroundColor({ color: '#EF4444' });
    return;
  }

  const count = Array.isArray(uiState.prs) ? uiState.prs.length : 0;
  await chrome.action.setBadgeText({ text: count > 0 ? String(count) : '' });
  const reviewCount = (uiState.prs || []).filter((pr) =>
    pr.reasons?.includes('reviewRequested')
  ).length;
  await chrome.action.setBadgeBackgroundColor({
    color: reviewCount > 0 ? '#D97706' : '#475569',
  });
}

async function broadcastUiState() {
  const payload = await buildUiPayload();
  await updateBadge(payload.settings, payload.state);
  try {
    chrome.runtime.sendMessage({ type: 'STATE_UPDATED', ...payload }).catch(() => {});
  } catch {
    // No sidebar listeners active
  }
  return payload;
}

async function broadcastTabHighlight() {
  const tabSnap = await getOpenTabSnapshot();
  try {
    chrome.runtime.sendMessage({ type: 'TABS_UPDATED', ...tabSnap }).catch(() => {});
  } catch {
    // No sidebar listeners active
  }
}

// --- Alarm Management ---

async function ensureSyncAlarm(settings, { forceReset = false } = {}) {
  if (!settings.enabled) {
    await Promise.all([
      chrome.alarms.clear(SYNC_ALARM_NAME),
      chrome.alarms.clear(DEBOUNCE_ALARM_NAME),
    ]);
    return;
  }

  const period = Math.max(1, Math.min(60, Number(settings.syncIntervalMinutes) || 2));
  const existing = await chrome.alarms.get(SYNC_ALARM_NAME);
  if (!forceReset && existing && existing.periodInMinutes === period) {
    return;
  }

  await chrome.alarms.create(SYNC_ALARM_NAME, { periodInMinutes: period });
}

// --- Single Coordinated Sync Pipeline ---

async function fetchGitLabProvider(settings, gitlabToken) {
  const norm = normalizeGitLabOrigin(settings.gitlabUrl);
  if (!norm.ok) {
    const err = new Error(norm.error);
    err.code = 'INVALID_URL';
    throw err;
  }
  const allowed = await hasHostPermission(norm.origin);
  if (!allowed) {
    const err = new Error(
      `Grant Chrome host permission for ${new URL(norm.origin).host} in Settings to sync GitLab.`
    );
    err.code = 'MISSING_PERMISSION';
    throw err;
  }
  return fetchOpenGitLabMergeRequests(settings, { token: gitlabToken });
}

async function executeSyncOnce(targetGeneration, { forceRefresh = false } = {}) {
  const { settings, token, gitlabToken } = await readSettingsAndTokens();
  if (!settings.enabled) {
    return;
  }

  broadcastUiState().catch(() => {});

  const [ghSettled, glSettled] = await Promise.allSettled([
    fetchOpenPullRequests(settings, { token }),
    settings.gitlabEnabled
      ? fetchGitLabProvider(settings, gitlabToken)
      : Promise.resolve(null),
  ]);

  let activeGhForEnrich = [];
  let shouldEnrichGh = false;
  let ghViewerForEnrich = null;

  let activeGlForEnrich = [];
  let shouldEnrichGl = false;
  let glViewerForEnrich = null;
  let glOriginForEnrich = settings.gitlabUrl;

  await withMutationLock(async () => {
    // Recheck generation inside the lock so invalidated fetches never commit
    if (targetGeneration !== syncGeneration) return;

    const { settings: curSettings } = await readSettingsAndTokens();
    if (!curSettings.enabled) return;

    const prevSync = await readLastSync();
    const patch = {
      lastSyncedAt: Date.now(),
    };

    // --- GitHub result ---
    if (ghSettled.status === 'fulfilled') {
      const fetched = ghSettled.value;
      const ghBucket = viewerBucketKey(fetched.viewerLogin);
      const ghDismissals = await readDismissals(ghBucket, { allowLegacy: true });

      // Pre-hydrate only FRESH cached statuses/branches for instant first paint;
      // skipped on manual forceRefresh so restacks and pushes update immediately.
      let allPrs = fetched.allPrs;
      if (fetched.mode === 'session' && !forceRefresh && allPrs.length > 0) {
        const cache = await readStatusCache(fetched.viewerLogin);
        const now = Date.now();
        allPrs = allPrs.map((pr) => {
          const versionKey = pr.updatedAt || pr.createdAt || null;
          const c = cache[pr.key];
          if (isStatusCacheEntryFresh(c, versionKey, now)) {
            return {
              ...pr,
              ciStatus: c.ciStatus ?? null,
              reviewDecision: c.reviewDecision ?? null,
              baseRefName: c.baseRefName ?? pr.baseRefName ?? null,
              headRefName: c.headRefName ?? pr.headRefName ?? null,
              headRepoFullName: c.headRepoFullName ?? pr.headRepoFullName ?? null,
              stackId: c.stackId ?? pr.stackId ?? null,
              stackPosition: c.stackPosition ?? pr.stackPosition ?? null,
              stackSize: c.stackSize ?? pr.stackSize ?? null,
            };
          }
          return pr;
        });
      }

      const { activePrs, resurfacedKeys } = derivePrViews(allPrs, curSettings, ghDismissals);
      if (resurfacedKeys.length > 0) {
        const nextDismissals = { ...ghDismissals };
        for (const k of resurfacedKeys) delete nextDismissals[k];
        await writeDismissals(ghBucket, nextDismissals);
      }

      patch.allPrs = allPrs;
      patch.viewerLogin = fetched.viewerLogin;
      patch.authMode = fetched.mode;
      patch.truncated = Boolean(fetched.truncated);
      patch.error = null;
      patch.errorCode = null;
      patch.debug = fetched.debug;

      activeGhForEnrich = activePrs;
      ghViewerForEnrich = fetched.viewerLogin;
      shouldEnrichGh = fetched.mode === 'session' && activePrs.length > 0;
    } else {
      const err = ghSettled.reason;
      const errorCode = err?.code || 'UNKNOWN_ERROR';
      const errorMsg = err?.message || String(err);
      patch.error = errorMsg;
      patch.errorCode = errorCode;
      if (AUTH_FAILURE_CODES.has(errorCode)) {
        patch.allPrs = [];
        patch.viewerLogin = null;
        patch.authMode = token ? 'token' : 'session';
        patch.truncated = false;
        patch.debug = null;
      }
    }

    // --- GitLab result ---
    if (!curSettings.gitlabEnabled) {
      patch.gitlabPrs = [];
      patch.gitlabViewerLogin = null;
      patch.gitlabAuthMode = gitlabToken ? 'token' : 'session';
      patch.gitlabOrigin = curSettings.gitlabUrl;
      patch.gitlabTruncated = false;
      patch.gitlabError = null;
      patch.gitlabErrorCode = null;
      patch.gitlabDebug = null;
    } else if (glSettled.status === 'fulfilled' && glSettled.value) {
      const glFetched = glSettled.value;
      const glBucket = gitlabBucketKey(glFetched.origin, glFetched.viewerLogin);
      const glDismissals = await readDismissals(glBucket);

      let gitlabPrs = glFetched.allPrs;
      if (!forceRefresh && gitlabPrs.length > 0) {
        const cache = await readGitLabStatusCache(glFetched.origin, glFetched.viewerLogin);
        const now = Date.now();
        gitlabPrs = gitlabPrs.map((mr) => {
          const versionKey = mr.updatedAt || mr.createdAt || null;
          const c = cache[mr.key];
          if (isGitLabStatusCacheEntryFresh(c, versionKey, now)) {
            return {
              ...mr,
              ciStatus: c.ciStatus ?? mr.ciStatus ?? null,
              reviewDecision: c.reviewDecision ?? mr.reviewDecision ?? null,
            };
          }
          return mr;
        });
      }

      const { activePrs, resurfacedKeys } = derivePrViews(gitlabPrs, curSettings, glDismissals);
      if (resurfacedKeys.length > 0) {
        const nextDismissals = { ...glDismissals };
        for (const k of resurfacedKeys) delete nextDismissals[k];
        await writeDismissals(glBucket, nextDismissals);
      }

      patch.gitlabPrs = gitlabPrs;
      patch.gitlabViewerLogin = glFetched.viewerLogin;
      patch.gitlabAuthMode = glFetched.mode;
      patch.gitlabOrigin = glFetched.origin;
      patch.gitlabTruncated = Boolean(glFetched.truncated);
      patch.gitlabError = null;
      patch.gitlabErrorCode = null;
      patch.gitlabDebug = glFetched.debug;

      activeGlForEnrich = activePrs;
      glViewerForEnrich = glFetched.viewerLogin;
      glOriginForEnrich = glFetched.origin;
      shouldEnrichGl = activePrs.length > 0;
    } else if (glSettled.status === 'rejected') {
      const err = glSettled.reason;
      const errorCode = err?.code || 'UNKNOWN_ERROR';
      const errorMsg = err?.message || String(err);
      patch.gitlabOrigin = curSettings.gitlabUrl;
      patch.gitlabError = errorMsg;
      patch.gitlabErrorCode = errorCode;
      if (AUTH_FAILURE_CODES.has(errorCode) || prevSync.gitlabOrigin !== curSettings.gitlabUrl) {
        patch.gitlabPrs = [];
        patch.gitlabViewerLogin = null;
        patch.gitlabAuthMode = gitlabToken ? 'token' : 'session';
        patch.gitlabTruncated = false;
        patch.gitlabDebug = null;
      }
    }

    await writeLastSync(patch);
  });

  if (targetGeneration !== syncGeneration) return;

  const enrichTasks = [];
  if (shouldEnrichGh) {
    enrichTasks.push(
      enrichInBackground(ghViewerForEnrich, activeGhForEnrich, targetGeneration, {
        bypassCache: forceRefresh,
      }).catch(() => {})
    );
  }
  if (shouldEnrichGl) {
    enrichTasks.push(
      enrichGitLabInBackground(
        glOriginForEnrich,
        glViewerForEnrich,
        gitlabToken,
        activeGlForEnrich,
        targetGeneration,
        { bypassCache: forceRefresh }
      ).catch(() => {})
    );
  }

  if (enrichTasks.length > 0) {
    // On manual Refresh, wait for enrichment so the spinner completes with
    // updated stack order, CI checks, and approvals immediately.
    if (forceRefresh) {
      await Promise.all(enrichTasks);
    } else {
      Promise.all(enrichTasks).catch(() => {});
    }
  }
}

async function enrichInBackground(
  viewerLogin,
  activePrs,
  expectedGeneration,
  { bypassCache = false } = {}
) {
  const statusCache = await readStatusCache(viewerLogin);
  const { prs: enriched, statusCache: nextCache } = await enrichSessionPrStatuses(
    activePrs,
    statusCache,
    { bypassCache }
  );

  let updated = false;
  await withMutationLock(async () => {
    if (expectedGeneration !== syncGeneration) return;

    const lastSync = await readLastSync();
    if (lastSync.viewerLogin !== viewerLogin || lastSync.authMode !== 'session') return;

    await writeStatusCache(viewerLogin, nextCache);

    const byKey = new Map(enriched.map((p) => [p.key, p]));
    const updatedAll = lastSync.allPrs.map((pr) => {
      const e = byKey.get(pr.key);
      if (!e) return pr;
      const curVer = pr.updatedAt || pr.createdAt || null;
      const enrichedVer = e.updatedAt || e.createdAt || null;
      if (curVer !== enrichedVer) return pr;
      if (
        e.ciStatus !== pr.ciStatus ||
        e.reviewDecision !== pr.reviewDecision ||
        e.baseRefName !== pr.baseRefName ||
        e.headRefName !== pr.headRefName ||
        e.headRepoFullName !== pr.headRepoFullName ||
        e.stackId !== pr.stackId ||
        e.stackPosition !== pr.stackPosition ||
        e.stackSize !== pr.stackSize
      ) {
        updated = true;
        return {
          ...pr,
          ciStatus: e.ciStatus,
          reviewDecision: e.reviewDecision,
          baseRefName: e.baseRefName,
          headRefName: e.headRefName,
          headRepoFullName: e.headRepoFullName,
          stackId: e.stackId,
          stackPosition: e.stackPosition,
          stackSize: e.stackSize,
        };
      }
      return pr;
    });

    if (updated) {
      const branchCount = updatedAll.filter((p) => p.baseRefName && p.headRefName).length;
      await writeLastSync({
        allPrs: updatedAll,
        debug: {
          ...(lastSync.debug || {}),
          branches: `${branchCount}/${updatedAll.length}`,
        },
      });
    }
  });

  if (updated && expectedGeneration === syncGeneration) {
    await broadcastUiState();
  }
}

async function enrichGitLabInBackground(
  origin,
  viewerLogin,
  token,
  activeMrs,
  expectedGeneration,
  { bypassCache = false } = {}
) {
  const statusCache = await readGitLabStatusCache(origin, viewerLogin);
  const { prs: enriched, statusCache: nextCache } = await enrichGitLabMrStatuses(
    activeMrs,
    statusCache,
    { origin, token, bypassCache }
  );

  let updated = false;
  await withMutationLock(async () => {
    if (expectedGeneration !== syncGeneration) return;

    const lastSync = await readLastSync();
    if (lastSync.gitlabViewerLogin !== viewerLogin || lastSync.gitlabOrigin !== origin) return;

    await writeGitLabStatusCache(origin, viewerLogin, nextCache);

    const byKey = new Map(enriched.map((m) => [m.key, m]));
    const updatedAll = (lastSync.gitlabPrs || []).map((mr) => {
      const e = byKey.get(mr.key);
      if (!e) return mr;
      const curVer = mr.updatedAt || mr.createdAt || null;
      const enrichedVer = e.updatedAt || e.createdAt || null;
      if (curVer !== enrichedVer) return mr;
      if (e.ciStatus !== mr.ciStatus || e.reviewDecision !== mr.reviewDecision) {
        updated = true;
        return {
          ...mr,
          ciStatus: e.ciStatus,
          reviewDecision: e.reviewDecision,
        };
      }
      return mr;
    });

    if (updated) {
      await writeLastSync({ gitlabPrs: updatedAll });
    }
  });

  if (updated && expectedGeneration === syncGeneration) {
    await broadcastUiState();
  }
}

function requestSync({ invalidateInFlight = false, forceRefresh = false } = {}) {
  if (invalidateInFlight) {
    syncGeneration += 1;
  }

  if (activeSyncPromise) {
    pendingSync = true;
    pendingForceRefresh = pendingForceRefresh || forceRefresh;
    return activeSyncPromise.then(() =>
      activeSyncPromise ? activeSyncPromise : buildUiPayload()
    );
  }

  let runForceRefresh = forceRefresh;
  const runner = (async () => {
    try {
      let shouldRun = true;
      while (shouldRun) {
        shouldRun = false;
        const curForce = runForceRefresh;
        runForceRefresh = false;
        // Distinct generation for every sync execution prevents overlapping
        // background enrichment jobs from overwriting newer snapshots.
        syncGeneration += 1;
        const gen = syncGeneration;

        try {
          await executeSyncOnce(gen, { forceRefresh: curForce });
        } catch (err) {
          await withMutationLock(async () => {
            if (gen !== syncGeneration) return;
            await writeLastSync({
              error: err?.message || String(err),
              errorCode: err?.code || 'UNKNOWN_ERROR',
            });
          });
        }

        if (pendingSync) {
          pendingSync = false;
          runForceRefresh = pendingForceRefresh;
          pendingForceRefresh = false;
          shouldRun = true;
        }
      }
    } finally {
      activeSyncPromise = null;
    }

    // Broadcast and return final settled state (`syncing: false`)
    return broadcastUiState();
  })();

  activeSyncPromise = runner;
  return runner;
}

// --- Lifecycle & Events ---

async function initializeWorker() {
  try {
    if (chrome.sidePanel?.setPanelBehavior) {
      await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
    }
  } catch {
    // Ignore on unsupported Chrome versions
  }

  const { settings } = await readSettingsAndTokens();
  await ensureSyncAlarm(settings);
  if (settings.enabled) {
    await requestSync();
  } else {
    await broadcastUiState();
  }
}

chrome.runtime.onInstalled.addListener(() => {
  initializeWorker().catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  initializeWorker().catch(() => {});
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === SYNC_ALARM_NAME || alarm.name === DEBOUNCE_ALARM_NAME) {
    requestSync().catch(() => {});
  }
});

chrome.tabs.onActivated.addListener(() => {
  broadcastTabHighlight().catch(() => {});
});

chrome.tabs.onRemoved.addListener(() => {
  broadcastTabHighlight().catch(() => {});
});

chrome.windows.onFocusChanged.addListener((windowId) => {
  if (windowId !== chrome.windows.WINDOW_ID_NONE) {
    broadcastTabHighlight().catch(() => {});
  }
});

chrome.tabs.onUpdated.addListener(async (_tabId, changeInfo, tab) => {
  if (changeInfo.url !== undefined || changeInfo.status === 'complete') {
    broadcastTabHighlight().catch(() => {});
  }

  if (changeInfo.status === 'complete' && tab.active) {
    const [{ settings }, lastSync] = await Promise.all([
      readSettingsAndTokens(),
      readLastSync(),
    ]);
    const parsed = parseItemUrl(tab.url || '', {
      gitlabOrigin: settings.gitlabEnabled ? settings.gitlabUrl : null,
    });
    if (parsed) {
      const elapsed = Date.now() - (lastSync.lastSyncedAt || 0);
      if (settings.enabled && elapsed > 30_000) {
        await chrome.alarms.create(DEBOUNCE_ALARM_NAME, { delayInMinutes: 0.5 });
      }
    }
  }
});

// --- Sidebar <-> Worker Message Bridge ---

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string') return false;

  (async () => {
    try {
      switch (msg.type) {
        case 'GET_STATE': {
          const payload = await buildUiPayload();
          sendResponse({ ok: true, ...payload });
          break;
        }

        case 'SYNC_NOW': {
          const { settings } = await readSettingsAndTokens();
          if (!settings.enabled) {
            const payload = await buildUiPayload();
            sendResponse({ ok: true, ...payload });
            break;
          }
          const payload = await requestSync({ forceRefresh: Boolean(msg.forceRefresh) });
          sendResponse({ ok: true, ...payload });
          break;
        }

        case 'UPDATE_SETTINGS': {
          const patch = msg.patch || {};
          if ('extraQuery' in patch) {
            const validation = validateExtraQuery(patch.extraQuery);
            if (!validation.ok) {
              sendResponse({ ok: false, error: validation.error });
              return;
            }
          }
          if ('gitlabUrl' in patch) {
            const glValidation = normalizeGitLabOrigin(patch.gitlabUrl);
            if (!glValidation.ok) {
              sendResponse({ ok: false, error: glValidation.error });
              return;
            }
          }

          let prevSettings;
          let nextSettings;
          await withMutationLock(async () => {
            const cur = await readSettingsAndTokens();
            prevSettings = cur.settings;
            nextSettings = sanitizeSettingsPatch(patch, prevSettings);
            await chrome.storage.local.set({ [STORAGE_KEYS.SETTINGS]: nextSettings });
            if (prevSettings.gitlabEnabled && !nextSettings.gitlabEnabled) {
              await writeLastSync({
                gitlabPrs: [],
                gitlabError: null,
                gitlabErrorCode: null,
                gitlabTruncated: false,
                gitlabDebug: null,
              });
            }
          });

          if (
            !nextSettings.includeAuthored &&
            !nextSettings.includeReviewRequested &&
            !nextSettings.includeAssigned
          ) {
            await withMutationLock(async () => {
              await chrome.storage.local.set({ [STORAGE_KEYS.SETTINGS]: prevSettings });
            });
            sendResponse({
              ok: false,
              error: 'Enable at least one PR category (Authored, Review requested, or Assigned).',
            });
            return;
          }

          const alarmChanged =
            prevSettings.enabled !== nextSettings.enabled ||
            prevSettings.syncIntervalMinutes !== nextSettings.syncIntervalMinutes;
          if (alarmChanged) {
            await ensureSyncAlarm(nextSettings, { forceReset: true });
          }

          if (!nextSettings.enabled) {
            syncGeneration += 1;
            const payload = await broadcastUiState();
            sendResponse({ ok: true, ...payload });
            break;
          }

          const fetchSettingChanged =
            prevSettings.includeAuthored !== nextSettings.includeAuthored ||
            prevSettings.includeReviewRequested !== nextSettings.includeReviewRequested ||
            prevSettings.includeAssigned !== nextSettings.includeAssigned ||
            prevSettings.includeDrafts !== nextSettings.includeDrafts ||
            prevSettings.extraQuery !== nextSettings.extraQuery ||
            prevSettings.gitlabEnabled !== nextSettings.gitlabEnabled ||
            prevSettings.gitlabUrl !== nextSettings.gitlabUrl ||
            !prevSettings.enabled;

          if (fetchSettingChanged) {
            const payload = await requestSync({ invalidateInFlight: true });
            sendResponse({ ok: true, ...payload });
          } else {
            const payload = await broadcastUiState();
            sendResponse({ ok: true, ...payload });
          }
          break;
        }

        case 'SET_TOKEN': {
          const trimmed = typeof msg.token === 'string' ? msg.token.trim() : '';
          if (!trimmed) {
            sendResponse({ ok: false, error: 'Token is empty.' });
            return;
          }
          let enabled = true;
          await withMutationLock(async () => {
            syncGeneration += 1;
            const cur = await readSettingsAndTokens();
            enabled = cur.settings.enabled;
            await chrome.storage.local.set({ [STORAGE_KEYS.TOKEN]: trimmed });
            // Clear only GitHub's prior account metadata atomically
            await writeLastSync({
              allPrs: [],
              viewerLogin: null,
              authMode: 'token',
              truncated: false,
              error: null,
              errorCode: null,
              debug: null,
            });
          });
          const payload = enabled
            ? await requestSync({ invalidateInFlight: true })
            : await broadcastUiState();
          sendResponse({ ok: true, ...payload });
          break;
        }

        case 'CLEAR_TOKEN': {
          let enabled = true;
          await withMutationLock(async () => {
            syncGeneration += 1;
            const cur = await readSettingsAndTokens();
            enabled = cur.settings.enabled;
            await chrome.storage.local.remove(STORAGE_KEYS.TOKEN);
            await writeLastSync({
              allPrs: [],
              viewerLogin: null,
              authMode: 'session',
              truncated: false,
              error: null,
              errorCode: null,
              debug: null,
            });
          });
          const payload = enabled
            ? await requestSync({ invalidateInFlight: true })
            : await broadcastUiState();
          sendResponse({ ok: true, ...payload });
          break;
        }

        case 'TEST_TOKEN': {
          const res = await testGitHubToken(msg.token);
          sendResponse(res);
          break;
        }

        case 'SET_GITLAB_TOKEN': {
          const trimmed = typeof msg.token === 'string' ? msg.token.trim() : '';
          if (!trimmed) {
            sendResponse({ ok: false, error: 'Token is empty.' });
            return;
          }
          let shouldSync = true;
          await withMutationLock(async () => {
            syncGeneration += 1;
            const cur = await readSettingsAndTokens();
            shouldSync = cur.settings.enabled && cur.settings.gitlabEnabled;
            await chrome.storage.local.set({ [STORAGE_KEYS.GITLAB_TOKEN]: trimmed });
            await writeLastSync({
              gitlabPrs: [],
              gitlabViewerLogin: null,
              gitlabAuthMode: 'token',
              gitlabTruncated: false,
              gitlabError: null,
              gitlabErrorCode: null,
              gitlabDebug: null,
            });
          });
          const payload = shouldSync
            ? await requestSync({ invalidateInFlight: true })
            : await broadcastUiState();
          sendResponse({ ok: true, ...payload });
          break;
        }

        case 'CLEAR_GITLAB_TOKEN': {
          let shouldSync = true;
          await withMutationLock(async () => {
            syncGeneration += 1;
            const cur = await readSettingsAndTokens();
            shouldSync = cur.settings.enabled && cur.settings.gitlabEnabled;
            await chrome.storage.local.remove(STORAGE_KEYS.GITLAB_TOKEN);
            await writeLastSync({
              gitlabPrs: [],
              gitlabViewerLogin: null,
              gitlabAuthMode: 'session',
              gitlabTruncated: false,
              gitlabError: null,
              gitlabErrorCode: null,
              gitlabDebug: null,
            });
          });
          const payload = shouldSync
            ? await requestSync({ invalidateInFlight: true })
            : await broadcastUiState();
          sendResponse({ ok: true, ...payload });
          break;
        }

        case 'TEST_GITLAB_TOKEN': {
          const { settings } = await readSettingsAndTokens();
          const targetUrl = typeof msg.gitlabUrl === 'string' && msg.gitlabUrl.trim()
            ? msg.gitlabUrl
            : settings.gitlabUrl;
          const res = await testGitLabToken(targetUrl, msg.token);
          sendResponse(res);
          break;
        }

        case 'OPEN_OR_FOCUS_PR': {
          const prKey = typeof msg.key === 'string' ? msg.key : '';
          const [{ settings }, lastSync] = await Promise.all([
            readSettingsAndTokens(),
            readLastSync(),
          ]);
          const allItems = [...(lastSync.allPrs || []), ...(lastSync.gitlabPrs || [])];
          const pr = allItems.find((p) => p.key === prKey);
          if (!pr) {
            sendResponse({ ok: false, error: 'Pull request not found in current state.' });
            return;
          }
          const res = await focusOrOpenPr(pr, {
            background: Boolean(msg.background),
            gitlabOrigin: settings.gitlabEnabled ? settings.gitlabUrl : null,
          });
          await broadcastTabHighlight();
          sendResponse({ ok: true, ...res });
          break;
        }

        case 'TOGGLE_MUTE_PR': {
          const prKey = typeof msg.key === 'string' ? msg.key : '';
          if (!prKey) {
            sendResponse({ ok: false, error: 'Missing PR key.' });
            return;
          }
          await withMutationLock(async () => {
            const [{ settings }, lastSync] = await Promise.all([
              readSettingsAndTokens(),
              readLastSync(),
            ]);
            const isGl = isGitLabItemKey(prKey);
            const bucket = isGl
              ? gitlabBucketKey(settings.gitlabUrl, lastSync.gitlabViewerLogin)
              : viewerBucketKey(lastSync.viewerLogin);
            const dismissals = await readDismissals(bucket, { allowLegacy: !isGl });
            if (dismissals[prKey]) {
              delete dismissals[prKey];
            } else {
              const pool = isGl ? lastSync.gitlabPrs || [] : lastSync.allPrs || [];
              const targetPr = pool.find((p) => p.key === prKey);
              dismissals[prKey] = {
                mutedAt: Date.now(),
                updatedAtAtMute: targetPr?.updatedAt || null,
              };
            }
            await writeDismissals(bucket, dismissals);
          });
          const payload = await broadcastUiState();
          sendResponse({ ok: true, ...payload });
          break;
        }

        case 'CLEAR_MUTED': {
          await withMutationLock(async () => {
            const [{ settings }, lastSync] = await Promise.all([
              readSettingsAndTokens(),
              readLastSync(),
            ]);
            await writeDismissals(viewerBucketKey(lastSync.viewerLogin), {});
            if (settings.gitlabEnabled) {
              await writeDismissals(
                gitlabBucketKey(settings.gitlabUrl, lastSync.gitlabViewerLogin),
                {}
              );
            }
          });
          const payload = await broadcastUiState();
          sendResponse({ ok: true, ...payload });
          break;
        }

        default:
          sendResponse({ ok: false, error: `Unknown message type: ${msg.type}` });
      }
    } catch (err) {
      sendResponse({ ok: false, error: err?.message || String(err) });
    }
  })();

  return true;
});
