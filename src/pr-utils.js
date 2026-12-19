export const DEFAULT_SETTINGS = {
  enabled: true,
  includeAuthored: true,
  includeReviewRequested: true,
  includeAssigned: false,
  includeDrafts: true,
  extraQuery: '',
  syncIntervalMinutes: 2,
  groupStackedPrs: true,
  resurfaceDismissedOnUpdate: true,
  sortOrder: 'priority',
  showBadge: true,
  gitlabEnabled: true,
  gitlabUrl: 'https://gitlab.com',
};

const BOOLEAN_SETTING_KEYS = [
  'enabled',
  'includeAuthored',
  'includeReviewRequested',
  'includeAssigned',
  'includeDrafts',
  'groupStackedPrs',
  'resurfaceDismissedOnUpdate',
  'showBadge',
  'gitlabEnabled',
];

const PR_URL_RE = /^https?:\/\/github\.com\/([^/?#]+)\/([^/?#]+)\/pull\/(\d+)(?:\/.*)?$/i;
const GITLAB_MR_PATH_RE = /^\/(.+?)(?:\/-)?\/merge_requests\/(\d+)(?:\/.*)?$/i;
const DEFAULT_GITLAB_ORIGIN = 'https://gitlab.com';

export function getItemProvider(item) {
  return item?.provider === 'gitlab' ? 'gitlab' : 'github';
}

/**
 * Validate and normalize a GitLab instance URL to its HTTPS origin
 * (e.g. `https://gitlab.com` or `https://gitlab.example.com`).
 */
export function normalizeGitLabOrigin(rawUrl) {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed) {
    return { ok: true, origin: DEFAULT_GITLAB_ORIGIN };
  }
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed;
  try {
    parsed = new URL(withScheme);
  } catch {
    return { ok: false, error: 'Enter a valid GitLab host URL (e.g. https://gitlab.com).' };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'GitLab URL must use https://.' };
  }
  if (!parsed.hostname || !parsed.hostname.includes('.')) {
    return { ok: false, error: 'Enter a valid GitLab domain (e.g. https://gitlab.com).' };
  }
  return { ok: true, origin: parsed.origin.toLowerCase() };
}
const CONFLICTING_QUERY_PATTERNS = [
  { re: /(?:^|\s)(?:is|state):(?:closed|merged)(?=\s|$)/i, reason: 'Filter cannot include is:closed or is:merged (only open PRs are tracked).' },
  { re: /(?:^|\s)(?:is|type):issue(?=\s|$)/i, reason: 'Filter cannot include is:issue (only pull requests are tracked).' },
  { re: /^https?:\/\//i, reason: 'Enter GitHub search qualifiers (e.g. org:acme -repo:acme/docs), not a full URL.' },
];

/**
 * Validate user-provided additional GitHub search qualifiers.
 */
export function validateExtraQuery(extraQuery) {
  const trimmed = typeof extraQuery === 'string' ? extraQuery.trim() : '';
  if (!trimmed) return { ok: true, value: '' };
  for (const rule of CONFLICTING_QUERY_PATTERNS) {
    if (rule.re.test(trimmed)) {
      return { ok: false, error: rule.reason };
    }
  }
  return { ok: true, value: trimmed };
}

/**
 * Allowlist and validate a settings patch against DEFAULT_SETTINGS.
 * Note: githubToken is intentionally excluded and stored in its own key.
 */
export function sanitizeSettingsPatch(patch, current = DEFAULT_SETTINGS) {
  const base = { ...DEFAULT_SETTINGS, ...(current || {}) };
  if (!patch || typeof patch !== 'object') return base;

  const next = { ...base };
  for (const key of BOOLEAN_SETTING_KEYS) {
    if (key in patch) {
      next[key] = Boolean(patch[key]);
    }
  }

  if ('extraQuery' in patch && typeof patch.extraQuery === 'string') {
    next.extraQuery = patch.extraQuery.trim().slice(0, 240);
  }

  if ('syncIntervalMinutes' in patch) {
    const n = Number(patch.syncIntervalMinutes);
    if (Number.isFinite(n)) {
      next.syncIntervalMinutes = Math.max(1, Math.min(60, Math.round(n)));
    }
  }

  if ('sortOrder' in patch && (patch.sortOrder === 'priority' || patch.sortOrder === 'updated')) {
    next.sortOrder = patch.sortOrder;
  }

  if ('gitlabUrl' in patch && typeof patch.gitlabUrl === 'string') {
    const normalized = normalizeGitLabOrigin(patch.gitlabUrl);
    if (normalized.ok) {
      next.gitlabUrl = normalized.origin;
    }
  } else {
    const normalized = normalizeGitLabOrigin(next.gitlabUrl);
    next.gitlabUrl = normalized.ok ? normalized.origin : DEFAULT_GITLAB_ORIGIN;
  }

  return next;
}

/**
 * Normalize any GitHub pull request URL (including /files, /commits, /checks,
 * query strings, and hash fragments) into a canonical PR descriptor.
 */
export function parsePrUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  let cleaned = rawUrl.trim();
  try {
    const parsed = new URL(cleaned);
    if (parsed.hostname.toLowerCase() !== 'github.com') return null;
    cleaned = `${parsed.origin}${parsed.pathname}`;
  } catch {
    return null;
  }

  const match = cleaned.match(PR_URL_RE);
  if (!match) return null;

  const owner = match[1];
  const repo = match[2];
  const number = Number.parseInt(match[3], 10);
  if (!Number.isFinite(number)) return null;

  const repoFullName = `${owner}/${repo}`;
  return {
    key: `${repoFullName.toLowerCase()}#${number}`,
    owner,
    repo,
    repoFullName,
    number,
    canonicalUrl: `https://github.com/${owner}/${repo}/pull/${number}`,
  };
}

/**
 * Normalize a GitLab merge request URL (including nested subgroups, /diffs,
 * /commits, /pipelines, query strings, and hash fragments) for a configured origin.
 */
export function parseGitLabMrUrl(rawUrl, expectedOrigin = DEFAULT_GITLAB_ORIGIN) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const normOrigin = normalizeGitLabOrigin(expectedOrigin);
  if (!normOrigin.ok) return null;

  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  if (parsed.origin.toLowerCase() !== normOrigin.origin) return null;

  const match = parsed.pathname.match(GITLAB_MR_PATH_RE);
  if (!match) return null;

  const projectPath = match[1].replace(/^\/+|\/+$/g, '');
  const number = Number.parseInt(match[2], 10);
  if (!projectPath || !projectPath.includes('/') || !Number.isFinite(number) || number <= 0) {
    return null;
  }

  const segments = projectPath.split('/');
  const repo = segments[segments.length - 1];
  const owner = segments.slice(0, -1).join('/');
  return {
    provider: 'gitlab',
    key: `gitlab:${parsed.host.toLowerCase()}:${projectPath.toLowerCase()}!${number}`,
    owner,
    repo,
    repoFullName: projectPath,
    number,
    canonicalUrl: `${normOrigin.origin}/${projectPath}/-/merge_requests/${number}`,
  };
}

/**
 * Parse either a GitHub PR URL or a GitLab MR URL (when `gitlabOrigin` is set).
 */
export function parseItemUrl(rawUrl, { gitlabOrigin = null } = {}) {
  const gh = parsePrUrl(rawUrl);
  if (gh) return { provider: 'github', ...gh };
  if (gitlabOrigin) {
    return parseGitLabMrUrl(rawUrl, gitlabOrigin);
  }
  return null;
}

/**
 * Build GitHub search queries for each enabled category.
 * When `identityLogin` is provided (session mode), built-in `author:` and
 * `assignee:` qualifiers use the login directly without mutating `extraQuery`.
 */
export function buildGitHubSearchQueries(settings, { identityLogin = null } = {}) {
  const s = { ...DEFAULT_SETTINGS, ...settings };
  const baseTerms = ['is:open', 'is:pr'];
  if (!s.includeDrafts) {
    baseTerms.push('draft:false');
  }
  const extra = (s.extraQuery || '').trim();
  if (extra) {
    baseTerms.push(extra);
  }
  const base = baseTerms.join(' ');
  const userTarget = identityLogin || '@me';

  const queries = [];
  if (s.includeReviewRequested) {
    queries.push({
      reason: 'reviewRequested',
      // Keep @me so team review requests are included alongside direct requests.
      query: `${base} review-requested:@me sort:updated-desc`,
    });
  }
  if (s.includeAuthored) {
    queries.push({
      reason: 'authored',
      query: `${base} author:${userTarget} sort:updated-desc`,
    });
  }
  if (s.includeAssigned) {
    queries.push({
      reason: 'assigned',
      query: `${base} assignee:${userTarget} sort:updated-desc`,
    });
  }
  return queries;
}

export function normalizeCiStatus(rawState) {
  if (!rawState || typeof rawState !== 'string') return null;
  const s = rawState.toUpperCase();
  if (s === 'SUCCESS') return 'SUCCESS';
  if (s === 'FAILURE' || s === 'ERROR') return 'FAILURE';
  if (s === 'PENDING' || s === 'EXPECTED') return 'PENDING';
  return null;
}

export function normalizeGitLabPipelineStatus(rawStatus) {
  if (!rawStatus || typeof rawStatus !== 'string') return null;
  const s = rawStatus.toLowerCase();
  if (s === 'success') return 'SUCCESS';
  if (s === 'failed' || s === 'canceled') return 'FAILURE';
  if (
    s === 'running' ||
    s === 'pending' ||
    s === 'created' ||
    s === 'waiting_for_resource' ||
    s === 'preparing' ||
    s === 'scheduled'
  ) {
    return 'PENDING';
  }
  return null;
}

/**
 * Strictly parse a GitLab REST API v4 `/api/v4/merge_requests` array.
 */
export function parseGitLabMergeRequests(rawList, reason, origin = DEFAULT_GITLAB_ORIGIN) {
  if (!Array.isArray(rawList)) {
    return { valid: false, error: 'Unrecognized GitLab merge requests payload.' };
  }
  const norm = normalizeGitLabOrigin(origin);
  if (!norm.ok) {
    return { valid: false, error: norm.error };
  }

  const items = [];
  const seen = new Set();

  for (const mr of rawList) {
    if (!mr || typeof mr !== 'object') continue;
    if (String(mr.state || '').toLowerCase() !== 'opened') continue;

    const parsed = parseGitLabMrUrl(mr.web_url, norm.origin);
    if (!parsed || seen.has(parsed.key)) continue;
    seen.add(parsed.key);

    const title = typeof mr.title === 'string' && mr.title.trim()
      ? mr.title.trim()
      : `MR !${parsed.number}`;
    const isDraft = Boolean(
      mr.draft || mr.work_in_progress || /^(?:draft|wip)\s*[:[\]-]/i.test(title)
    );

    const projectId = Number(mr.project_id);
    const sourceProjectId = Number(mr.source_project_id);
    const targetProjectId = Number(mr.target_project_id);
    const headRepoFullName =
      Number.isFinite(sourceProjectId) &&
      Number.isFinite(targetProjectId) &&
      sourceProjectId !== targetProjectId
        ? `fork:${sourceProjectId}`
        : parsed.repoFullName;

    const ciFromPipeline = normalizeGitLabPipelineStatus(
      mr.head_pipeline?.status || mr.pipeline?.status || null
    );
    const ciStatus =
      ciFromPipeline ||
      (mr.detailed_merge_status === 'ci_still_running' ? 'PENDING' : null);

    items.push({
      provider: 'gitlab',
      projectId: Number.isFinite(projectId) && projectId > 0 ? projectId : null,
      key: parsed.key,
      owner: parsed.owner,
      repo: parsed.repo,
      repoFullName: parsed.repoFullName,
      number: parsed.number,
      title,
      url: parsed.canonicalUrl,
      author: mr.author?.username || '',
      baseRefName: mr.target_branch || null,
      headRefName: mr.source_branch || null,
      headRepoFullName,
      isDraft,
      reviewDecision: null,
      ciStatus,
      createdAt: mr.created_at || null,
      updatedAt: mr.updated_at || null,
      reasons: [reason],
    });
  }

  return { valid: true, items };
}

export function normalizeReviewDecision(rawDecision) {
  if (!rawDecision || typeof rawDecision !== 'string') return null;
  const s = rawDecision.toUpperCase();
  if (s === 'APPROVED') return 'APPROVED';
  if (s === 'CHANGES_REQUESTED') return 'CHANGES_REQUESTED';
  if (s === 'REVIEW_REQUIRED') return 'REVIEW_REQUIRED';
  if (s === 'COMMENTED') return 'COMMENTED';
  return null;
}

function decodeHtmlEntities(str) {
  if (!str) return '';
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/\s+/g, ' ')
    .trim();
}

function stripInlineHtml(str) {
  if (!str || typeof str !== 'string') return '';
  return decodeHtmlEntities(str.replace(/<[^>]+>/g, ''));
}

/**
 * Parse a single GraphQL PR search response page.
 * Validates the response structure strictly so partial/errored responses are
 * never treated as authoritative empty sets.
 */
export function parseGraphQLSearchPage(payload, reason) {
  if (!payload || typeof payload !== 'object') {
    return { valid: false, error: 'Empty GraphQL payload.' };
  }
  if (Array.isArray(payload.errors) && payload.errors.length > 0) {
    const msg = payload.errors.map((e) => e.message).filter(Boolean).join('; ');
    return { valid: false, error: msg || 'GitHub GraphQL returned errors.' };
  }
  const search = payload.data?.search;
  if (!search || !Array.isArray(search.nodes)) {
    return { valid: false, error: 'Missing GraphQL search nodes.' };
  }

  const viewerLogin = payload.data?.viewer?.login || null;
  const items = [];
  for (const node of search.nodes) {
    if (!node || !node.url) continue;
    const parsed = parsePrUrl(node.url);
    if (!parsed) continue;

    const rollupState =
      node.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state ?? null;

    const headRepoFullName =
      node.headRepository?.nameWithOwner ||
      (node.headRepositoryOwner?.login && node.headRepository?.name
        ? `${node.headRepositoryOwner.login}/${node.headRepository.name}`
        : null);

    items.push({
      provider: 'github',
      key: parsed.key,
      owner: parsed.owner,
      repo: parsed.repo,
      repoFullName: node.repository?.nameWithOwner || parsed.repoFullName,
      number: node.number ?? parsed.number,
      title: (node.title || '').trim() || `PR #${parsed.number}`,
      url: parsed.canonicalUrl,
      author: node.author?.login || '',
      baseRefName: node.baseRefName || null,
      headRefName: node.headRefName || null,
      headRepoFullName,
      isDraft: Boolean(node.isDraft),
      reviewDecision: normalizeReviewDecision(node.reviewDecision),
      ciStatus: normalizeCiStatus(rollupState),
      createdAt: node.createdAt || null,
      updatedAt: node.updatedAt || null,
      reasons: [reason],
    });
  }

  return {
    valid: true,
    viewerLogin,
    items,
    pageInfo: {
      hasNextPage: Boolean(search.pageInfo?.hasNextPage),
      endCursor: search.pageInfo?.endCursor || null,
    },
  };
}

/**
 * Strictly parse GitHub's Blackbird PR search JSON response
 * (`https://github.com/search?type=pullrequests&q=...` with Accept: application/json).
 * Never traverses arbitrary unrelated payload objects.
 */
export function parseBlackbirdSearchJson(payload, reason) {
  const bb = payload?.payload?.blackbirdSearchRoute;
  if (!bb || typeof bb !== 'object' || !Array.isArray(bb.results)) {
    return { valid: false, error: 'Unrecognized GitHub search JSON payload.' };
  }
  if (bb.logged_in === false) {
    return { valid: false, loggedOut: true, error: 'Not signed in to GitHub in Chrome.' };
  }
  if (Array.isArray(bb.errors) && bb.errors.length > 0) {
    const msg = bb.errors
      .map((e) => (typeof e === 'string' ? e : e?.message || JSON.stringify(e)))
      .join('; ');
    return { valid: false, queryError: true, error: `Invalid GitHub search query: ${msg}` };
  }

  const items = [];
  const seen = new Set();

  for (const node of bb.results) {
    if (!node || typeof node !== 'object') continue;
    const repoObj = node.repo?.repository;
    const owner = repoObj?.owner_login;
    const repo = repoObj?.name;
    const number = Number(node.number);
    if (!owner || !repo || !Number.isFinite(number) || number <= 0) continue;

    const stateStr = String(node.state || '').toUpperCase();
    if (node.merged === true || stateStr === 'CLOSED' || stateStr === 'MERGED') {
      continue;
    }

    const parsed = parsePrUrl(`https://github.com/${owner}/${repo}/pull/${number}`);
    if (!parsed || seen.has(parsed.key)) continue;
    seen.add(parsed.key);

    const rawTitle =
      typeof node.title === 'string'
        ? node.title
        : typeof node.hl_title === 'string'
          ? stripInlineHtml(node.hl_title)
          : '';

    const isDraft =
      String(node.reviewable_state || '').toLowerCase() === 'draft' ||
      stateStr === 'DRAFT';

    // Keep createdAt and updatedAt distinct so creation timestamps are never
    // mistaken for PR updates during dismissal resurfacing or cache invalidation.
    const createdAt = node.created || node.created_at || null;
    const updatedAt = node.updated_at || node.updatedAt || null;

    items.push({
      provider: 'github',
      key: parsed.key,
      owner: parsed.owner,
      repo: parsed.repo,
      repoFullName: parsed.repoFullName,
      number: parsed.number,
      title: rawTitle.trim() || `PR #${parsed.number}`,
      url: parsed.canonicalUrl,
      author: node.author_name || '',
      baseRefName: null,
      headRefName: null,
      headRepoFullName: null,
      isDraft,
      reviewDecision: null,
      ciStatus: null,
      createdAt,
      updatedAt,
      reasons: [reason],
    });
  }

  return {
    valid: true,
    items,
    pageCount: Number(bb.page_count) || 1,
    resultCount: Number(bb.result_count) || items.length,
    warnLimited: Boolean(bb.warn_limited_results),
  };
}

/**
 * Detect whether a github.com HTML response redirected to a sign-in page.
 */
export function detectLoggedOutHtml(html, finalUrl = '') {
  if (finalUrl) {
    try {
      const u = new URL(finalUrl);
      if (
        u.pathname === '/login' ||
        u.pathname.startsWith('/login/') ||
        u.pathname === '/session'
      ) {
        return true;
      }
    } catch {
      // Ignore invalid URL
    }
  }
  if (!html || typeof html !== 'string') return false;
  const headSlice = html.slice(0, 6000);
  if (/<title>\s*Sign in to GitHub/i.test(headSlice)) return true;
  if (html.includes('action="/session"') && html.includes('name="login"')) return true;
  return false;
}

/**
 * Parse CI status rollup from GitHub's `/pull/<n>/checks` JSON payload.
 */
export function parseChecksRouteJson(json) {
  const html = json?.payload?.['pullRequestsChecksRoute.Main']?.value;
  if (!html || typeof html !== 'string') return null;

  const favMatch = html.match(/data-favicon-override="[^"]*favicon-(success|failure|pending)[^"]*"/i);
  if (favMatch) {
    return normalizeCiStatus(favMatch[1]);
  }

  const summarySlice = html.slice(0, 3000);
  if (/checks-summary-conclusion[\s\S]{0,400}?octicon-x\b/i.test(summarySlice)) {
    return 'FAILURE';
  }
  if (/checks-summary-conclusion[\s\S]{0,400}?octicon-dot-fill\b/i.test(summarySlice)) {
    return 'PENDING';
  }
  if (/checks-summary-conclusion[\s\S]{0,400}?octicon-check\b/i.test(summarySlice)) {
    return 'SUCCESS';
  }

  return null;
}

function parseReviewDecisionFromHtml(html) {
  if (!html || typeof html !== 'string') return null;
  const start = html.indexOf('Reviewers');
  if (start === -1) return null;
  const end = html.indexOf('Assignees', start);
  const revSection = html.slice(start, end > start ? end : start + 14000);

  if (/requested changes/i.test(revSection) || /octicon-file-diff\b/i.test(revSection)) {
    return 'CHANGES_REQUESTED';
  }
  if (/approved these changes/i.test(revSection) || /reviewers-status-icon[\s\S]{0,300}?octicon-check\b/i.test(revSection)) {
    return 'APPROVED';
  }
  if (/Awaiting requested review/i.test(revSection) || /hx_dot-fill-pending-icon/i.test(revSection)) {
    return 'REVIEW_REQUIRED';
  }
  if (/left review comments/i.test(revSection)) {
    return 'COMMENTED';
  }
  return null;
}

/**
 * Parse review status from GitHub's `/pull/<n>/partials/sidebar` JSON payload.
 */
export function parseSidebarPartialJson(json) {
  const html = json?.payload?.['pullRequestsConversationsRoute.Sidebar']?.value;
  return parseReviewDecisionFromHtml(html);
}

/**
 * Parse exact git branch refs (baseBranch / headBranch / headRepoFullName) and
 * review status from a GitHub PR HTML page (`https://github.com/o/r/pull/n`).
 * Supports React embeddedData, inline JSON fallback, and classic PR ref spans.
 */
export function parsePullPageHtml(html) {
  if (!html || typeof html !== 'string') {
    return {
      baseRefName: null,
      headRefName: null,
      headRepoFullName: null,
      stackId: null,
      stackPosition: null,
      stackSize: null,
      reviewDecision: null,
    };
  }

  let baseRefName = null;
  let headRefName = null;
  let headRepoFullName = null;
  let stackId = null;
  let stackPosition = null;
  let stackSize = null;

  const scriptRe =
    /<script[^>]*data-target="react-app\.embeddedData"[^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = scriptRe.exec(html)) !== null) {
    try {
      const json = JSON.parse(m[1]);
      const layout = json?.payload?.pullRequestsLayoutRoute;
      const pr = layout?.pullRequest;
      if (pr && typeof pr === 'object') {
        baseRefName = typeof pr.baseBranch === 'string' ? pr.baseBranch : null;
        headRefName = typeof pr.headBranch === 'string' ? pr.headBranch : null;
        if (pr.headRepositoryOwnerLogin && pr.headRepositoryName) {
          headRepoFullName = `${pr.headRepositoryOwnerLogin}/${pr.headRepositoryName}`;
        }
        const st = layout?.stack;
        if (st && typeof st === 'object') {
          if (st.id !== undefined && st.id !== null) stackId = String(st.id);
          const pos = Number(st.position);
          const size = Number(st.size);
          if (Number.isFinite(pos) && pos >= 1 && Number.isFinite(size) && size >= 2) {
            stackPosition = pos;
            stackSize = size;
          }
        }
        break;
      }
    } catch {
      // Ignore non-PR embedded JSON scripts
    }
  }

  // Fallback 1: JSON key match anywhere in embedded payloads (covers route-name shifts)
  if (!baseRefName || !headRefName) {
    const baseMatch = html.match(/"baseBranch"\s*:\s*"([^"]+)"/);
    const headMatch = html.match(/"headBranch"\s*:\s*"([^"]+)"/);
    if (baseMatch && !baseRefName) baseRefName = baseMatch[1];
    if (headMatch && !headRefName) headRefName = headMatch[1];
    if (!headRepoFullName) {
      const ownerM = html.match(/"headRepositoryOwnerLogin"\s*:\s*"([^"]+)"/);
      const nameM = html.match(/"headRepositoryName"\s*:\s*"([^"]+)"/);
      if (ownerM && nameM) headRepoFullName = `${ownerM[1]}/${nameM[1]}`;
    }
  }

  // Fallback 2: Classic GitHub PR header spans (.base-ref / .head-ref)
  if (!baseRefName || !headRefName) {
    const extractRefSpan = (cls) => {
      const re = new RegExp(`<span[^>]*class="[^"]*\\b${cls}\\b[^"]*"[^>]*>([\\s\\S]*?)<\\/span>`, 'i');
      const match = html.match(re);
      if (!match) return null;
      const text = stripInlineHtml(match[1]);
      if (!text) return null;
      // Classic cross-fork refs look like "forkOwner:branch-name"
      const colonIdx = text.indexOf(':');
      return colonIdx !== -1 ? text.slice(colonIdx + 1).trim() : text;
    };
    if (!baseRefName) baseRefName = extractRefSpan('base-ref');
    if (!headRefName) headRefName = extractRefSpan('head-ref');
  }

  const reviewDecision = parseReviewDecisionFromHtml(html);
  return {
    baseRefName,
    headRefName,
    headRepoFullName,
    stackId,
    stackPosition,
    stackSize,
    reviewDecision,
  };
}

const REASON_PRIORITY = {
  reviewRequested: 0,
  authored: 1,
  assigned: 2,
};

function bestPriority(reasons) {
  let best = 99;
  for (const r of reasons || []) {
    const p = REASON_PRIORITY[r] ?? 50;
    if (p < best) best = p;
  }
  return best;
}

/**
 * Normalize muted PR storage from either legacy string[] or map
 * { [prKey]: { mutedAt, updatedAtAtMute } }.
 */
export function normalizeMutedMap(rawMuted) {
  if (!rawMuted) return {};
  if (Array.isArray(rawMuted)) {
    const map = {};
    for (const key of rawMuted) {
      if (typeof key === 'string' && key) {
        map[key] = { mutedAt: 0, updatedAtAtMute: null };
      }
    }
    return map;
  }
  if (typeof rawMuted === 'object') {
    const map = {};
    for (const [key, val] of Object.entries(rawMuted)) {
      if (!key) continue;
      if (val && typeof val === 'object') {
        map[key] = {
          mutedAt: Number(val.mutedAt) || 0,
          updatedAtAtMute: typeof val.updatedAtAtMute === 'string' ? val.updatedAtAtMute : null,
        };
      } else {
        map[key] = { mutedAt: 0, updatedAtAtMute: null };
      }
    }
    return map;
  }
  return {};
}

export function shouldResurfaceMutedPr(pr, muteEntry, settings) {
  if (!muteEntry || !settings?.resurfaceDismissedOnUpdate) return false;
  // Only genuine update timestamps may resurface a dismissed PR (never createdAt).
  const prUpdatedMs = pr?.updatedAt ? Date.parse(pr.updatedAt) : NaN;
  if (!Number.isFinite(prUpdatedMs)) return false;

  const baselineMs = muteEntry.updatedAtAtMute
    ? Date.parse(muteEntry.updatedAtAtMute)
    : muteEntry.mutedAt;
  if (!Number.isFinite(baselineMs) || baselineMs <= 0) return false;

  return prUpdatedMs > baselineMs + 5_000;
}

const STACK_INDEX_RE = /(?:\[(\d+)\s*\/\s*(\d+)\]|\((\d+)\s*\/\s*(\d+)\)|\b(\d+)\s*\/\s*(\d+)\b)/;
const TICKET_ID_RE = /\b([A-Z]{2,10}-\d+)\b/;

export function parseStackPosition(title) {
  if (!title || typeof title !== 'string') return null;
  const match = title.match(STACK_INDEX_RE);
  if (!match) return null;
  const index = Number(match[1] || match[3] || match[5]);
  const total = Number(match[2] || match[4] || match[6]);
  if (!Number.isFinite(index) || !Number.isFinite(total) || total < 2 || index < 1 || index > total) {
    return null;
  }
  return { index, total };
}

export function extractTicketId(title) {
  if (!title || typeof title !== 'string') return null;
  const match = title.match(TICKET_ID_RE);
  return match ? match[1] : null;
}

/**
 * Group open PRs into collapsible stacks (plus standalone items).
 * 1. Exact git branch chains (`baseRefName === parent.headRefName` within the
 *    same base repo, requiring same head repository so unrelated fork branches
 *    with the same name never collide).
 * 2. Fallback for session mode: same-repo PRs sharing a ticket prefix
 *    (e.g. PROJ-123), ordered by `[k/n]` index or PR number ascending.
 */
export function groupPrsIntoStacks(prs) {
  const list = Array.isArray(prs) ? prs : [];
  if (list.length === 0) return [];

  const indexByKey = new Map(list.map((pr, idx) => [pr.key, idx]));
  const claimed = new Set();
  const stackNodes = [];

  const byRepo = new Map();
  for (const pr of list) {
    const repoKey = (pr.repoFullName || `${pr.owner}/${pr.repo}`).toLowerCase();
    if (!byRepo.has(repoKey)) byRepo.set(repoKey, []);
    byRepo.get(repoKey).push(pr);
  }

  // Pass 0: GitHub native stack IDs (preserves full stack membership & positions
  // even when earlier PRs in the stack have already been merged).
  const byNativeStack = new Map();
  for (const pr of list) {
    if (!pr.stackId) continue;
    const repoKey = (pr.repoFullName || `${pr.owner}/${pr.repo}`).toLowerCase();
    const sKey = `${repoKey}::${pr.stackId}`;
    if (!byNativeStack.has(sKey)) byNativeStack.set(sKey, { repoKey, stackId: pr.stackId, prs: [] });
    byNativeStack.get(sKey).prs.push(pr);
  }

  for (const { repoKey, stackId, prs: groupPrs } of byNativeStack.values()) {
    if (groupPrs.length < 2) continue;
    const ordered = [...groupPrs].sort((a, b) => {
      const pa = Number.isFinite(a.stackPosition) ? a.stackPosition : 9999;
      const pb = Number.isFinite(b.stackPosition) ? b.stackPosition : 9999;
      if (pa !== pb) return pa - pb;
      return a.number - b.number;
    });
    for (const item of ordered) claimed.add(item.key);
    const ticket = ordered.map((p) => extractTicketId(p.title)).find(Boolean);
    const label = ticket || ordered[0].headRefName || `Stack #${ordered[0].number}`;
    const minOrder = Math.min(...ordered.map((p) => indexByKey.get(p.key) ?? 9999));
    stackNodes.push({
      kind: 'stack',
      id: `stack:native:${repoKey}:${stackId}`,
      repoFullName: ordered[0].repoFullName,
      label,
      detection: 'native',
      sortRank: minOrder,
      prs: ordered,
    });
  }

  for (const [repoKey, repoPrs] of byRepo.entries()) {
    const unclaimedRepoPrs = repoPrs.filter((p) => !claimed.has(p.key));
    // Only link PRs whose head branch lives in the base repository itself
    // (or omit headRepoFullName when matching within same repo in tests).
    const byHead = new Map();
    for (const pr of unclaimedRepoPrs) {
      if (!pr.headRefName) continue;
      const headRepo = pr.headRepoFullName ? pr.headRepoFullName.toLowerCase() : repoKey;
      if (headRepo !== repoKey) continue;
      byHead.set(pr.headRefName, pr);
    }
    if (byHead.size === 0) continue;

    const parentOf = new Map();
    const childrenOf = new Map();
    for (const pr of unclaimedRepoPrs) {
      const headRepo = pr.headRepoFullName ? pr.headRepoFullName.toLowerCase() : repoKey;
      if (headRepo !== repoKey) continue;
      if (pr.baseRefName && byHead.has(pr.baseRefName)) {
        const parent = byHead.get(pr.baseRefName);
        if (parent.key !== pr.key) {
          parentOf.set(pr.key, parent);
          if (!childrenOf.has(parent.key)) childrenOf.set(parent.key, []);
          childrenOf.get(parent.key).push(pr);
        }
      }
    }

    const visited = new Set();
    for (const pr of unclaimedRepoPrs) {
      if (visited.has(pr.key)) continue;
      if (!parentOf.has(pr.key) && !childrenOf.has(pr.key)) continue;

      let root = pr;
      const seenUp = new Set([root.key]);
      while (parentOf.has(root.key)) {
        const next = parentOf.get(root.key);
        if (seenUp.has(next.key)) break;
        seenUp.add(next.key);
        root = next;
      }

      const ordered = [];
      const queue = [root];
      while (queue.length > 0) {
        const cur = queue.shift();
        if (visited.has(cur.key)) continue;
        visited.add(cur.key);
        ordered.push(cur);
        const kids = (childrenOf.get(cur.key) || []).sort((a, b) => a.number - b.number);
        for (const kid of kids) queue.push(kid);
      }

      if (ordered.length >= 2) {
        for (const item of ordered) claimed.add(item.key);
        const ticket = ordered.map((p) => extractTicketId(p.title)).find(Boolean);
        const label = ticket || ordered[0].headRefName || `Stack #${ordered[0].number}`;
        const minOrder = Math.min(...ordered.map((p) => indexByKey.get(p.key) ?? 9999));
        stackNodes.push({
          kind: 'stack',
          id: `stack:branch:${repoKey}:${ordered[0].key}`,
          repoFullName: ordered[0].repoFullName,
          label,
          detection: 'branch',
          sortRank: minOrder,
          prs: ordered,
        });
      }
    }
  }

  // Pass 2: Same-repo ticket-ID grouping (e.g. multiple PROJ-123 PRs)
  const byRepoTicket = new Map();
  for (const pr of list) {
    if (claimed.has(pr.key)) continue;
    const ticket = extractTicketId(pr.title);
    if (!ticket) continue;
    const repoKey = (pr.repoFullName || `${pr.owner}/${pr.repo}`).toLowerCase();
    const groupKey = `${repoKey}::${ticket}`;
    if (!byRepoTicket.has(groupKey)) byRepoTicket.set(groupKey, { repoKey, ticket, prs: [] });
    byRepoTicket.get(groupKey).prs.push(pr);
  }

  for (const { repoKey, ticket, prs: groupPrs } of byRepoTicket.values()) {
    if (groupPrs.length < 2) continue;
    const ordered = [...groupPrs].sort((a, b) => {
      const pa = parseStackPosition(a.title);
      const pb = parseStackPosition(b.title);
      if (pa && pb && pa.index !== pb.index) return pa.index - pb.index;
      return a.number - b.number;
    });
    for (const item of ordered) claimed.add(item.key);
    const minOrder = Math.min(...ordered.map((p) => indexByKey.get(p.key) ?? 9999));
    stackNodes.push({
      kind: 'stack',
      id: `stack:ticket:${repoKey}:${ticket}`,
      repoFullName: ordered[0].repoFullName,
      label: ticket,
      detection: 'ticket',
      sortRank: minOrder,
      prs: ordered,
    });
  }

  const items = [...stackNodes];
  for (const pr of list) {
    if (claimed.has(pr.key)) continue;
    items.push({
      kind: 'single',
      id: pr.key,
      sortRank: indexByKey.get(pr.key) ?? 9999,
      pr,
    });
  }

  items.sort((a, b) => a.sortRank - b.sortRank);
  return items;
}

export function orderPrsWithStacks(prs) {
  const nodes = groupPrsIntoStacks(prs);
  const flat = [];
  for (const node of nodes) {
    if (node.kind === 'stack') {
      flat.push(...node.prs);
    } else {
      flat.push(node.pr);
    }
  }
  return flat;
}

export function comparePrs(a, b, sortOrder = 'priority') {
  if (sortOrder !== 'updated') {
    const pa = bestPriority(a.reasons);
    const pb = bestPriority(b.reasons);
    if (pa !== pb) return pa - pb;
  }
  const ta = Date.parse(a.updatedAt || a.createdAt || '') || 0;
  const tb = Date.parse(b.updatedAt || b.createdAt || '') || 0;
  if (tb !== ta) return tb - ta;
  return a.key.localeCompare(b.key);
}

/**
 * Merge PRs across category buckets into a single deduplicated list.
 */
export function mergePrBuckets(buckets, settings) {
  const s = { ...DEFAULT_SETTINGS, ...settings };
  const byKey = new Map();

  for (const [reason, list] of Object.entries(buckets || {})) {
    if (!Array.isArray(list)) continue;
    for (const pr of list) {
      if (!pr || !pr.key) continue;
      const existing = byKey.get(pr.key);
      if (!existing) {
        const reasons =
          Array.isArray(pr.reasons) && pr.reasons.length > 0
            ? [...new Set(pr.reasons)]
            : [reason];
        byKey.set(pr.key, { ...pr, reasons });
      } else {
        const mergedReasons = new Set([...existing.reasons, ...(pr.reasons || [reason])]);
        existing.reasons = [...mergedReasons].sort(
          (a, b) => (REASON_PRIORITY[a] ?? 50) - (REASON_PRIORITY[b] ?? 50)
        );
        existing.isDraft = existing.isDraft || Boolean(pr.isDraft);
        existing.reviewDecision = existing.reviewDecision || pr.reviewDecision || null;
        existing.ciStatus = existing.ciStatus || pr.ciStatus || null;
        existing.author = existing.author || pr.author || '';
        existing.baseRefName = existing.baseRefName || pr.baseRefName || null;
        existing.headRefName = existing.headRefName || pr.headRefName || null;
        existing.headRepoFullName = existing.headRepoFullName || pr.headRepoFullName || null;
        existing.projectId = existing.projectId || pr.projectId || null;
        existing.provider = existing.provider || pr.provider || 'github';
        existing.updatedAt = existing.updatedAt || pr.updatedAt || null;
        existing.createdAt = existing.createdAt || pr.createdAt || null;
        if (
          (!existing.title || existing.title === `PR #${existing.number}`) &&
          pr.title
        ) {
          existing.title = pr.title;
        }
      }
    }
  }

  return [...byKey.values()]
    .filter((pr) => s.includeDrafts || !pr.isDraft)
    .sort((a, b) => comparePrs(a, b, s.sortOrder));
}

/**
 * Derive sorted active and dismissed PR lists from one fetched collection and
 * current settings + dismissal map.
 */
export function derivePrViews(allPrs, settings, rawMuted = {}) {
  const s = { ...DEFAULT_SETTINGS, ...settings };
  const mutedMap = normalizeMutedMap(rawMuted);
  const activeRaw = [];
  const mutedPrs = [];
  const resurfacedKeys = [];

  const sorted = [...(allPrs || [])]
    .filter((pr) => s.includeDrafts || !pr.isDraft)
    .sort((a, b) => comparePrs(a, b, s.sortOrder));

  for (const pr of sorted) {
    const muteEntry = mutedMap[pr.key];
    if (muteEntry) {
      if (shouldResurfaceMutedPr(pr, muteEntry, s)) {
        resurfacedKeys.push(pr.key);
        activeRaw.push({ ...pr, muted: false });
      } else {
        mutedPrs.push({ ...pr, muted: true });
      }
    } else {
      activeRaw.push({ ...pr, muted: false });
    }
  }

  const githubActive = activeRaw.filter((pr) => getItemProvider(pr) === 'github');
  const gitlabActive = activeRaw.filter((pr) => getItemProvider(pr) === 'gitlab');

  const orderedGithub = s.groupStackedPrs ? orderPrsWithStacks(githubActive) : githubActive;
  const orderedGitlab = s.groupStackedPrs ? orderPrsWithStacks(gitlabActive) : gitlabActive;
  const activePrs = [...orderedGithub, ...orderedGitlab];
  return { activePrs, mutedPrs, resurfacedKeys };
}

/**
 * Convenience helper for merging buckets and applying dismissal/stack rules.
 */
export function mergeAndFilterPrs(buckets, settings, rawMuted = {}) {
  const allPrs = mergePrBuckets(buckets, settings);
  const { activePrs, mutedPrs, resurfacedKeys } = derivePrViews(allPrs, settings, rawMuted);
  return { activePrs, mutedPrs, allPrs, resurfacedKeys };
}
