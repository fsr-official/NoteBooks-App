# NoteBooks-App — agent guide

Desktop + mobile shell (Electron/Capacitor) around the pinned NoteBooks-Client static export. This repo replaces the retired `NoteBooks-Electron`.

- Renderer is built from the pinned Client commit in `client-source.json`; its source is never copied into this repo.
- The Backend API base is baked into the static build via `NOTEBOOKS_BACKEND_API_BASE_URL` (validated HTTPS URL, trailing `/api/v1/`) — never commit a local dev value.
- `server/` source is read-only; `local/` source is per-user device storage.
- Untracked in the workspace root as of 2026-12-21 — needs registration (see workspace plan).
- Frozen pins: `pnpm@12.18.0`, node >= 20.9.0, electron ^36.4.0, typescript ^5.8.3.
- Workspace plan home: [`../plans/INDEX.md`](../plans/INDEX.md).
