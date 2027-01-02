"use strict";
/* MAGSched — offline MAGFest schedule PWA. Vanilla JS, no deps. */

const API = "https://schedule.magfest.net";
const TZ = "America/New_York";
const GUTTER = 54;
const LS_PICKS = "magsched.picks";
const LS_SET = "magsched.settings";
const LS_CHECKED = "magsched.lastChecked";   // last refresh time (even when no changes stored)

/* ---------- tiny helpers ---------- */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const ce = (t, c) => { const e = document.createElement(t); if (c) e.className = c; return e; };
const clamp = (n, a, b) => Math.max(a, Math.min(b, n));

const state = {
  sessions: [], locById: {}, trkById: {}, maps: [], mapId: null,
  picks: new Set(), settings: {},
  snapshots: [],          // [{ts, sessions, locations, tracks, maps}] oldest->newest
  lastChecked: 0,         // most recent successful refresh (even when nothing changed)
  scope: "mine",          // 'mine' | 'all' | 'maps'
  filter: { tracks: { inc: new Set(), exc: new Set() }, locations: { inc: new Set(), exc: new Set() }, text: "" },
  listCollapsed: new Set(),
  friends: [],            // [{id,label,color,picks:[ids],hidden}]
  pendingPicks: null,     // picks decoded from a QR, awaiting a label
  epoch: 0, horizon: 0,
};

const DEFAULTS = { theme: "system", minWidth: 150, pxPerMin: 1.3,
  changesDesc: false, changesMineOnly: false, viewMode: "column" };
const NONE_TRACK = "__notype__", NONE_LOC = "__noroom__";
const LS_FRIENDS = "magsched.friends";
// 10 distinct friend colors; exhausted -> gray fallback
const FRIEND_PALETTE = ["#e5484d", "#3b82f6", "#16a34a", "#d97706", "#9333ea",
  "#0891b2", "#db2777", "#65a30d", "#ea580c", "#4f46e5"];
const FRIEND_GRAY = "#8a8f9c";
const FRIEND_PREFIX = "MAGS1:";

/* ---------- persistence: picks + settings ---------- */
function loadLocal() {
  try { state.picks = new Set(JSON.parse(localStorage.getItem(LS_PICKS) || "[]")); } catch { state.picks = new Set(); }
  let s = {}; try { s = JSON.parse(localStorage.getItem(LS_SET) || "{}"); } catch {}
  state.settings = Object.assign({}, DEFAULTS, s);
  state.lastChecked = +localStorage.getItem(LS_CHECKED) || 0;
  try { state.friends = JSON.parse(localStorage.getItem(LS_FRIENDS) || "[]"); } catch { state.friends = []; }
  if (!Array.isArray(state.friends)) state.friends = [];
}
function saveChecked(ts) { state.lastChecked = ts; try { localStorage.setItem(LS_CHECKED, String(ts)); } catch {} }
function saveFriends() { try { localStorage.setItem(LS_FRIENDS, JSON.stringify(state.friends)); } catch {} }
function savePicks() { try { localStorage.setItem(LS_PICKS, JSON.stringify([...state.picks])); } catch {} }
function saveSettings() { try { localStorage.setItem(LS_SET, JSON.stringify(state.settings)); } catch {} }

/* ---------- IndexedDB: snapshots ---------- */
function idb() {
  return new Promise((res, rej) => {
    const r = indexedDB.open("magsched", 1);
    r.onupgradeneeded = () => { if (!r.result.objectStoreNames.contains("snapshots")) r.result.createObjectStore("snapshots", { keyPath: "ts" }); };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function snapPut(snap) {
  const db = await idb();
  return new Promise((res, rej) => {
    const tx = db.transaction("snapshots", "readwrite");
    tx.objectStore("snapshots").put(snap);
    tx.oncomplete = res; tx.onerror = () => rej(tx.error);
  });
}
async function snapAll() {
  const db = await idb();
  return new Promise((res, rej) => {
    const out = [];
    const tx = db.transaction("snapshots", "readonly");
    tx.objectStore("snapshots").openCursor().onsuccess = e => {
      const c = e.target.result;
      if (c) { out.push(c.value); c.continue(); } else res(out.sort((a, b) => a.ts - b.ts)); };
    tx.onerror = () => rej(tx.error);
  });
}
async function snapClear() {
  const db = await idb();
  return new Promise((res, rej) => {
    const tx = db.transaction("snapshots", "readwrite");
    tx.objectStore("snapshots").clear();
    tx.oncomplete = res; tx.onerror = () => rej(tx.error);
  });
}
async function snapDelete(ts) {
  const db = await idb();
  return new Promise((res, rej) => {
    const tx = db.transaction("snapshots", "readwrite");
    tx.objectStore("snapshots").delete(ts);
    tx.oncomplete = res; tx.onerror = () => rej(tx.error);
  });
}
// Two snapshots are equal when no session was added, removed, or changed (description included).
function snapsEqual(a, b) {
  const d = diffSnaps(a, b, true);
  return !d.added.length && !d.removed.length && !d.changed.length;
}

/* ---------- time (Eastern) ---------- */
const _fmt = (o) => new Intl.DateTimeFormat("en-US", Object.assign({ timeZone: TZ }, o));
const fTime = _fmt({ hour: "numeric", minute: "2-digit" });
const fHour = _fmt({ hour: "numeric" });
const fDay = _fmt({ weekday: "short", month: "short", day: "numeric" });
const fParts = _fmt({ year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
function etParts(ms) {
  const p = {}; for (const x of fParts.formatToParts(ms)) if (x.type !== "literal") p[x.type] = x.value;
  return { y: +p.year, mo: +p.month, d: +p.day, h: +(p.hour === "24" ? 0 : p.hour), mi: +p.minute, s: +p.second };
}
function dateKey(ms) { const p = etParts(ms); return `${p.y}-${p.mo}-${p.d}`; }
function etMidnight(ms) { const p = etParts(ms); return ms - ((p.h * 3600 + p.mi * 60 + p.s) * 1000); }
const fmtTime = ms => fTime.format(ms);
const fmtRange = (a, b) => `${fTime.format(a)} – ${fTime.format(b)}`;
const fmtDay = ms => fDay.format(ms);
const fmtWhen = ms => `${fDay.format(ms)}, ${fTime.format(ms)}`;

/* ---------- data fetch ---------- */
async function fetchJSON(path) {
  const r = await fetch(`${API}${path}`, { cache: "no-store" });
  if (!r.ok) throw new Error(`${path} → ${r.status}`);
  return r.json();
}
async function pullSchedule() {
  const [sessions, locations, tracks, maps] = await Promise.all([
    fetchJSON("/sessions?limit=-1"), fetchJSON("/locations?limit=-1"),
    fetchJSON("/tracks?limit=-1"), fetchJSON("/maps?limit=-1").catch(() => []),
  ]);
  return { ts: Date.now(), sessions, locations, tracks, maps };
}

/* ---------- adopt a snapshot as the live schedule ---------- */
function adopt(snap) {
  state.locById = {}; for (const l of snap.locations || []) state.locById[l.id] = l.name;
  state.trkById = {}; for (const t of snap.tracks || []) state.trkById[t.id] = t.name;
  state.maps = (snap.maps || []).slice().sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0));
  if (!state.maps.some(m => m.id === state.mapId)) state.mapId = state.maps[0] ? state.maps[0].id : null;
  state.sessions = (snap.sessions || []).map(s => ({
    ...s, _s: Date.parse(s.start_time), _e: Date.parse(s.end_time),
  })).filter(s => Number.isFinite(s._s) && Number.isFinite(s._e) && s._e > s._s);
  state.sessions.sort((a, b) => a._s - b._s || b._e - a._e);
  if (state.sessions.length) {
    state.epoch = etHourFloor(Math.min(...state.sessions.map(s => s._s)));
    state.horizon = Math.max(...state.sessions.map(s => s._e));
  }
}
function etHourFloor(ms) { const p = etParts(ms); return ms - ((p.mi * 60 + p.s) * 1000); }

/* ---------- format parsing (from plain-text description) ---------- */
function parseFormat(desc) {
  if (!desc) return "";
  const m = desc.match(/^\s*Format:\s*(.+)$/im);
  return m ? m[1].trim() : "";
}
function descWithoutFormat(desc) {
  return (desc || "").replace(/^\s*Format:\s*.+$/im, "").replace(/\n{3,}/g, "\n\n").trim();
}

/* ---------- filtering ---------- */
function matchCat(ids, g, noneKey) {
  ids = ids || [];
  const none = ids.length === 0;
  // include: event must have a matching tag, or (when untagged) the "none" pseudo-tag
  if (g.inc.size && !(ids.some(x => g.inc.has(x)) || (none && g.inc.has(noneKey)))) return false;
  // exclude: drop if it matches an excluded tag, or is untagged and "none" is excluded
  if (g.exc.size && (ids.some(x => g.exc.has(x)) || (none && g.exc.has(noneKey)))) return false;
  return true;
}
function passesFilter(s) {
  const f = state.filter;
  if (!matchCat(s.tracks, f.tracks, NONE_TRACK)) return false;
  if (!matchCat(s.locations, f.locations, NONE_LOC)) return false;
  if (f.text) {
    const q = f.text.toLowerCase();
    if (!(s.name || "").toLowerCase().includes(q) && !(s.description || "").toLowerCase().includes(q)) return false;
  }
  return true;
}
function visibleSessions() {
  if (state.scope === "friends") return friendsVisibleSessions();
  let list = state.sessions.filter(passesFilter);
  if (state.scope === "mine") list = list.filter(s => state.picks.has(s.id));
  return list;
}
function friendsVisibleSessions() {
  const byId = new Map(state.sessions.map(s => [s.id, s]));
  const map = new Map();   // sessionId -> [friend,...]
  for (const f of state.friends) {
    if (f.hidden) continue;
    for (const pid of (f.picks || [])) if (byId.has(pid)) { if (!map.has(pid)) map.set(pid, []); map.get(pid).push(f); }
  }
  state._friendBySession = map;
  return [...map.keys()].map(id => byId.get(id)).filter(passesFilter);
}
function friendsOf(id) { return (state._friendBySession && state._friendBySession.get(id)) || []; }
function filterActive() {
  const f = state.filter;
  return f.tracks.inc.size || f.tracks.exc.size || f.locations.inc.size || f.locations.exc.size || f.text;
}

/* ---------- column packing (My Schedule) ---------- */
function packClusters(events) {
  // events sorted by start. Returns array of clusters; each: {cols, items:[{ev,col}]}
  const clusters = [];
  let cur = [], curEnd = -Infinity;
  for (const ev of events) {
    if (ev._s >= curEnd && cur.length) { clusters.push(packOne(cur)); cur = []; curEnd = -Infinity; }
    cur.push(ev); curEnd = Math.max(curEnd, ev._e);
  }
  if (cur.length) clusters.push(packOne(cur));
  return clusters;
}
function packOne(events) {
  const colEnds = []; const items = [];
  for (const ev of events) {
    let col = colEnds.findIndex(end => end <= ev._s);
    if (col === -1) { col = colEnds.length; colEnds.push(ev._e); } else colEnds[col] = ev._e;
    items.push({ ev, col });
  }
  return { cols: colEnds.length, items };
}

/* ---------- rendering ---------- */
let calEl;
function render() {   // draws the calendar (column) view only
  if (!(isSchedule(state.scope) && viewMode() === "column")) return;
  const list = visibleSessions();
  const empty = $("#emptyState");
  if (!state.sessions.length) {
    calEl.innerHTML = ""; empty.hidden = false;
    empty.innerHTML = navigator.onLine
      ? `<div>Loading the schedule…</div>`
      : `<div>No schedule stored yet.<br>Connect once to load it, then it works offline.</div>`;
    return;
  }
  empty.hidden = true;
  const avail = Math.max(120, calEl.clientWidth - GUTTER - 2);
  const ppm = state.settings.pxPerMin;
  const timelineH = Math.ceil((state.horizon - state.epoch) / 60000 * ppm);
  const yFor = ms => (ms - state.epoch) / 60000 * ppm;

  const headerH = state.scope === "all" ? 30 : 0;
  let contentW, place; // place(ev) -> {left,width} in body coords (0-based, excl gutter)
  let laneHeads = [];

  if (state.scope !== "all") {   // packed columns for My Schedule and Friends; room lanes only for Everything
    const clusters = packClusters(list);
    const maxCols = Math.max(1, ...clusters.map(c => c.cols));
    contentW = Math.max(avail, maxCols * state.settings.minWidth);
    const posById = new Map();
    for (const cl of clusters) {
      const cw = contentW / cl.cols;
      for (const it of cl.items) posById.set(it.ev.id + "@" + it.ev._s, { left: it.col * cw, width: cw });
    }
    place = ev => posById.get(ev.id + "@" + ev._s);
  } else {
    // lanes = locations present among filtered events (+ a "no room" bucket if needed)
    const laneIds = [];
    const seen = new Set();
    const noRoom = list.some(s => !(s.locations || []).length);
    for (const s of list) for (const l of (s.locations || [])) if (!seen.has(l)) { seen.add(l); laneIds.push(l); }
    laneIds.sort((a, b) => (state.locById[a] || a).localeCompare(state.locById[b] || b));
    if (noRoom) { laneIds.push("__none"); }
    const nLanes = Math.max(1, laneIds.length);
    const laneW = nLanes * state.settings.minWidth <= avail ? avail / nLanes : state.settings.minWidth;
    contentW = nLanes * laneW;
    const laneIndex = new Map(laneIds.map((id, i) => [id, i]));
    laneHeads = laneIds.map((id, i) => ({ left: i * laneW, width: laneW, name: id === "__none" ? "— (no room)" : (state.locById[id] || id) }));
    // within-lane packing for overlapping events in the same room
    const byLane = new Map(laneIds.map(id => [id, []]));
    const expanded = [];
    for (const s of list) {
      const locs = (s.locations || []).length ? s.locations : ["__none"];
      for (const l of locs) if (byLane.has(l)) { const rec = { ev: s, lane: l }; expanded.push(rec); byLane.get(l).push(s); }
    }
    const subPos = new Map();
    for (const [id, evs] of byLane) {
      evs.sort((a, b) => a._s - b._s || b._e - a._e);
      for (const cl of packClusters(evs)) {
        const sw = laneW / cl.cols;
        for (const it of cl.items) subPos.set(id + "|" + it.ev.id, { off: it.col * sw, w: sw });
      }
    }
    place = (ev, lane) => {
      const li = laneIndex.get(lane); if (li == null) return null;
      const sp = subPos.get(lane + "|" + ev.id) || { off: 0, w: laneW };
      return { left: li * laneW + sp.off, width: sp.w, lane };
    };
    state._expanded = expanded;
  }

  // Build DOM
  const inner = ce("div", "cal-inner");
  inner.style.width = (GUTTER + contentW) + "px";
  inner.style.gridTemplateColumns = `${GUTTER}px ${contentW}px`;
  inner.style.gridTemplateRows = `${headerH}px ${timelineH}px`;

  const corner = ce("div", "cal-corner"); corner.style.height = headerH + "px"; inner.appendChild(corner);
  const head = ce("div", "cal-head"); head.style.height = headerH + "px"; inner.appendChild(head);
  const gutter = ce("div", "cal-gutter"); inner.appendChild(gutter);
  const body = ce("div", "cal-body"); inner.appendChild(body);

  // hour lines + labels
  const frag = document.createDocumentFragment();
  let h = etMidnight(state.epoch); while (h < state.epoch) h += 3600000;
  for (; h <= state.horizon; h += 3600000) {
    const y = yFor(h);
    const line = ce("div", "gridline hour-line"); line.style.top = y + "px"; frag.appendChild(line);
    const lab = ce("div", "hour"); lab.style.top = y + "px";
    const p = etParts(h);
    lab.innerHTML = p.h === 0 ? `<b>12</b><span>AM</span>` : `${fHour.format(h).replace(/\s?[AP]M/, "")}<span>${p.h < 12 ? "AM" : "PM"}</span>`;
    gutter.appendChild(lab);
  }
  body.appendChild(frag);

  // day dividers
  const days = dayList();
  for (const dk of days) {
    const mid = dk.mid;
    if (mid <= state.epoch + 60000) continue;
    const div = ce("div", "daydiv"); div.style.top = yFor(mid) + "px";
    const span = ce("span"); span.textContent = fmtDay(mid + 3600000); div.appendChild(span);
    body.appendChild(div);
  }

  // lane heads
  for (const lh of laneHeads) {
    const d = ce("div", "lane-head"); d.style.left = lh.left + "px"; d.style.width = lh.width + "px";
    d.textContent = lh.name; d.title = lh.name; head.appendChild(d);
  }

  // events
  const efrag = document.createDocumentFragment();
  const renderList = state.scope === "all" ? state._expanded : list.map(ev => ({ ev, lane: null }));
  for (const rec of renderList) {
    const ev = rec.ev;
    const pos = state.scope === "all" ? place(ev, rec.lane) : place(ev);
    if (!pos) continue;
    const top = yFor(ev._s), hgt = Math.max(16, yFor(ev._e) - yFor(ev._s));
    const fr = state.scope === "friends" ? friendsOf(ev.id) : null;
    const node = ce("div", "ev" + (state.scope !== "friends" && state.picks.has(ev.id) ? " mine" : "") + (hgt < 30 ? " short" : ""));
    node.style.cssText += `top:${top}px;left:${pos.left}px;width:${pos.width - 3}px;height:${hgt - 3}px;`;
    if (fr && fr.length) node.style.borderLeftColor = fr[0].color;
    const t = ce("div", "ev-t"); t.textContent = ev.name; node.appendChild(t);
    const m = ce("div", "ev-m");
    if (fr) m.textContent = `${fmtTime(ev._s)} · ${fr.map(f => f.label).join(", ")}`;
    else m.textContent = state.scope === "all" ? fmtTime(ev._s) : (roomName(ev) ? `${fmtTime(ev._s)} · ${roomName(ev)}` : fmtTime(ev._s));
    node.appendChild(m);
    if (state.scope !== "friends" && state.picks.has(ev.id)) { const st = ce("span", "star"); st.textContent = "★"; node.appendChild(st); }
    node.addEventListener("click", () => openDetail(ev));
    efrag.appendChild(node);
  }
  body.appendChild(efrag);

  // now line
  const now = Date.now();
  if (now >= state.epoch && now <= state.horizon) {
    const nl = ce("div", "nowline"); nl.style.top = yFor(now) + "px"; body.appendChild(nl);
  }

  calEl.innerHTML = ""; calEl.appendChild(inner);
  buildDayBar(days);
  markCurrentDay();
}
function roomName(ev) {
  const ids = ev.locations || []; if (!ids.length) return "";
  return ids.map(i => state.locById[i] || i).join(", ");
}
function trackNames(ev) {
  return (ev.tracks || []).map(i => state.trkById[i] || i).filter(Boolean);
}

/* ---------- day bar ---------- */
function dayList() {
  const keys = new Map();
  for (const s of state.sessions) {
    const k = dateKey(s._s);
    if (!keys.has(k)) keys.set(k, { key: k, mid: etMidnight(s._s), firstStart: s._s });
    else { const o = keys.get(k); if (s._s < o.firstStart) o.firstStart = s._s; }
  }
  return [...keys.values()].sort((a, b) => a.mid - b.mid);
}
function buildDayBar(days) {
  const bar = $("#dayBar"); bar.innerHTML = "";
  for (const d of days) {
    const b = ce("button", "day-btn"); b.textContent = fmtDay(d.firstStart); b.dataset.key = d.key;
    b.addEventListener("click", () => scrollToDay(d.firstStart));
    bar.appendChild(b);
  }
}
function markCurrentDay() {
  const nowKey = dateKey(Date.now());
  $$(".day-btn").forEach(b => b.classList.toggle("is-current", b.dataset.key === nowKey));
}
function scrollToMs(ms) {
  const ppm = state.settings.pxPerMin;
  const headerH = state.scope === "all" ? 30 : 0;      // body sits below the sticky lane header
  const y = Math.max(0, (clamp(ms, state.epoch, state.horizon) - state.epoch) / 60000 * ppm + headerH - 8);
  if (typeof calEl.scrollTo === "function") calEl.scrollTo({ top: y, behavior: "smooth" });
  else calEl.scrollTop = y;
}

/* ---------- detail ---------- */
function openDetail(ev) {
  const b = $("#detailBody"); b.innerHTML = "";
  const h = ce("h2"); h.textContent = ev.name; b.appendChild(h);

  const star = ce("button", "star-btn" + (state.picks.has(ev.id) ? " on" : ""));
  star.innerHTML = (state.picks.has(ev.id) ? "★ In my schedule" : "☆ Add to my schedule");
  star.addEventListener("click", () => {
    togglePick(ev.id);
    star.classList.toggle("on", state.picks.has(ev.id));
    star.innerHTML = state.picks.has(ev.id) ? "★ In my schedule" : "☆ Add to my schedule";
  });
  b.appendChild(star);

  const meta = ce("div", "meta");
  const fmt = parseFormat(ev.description);
  const rows = [
    ["When", `${fmtDay(ev._s)} · ${fmtRange(ev._s, ev._e)}`],
    ["Room", roomName(ev) || "—"],
    ["Format", fmt || "—"],
  ];
  for (const [k, v] of rows) {
    const r = ce("div", "r"); const kk = ce("span", "k"); kk.textContent = k;
    const vv = ce("span"); vv.textContent = v; r.append(kk, vv); meta.appendChild(r);
  }
  b.appendChild(meta);

  const tn = trackNames(ev);
  if (tn.length) {
    const chips = ce("div", "chips");
    for (const name of tn) { const c = ce("span", "chip"); c.textContent = name; chips.appendChild(c); }
    b.appendChild(chips);
  }
  const d = ce("div", "desc"); d.textContent = descWithoutFormat(ev.description) || "No description."; b.appendChild(d);

  showOverlay("#detail");
}

/* ---------- changes / diff ---------- */
function snapMap(snap) { const m = new Map(); for (const s of snap.sessions || []) m.set(s.id, s); return m; }
function diffSnaps(a, b, includeDesc) {
  const A = snapMap(a), B = snapMap(b);
  const added = [], removed = [], changed = [];
  for (const [id, s] of B) if (!A.has(id)) added.push(s);
  for (const [id, s] of A) if (!B.has(id)) removed.push(s);
  for (const [id, s] of B) {
    const o = A.get(id); if (!o) continue;
    const fields = [];
    if (o.name !== s.name) fields.push(["Name", o.name, s.name]);
    if (o.start_time !== s.start_time || o.end_time !== s.end_time)
      fields.push(["Time", `${fmtWhen(Date.parse(o.start_time))}–${fmtTime(Date.parse(o.end_time))}`,
                           `${fmtWhen(Date.parse(s.start_time))}–${fmtTime(Date.parse(s.end_time))}`]);
    if (JSON.stringify(o.locations) !== JSON.stringify(s.locations))
      fields.push(["Room", locNames(o.locations, a), locNames(s.locations, b)]);
    if (includeDesc && (o.description || "") !== (s.description || "")) fields.push(["Description", "(edited)", ""]);
    if (fields.length) changed.push({ s, fields });
  }
  return { added, removed, changed };
}
function locNames(ids, snap) {
  const map = {}; for (const l of snap.locations || []) map[l.id] = l.name;
  return (ids || []).map(i => map[i] || i).join(", ") || "—";
}
function renderChanges() {
  const list = $("#changesList"); list.innerHTML = "";
  const snaps = state.snapshots;
  if (snaps.length < 2) { list.innerHTML = `<div class="chg-empty">${snaps.length ? "Only one pull so far — this is your baseline. Changes show up after the next refresh." : "No data yet."}</div>`; return; }
  const range = $("#changesRange").value;
  let a, b = snaps[snaps.length - 1];
  if (range === "first") a = snaps[0];
  else if (range === "custom") {
    a = snaps.find(s => s.ts === +$("#changesFrom").value) || snaps[0];
    b = snaps.find(s => s.ts === +$("#changesTo").value) || snaps[snaps.length - 1];
  } else a = snaps[snaps.length - 2];
  if (a.ts === b.ts) { list.innerHTML = `<div class="chg-empty">Pick two different pulls.</div>`; return; }

  const d = diffSnaps(a, b, $("#changesDesc").checked);
  const mineOnly = $("#changesMineOnly").checked;
  const rows = [];
  const push = (kind, s, fields) => {
    if (mineOnly && !state.picks.has(s.id)) return;
    rows.push({ kind, s, fields, mine: state.picks.has(s.id), t: Date.parse(s.start_time) || 0 });
  };
  d.added.forEach(s => push("added", s));
  d.removed.forEach(s => push("removed", s));
  d.changed.forEach(c => push("changed", c.s, c.fields));
  rows.sort((x, y) => (y.mine - x.mine) || (x.t - y.t));

  const sub = ce("div", "muted small");
  sub.textContent = `${fmtStamp(a.ts)} → ${fmtStamp(b.ts)} · ${rows.length} change${rows.length === 1 ? "" : "s"}`;
  list.appendChild(sub);

  if (!rows.length) { const e = ce("div", "chg-empty"); e.textContent = "No changes in this range."; list.appendChild(e); return; }
  for (const r of rows) {
    const card = ce("div", "chg" + (r.mine ? " mine" : ""));
    const tag = ce("span", "tag " + r.kind); tag.textContent = r.kind; card.appendChild(tag);
    if (r.mine) { const st = ce("span"); st.textContent = " ★"; st.style.color = "var(--accent)"; tag.after(st); }
    const nm = ce("div", "nm"); nm.textContent = r.s.name; card.appendChild(nm);
    const when = ce("div", "d"); when.textContent = fmtWhen(Date.parse(r.s.start_time)); card.appendChild(when);
    if (r.fields) for (const [k, from, to] of r.fields) {
      const line = ce("div", "d");
      if (k === "Description") line.textContent = "Description edited";
      else line.innerHTML = `${k}: <del></del> → <ins></ins>`, line.querySelector("del").textContent = from, line.querySelector("ins").textContent = to;
      card.appendChild(line);
    }
    card.addEventListener("click", () => { const live = state.sessions.find(s => s.id === r.s.id); if (live) { closeOverlay(); openDetail(live); } });
    list.appendChild(card);
  }
}
/* ---------- manage stored pulls (delete / compact) ---------- */
function renderManagePulls() {
  const el = $("#managePulls"); if (!el) return; el.innerHTML = "";
  const snaps = state.snapshots;
  if (!snaps.length) { el.innerHTML = '<div class="muted small">No pulls stored.</div>'; return; }
  snaps.forEach((s, i) => {
    const prev = snaps[i - 1];
    let cnt = null;
    if (prev) { const d = diffSnaps(prev, s, true); cnt = d.added.length + d.removed.length + d.changed.length; }
    const newest = i === snaps.length - 1;
    const row = ce("div", "manage-row");
    const info = ce("div", "mp-info");
    info.innerHTML = `<div>${fmtStamp(s.ts)}${newest ? " · current" : ""}</div><div class="muted small">${cnt == null ? "baseline" : cnt + " change" + (cnt === 1 ? "" : "s") + " vs previous"}</div>`;
    row.appendChild(info);
    const del = ce("button", "mp-del"); del.textContent = "Delete"; del.disabled = snaps.length <= 1;
    del.addEventListener("click", () => {
      row.innerHTML = "";
      const warn = ce("div", "muted small mp-warn");
      warn.textContent = newest ? "Delete current pull? Calendar reverts to the previous pull." : "Delete this pull?";
      const yes = ce("button", "mp-del"); yes.textContent = "Delete";
      const no = ce("button", "text-btn"); no.textContent = "Cancel";
      yes.addEventListener("click", () => deleteSnapshot(s.ts));
      no.addEventListener("click", renderManagePulls);
      row.append(warn, yes, no);
    });
    row.appendChild(del);
    el.appendChild(row);
  });
}
async function deleteSnapshot(ts) {
  try { await snapDelete(ts); } catch {}
  state.snapshots = state.snapshots.filter(s => s.ts !== ts);
  if (state.snapshots.length) adopt(state.snapshots[state.snapshots.length - 1]);
  buildFilterUI(); updateBadges();
  if (state.scope !== "maps") render();
  buildCustomRange(); renderChanges(); renderManagePulls();
  toast("Pull deleted.");
}
function compactKeep(snaps) {
  const s = snaps.slice().sort((a, b) => a.ts - b.ts);
  if (s.length < 2) return s;
  const keep = [s[0]];
  for (let i = 1; i < s.length; i++) if (!snapsEqual(keep[keep.length - 1], s[i])) keep.push(s[i]);
  return keep;
}
async function compactSnaps() {
  if (state.snapshots.length < 2) { toast("Nothing to compact."); return; }
  const keep = compactKeep(state.snapshots);
  const removed = state.snapshots.length - keep.length;
  if (!removed) { toast("No duplicate pulls to merge."); return; }
  await snapClear(); for (const s of keep) await snapPut(s);
  state.snapshots = keep;
  updateBadges(); buildCustomRange(); renderChanges(); renderManagePulls();
  toast(`Removed ${removed} duplicate pull${removed === 1 ? "" : "s"}.`);
}
function fmtStamp(ts) { return new Intl.DateTimeFormat("en-US", { timeZone: TZ, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(ts); }
function changesSinceLastCount() {
  if (state.snapshots.length < 2) return 0;
  const d = diffSnaps(state.snapshots[state.snapshots.length - 2], state.snapshots[state.snapshots.length - 1], false);
  return d.added.length + d.removed.length + d.changed.length;
}

/* ---------- picks ---------- */
function togglePick(id) {
  if (state.picks.has(id)) state.picks.delete(id); else state.picks.add(id);
  savePicks(); renderActive();
}

/* ---------- overlays ---------- */
function showOverlay(sel) {
  if (sel !== "#detail") { $("#scrim").hidden = false; }
  const el = $(sel); el.hidden = false; el.setAttribute("aria-hidden", "false");
  if (sel === "#detail") $("#scrim").hidden = false;
}
function closeOverlay() {
  if (typeof stopCamera === "function") stopCamera();
  for (const s of ["#filterPanel", "#changesPanel", "#settingsPanel", "#detail", "#friendsPanel", "#friendListPanel", "#drawer"]) {
    const el = $(s); if (el) { el.hidden = true; el.setAttribute("aria-hidden", "true"); }
  }
  $("#scrim").hidden = true;
}

/* ---------- filter UI (typeahead: type → include/exclude, with active summary) ---------- */
let filterCandidates = [];
function usedEntities(field, nameMap) {
  const seen = new Set();
  for (const s of state.sessions) for (const id of (s[field] || [])) seen.add(id);
  return [...seen].map(id => [id, nameMap[id] || id]).sort((a, b) => a[1].localeCompare(b[1]));
}
function buildFilterUI() {   // recompute candidate index, then paint active + results
  filterCandidates = [];
  filterCandidates.push({ id: NONE_TRACK, name: "No type", group: "track" });
  for (const [id, name] of usedEntities("tracks", state.trkById)) filterCandidates.push({ id, name, group: "track" });
  filterCandidates.push({ id: NONE_LOC, name: "No room", group: "loc" });
  for (const [id, name] of usedEntities("locations", state.locById)) filterCandidates.push({ id, name, group: "loc" });
  renderFilterActive();
  const si = $("#filterSearch"); renderFilterResults(si ? si.value : "");
}
function groupOf(g) { return g === "track" ? state.filter.tracks : state.filter.locations; }
function candState(c) { const g = groupOf(c.group); return g.inc.has(c.id) ? "inc" : g.exc.has(c.id) ? "exc" : "off"; }
function cycleCand(c) {
  const g = groupOf(c.group);
  if (g.inc.has(c.id)) { g.inc.delete(c.id); g.exc.add(c.id); }
  else if (g.exc.has(c.id)) g.exc.delete(c.id);
  else g.inc.add(c.id);
  renderFilterActive(); const si = $("#filterSearch"); renderFilterResults(si ? si.value : "");
  updateFilterDot(); if (isSchedule(state.scope)) renderActive();
}
function renderFilterActive() {
  const el = $("#filterActive"); if (!el) return; el.innerHTML = "";
  const active = filterCandidates.filter(c => candState(c) !== "off");
  if (!active.length) { el.innerHTML = '<div class="muted small">No filters active.</div>'; return; }
  for (const c of active) {
    const st = candState(c);
    const chip = ce("button", "chip " + st); chip.textContent = c.name;
    chip.title = (c.group === "track" ? "Type" : "Room") + " — tap to cycle";
    chip.addEventListener("click", () => cycleCand(c));
    el.appendChild(chip);
  }
}
function renderFilterResults(q) {
  const el = $("#filterResults"); if (!el) return; el.innerHTML = "";
  q = (q || "").toLowerCase().trim();
  let list = q ? filterCandidates.filter(c => c.name.toLowerCase().includes(q)) : filterCandidates;
  list = list.slice(0, 80);
  if (!list.length) { el.innerHTML = '<div class="muted small">No matches.</div>'; return; }
  let lastGroup = null;
  for (const c of list) {
    if (c.group !== lastGroup) { const h = ce("div", "filter-group-h"); h.textContent = c.group === "track" ? "Event type" : "Room"; el.appendChild(h); lastGroup = c.group; }
    const st = candState(c);
    const row = ce("button", "filter-opt" + (st !== "off" ? " " + st : ""));
    const nm = ce("span", "fo-name"); nm.textContent = c.name;
    const mk = ce("span", "fo-mark"); mk.textContent = st === "inc" ? "✓" : st === "exc" ? "✕" : "";
    row.append(nm, mk);
    row.addEventListener("click", () => cycleCand(c));
    el.appendChild(row);
  }
}
function updateFilterDot() { $("#filterDot").hidden = !filterActive(); }

/* ---------- list view ---------- */
function scrollToDay(ms) {
  if (isSchedule(state.scope) && viewMode() === "list") scrollListToDay(dateKey(ms));
  else scrollToMs(ms);
}
function scrollListToDay(key) {
  const el = $("#listView").querySelector(`.lday[data-day="${key}"]`);
  if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
}
function renderList() {
  const host = $("#listView"); host.innerHTML = "";
  const empty = $("#emptyState");
  if (!state.sessions.length) {
    empty.hidden = false;
    empty.innerHTML = navigator.onLine ? `<div>Loading the schedule…</div>` : `<div>No schedule stored yet.<br>Connect once to load it, then it works offline.</div>`;
    return;
  }
  empty.hidden = true;
  const days = dayList(); buildDayBar(days); markCurrentDay();
  const list = visibleSessions().slice().sort((a, b) => a._s - b._s || a._e - b._e);
  if (!list.length) { host.innerHTML = '<div class="list-empty">No events match.</div>'; return; }
  const groups = new Map();
  for (const s of list) { const k = dateKey(s._s); if (!groups.has(k)) groups.set(k, { key: k, items: [] }); groups.get(k).items.push(s); }
  const now = Date.now(), nowKey = dateKey(now);
  const frag = document.createDocumentFragment();
  for (const g of groups.values()) {
    const sec = ce("div", "lday"); sec.dataset.day = g.key;
    const collapsed = state.listCollapsed.has(g.key);
    const head = ce("button", "lday-head" + (collapsed ? " collapsed" : ""));
    head.innerHTML = `<span class="lday-title">${fmtDay(g.items[0]._s)}</span><span class="lday-meta">${g.items.length} · ${collapsed ? "▸" : "▾"}</span>`;
    head.addEventListener("click", () => { if (state.listCollapsed.has(g.key)) state.listCollapsed.delete(g.key); else state.listCollapsed.add(g.key); renderList(); });
    sec.appendChild(head);
    if (!collapsed) {
      const body = ce("div", "lday-body");
      let nowIn = false;
      for (const s of g.items) {
        if (!nowIn && g.key === nowKey && s._s > now) { const nd = ce("div", "lnow"); nd.textContent = "now"; body.appendChild(nd); nowIn = true; }
        body.appendChild(listRow(s));
      }
      sec.appendChild(body);
    }
    frag.appendChild(sec);
  }
  host.appendChild(frag);
}
function listRow(s) {
  const fr = state.scope === "friends" ? friendsOf(s.id) : null;
  const row = ce("div", "lrow" + (state.scope !== "friends" && state.picks.has(s.id) ? " mine" : ""));
  if (fr && fr.length) row.style.borderLeft = `4px solid ${fr[0].color}`;
  const t = ce("div", "lrow-t"); t.innerHTML = `<div>${fmtTime(s._s)}</div><div class="muted">${fmtTime(s._e)}</div>`;
  const main = ce("div", "lrow-main");
  const nm = ce("div", "lrow-nm"); nm.textContent = s.name; main.appendChild(nm);
  const meta = ce("div", "lrow-meta");
  meta.textContent = fr ? `${roomName(s) ? roomName(s) + " · " : ""}${fr.map(f => f.label).join(", ")}`
    : [roomName(s), trackNames(s).join(", ")].filter(Boolean).join(" · ");
  main.appendChild(meta);
  row.append(t, main);
  if (state.scope !== "friends") {
    const star = ce("button", "lrow-star"); star.textContent = state.picks.has(s.id) ? "★" : "☆"; star.setAttribute("aria-label", "Toggle star");
    star.addEventListener("click", ev => { ev.stopPropagation(); togglePick(s.id); });
    row.appendChild(star);
  }
  row.addEventListener("click", () => openDetail(s));
  return row;
}

/* ---------- settings UI ---------- */
function syncSettingsUI() {
  $$("#themeSeg button").forEach(b => b.classList.toggle("is-active", b.dataset.theme === state.settings.theme));
  $("#minWidth").value = state.settings.minWidth;
  $("#zoomRange").value = state.settings.pxPerMin;
  $("#changesDesc").checked = state.settings.changesDesc;
  $("#changesMineOnly").checked = state.settings.changesMineOnly;
  updateStorageInfo();
}
async function updateStorageInfo() {
  const el = $("#storageInfo");
  let persisted = "unknown";
  try { if (navigator.storage && navigator.storage.persisted) persisted = await navigator.storage.persisted() ? "granted (data is protected from automatic cleanup)" : "best-effort (may be cleared under storage pressure)"; } catch {}
  let quota = "";
  try { if (navigator.storage && navigator.storage.estimate) { const e = await navigator.storage.estimate(); quota = ` · using ${(e.usage/1048576).toFixed(1)} MB of ${(e.quota/1048576).toFixed(0)} MB`; } } catch {}
  el.textContent = `Persistent storage: ${persisted}${quota}`;
  const n = state.snapshots.length;
  const lastChange = n ? `last change ${fmtStamp(state.snapshots[n-1].ts)}` : "no changes stored";
  const checked = state.lastChecked ? ` · last checked ${fmtStamp(state.lastChecked)}` : "";
  $("#snapInfo").textContent = n ? `${n} version${n===1?"":"s"} stored · ${lastChange}${checked}` : `No pulls stored yet.${checked}`;
}

/* ---------- theme ---------- */
function applyTheme() {
  document.documentElement.setAttribute("data-theme", state.settings.theme);
  const dark = state.settings.theme === "dark" || (state.settings.theme === "system" && matchMedia("(prefers-color-scheme: dark)").matches);
  $$('meta[name="theme-color"]').forEach(m => {}); // media-query metas handle it
}

/* ---------- export / import ---------- */
function download(name, obj) {
  const blob = new Blob([JSON.stringify(obj)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = ce("a"); a.href = url; a.download = name; document.body.appendChild(a); a.click();
  a.remove(); setTimeout(() => URL.revokeObjectURL(url), 2000);
}
function exportPicks() {
  download(`magsched-picks-${stamp()}.json`, { kind: "magsched-backup", version: 1, exportedAt: Date.now(),
    picks: [...state.picks], settings: state.settings });
  toast("Exported picks + settings.");
}
function exportFull() {
  const latest = state.snapshots[state.snapshots.length - 1] || null;
  download(`magsched-backup-${stamp()}.json`, { kind: "magsched-backup", version: 1, exportedAt: Date.now(),
    picks: [...state.picks], settings: state.settings, schedule: latest });
  toast("Exported full backup.");
}
function stamp() { const p = etParts(Date.now()); return `${p.y}${String(p.mo).padStart(2,"0")}${String(p.d).padStart(2,"0")}-${String(p.h).padStart(2,"0")}${String(p.mi).padStart(2,"0")}`; }
async function importFile(file) {
  let data; try { data = JSON.parse(await file.text()); } catch { return toast("That file isn't valid JSON."); }
  if (data.kind !== "magsched-backup") return toast("Not a MAGSched backup file.");
  if (Array.isArray(data.picks)) { state.picks = new Set(data.picks); savePicks(); }
  if (data.settings) { state.settings = Object.assign({}, DEFAULTS, data.settings); saveSettings(); applyTheme(); syncSettingsUI(); }
  if (data.schedule && data.schedule.sessions) {
    await snapClear();
    const snap = data.schedule;
    await snapPut(snap);
    state.snapshots = [snap];
    adopt(snap);
    toast("Imported picks, settings, and schedule (snapshots reset to this as baseline).");
  } else {
    toast("Imported picks + settings.");
  }
  updateBadges(); render();
}

/* ---------- toast ---------- */
let toastT;
function toast(msg) {
  const t = $("#toast"); t.textContent = msg; t.hidden = false;
  clearTimeout(toastT); toastT = setTimeout(() => t.hidden = true, 2600);
}

/* ---------- refresh ---------- */
let refreshing = false;
async function refresh(manual) {
  if (refreshing) return; refreshing = true;
  setStatus(navigator.onLine ? "Refreshing…" : "Offline — showing stored schedule.");
  if (!navigator.onLine) { refreshing = false; if (manual) toast("You're offline."); return; }
  try {
    const snap = await pullSchedule();
    const latest = state.snapshots[state.snapshots.length - 1];
    saveChecked(snap.ts);
    if (latest && snapsEqual(latest, snap)) {
      // No differences since the last pull — don't persist a duplicate version.
      adopt(latest); buildFilterUI(); updateBadges(); render();
      setStatus(`Checked ${fmtStamp(snap.ts)} · no changes · ${state.sessions.length} events`);
      if (manual) toast("Refreshed — no changes.");
      return;
    }
    await snapPut(snap);
    state.snapshots.push(snap);
    adopt(snap);
    buildFilterUI(); updateBadges(); render();
    const c = changesSinceLastCount();
    setStatus(`Updated ${fmtStamp(snap.ts)} · ${state.sessions.length} events${c ? ` · ${c} change${c===1?"":"s"} since last pull` : ""}`);
    if (manual) toast(c ? `Refreshed — ${c} change${c===1?"":"s"}.` : "Refreshed — schedule updated.");
  } catch (e) {
    setStatus("Couldn't reach schedule.magfest.net — showing stored schedule.");
    if (manual) toast("Refresh failed: " + e.message);
  } finally { refreshing = false; }
}
function setStatus(s) { $("#statusline").textContent = s; }
function updateBadges() {
  const c = changesSinceLastCount();
  const badge = $("#changesBadge");
  badge.hidden = !c; badge.textContent = c > 99 ? "99+" : c;
  updateFilterDot();
  if ($("#settingsPanel").hidden === false) updateStorageInfo();
}

/* ---------- wiring ---------- */
function wire() {
  // nav drawer
  $("#btnMenu").addEventListener("click", openDrawer);
  $("#navMine").addEventListener("click", () => navTo("mine"));
  $("#navAll").addEventListener("click", () => navTo("all"));
  $("#navMaps").addEventListener("click", () => navTo("maps"));
  $("#navChangelog").addEventListener("click", () => navTo("changelog"));
  $("#navSettings").addEventListener("click", () => navTo("settings"));
  const navFr = $("#navFriends"); if (navFr) navFr.addEventListener("click", () => navTo("friends"));

  // view mode + day nav + search
  $("#vmColumn").addEventListener("click", () => setViewMode("column"));
  $("#vmList").addEventListener("click", () => setViewMode("list"));
  $("#btnNow").addEventListener("click", () => scrollToDay(Date.now()));
  $("#zoomRange").addEventListener("input", e => { state.settings.pxPerMin = clamp(+e.target.value || DEFAULTS.pxPerMin, 0.6, 3.5); saveSettings(); if (isSchedule(state.scope)) renderActive(); });
  $("#globalSearch").addEventListener("input", e => { state.filter.text = e.target.value.trim(); updateFilterDot(); if (isSchedule(state.scope)) renderActive(); });

  // filter (typeahead)
  $("#btnFilter").addEventListener("click", () => { buildFilterUI(); showOverlay("#filterPanel"); });
  $("#filterClose").addEventListener("click", closeOverlay);
  $("#filterSearch").addEventListener("input", e => renderFilterResults(e.target.value));
  $("#filterClear").addEventListener("click", () => {
    const f = state.filter;
    f.tracks.inc.clear(); f.tracks.exc.clear(); f.locations.inc.clear(); f.locations.exc.clear();
    renderFilterActive(); renderFilterResults($("#filterSearch").value); updateFilterDot(); if (isSchedule(state.scope)) renderActive();
  });

  // change log
  $("#changesClose").addEventListener("click", closeOverlay);
  $("#btnCompact").addEventListener("click", compactSnaps);
  $("#changesRange").addEventListener("change", () => { $("#customRange").hidden = $("#changesRange").value !== "custom"; renderChanges(); });
  $("#changesFrom").addEventListener("change", renderChanges);
  $("#changesTo").addEventListener("change", renderChanges);
  $("#changesDesc").addEventListener("change", e => { state.settings.changesDesc = e.target.checked; saveSettings(); renderChanges(); });
  $("#changesMineOnly").addEventListener("change", e => { state.settings.changesMineOnly = e.target.checked; saveSettings(); renderChanges(); });

  // settings
  $("#settingsClose").addEventListener("click", closeOverlay);
  $$("#themeSeg button").forEach(b => b.addEventListener("click", () => { state.settings.theme = b.dataset.theme; saveSettings(); applyTheme(); syncSettingsUI(); }));
  $("#minWidth").addEventListener("change", e => { state.settings.minWidth = clamp(+e.target.value || DEFAULTS.minWidth, 60, 480); saveSettings(); if (isSchedule(state.scope)) renderActive(); });
  $("#btnRefresh").addEventListener("click", () => refresh(true));
  $("#btnExportFull").addEventListener("click", exportFull);
  $("#btnExportPicks").addEventListener("click", exportPicks);
  $("#btnImport").addEventListener("click", () => $("#importFile").click());
  $("#importFile").addEventListener("change", e => { if (e.target.files[0]) importFile(e.target.files[0]); e.target.value = ""; });

  // friends
  $("#btnAddFriend").addEventListener("click", () => { renderMyQr(); $("#addForm").hidden = true; $("#scanMsg").textContent = ""; state.pendingPicks = null; showOverlay("#friendsPanel"); });
  $("#btnFriendList").addEventListener("click", () => { renderFriendList(); showOverlay("#friendListPanel"); });
  $("#friendsClose").addEventListener("click", () => { stopCamera(); closeOverlay(); });
  $("#friendListClose").addEventListener("click", closeOverlay);
  $("#btnScanCam").addEventListener("click", startCamera);
  $("#btnScanStop").addEventListener("click", stopCamera);
  $("#btnScanImg").addEventListener("click", () => $("#qrFile").click());
  $("#qrFile").addEventListener("change", async e => { const file = e.target.files[0]; e.target.value = ""; if (!file) return; $("#scanMsg").textContent = "Reading image…"; const data = await decodeImageFile(file); if (data) onQrDecoded(data); else $("#scanMsg").textContent = "No QR code found in that image."; });
  $("#btnSaveFriend").addEventListener("click", saveFriendFromForm);

  // overlays
  $("#detailClose").addEventListener("click", closeOverlay);
  $("#scrim").addEventListener("click", closeOverlay);
  window.addEventListener("keydown", e => { if (e.key === "Escape") closeOverlay(); });

  let rt; window.addEventListener("resize", () => { clearTimeout(rt); rt = setTimeout(renderActive, 150); });
  window.addEventListener("online", () => { setStatus("Back online."); refresh(false); });
  window.addEventListener("offline", () => setStatus("Offline — showing stored schedule."));
  matchMedia("(prefers-color-scheme: dark)").addEventListener?.("change", applyTheme);
}
function openDrawer() { $("#drawer").hidden = false; $("#scrim").hidden = false; }
function navTo(v) {
  $("#drawer").hidden = true;
  if (v === "changelog") { buildCustomRange(); renderChanges(); renderManagePulls(); showOverlay("#changesPanel"); return; }
  if (v === "settings") { syncSettingsUI(); showOverlay("#settingsPanel"); return; }
  setScope(v); $("#scrim").hidden = true;
}
const SCHED = new Set(["mine", "all", "friends"]);
function isSchedule(v) { return SCHED.has(v); }
function viewMode() { return state.settings.viewMode === "list" ? "list" : "column"; }
function setViewMode(mode) {
  state.settings.viewMode = mode === "list" ? "list" : "column"; saveSettings();
  $("#vmColumn").classList.toggle("is-active", viewMode() === "column");
  $("#vmList").classList.toggle("is-active", viewMode() === "list");
  renderActive();
}
function renderActive() {
  const v = state.scope, sched = isSchedule(v), list = sched && viewMode() === "list";
  $("#calendar").hidden = !(sched && viewMode() === "column");
  $("#listView").hidden = !list;
  $("#mapView").hidden = v !== "maps";
  if (v === "maps") { renderMap(); return; }
  if (list) renderList(); else render();
}
function setScope(s) {
  state.scope = s;
  for (const [id, val] of [["navMine", "mine"], ["navAll", "all"], ["navMaps", "maps"], ["navFriends", "friends"]]) { const el = $("#" + id); if (el) el.classList.toggle("is-active", val === s); }
  $("#viewTitle").textContent = ({ mine: "My Schedule", all: "Everything", maps: "Maps", friends: "Friends" })[s] || "";
  const sched = isSchedule(s);
  $("#viewModeToggle").hidden = !sched;
  $("#searchRow").hidden = !sched;
  $("#btnFilter").hidden = !sched;
  $("#dayBar").hidden = !sched || s === "friends";
  $("#mapSelector").hidden = s !== "maps";
  $("#friendsBar").hidden = s !== "friends";
  $("#btnNow").style.display = sched ? "" : "none";
  renderActive();
}

/* ---------- map view (wayfinding, option 1: no hotspots) ---------- */
let mapScale = 1, mapTx = 0, mapTy = 0, mapBaseW = 0, mapBaseH = 0;
function applyMap() { const img = $("#mapImg"); if (img) img.style.transform = `translate(${mapTx}px,${mapTy}px) scale(${mapScale})`; }
function resetMapTransform() { mapScale = 1; mapTx = 0; mapTy = 0; applyMap(); }
function clampMap() {
  mapScale = clamp(mapScale, 1, 6);
  const vp = $("#mapView"), img = $("#mapImg");
  const w = mapBaseW || (img ? img.offsetWidth : 0), h = mapBaseH || (img ? img.offsetHeight : 0);
  const maxX = Math.max(0, (w * mapScale - vp.clientWidth) / 2);
  const maxY = Math.max(0, (h * mapScale - vp.clientHeight) / 2);
  mapTx = clamp(mapTx, -maxX, maxX); mapTy = clamp(mapTy, -maxY, maxY);
  if (mapScale <= 1) { mapTx = 0; mapTy = 0; }
}
function buildMapSelector() {
  const sel = $("#mapSelector"); sel.innerHTML = "";
  if (!state.mapId && state.maps.length) state.mapId = state.maps[0].id;
  for (const m of state.maps) {
    const b = ce("button", "day-btn" + (m.id === state.mapId ? " is-current" : ""));
    b.textContent = m.name; b.title = m.name;
    b.addEventListener("click", () => { state.mapId = m.id; renderMap(); });
    sel.appendChild(b);
  }
  if (!state.maps.length) { const s = ce("span", "muted small"); s.textContent = "No maps in this schedule"; s.style.padding = "6px"; sel.appendChild(s); }
}
function renderMap() {
  buildMapSelector();
  const img = $("#mapImg");
  let cap = $("#mapView .map-caption");
  if (!cap) { cap = ce("div", "map-caption"); $("#mapView").appendChild(cap); }
  const m = state.maps.find(x => x.id === state.mapId) || state.maps[0];
  if (!m) { img.removeAttribute("src"); img.style.display = "none"; cap.textContent = "No maps available."; return; }
  state.mapId = m.id; img.style.display = "";
  const src = /^(data:|https?:)/.test(m.image) ? m.image : API + m.image;
  if (img.getAttribute("src") !== src) img.setAttribute("src", src);
  cap.textContent = m.name;
  resetMapTransform();
}
function setupMapGestures() {
  const vp = $("#mapView"), img = $("#mapImg");
  if (!vp || !img) return;
  img.addEventListener("load", () => { mapBaseW = img.offsetWidth; mapBaseH = img.offsetHeight; resetMapTransform(); });
  const pts = new Map();
  let last = null, startDist = 0, startScale = 1, startMid = null, startTx = 0, startTy = 0, lastTap = 0, moved = false;
  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  vp.addEventListener("pointerdown", e => {
    try { vp.setPointerCapture(e.pointerId); } catch {}
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY }); moved = false;
    if (pts.size === 2) {
      const [p, q] = [...pts.values()];
      startDist = dist(p, q); startScale = mapScale;
      startMid = { x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 }; startTx = mapTx; startTy = mapTy;
    } else last = { x: e.clientX, y: e.clientY };
  });
  vp.addEventListener("pointermove", e => {
    if (!pts.has(e.pointerId)) return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pts.size === 2) {
      const [p, q] = [...pts.values()];
      const d = dist(p, q); if (startDist > 0) mapScale = startScale * (d / startDist);
      const mid = { x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 };
      mapTx = startTx + (mid.x - startMid.x); mapTy = startTy + (mid.y - startMid.y);
      clampMap(); applyMap(); moved = true;
    } else if (last) {
      const dx = e.clientX - last.x, dy = e.clientY - last.y;
      if (Math.abs(dx) + Math.abs(dy) > 2) moved = true;
      if (mapScale > 1) { mapTx += dx; mapTy += dy; clampMap(); applyMap(); }
      last = { x: e.clientX, y: e.clientY };
    }
  });
  const up = e => {
    pts.delete(e.pointerId);
    if (pts.size < 2) startDist = 0;
    if (pts.size === 1) { const p = [...pts.values()][0]; last = { x: p.x, y: p.y }; }
    if (pts.size === 0) {
      last = null;
      if (!moved) { const now = Date.now(); if (now - lastTap < 300) { mapScale = mapScale > 1 ? 1 : 2.5; clampMap(); applyMap(); lastTap = 0; } else lastTap = now; }
    }
  };
  vp.addEventListener("pointerup", up);
  vp.addEventListener("pointercancel", up);
  vp.addEventListener("wheel", e => { e.preventDefault(); mapScale *= (e.deltaY < 0 ? 1.12 : 1 / 1.12); clampMap(); applyMap(); }, { passive: false });
}
function buildCustomRange() {
  const from = $("#changesFrom"), to = $("#changesTo");
  from.innerHTML = ""; to.innerHTML = "";
  for (const s of state.snapshots) {
    const o1 = ce("option"); o1.value = s.ts; o1.textContent = fmtStamp(s.ts); from.appendChild(o1);
    const o2 = o1.cloneNode(true); to.appendChild(o2);
  }
  if (state.snapshots.length) { from.value = state.snapshots[0].ts; to.value = state.snapshots[state.snapshots.length - 1].ts; }
  $("#customRange").hidden = $("#changesRange").value !== "custom";
}

/* ---------- friends (QR swap, no server) ---------- */
function encodePicks(ids) { return FRIEND_PREFIX + [...ids].join(","); }
function decodePicks(text) {
  if (typeof text !== "string" || text.indexOf(FRIEND_PREFIX) !== 0) return null;
  const body = text.slice(FRIEND_PREFIX.length).trim();
  return body ? body.split(",").map(x => x.trim()).filter(Boolean) : [];
}
function assignFriendColor() {
  const used = new Set(state.friends.map(f => f.color));
  const free = FRIEND_PALETTE.filter(c => !used.has(c));
  return free.length ? free[Math.floor(Math.random() * free.length)] : FRIEND_GRAY;
}
function addFriend(label, picks) {
  const f = { id: "f" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), label: label || "Friend", color: assignFriendColor(), picks: picks || [], hidden: false };
  state.friends.push(f); saveFriends(); return f;
}
function removeFriend(id) { state.friends = state.friends.filter(f => f.id !== id); saveFriends(); renderFriendList(); if (state.scope === "friends") renderActive(); }
function renameFriend(id, label) { const f = state.friends.find(x => x.id === id); if (f) { f.label = label; saveFriends(); if (state.scope === "friends") renderActive(); } }
function recolorFriend(id, color) { const f = state.friends.find(x => x.id === id); if (f) { f.color = color; saveFriends(); renderFriendList(); if (state.scope === "friends") renderActive(); } }
function toggleFriendHidden(id) { const f = state.friends.find(x => x.id === id); if (f) { f.hidden = !f.hidden; saveFriends(); renderFriendList(); if (state.scope === "friends") renderActive(); } }
function cycleFriendColor(id) { const f = state.friends.find(x => x.id === id); if (!f) return; const i = FRIEND_PALETTE.indexOf(f.color); recolorFriend(id, FRIEND_PALETTE[(i + 1) % FRIEND_PALETTE.length]); }

function renderMyQr() {
  const el = $("#myQr"); if (!el) return; el.innerHTML = "";
  if (!state.picks.size) { el.innerHTML = '<div class="muted small">Star some events first — your code shares your picks.</div>'; return; }
  try { const qr = qrcode(0, "M"); qr.addData(encodePicks(state.picks)); qr.make(); el.innerHTML = qr.createSvgTag({ cellSize: 5, margin: 2 }); }
  catch (e) { el.innerHTML = '<div class="muted small">Couldn\u2019t render the code (' + e.message + ').</div>'; }
}
async function decodeFromCanvas(canvas) {
  if (window.BarcodeDetector) {
    try { const det = new BarcodeDetector({ formats: ["qr_code"] }); const codes = await det.detect(canvas); if (codes && codes.length) return codes[0].rawValue; } catch {}
  }
  if (window.jsQR) { const ctx = canvas.getContext("2d"); const img = ctx.getImageData(0, 0, canvas.width, canvas.height); const r = jsQR(img.data, img.width, img.height); if (r) return r.data; }
  return null;
}
function decodeImageFile(file) {
  return new Promise(res => {
    const url = URL.createObjectURL(file), im = new Image();
    im.onload = async () => {
      const max = 1200, scale = Math.min(1, max / Math.max(im.width, im.height));
      const c = document.createElement("canvas"); c.width = Math.round(im.width * scale); c.height = Math.round(im.height * scale);
      c.getContext("2d").drawImage(im, 0, 0, c.width, c.height); URL.revokeObjectURL(url);
      res(await decodeFromCanvas(c));
    };
    im.onerror = () => { URL.revokeObjectURL(url); res(null); };
    im.src = url;
  });
}
let camStream = null, camRAF = 0;
async function startCamera() {
  const video = $("#scanVideo"); $("#scanArea").hidden = false; $("#scanMsg").textContent = "Point the camera at a friend\u2019s code…";
  try { camStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } }); }
  catch { $("#scanMsg").textContent = "Couldn\u2019t open the camera — try Load QR from image instead."; $("#scanArea").hidden = true; return; }
  video.srcObject = camStream; try { await video.play(); } catch {}
  const c = document.createElement("canvas");
  const tick = async () => {
    if (!camStream) return;
    if (video.videoWidth) { c.width = video.videoWidth; c.height = video.videoHeight; c.getContext("2d").drawImage(video, 0, 0); const data = await decodeFromCanvas(c); if (data) { onQrDecoded(data); return; } }
    camRAF = requestAnimationFrame(tick);
  };
  camRAF = requestAnimationFrame(tick);
}
function stopCamera() {
  if (camRAF) cancelAnimationFrame(camRAF); camRAF = 0;
  if (camStream) { camStream.getTracks().forEach(t => t.stop()); camStream = null; }
  const a = $("#scanArea"); if (a) a.hidden = true;
}
function onQrDecoded(text) {
  stopCamera();
  const picks = decodePicks(text);
  if (!picks) { $("#scanMsg").textContent = "That doesn\u2019t look like a MAGSched code."; return; }
  state.pendingPicks = picks;
  $("#scanMsg").textContent = `Found ${picks.length} event${picks.length === 1 ? "" : "s"}. Name this friend to add them.`;
  $("#addForm").hidden = false; const fn = $("#friendName"); fn.value = ""; setTimeout(() => fn.focus(), 30);
}
function saveFriendFromForm() {
  if (!state.pendingPicks) return;
  const f = addFriend($("#friendName").value.trim() || "Friend", state.pendingPicks);
  state.pendingPicks = null; $("#addForm").hidden = true; $("#scanMsg").textContent = "";
  renderFriendList(); if (state.scope === "friends") renderActive();
  toast(`Added ${f.label}.`);
}
function renderFriendList() {
  const el = $("#friendRows"); if (!el) return; el.innerHTML = "";
  if (!state.friends.length) { el.innerHTML = '<div class="muted small">No friends yet. Use "Add friend" to scan or load a code.</div>'; return; }
  for (const f of state.friends) {
    const row = ce("div", "friend-row");
    const sw = ce("button", "friend-sw"); sw.style.background = f.color; sw.title = "Change color";
    sw.addEventListener("click", () => cycleFriendColor(f.id));
    const name = ce("input", "friend-name"); name.value = f.label;
    name.addEventListener("change", () => renameFriend(f.id, name.value.trim() || "Friend"));
    const cnt = ce("div", "friend-cnt muted small"); cnt.textContent = (f.picks ? f.picks.length : 0) + " picks";
    const vis = ce("button", "friend-vis"); vis.textContent = f.hidden ? "Show" : "Hide";
    vis.addEventListener("click", () => toggleFriendHidden(f.id));
    const del = ce("button", "friend-del"); del.textContent = "Remove";
    del.addEventListener("click", () => { if (del.dataset.c) removeFriend(f.id); else { del.dataset.c = "1"; del.textContent = "Confirm"; } });
    row.append(sw, name, cnt, vis, del);
    el.appendChild(row);
  }
}

/* ---------- init ---------- */
async function init() {
  calEl = $("#calendar");
  loadLocal(); applyTheme(); wire(); setupMapGestures();
  $("#minWidth").value = state.settings.minWidth;
  $("#vmColumn").classList.toggle("is-active", viewMode() === "column");
  $("#vmList").classList.toggle("is-active", viewMode() === "list");
  const embed = (typeof window !== "undefined") ? window.MAGSCHED_EMBED : null;
  try { state.snapshots = await snapAll(); } catch (e) { console.warn("idb", e); }
  if (!state.snapshots.length && embed) state.snapshots = Array.isArray(embed.snapshots) ? embed.snapshots.slice() : [embed];
  if (state.snapshots.length) {
    adopt(state.snapshots[state.snapshots.length - 1]); buildFilterUI(); updateBadges();
    setStatus(embed ? "Preview — sample data, not the live schedule." : `Stored schedule · last pull ${fmtStamp(state.snapshots[state.snapshots.length - 1].ts)}`);
  }
  setScope(state.scope);   // sets header chrome + renders the active view
  // scroll near "now" or first event on first paint
  requestAnimationFrame(() => { if (state.sessions.length && viewMode() === "column") scrollToMs(Math.max(state.epoch, Math.min(Date.now(), state.horizon))); });
  if (!embed && navigator.storage && navigator.storage.persist) { try { await navigator.storage.persist(); } catch {} }
  if (!embed) refresh(false);
  if (!embed && "serviceWorker" in navigator) { try { await navigator.serviceWorker.register("sw.js"); } catch (e) { console.warn("sw", e); } }
}
if (typeof document !== "undefined" && document.getElementById) init();
if (typeof module !== "undefined" && module.exports) module.exports = { packClusters, packOne, parseFormat, descWithoutFormat, diffSnaps, snapMap,
  adopt, render, renderActive, renderList, setViewMode, isSchedule, buildFilterUI, renderFilterResults, renderFilterActive,
  openDetail, setScope, renderChanges, buildCustomRange, visibleSessions, passesFilter, state,
  snapsEqual, compactKeep,
  encodePicks, decodePicks, addFriend, assignFriendColor, friendsVisibleSessions, friendsOf, renderFriendList,
  _injectSnaps: a => { state.snapshots = a; } };
