# Live Pull Requests for Google Chrome

An Arc & Dia-inspired **Live Pull Requests Sidebar** Chrome extension (Manifest V3) that keeps your open **GitHub PRs** and **GitLab MRs** synced in Chrome's Side Panel — with GitHub prioritized on top, GitLab grouped cleanly below, collapsible stacks, live CI & review status icons, and zero build dependencies.

## Features

- **Side Panel First**: Clicking the toolbar icon (or pressing `⌘⇧E` / `Ctrl+Shift+E`) toggles Chrome's Side Panel directly — no redundant popup and no auto-spawned background tabs. *(Tip: set **Settings → Appearance → Side panel → Show on left** in Chrome for an Arc/Dia-style left sidebar.)*
- **GitHub + GitLab in One Sidebar**: Shows **GitHub** on top and **GitLab** (`gitlab.com` or self-hosted) grouped below in collapsible sections, sharing the same Review / Mine / Assigned filters.
- **Collapsible Stacked PRs & MRs**: Automatically groups stacked PRs/MRs (GitHub native stacks, exact git branch chains, or same-repo ticket series like `PROJ-123`) into collapsible tree folders preserving stack positions (`2/3`, `3/3`).
- **Zero-Config Session Auth or Optional PAT**:
  - Works out of the box using your signed-in Chrome `github.com` and `gitlab.com` sessions (with live CI/pipeline and approval status icons).
  - Optionally add a read-only Personal Access Token for GitHub or GitLab (including self-hosted GitLab instances) in Settings.
- **Tab-Aware Navigation**: Highlights whichever PR or MR tab is currently active, marks open tabs with a subtle dot, focuses existing tabs on click (`⌘`-click / middle-click opens in background), and lets you hide items with optional auto-resurface on update.

## Install in Google Chrome

1. Clone or download this repository:
   ```bash
   git clone https://github.com/craigxchen/chrome-live-prs.git
   ```
2. Open Chrome and navigate to `chrome://extensions`.
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and select the cloned `chrome-live-prs` directory.
5. Pin **Live Pull Requests** to your toolbar and click it (or press `⌘⇧E` / `Ctrl+Shift+E`, customizable at `chrome://extensions/shortcuts`).

## Running Tests

```bash
node --test tests/*.test.mjs
```

## License

MIT — see [LICENSE](LICENSE).
