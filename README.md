# Page / File Copier + Web Inbox

A Chrome (MV3) extension that captures **whole source files from code hosts**, plus
page text and images, to a private web inbox hosted on Vercel (backed by Supabase).

The headline feature: on a code host it grabs the **entire file** — not just the
lines currently on screen — so you never have to scroll a virtualised editor to
copy a long file. Re-capturing the same file **updates one record in place**
instead of piling up duplicates.

## How it works

```
 a page you open / a manual capture (button or shortcut)
        │  content.js (top frame, if unlocked)
        │
        ├─ recognised code host (GitHub / GitLab / Bitbucket / Gitea…)
        │     → background.js fetches the file's RAW url (the whole file)
        │
        ├─ unknown code viewer (Monaco / CodeMirror / Ace…)
        │     → scroll the editor top-to-bottom and stitch the lines together
        │
        └─ ordinary page → page text + images (as before)
        ▼
 background.js ──POST /api/ingest (x-app-token)──►  Vercel ──►  Supabase
                                                                    │
 viewer (index.html) ◄──GET /api/list (x-app-token header)─────────┘
   search · filter · syntax-highlighted file cards · copy / download / delete
```

### Full-file capture

- **Recognised hosts** are turned into a raw-file URL and fetched whole in the
  background (bypasses page CSP, cross-origin under the extension's host
  permission). Works on GitHub, GitLab (incl. self-hosted), Bitbucket, and
  Gitea/Forgejo/Codeberg.
- **Unknown viewers** are handled by driving the editor's own scroll container
  from top to bottom and stitching the rendered lines back together, keyed by
  their absolute position so virtualised/recycled rows collapse to one logical
  line.
- **Private files** that the raw URL won't serve (401/404) fall back to the
  scroll-stitch path automatically.

### Same file → one record (dedupe / update-in-place)

Each file capture carries a stable, ref-less `file_key` (`host/repo:path`).
`/api/ingest` upserts on it, and a DB trigger bumps a version counter + `updated_at`
**only when the content actually changed** — identical re-captures are a no-op. So
one file is one card in the inbox, always showing the latest version (`v2`, `v3`…),
never a pile of duplicate blobs. Text and image captures (no `file_key`) still
insert as separate rows, exactly as before.

## Using the extension

1. `chrome://extensions` → enable **Developer mode** → **Load unpacked** → pick
   the `extension/` folder.
2. Click the icon, enter the password, **Unlock**.
3. **Auto-capture** runs on the pages you visit (toggle it with the power button).
4. **Capture now** button — or the keyboard shortcut (default `Ctrl/Cmd+Shift+Y`,
   rebindable at `chrome://extensions/shortcuts`) — forces a fresh full-file
   capture of the current tab, with a toast + toolbar badge confirming the result.
5. **Lock** clears the stored token. **Server settings** lets you point the
   extension at a different deployment without editing any source.

## The viewer (`web/index.html`)

Single dependency-free page: searchable, filterable (Files / Text / Images) card
grid with syntax-highlighted file cards (line numbers, language badge, version,
copy / download / open-source / delete), a detail modal with a wrap toggle,
light + dark themes, incremental updates (no full-page re-render), skeleton +
error + empty states, and header-based auth (the token is never put in the URL).

## Password / auth model

- The password is never stored in the extension; `/api/auth` validates it against
  `AUTH_PASSWORD` and returns the shared `ACCESS_TOKEN`, which clients hold.
- All data endpoints are gated by that token (`x-app-token` header).
- It is a single shared secret: anyone with it reads/deletes everything. Personal
  tool, not a hardened store.

## Backend / data

- `web/api/auth.js` — validate password, return token.
- `web/api/ingest.js` — receive captures; clean `text`, store `file`/`image`
  **verbatim**; upsert `file` rows on `file_key`; hash content server-side.
- `web/api/list.js` — recent captures (`since_id` for polling, `before_id` to page).
- `web/api/delete.js` — delete one (`{id}`) or all (`{all:true}`).

Supabase table `page_captures` columns: `id`, `created_at`, `updated_at`,
`site_url`, `site_title`, `kind` (`text`|`image`|`file`), `content`, `file_key`
(unique), `file_path`, `repo`, `ref`, `lang`, `content_hash`, `capture_count`.

Env vars on the Vercel project: `AUTH_PASSWORD`, `ACCESS_TOKEN`, `SUPABASE_URL`,
`SUPABASE_ANON_KEY`.

## Limitations

- Private repos that need a token (not just cookies) can't be raw-fetched; the
  extension falls back to scraping the rendered page.
- The viewer window is capped at 300 rows (Load more); fine for a personal inbox.
- Cross-origin images the browser won't let a page read are stored as their URL.
