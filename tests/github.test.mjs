import test from 'node:test';
import assert from 'node:assert/strict';
import {
  enrichSessionPrStatuses,
  fetchOpenPullRequests,
  PENDING_CACHE_TTL_MS,
  STATUS_CACHE_SCHEMA_VERSION,
} from '../src/github.js';

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

function htmlResponse(html, status = 200) {
  return new Response(html, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  });
}

test('enrichSessionPrStatuses refreshes expired PENDING CI and retains fresh entries in nextCache', async () => {
  const origFetch = globalThis.fetch;
  const requestedUrls = [];
  globalThis.fetch = async (url) => {
    requestedUrls.push(String(url));
    if (String(url).endsWith('/checks')) {
      return jsonResponse({
        payload: {
          'pullRequestsChecksRoute.Main': {
            value: '<span data-favicon-override="https://github.githubassets.com/favicons/favicon-success.svg"></span>',
          },
        },
      });
    }
    if (String(url).endsWith('/pull/1')) {
      const embedded = {
        payload: {
          pullRequestsLayoutRoute: {
            pullRequest: {
              baseBranch: 'main',
              headBranch: 'feat/step-1',
              headRepositoryOwnerLogin: 'acme',
              headRepositoryName: 'app',
            },
          },
        },
      };
      return htmlResponse(
        `<script type="application/json" data-target="react-app.embeddedData">${JSON.stringify(embedded)}</script><h3>Reviewers</h3><div>No reviews yet</div><h3>Assignees</h3>`
      );
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  try {
    const now = 1_700_000_200_000;
    const prs = [
      {
        key: 'acme/app#1',
        url: 'https://github.com/acme/app/pull/1',
        createdAt: '2026-12-18T10:00:00Z',
        updatedAt: null,
      },
      {
        key: 'acme/app#2',
        url: 'https://github.com/acme/app/pull/2',
        createdAt: '2026-12-18T11:00:00Z',
        updatedAt: null,
      },
    ];

    const initialCache = {
      // Expired PENDING CI with null reviewDecision -> MUST refetch both and transition to SUCCESS
      'acme/app#1': {
        versionKey: '2026-12-18T10:00:00Z',
        ciStatus: 'PENDING',
        reviewDecision: null,
        baseRefName: 'old-base',
        headRefName: 'feat/step-1',
        headRepoFullName: 'acme/app',
        fetchedAt: now - PENDING_CACHE_TTL_MS - 1_000,
      },
      // Fresh v2 entry with both statuses populated -> MUST reuse and retain in nextCache without refetch
      'acme/app#2': {
        schemaVersion: STATUS_CACHE_SCHEMA_VERSION,
        versionKey: '2026-12-18T11:00:00Z',
        ciStatus: 'SUCCESS',
        reviewDecision: 'APPROVED',
        baseRefName: 'feat/step-1',
        headRefName: 'feat/step-2',
        headRepoFullName: 'acme/app',
        fetchedAt: now - 10_000,
      },
    };

    const { prs: enriched, statusCache } = await enrichSessionPrStatuses(prs, initialCache, { now });

    assert.equal(enriched[0].ciStatus, 'SUCCESS');
    assert.equal(enriched[0].baseRefName, 'main');
    assert.equal(enriched[0].headRefName, 'feat/step-1');
    assert.equal(enriched[1].ciStatus, 'SUCCESS');
    assert.equal(enriched[1].reviewDecision, 'APPROVED');
    assert.equal(enriched[1].baseRefName, 'feat/step-1');

    // Only PR #1 should have been fetched; PR #2 must stay retained in statusCache
    assert.equal(requestedUrls.length, 2);
    assert.ok(requestedUrls.every((u) => u.includes('/pull/1')));
    assert.equal(statusCache['acme/app#1'].ciStatus, 'SUCCESS');
    assert.equal(statusCache['acme/app#1'].baseRefName, 'main');
    assert.equal(statusCache['acme/app#2'].reviewDecision, 'APPROVED');

    // bypassCache: true (manual Refresh) forces refetch even for fresh cached entries
    requestedUrls.length = 0;
    await enrichSessionPrStatuses([prs[0]], statusCache, { now, bypassCache: true });
    assert.equal(requestedUrls.length, 2);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('enrichSessionPrStatuses applies PR page branch refs even if /checks fails', async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('/checks')) {
      return new Response('Not Found', { status: 404 });
    }
    const embedded = {
      payload: {
        pullRequestsLayoutRoute: {
          pullRequest: {
            baseBranch: 'main',
            headBranch: 'feat/draft-base',
            headRepositoryOwnerLogin: 'acme',
            headRepositoryName: 'app',
          },
        },
      },
    };
    return htmlResponse(
      `<script type="application/json" data-target="react-app.embeddedData">${JSON.stringify(embedded)}</script>`
    );
  };

  try {
    const { prs, statusCache } = await enrichSessionPrStatuses(
      [{ key: 'acme/app#9', url: 'https://github.com/acme/app/pull/9', createdAt: '2026-12-18T10:00:00Z' }],
      {}
    );
    assert.equal(prs[0].baseRefName, 'main');
    assert.equal(prs[0].headRefName, 'feat/draft-base');
    // Partial failure should NOT be cached as a full entry
    assert.equal('acme/app#9' in statusCache, false);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('enrichSessionPrStatuses does not cache failed responses', async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('Server error', { status: 500 });

  try {
    const { statusCache } = await enrichSessionPrStatuses(
      [{ key: 'acme/app#9', url: 'https://github.com/acme/app/pull/9', createdAt: '2026-12-18T10:00:00Z' }],
      {}
    );
    assert.equal('acme/app#9' in statusCache, false);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('fetchOpenPullRequests resolves active session login on every sync (account switch)', async () => {
  const origFetch = globalThis.fetch;
  let activeAccount = 'alice';
  const searchQueries = [];

  globalThis.fetch = async (url) => {
    const s = String(url);
    if (s === 'https://github.com/pulls') {
      return htmlResponse(`<html><head><meta name="user-login" content="${activeAccount}"></head></html>`);
    }
    if (s.startsWith('https://github.com/search?')) {
      searchQueries.push(decodeURIComponent(s));
      return jsonResponse({
        payload: {
          blackbirdSearchRoute: {
            logged_in: true,
            page_count: 1,
            result_count: 0,
            errors: [],
            results: [],
          },
        },
      });
    }
    throw new Error(`Unexpected URL: ${s}`);
  };

  try {
    const settings = { includeAuthored: true, includeReviewRequested: false, includeAssigned: false };
    const r1 = await fetchOpenPullRequests(settings);
    assert.equal(r1.viewerLogin, 'alice');
    assert.match(searchQueries[0], /author:alice/);

    // Switch browser GitHub account without logging out
    activeAccount = 'bob';
    const r2 = await fetchOpenPullRequests(settings);
    assert.equal(r2.viewerLogin, 'bob');
    assert.match(searchQueries[1], /author:bob/);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('enrichSessionPrStatuses times out if response body stalls after headers', async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (_url, { signal }) => ({
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': 'application/json' }),
    text: () =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          const err = new Error('Aborted');
          err.name = 'AbortError';
          reject(err);
        });
      }),
  });

  try {
    const start = Date.now();
    const { statusCache } = await enrichSessionPrStatuses(
      [{ key: 'acme/app#42', url: 'https://github.com/acme/app/pull/42', createdAt: '2026-12-18T10:00:00Z' }],
      {},
      { timeoutMs: 60 }
    );
    const elapsed = Date.now() - start;
    assert.ok(elapsed < 1000, `Expected body timeout quickly, took ${elapsed}ms`);
    assert.equal('acme/app#42' in statusCache, false);
  } finally {
    globalThis.fetch = origFetch;
  }
});
