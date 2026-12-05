// UAV Maintenance GCS : application Windows du laptop GCS.
// Elle ouvre l'application web sur la page Pilotage et lui transmet, via le preload, les octets ajoutés
// au tlog que Mission Planner est en train d'écrire. Lecture seule : rien n'est jamais envoyé au drone,
// et le fichier est ouvert en lecture partagée (Mission Planner continue d'écrire normalement).
const { app, BrowserWindow, ipcMain, dialog, shell, protocol, net } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { spawn } = require('node:child_process');
const dgram = require('node:dgram');
// mise à jour automatique depuis les « releases » GitHub du dépôt (absente en développement)
let autoUpdater = null;
try { ({ autoUpdater } = require('electron-updater')); } catch { /* module absent : pas de mise à jour automatique */ }

const APP_VERSION = require('./package.json').version;
/** site en ligne (GitHub Pages) : utilisé si aucune copie de l'application n'est embarquée */
const ONLINE_URL = 'https://radoniaina22.github.io/uav-maintenance/';
const PAGE = 'pilotage';
/** au démarrage, un tlog plus ancien que ça est considéré comme terminé : on attend le suivant */
const RECENT_MS = 10 * 60 * 1000;
/** port UDP où Mission Planner renvoie le flux MAVLink (Ctrl+F > bouton « Mavlink » > UDP Client) ; 14550 est souvent pris par Mission Planner lui-même */
const DEFAULT_UDP_PORT = 14560;
/** sans paquet UDP depuis ce délai, la lecture du tlog reprend la main et une nouvelle session UDP commencera */
const UDP_IDLE_MS = 10000;
const READ_CHUNK = 1024 * 1024;

// essais automatisés : dossier de réglages séparé (ne touche pas la configuration du poste)
if (process.env.UAV_GCS_USER_DATA) app.setPath('userData', process.env.UAV_GCS_USER_DATA);

// Copie du site embarquée (desktop/web) servie sous app://gcs/ : une vraie origine, comme un serveur web.
// En file://, Chromium isole chaque fichier : le calcul WindPath caché (iframe même origine) et le stockage local ne marcheraient pas.
const WEB_DIR = path.join(__dirname, 'web');
const APP_ORIGIN = 'app://gcs';
protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } }]);
function serveBundledSite() {
  protocol.handle('app', (req) => {
    const rel = decodeURIComponent(new URL(req.url).pathname).replace(/^\/+/, '') || 'index.html';
    const file = path.normalize(path.join(WEB_DIR, rel));
    // jamais en dehors du dossier du site
    if (!file.startsWith(WEB_DIR + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return new Response('introuvable', { status: 404 });
    return net.fetch(pathToFileURL(file).toString());
  });
}

const configPath = () => path.join(app.getPath('userData'), 'config.json');
function readConfig() {
  try { return JSON.parse(fs.readFileSync(configPath(), 'utf8')); } catch { return {}; }
}
function writeConfig(c) {
  fs.mkdirSync(path.dirname(configPath()), { recursive: true });
  fs.writeFileSync(configPath(), JSON.stringify(c, null, 2));
}
const defaultLogDir = () => path.join(app.getPath('documents'), 'Mission Planner', 'logs');
const logDir = () => readConfig().logDir || defaultLogDir();

/** tlog le plus récemment modifié du dossier (Mission Planner range les logs dans logs\<TYPE>\<sysid>\) */
function newestTlog(dir, depth = 3) {
  let best = null;
  const walk = (d, level) => {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { if (level < depth) walk(p, level + 1); continue; }
      if (!e.name.toLowerCase().endsWith('.tlog')) continue;
      try {
        const st = fs.statSync(p);
        if (!best || st.mtimeMs > best.mtimeMs) best = { path: p, name: e.name, mtimeMs: st.mtimeMs, size: st.size };
      } catch { /* fichier disparu entre-temps */ }
    }
  };
  walk(dir, 0);
  return best;
}

// ---------------------------------------------------------------------------------------------
// Surveillance du vol en cours
//
// Source principale : le flux MAVLink que Mission Planner renvoie en UDP (Ctrl+F > bouton « Mavlink » = miroir, en UDP Client vers 127.0.0.1, sans « Write access »).
// Mission Planner ouvre son tlog en accès exclusif pendant toute la connexion : le fichier n'est lisible
// qu'avec d'autres logiciels de station sol, ou une fois fermé. La lecture du tlog reste donc en secours.
// Les trames UDP sont remises au format tlog (horodatage µs big-endian + trame) : la page les lit comme un tlog.

const udpPort = () => Number(readConfig().udpPort) || DEFAULT_UDP_PORT;

/** découpe un flux d'octets MAVLink en trames entières (v1 0xFE, v2 0xFD avec signature éventuelle) */
function frameSplitter() {
  let buf = Buffer.alloc(0);
  return (chunk) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    const frames = [];
    let i = 0;
    while (i < buf.length) {
      const m = buf[i];
      if (m !== 0xfe && m !== 0xfd) { i++; continue; }
      if (i + 3 > buf.length) break;
      const total = m === 0xfe ? buf[i + 1] + 8 : buf[i + 1] + 12 + (buf[i + 2] & 0x01 ? 13 : 0);
      if (i + total > buf.length) break;
      frames.push(buf.subarray(i, i + total));
      i += total;
    }
    buf = buf.subarray(i);
    if (buf.length > 600) buf = Buffer.alloc(0); // reste illisible : on repart propre
    return frames;
  };
}
const tlogRecord = (frame, ms) => {
  const out = Buffer.alloc(8 + frame.length);
  out.writeBigUInt64BE(BigInt(Math.round(ms)) * 1000n, 0);
  frame.copy(out, 8);
  return out;
};

let watch = null;

function stopWatch() {
  if (!watch) return;
  clearInterval(watch.timer);
  try { watch.udp?.close(); } catch { /* déjà fermé */ }
  watch = null;
}

function startWatch(wc) {
  stopWatch();
  const dir = logDir();
  const port = udpPort();
  const state = { timer: 0, udp: null, current: null, ignore: null, started: false, lastStatus: '', udpLast: 0, udpBytes: 0, udpSession: null, fileError: null };
  const send = (channel, data) => { if (!wc.isDestroyed()) wc.send(channel, data); };
  const status = (s, message) => {
    if (state.lastStatus === s + message) return;
    state.lastStatus = s + message;
    send('gcs:status', { state: s, message });
  };
  const udpActive = () => Date.now() - state.udpLast < UDP_IDLE_MS;
  const mirrorHelp = `Dans Mission Planner : Ctrl+F > bouton « Mavlink » > une seule ligne UDP « Outbound » (ou « UDP Client »), port ${port}, hôte 127.0.0.1, « Write » décoché, puis « Go »`;

  // ---- flux UDP ----
  const split = frameSplitter();
  const udp = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  udp.on('message', (msg) => {
    const now = Date.now();
    if (!state.udpSession || now - state.udpLast > UDP_IDLE_MS) {
      // nouvelle session (première trame, ou reprise après une coupure) : la page repart d'un lecteur neuf
      state.udpSession = { name: `MAVLink UDP ${port} · ${new Date(now).toLocaleTimeString('fr-FR')}` };
      send('gcs:file', { name: state.udpSession.name, path: `udp://127.0.0.1:${port}`, size: 0 });
    }
    state.udpLast = now;
    const frames = split(msg);
    if (!frames.length) return;
    const out = Buffer.concat(frames.map((f) => tlogRecord(f, now)));
    state.udpBytes += out.length;
    send('gcs:data', out);
  });
  udp.on('error', (e) => { state.udpError = e.message; });
  udp.bind(port, '127.0.0.1');
  state.udp = udp;

  // ---- tlog (secours) ----
  const tick = () => {
    if (udpActive()) {
      // le tlog que Mission Planner écrit pendant cette session a déjà été reçu par UDP : jamais relu ensuite
      const n = fs.existsSync(dir) ? newestTlog(dir) : null;
      if (n) state.ignore = n.path;
      state.current = null;
      return status('lecture', `Flux MAVLink en direct (UDP ${port}, ${Math.round(state.udpBytes / 1024)} Ko reçus)`);
    }
    if (state.udpError) return status('erreur', `Port UDP ${port} indisponible : ${state.udpError}`);
    try {
      if (!fs.existsSync(dir)) return status('attente', `En attente du flux MAVLink. ${mirrorHelp}`);
      const newest = newestTlog(dir);
      if (!state.started) {
        state.started = true;
        // un tlog ancien au démarrage appartient à une session terminée : on attend le prochain
        if (newest && Date.now() - newest.mtimeMs > RECENT_MS) state.ignore = newest.path;
      }
      if (!newest || newest.path === state.ignore) return status('attente', `En attente du flux MAVLink. ${mirrorHelp}`);
      if (!state.current || newest.path !== state.current.path) {
        // nouveau fichier (connexion, ou reconnexion de Mission Planner en vol) : lecture depuis le début
        state.current = { path: newest.path, name: newest.name, offset: 0 };
        send('gcs:file', { name: newest.name, path: newest.path, size: newest.size });
      }
      const cur = state.current;
      const size = fs.statSync(cur.path).size;
      if (size < cur.offset) {
        cur.offset = 0; // fichier réécrit
        send('gcs:file', { name: cur.name, path: cur.path, size });
      }
      if (size > cur.offset) {
        const fd = fs.openSync(cur.path, 'r');
        try {
          while (cur.offset < size) {
            const len = Math.min(READ_CHUNK, size - cur.offset);
            const buf = Buffer.alloc(len);
            const n = fs.readSync(fd, buf, 0, len, cur.offset);
            if (n <= 0) break;
            cur.offset += n;
            send('gcs:data', n === len ? buf : buf.subarray(0, n));
          }
        } finally { fs.closeSync(fd); }
      }
      status('lecture', `Lecture du tlog ${cur.name} (${Math.round(cur.offset / 1024)} Ko lus)`);
    } catch (e) {
      // Mission Planner verrouille son tlog tant qu'il est connecté : il faut le flux UDP
      if (e.code === 'EBUSY' || e.code === 'EPERM') return status('attente', `Mission Planner verrouille le tlog. ${mirrorHelp}`);
      status('erreur', `Lecture impossible : ${e.message}`);
    }
  };
  state.timer = setInterval(tick, 1000);
  watch = state;
  tick();
}

// ---------------------------------------------------------------------------------------------
// Synthèse vocale hors ligne (Piper, voix neuronales françaises) pour les annonces de la page Pilotage.
// Un processus Piper reste ouvert (le modèle n'est chargé qu'une fois) : une ligne JSON par phrase,
// Piper écrit le chemin du WAV sur sa sortie quand il a fini. Fichiers dans desktop/tts (npm run gcs:piper).

const TTS_DIR = app.isPackaged ? path.join(process.resourcesPath, 'tts') : path.join(__dirname, 'tts');
const PIPER_EXE = path.join(TTS_DIR, 'piper', 'piper.exe');
/** même liste que PIPER_VOICES dans src/lib/voice.ts */
const PIPER_VOICES = { siwis: 'fr_FR-siwis-medium', tom: 'fr_FR-tom-medium' };
const TTS_TIMEOUT_MS = 15000;
const modelPath = (v) => path.join(TTS_DIR, 'voices', `${PIPER_VOICES[v]}.onnx`);

function ttsInfo() {
  const voices = Object.keys(PIPER_VOICES).filter((v) => fs.existsSync(modelPath(v)));
  return { available: fs.existsSync(PIPER_EXE) && voices.length > 0, voices };
}

let piper = null;
function piperFor(voice, rate) {
  const key = `${voice}|${rate}`;
  if (piper && piper.key === key && piper.proc.exitCode === null) return piper;
  if (piper) piper.proc.kill();
  // débit : length_scale < 1 = plus rapide
  const lengthScale = (1 / Math.min(1.4, Math.max(0.7, rate))).toFixed(2);
  const proc = spawn(PIPER_EXE, ['--model', modelPath(voice), '--json-input', '--length_scale', lengthScale, '--sentence_silence', '0.12'],
    { cwd: path.dirname(PIPER_EXE), windowsHide: true });
  const p = { key, proc, jobs: [], buf: '' };
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (d) => {
    p.buf += d;
    let i;
    while ((i = p.buf.indexOf('\n')) >= 0) {
      p.buf = p.buf.slice(i + 1);
      p.jobs.shift()?.done();
    }
  });
  proc.stderr.on('data', () => { /* journal de Piper : ignoré */ });
  const fail = (err) => { p.jobs.splice(0).forEach((j) => j.fail(err)); if (piper === p) piper = null; };
  proc.on('error', fail);
  proc.on('exit', () => fail(new Error("Piper s'est arrêté")));
  piper = p;
  return p;
}

async function synthesize({ text, voice, rate }) {
  const info = ttsInfo();
  if (!info.available) throw new Error('voix Piper absente (npm run gcs:piper)');
  const v = info.voices.includes(voice) ? voice : info.voices[0];
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 400);
  if (!clean) throw new Error('texte vide');
  const p = piperFor(v, Number(rate) || 1);
  const file = path.join(app.getPath('temp'), `uav-gcs-voix-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.wav`);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { reject(new Error('Piper ne répond pas')); p.proc.kill(); }, TTS_TIMEOUT_MS);
    p.jobs.push({ done: () => { clearTimeout(timer); resolve(); }, fail: (e) => { clearTimeout(timer); reject(e); } });
    p.proc.stdin.write(`${JSON.stringify({ text: clean, output_file: file })}\n`);
  });
  const data = fs.readFileSync(file);
  fs.unlink(file, () => undefined);
  return data;
}
app.on('will-quit', () => { if (piper) piper.proc.kill(); });

// ---------------------------------------------------------------------------------------------
// Fenêtre

function appUrl() {
  if (process.env.UAV_APP_URL) return { url: `${process.env.UAV_APP_URL.replace(/\/$/, '')}/#/${PAGE}` };
  if (fs.existsSync(path.join(WEB_DIR, 'index.html'))) return { url: `${APP_ORIGIN}/index.html#/${PAGE}` };
  if (!app.isPackaged) return { url: `http://localhost:5173/#/${PAGE}` };
  return { url: `${ONLINE_URL}#/${PAGE}` };
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1500,
    height: 950,
    title: 'UAV Maintenance GCS',
    backgroundColor: '#0b1220',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.loadURL(appUrl().url);
  // pages de l'application (fiche du vol, CRM à signer) : nouvelle fenêtre, le cockpit garde son état ;
  // liens externes (OpenStreetMap…) : navigateur par défaut
  win.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const u = new URL(url), cur = new URL(win.webContents.getURL());
      if (u.protocol === cur.protocol && u.host === cur.host) {
        return {
          action: 'allow',
          overrideBrowserWindowOptions: {
            width: 1200, height: 900, autoHideMenuBar: true, backgroundColor: '#ffffff', title: 'UAV Maintenance',
            webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
          },
        };
      }
    } catch { /* adresse illisible : refusée */ }
    if (/^https?:/.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  win.on('closed', stopWatch);
  return win;
}

ipcMain.handle('gcs:getConfig', () => ({ logDir: readConfig().logDir ?? null, defaultLogDir: defaultLogDir(), udpPort: udpPort(), version: APP_VERSION }));
ipcMain.handle('gcs:chooseLogDir', async (e) => {
  const win = BrowserWindow.fromWebContents(e.sender);
  const r = await dialog.showOpenDialog(win, { title: 'Dossier des logs de Mission Planner', defaultPath: logDir(), properties: ['openDirectory'] });
  if (r.canceled || !r.filePaths[0]) return null;
  writeConfig({ ...readConfig(), logDir: r.filePaths[0] });
  return r.filePaths[0];
});
ipcMain.handle('gcs:watch', (e) => startWatch(e.sender));
ipcMain.handle('gcs:ttsInfo', () => ttsInfo());
ipcMain.handle('gcs:tts', (_e, req) => synthesize(req ?? {}));
// charge le modèle à l'avance : la première alerte part sans attendre (~1 à 2 s de chargement)
ipcMain.handle('gcs:ttsWarm', (_e, req) => {
  const info = ttsInfo();
  if (!info.available) return false;
  const v = info.voices.includes(req?.voice) ? req.voice : info.voices[0];
  piperFor(v, Number(req?.rate) || 1);
  return true;
});
ipcMain.handle('gcs:stop', () => stopWatch());

// ---------------------------------------------------------------------------------------------
// Mise à jour automatique (electron-updater, releases GitHub « vX.Y.Z » : installeur + latest.yml).
// Téléchargée en arrière-plan, installée à la fermeture de l'application : jamais de redémarrage en vol,
// sauf si le pilote clique « Redémarrer » (proposé par la page seulement au sol).

let update = { state: 'aucune', version: null, message: null };
function setupUpdates(win) {
  if (!app.isPackaged || !autoUpdater || process.env.UAV_GCS_NO_UPDATE) return;
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  const send = (u) => {
    update = { ...update, ...u };
    if (!win.isDestroyed()) win.webContents.send('gcs:update', update);
  };
  autoUpdater.on('update-available', (i) => send({ state: 'telechargement', version: i.version, message: null }));
  autoUpdater.on('update-downloaded', (i) => send({ state: 'prete', version: i.version, message: null }));
  autoUpdater.on('error', (e) => send({ state: update.state === 'prete' ? 'prete' : 'erreur', message: String(e?.message ?? e).slice(0, 200) }));
  const check = () => { autoUpdater.checkForUpdates().catch(() => undefined); };
  check();
  setInterval(check, 4 * 3600 * 1000);
}
ipcMain.handle('gcs:updateState', () => update);
ipcMain.handle('gcs:installUpdate', () => {
  if (update.state === 'prete' && autoUpdater) setImmediate(() => autoUpdater.quitAndInstall(false, true));
  return update.state === 'prete';
});

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => {
    const w = BrowserWindow.getAllWindows()[0];
    if (w) { if (w.isMinimized()) w.restore(); w.focus(); }
  });
  app.whenReady().then(() => { serveBundledSite(); setupUpdates(createWindow()); });
  app.on('window-all-closed', () => app.quit());
}
