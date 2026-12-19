import {
  enrichSessionPrStatuses,
  fetchOpenPullRequests,
  isStatusCacheEntryFresh,
  testGitHubToken,
} from './github.js';
import {
  DEFAULT_SETTINGS,
  derivePrViews,
  normalizeMutedMap,
  parsePrUrl,
  sanitizeSettingsPatch,
  validateExtraQuery,
} from './pr-utils.js';

const SYNC_ALARM_NAME = 'live-prs-sync';
const DEBOUNCE_ALARM_NAME = 'live-prs-debounced-sync';
const MAX_DISMISSALS_PER_VIEWER = 200;
const DISMISSAL_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;
const AUTH_FAILURE_CODES = new Set(['NOT_LOGGED_IN', 'INVALID_TOKEN']);

const STORAGE_KEYS = {
  SETTINGS: 'settings',
  TOKEN: 'githubToken',
  LAST_SYNC: 'lastSync',
  DISMISSALS: 'dismissalsByViewer',
  STATUS_CACHE: 'statusCacheByViewer',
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

async function readSettingsAndToken() {
  const res = await chrome.storage.local.get([STORAGE_KEYS.SETTINGS, STORAGE_KEYS.TOKEN]);
  const rawSettings = res[STORAGE_KEYS.SETTINGS] || {};
  let token = typeof res[STORAGE_KEYS.TOKEN] === 'string' ? res[STORAGE_KEYS.TOKEN] : '';

  if (!token && typeof rawSettings.githubToken === 'string' && rawSettings.githubToken.trim()) {
    token = rawSettings.githubToken.trim();
    const cleaned = sanitizeSettingsPatch(rawSettings, DEFAULT_SETTINGS);
    await chrome.storage.local.set({
      [STORAGE_KEYS.SETTINGS]: cleaned,
      [STORAGE_KEYS.TOKEN]: token,
    });
    return { settings: cleaned, token };
  }

  return {
    settings: sanitizeSettingsPatch(rawSettings, DEFAULT_SETTINGS),
    token: token.trim(),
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

async function replaceLastSync(patch = {}) {
  const next = { ...DEFAULT_LAST_SYNC, ...patch };
  await chrome.storage.local.set({ [STORAGE_KEYS.LAST_SYNC]: next });
  return next;
}

function viewerBucketKey(viewerLogin) {
  return viewerLogin ? viewerLogin.toLowerCase() : '_default';
}

async function readDismissals(viewerLogin) {
  const res = await chrome.storage.local.get([
    STORAGE_KEYS.DISMISSALS,
    STORAGE_KEYS.LEGACY_MUTED,
  ]);
  const byViewer = res[STORAGE_KEYS.DISMISSALS];
  const key = viewerBucketKey(viewerLogin);

  if (byViewer && typeof byViewer === 'object' && byViewer[key]) {
    return normalizeMutedMap(byViewer[key]);
  }
  if (res[STORAGE_KEYS.LEGACY_MUTED] && (!byViewer || !byViewer[key])) {
    return normalizeMutedMap(res[STORAGE_KEYS.LEGACY_MUTED]);
  }
  return {};
}

async function writeDismissals(viewerLogin, map) {
  const now = Date.now();
  const normalized = normalizeMutedMap(map);
  const entries = Object.entries(normalized)
    .filter(([, v]) => !v.mutedAt || now - v.mutedAt <= DISMISSAL_MAX_AGE_MS)
    .sort((a, b) => (b[1].mutedAt || 0) - (a[1].mutedAt || 0))
    .slice(0, MAX_DISMISSALS_PER_VIEWER);

  const pruned = Object.fromEntries(entries);
  const res = await chrome.storage.local.get(STORAGE_KEYS.DISMISSALS);
  const byViewer = { ...(res[STORAGE_KEYS.DISMISSALS] || {}) };
  byViewer[viewerBucketKey(viewerLogin)] = pruned;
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

// --- Open / Active GitHub Tab Awareness (uses host_permissions only — no "tabs" permission!) ---

async function getOpenTabSnapshot() {
  try {
    const [ghTabs, focusedWin] = await Promise.all([
      chrome.tabs.query({ url: 'https://github.com/*' }),
      chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null),
    ]);
    const openPrKeys = new Set();
    let activePrKey = null;

    for (const tab of ghTabs) {
      const parsed = parsePrUrl(tab.url || tab.pendingUrl || '');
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

async function focusOrOpenPr(pr, { background = false } = {}) {
  const ghTabs = await chrome.tabs.query({ url: 'https://github.com/*' });
  const existing = ghTabs.find((t) => {
    const parsed = parsePrUrl(t.url || t.pendingUrl || '');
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
  const [{ settings, token }, lastSync, tabSnap] = await Promise.all([
    readSettingsAndToken(),
    readLastSync(),
    getOpenTabSnapshot(),
  ]);
  const dismissals = await readDismissals(lastSync.viewerLogin);
  const { activePrs, mutedPrs } = derivePrViews(lastSync.allPrs, settings, dismissals);

  return {
    settings,
    hasToken: Boolean(token),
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
    },
  };
}

async function updateBadge(settings, uiState) {
  if (!settings.showBadge || !settings.enabled) {
    await chrome.action.setBadgeText({ text: '' });
    return;
  }

  if (
    uiState.errorCode === 'NOT_LOGGED_IN' ||
    uiState.errorCode === 'INVALID_TOKEN' ||
    uiState.errorCode === 'INVALID_QUERY'
  ) {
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

async function executeSyncOnce(targetGeneration, { forceRefresh = false } = {}) {
  const { settings, token } = await readSettingsAndToken();
  if (!settings.enabled) {
    return;
  }

  broadcastUiState().catch(() => {});

  const fetched = await fetchOpenPullRequests(settings, { token });

  let activePrsForEnrich = [];
  let shouldEnrich = false;

  await withMutationLock(async () => {
    // Recheck generation inside the lock so invalidated fetches never commit
    if (targetGeneration !== syncGeneration) return;

    const { settings: curSettings } = await readSettingsAndToken();
    if (!curSettings.enabled) return;

    const dismissals = await readDismissals(fetched.viewerLogin);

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

    const { activePrs, resurfacedKeys } = derivePrViews(allPrs, curSettings, dismissals);

    if (resurfacedKeys.length > 0) {
      const nextDismissals = { ...dismissals };
      for (const k of resurfacedKeys) delete nextDismissals[k];
      await writeDismissals(fetched.viewerLogin, nextDismissals);
    }

    await replaceLastSync({
      allPrs,
      lastSyncedAt: Date.now(),
      viewerLogin: fetched.viewerLogin,
      authMode: fetched.mode,
      truncated: Boolean(fetched.truncated),
      error: null,
      errorCode: null,
      debug: fetched.debug,
    });

    activePrsForEnrich = activePrs;
    shouldEnrich = fetched.mode === 'session' && activePrs.length > 0;
  });

  if (targetGeneration !== syncGeneration) return;

  if (shouldEnrich) {
    const enrichPromise = enrichInBackground(
      fetched.viewerLogin,
      activePrsForEnrich,
      targetGeneration,
      { bypassCache: forceRefresh }
    );
    // On manual Refresh, wait for branch-chain & status enrichment so the spinner
    // completes with the updated stack order and badges immediately.
    if (forceRefresh) {
      await enrichPromise.catch(() => {});
    } else {
      enrichPromise.catch(() => {});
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
            const errorCode = err?.code || 'UNKNOWN_ERROR';
            const errorMsg = err?.message || String(err);

            if (AUTH_FAILURE_CODES.has(errorCode)) {
              // Definitive auth failure: clear private PR metadata completely
              const { token } = await readSettingsAndToken();
              await replaceLastSync({
                authMode: token ? 'token' : 'session',
                error: errorMsg,
                errorCode,
              });
            } else {
              // Transient network/rate-limit error: preserve last good PR list
              await writeLastSync({
                error: errorMsg,
                errorCode,
              });
            }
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

  const { settings } = await readSettingsAndToken();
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

  if (changeInfo.status === 'complete') {
    const parsed = parsePrUrl(tab.url || '');
    if (parsed && tab.active) {
      const [{ settings }, lastSync] = await Promise.all([
        readSettingsAndToken(),
        readLastSync(),
      ]);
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
          const { settings } = await readSettingsAndToken();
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

          let prevSettings;
          let nextSettings;
          await withMutationLock(async () => {
            const cur = await readSettingsAndToken();
            prevSettings = cur.settings;
            nextSettings = sanitizeSettingsPatch(patch, prevSettings);
            await chrome.storage.local.set({ [STORAGE_KEYS.SETTINGS]: nextSettings });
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
            const cur = await readSettingsAndToken();
            enabled = cur.settings.enabled;
            await chrome.storage.local.set({ [STORAGE_KEYS.TOKEN]: trimmed });
            // Clear prior account's PR metadata atomically when credentials change
            await replaceLastSync({ authMode: 'token' });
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
            const cur = await readSettingsAndToken();
            enabled = cur.settings.enabled;
            await chrome.storage.local.remove(STORAGE_KEYS.TOKEN);
            // Clear PAT-sourced private PR metadata immediately on token removal
            await replaceLastSync({ authMode: 'session' });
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

        case 'OPEN_OR_FOCUS_PR': {
          const prKey = typeof msg.key === 'string' ? msg.key : '';
          const lastSync = await readLastSync();
          const pr = lastSync.allPrs.find((p) => p.key === prKey);
          if (!pr) {
            sendResponse({ ok: false, error: 'Pull request not found in current state.' });
            return;
          }
          const res = await focusOrOpenPr(pr, { background: Boolean(msg.background) });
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
            const lastSync = await readLastSync();
            const dismissals = await readDismissals(lastSync.viewerLogin);
            if (dismissals[prKey]) {
              delete dismissals[prKey];
            } else {
              const targetPr = lastSync.allPrs.find((p) => p.key === prKey);
              dismissals[prKey] = {
                mutedAt: Date.now(),
                updatedAtAtMute: targetPr?.updatedAt || null,
              };
            }
            await writeDismissals(lastSync.viewerLogin, dismissals);
          });
          const payload = await broadcastUiState();
          sendResponse({ ok: true, ...payload });
          break;
        }

        case 'CLEAR_MUTED': {
          await withMutationLock(async () => {
            const lastSync = await readLastSync();
            await writeDismissals(lastSync.viewerLogin, {});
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
