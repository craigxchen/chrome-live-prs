import {
  mergePrBuckets,
  normalizeGitLabOrigin,
  normalizeGitLabPipelineStatus,
  parseGitLabMergeRequests,
} from './pr-utils.js';

export class GitLabFetchError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'GitLabFetchError';
    this.code = code;
  }
}

const DEFAULT_TIMEOUT_MS = 15_000;
const ENRICH_TIMEOUT_MS = 10_000;
const MAX_GITLAB_PAGES = 4; // up to 200 MRs per category
export const GITLAB_STATUS_CACHE_TTL_MS = 5 * 60_000;
export const GITLAB_PENDING_CACHE_TTL_MS = 90_000;
export const GITLAB_STATUS_CACHE_SCHEMA_VERSION = 1;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildAuthFetchOptions(token) {
  const trimmed = (token || '').trim();
  if (trimmed) {
    return {
      method: 'GET',
      redirect: 'follow',
      headers: {
        'PRIVATE-TOKEN': trimmed,
        Accept: 'application/json',
      },
    };
  }
  return {
    method: 'GET',
    credentials: 'include',
    redirect: 'follow',
    headers: {
      Accept: 'application/json',
    },
  };
}

function isLoginRedirect(finalUrl) {
  if (!finalUrl) return false;
  try {
    const u = new URL(finalUrl);
    return u.pathname === '/users/sign_in' || u.pathname.startsWith('/users/sign_in/');
  } catch {
    return false;
  }
}

async function fetchBodyWithTimeout(url, options = {}, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, { ...options, signal: controller.signal });
    const contentType = resp.headers.get('content-type') || '';
    const nextPage = resp.headers.get('x-next-page') || '';
    const status = resp.status;
    const ok = resp.ok;
    const finalUrl = resp.url || url;
    const text = await resp.text();

    let json = null;
    let jsonError = false;
    if (text && contentType.includes('application/json')) {
      try {
        json = JSON.parse(text);
      } catch {
        jsonError = true;
      }
    }
    return { ok, status, contentType, nextPage, finalUrl, text, json, jsonError };
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw new GitLabFetchError(
        'TIMEOUT',
        `Request to GitLab timed out after ${Math.round(timeoutMs / 1000)}s.`
      );
    }
    throw new GitLabFetchError(
      'NETWORK_ERROR',
      `Could not reach GitLab: ${err?.message || 'network error'}`
    );
  } finally {
    clearTimeout(timer);
  }
}

async function fetchGitLabViewer(origin, { token = '' } = {}) {
  const hasToken = Boolean((token || '').trim());
  const resp = await fetchBodyWithTimeout(
    `${origin}/api/v4/user`,
    buildAuthFetchOptions(token)
  );

  if (resp.status === 429) {
    throw new GitLabFetchError(
      'RATE_LIMITED',
      'GitLab rate-limited requests temporarily. Increase sync interval or add a token.'
    );
  }
  if (resp.status === 401 || isLoginRedirect(resp.finalUrl)) {
    throw new GitLabFetchError(
      hasToken ? 'INVALID_TOKEN' : 'NOT_LOGGED_IN',
      hasToken
        ? 'GitLab rejected the Personal Access Token (401 Unauthorized).'
        : `Not signed in to GitLab (${new URL(origin).host}) in Chrome.`
    );
  }
  if (resp.status === 403) {
    throw new GitLabFetchError(
      hasToken ? 'INVALID_TOKEN' : 'NOT_LOGGED_IN',
      hasToken
        ? 'GitLab token lacks required read_api scope (403 Forbidden).'
        : `GitLab denied access (403). Sign in at ${new URL(origin).host} or add a token.`
    );
  }
  if (!resp.ok) {
    throw new GitLabFetchError(
      'HTTP_ERROR',
      `GitLab returned HTTP ${resp.status} while checking login.`
    );
  }
  if (!resp.contentType.includes('application/json') || resp.jsonError || !resp.json) {
    throw new GitLabFetchError(
      hasToken ? 'API_ERROR' : 'NOT_LOGGED_IN',
      hasToken
        ? 'GitLab returned an unexpected non-JSON response.'
        : `Not signed in to GitLab (${new URL(origin).host}) in Chrome.`
    );
  }

  const id = Number(resp.json.id);
  const username = typeof resp.json.username === 'string' ? resp.json.username.trim() : '';
  if (!Number.isFinite(id) || id <= 0 || !username) {
    throw new GitLabFetchError(
      hasToken ? 'API_ERROR' : 'NOT_LOGGED_IN',
      'Could not confirm signed-in GitLab user.'
    );
  }
  return { id, username };
}

async function fetchGitLabCategory(origin, { token = '', reason, searchParams }) {
  const hasToken = Boolean((token || '').trim());
  const allItems = [];
  let truncated = false;

  for (let page = 1; page <= MAX_GITLAB_PAGES; page++) {
    const params = new URLSearchParams(searchParams);
    params.set('per_page', '50');
    params.set('page', String(page));
    const url = `${origin}/api/v4/merge_requests?${params.toString()}`;

    let resp;
    for (let attempt = 0; attempt < 2; attempt++) {
      resp = await fetchBodyWithTimeout(url, buildAuthFetchOptions(token));
      if (resp.status === 429 && attempt === 0) {
        await sleep(1200);
        continue;
      }
      break;
    }

    if (resp.status === 429) {
      throw new GitLabFetchError(
        'RATE_LIMITED',
        'GitLab rate-limited merge request queries temporarily.'
      );
    }
    if (resp.status === 401 || isLoginRedirect(resp.finalUrl)) {
      throw new GitLabFetchError(
        hasToken ? 'INVALID_TOKEN' : 'NOT_LOGGED_IN',
        hasToken
          ? 'GitLab rejected the Personal Access Token (401 Unauthorized).'
          : `Not signed in to GitLab (${new URL(origin).host}) in Chrome.`
      );
    }
    if (!resp.ok) {
      throw new GitLabFetchError(
        'HTTP_ERROR',
        `GitLab API returned HTTP ${resp.status} for ${reason}.`
      );
    }
    if (!resp.contentType.includes('application/json') || resp.jsonError || !resp.json) {
      throw new GitLabFetchError('API_ERROR', 'GitLab API returned invalid JSON.');
    }

    const parsed = parseGitLabMergeRequests(resp.json, reason, origin);
    if (!parsed.valid) {
      throw new GitLabFetchError('API_ERROR', parsed.error);
    }
    allItems.push(...parsed.items);

    const nextPageNum = Number(resp.nextPage);
    if (Number.isFinite(nextPageNum) && nextPageNum > page) {
      if (page === MAX_GITLAB_PAGES) {
        truncated = true;
        break;
      }
    } else {
      break;
    }
  }

  return { items: allItems, truncated };
}

/**
 * Fetch open GitLab merge requests matching enabled categories using either
 * the user's Chrome GitLab session cookies or an optional GitLab PAT.
 */
export async function fetchOpenGitLabMergeRequests(settings, { token = '' } = {}) {
  const norm = normalizeGitLabOrigin(settings?.gitlabUrl);
  if (!norm.ok) {
    throw new GitLabFetchError('INVALID_URL', norm.error);
  }
  const origin = norm.origin;
  const trimmedToken = (token || '').trim();

  const categories = [];
  if (settings?.includeReviewRequested) categories.push('reviewRequested');
  if (settings?.includeAuthored) categories.push('authored');
  if (settings?.includeAssigned) categories.push('assigned');

  if (categories.length === 0) {
    return {
      mode: trimmedToken ? 'token' : 'session',
      origin,
      viewerLogin: null,
      allPrs: [],
      truncated: false,
      debug: {},
    };
  }

  const viewer = await fetchGitLabViewer(origin, { token: trimmedToken });
  const buckets = {};
  const debug = {};
  let truncated = false;

  for (const reason of categories) {
    const searchParams = {
      state: 'opened',
      order_by: 'updated_at',
      sort: 'desc',
    };
    if (!settings?.includeDrafts) {
      searchParams.wip = 'no';
    }
    if (reason === 'reviewRequested') {
      searchParams.scope = 'all';
      searchParams.reviewer_id = String(viewer.id);
    } else if (reason === 'authored') {
      searchParams.scope = 'created_by_me';
    } else if (reason === 'assigned') {
      searchParams.scope = 'assigned_to_me';
    }

    const res = await fetchGitLabCategory(origin, {
      token: trimmedToken,
      reason,
      searchParams,
    });
    buckets[reason] = res.items;
    truncated = truncated || res.truncated;
    debug[reason] = `${res.items.length} via GitLab${res.truncated ? ' (truncated)' : ''}`;
  }

  const allPrs = mergePrBuckets(buckets, settings);
  return {
    mode: trimmedToken ? 'token' : 'session',
    origin,
    viewerLogin: viewer.username,
    allPrs,
    truncated,
    debug,
  };
}

export function isGitLabStatusCacheEntryFresh(entry, versionKey, now = Date.now()) {
  if (!entry || entry.schemaVersion !== GITLAB_STATUS_CACHE_SCHEMA_VERSION) return false;
  if (entry.versionKey !== versionKey) return false;
  const age = now - (entry.fetchedAt || 0);
  if (age < 0) return false;
  const ttl =
    entry.ciStatus === 'PENDING' ? GITLAB_PENDING_CACHE_TTL_MS : GITLAB_STATUS_CACHE_TTL_MS;
  return age < ttl;
}

export function parseGitLabApprovalsJson(json) {
  if (!json || typeof json !== 'object') return null;
  const approvedBy = Array.isArray(json.approved_by) ? json.approved_by : [];
  if (approvedBy.length === 0) return null;
  // Require at least one explicit approval so projects with 0 required approvals
  // do not show every unreviewed MR as Approved.
  if (json.approved === true || json.approvals_left === 0 || json.approvals_left === undefined) {
    return 'APPROVED';
  }
  return null;
}

async function fetchSingleGitLabMrStatus(mr, origin, { token = '', timeoutMs = ENRICH_TIMEOUT_MS } = {}) {
  if (!mr.projectId) {
    return { ciStatus: mr.ciStatus ?? null, reviewDecision: null, detailOk: false, approvalsOk: false, rateLimited: false };
  }

  let rateLimited = false;
  let ciStatus = mr.ciStatus ?? null;
  let reviewDecision = null;
  let detailOk = false;
  let approvalsOk = false;

  const opts = buildAuthFetchOptions(token);
  const base = `${origin}/api/v4/projects/${encodeURIComponent(String(mr.projectId))}/merge_requests/${mr.number}`;

  await Promise.all([
    fetchBodyWithTimeout(base, opts, { timeoutMs })
      .then((res) => {
        if (res.status === 429) {
          rateLimited = true;
          return;
        }
        if (res.ok && res.json && !res.jsonError) {
          const fromPipeline = normalizeGitLabPipelineStatus(
            res.json.head_pipeline?.status || res.json.pipeline?.status || null
          );
          ciStatus =
            fromPipeline ||
            (res.json.detailed_merge_status === 'ci_still_running' ? 'PENDING' : null);
          detailOk = true;
        }
      })
      .catch(() => {}),
    fetchBodyWithTimeout(`${base}/approvals`, opts, { timeoutMs })
      .then((res) => {
        if (res.status === 429) {
          rateLimited = true;
          return;
        }
        if (res.ok && res.json && !res.jsonError) {
          reviewDecision = parseGitLabApprovalsJson(res.json);
          approvalsOk = true;
        } else if (res.status === 404) {
          // Some self-hosted CE instances do not expose /approvals; treat as no approval data.
          approvalsOk = true;
        }
      })
      .catch(() => {}),
  ]);

  return { ciStatus, reviewDecision, detailOk, approvalsOk, rateLimited };
}

/**
 * Enrich active GitLab MRs with head pipeline CI status and approval state.
 */
export async function enrichGitLabMrStatuses(
  mrs,
  statusCache = {},
  {
    origin = 'https://gitlab.com',
    token = '',
    now = Date.now(),
    timeoutMs = ENRICH_TIMEOUT_MS,
    bypassCache = false,
  } = {}
) {
  const norm = normalizeGitLabOrigin(origin);
  const resolvedOrigin = norm.ok ? norm.origin : 'https://gitlab.com';
  const nextCache = {};
  const toFetch = [];
  const enriched = (mrs || []).map((mr) => ({ ...mr }));

  for (const mr of enriched) {
    const versionKey = mr.updatedAt || mr.createdAt || null;
    const cached = statusCache[mr.key];
    if (!bypassCache && isGitLabStatusCacheEntryFresh(cached, versionKey, now)) {
      mr.ciStatus = cached.ciStatus ?? null;
      mr.reviewDecision = cached.reviewDecision ?? null;
      nextCache[mr.key] = cached;
    } else {
      toFetch.push(mr);
    }
  }

  const CONCURRENCY = 3;
  let hitRateLimit = false;
  for (let i = 0; i < toFetch.length && !hitRateLimit; i += CONCURRENCY) {
    const batch = toFetch.slice(i, i + CONCURRENCY);
    await Promise.all(
      batch.map(async (mr) => {
        const res = await fetchSingleGitLabMrStatus(mr, resolvedOrigin, { token, timeoutMs });
        if (res.rateLimited) {
          hitRateLimit = true;
          return;
        }
        if (res.detailOk) {
          mr.ciStatus = res.ciStatus;
        }
        if (res.approvalsOk) {
          mr.reviewDecision = res.reviewDecision;
        }
        if (res.detailOk && res.approvalsOk) {
          nextCache[mr.key] = {
            schemaVersion: GITLAB_STATUS_CACHE_SCHEMA_VERSION,
            versionKey: mr.updatedAt || mr.createdAt || null,
            ciStatus: res.ciStatus,
            reviewDecision: res.reviewDecision,
            fetchedAt: now,
          };
        }
      })
    );
  }

  return { prs: enriched, statusCache: nextCache };
}

/**
 * Validate a GitLab Personal Access Token (`read_api` scope) against a host.
 */
export async function testGitLabToken(originUrl, token) {
  const norm = normalizeGitLabOrigin(originUrl);
  if (!norm.ok) {
    return { ok: false, error: norm.error };
  }
  const trimmed = (token || '').trim();
  if (!trimmed) {
    return { ok: false, error: 'Token is empty.' };
  }

  try {
    const viewer = await fetchGitLabViewer(norm.origin, { token: trimmed });
    const mrCheck = await fetchBodyWithTimeout(
      `${norm.origin}/api/v4/merge_requests?state=opened&scope=created_by_me&per_page=1`,
      buildAuthFetchOptions(trimmed)
    );
    if (mrCheck.status === 401 || mrCheck.status === 403) {
      return { ok: false, error: 'Token lacks read_api scope for merge requests.' };
    }
    if (!mrCheck.ok || mrCheck.jsonError || !Array.isArray(mrCheck.json)) {
      return { ok: false, error: `GitLab API returned HTTP ${mrCheck.status}.` };
    }
    return { ok: true, login: viewer.username, origin: norm.origin };
  } catch (err) {
    return { ok: false, error: err?.message || 'Could not reach GitLab.' };
  }
}
