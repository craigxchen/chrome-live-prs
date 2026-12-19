import {
  buildGitHubSearchQueries,
  DEFAULT_SETTINGS,
  getItemProvider,
  groupPrsIntoStacks,
  normalizeGitLabOrigin,
  parseStackPosition,
  validateExtraQuery,
} from './pr-utils.js';

const CHECKBOX_BINDINGS = [
  ['optEnabled', 'enabled'],
  ['optAuthored', 'includeAuthored'],
  ['optReviewRequested', 'includeReviewRequested'],
  ['optAssigned', 'includeAssigned'],
  ['optDrafts', 'includeDrafts'],
  ['optGroupStacks', 'groupStackedPrs'],
  ['optResurfaceDismissed', 'resurfaceDismissedOnUpdate'],
  ['optShowBadge', 'showBadge'],
  ['optGitLabEnabled', 'gitlabEnabled'],
];

const COLLAPSED_STORAGE_KEY = 'collapsedStackIds';

const GITHUB_ICON_SVG = `<svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 0c4.42 0 8 3.58 8 8a8.013 8.013 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82-.64-.18-1.32-.27-2-.27-.68 0-1.36.09-2 .27-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A7.995 7.995 0 0 1 0 8c0-4.42 3.58-8 8-8Z"/></svg>`;
const GITLAB_ICON_SVG = `<svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="m15.734 6.1-.022-.058L13.534.358a.57.57 0 0 0-.563-.356.58.58 0 0 0-.528.397l-1.47 4.504H5.027L3.557.4A.58.58 0 0 0 3.029.002a.57.57 0 0 0-.563.356L.288 6.042l-.022.058a4.054 4.054 0 0 0 1.345 4.688l.008.006.02.014 3.326 2.49 1.647 1.246 1.002.757a.67.67 0 0 0 .812 0l1.002-.757 1.647-1.246 3.346-2.504.008-.006a4.054 4.054 0 0 0 1.305-4.688Z"/></svg>`;

const PR_ICON_SVG = `<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M1.5 3.25a2.25 2.25 0 1 1 3 2.122v5.256a2.251 2.251 0 1 1-1.5 0V5.372A2.25 2.25 0 0 1 1.5 3.25Zm5.677-.177L9.573.677A.25.25 0 0 1 10 .854V2.5h1A2.5 2.5 0 0 1 13.5 5v5.628a2.251 2.251 0 1 1-1.5 0V5a1 1 0 0 0-1-1h-1v1.646a.25.25 0 0 1-.427.177L7.177 3.427a.25.25 0 0 1 0-.354ZM3.75 2.5a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm0 9.5a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm8.25.75a.75.75 0 1 0 1.5 0 .75.75 0 0 0-1.5 0Z"/></svg>`;
const DRAFT_ICON_SVG = `<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M3.25 1A2.25 2.25 0 0 1 4 5.372v5.256a2.251 2.251 0 1 1-1.5 0V5.372A2.251 2.251 0 0 1 3.25 1Zm9.5 14a2.25 2.25 0 1 1 0-4.5 2.25 2.25 0 0 1 0 4.5ZM2.5 3.25a.75.75 0 1 0 1.5 0 .75.75 0 0 0-1.5 0ZM3.25 12a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm9.5 0a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5ZM14 7.5a1.25 1.25 0 1 1-2.5 0 1.25 1.25 0 0 1 2.5 0Zm0-4.25a1.25 1.25 0 1 1-2.5 0 1.25 1.25 0 0 1 2.5 0Z"/></svg>`;
const CI_OK_SVG = `<svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M13.78 4.22a.75.75 0 0 1 0 1.06l-7.25 7.25a.75.75 0 0 1-1.06 0L2.22 9.28a.751.751 0 0 1 .018-1.042.751.751 0 0 1 1.042-.018L6 10.94l6.72-6.72a.75.75 0 0 1 1.06 0Z"/></svg>`;
const CI_FAIL_SVG = `<svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M3.72 3.72a.75.75 0 0 1 1.06 0L8 6.94l3.22-3.22a.749.749 0 0 1 1.275.326.749.749 0 0 1-.215.734L9.06 8l3.22 3.22a.749.749 0 0 1-.326 1.275.749.749 0 0 1-.734-.215L8 9.06l-3.22 3.22a.751.751 0 0 1-1.042-.018.751.751 0 0 1-.018-1.042L6.94 8 3.72 4.78a.75.75 0 0 1 0-1.06Z"/></svg>`;
const CI_PENDING_SVG = `<svg width="10" height="10" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><circle cx="8" cy="8" r="5"/></svg>`;
const APPROVED_SVG = `<svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 16A8 8 0 1 1 8 0a8 8 0 0 1 0 16Zm3.78-9.72a.751.751 0 0 0-.018-1.042.751.751 0 0 0-1.042-.018L6.75 9.19 5.28 7.72a.751.751 0 0 0-1.042.018.751.751 0 0 0-.018 1.042l2 2a.75.75 0 0 0 1.06 0Z"/></svg>`;
const CHANGES_SVG = `<svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 16A8 8 0 1 1 8 0a8 8 0 0 1 0 16ZM8 4a.75.75 0 0 0-.75.75v3.5a.75.75 0 0 0 1.5 0v-3.5A.75.75 0 0 0 8 4Zm0 8a1 1 0 1 0 0-2 1 1 0 0 0 0 2Z"/></svg>`;
const REVIEW_REQ_SVG = `<svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 0a8 8 0 1 1 0 16A8 8 0 0 1 8 0ZM1.5 8a6.5 6.5 0 1 0 13 0 6.5 6.5 0 0 0-13 0Zm7-3.25v2.992l2.028.812a.75.75 0 0 1-.557 1.392l-2.5-1A.751.751 0 0 1 7 8.25v-3.5a.75.75 0 0 1 1.5 0Z"/></svg>`;

let currentSettings = { ...DEFAULT_SETTINGS };
let currentHasToken = false;
let currentHasGitLabToken = false;
let currentState = {};
let currentFilter = 'all';
let showingSettings = false;
let showingMuted = false;
let collapsedStacks = new Set();

const el = (id) => document.getElementById(id);

function send(msg) {
  return chrome.runtime.sendMessage(msg);
}

function formatRelativeTime(isoOrMs) {
  if (!isoOrMs) return '';
  const ts = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs);
  if (!Number.isFinite(ts)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 15) return 'now';
  if (diffSec < 60) return `${diffSec}s`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  const diffDays = Math.floor(diffHr / 24);
  return `${diffDays}d`;
}

function resolveDisplayStackPos(pr, fallbackIndex = null, fallbackTotal = null) {
  if (Number.isFinite(pr.stackPosition) && Number.isFinite(pr.stackSize) && pr.stackSize >= 2) {
    return `${pr.stackPosition}/${pr.stackSize}`;
  }
  const fromTitle = parseStackPosition(pr.title);
  if (fromTitle) {
    return `${fromTitle.index}/${fromTitle.total}`;
  }
  if (fallbackIndex !== null && fallbackTotal !== null && fallbackTotal >= 2) {
    return `${fallbackIndex}/${fallbackTotal}`;
  }
  return null;
}
function shortRepoName(repoFullName) {
  if (!repoFullName) return '';
  const parts = repoFullName.split('/');
  return parts[parts.length - 1] || repoFullName;
}

function buildStatusTooltip(pr) {
  const numPrefix = getItemProvider(pr) === 'gitlab' ? '!' : '#';
  const parts = [`${pr.repoFullName} ${numPrefix}${pr.number}`];
  if (pr.author) parts.push(`by @${pr.author}`);
  if (pr.isDraft) parts.push('Draft');
  if (pr.reviewDecision === 'APPROVED') parts.push('Approved');
  else if (pr.reviewDecision === 'CHANGES_REQUESTED') parts.push('Changes requested');
  else if (pr.reviewDecision === 'REVIEW_REQUIRED') parts.push('Review pending');
  if (pr.ciStatus === 'SUCCESS') parts.push('CI passing');
  else if (pr.ciStatus === 'FAILURE') parts.push('CI failing');
  else if (pr.ciStatus === 'PENDING') parts.push('CI running');
  return `${parts.join(' · ')}\n${pr.title}`;
}

function createPrRow(pr, { isMuted = false, stackPos = null, openSet, activePrKey } = {}) {
  const isOpen = Boolean(openSet?.has(pr.key));
  const isActive = activePrKey === pr.key;

  const row = document.createElement('div');
  row.className = `pr-item${isActive ? ' is-active' : ''}`;
  row.dataset.prKey = pr.key;

  const openPr = async (background = false) => {
    await send({ type: 'OPEN_OR_FOCUS_PR', key: pr.key, background });
  };

  // Primary native button for opening/focusing the PR (sibling to the Hide button
  // so there are no invalid nested interactive elements).
  const openBtn = document.createElement('button');
  openBtn.type = 'button';
  openBtn.className = 'pr-open-btn';
  openBtn.dataset.focusId = `pr:${pr.key}`;
  openBtn.title = buildStatusTooltip(pr);
  openBtn.addEventListener('click', (e) => {
    openPr(Boolean(e.metaKey || e.ctrlKey));
  });
  openBtn.addEventListener('auxclick', (e) => {
    if (e.button === 1) {
      e.preventDefault();
      openPr(true);
    }
  });

  // Strictly GitHub-accurate PR icon: green for Open, grey for Draft (never purple,
  // which signifies Merged on GitHub).
  const iconWrap = document.createElement('span');
  iconWrap.className = pr.isDraft ? 'pr-state-icon draft' : 'pr-state-icon';
  iconWrap.innerHTML = pr.isDraft ? DRAFT_ICON_SVG : PR_ICON_SVG;

  const main = document.createElement('div');
  main.className = 'pr-main';

  const title = document.createElement('div');
  title.className = 'pr-title';
  title.textContent = pr.title;
  main.appendChild(title);

  // Quiet single-line metadata: [dot] [1/3 ·] repo #42 · @author · 2d [· Draft]
  const meta = document.createElement('div');
  meta.className = 'pr-meta';
  const openDot = document.createElement('span');
  openDot.className = `open-dot${isOpen ? '' : ' hidden'}`;
  openDot.title = 'Open in a tab';
  meta.appendChild(openDot);

  const metaText = document.createElement('span');
  metaText.className = 'pr-meta-text';

  const numPrefix = getItemProvider(pr) === 'gitlab' ? '!' : '#';
  const parts = [];
  if (stackPos) parts.push(stackPos);
  parts.push(`${shortRepoName(pr.repoFullName)} ${numPrefix}${pr.number}`);
  if (pr.author) parts.push(`@${pr.author}`);
  const displayTime = pr.updatedAt || pr.createdAt;
  if (displayTime) parts.push(formatRelativeTime(displayTime));
  if (pr.isDraft) parts.push('Draft');

  parts.forEach((part, i) => {
    if (i > 0) {
      metaText.appendChild(document.createTextNode(' · '));
    }
    if (part.startsWith('@')) {
      const a = document.createElement('span');
      a.className = 'pr-author';
      a.textContent = part;
      metaText.appendChild(a);
    } else if (stackPos && i === 0) {
      const p = document.createElement('span');
      p.className = 'stack-pos';
      p.textContent = part;
      metaText.appendChild(p);
    } else {
      metaText.appendChild(document.createTextNode(part));
    }
  });

  meta.appendChild(metaText);
  main.appendChild(meta);
  openBtn.append(iconWrap, main);

  // Quiet inline status indicators + sibling Hide button
  const right = document.createElement('div');
  right.className = 'pr-right';

  const indicators = document.createElement('div');
  indicators.className = 'status-indicators';

  if (pr.reviewDecision === 'APPROVED') {
    const rev = document.createElement('span');
    rev.className = 'rev-icon approved';
    rev.title = 'Approved';
    rev.innerHTML = APPROVED_SVG;
    indicators.appendChild(rev);
  } else if (pr.reviewDecision === 'CHANGES_REQUESTED') {
    const rev = document.createElement('span');
    rev.className = 'rev-icon changes';
    rev.title = 'Changes requested';
    rev.innerHTML = CHANGES_SVG;
    indicators.appendChild(rev);
  } else if (pr.reasons?.includes('reviewRequested')) {
    const rev = document.createElement('span');
    rev.className = 'rev-icon pending';
    rev.title = 'Your review requested';
    rev.innerHTML = REVIEW_REQ_SVG;
    indicators.appendChild(rev);
  }

  if (pr.ciStatus === 'SUCCESS') {
    const ci = document.createElement('span');
    ci.className = 'ci-icon ok';
    ci.title = 'Checks passing';
    ci.innerHTML = CI_OK_SVG;
    indicators.appendChild(ci);
  } else if (pr.ciStatus === 'FAILURE') {
    const ci = document.createElement('span');
    ci.className = 'ci-icon fail';
    ci.title = 'Checks failing';
    ci.innerHTML = CI_FAIL_SVG;
    indicators.appendChild(ci);
  } else if (pr.ciStatus === 'PENDING') {
    const ci = document.createElement('span');
    ci.className = 'ci-icon pending';
    ci.title = 'Checks running';
    ci.innerHTML = CI_PENDING_SVG;
    indicators.appendChild(ci);
  }

  const muteBtn = document.createElement('button');
  muteBtn.type = 'button';
  muteBtn.className = 'pr-mute-btn';
  muteBtn.title = isMuted ? 'Restore PR' : 'Hide PR';
  muteBtn.setAttribute('aria-label', isMuted ? `Restore ${pr.title}` : `Hide ${pr.title}`);
  muteBtn.innerHTML = isMuted
    ? `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>`
    : `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><line x1="2" x2="22" y1="2" y2="22"/></svg>`;

  muteBtn.addEventListener('click', async (e) => {
    e.stopPropagation();
    const res = await send({ type: 'TOGGLE_MUTE_PR', key: pr.key });
    applyPayload(res);
  });

  if (indicators.children.length > 0) {
    right.appendChild(indicators);
  }
  right.appendChild(muteBtn);

  row.append(openBtn, right);
  return row;
}

async function toggleStackCollapsed(stackId) {
  if (collapsedStacks.has(stackId)) {
    collapsedStacks.delete(stackId);
  } else {
    collapsedStacks.add(stackId);
  }
  try {
    await chrome.storage.local.set({ [COLLAPSED_STORAGE_KEY]: [...collapsedStacks] });
  } catch {
    // Ignore
  }
  renderList();
}

function createStackFolder(stackNode, { openSet, activePrKey }) {
  const wrapper = document.createElement('div');
  const isCollapsed = collapsedStacks.has(stackNode.id);
  wrapper.className = `stack-group${isCollapsed ? ' collapsed' : ''}`;

  const header = document.createElement('button');
  header.type = 'button';
  header.className = 'stack-header';
  header.dataset.focusId = `stack:${stackNode.id}`;
  header.setAttribute('aria-expanded', String(!isCollapsed));
  header.addEventListener('click', () => toggleStackCollapsed(stackNode.id));

  const left = document.createElement('div');
  left.className = 'stack-header-left';

  const chev = document.createElement('span');
  chev.className = 'stack-chevron';
  chev.innerHTML = `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>`;

  const label = document.createElement('span');
  label.className = 'stack-label';
  label.textContent = stackNode.label;

  const repo = document.createElement('span');
  repo.className = 'stack-repo';
  repo.textContent = shortRepoName(stackNode.repoFullName);

  left.append(chev, label, repo);

  const right = document.createElement('div');
  right.className = 'stack-header-right';

  const hasFail = stackNode.prs.some((p) => p.ciStatus === 'FAILURE');
  const hasPendingCi = stackNode.prs.some((p) => p.ciStatus === 'PENDING');
  const allCiPass = stackNode.prs.every((p) => p.ciStatus === 'SUCCESS');

  if (hasFail) {
    const ci = document.createElement('span');
    ci.className = 'ci-icon fail';
    ci.title = 'Some checks failing';
    ci.innerHTML = CI_FAIL_SVG;
    right.appendChild(ci);
  } else if (hasPendingCi) {
    const ci = document.createElement('span');
    ci.className = 'ci-icon pending';
    ci.title = 'Checks running';
    ci.innerHTML = CI_PENDING_SVG;
    right.appendChild(ci);
  } else if (allCiPass) {
    const ci = document.createElement('span');
    ci.className = 'ci-icon ok';
    ci.title = 'All checks passing';
    ci.innerHTML = CI_OK_SVG;
    right.appendChild(ci);
  }

  const count = document.createElement('span');
  count.className = 'stack-count';
  count.textContent = String(stackNode.prs.length);
  right.appendChild(count);

  header.append(left, right);

  const children = document.createElement('div');
  children.className = 'stack-children';
  const total = stackNode.prs.length;
  stackNode.prs.forEach((pr, idx) => {
    const stackPos = resolveDisplayStackPos(pr, idx + 1, total);
    children.appendChild(
      createPrRow(pr, { stackPos, openSet, activePrKey })
    );
  });

  wrapper.append(header, children);
  return wrapper;
}

function renderHeader() {
  const dot = el('statusDot');
  const subtitle = el('syncSubtitle');
  const syncBtn = el('syncBtn');

  dot.className = 'status-dot';
  if (currentState.syncing) {
    dot.classList.add('syncing');
    syncBtn.classList.add('spinning');
  } else {
    syncBtn.classList.remove('spinning');
    if (!currentSettings.enabled) {
      dot.classList.add('paused');
    } else if (
      currentState.error &&
      (!currentSettings.gitlabEnabled || currentState.gitlabError)
    ) {
      dot.classList.add('error');
    }
  }

  if (!currentSettings.enabled) {
    subtitle.textContent = 'Paused';
  } else if (currentState.syncing) {
    subtitle.textContent = 'Syncing…';
  } else if (currentState.lastSyncedAt) {
    subtitle.textContent = formatRelativeTime(currentState.lastSyncedAt);
  } else {
    subtitle.textContent = '';
  }
}

function buildProviderNotice(provider, { error, errorCode, truncated }) {
  if (!error && !truncated) return null;

  const box = document.createElement('div');
  const isSoft = provider === 'gitlab' && errorCode === 'NOT_LOGGED_IN';
  box.className = `provider-notice${error && !isSoft ? ' is-error' : ''}`;

  const text = document.createElement('div');
  text.className = 'provider-notice-text';
  if (error) {
    text.textContent = error;
  } else if (truncated) {
    text.textContent =
      provider === 'gitlab'
        ? 'GitLab returned more MRs than the page limit.'
        : 'GitHub returned more PRs than the page limit. Narrow your filter or add a PAT to load more.';
  }
  box.appendChild(text);

  const actions = document.createElement('div');
  actions.className = 'provider-notice-actions';

  if (provider === 'github') {
    if (errorCode === 'NOT_LOGGED_IN') {
      const loginBtn = document.createElement('button');
      loginBtn.type = 'button';
      loginBtn.className = 'btn-primary';
      loginBtn.textContent = 'Sign in on GitHub ↗';
      loginBtn.addEventListener('click', () => {
        chrome.tabs.create({ url: 'https://github.com/login' });
      });
      const patBtn = document.createElement('button');
      patBtn.type = 'button';
      patBtn.className = 'btn-secondary';
      patBtn.textContent = 'Add Token';
      patBtn.addEventListener('click', () => {
        setView(true);
        el('optToken').focus();
      });
      actions.append(loginBtn, patBtn);
    } else if (errorCode === 'INVALID_TOKEN' || errorCode === 'INVALID_QUERY') {
      const fixBtn = document.createElement('button');
      fixBtn.type = 'button';
      fixBtn.className = 'btn-secondary';
      fixBtn.textContent = errorCode === 'INVALID_QUERY' ? 'Edit Filter' : 'Update Token';
      fixBtn.addEventListener('click', () => {
        setView(true);
        el(errorCode === 'INVALID_QUERY' ? 'optExtraQuery' : 'optToken').focus();
      });
      actions.appendChild(fixBtn);
    }
  } else if (provider === 'gitlab') {
    const glOrigin = currentSettings.gitlabUrl || 'https://gitlab.com';
    if (errorCode === 'NOT_LOGGED_IN') {
      const loginBtn = document.createElement('button');
      loginBtn.type = 'button';
      loginBtn.className = 'btn-secondary';
      loginBtn.textContent = 'Sign in on GitLab ↗';
      loginBtn.addEventListener('click', () => {
        chrome.tabs.create({ url: `${glOrigin}/users/sign_in` });
      });
      const patBtn = document.createElement('button');
      patBtn.type = 'button';
      patBtn.className = 'btn-secondary';
      patBtn.textContent = 'Add Token';
      patBtn.addEventListener('click', () => {
        setView(true);
        el('optGitLabToken').focus();
      });
      const hideBtn = document.createElement('button');
      hideBtn.type = 'button';
      hideBtn.className = 'text-btn subtle';
      hideBtn.textContent = 'Disable';
      hideBtn.addEventListener('click', async () => {
        const res = await send({ type: 'UPDATE_SETTINGS', patch: { gitlabEnabled: false } });
        if (res?.ok) applyPayload(res);
      });
      actions.append(loginBtn, patBtn, hideBtn);
    } else if (errorCode === 'MISSING_PERMISSION') {
      const grantBtn = document.createElement('button');
      grantBtn.type = 'button';
      grantBtn.className = 'btn-primary';
      grantBtn.textContent = 'Grant Access';
      grantBtn.addEventListener('click', async () => {
        const granted = await ensureGitLabHostPermission(glOrigin);
        if (granted) {
          const res = await send({ type: 'SYNC_NOW', forceRefresh: true });
          applyPayload(res);
        }
      });
      actions.appendChild(grantBtn);
    } else if (errorCode === 'INVALID_TOKEN' || errorCode === 'INVALID_URL') {
      const fixBtn = document.createElement('button');
      fixBtn.type = 'button';
      fixBtn.className = 'btn-secondary';
      fixBtn.textContent = errorCode === 'INVALID_URL' ? 'Edit URL' : 'Update Token';
      fixBtn.addEventListener('click', () => {
        setView(true);
        el(errorCode === 'INVALID_URL' ? 'optGitLabUrl' : 'optGitLabToken').focus();
      });
      actions.appendChild(fixBtn);
    }
  }

  if (actions.children.length > 0) {
    box.appendChild(actions);
  }
  return box;
}

function renderAlert() {
  const banner = el('alertBanner');
  const text = el('alertText');
  const actions = el('alertActions');

  // When GitLab is enabled, each provider displays its own scoped notice inside
  // its section so GitHub and GitLab errors never get mixed together.
  if (currentSettings.gitlabEnabled) {
    banner.classList.add('hidden');
    return;
  }

  if (!currentState.error && !currentState.truncated) {
    banner.classList.add('hidden');
    return;
  }

  banner.classList.remove('hidden');
  actions.innerHTML = '';

  if (currentState.error) {
    text.textContent = currentState.error;
  } else if (currentState.truncated) {
    text.textContent =
      'GitHub returned more PRs than the page limit. Narrow your filter or add a PAT to load more.';
  }

  if (currentState.errorCode === 'NOT_LOGGED_IN') {
    const loginBtn = document.createElement('button');
    loginBtn.className = 'btn-primary';
    loginBtn.textContent = 'Sign in on GitHub ↗';
    loginBtn.addEventListener('click', () => {
      chrome.tabs.create({ url: 'https://github.com/login' });
    });
    const patBtn = document.createElement('button');
    patBtn.className = 'btn-secondary';
    patBtn.textContent = 'Add Token';
    patBtn.addEventListener('click', () => {
      setView(true);
      el('optToken').focus();
    });
    actions.append(loginBtn, patBtn);
  } else if (
    currentState.errorCode === 'INVALID_TOKEN' ||
    currentState.errorCode === 'INVALID_QUERY'
  ) {
    const fixBtn = document.createElement('button');
    fixBtn.className = 'btn-secondary';
    fixBtn.textContent =
      currentState.errorCode === 'INVALID_QUERY' ? 'Edit Filter' : 'Update Token';
    fixBtn.addEventListener('click', () => {
      setView(true);
      el(currentState.errorCode === 'INVALID_QUERY' ? 'optExtraQuery' : 'optToken').focus();
    });
    actions.appendChild(fixBtn);
  }
}

function renderItemsInto(container, items, { openSet, activePrKey }) {
  if (currentSettings.groupStackedPrs) {
    const grouped = groupPrsIntoStacks(items);
    for (const node of grouped) {
      if (node.kind === 'stack') {
        container.appendChild(createStackFolder(node, { openSet, activePrKey }));
      } else {
        const singleStackPos = resolveDisplayStackPos(node.pr);
        container.appendChild(
          createPrRow(node.pr, { stackPos: singleStackPos, openSet, activePrKey })
        );
      }
    }
  } else {
    for (const pr of items) {
      container.appendChild(createPrRow(pr, { openSet, activePrKey }));
    }
  }
}

function createProviderSection({
  provider,
  title,
  iconSvg,
  items,
  error,
  errorCode,
  truncated,
  openSet,
  activePrKey,
}) {
  const collapseId = `provider:${provider}`;
  const isCollapsed = collapsedStacks.has(collapseId);
  const section = document.createElement('section');
  section.className = `provider-section${isCollapsed ? ' collapsed' : ''}`;
  section.dataset.provider = provider;

  const header = document.createElement('button');
  header.type = 'button';
  header.className = 'provider-header';
  header.dataset.focusId = collapseId;
  header.setAttribute('aria-expanded', String(!isCollapsed));
  header.addEventListener('click', () => toggleStackCollapsed(collapseId));

  const left = document.createElement('div');
  left.className = 'provider-header-left';

  const chev = document.createElement('span');
  chev.className = 'provider-chevron';
  chev.innerHTML = `<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>`;

  const icon = document.createElement('span');
  icon.className = `provider-icon ${provider}`;
  icon.innerHTML = iconSvg;

  const titleEl = document.createElement('span');
  titleEl.className = 'provider-title';
  titleEl.textContent = title;

  left.append(chev, icon, titleEl);

  const count = document.createElement('span');
  count.className = 'provider-count';
  count.textContent = String(items.length);

  header.append(left, count);
  section.appendChild(header);

  const body = document.createElement('div');
  body.className = 'provider-body';

  const notice = buildProviderNotice(provider, { error, errorCode, truncated });
  if (notice) {
    body.appendChild(notice);
  }
  renderItemsInto(body, items, { openSet, activePrKey });

  section.appendChild(body);
  return section;
}

function updateTabHighlightsInPlace() {
  const openSet = new Set(currentState.openPrKeys || []);
  const activePrKey = currentState.activePrKey || null;
  for (const row of document.querySelectorAll('.pr-item[data-pr-key]')) {
    const key = row.dataset.prKey;
    row.classList.toggle('is-active', key === activePrKey);
    const dot = row.querySelector('.open-dot');
    if (dot) dot.classList.toggle('hidden', !openSet.has(key));
  }
}

function renderList() {
  const prevFocusId = document.activeElement?.dataset?.focusId || null;
  const prs = Array.isArray(currentState.prs) ? currentState.prs : [];
  const mutedPrs = Array.isArray(currentState.mutedPrs) ? currentState.mutedPrs : [];
  const openSet = new Set(currentState.openPrKeys || []);
  const activePrKey = currentState.activePrKey || null;

  el('countAll').textContent = String(prs.length);
  el('countReview').textContent = String(
    prs.filter((p) => p.reasons?.includes('reviewRequested')).length
  );
  el('countAuthored').textContent = String(
    prs.filter((p) => p.reasons?.includes('authored')).length
  );
  const assignedCount = prs.filter((p) => p.reasons?.includes('assigned')).length;
  el('countAssigned').textContent = String(assignedCount);

  const showAssignedPill = Boolean(currentSettings.includeAssigned || assignedCount > 0);
  el('pillAssigned').classList.toggle('hidden', !showAssignedPill);
  if (!showAssignedPill && currentFilter === 'assigned') {
    currentFilter = 'all';
    el('filterPills').querySelectorAll('.pill').forEach((p) => {
      p.classList.toggle('active', p.dataset.filter === 'all');
    });
  }

  const filtered = prs.filter((pr) => {
    if (currentFilter === 'all') return true;
    return pr.reasons?.includes(currentFilter);
  });

  const listEl = el('prList');
  const emptyEl = el('emptyState');
  listEl.innerHTML = '';

  if (!currentSettings.gitlabEnabled) {
    if (filtered.length === 0) {
      emptyEl.classList.remove('hidden');
    } else {
      emptyEl.classList.add('hidden');
      renderItemsInto(listEl, filtered, { openSet, activePrKey });
    }
  } else {
    const githubItems = filtered.filter((pr) => getItemProvider(pr) === 'github');
    const gitlabItems = filtered.filter((pr) => getItemProvider(pr) === 'gitlab');
    const hasGhIssue = Boolean(currentState.error || currentState.truncated);
    const hasGlIssue = Boolean(currentState.gitlabError || currentState.gitlabTruncated);

    if (githubItems.length === 0 && gitlabItems.length === 0 && !hasGhIssue && !hasGlIssue) {
      emptyEl.classList.remove('hidden');
    } else {
      emptyEl.classList.add('hidden');
      // Priority order: GitHub always on top, GitLab below.
      if (githubItems.length > 0 || hasGhIssue || currentFilter === 'all') {
        listEl.appendChild(
          createProviderSection({
            provider: 'github',
            title: 'GitHub',
            iconSvg: GITHUB_ICON_SVG,
            items: githubItems,
            error: currentState.error,
            errorCode: currentState.errorCode,
            truncated: currentState.truncated,
            openSet,
            activePrKey,
          })
        );
      }
      if (gitlabItems.length > 0 || hasGlIssue || currentFilter === 'all') {
        listEl.appendChild(
          createProviderSection({
            provider: 'gitlab',
            title: 'GitLab',
            iconSvg: GITLAB_ICON_SVG,
            items: gitlabItems,
            error: currentState.gitlabError,
            errorCode: currentState.gitlabErrorCode,
            truncated: currentState.gitlabTruncated,
            openSet,
            activePrKey,
          })
        );
      }
    }
  }

  const mutedFooter = el('mutedFooter');
  const mutedListEl = el('mutedList');
  if (mutedPrs.length > 0) {
    mutedFooter.classList.remove('hidden');
    el('toggleMutedBtn').textContent = showingMuted
      ? `Hide ${mutedPrs.length} muted`
      : `${mutedPrs.length} hidden`;
    mutedListEl.innerHTML = '';
    if (showingMuted) {
      mutedListEl.classList.remove('hidden');
      for (const pr of mutedPrs) {
        mutedListEl.appendChild(
          createPrRow(pr, { isMuted: true, openSet, activePrKey })
        );
      }
    } else {
      mutedListEl.classList.add('hidden');
    }
  } else {
    mutedFooter.classList.add('hidden');
    mutedListEl.classList.add('hidden');
  }

  if (prevFocusId) {
    const target = document.querySelector(`[data-focus-id="${CSS.escape(prevFocusId)}"]`);
    if (target) target.focus({ preventScroll: true });
  }
}

function readSettingsFromForm() {
  const patch = {
    extraQuery: el('optExtraQuery').value.trim(),
    syncIntervalMinutes: Number(el('optSyncInterval').value) || 2,
    sortOrder: el('optSortOrder').value || 'priority',
    gitlabUrl: el('optGitLabUrl').value.trim() || 'https://gitlab.com',
  };
  for (const [domId, settingKey] of CHECKBOX_BINDINGS) {
    patch[settingKey] = el(domId).checked;
  }
  return patch;
}

async function ensureGitLabHostPermission(origin) {
  if (!origin || origin === 'https://gitlab.com') return true;
  if (!chrome.permissions?.contains || !chrome.permissions?.request) return true;
  const pattern = `${origin}/*`;
  try {
    const already = await chrome.permissions.contains({ origins: [pattern] });
    if (already) return true;
    return await chrome.permissions.request({ origins: [pattern] });
  } catch {
    return false;
  }
}

function updateGitLabUrlPreview() {
  const enabled = el('optGitLabEnabled').checked;
  el('gitlabSettingsBody').classList.toggle('hidden', !enabled);
  const raw = el('optGitLabUrl').value.trim();
  const norm = normalizeGitLabOrigin(raw);
  const errEl = el('gitlabUrlError');
  const linkEl = el('createGitLabTokenLink');
  if (!norm.ok) {
    errEl.textContent = norm.error;
    errEl.classList.remove('hidden');
  } else {
    errEl.classList.add('hidden');
    linkEl.href = `${norm.origin}/-/user_settings/personal_access_tokens`;
  }
}

function updateQueryPreview() {
  const draftSettings = readSettingsFromForm();
  const validation = validateExtraQuery(draftSettings.extraQuery);
  const errEl = el('extraQueryError');
  const previewEl = el('queryPreview');

  if (!validation.ok) {
    errEl.textContent = validation.error;
    errEl.classList.remove('hidden');
    previewEl.classList.add('hidden');
    return;
  }

  errEl.classList.add('hidden');
  const queries = buildGitHubSearchQueries(draftSettings, {
    identityLogin: currentHasToken ? null : currentState.viewerLogin,
  });

  if (queries.length === 0) {
    previewEl.innerHTML = '';
    const msg = document.createElement('span');
    msg.textContent = 'Select at least one category above.';
    previewEl.appendChild(msg);
    previewEl.classList.remove('hidden');
    return;
  }

  previewEl.innerHTML = '';
  const sample = queries[0];
  const code = document.createElement('code');
  code.textContent = sample.query;
  const link = document.createElement('a');
  link.href = `https://github.com/search?type=pullrequests&q=${encodeURIComponent(sample.query)}`;
  link.target = '_blank';
  link.rel = 'noreferrer';
  link.textContent = `Test "${sample.reason}" query on GitHub ↗`;
  previewEl.append(code, link);
  previewEl.classList.remove('hidden');
}

function renderConnectionControls() {
  const savedBanner = el('tokenSavedState');
  const clearTokenBtn = el('clearTokenBtn');
  if (currentHasToken) {
    savedBanner.textContent = currentState.viewerLogin
      ? `✓ Connected as @${currentState.viewerLogin} (GraphQL PAT)`
      : '✓ PAT saved (GraphQL API active)';
    savedBanner.classList.remove('hidden');
    clearTokenBtn.classList.remove('hidden');
  } else {
    savedBanner.classList.add('hidden');
    clearTokenBtn.classList.add('hidden');
  }

  const glSavedBanner = el('gitlabTokenSavedState');
  const clearGlTokenBtn = el('clearGitLabTokenBtn');
  if (currentHasGitLabToken) {
    glSavedBanner.textContent = currentState.gitlabViewerLogin
      ? `✓ Connected as @${currentState.gitlabViewerLogin} (GitLab PAT)`
      : '✓ GitLab PAT saved';
    glSavedBanner.classList.remove('hidden');
    clearGlTokenBtn.classList.remove('hidden');
  } else {
    glSavedBanner.classList.add('hidden');
    clearGlTokenBtn.classList.add('hidden');
  }

  const debugEl = el('syncDebugLine');
  const debugParts = [];
  const dbg = currentState.syncDebug;
  if (dbg && Object.keys(dbg).length > 0) {
    const modeLabel = currentHasToken ? 'PAT' : 'Session';
    const userLabel = currentState.viewerLogin ? `@${currentState.viewerLogin} · ` : '';
    debugParts.push(
      `GitHub (${userLabel}${modeLabel}): ` +
        Object.entries(dbg)
          .map(([k, v]) => `${k}: ${v}`)
          .join(' · ')
    );
  }
  const glDbg = currentState.gitlabDebug;
  if (currentSettings.gitlabEnabled && glDbg && Object.keys(glDbg).length > 0) {
    const glMode = currentHasGitLabToken ? 'PAT' : 'Session';
    const glUser = currentState.gitlabViewerLogin ? `@${currentState.gitlabViewerLogin} · ` : '';
    debugParts.push(
      `GitLab (${glUser}${glMode}): ` +
        Object.entries(glDbg)
          .map(([k, v]) => `${k}: ${v}`)
          .join(' · ')
    );
  }
  if (debugParts.length > 0) {
    debugEl.textContent = debugParts.join(' | ');
    debugEl.classList.remove('hidden');
  } else {
    debugEl.classList.add('hidden');
  }
}

function populateSettingsForm() {
  for (const [domId, settingKey] of CHECKBOX_BINDINGS) {
    el(domId).checked = Boolean(currentSettings[settingKey]);
  }
  el('optExtraQuery').value = currentSettings.extraQuery || '';
  el('optSyncInterval').value = String(currentSettings.syncIntervalMinutes || 2);
  el('optSortOrder').value = currentSettings.sortOrder || 'priority';
  el('optGitLabUrl').value = currentSettings.gitlabUrl || 'https://gitlab.com';

  el('optToken').value = '';
  el('tokenStatus').textContent = '';
  el('tokenStatus').className = 'token-status';
  el('optGitLabToken').value = '';
  el('gitlabTokenStatus').textContent = '';
  el('gitlabTokenStatus').className = 'token-status';
  el('settingsError').classList.add('hidden');

  renderConnectionControls();
  updateQueryPreview();
  updateGitLabUrlPreview();
}

function setView(showSettings) {
  showingSettings = showSettings;
  el('listView').classList.toggle('hidden', showSettings);
  el('settingsView').classList.toggle('hidden', !showSettings);
  el('settingsBtn').classList.toggle('active', showSettings);
  if (showSettings) {
    populateSettingsForm();
  } else {
    render();
  }
}

function render() {
  renderHeader();
  renderAlert();
  renderList();
}

function applyPayload(res) {
  if (!res) return;
  if (res.settings) currentSettings = { ...DEFAULT_SETTINGS, ...res.settings };
  if (typeof res.hasToken === 'boolean') currentHasToken = res.hasToken;
  if (typeof res.hasGitLabToken === 'boolean') currentHasGitLabToken = res.hasGitLabToken;
  if (res.state) currentState = res.state;
  if (!showingSettings) render();
  else renderHeader();
}

async function init() {
  try {
    const stored = await chrome.storage.local.get(COLLAPSED_STORAGE_KEY);
    if (Array.isArray(stored[COLLAPSED_STORAGE_KEY])) {
      collapsedStacks = new Set(stored[COLLAPSED_STORAGE_KEY]);
    }
  } catch {
    // Ignore
  }

  const res = await send({ type: 'GET_STATE' });
  if (res?.ok) {
    applyPayload(res);
  }

  const elapsed = Date.now() - (currentState.lastSyncedAt || 0);
  if (currentSettings.enabled && elapsed > 45_000 && !currentState.syncing) {
    currentState.syncing = true;
    renderHeader();
    try {
      const syncRes = await send({ type: 'SYNC_NOW' });
      applyPayload(syncRes);
    } finally {
      if (currentState.syncing) {
        currentState.syncing = false;
        renderHeader();
      }
    }
  }
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'STATE_UPDATED') {
    applyPayload(msg);
  } else if (msg?.type === 'TABS_UPDATED') {
    currentState.openPrKeys = msg.openPrKeys || [];
    currentState.activePrKey = msg.activePrKey || null;
    if (!showingSettings) updateTabHighlightsInPlace();
  }
});

// --- Event Listeners ---

el('syncBtn').addEventListener('click', async () => {
  if (!currentSettings.enabled) return;
  currentState.syncing = true;
  renderHeader();
  try {
    const res = await send({ type: 'SYNC_NOW', forceRefresh: true });
    applyPayload(res);
  } finally {
    currentState.syncing = false;
    renderHeader();
  }
});

el('settingsBtn').addEventListener('click', () => {
  setView(!showingSettings);
});

el('cancelSettingsBtn').addEventListener('click', () => {
  setView(false);
});

el('filterPills').addEventListener('click', (e) => {
  const btn = e.target.closest('.pill');
  if (!btn) return;
  currentFilter = btn.dataset.filter || 'all';
  el('filterPills').querySelectorAll('.pill').forEach((p) => {
    p.classList.toggle('active', p === btn);
  });
  renderList();
});

el('toggleMutedBtn').addEventListener('click', () => {
  showingMuted = !showingMuted;
  renderList();
});

el('clearMutedBtn').addEventListener('click', async () => {
  const res = await send({ type: 'CLEAR_MUTED' });
  showingMuted = false;
  applyPayload(res);
});

for (const id of ['optExtraQuery', 'optAuthored', 'optReviewRequested', 'optAssigned', 'optDrafts']) {
  el(id).addEventListener('input', updateQueryPreview);
  el(id).addEventListener('change', updateQueryPreview);
}

for (const id of ['optGitLabEnabled', 'optGitLabUrl']) {
  el(id).addEventListener('input', updateGitLabUrlPreview);
  el(id).addEventListener('change', updateGitLabUrlPreview);
}

el('testTokenBtn').addEventListener('click', async () => {
  const token = el('optToken').value.trim();
  const statusEl = el('tokenStatus');
  statusEl.textContent = 'Testing token & search…';
  statusEl.className = 'token-status';
  try {
    const res = await send({ type: 'TEST_TOKEN', token });
    if (res?.ok) {
      statusEl.textContent = `✓ Connected as @${res.login}`;
      statusEl.className = 'token-status ok';
    } else {
      statusEl.textContent = `✕ ${res?.error || 'Token test failed'}`;
      statusEl.className = 'token-status err';
    }
  } catch (err) {
    statusEl.textContent = `✕ ${err?.message || 'Token test failed'}`;
    statusEl.className = 'token-status err';
  }
});

el('saveTokenBtn').addEventListener('click', async () => {
  const token = el('optToken').value.trim();
  const statusEl = el('tokenStatus');
  if (!token) {
    statusEl.textContent = 'Paste a token first.';
    statusEl.className = 'token-status err';
    return;
  }
  statusEl.textContent = 'Saving & syncing…';
  statusEl.className = 'token-status';
  try {
    const res = await send({ type: 'SET_TOKEN', token });
    if (!res?.ok) {
      statusEl.textContent = `✕ ${res?.error || 'Could not save token.'}`;
      statusEl.className = 'token-status err';
      return;
    }
    applyPayload(res);
    el('optToken').value = '';
    renderConnectionControls();
    updateQueryPreview();

    if (res.state?.error) {
      statusEl.textContent = `Token saved, but sync failed: ${res.state.error}`;
      statusEl.className = 'token-status err';
    } else if (!res.settings?.enabled) {
      statusEl.textContent = '✓ Token saved (live syncing is currently paused).';
      statusEl.className = 'token-status ok';
    } else {
      statusEl.textContent = '✓ Token saved and synced.';
      statusEl.className = 'token-status ok';
    }
  } catch (err) {
    statusEl.textContent = `✕ ${err?.message || 'Could not save token.'}`;
    statusEl.className = 'token-status err';
  }
});

el('clearTokenBtn').addEventListener('click', async () => {
  const statusEl = el('tokenStatus');
  statusEl.textContent = 'Switching to Chrome session…';
  statusEl.className = 'token-status';
  try {
    const res = await send({ type: 'CLEAR_TOKEN' });
    if (!res?.ok) {
      statusEl.textContent = `✕ ${res?.error || 'Could not remove token.'}`;
      statusEl.className = 'token-status err';
      return;
    }
    applyPayload(res);
    renderConnectionControls();
    updateQueryPreview();

    if (res.state?.error) {
      statusEl.textContent = `Token removed, but session sync failed: ${res.state.error}`;
      statusEl.className = 'token-status err';
    } else if (!res.settings?.enabled) {
      statusEl.textContent = '✓ Token removed (live syncing is currently paused).';
      statusEl.className = 'token-status ok';
    } else {
      statusEl.textContent = '✓ Token removed — using Chrome GitHub session.';
      statusEl.className = 'token-status ok';
    }
  } catch (err) {
    statusEl.textContent = `✕ ${err?.message || 'Could not clear token.'}`;
    statusEl.className = 'token-status err';
  }
});

el('testGitLabTokenBtn').addEventListener('click', async () => {
  const token = el('optGitLabToken').value.trim();
  const statusEl = el('gitlabTokenStatus');
  const norm = normalizeGitLabOrigin(el('optGitLabUrl').value);
  if (!norm.ok) {
    statusEl.textContent = `✕ ${norm.error}`;
    statusEl.className = 'token-status err';
    return;
  }
  const granted = await ensureGitLabHostPermission(norm.origin);
  if (!granted) {
    statusEl.textContent = `✕ Chrome permission denied for ${new URL(norm.origin).host}.`;
    statusEl.className = 'token-status err';
    return;
  }
  statusEl.textContent = 'Testing GitLab token…';
  statusEl.className = 'token-status';
  try {
    const res = await send({ type: 'TEST_GITLAB_TOKEN', token, gitlabUrl: norm.origin });
    if (res?.ok) {
      statusEl.textContent = `✓ Connected as @${res.login}`;
      statusEl.className = 'token-status ok';
    } else {
      statusEl.textContent = `✕ ${res?.error || 'Token test failed'}`;
      statusEl.className = 'token-status err';
    }
  } catch (err) {
    statusEl.textContent = `✕ ${err?.message || 'Token test failed'}`;
    statusEl.className = 'token-status err';
  }
});

el('saveGitLabTokenBtn').addEventListener('click', async () => {
  const token = el('optGitLabToken').value.trim();
  const statusEl = el('gitlabTokenStatus');
  if (!token) {
    statusEl.textContent = 'Paste a token first.';
    statusEl.className = 'token-status err';
    return;
  }
  const norm = normalizeGitLabOrigin(el('optGitLabUrl').value);
  if (!norm.ok) {
    statusEl.textContent = `✕ ${norm.error}`;
    statusEl.className = 'token-status err';
    return;
  }
  const granted = await ensureGitLabHostPermission(norm.origin);
  if (!granted) {
    statusEl.textContent = `✕ Chrome permission denied for ${new URL(norm.origin).host}.`;
    statusEl.className = 'token-status err';
    return;
  }
  statusEl.textContent = 'Saving & syncing…';
  statusEl.className = 'token-status';
  try {
    if (norm.origin !== currentSettings.gitlabUrl || !currentSettings.gitlabEnabled) {
      await send({
        type: 'UPDATE_SETTINGS',
        patch: { gitlabUrl: norm.origin, gitlabEnabled: true },
      });
    }
    const res = await send({ type: 'SET_GITLAB_TOKEN', token });
    if (!res?.ok) {
      statusEl.textContent = `✕ ${res?.error || 'Could not save token.'}`;
      statusEl.className = 'token-status err';
      return;
    }
    applyPayload(res);
    el('optGitLabToken').value = '';
    el('optGitLabEnabled').checked = true;
    renderConnectionControls();
    updateGitLabUrlPreview();

    if (res.state?.gitlabError) {
      statusEl.textContent = `Token saved, but sync failed: ${res.state.gitlabError}`;
      statusEl.className = 'token-status err';
    } else {
      statusEl.textContent = '✓ GitLab token saved and synced.';
      statusEl.className = 'token-status ok';
    }
  } catch (err) {
    statusEl.textContent = `✕ ${err?.message || 'Could not save token.'}`;
    statusEl.className = 'token-status err';
  }
});

el('clearGitLabTokenBtn').addEventListener('click', async () => {
  const statusEl = el('gitlabTokenStatus');
  statusEl.textContent = 'Switching to Chrome session…';
  statusEl.className = 'token-status';
  try {
    const res = await send({ type: 'CLEAR_GITLAB_TOKEN' });
    if (!res?.ok) {
      statusEl.textContent = `✕ ${res?.error || 'Could not remove token.'}`;
      statusEl.className = 'token-status err';
      return;
    }
    applyPayload(res);
    renderConnectionControls();
    if (res.state?.gitlabError) {
      statusEl.textContent = `Token removed, but session sync failed: ${res.state.gitlabError}`;
      statusEl.className = 'token-status err';
    } else {
      statusEl.textContent = '✓ Token removed — using Chrome GitLab session.';
      statusEl.className = 'token-status ok';
    }
  } catch (err) {
    statusEl.textContent = `✕ ${err?.message || 'Could not clear token.'}`;
    statusEl.className = 'token-status err';
  }
});

el('settingsView').addEventListener('submit', async (e) => {
  e.preventDefault();
  const patch = readSettingsFromForm();
  const settingsErr = el('settingsError');

  const validation = validateExtraQuery(patch.extraQuery);
  if (!validation.ok) {
    settingsErr.textContent = validation.error;
    settingsErr.classList.remove('hidden');
    return;
  }

  if (patch.gitlabEnabled) {
    const glNorm = normalizeGitLabOrigin(patch.gitlabUrl);
    if (!glNorm.ok) {
      settingsErr.textContent = glNorm.error;
      settingsErr.classList.remove('hidden');
      return;
    }
    patch.gitlabUrl = glNorm.origin;
    const granted = await ensureGitLabHostPermission(glNorm.origin);
    if (!granted) {
      settingsErr.textContent = `Grant Chrome host permission for ${new URL(glNorm.origin).host} to sync GitLab.`;
      settingsErr.classList.remove('hidden');
      return;
    }
  }

  if (!patch.includeAuthored && !patch.includeReviewRequested && !patch.includeAssigned) {
    settingsErr.textContent = 'Enable at least one PR category above.';
    settingsErr.classList.remove('hidden');
    return;
  }

  settingsErr.classList.add('hidden');
  const saveBtn = el('saveSettingsBtn');
  saveBtn.disabled = true;
  saveBtn.textContent = 'Saving…';

  try {
    const res = await send({ type: 'UPDATE_SETTINGS', patch });
    if (!res?.ok) {
      settingsErr.textContent = res?.error || 'Could not save settings.';
      settingsErr.classList.remove('hidden');
      return;
    }
    applyPayload(res);
    setView(false);
  } catch (err) {
    settingsErr.textContent = err?.message || 'Could not save settings.';
    settingsErr.classList.remove('hidden');
  } finally {
    saveBtn.disabled = false;
    saveBtn.textContent = 'Save & Sync';
  }
});

init();
