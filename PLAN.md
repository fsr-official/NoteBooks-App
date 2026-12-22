# NoteBooks-App — Migration Plan to New Client Setup

**Last updated:** 2026-12-22  
**Target:** Align NoteBooks-App (Electron/Capacitor shell) with the repaired NoteBooks-Client static export (CI green at `1c320c7`)

---

## Context

The NoteBooks-Client static export has been repaired (Supabase → Backend port complete):

| Area | Old (broken WIP) | New (verified) |
|------|------------------|----------------|
| **Auth** | Supabase browser client + `onAuthStateChange` | Backend-native: `login()`, `signup()`, `signOut()`, token in localStorage |
| **Session** | Supabase session + access token | Single Backend access token (`notebooks:v2:access-token`) |
| **GitHub OAuth** | Supabase OAuth flow | Backend `/auth/github` URL + redirect to `app://notebooks` |
| **Captcha** | `NEXT_PUBLIC_TURNSTILE_SITE_KEY` in env | Runtime fetch from Backend `/auth/captcha` |
| **API base** | `NEXT_PUBLIC_NOTEBOOKS_API_BASE_URL` | Same, but Backend contract updated |
| **Reader route** | `/reader?id=...` | `/read?owner=...&repo=...&path=...` |
| **Public indexes** | Supabase direct + Upstash Redis | Backend `/public-indexes/repositories` + `/public-indexes/{group}/tree` |
| **Admin** | Supabase admin RPC | Backend `/api/v1/admin/*` |
| **AI/Rate limits** | Supabase RPC + Redis | Backend-mediated |

**NoteBooks-App changes required:** The Electron shell builds the Client from a pinned commit (`client-source.json`), serves it via `app://notebooks` protocol, and proxies API calls to the Backend. The shell itself doesn't use Supabase, but it must align with the Client's new contracts.

---

## Migration Steps

### 1. Update Pinned Client Commit (`client-source.json`)

**File:** `client-source.json`

```json
{
  "commit": "<NEW_CLIENT_COMMIT_SHA>",
  "defaultPath": "/home/harshit9745/SFXFolder/NoteBooks-Project/NoteBooks-Client"
}
```

- Get the new commit SHA from NoteBooks-Client `main` branch (currently `1c320c7` or later)
- Verify the commit passes all Client checks: `pnpm typecheck && pnpm test && pnpm lint && pnpm build`
- Update `defaultPath` if the Client checkout location changed

**Why:** The shell builds the Client from this exact commit. The old pinned commit (`8c9e787`) had the broken WIP.

---

### 2. Verify Build Script Compatibility (`scripts/build-client.mjs`)

**File:** `scripts/build-client.mjs`

Current script sets:
```javascript
environment.NEXT_PUBLIC_NOTEBOOKS_API_BASE_URL = "app://notebooks/api/v1/";
environment.NOTEBOOKS_BUILD_ID = expectedCommit;
```

**Required changes:** None — the script correctly uses `app://notebooks` protocol origin. The Client build will use this as its API base.

**Verify:**
- Run `pnpm build:client` — should produce `out/renderer/` with 72+ routes
- Check `out/renderer/index.html` loads without errors

---

### 3. Update API Proxy for New Backend Contracts (`src/main/api-proxy.ts`)

**File:** `src/main/api-proxy.ts`

**Current state:** Proxies `app://notebooks/api/v1/*` to Backend with `Origin: app://notebooks` header.

**Required changes:**

| Endpoint | Old path | New path | Notes |
|----------|----------|----------|-------|
| Public repo index | `/public-indexes/repositories` | Same | ✅ No change |
| Public file tree | `/public-indexes/{group}/tree` | Same | ✅ No change |
| Auth captcha config | N/A (Supabase) | `/auth/captcha` | Client fetches at runtime |
| GitHub OAuth URL | N/A (Supabase) | `/auth/github` | Backend returns redirect URL |
| Login/Signup | N/A (Supabase) | `/auth/login`, `/auth/signup` | Not proxied — Client calls directly |
| Reader content | `/reader` (Client route) | `/read` (Client route) | Static export, not proxied |

**Action:** No code changes needed in `api-proxy.ts` — it forwards all `app://notebooks/api/v1/*` to Backend. The Backend must implement the new endpoints.

**Verify:** After Backend deployment, test:
```bash
curl -H "Origin: app://notebooks" https://backend.example.invalid/api/v1/auth/captcha
curl -H "Origin: app://notebooks" https://backend.example.invalid/api/v1/public-indexes/repositories
```

---

### 4. Update GitHub OAuth Flow (`src/main/github-oauth.ts`)

**File:** `src/main/github-oauth.ts`

**Current flow:**
1. `buildAuthorizeUrl()` → GitHub OAuth authorize URL (uses `NOTEBOOKS_GITHUB_CLIENT_ID`)
2. `captureCodeInWindow()` → opens embedded window, intercepts redirect to `http://localhost:34427/auth/github/callback`
3. `exchangeGitHubCode(code)` → POST to Backend `/api/v1/auth/github` with code
4. Backend returns token → stored encrypted in `userData/github-token.enc`

**Required changes:**

| Aspect | Old | New |
|--------|-----|-----|
| OAuth client | GitHub App (fine-grained) | Same |
| Redirect URI | `http://localhost:34427/auth/github/callback` | Same |
| Code exchange | Backend `/api/v1/auth/github` | Same endpoint, new response shape |
| Token storage | Encrypted file | Same |

**New Backend contract (expected):**
```typescript
// POST /api/v1/auth/github
// Body: { code: string, redirectUri: string }
// Response: { access_token: string; refresh_token?: string; user: { id: string; email: string } }
```

**Action:** Update `exchangeGitHubCode()` to handle new response shape. The `access_token` becomes the Backend session token (not a GitHub token).

**Verify:** Manual test — run `pnpm build && pnpm start`, click "Connect to GitHub", complete flow, verify `window.notebooksDesktop.getGitHubToken()` returns a token.

---

### 5. Update Preload Bridge for New Client Contracts (`src/preload/index.ts`)

**File:** `src/preload/index.ts`

**Current bridge:** Exposes `notebooksDesktop` with local/remote notes, GitHub auth, updates, versioning.

**Required changes:**

| Bridge method | Current | New Client compatibility |
|---------------|---------|--------------------------|
| `githubAuthorizeUrl()` | Returns GitHub OAuth URL | ✅ Works — calls main `github-oauth:authorize-url` |
| `exchangeGitHubCode()` | Exchanges code for token | ✅ Works — calls main `github-oauth:exchange` |
| `listRemoteNotes()` | Lists user's GitHub repo notes | ✅ Works — calls main `remote-notes:list` |
| `readRemoteNote()` | Reads note from GitHub | ✅ Works — calls main `remote-notes:read` |
| `writeRemoteNote()` | Writes note to GitHub | ✅ Works — calls main `remote-notes:write` |

**No changes needed** — the preload bridge is independent of Client auth changes. The main process handles Backend communication.

---

### 6. Update Main Process Remote Source (`src/main/remote-source.ts`)

**File:** `src/main/remote-source.ts`

**Current:** Uses GitHub token from `github-oauth.ts` to call GitHub API directly for note CRUD.

**Impact:** **No changes needed** — the remote source continues to use the user's GitHub token (stored by `github-oauth.ts`) to call GitHub API directly. The Backend is not in this path.

**Verify:** `pnpm build && pnpm start` → connect GitHub → list remote notes → read/write a note.

---

### 7. Update Server Source for Public Indexes (`src/main/server-source.ts`)

**File:** `src/main/server-source.ts`

**Current:** Fetches public indexes from Backend `/public-indexes/repositories` and `/public-indexes/{group}/tree` with `Origin: app://notebooks`.

**Impact:** **No changes needed** — the Backend endpoints are unchanged. The Client now uses the same endpoints.

**Verify:** Open a public note in the shell — should load via `ServerNoteSource`.

---

### 8. Update Auto-Updater (`src/main/updater.ts`)

**File:** `src/main/updater.ts`

**Current:** Polls Backend `/api/v1/updates/latest` and SSE `/api/v1/updates/stream`.

**Impact:** **No changes needed** — updater is independent of Client auth.

---

### 9. Update Protocol Handler (`src/main/protocol.ts`)

**File:** `src/main/protocol.ts`

**Current:** Registers `app://notebooks` protocol, serves static files from `out/renderer/`, sets CSP with `connect-src 'self' app://notebooks`.

**Required changes:**

**CSP Update** — The Client now makes direct `fetch` calls to Backend HTTPS URLs (not via `app://notebooks` proxy) for:
- `/auth/captcha` (runtime config)
- `/auth/login`, `/auth/signup` (auth)
- `/auth/github` (OAuth redirect)

**Action:** Update CSP in `protocol.ts`:
```typescript
// Line ~80: add Backend origin to connect-src
"connect-src 'self' app://notebooks https://notebooks-backend.vercel.app",
```

**Note:** The exact Backend URL comes from `NOTEBOOKS_BACKEND_API_BASE_URL` env var. Consider making CSP dynamic or allowing all HTTPS.

---

### 10. Update Capacitor Web Build (`src/web/`)

**Files:** `src/web/vite.config.ts`, `src/web/index.html`, `src/web/main.tsx`

**Impact:** The web build (for iOS/Android) uses the same static export. Ensure:
- `vite.config.ts` outputs to `out/renderer/` or similar
- CSP in `index.html` allows Backend HTTPS origin
- `main.tsx` initializes the same way

**Action:** Verify `pnpm build:web` produces working mobile build.

---

### 11. Environment Variables (`.env.example` and runtime)

**File:** `.env.example`

**Current:**
```bash
NOTEBOOKS_BACKEND_API_BASE_URL=https://backend.example.invalid/api/v1/
NOTEBOOKS_GITHUB_CLIENT_ID=
NOTEBOOKS_GITHUB_REDIRECT_URI=http://localhost:34427/auth/github/callback
```

**Required:** No new variables. The Client now reads `NEXT_PUBLIC_NOTEBOOKS_API_BASE_URL` at build time (set to `app://notebooks/api/v1/` by build script). The shell's `NOTEBOOKS_BACKEND_API_BASE_URL` is used by the main process proxy/updater.

**Runtime:** Set `NOTEBOOKS_BACKEND_API_BASE_URL` to your Backend URL (validated HTTPS, ends in `/api/v1/`).

---

### 12. Verify End-to-End

**Prerequisites:**
- NoteBooks-Client `main` at new commit (all checks green)
- NoteBooks-Backend deployed with new contracts
- `client-source.json` updated to new Client commit
- `NOTEBOOKS_BACKEND_API_BASE_URL` set to Backend URL

**Steps:**
```bash
# 1. Clean build
pnpm install --frozen-lockfile
pnpm build:client    # builds Client from pinned commit
pnpm build:electron  # compiles main/preload
pnpm build:web       # optional: mobile build

# 2. Run desktop app
pnpm start

# 3. Manual verification checklist
```

**Verification Checklist:**

| Test | Expected |
|------|----------|
| App launches, shows home page | ✅ Static export loads |
| Navigate to `/read?owner=...&repo=...&path=...` | ✅ Reader loads note |
| Click "Sign in" → email/password | ✅ Calls Backend `/auth/login` |
| Click "Sign in with GitHub" | ✅ Opens OAuth window, exchanges code |
| Captcha loads on auth pages | ✅ Fetches `/auth/captcha` config |
| Public notes list (Science, Commerce, etc.) | ✅ Fetches `/public-indexes/*` |
| Connect GitHub → list remote notes | ✅ GitHub OAuth + GitHub API |
| Write remote note | ✅ GitHub API write |
| Local notes (choose folder, read/write) | ✅ File system ops |
| Auto-updater checks for updates | ✅ Polls Backend `/updates/latest` |
| Version history window opens | ✅ Lists Electron git tags |

---

## Backend Contract Requirements

The Backend **must** implement these endpoints for the new Client to work:

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/auth/captcha` | Returns `{ siteKey: string, isProduction: boolean }` |
| POST | `/auth/login` | Email/password → `{ access_token, refresh_token?, user }` |
| POST | `/auth/signup` | Email/password/captcha → `{ access_token, refresh_token?, user }` |
| POST | `/auth/signout` | Invalidates session |
| POST | `/auth/refresh` | Refresh token → new access token |
| GET | `/auth/me` | Returns `{ id, email, user_metadata, app_metadata, needs_setup }` |
| POST | `/auth/github` | Exchanges GitHub code → `{ access_token, refresh_token?, user }` |
| GET | `/auth/github` | Returns GitHub OAuth authorize URL |
| POST | `/auth/set-password` | Sets password for account |
| GET | `/public-indexes/repositories` | Public repo index |
| GET | `/public-indexes/{group}/tree` | Public file tree for group |
| GET | `/updates/latest` | Latest desktop release |
| GET | `/updates/stream` | SSE for update pushes |

---

## Rollback Plan

If issues arise after updating `client-source.json`:

1. Revert `client-source.json` to previous commit (`8c9e787`)
2. Run `pnpm build:client && pnpm build:electron`
3. The old Client (with Supabase) will work with existing Backend (if Backend still supports old contracts)

**Note:** The old Client has broken auth (Supabase direct) — only use rollback for emergency debugging.

---

## Timeline & Ownership

| Step | Owner | Target Date | Status |
|------|-------|-------------|--------|
| 1. Update `client-source.json` | | 2026-12-22 | Pending |
| 2. Verify `build:client` | | 2026-12-22 | Pending |
| 3. Update CSP in `protocol.ts` | | 2026-12-22 | Pending |
| 4. Update `github-oauth.ts` for new token response | | 2026-12-23 | Pending |
| 5. Deploy Backend with new contracts | Backend team | 2026-12-23 | Pending |
| 6. Full E2E verification | | 2026-12-24 | Pending |
| 7. Update CI pins (if any) | | 2026-12-24 | Pending |

---

## Verification Log

| Date | Commit | Result | Notes |
|------|--------|--------|-------|
| | | | |

---

## References

- NoteBooks-Client repair summary: `../NoteBooks-Client/PROJECT_SUMMARY.md`
- NoteBooks-Client architecture decisions: `../NoteBooks-Client/ARCHITECTURE_DECISIONS.md`
- NoteBooks-Client playbook: `../NoteBooks-Client/PLAN.md`
- Workspace plan: `../plans/INDEX.md`