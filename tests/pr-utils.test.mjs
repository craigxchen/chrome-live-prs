import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildGitHubSearchQueries,
  derivePrViews,
  detectLoggedOutHtml,
  groupPrsIntoStacks,
  mergeAndFilterPrs,
  normalizeMutedMap,
  orderPrsWithStacks,
  parseBlackbirdSearchJson,
  parseChecksRouteJson,
  parseGraphQLSearchPage,
  parsePrUrl,
  parsePullPageHtml,
  parseSidebarPartialJson,
  parseStackPosition,
  sanitizeSettingsPatch,
  validateExtraQuery,
} from '../src/pr-utils.js';

test('parsePrUrl normalizes sub-pages, query params, hashes, and casing', () => {
  const a = parsePrUrl('https://github.com/AcmeOrg/WebApp/pull/42/files?w=1#diff-123');
  assert.deepEqual(a, {
    key: 'acmeorg/webapp#42',
    owner: 'AcmeOrg',
    repo: 'WebApp',
    repoFullName: 'AcmeOrg/WebApp',
    number: 42,
    canonicalUrl: 'https://github.com/AcmeOrg/WebApp/pull/42',
  });

  const b = parsePrUrl('https://github.com/acmeorg/webapp/pull/42/commits');
  assert.equal(b.key, a.key);

  assert.equal(parsePrUrl('https://github.com/acmeorg/webapp/issues/42'), null);
  assert.equal(parsePrUrl('https://github.com/pulls'), null);
  assert.equal(parsePrUrl('https://gitlab.com/acme/app/pull/42'), null);
  assert.equal(parsePrUrl('not-a-url'), null);
});

test('validateExtraQuery rejects conflicting qualifiers and URLs', () => {
  assert.equal(validateExtraQuery('org:acme -repo:acme/docs').ok, true);
  assert.equal(validateExtraQuery('').ok, true);
  assert.equal(validateExtraQuery('is:closed').ok, false);
  assert.equal(validateExtraQuery('org:acme is:merged').ok, false);
  assert.equal(validateExtraQuery('is:issue').ok, false);
  assert.equal(validateExtraQuery('https://github.com/pulls?q=foo').ok, false);
});

test('sanitizeSettingsPatch allowlists keys, clamps interval, and strips tokens', () => {
  const clean = sanitizeSettingsPatch({
    syncIntervalMinutes: 999,
    githubToken: 'ghp_secret',
    arbitraryKey: true,
    extraQuery: '  org:acme  ',
  });
  assert.equal(clean.syncIntervalMinutes, 60);
  assert.equal(clean.extraQuery, 'org:acme');
  assert.equal('githubToken' in clean, false);
  assert.equal('arbitraryKey' in clean, false);
});

test('manifest.json is valid Side Panel-only MV3 config and all assets exist', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));

  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.permissions.includes('tabs'), false);
  assert.equal(manifest.permissions.includes('tabGroups'), false);
  assert.equal(manifest.permissions.includes('offscreen'), false);
  assert.equal(manifest.permissions.includes('sidePanel'), true);
  assert.equal(manifest.action.default_popup, undefined);
  assert.ok(fs.existsSync(path.join(root, manifest.background.service_worker)));
  assert.ok(fs.existsSync(path.join(root, manifest.side_panel.default_path)));

  for (const iconPath of Object.values(manifest.icons)) {
    assert.ok(fs.existsSync(path.join(root, iconPath)), `Missing icon: ${iconPath}`);
  }
});

test('buildGitHubSearchQueries applies identityLogin only to built-in qualifiers, not extraQuery', () => {
  const qs = buildGitHubSearchQueries(
    {
      includeAuthored: true,
      includeReviewRequested: true,
      includeAssigned: true,
      includeDrafts: false,
      extraQuery: 'org:acme -author:@me-bot',
    },
    { identityLogin: 'octocat' }
  );
  assert.equal(qs.length, 3);
  assert.equal(qs[0].reason, 'reviewRequested');
  assert.match(qs[0].query, /org:acme -author:@me-bot review-requested:@me/);
  assert.equal(qs[1].reason, 'authored');
  assert.match(qs[1].query, /org:acme -author:@me-bot author:octocat/);
  assert.equal(qs[2].reason, 'assigned');
  assert.match(qs[2].query, /org:acme -author:@me-bot assignee:octocat/);
});

test('parseGraphQLSearchPage validates errors, extracts metadata, and returns pagination info', () => {
  const errPage = parseGraphQLSearchPage({
    data: { search: { nodes: [] } },
    errors: [{ message: 'Resource protected by organization SAML enforcement' }],
  }, 'authored');
  assert.equal(errPage.valid, false);
  assert.match(errPage.error, /SAML/);

  const okPage = parseGraphQLSearchPage({
    data: {
      viewer: { login: 'craig' },
      search: {
        pageInfo: { hasNextPage: true, endCursor: 'cursor_1' },
        nodes: [
          {
            number: 101,
            title: 'Add live sidebar',
            url: 'https://github.com/acme/app/pull/101',
            baseRefName: 'main',
            headRefName: 'feat/live-sidebar',
            isDraft: false,
            reviewDecision: 'APPROVED',
            updatedAt: '2026-12-17T10:00:00Z',
            createdAt: '2026-12-16T08:00:00Z',
            author: { login: 'alice' },
            repository: { nameWithOwner: 'acme/app' },
            headRepository: { name: 'app', nameWithOwner: 'acme/app' },
            commits: {
              nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }],
            },
          },
        ],
      },
    },
  }, 'reviewRequested');

  assert.equal(okPage.valid, true);
  assert.equal(okPage.viewerLogin, 'craig');
  assert.equal(okPage.pageInfo.hasNextPage, true);
  assert.equal(okPage.pageInfo.endCursor, 'cursor_1');
  assert.equal(okPage.items[0].ciStatus, 'SUCCESS');
  assert.equal(okPage.items[0].headRepoFullName, 'acme/app');
});

test('parseBlackbirdSearchJson strictly validates structure, errors, and keeps createdAt distinct from updatedAt', () => {
  assert.equal(parseBlackbirdSearchJson({}, 'authored').valid, false);

  const loggedOut = parseBlackbirdSearchJson({
    payload: { blackbirdSearchRoute: { logged_in: false, results: [] } },
  }, 'authored');
  assert.equal(loggedOut.valid, false);
  assert.equal(loggedOut.loggedOut, true);

  const queryErr = parseBlackbirdSearchJson({
    payload: { blackbirdSearchRoute: { logged_in: true, results: [], errors: ['bad qualifier'] } },
  }, 'authored');
  assert.equal(queryErr.valid, false);
  assert.equal(queryErr.queryError, true);

  const valid = parseBlackbirdSearchJson({
    payload: {
      blackbirdSearchRoute: {
        logged_in: true,
        page_count: 2,
        result_count: 15,
        errors: [],
        results: [
          {
            author_name: 'alice',
            number: 15252,
            state: 'open',
            merged: false,
            reviewable_state: 'draft',
            hl_title: 'Add <em>live</em> tab sync &amp; tests',
            created: '2026-12-18T14:02:19.000Z',
            repo: { repository: { owner_login: 'acme', name: 'app' } },
          },
          {
            author_name: 'alice',
            number: 15253,
            state: 'closed',
            merged: true,
            hl_title: 'Merged PR should be ignored',
            repo: { repository: { owner_login: 'acme', name: 'app' } },
          },
        ],
      },
    },
  }, 'reviewRequested');

  assert.equal(valid.valid, true);
  assert.equal(valid.pageCount, 2);
  assert.equal(valid.items.length, 1);
  assert.equal(valid.items[0].key, 'acme/app#15252');
  assert.equal(valid.items[0].title, 'Add live tab sync & tests');
  assert.equal(valid.items[0].isDraft, true);
  assert.equal(valid.items[0].createdAt, '2026-12-18T14:02:19.000Z');
  assert.equal(valid.items[0].updatedAt, null);
});

test('detectLoggedOutHtml identifies login redirects and sign-in pages', () => {
  assert.equal(detectLoggedOutHtml('<html></html>', 'https://github.com/login?return_to=%2Fpulls'), true);
  assert.equal(detectLoggedOutHtml('<title>Sign in to GitHub · GitHub</title>', 'https://github.com/pulls'), true);
  assert.equal(detectLoggedOutHtml('<title>Pull Requests</title>', 'https://github.com/pulls'), false);
});

test('mergeAndFilterPrs deduplicates, merges reasons, filters drafts/muted, and resurfaces only on real updatedAt', () => {
  const prShared = {
    key: 'acme/app#1',
    repoFullName: 'acme/app',
    number: 1,
    title: 'Shared PR',
    url: 'https://github.com/acme/app/pull/1',
    isDraft: false,
    updatedAt: '2026-12-17T08:00:00Z',
    reasons: ['authored'],
  };
  const prDraft = {
    key: 'acme/app#2',
    repoFullName: 'acme/app',
    number: 2,
    title: 'Draft PR',
    url: 'https://github.com/acme/app/pull/2',
    isDraft: true,
    updatedAt: '2026-12-17T12:00:00Z',
    reasons: ['authored'],
  };
  const prMuted = {
    key: 'acme/app#3',
    repoFullName: 'acme/app',
    number: 3,
    title: 'Noisy PR',
    url: 'https://github.com/acme/app/pull/3',
    isDraft: false,
    createdAt: '2026-12-18T15:00:00Z',
    updatedAt: null,
    reasons: ['reviewRequested'],
  };

  const res = mergeAndFilterPrs(
    {
      authored: [prShared, prDraft],
      reviewRequested: [{ ...prShared, reasons: ['reviewRequested'] }, prMuted],
    },
    { includeDrafts: false, sortOrder: 'priority', resurfaceDismissedOnUpdate: true },
    normalizeMutedMap({
      'acme/app#3': { mutedAt: Date.parse('2026-12-18T12:00:00Z'), updatedAtAtMute: null },
    })
  );

  assert.equal(res.activePrs.length, 1);
  assert.equal(res.activePrs[0].key, 'acme/app#1');
  assert.deepEqual(res.activePrs[0].reasons, ['reviewRequested', 'authored']);
  // prMuted has only createdAt (updatedAt: null), so it must NOT spuriously resurface
  assert.equal(res.mutedPrs.length, 1);
  assert.equal(res.mutedPrs[0].key, 'acme/app#3');

  // When a real updatedAt advances past updatedAtAtMute, it resurfaces
  const updatedRes = derivePrViews(
    [{ ...prMuted, updatedAt: '2026-12-18T16:00:00Z' }],
    { resurfaceDismissedOnUpdate: true },
    { 'acme/app#3': { mutedAt: Date.parse('2026-12-18T12:00:00Z'), updatedAtAtMute: '2026-12-18T11:55:00Z' } }
  );
  assert.equal(updatedRes.activePrs.length, 1);
  assert.deepEqual(updatedRes.resurfacedKeys, ['acme/app#3']);
});

test('derivePrViews reorders PRs immediately when sortOrder changes', () => {
  const prs = [
    {
      key: 'acme/app#1',
      repoFullName: 'acme/app',
      number: 1,
      title: 'Older review request',
      reasons: ['reviewRequested'],
      updatedAt: '2026-12-10T10:00:00Z',
    },
    {
      key: 'acme/app#2',
      repoFullName: 'acme/app',
      number: 2,
      title: 'Newer authored PR',
      reasons: ['authored'],
      updatedAt: '2026-12-18T10:00:00Z',
    },
  ];

  const byPriority = derivePrViews(prs, { sortOrder: 'priority', groupStackedPrs: false }, {});
  assert.deepEqual(byPriority.activePrs.map((p) => p.number), [1, 2]);

  const byUpdated = derivePrViews(prs, { sortOrder: 'updated', groupStackedPrs: false }, {});
  assert.deepEqual(byUpdated.activePrs.map((p) => p.number), [2, 1]);
});

test('groupPrsIntoStacks chains same-repo branches and ignores unrelated fork branches', () => {
  const prs = [
    {
      key: 'acme/app#303',
      repoFullName: 'acme/app',
      number: 303,
      title: 'PROJ-900 top of stack',
      baseRefName: 'feat/part-2',
      headRefName: 'feat/part-3',
      headRepoFullName: 'acme/app',
    },
    {
      key: 'acme/app#301',
      repoFullName: 'acme/app',
      number: 301,
      title: 'PROJ-900 base of stack',
      baseRefName: 'main',
      headRefName: 'feat/part-1',
      headRepoFullName: 'acme/app',
    },
    {
      // Fork PR using the same branch name must NOT stack onto acme/app#301
      key: 'acme/app#500',
      repoFullName: 'acme/app',
      number: 500,
      title: 'External fork contribution',
      baseRefName: 'feat/part-1',
      headRefName: 'patch-1',
      headRepoFullName: 'outsider/app',
    },
    {
      key: 'acme/app#302',
      repoFullName: 'acme/app',
      number: 302,
      title: 'PROJ-900 middle of stack',
      baseRefName: 'feat/part-1',
      headRefName: 'feat/part-2',
      headRepoFullName: 'acme/app',
    },
  ];

  const grouped = groupPrsIntoStacks(prs);
  assert.equal(grouped.length, 2);
  assert.equal(grouped[0].kind, 'stack');
  assert.equal(grouped[0].detection, 'branch');
  assert.deepEqual(grouped[0].prs.map((p) => p.number), [301, 302, 303]);
  assert.equal(grouped[1].kind, 'single');
  assert.equal(grouped[1].pr.number, 500);

  assert.deepEqual(orderPrsWithStacks(prs).map((p) => p.number), [301, 302, 303, 500]);
});

test('groupPrsIntoStacks groups same-repo ticket stacks in session mode without branch refs', () => {
  assert.deepEqual(parseStackPosition('PROJ-42 feat [2/5]'), { index: 2, total: 5 });

  const prs = [
    {
      key: 'acme/app#8073',
      repoFullName: 'acme/app',
      number: 8073,
      title: 'PROJ-356 feat(ui): add layout picker [2/2]',
    },
    {
      key: 'acme/cli#1747',
      repoFullName: 'acme/cli',
      number: 1747,
      title: 'PROJ-356 different repo should stay separate',
    },
    {
      key: 'acme/app#8072',
      repoFullName: 'acme/app',
      number: 8072,
      title: 'PROJ-356 feat(api): add task endpoints [1/2]',
    },
  ];

  const grouped = groupPrsIntoStacks(prs);
  assert.equal(grouped.length, 2);
  assert.equal(grouped[0].kind, 'stack');
  assert.equal(grouped[0].label, 'PROJ-356');
  assert.deepEqual(grouped[0].prs.map((p) => p.number), [8072, 8073]);
  assert.equal(grouped[1].kind, 'single');
  assert.equal(grouped[1].pr.key, 'acme/cli#1747');
});

test('parseChecksRouteJson and parseSidebarPartialJson extract CI and review statuses', () => {
  assert.equal(
    parseChecksRouteJson({
      payload: {
        'pullRequestsChecksRoute.Main': {
          value: '<span data-favicon-override="https://github.githubassets.com/favicons/favicon-success.svg"></span>',
        },
      },
    }),
    'SUCCESS'
  );
  assert.equal(
    parseChecksRouteJson({
      payload: {
        'pullRequestsChecksRoute.Main': {
          value: '<span data-favicon-override="https://github.githubassets.com/favicons/favicon-failure.svg"></span>',
        },
      },
    }),
    'FAILURE'
  );
  assert.equal(
    parseChecksRouteJson({
      payload: {
        'pullRequestsChecksRoute.Main': {
          value: '<span data-favicon-override="https://github.githubassets.com/favicons/favicon-pending.svg"></span>',
        },
      },
    }),
    'PENDING'
  );

  assert.equal(
    parseSidebarPartialJson({
      payload: {
        'pullRequestsConversationsRoute.Sidebar': {
          value: '<h3>Reviewers</h3><div>alice approved these changes</div><h3>Assignees</h3>',
        },
      },
    }),
    'APPROVED'
  );
  assert.equal(
    parseSidebarPartialJson({
      payload: {
        'pullRequestsConversationsRoute.Sidebar': {
          value: '<h3>Reviewers</h3><div>bob requested changes</div><h3>Assignees</h3>',
        },
      },
    }),
    'CHANGES_REQUESTED'
  );
  assert.equal(
    parseSidebarPartialJson({
      payload: {
        'pullRequestsConversationsRoute.Sidebar': {
          value: '<h3>Reviewers</h3><div>Awaiting requested review from carol</div><h3>Assignees</h3>',
        },
      },
    }),
    'REVIEW_REQUIRED'
  );
  assert.equal(
    parseSidebarPartialJson({
      payload: {
        'pullRequestsConversationsRoute.Sidebar': {
          value: '<h3>Reviewers</h3><div>bot left review comments</div><h3>Assignees</h3>',
        },
      },
    }),
    'COMMENTED'
  );
});

test('parsePullPageHtml extracts exact base/head branch refs and review status, enabling restack ordering', () => {
  const makePageHtml = (baseBranch, headBranch, reviewText = '') => {
    const embedded = {
      payload: {
        pullRequestsLayoutRoute: {
          pullRequest: {
            baseBranch,
            headBranch,
            headRepositoryOwnerLogin: 'acme',
            headRepositoryName: 'app',
          },
        },
      },
    };
    return `<html><body><script type="application/json" data-target="react-app.embeddedData">${JSON.stringify(embedded)}</script><h3>Reviewers</h3><div>${reviewText}</div><h3>Assignees</h3></body></html>`;
  };

  const p200 = parsePullPageHtml(makePageHtml('main', 'feat/step-1'));
  const p201 = parsePullPageHtml(makePageHtml('feat/step-1', 'feat/step-2'));
  const p100 = parsePullPageHtml(makePageHtml('feat/step-2', 'feat/step-3', 'alice approved these changes'));

  assert.equal(p200.baseRefName, 'main');
  assert.equal(p200.headRefName, 'feat/step-1');
  assert.equal(p200.headRepoFullName, 'acme/app');
  assert.equal(p100.reviewDecision, 'APPROVED');

  // Even though PR #100 has a lower number than #200 and #201, restacking it on top
  // of feat/step-2 orders the stack strictly as 200 (1/3) -> 201 (2/3) -> 100 (3/3).
  const grouped = groupPrsIntoStacks([
    { key: 'acme/app#100', repoFullName: 'acme/app', number: 100, title: 'PROJ-1 top [3/3]', ...p100 },
    { key: 'acme/app#200', repoFullName: 'acme/app', number: 200, title: 'PROJ-1 base', ...p200 },
    { key: 'acme/app#201', repoFullName: 'acme/app', number: 201, title: 'PROJ-1 mid', ...p201 },
  ]);

  assert.equal(grouped.length, 1);
  assert.equal(grouped[0].kind, 'stack');
  assert.equal(grouped[0].detection, 'branch');
  assert.deepEqual(grouped[0].prs.map((p) => p.number), [200, 201, 100]);

  // Classic GitHub HTML .base-ref / .head-ref fallback
  const classic = parsePullPageHtml(
    '<span class="commit-ref base-ref"><a href="/acme/app/tree/main">main</a></span>' +
      '<span class="commit-ref head-ref"><a href="/acme/app/tree/feat/classic">feat/classic</a></span>'
  );
  assert.equal(classic.baseRefName, 'main');
  assert.equal(classic.headRefName, 'feat/classic');

  // Native GitHub layout.stack preserves true 2/3 & 3/3 positions after 1/3 is merged
  const makeNativeStackHtml = (baseBranch, headBranch, stackId, position, size) => {
    const embedded = {
      payload: {
        pullRequestsLayoutRoute: {
          pullRequest: {
            baseBranch,
            headBranch,
            headRepositoryOwnerLogin: 'acme',
            headRepositoryName: 'app',
          },
          stack: { id: stackId, position, size },
        },
      },
    };
    return `<script type="application/json" data-target="react-app.embeddedData">${JSON.stringify(embedded)}</script>`;
  };

  const s2 = parsePullPageHtml(makeNativeStackHtml('main', 'feat/step-2', 9901, 2, 3));
  const s3 = parsePullPageHtml(makeNativeStackHtml('feat/step-2', 'feat/step-3', 9901, 3, 3));
  assert.equal(s2.stackId, '9901');
  assert.equal(s2.stackPosition, 2);
  assert.equal(s2.stackSize, 3);
  assert.equal(s3.stackPosition, 3);
  assert.equal(s3.stackSize, 3);

  const nativeGrouped = groupPrsIntoStacks([
    { key: 'acme/app#70', repoFullName: 'acme/app', number: 70, title: 'Top PR', ...s3 },
    { key: 'acme/app#80', repoFullName: 'acme/app', number: 80, title: 'Mid PR', ...s2 },
  ]);
  assert.equal(nativeGrouped.length, 1);
  assert.equal(nativeGrouped[0].detection, 'native');
  assert.deepEqual(nativeGrouped[0].prs.map((p) => p.number), [80, 70]);
});
