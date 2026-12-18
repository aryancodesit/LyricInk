const { app, BrowserWindow, Tray, Menu, nativeImage, screen, dialog, session, desktopCapturer, powerMonitor } = require('electron');
const { execFile, spawn } = require('child_process');
const { pathToFileURL } = require('url');
const path = require('path'), fs = require('fs'), crypto = require('crypto');

if (!app.requestSingleInstanceLock()) app.quit();
app.commandLine.appendSwitch('enable-low-end-device-mode');

let quitting = false, wins = [], tray, psProc, winLatest = null, updater = null, updateReady = false;
let last = { key: null, lyrics: [], art: null }, lyricsSentFor = null;
const hash = s => crypto.createHash('sha1').update(s).digest('hex');
const cacheDir = n => { const d = path.join(app.getPath('userData'), n); fs.mkdirSync(d, { recursive: true }); return d; };

// ---------- settings ----------
const DEFAULTS = { size: 'l', font: 'Bricolage Grotesque', align: 'left', color: 'auto', bg: 'aurora', image: null, grain: true, meta: true,
  beat: 'off', anim: 'pop', pauseFullscreen: true, pauseBattery: false };
const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
const loadSettings = () => { try { return JSON.parse(fs.readFileSync(settingsFile(), 'utf8')); } catch { return {}; } };
const saveSettings = s => fs.writeFileSync(settingsFile(), JSON.stringify(s));
const cfg = () => ({ ...DEFAULTS, ...loadSettings() });

// ---------- lyrics (LRCLIB) ----------
const LRC = /^\[(\d+):(\d+(?:\.\d+)?)\](.*)$/;
const parseLrc = s => s.split(/\r?\n/).map(l => LRC.exec(l.trim())).filter(Boolean).map(m => ({ t: +m[1] * 60 + parseFloat(m[2]), text: m[3].trim() }));
async function getJson(url) {
  const r = await fetch(url, { headers: { 'User-Agent': 'lyric-wallpaper/2.0' }, signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error(r.status); return r.json();
}
async function fetchLyrics({ artist, title, album, duration }) {
  const file = path.join(cacheDir('lyrics'), hash(`${artist}|${title}`) + '.json');
  if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
  let lines = [];
  try {
    let d;
    try { d = await getJson('https://lrclib.net/api/get?' + new URLSearchParams({ artist_name: artist, track_name: title, album_name: album || '', duration: Math.round(duration || 0) })); }
    catch { const r = await getJson('https://lrclib.net/api/search?' + new URLSearchParams({ artist_name: artist, track_name: title })); d = r.find(x => x.syncedLyrics) || {}; }
    lines = parseLrc(d.syncedLyrics || ''); fs.writeFileSync(file, JSON.stringify(lines));
  } catch (e) { console.log('lyrics lookup failed:', e.message); }
  return lines;
}

// ---------- album art (iTunes search -> cover + dominant hue) ----------
function dominantHue(bmp) { // BGRA bitmap -> hue 0-359 of the most colourful pixels, or null for greyscale art
  let x = 0, y = 0;
  for (let i = 0; i < bmp.length; i += 4) {
    const b = bmp[i] / 255, g = bmp[i + 1] / 255, r = bmp[i + 2] / 255, mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn, l = (mx + mn) / 2;
    if (d < .08) continue;
    const w = d / ((1 - Math.abs(2 * l - 1)) || 1) * (1 - Math.abs(2 * l - 1));
    const h = (mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4) * Math.PI / 3;
    x += Math.cos(h) * w; y += Math.sin(h) * w;
  }
  return Math.hypot(x, y) < .5 ? null : Math.round(((Math.atan2(y, x) * 180 / Math.PI) + 360) % 360);
}
async function fetchArt({ artist, title }) {
  const file = path.join(cacheDir('art'), hash(`${artist}|${title}`) + '.json');
  if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
  try {
    const r = await getJson('https://itunes.apple.com/search?' + new URLSearchParams({ term: `${artist} ${title}`, entity: 'song', limit: '1' }));
    const url = r.results && r.results[0] && r.results[0].artworkUrl100; if (!url) return null;
    const res = await fetch(url.replace('100x100', '600x600'), { signal: AbortSignal.timeout(8000) });
    const buf = Buffer.from(await res.arrayBuffer());
    const hue = dominantHue(nativeImage.createFromBuffer(buf).resize({ width: 16, height: 16 }).toBitmap());
    const out = { dataUrl: 'data:image/jpeg;base64,' + buf.toString('base64'), hue };
    fs.writeFileSync(file, JSON.stringify(out)); return out;
  } catch (e) { console.log('album art lookup failed:', e.message); return null; }
}

// ---------- now playing ----------
const run = (cmd, args) => new Promise(res => execFile(cmd, args, (err, out) => res(err ? null : out.trim())));
async function linuxNowPlaying() {
  const [meta, pos, status] = await Promise.all([run('playerctl', ['metadata', '--format', '{{artist}}\t{{title}}\t{{album}}\t{{mpris:length}}']), run('playerctl', ['position']), run('playerctl', ['status'])]);
  if (!meta) return null;
  const [artist, title, album, len] = meta.split('\t');
  return { artist, title, album, duration: (+len || 0) / 1e6, position: parseFloat(pos) || 0, playing: status === 'Playing' };
}
function startWindowsFeed() {
  psProc = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'nowplaying.ps1').replace('app.asar', 'app.asar.unpacked')], { windowsHide: true });
  psProc.on('exit', () => { winLatest = null; if (!quitting) setTimeout(startWindowsFeed, 2000); });
  let buf = '';
  psProc.stdout.on('data', d => { buf += d.toString('utf8'); let i;
    while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1); try { winLatest = JSON.parse(l); } catch {} } });
}
const nowPlaying = async () => process.platform === 'win32' ? (winLatest && Date.now() - winLatest.ts < 6000 ? winLatest : null) : process.platform === 'linux' ? linuxNowPlaying() : null;

const broadcast = (ch, msg) => wins.forEach(w => { if (!w.isDestroyed()) w.webContents.send(ch, msg); });
let busy = false;
async function poll() {
  if (busy || !wins.length) return; busy = true;
  try {
    const np = await nowPlaying(), c = cfg();
    const pause = !!((c.pauseFullscreen && np && np.fs) || (c.pauseBattery && powerMonitor.isOnBatteryPower()));
    if (np && np.title) {
      const key = `${np.artist} - ${np.title}`;
      if (key !== last.key) {
        const [lyrics, art] = await Promise.all([fetchLyrics(np), (c.color === 'art' || c.bg === 'art') ? fetchArt(np) : null]);
        last = { key, lyrics, art };
      }
      const age = np.ts ? Math.max(0, (Date.now() - np.ts) / 1000) : 0;
      const msg = { artist: np.artist, title: np.title, key, playing: np.playing, pause, position: np.position + (np.playing ? age : 0) };
      if (lyricsSentFor !== key) { msg.lyrics = last.lyrics; msg.art = last.art ? { url: last.art.dataUrl, hue: last.art.hue } : null; lyricsSentFor = key; }
      broadcast('state', msg);
    } else { last = { key: null, lyrics: [], art: null }; lyricsSentFor = null; broadcast('state', { key: null, pause }); }
  } catch (e) { console.log('poll error:', e.message); }
  busy = false;
}

// ---------- windows (one display, every display, or one window spanning all) ----------
function pushSettings(target) {
  const c = cfg(), payload = { ...c, imageUrl: c.image && fs.existsSync(c.image) ? pathToFileURL(c.image).href : null };
  for (const w of target ? [target] : wins) if (!w.isDestroyed()) {
    w.webContents.send('settings', payload);
    w.webContents.executeJavaScript('window.setBeat && window.setBeat(' + (c.beat !== 'off') + ')', true).catch(() => {});
  }
}
function update(patch) {
  saveSettings({ ...loadSettings(), ...patch });
  if (patch.color === 'art' || patch.bg === 'art') { last = { key: null, lyrics: [], art: null }; lyricsSentFor = null; } // refetch cover for current song
  pushSettings(); buildMenu();
}
async function pickImage() {
  const r = await dialog.showOpenDialog({ title: 'Choose a background image', properties: ['openFile'], filters: [{ name: 'Images', extensions: ['jpg', 'jpeg', 'png', 'webp'] }] });
  if (!r.canceled && r.filePaths[0]) update({ image: r.filePaths[0], bg: 'image' });
}
const screenMode = () => { const m = loadSettings().displayId; return m === 'all' || m === 'span' ? m : 'one'; };
const chosenDisplay = () => screen.getAllDisplays().find(d => d.id === loadSettings().displayId) || screen.getPrimaryDisplay();

async function makeWindow(bounds) {
  const w = new BrowserWindow({ ...bounds, frame: false, show: false, skipTaskbar: true, backgroundColor: '#0a0a10',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true } });
  await w.loadFile('index.html'); pushSettings(w); w.show();
  try { const { attach } = await import('electron-as-wallpaper'); attach(w); }
  catch (e) { console.log('Could not attach behind the desktop:', e.message); w.setIgnoreMouseEvents(true); }
  return w;
}
async function createWindows() {
  const olds = wins, all = screen.getAllDisplays(), mode = screenMode(); wins = [];
  let list;
  if (mode === 'span') {
    const x = Math.min(...all.map(d => d.bounds.x)), y = Math.min(...all.map(d => d.bounds.y));
    list = [{ x, y, width: Math.max(...all.map(d => d.bounds.x + d.bounds.width)) - x, height: Math.max(...all.map(d => d.bounds.y + d.bounds.height)) - y }];
  } else list = mode === 'all' ? all.map(d => d.bounds) : [chosenDisplay().bounds];
  for (const b of list) wins.push(await makeWindow(b));
  olds.forEach(w => { if (!w.isDestroyed()) w.destroy(); });
  last = { key: null, lyrics: [], art: null }; lyricsSentFor = null;
}

// ---------- tray ----------
function createTray() {
  const px = Buffer.alloc(16 * 16 * 4); for (let i = 0; i < 256; i++) px.set([0xff, 0x6a, 0x9c, 0xff], i * 4);
  tray = new Tray(nativeImage.createFromBitmap(px, { width: 16, height: 16 })); tray.setToolTip('Lyric Wallpaper');
  buildMenu();
  const redo = () => { buildMenu(); if (screenMode() !== 'one') createWindows(); };
  screen.on('display-added', redo); screen.on('display-removed', redo);
}
function buildMenu() {
  const c = cfg(), mode = screenMode(), cur = chosenDisplay().id, main = screen.getPrimaryDisplay().id;
  const setScreen = id => { saveSettings({ ...loadSettings(), displayId: id }); createWindows(); buildMenu(); };
  const displays = [...screen.getAllDisplays().map((d, i) => ({ label: `Screen ${i + 1}${d.id === main ? ' (main)' : ''} - ${d.size.width}x${d.size.height}`,
      type: 'radio', checked: mode === 'one' && d.id === cur, click: () => setScreen(d.id) })),
    { type: 'separator' },
    { label: 'All screens (same on each)', type: 'radio', checked: mode === 'all', click: () => setScreen('all') },
    { label: 'Span across all screens', type: 'radio', checked: mode === 'span', click: () => setScreen('span') }];
  const radio = (key, opts) => opts.map(([label, val]) => ({ label, type: 'radio', checked: c[key] === val, click: () => update({ [key]: val }) }));
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: `Lyric Wallpaper v${app.getVersion()}`, enabled: false },
    { label: 'Show wallpaper on', submenu: displays },
    { label: 'Text size', submenu: radio('size', [['Small', 's'], ['Medium', 'm'], ['Large', 'l'], ['Huge', 'xl']]) },
    { label: 'Font', submenu: radio('font', [['Bricolage (default)', 'Bricolage Grotesque'], ['Segoe UI', 'Segoe UI'], ['Georgia', 'Georgia'], ['Consolas', 'Consolas'], ['Impact', 'Impact'], ['Bahnschrift', 'Bahnschrift']]) },
    { label: 'Animation style', submenu: radio('anim', [['Pop', 'pop'], ['Rise', 'rise'], ['Fade', 'fade'], ['Typewriter', 'type']]) },
    { label: 'Alignment', submenu: radio('align', [['Left', 'left'], ['Centre', 'center']]) },
    { label: 'Colour', submenu: radio('color', [['Auto (shifts every line)', 'auto'], ['From album art', 'art'], ['Violet', '265'], ['Rose', '335'], ['Ocean', '200'], ['Lime', '100'], ['Amber', '35']]) },
    { label: 'Background', submenu: [...radio('bg', [['Aurora', 'aurora'], ['Blurred album art', 'art'], ['Solid dark', 'dark']]),
      { label: 'Custom image...', type: 'radio', checked: c.bg === 'image', click: pickImage }] },
    { label: 'Beat sync', submenu: radio('beat', [['Off', 'off'], ['Subtle', 'subtle'], ['Normal', 'normal'], ['Strong', 'strong']]) },
    { label: 'Auto-pause', submenu: [
      { label: 'When a fullscreen app or game is open', type: 'checkbox', checked: c.pauseFullscreen, click: i => update({ pauseFullscreen: i.checked }) },
      { label: 'When on battery', type: 'checkbox', checked: c.pauseBattery, click: i => update({ pauseBattery: i.checked }) }] },
    { label: 'Film grain', type: 'checkbox', checked: c.grain, click: i => update({ grain: i.checked }) },
    { label: 'Show song title', type: 'checkbox', checked: c.meta, click: i => update({ meta: i.checked }) },
    { type: 'separator' },
    { label: 'Start at login', type: 'checkbox', checked: app.getLoginItemSettings().openAtLogin, click: i => app.setLoginItemSettings({ openAtLogin: i.checked }) },
    updateReady ? { label: 'Restart to install update', click: () => updater.quitAndInstall() }
                : { label: 'Check for updates', click: () => updater ? updater.checkForUpdates().catch(() => {}) : dialog.showMessageBox({ message: 'Updates work in the installed app.' }) },
    { label: 'Reset look to default', click: () => { saveSettings({ displayId: loadSettings().displayId }); pushSettings(); buildMenu(); } },
    { label: 'Quit', click: () => app.quit() }]));
}

// ---------- start-up, autostart, updates ----------
function setupLoopback() {
  session.defaultSession.setDisplayMediaRequestHandler(async (_req, cb) => {
    try { const s = await desktopCapturer.getSources({ types: ['screen'] }); cb({ video: s[0], audio: 'loopback' }); }
    catch (e) { console.log('loopback unavailable:', e.message); try { cb({}); } catch {} }
  });
}
function defaultAutostart() {
  if (!app.isPackaged) return;
  const flag = path.join(app.getPath('userData'), 'autostart-initialised');
  if (fs.existsSync(flag)) return;
  app.setLoginItemSettings({ openAtLogin: true }); fs.writeFileSync(flag, '1');
}
function setupUpdates() { // checks GitHub releases at start and every 6 hours; installs on next quit or via the tray
  if (!app.isPackaged) return;
  try {
    updater = require('electron-updater').autoUpdater; updater.autoInstallOnAppQuit = true;
    updater.on('update-downloaded', () => { updateReady = true; buildMenu(); });
    updater.on('error', e => console.log('update check failed:', e.message));
    const check = () => updater.checkForUpdates().catch(() => {}); check(); setInterval(check, 6 * 3600 * 1000);
  } catch (e) { console.log('updater unavailable:', e.message); }
}

app.whenReady().then(() => {
  setupLoopback(); defaultAutostart(); setInterval(poll, 1000);
  if (process.platform === 'win32') startWindowsFeed();
  createTray(); createWindows(); setupUpdates();
});
app.on('will-quit', () => { quitting = true; if (psProc) psProc.kill(); });
app.on('window-all-closed', () => { if (quitting || !wins.length) app.quit(); });
