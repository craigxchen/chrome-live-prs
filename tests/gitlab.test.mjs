import test from 'node:test';
import assert from 'node:assert/strict';
import {
  derivePrViews,
  normalizeGitLabOrigin,
  parseGitLabMrUrl,
  parseItemUrl,
  parseGitLabMergeRequests,
  sanitizeSettingsPatch,
} from '../src/pr-utils.js';
import {
  enrichGitLabMrStatuses,
  fetchOpenGitLabMergeRequests,
  GITLAB_STATUS_CACHE_SCHEMA_VERSION,
  parseGitLabApprovalsJson,
  testGitLabToken,
} from '../src/gitlab.js';

function jsonResponse(obj, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...extraHeaders },
  });
}

test('normalizeGitLabOrigin validates HTTPS origins and defaults empty values to gitlab.com', () => {
  assert.deepEqual(normalizeGitLabOrigin(''), { ok: true, origin: 'https://gitlab.com' });
  assert.deepEqual(normalizeGitLabOrigin('gitlab.example.com/group'), {
    ok: true,
    origin: 'https://gitlab.example.com',
  });
  assert.deepEqual(normalizeGitLabOrigin('https://GITLAB.COM/'), {
    ok: true,
    origin: 'https://gitlab.com',
  });
  assert.equal(normalizeGitLabOrigin('http://gitlab.example.com').ok, false);
  assert.equal(normalizeGitLabOrigin('not-a-host').ok, false);
});

test('parseGitLabMrUrl and parseItemUrl normalize subgroups, tabs, and origin isolation', () => {
  const mr = parseGitLabMrUrl(
    'https://gitlab.com/AcmeOrg/Platform/WebApp/-/merge_requests/42/diffs?view=inline#note_1',
    'https://gitlab.com'
  );
  assert.deepEqual(mr, {
    provider: 'gitlab',
    key: 'gitlab:gitlab.com:acmeorg/platform/webapp!42',
    owner: 'AcmeOrg/Platform',
    repo: 'WebApp',
    repoFullName: 'AcmeOrg/Platform/WebApp',
    number: 42,
    canonicalUrl: 'https://gitlab.com/AcmeOrg/Platform/WebApp/-/merge_requests/42',
  });

  // Legacy URL without /-/
  const legacy = parseGitLabMrUrl(
    'https://gitlab.com/acmeorg/platform/webapp/merge_requests/42',
    'https://gitlab.com'
  );
  assert.equal(legacy.key, mr.key);

  // Origin mismatch rejected
  assert.equal(
    parseGitLabMrUrl('https://gitlab.example.com/acme/app/-/merge_requests/1', 'https://gitlab.com'),
    null
  );

  // Unified parseItemUrl handles both GitHub and GitLab
  const gh = parseItemUrl('https://github.com/acme/app/pull/7', {
    gitlabOrigin: 'https://gitlab.com',
  });
  assert.equal(gh.provider, 'github');
  assert.equal(gh.key, 'acme/app#7');

  const gl = parseItemUrl('https://gitlab.com/acme/app/-/merge_requests/7', {
    gitlabOrigin: 'https://gitlab.com',
  });
  assert.equal(gl.provider, 'gitlab');
  assert.equal(gl.key, 'gitlab:gitlab.com:acme/app!7');
});

test('sanitizeSettingsPatch preserves valid gitlabEnabled/gitlabUrl and strips gitlabToken', () => {
  const clean = sanitizeSettingsPatch({
    gitlabEnabled: true,
    gitlabUrl: 'gitlab.example.com',
    gitlabToken: 'glpat-secret',
  });
  assert.equal(clean.gitlabEnabled, true);
  assert.equal(clean.gitlabUrl, 'https://gitlab.example.com');
  assert.equal('gitlabToken' in clean, false);
});

test('derivePrViews orders GitHub above GitLab and keeps provider stacks isolated', () => {
  const all = [
    {
      provider: 'gitlab',
      key: 'gitlab:gitlab.com:acme/app!10',
      repoFullName: 'acme/app',
      number: 10,
      title: 'PROJ-99 step 1',
      baseRefName: 'main',
      headRefName: 'feat/step-1',
      headRepoFullName: 'acme/app',
      updatedAt: '2026-12-18T12:00:00Z',
      reasons: ['reviewRequested'],
    },
    {
      provider: 'gitlab',
      key: 'gitlab:gitlab.com:acme/app!11',
      repoFullName: 'acme/app',
      number: 11,
      title: 'PROJ-99 step 2',
      baseRefName: 'feat/step-1',
      headRefName: 'feat/step-2',
      headRepoFullName: 'acme/app',
      updatedAt: '2026-12-18T12:05:00Z',
      reasons: ['authored'],
    },
    {
      provider: 'github',
      key: 'acme/app#1',
      repoFullName: 'acme/app',
      number: 1,
      title: 'PROJ-99 github PR',
      baseRefName: 'main',
      headRefName: 'feat/step-1',
      headRepoFullName: 'acme/app',
      updatedAt: '2026-12-18T10:00:00Z',
      reasons: ['authored'],
    },
  ];

  const { activePrs } = derivePrViews(all, { groupStackedPrs: true }, {});
  assert.deepEqual(
    activePrs.map((p) => p.key),
    [
      'acme/app#1',
      'gitlab:gitlab.com:acme/app!10',
      'gitlab:gitlab.com:acme/app!11',
    ]
  );
});

test('parseGitLabMergeRequests parses branch chains, fork isolation, drafts, and pipeline status', () => {
  const parsed = parseGitLabMergeRequests(
    [
      {
        iid: 5,
        project_id: 100,
        source_project_id: 100,
        target_project_id: 100,
        state: 'opened',
        draft: true,
        title: 'Draft: Add feature',
        web_url: 'https://gitlab.com/acme/repo/-/merge_requests/5',
        author: { username: 'alice' },
        target_branch: 'main',
        source_branch: 'feat/a',
        detailed_merge_status: 'ci_still_running',
        created_at: '2026-12-18T09:00:00Z',
        updated_at: '2026-12-18T10:00:00Z',
      },
      {
        iid: 6,
        project_id: 100,
        source_project_id: 999,
        target_project_id: 100,
        state: 'opened',
        draft: false,
        title: 'Fork contribution',
        web_url: 'https://gitlab.com/acme/repo/-/merge_requests/6',
        author: { username: 'bob' },
        target_branch: 'feat/a',
        source_branch: 'feat/b',
        head_pipeline: { status: 'failed' },
        created_at: '2026-12-18T09:00:00Z',
        updated_at: '2026-12-18T10:00:00Z',
      },
      {
        iid: 7,
        project_id: 100,
        state: 'merged',
        title: 'Already merged',
        web_url: 'https://gitlab.com/acme/repo/-/merge_requests/7',
      },
    ],
    'authored',
    'https://gitlab.com'
  );

  assert.equal(parsed.valid, true);
  assert.equal(parsed.items.length, 2);
  assert.equal(parsed.items[0].isDraft, true);
  assert.equal(parsed.items[0].ciStatus, 'PENDING');
  assert.equal(parsed.items[0].headRepoFullName, 'acme/repo');
  assert.equal(parsed.items[1].headRepoFullName, 'fork:999');
  assert.equal(parsed.items[1].ciStatus, 'FAILURE');
});

test('fetchOpenGitLabMergeRequests paginates, deduplicates categories, and reports 401 cleanly', async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const s = String(url);
    if (s === 'https://gitlab.com/api/v4/user') {
      return jsonResponse({ id: 42, username: 'alice' });
    }
    if (s.includes('reviewer_id=42') && s.includes('page=1')) {
      return jsonResponse(
        [
          {
            iid: 1,
            project_id: 10,
            source_project_id: 10,
            target_project_id: 10,
            state: 'opened',
            title: 'Review me',
            web_url: 'https://gitlab.com/acme/web/-/merge_requests/1',
            author: { username: 'bob' },
            target_branch: 'main',
            source_branch: 'bob/fix',
            updated_at: '2026-12-18T11:00:00Z',
          },
        ],
        200,
        { 'x-next-page': '2' }
      );
    }
    if (s.includes('reviewer_id=42') && s.includes('page=2')) {
      return jsonResponse([
        {
          iid: 2,
          project_id: 10,
          source_project_id: 10,
          target_project_id: 10,
          state: 'opened',
          title: 'Second page MR',
          web_url: 'https://gitlab.com/acme/web/-/merge_requests/2',
          author: { username: 'carol' },
          target_branch: 'main',
          source_branch: 'carol/feat',
          updated_at: '2026-12-18T10:00:00Z',
        },
      ]);
    }
    if (s.includes('scope=created_by_me')) {
      return jsonResponse([
        {
          iid: 1,
          project_id: 10,
          source_project_id: 10,
          target_project_id: 10,
          state: 'opened',
          title: 'Review me',
          web_url: 'https://gitlab.com/acme/web/-/merge_requests/1',
          author: { username: 'alice' },
          target_branch: 'main',
          source_branch: 'bob/fix',
          updated_at: '2026-12-18T11:00:00Z',
        },
      ]);
    }
    throw new Error(`Unexpected URL: ${s}`);
  };

  try {
    const res = await fetchOpenGitLabMergeRequests({
      gitlabUrl: 'https://gitlab.com',
      includeReviewRequested: true,
      includeAuthored: true,
      includeAssigned: false,
      includeDrafts: true,
    });
    assert.equal(res.viewerLogin, 'alice');
    assert.equal(res.mode, 'session');
    assert.equal(res.allPrs.length, 2);
    const mr1 = res.allPrs.find((m) => m.number === 1);
    assert.deepEqual(mr1.reasons, ['reviewRequested', 'authored']);

    // Logged out -> NOT_LOGGED_IN in session mode, INVALID_TOKEN in token mode
    globalThis.fetch = async () => jsonResponse({ message: '401 Unauthorized' }, 401);
    await assert.rejects(
      () =>
        fetchOpenGitLabMergeRequests({
          gitlabUrl: 'https://gitlab.com',
          includeAuthored: true,
        }),
      (err) => err.code === 'NOT_LOGGED_IN'
    );
    await assert.rejects(
      () =>
        fetchOpenGitLabMergeRequests(
          { gitlabUrl: 'https://gitlab.com', includeAuthored: true },
          { token: 'glpat-bad' }
        ),
      (err) => err.code === 'INVALID_TOKEN'
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('parseGitLabApprovalsJson requires at least one explicit approval', () => {
  assert.equal(parseGitLabApprovalsJson({ approved: true, approved_by: [] }), null);
  assert.equal(
    parseGitLabApprovalsJson({ approved: true, approved_by: [{ user: { username: 'bob' } }] }),
    'APPROVED'
  );
  assert.equal(
    parseGitLabApprovalsJson({
      approved: false,
      approvals_left: 1,
      approved_by: [{ user: { username: 'bob' } }],
    }),
    null
  );
});

test('enrichGitLabMrStatuses caches pipeline and approval data and supports testGitLabToken', async () => {
  const origFetch = globalThis.fetch;
  const requested = [];
  globalThis.fetch = async (url, opts) => {
    const s = String(url);
    requested.push({ url: s, token: opts?.headers?.['PRIVATE-TOKEN'] || null });
    if (s.endsWith('/api/v4/user')) {
      return jsonResponse({ id: 7, username: 'dev' });
    }
    if (s.includes('/api/v4/merge_requests?state=opened')) {
      return jsonResponse([]);
    }
    if (s.endsWith('/projects/10/merge_requests/1')) {
      return jsonResponse({ head_pipeline: { status: 'success' } });
    }
    if (s.endsWith('/projects/10/merge_requests/1/approvals')) {
      return jsonResponse({ approved: true, approved_by: [{ user: { username: 'reviewer' } }] });
    }
    throw new Error(`Unexpected URL: ${s}`);
  };

  try {
    const now = 1_700_000_000_000;
    const mrs = [
      {
        provider: 'gitlab',
        projectId: 10,
        key: 'gitlab:gitlab.com:acme/web!1',
        number: 1,
        updatedAt: '2026-12-18T11:00:00Z',
        ciStatus: null,
        reviewDecision: null,
      },
      {
        provider: 'gitlab',
        projectId: 10,
        key: 'gitlab:gitlab.com:acme/web!2',
        number: 2,
        updatedAt: '2026-12-18T10:00:00Z',
        ciStatus: null,
        reviewDecision: null,
      },
    ];
    const initialCache = {
      'gitlab:gitlab.com:acme/web!2': {
        schemaVersion: GITLAB_STATUS_CACHE_SCHEMA_VERSION,
        versionKey: '2026-12-18T10:00:00Z',
        ciStatus: 'FAILURE',
        reviewDecision: null,
        fetchedAt: now - 5_000,
      },
    };

    const { prs: enriched, statusCache } = await enrichGitLabMrStatuses(mrs, initialCache, {
      origin: 'https://gitlab.com',
      now,
    });
    assert.equal(enriched[0].ciStatus, 'SUCCESS');
    assert.equal(enriched[0].reviewDecision, 'APPROVED');
    assert.equal(enriched[1].ciStatus, 'FAILURE');
    assert.equal(requested.length, 2);
    assert.equal(statusCache['gitlab:gitlab.com:acme/web!1'].reviewDecision, 'APPROVED');

    const tokenCheck = await testGitLabToken('https://gitlab.com', 'glpat-valid');
    assert.equal(tokenCheck.ok, true);
    assert.equal(tokenCheck.login, 'dev');
  } finally {
    globalThis.fetch = origFetch;
  }
});
