# Tote — Agent Guide

Read and follow [CLAUDE.md](./CLAUDE.md) before making changes. It is the shared
development guide for every coding agent in this repository, regardless of the
agent product being used.

Tote has three user-facing apps:

1. **Web app** — the root Next.js app in `src/`
2. **Chrome extension** — the browser extension in `chrome-extension/`
3. **iOS mobile app** — the React Native/Expo app in `mobile-app/`

Identify which app a task affects before editing. Cross-app behavior may require
coordinated changes; in particular, follow the extraction-sync rule in
`CLAUDE.md` when changing extraction logic.

When working in a directory that contains a more specific `AGENTS.md` or
`CLAUDE.md`, read that guide too. The closest guide to the files being changed
takes precedence when instructions differ.
