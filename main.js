// Claude Usage Widget — main process (v2)
// Data: https://api.anthropic.com/api/oauth/usage (undocumented, snapshot-only).
// The endpoint has no history, so we build our own: every poll stores a sample
// locally and the chart is drawn from those samples.

const { app, BrowserWindow, Tray, Menu, ipcMain, nativeImage, screen } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { execFileSync } = require('child_process');

const POLL_INTERVAL_MS = 5 * 60 * 1000; // don't lower — endpoint rate-limits hard
const CACHE_TTL_MS = 4 * 60 * 1000;
const HISTORY_MAX_AGE_MS = 8 * 24 * 60 * 60 * 1000; // keep just over a week

let win = null, tray = null, pollTimer = null, backoffMs = 0, lastGood = null;
let history = [];
let settings = {
  theme: 'dark',           // dark | light | transparent
  showGraph: true,
  showAnalytics: true,
  showWeekly: true,
  alwaysOnTop: false,
  launchAtStartup: false,
  bounds: null
};

const p = f => path.join(app.getPath('userData'), f);
const cacheFile = () => p('usage-cache.json');
const historyFile = () => p('usage-history.json');
const settingsFile = () => p('settings.json');

// ---------- persistence ----------

function loadJSON(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf-8')); } catch (_) { return fallback; }
}
function saveJSON(file, data) {
  try { fs.writeFileSync(file, JSON.stringify(data)); } catch (_) {}
}

function loadState() {
  history = loadJSON(historyFile(), []);
  settings = { ...settings, ...loadJSON(settingsFile(), {}) };
}

function recordSample(usage) {
  const now = Date.now();
  const last = history[history.length - 1];
  if (last && now - last.t < 60 * 1000) return; // dedupe within a minute
  history.push({
    t: now,
    fh: usage.five_hour ? usage.five_hour.utilization : null,
    fhr: usage.five_hour ? usage.five_hour.resets_at : null,
    sd: usage.seven_day ? usage.seven_day.utilization : null,
    sds: usage.seven_day_sonnet ? usage.seven_day_sonnet.utilization : null,
    sdo: usage.seven_day_opus ? usage.seven_day_opus.utilization : null
  });
  history = history.filter(s => now - s.t < HISTORY_MAX_AGE_MS);
  saveJSON(historyFile(), history);
}

// ---------- credentials ----------

function readToken() {
  const dir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, '.credentials.json'), 'utf-8'));
    const c = raw.claudeAiOauth || raw;
    if (c && c.accessToken) {
      if (c.expiresAt && Date.now() > c.expiresAt) {
        return { error: 'Token expired — open Claude Code once (or run `claude`) to refresh it.' };
      }
      return { token: c.accessToken };
    }
  } catch (_) {}

  if (process.platform === 'darwin') {
    try {
      const out = execFileSync('security',
        ['find-generic-password', '-s', 'Claude Code-credentials', '-w'],
        { encoding: 'utf-8' }).trim();
      const c = JSON.parse(out).claudeAiOauth || JSON.parse(out);
      if (c && c.accessToken) return { token: c.accessToken };
    } catch (_) {}
  }
  return { error: 'No Claude Code credentials found. Install Claude Code and log in with your Pro/Max account.' };
}

// ---------- token history from Claude Code transcripts ----------
// The usage endpoint is snapshot-only, so weekly *history* can't come from it.
// But Claude Code logs every message locally (~/.claude/projects/**/*.jsonl)
// with real token counts — we scan those to backfill the last week.
// Coverage: Claude Code on this machine only (web/mobile chats leave no logs).

const BUCKET_MS = 30 * 60 * 1000; // 30-min buckets
let tokenHistory = [];            // [{ t, in, out, cr, cw }]
let lastScan = 0;

function* walkJsonl(dir, cutoffMtime) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) yield* walkJsonl(full, cutoffMtime);
    else if (e.name.endsWith('.jsonl')) {
      try { if (fs.statSync(full).mtimeMs >= cutoffMtime) yield full; } catch (_) {}
    }
  }
}

function scanTokenHistory() {
  if (Date.now() - lastScan < 4 * 60 * 1000) return; // at most once per poll
  lastScan = Date.now();

  const root = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
  const cutoff = Date.now() - HISTORY_MAX_AGE_MS;
  const buckets = new Map();
  const seen = new Set();

  for (const file of walkJsonl(root, cutoff)) {
    let lines;
    try { lines = fs.readFileSync(file, 'utf-8').split('\n'); } catch (_) { continue; }
    for (const line of lines) {
      if (!line || line.indexOf('"usage"') === -1) continue;
      let e;
      try { e = JSON.parse(line); } catch (_) { continue; }
      const u = e.message && e.message.usage;
      if (!u || !e.timestamp) continue;
      const t = Date.parse(e.timestamp);
      if (!t || t < cutoff) continue;
      // streamed responses write the same message several times — dedupe
      const id = (e.message.id || '') + '|' + (e.requestId || e.uuid || '');
      if (e.message.id && seen.has(id)) continue;
      seen.add(id);

      const k = Math.floor(t / BUCKET_MS);
      const b = buckets.get(k) || { t: k * BUCKET_MS, in: 0, out: 0, cr: 0, cw: 0 };
      b.in += u.input_tokens || 0;
      b.out += u.output_tokens || 0;
      b.cr += u.cache_read_input_tokens || 0;
      b.cw += u.cache_creation_input_tokens || 0;
      buckets.set(k, b);
    }
  }
  tokenHistory = [...buckets.values()].sort((a, b) => a.t - b.t);
}

// ---------- fetch ----------

async function fetchUsage(force = false) {
  try { scanTokenHistory(); } catch (_) {}
  const cached = loadJSON(cacheFile(), null);
  if (!force && cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
    return { ...cached, history, tokenHistory };
  }

  const cred = readToken();
  if (cred.error) return { ...(cached || {}), error: cred.error, fetchedAt: Date.now(), history, tokenHistory };

  try {
    const res = await fetch('https://api.anthropic.com/api/oauth/usage', {
      headers: {
        'Authorization': `Bearer ${cred.token}`,
        'anthropic-beta': 'oauth-2025-04-20',
        'User-Agent': 'claude-code/2.1.0 (external, cli)',
        'Content-Type': 'application/json'
      }
    });

    if (res.status === 429) {
      backoffMs = Math.min((backoffMs || POLL_INTERVAL_MS) * 2, 60 * 60 * 1000);
      return { ...(cached || {}), error: 'Rate limited — showing last known data.', fetchedAt: cached ? cached.fetchedAt : Date.now(), history, tokenHistory };
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    backoffMs = 0;
    const body = await res.json();
    recordSample(body);
    const data = { usage: body, fetchedAt: Date.now() };
    lastGood = data;
    saveJSON(cacheFile(), data);
    return { ...data, history, tokenHistory };
  } catch (e) {
    const fallback = lastGood || cached;
    return { ...(fallback || {}), error: `Fetch failed: ${e.message}`, fetchedAt: fallback ? fallback.fetchedAt : Date.now(), history, tokenHistory };
  }
}

async function refresh(force = false) {
  const data = await fetchUsage(force);
  if (win && !win.isDestroyed()) win.webContents.send('usage-data', data);
  updateTrayTooltip(data);
  schedule();
}

function schedule() {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(() => refresh(true), backoffMs || POLL_INTERVAL_MS);
}

// ---------- tray ----------

function makeTrayIcon() {
  const S = 16, px = Buffer.alloc(S * S * 4);
  const inRound = (x, y) => {
    const r = 4, lo = r, hi = S - 1 - r;
    const cx = Math.min(Math.max(x, lo), hi), cy = Math.min(Math.max(y, lo), hi);
    return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
  };
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    const i = (y * S + x) * 4;
    if (inRound(x, y)) { px[i] = 0xD9; px[i + 1] = 0x77; px[i + 2] = 0x57; px[i + 3] = 255; }
  }
  const raw = Buffer.alloc(S * (S * 4 + 1));
  for (let y = 0; y < S; y++) { raw[y * (S * 4 + 1)] = 0; px.copy(raw, y * (S * 4 + 1) + 1, y * S * 4, (y + 1) * S * 4); }
  const crcTable = [...Array(256)].map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = b => { let c = 0xFFFFFFFF; for (const v of b) c = crcTable[(c ^ v) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; };
  const chunk = (t, d) => {
    const l = Buffer.alloc(4); l.writeUInt32BE(d.length);
    const td = Buffer.concat([Buffer.from(t), d]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
    return Buffer.concat([l, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(S, 0); ihdr.writeUInt32BE(S, 4); ihdr[8] = 8; ihdr[9] = 6;
  return nativeImage.createFromBuffer(Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))
  ]));
}

function updateTrayTooltip(data) {
  if (!tray) return;
  const u = data && data.usage;
  if (!u) { tray.setToolTip('Claude Usage — no data'); return; }
  const s = u.five_hour ? `${Math.round(u.five_hour.utilization)}%` : '–';
  const w = u.seven_day ? `${Math.round(u.seven_day.utilization)}%` : '–';
  tray.setToolTip(`Claude — session ${s} · week ${w}`);
}

// ---------- window ----------

function createWindow() {
  const { width } = screen.getPrimaryDisplay().workAreaSize;
  const b = settings.bounds || {};
  win = new BrowserWindow({
    width: b.width || 330,
    height: b.height || 520,
    x: b.x != null ? b.x : width - 350,
    y: b.y != null ? b.y : 40,
    minWidth: 250,
    minHeight: 300,
    frame: false,
    transparent: true,
    resizable: true,
    alwaysOnTop: !!settings.alwaysOnTop,
    skipTaskbar: false, // visible in taskbar so minimise behaves normally
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true }
  });
  win.loadFile('index.html');

  const saveBounds = () => {
    if (!win) return;
    settings.bounds = win.getBounds();
    saveJSON(settingsFile(), settings);
  };
  win.on('resized', saveBounds);
  win.on('moved', saveBounds);
  win.on('closed', () => { win = null; });
}

function createTray() {
  tray = new Tray(makeTrayIcon());
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Show widget', click: () => { if (!win) createWindow(); else { win.show(); win.focus(); } } },
    { label: 'Refresh now', click: () => refresh(true) },
    { type: 'separator' },
    { label: 'Quit', click: () => app.quit() }
  ]));
  tray.on('click', () => { if (!win) createWindow(); else (win.isVisible() && !win.isMinimized() ? win.hide() : (win.show(), win.focus())); });
}

// ---------- launch at startup ----------

function applyLoginItem() {
  if (process.platform === 'linux') return; // use a .desktop autostart entry instead
  const enabled = !!settings.launchAtStartup;
  const opts = { openAtLogin: enabled };
  if (process.platform === 'win32' && !app.isPackaged) {
    // dev mode: register electron.exe with this app folder as the argument
    opts.path = process.execPath;
    opts.args = [path.resolve(__dirname)];
  }
  try { app.setLoginItemSettings(opts); } catch (_) {}
}

// ---------- ipc ----------

ipcMain.handle('refresh', () => fetchUsage(true).then(d => { updateTrayTooltip(d); return d; }));
ipcMain.handle('get-settings', () => settings);
ipcMain.handle('set-settings', (_e, patch) => {
  settings = { ...settings, ...patch };
  saveJSON(settingsFile(), settings);
  if (win && patch.alwaysOnTop != null) win.setAlwaysOnTop(!!patch.alwaysOnTop);
  if (patch.launchAtStartup != null) applyLoginItem();
  return settings;
});
ipcMain.on('minimize-window', () => win && win.minimize());
ipcMain.on('hide-window', () => win && win.hide());

app.whenReady().then(() => {
  loadState();
  applyLoginItem();
  createWindow();
  createTray();
  refresh(true);
});

app.on('window-all-closed', e => e.preventDefault());
