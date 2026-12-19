import {
  buildGitHubSearchQueries,
  detectLoggedOutHtml,
  mergePrBuckets,
  parseBlackbirdSearchJson,
  parseChecksRouteJson,
  parseGraphQLSearchPage,
  parsePullPageHtml,
  validateExtraQuery,
} from './pr-utils.js';

export class GitHubFetchError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'GitHubFetchError';
    this.code = code;
  }
}

const DEFAULT_TIMEOUT_MS = 15_000;
const ENRICH_TIMEOUT_MS = 10_000;
const MAX_GRAPHQL_PAGES = 4; // up to 200 PRs per category
const MAX_BLACKBIRD_PAGES = 5; // up to 50 PRs per category
export const STATUS_CACHE_TTL_MS = 5 * 60_000;
export const PENDING_CACHE_TTL_MS = 90_000;
export const STATUS_CACHE_SCHEMA_VERSION = 3;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Fetch and consume the response body under one shared AbortController deadline
 * so stalled response streams also time out cleanly.
 */
async function fetchBodyWithTimeout(url, options = {}, { mode = 'json', timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, { ...options, signal: controller.signal });
    const contentType = resp.headers.get('content-type') || '';
    const status = resp.status;
    const ok = resp.ok;
    const finalUrl = resp.url || url;

    if (mode === 'text') {
      const text = await resp.text();
      return { ok, status, contentType, finalUrl, text };
    }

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
    return { ok, status, contentType, finalUrl, text, json, jsonError };
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw new GitHubFetchError(
        'TIMEOUT',
        `Request to GitHub timed out after ${Math.round(timeoutMs / 1000)}s.`
      );
    }
    throw new GitHubFetchError(
      'NETWORK_ERROR',
      `Could not reach GitHub: ${err?.message || 'network error'}`
    );
  } finally {
    clearTimeout(timer);
  }
}

function extractUserLoginFromHtml(html) {
  if (!html) return null;
  const match = html.match(/<meta\s+name="user-login"\s+content="([^"]+)"/i);
  return match?.[1]?.trim() || null;
}

const GRAPHQL_SEARCH_QUERY = `
query LivePullRequestsPage($q: String!, $after: String) {
  viewer {
    login
  }
  search(query: $q, type: ISSUE, first: 50, after: $after) {
    pageInfo {
      hasNextPage
      endCursor
    }
    nodes {
      ... on PullRequest {
        number
        title
        url
        baseRefName
        headRefName
        isDraft
        reviewDecision
        updatedAt
        createdAt
        author {
          login
        }
        repository {
          nameWithOwner
        }
        headRepository {
          name
          nameWithOwner
        }
        headRepositoryOwner {
          login
        }
        commits(last: 1) {
          nodes {
            commit {
              statusCheckRollup {
                state
              }
            }
          }
        }
      }
    }
  }
}`;

async function fetchGraphQLCategory(token, q) {
  const allItems = [];
  let cursor = null;
  let viewerLogin = null;
  let truncated = false;

  for (let page = 1; page <= MAX_GRAPHQL_PAGES; page++) {
    const resp = await fetchBodyWithTimeout('https://api.github.com/graphql', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token.trim()}`,
        'Content-Type': 'application/json',
        Accept: 'application/vnd.github+json',
      },
      body: JSON.stringify({
        query: GRAPHQL_SEARCH_QUERY,
        variables: { q: q.query, after: cursor },
      }),
    });

    if (resp.status === 401) {
      throw new GitHubFetchError(
        'INVALID_TOKEN',
        'GitHub rejected the Personal Access Token (401 Unauthorized). Please check or regenerate it.'
      );
    }
    if (resp.status === 403 || resp.status === 429) {
      throw new GitHubFetchError(
        'RATE_LIMITED',
        'GitHub API rate limit or SSO authorization required (403/429). Check token permissions / SSO.'
      );
    }
    if (!resp.ok) {
      throw new GitHubFetchError('API_ERROR', `GitHub API returned HTTP ${resp.status}.`);
    }
    if (resp.jsonError || !resp.json) {
      throw new GitHubFetchError('API_ERROR', 'GitHub GraphQL returned invalid JSON.');
    }

    const parsed = parseGraphQLSearchPage(resp.json, q.reason);
    if (!parsed.valid) {
      throw new GitHubFetchError('API_ERROR', `GitHub GraphQL error: ${parsed.error}`);
    }

    if (!viewerLogin && parsed.viewerLogin) {
      viewerLogin = parsed.viewerLogin;
    }
    allItems.push(...parsed.items);

    if (parsed.pageInfo.hasNextPage && parsed.pageInfo.endCursor) {
      if (page === MAX_GRAPHQL_PAGES) {
        truncated = true;
        break;
      }
      cursor = parsed.pageInfo.endCursor;
    } else {
      break;
    }
  }

  return { viewerLogin, items: allItems, truncated };
}

async function fetchViaGraphQL(token, queries) {
  const buckets = {};
  const debug = {};
  let viewerLogin = null;
  let truncated = false;

  for (const q of queries) {
    const res = await fetchGraphQLCategory(token, q);
    if (!viewerLogin && res.viewerLogin) viewerLogin = res.viewerLogin;
    buckets[q.reason] = res.items;
    truncated = truncated || res.truncated;
    debug[q.reason] = `${res.items.length} via GraphQL${res.truncated ? ' (truncated)' : ''}`;
  }

  return { mode: 'token', viewerLogin, buckets, truncated, debug };
}

async function fetchViewerLoginFromSession() {
  const resp = await fetchBodyWithTimeout(
    'https://github.com/pulls',
    {
      method: 'GET',
      credentials: 'include',
      redirect: 'follow',
      headers: { Accept: 'text/html,application/xhtml+xml' },
    },
    { mode: 'text' }
  );

  if (resp.status === 429) {
    throw new GitHubFetchError(
      'RATE_LIMITED',
      'GitHub rate-limited requests temporarily. Increase sync interval or add a PAT.'
    );
  }

  if (resp.status === 401 || detectLoggedOutHtml(resp.text, resp.finalUrl)) {
    throw new GitHubFetchError(
      'NOT_LOGGED_IN',
      'Not signed in to GitHub in Chrome. Sign in at github.com or add a Personal Access Token.'
    );
  }
  if (!resp.ok) {
    throw new GitHubFetchError(
      'HTTP_ERROR',
      `GitHub returned HTTP ${resp.status} while checking session login.`
    );
  }

  const login = extractUserLoginFromHtml(resp.text);
  if (!login) {
    throw new GitHubFetchError(
      'NOT_LOGGED_IN',
      'Could not confirm signed-in GitHub user in Chrome. Sign in at github.com or add a PAT.'
    );
  }
  return login;
}

async function fetchBlackbirdCategory(q) {
  const allItems = [];
  let pageCount = 1;
  let truncated = false;

  for (let page = 1; page <= Math.min(pageCount, MAX_BLACKBIRD_PAGES); page++) {
    const pageParam = page > 1 ? `&p=${page}` : '';
    const searchUrl = `https://github.com/search?type=pullrequests&q=${encodeURIComponent(q.query)}${pageParam}`;

    let resp;
    for (let attempt = 0; attempt < 2; attempt++) {
      resp = await fetchBodyWithTimeout(searchUrl, {
        method: 'GET',
        credentials: 'include',
        redirect: 'follow',
        headers: { Accept: 'application/json' },
      });
      if (resp.status === 429 && attempt === 0) {
        await sleep(1200);
        continue;
      }
      break;
    }

    if (resp.status === 429) {
      throw new GitHubFetchError(
        'RATE_LIMITED',
        'GitHub rate-limited search requests temporarily. Increase sync interval or add a PAT.'
      );
    }
    if (resp.status === 401) {
      throw new GitHubFetchError(
        'NOT_LOGGED_IN',
        'Not signed in to GitHub in Chrome. Sign in at github.com or add a Personal Access Token.'
      );
    }
    if (!resp.ok) {
      throw new GitHubFetchError(
        'HTTP_ERROR',
        `GitHub search returned HTTP ${resp.status} for ${q.reason}.`
      );
    }

    if (!resp.contentType.includes('application/json')) {
      throw new GitHubFetchError(
        'UNSUPPORTED_RESPONSE',
        'GitHub search returned an unexpected non-JSON response. Please sign in or add a PAT.'
      );
    }
    if (resp.jsonError || !resp.json) {
      throw new GitHubFetchError(
        'UNSUPPORTED_RESPONSE',
        'GitHub search returned malformed JSON.'
      );
    }

    const parsed = parseBlackbirdSearchJson(resp.json, q.reason);
    if (!parsed.valid) {
      if (parsed.loggedOut) {
        throw new GitHubFetchError(
          'NOT_LOGGED_IN',
          'Not signed in to GitHub in Chrome. Sign in at github.com or add a Personal Access Token.'
        );
      }
      if (parsed.queryError) {
        throw new GitHubFetchError('INVALID_QUERY', parsed.error);
      }
      throw new GitHubFetchError('UNSUPPORTED_RESPONSE', parsed.error);
    }

    allItems.push(...parsed.items);
    pageCount = parsed.pageCount;
    if (parsed.warnLimited || pageCount > MAX_BLACKBIRD_PAGES) {
      truncated = true;
    }
    if (parsed.items.length === 0) break;
  }

  return { items: allItems, truncated };
}

async function fetchViaSession(settings) {
  // Always resolve the active browser session identity so GitHub account
  // switches immediately update queries, viewer identity, and scoped caches.
  const viewerLogin = await fetchViewerLoginFromSession();
  const queries = buildGitHubSearchQueries(settings, { identityLogin: viewerLogin });
  const buckets = {};
  const debug = {};
  let truncated = false;

  for (const q of queries) {
    const res = await fetchBlackbirdCategory(q);
    buckets[q.reason] = res.items;
    truncated = truncated || res.truncated;
    debug[q.reason] = `${res.items.length} via search${res.truncated ? ' (truncated)' : ''}`;
  }

  return { mode: 'session', viewerLogin, buckets, truncated, debug };
}

/**
 * Fetch all open PRs matching settings.
 */
export async function fetchOpenPullRequests(settings, { token = '' } = {}) {
  const validation = validateExtraQuery(settings?.extraQuery);
  if (!validation.ok) {
    throw new GitHubFetchError('INVALID_QUERY', validation.error);
  }

  const trimmedToken = (token || '').trim();
  const baseQueries = buildGitHubSearchQueries(settings);
  if (baseQueries.length === 0) {
    return {
      mode: trimmedToken ? 'token' : 'session',
      viewerLogin: null,
      allPrs: [],
      truncated: false,
      debug: {},
    };
  }

  const raw = trimmedToken
    ? await fetchViaGraphQL(trimmedToken, baseQueries)
    : await fetchViaSession(settings);

  const allPrs = mergePrBuckets(raw.buckets, settings);
  return {
    mode: raw.mode,
    viewerLogin: raw.viewerLogin,
    allPrs,
    truncated: raw.truncated,
    debug: raw.debug,
  };
}

export function isStatusCacheEntryFresh(entry, versionKey, now = Date.now()) {
  if (!entry || entry.schemaVersion !== STATUS_CACHE_SCHEMA_VERSION) return false;
  if (entry.versionKey !== versionKey) return false;
  const age = now - (entry.fetchedAt || 0);
  if (age < 0) return false;
  const ttl = entry.ciStatus === 'PENDING' ? PENDING_CACHE_TTL_MS : STATUS_CACHE_TTL_MS;
  return age < ttl;
}

async function fetchSinglePrStatus(pr, { timeoutMs = ENRICH_TIMEOUT_MS } = {}) {
  let rateLimited = false;
  let ciStatus = null;
  let reviewDecision = null;
  let baseRefName = null;
  let headRefName = null;
  let headRepoFullName = null;
  let stackId = null;
  let stackPosition = null;
  let stackSize = null;
  let checksOk = false;
  let pageOk = false;

  await Promise.all([
    fetchBodyWithTimeout(
      `${pr.url}/checks`,
      { method: 'GET', credentials: 'include', headers: { Accept: 'application/json' } },
      { mode: 'json', timeoutMs }
    )
      .then((res) => {
        if (res.status === 429) {
          rateLimited = true;
          return;
        }
        if (res.ok && res.json && !res.jsonError) {
          ciStatus = parseChecksRouteJson(res.json);
          checksOk = true;
        }
      })
      .catch(() => {}),
    fetchBodyWithTimeout(
      pr.url,
      { method: 'GET', credentials: 'include', headers: { Accept: 'text/html,application/xhtml+xml' } },
      { mode: 'text', timeoutMs }
    )
      .then((res) => {
        if (res.status === 429) {
          rateLimited = true;
          return;
        }
        if (res.ok && res.text && !detectLoggedOutHtml(res.text, res.finalUrl)) {
          const parsed = parsePullPageHtml(res.text);
          baseRefName = parsed.baseRefName;
          headRefName = parsed.headRefName;
          headRepoFullName = parsed.headRepoFullName;
          stackId = parsed.stackId;
          stackPosition = parsed.stackPosition;
          stackSize = parsed.stackSize;
          reviewDecision = parsed.reviewDecision;
          pageOk = true;
        }
      })
      .catch(() => {}),
  ]);

  return {
    ciStatus,
    reviewDecision,
    baseRefName,
    headRefName,
    headRepoFullName,
    stackId,
    stackPosition,
    stackSize,
    checksOk,
    pageOk,
    rateLimited,
  };
}

/**
 * Sole owner of session-mode CI, review, and git branch-chain caching and
 * freshness. Applies PR-page branch/review/stack data independently of `/checks`
 * so a PR without checks still gets exact stack ordering, retains fresh cache
 * entries, and stops early on HTTP 429.
 */
export async function enrichSessionPrStatuses(
  prs,
  statusCache = {},
  { now = Date.now(), timeoutMs = ENRICH_TIMEOUT_MS, bypassCache = false } = {}
) {
  const nextCache = {};
  const toFetch = [];
  const enriched = (prs || []).map((pr) => ({ ...pr }));

  for (const pr of enriched) {
    const versionKey = pr.updatedAt || pr.createdAt || null;
    const cached = statusCache[pr.key];

    if (!bypassCache && isStatusCacheEntryFresh(cached, versionKey, now)) {
      pr.ciStatus = cached.ciStatus ?? null;
      pr.reviewDecision = cached.reviewDecision ?? null;
      pr.baseRefName = cached.baseRefName ?? pr.baseRefName ?? null;
      pr.headRefName = cached.headRefName ?? pr.headRefName ?? null;
      pr.headRepoFullName = cached.headRepoFullName ?? pr.headRepoFullName ?? null;
      pr.stackId = cached.stackId ?? pr.stackId ?? null;
      pr.stackPosition = cached.stackPosition ?? pr.stackPosition ?? null;
      pr.stackSize = cached.stackSize ?? pr.stackSize ?? null;
      nextCache[pr.key] = cached;
    } else {
      toFetch.push(pr);
    }
  }

  const CONCURRENCY = 3;
  let hitRateLimit = false;
  for (let i = 0; i < toFetch.length && !hitRateLimit; i += CONCURRENCY) {
    const batch = toFetch.slice(i, i + CONCURRENCY);
    await Promise.all(
      batch.map(async (pr) => {
        const res = await fetchSinglePrStatus(pr, { timeoutMs });
        if (res.rateLimited) {
          hitRateLimit = true;
          return;
        }
        if (res.checksOk) {
          pr.ciStatus = res.ciStatus;
        }
        if (res.pageOk) {
          pr.reviewDecision = res.reviewDecision;
          pr.baseRefName = res.baseRefName;
          pr.headRefName = res.headRefName;
          pr.headRepoFullName = res.headRepoFullName;
          pr.stackId = res.stackId;
          pr.stackPosition = res.stackPosition;
          pr.stackSize = res.stackSize;
        }
        // Cache only when both succeeded (so a failed /checks retries on next sync,
        // while successful pageOk data is still applied to the live PR immediately).
        if (res.checksOk && res.pageOk) {
          nextCache[pr.key] = {
            schemaVersion: STATUS_CACHE_SCHEMA_VERSION,
            versionKey: pr.updatedAt || pr.createdAt || null,
            ciStatus: res.ciStatus,
            reviewDecision: res.reviewDecision,
            baseRefName: res.baseRefName,
            headRefName: res.headRefName,
            headRepoFullName: res.headRepoFullName,
            stackId: res.stackId,
            stackPosition: res.stackPosition,
            stackSize: res.stackSize,
            fetchedAt: now,
          };
        }
      })
    );
  }

  return { prs: enriched, statusCache: nextCache };
}

/**
 * Validate a GitHub Personal Access Token by verifying both viewer identity and
 * pull-request search access.
 */
export async function testGitHubToken(token) {
  const trimmed = (token || '').trim();
  if (!trimmed) {
    return { ok: false, error: 'Token is empty.' };
  }

  try {
    const resp = await fetchBodyWithTimeout('https://api.github.com/graphql', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${trimmed}`,
        'Content-Type': 'application/json',
        Accept: 'application/vnd.github+json',
      },
      body: JSON.stringify({
        query: `query TestToken {
          viewer { login }
          search(query: "is:open is:pr author:@me", type: ISSUE, first: 1) {
            issueCount
          }
        }`,
      }),
    });

    if (resp.status === 401) {
      return { ok: false, error: 'Invalid or expired token (401 Unauthorized).' };
    }
    if (resp.status === 403) {
      return { ok: false, error: 'Token lacks required access or SSO authorization (403).' };
    }
    if (!resp.ok || resp.jsonError || !resp.json) {
      return { ok: false, error: `GitHub API returned HTTP ${resp.status}.` };
    }

    const json = resp.json;
    if (Array.isArray(json.errors) && json.errors.length > 0) {
      return {
        ok: false,
        error: json.errors.map((e) => e.message).join('; '),
      };
    }
    const login = json?.data?.viewer?.login;
    if (!login) {
      return { ok: false, error: 'Could not verify viewer login.' };
    }

    return {
      ok: true,
      login,
      prCount: json?.data?.search?.issueCount ?? null,
    };
  } catch (err) {
    return { ok: false, error: err?.message || 'Network error reaching GitHub.' };
  }
}
