# MAGSched — offline MAGFest schedule PWA

A self-contained, offline-first schedule app for Super MAGFest. Pulls the public
MAGSched cache (`schedule.magfest.net`), stores everything on-device, and gives you:

- **Dark mode** (follows system, or force light/dark in Settings).
- **Calendar timeline** — one continuous scroll across the whole event, **Now** button + day-jump bar.
  - *My Schedule* scope: your starred items as packed columns.
  - *Everything* scope: one lane per room.
  - Overlaps scroll horizontally; **minimum column width** is a setting.
  - Filter by event type (tracks) + room (locations) + text; lanes collapse to only what's shown.
- **What changed** — client-side snapshot diffs: since last pull, since first pull, or between any two.
- **Event detail** with the parsed `Format:` surfaced as a field.
- **Manual export/import** (full backup incl. schedule, or picks-only) — JSON file.

No backend. No accounts. Times shown in Eastern.

## Run it

It's static files — any HTTPS static host works. Service workers (offline + install)
require a **secure context**: HTTPS *or* `http://localhost`.

**Full local test (service worker works on localhost):**
```
cd magsched
python3 -m http.server 8080
# open http://localhost:8080 on the same machine
```

**On your phone (needs HTTPS):** drop this folder on any static host —
[Cloudflare Pages](https://pages.cloudflare.com/), [Netlify drop](https://app.netlify.com/drop),
or GitHub Pages — then open the URL on your phone and use the browser menu →
**Add to Home Screen**. First launch fetches the schedule (CORS is open on the API)
and caches it to IndexedDB; after that it works offline.

## Notes

- `navigator.storage.persist()` is requested on first run so your picks/snapshots
  aren't evicted under storage pressure (Settings shows the status).
- The schedule API has no server-side "updated_at", so change tracking diffs your
  own stored snapshots — "since last pull" means since *this app* last refreshed.
- It will **not** run as a Claude artifact: that sandbox blocks cross-origin fetch,
  service workers, and downloads. Use static hosting or localhost.

## Dev

`node --check app.js` for syntax. Pure logic (packing/diff/format) and the render
pipeline were unit-tested; `gen_icons.py` regenerates the icons (needs Pillow).
