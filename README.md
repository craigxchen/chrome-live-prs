# Live Pull Requests for Google Chrome

An Arc & Dia-inspired **Live Pull Requests Sidebar** Chrome extension (Manifest V3) that keeps your open GitHub pull requests synced in Chrome's Side Panel — with collapsible PR stacks, live CI & review status icons, and zero build dependencies.

## Features

- **Side Panel First**: Clicking the toolbar icon (or pressing `⌘⇧E` / `Ctrl+Shift+E`) toggles Chrome's Side Panel directly — no redundant popup and no auto-spawned background tabs. *(Tip: set **Settings → Appearance → Side panel → Show on left** in Chrome for an Arc/Dia-style left sidebar.)*
- **Collapsible Stacked PRs**: Automatically groups stacked PRs (exact git branch chains in PAT/GraphQL mode, or same-repo ticket series like `PROJ-123` in Session mode) into collapsible tree folders ordered `1/N`…`N/N`.
- **Zero-Config or GitHub GraphQL PAT**:
  - Works out of the box using your signed-in Chrome `github.com` session (with live CI check and review status icons).
  - Optionally add a read-only Personal Access Token in Settings for faster GraphQL syncing and exact git branch-chain stack detection.
- **Tab-Aware Navigation**: Highlights whichever PR tab is currently active, marks open PR tabs with a subtle dot, focuses existing tabs on click (`⌘`-click / middle-click opens in background), and lets you hide PRs with optional auto-resurface on update.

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
