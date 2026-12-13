// UAV Maintenance GCS : application Windows du laptop GCS.
// Elle ouvre l'application web sur la page Pilotage et lui transmet, via le preload, les octets ajoutés
// au tlog que Mission Planner est en train d'écrire. Lecture seule : rien n'est jamais envoyé au drone,
// et le fichier est ouvert en lecture partagée (Mission Planner continue d'écrire normalement).
const { app, BrowserWindow, ipcMain, dialog, shell, protocol, net, safeStorage, powerSaveBlocker } = require('electron');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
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

// ---------------------------------------------------------------------------------------------
// Journal local (un fichier par jour, gardé 30 jours) : session, liaison, vol, enregistrements, erreurs.
// Sert à comprendre après coup un incident de terrain. Jamais de jeton ni de code PIN dedans.
const LOG_KEEP_DAYS = 30;
const LOG_LEVELS = new Set(['info', 'warn', 'error']);
const logsDir = () => path.join(app.getPath('userData'), 'journaux');
/** horodatage en heure de Madagascar (UTC+3) */
const mgStamp = () => new Date(Date.now() + 3 * 3600e3).toISOString().replace('T', ' ').slice(0, 19);
function writeLog(level, source, message) {
  try {
    const text = String(message ?? '')
      .replace(/eyJ[\w-]{10,}\.[\w-]+\.[\w-]+/g, '[jeton]') // jamais un jeton de session en clair
      .replace(/\s+/g, ' ').slice(0, 2000);
    const stamp = mgStamp();
    fs.mkdirSync(logsDir(), { recursive: true });
    fs.appendFileSync(path.join(logsDir(), `gcs-${stamp.slice(0, 10)}.log`), `${stamp} ${level.toUpperCase().padEnd(5)} [${source}] ${text}\n`);
  } catch { /* disque plein ou dossier inaccessible : le journal ne doit jamais gêner le vol */ }
}
const log = (level, message) => writeLog(level, 'appli', message);
function pruneLogs() {
  try {
    const limit = Date.now() - LOG_KEEP_DAYS * 86400e3;
    for (const f of fs.readdirSync(logsDir())) {
      const p = path.join(logsDir(), f);
      if (/^gcs-.*\.log$/.test(f) && fs.statSync(p).mtimeMs < limit) fs.unlinkSync(p);
    }
  } catch { /* pas encore de journal */ }
}
process.on('uncaughtException', (e) => log('error', `Exception non gérée : ${e?.stack ?? e}`));
process.on('unhandledRejection', (e) => log('error', `Promesse rejetée non gérée : ${e?.stack ?? e}`));
// messages de la page (lib/gcsLog.ts)
ipcMain.handle('gcs:log', (_e, req) => {
  if (req && LOG_LEVELS.has(req.level)) writeLog(req.level, 'page', req.message);
  return true;
});
ipcMain.handle('gcs:openLogs', async () => {
  fs.mkdirSync(logsDir(), { recursive: true });
  return (await shell.openPath(logsDir())) === '';
});

// Anti-veille : tant qu'un drone envoie sa télémétrie ou qu'un vol est en cours, Windows ne doit pas
// éteindre l'écran ni mettre le portable en veille (le suivi s'arrêterait sans alerte).
// La fermeture du capot et la batterie critique restent gérées par les réglages d'alimentation de Windows.
let awakeId = null;
ipcMain.handle('gcs:keepAwake', (_e, on) => {
  if (on && awakeId === null) {
    awakeId = powerSaveBlocker.start('prevent-display-sleep');
    log('info', 'Anti-veille activé (télémétrie ou vol en cours)');
  } else if (!on && awakeId !== null) {
    powerSaveBlocker.stop(awakeId);
    awakeId = null;
    log('info', 'Anti-veille désactivé');
  }
  return awakeId !== null;
});

// ---------------------------------------------------------------------------------------------
// Trafic entre les portables GCS d'un même drone port, par le réseau local (sans internet ni serveur) :
// chaque application diffuse en UDP (broadcast) la position GPS de son drone toutes les secondes et un signe
// de vie toutes les 5 s ; les autres la reçoivent et l'ajoutent au radar. Le serveur (live_flights) reste la seconde voie.
// Contenu : code et identifiant du drone, drone port, position ; ni compte, ni nom, ni jeton.
// Windows demande une fois d'autoriser l'application sur le réseau (pare-feu, réseaux privés).
const LAN_PORT = 14650;
const LAN_MAGIC = 'uav-gcs-lan';
const LAN_INSTANCE = crypto.randomBytes(6).toString('hex');
let lanSock = null;
let lanError = null;
/** adresses de diffusion : générale + celle de chaque réseau IPv4 du poste (certains routeurs ne relaient que la seconde) */
function lanTargets() {
  const out = new Set(['255.255.255.255']);
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list ?? []) {
      if (i.family !== 'IPv4' || i.internal || !i.netmask) continue;
      const ip = i.address.split('.').map(Number), mask = i.netmask.split('.').map(Number);
      out.add(ip.map((b, k) => (b & mask[k]) | (~mask[k] & 255)).join('.'));
    }
  }
  return [...out];
}
function startLan() {
  if (lanSock) return;
  const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  sock.on('error', (e) => {
    lanError = e.message;
    log('warn', `Réseau local (trafic) : ${e.message}`);
  });
  sock.on('message', (buf, rinfo) => {
    let m;
    try { m = JSON.parse(buf.toString('utf8')); } catch { return; }
    if (!m || m.magic !== LAN_MAGIC || m.v !== 1 || m.instance === LAN_INSTANCE || typeof m.instance !== 'string') return;
    const msg = { ...m, from: rinfo.address, receivedAt: Date.now() };
    BrowserWindow.getAllWindows().forEach((w) => { if (!w.isDestroyed()) w.webContents.send('gcs:lan', msg); });
  });
  sock.bind(LAN_PORT, () => {
    try { sock.setBroadcast(true); } catch (e) { lanError = e.message; }
    log('info', `Réseau local (trafic) : écoute sur le port UDP ${LAN_PORT}, diffusion vers ${lanTargets().join(', ')}`);
  });
  lanSock = sock;
}
ipcMain.handle('gcs:lanSend', (_e, msg) => {
  if (!lanSock || !msg || typeof msg !== 'object') return false;
  const buf = Buffer.from(JSON.stringify({ ...msg, magic: LAN_MAGIC, v: 1, instance: LAN_INSTANCE, sentAt: Date.now() }));
  if (buf.length > 1400) return false;
  for (const host of lanTargets()) lanSock.send(buf, LAN_PORT, host, () => undefined);
  return true;
});
ipcMain.handle('gcs:lanInfo', () => ({ port: LAN_PORT, instance: LAN_INSTANCE, error: lanError }));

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
    // la progression de lecture change à chaque seconde : seulement les changements d'état au journal
    if (!/^Lecture du tlog .* Ko lus\)$/.test(message) || !state.lastLogged?.startsWith('lecture')) log(s === 'erreur' ? 'warn' : 'info', `Source télémétrie : ${message}`);
    state.lastLogged = s;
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
      log('info', state.udpSession ? `Flux UDP ${port} repris après ${Math.round((now - state.udpLast) / 1000)} s sans paquet` : `Flux UDP ${port} : premières trames reçues`);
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

/** pages de l'application ouvertes dans une fenêtre secondaire de l'appli GCS (même liste que GcsApp.tsx) */
const DOC_ROUTES = [/^\/vols\/[^/]+$/, /^\/vols\/[^/]+\/(crm|modifier)$/, /^\/ordres-travail\/[^/]+$/, /^\/verification$/];
const sameOrigin = (a, b) => { try { const x = new URL(a), y = new URL(b); return x.protocol === y.protocol && x.host === y.host; } catch { return false; } };
const hashRoute = (url) => { try { return new URL(url).hash.replace(/^#/, '').split('?')[0]; } catch { return ''; } };
const appWebPreferences = () => ({ preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true });

// Toutes les fenêtres : l'application GCS ne sort jamais de ses pages. Fiche du vol, CRM à signer et OT s'ouvrent
// dans une fenêtre secondaire (le cockpit garde son état) ; tout autre lien part dans le navigateur par défaut.
app.on('web-contents-created', (_e, wc) => {
  wc.setWindowOpenHandler(({ url }) => {
    if (sameOrigin(url, appUrl().url)) {
      if (DOC_ROUTES.some((re) => re.test(hashRoute(url)))) {
        return {
          action: 'allow',
          overrideBrowserWindowOptions: {
            width: 1200, height: 900, autoHideMenuBar: true, backgroundColor: '#0b1220', title: 'UAV Maintenance GCS',
            webPreferences: appWebPreferences(),
          },
        };
      }
      // autre page du site : version complète dans le navigateur
      void shell.openExternal(`${ONLINE_URL}#${hashRoute(url)}`);
      return { action: 'deny' };
    }
    if (/^https?:/.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  // jamais de navigation hors de l'application (lien collé, glisser-déposer d'une adresse…)
  // (comparée à l'origine de l'application : une fenêtre secondaire n'a pas encore d'adresse à son premier chargement)
  wc.on('will-navigate', (ev, url) => {
    if (sameOrigin(url, appUrl().url)) return;
    ev.preventDefault();
    if (/^https?:/.test(url)) void shell.openExternal(url);
  });
});

const DEV_ICON = path.join(__dirname, 'build', 'icon.png');
/** fenêtre du cockpit */
let mainWin = null;

function createWindow() {
  const win = new BrowserWindow({
    width: 1500,
    height: 950,
    title: 'UAV Maintenance GCS',
    backgroundColor: '#070b12',
    autoHideMenuBar: true,
    // installée : icône de l'exécutable ; en développement : celle du dossier build
    icon: fs.existsSync(DEV_ICON) ? DEV_ICON : undefined,
    webPreferences: appWebPreferences(),
  });
  win.loadURL(appUrl().url);
  log('info', `Fenêtre cockpit ouverte (${appUrl().url.split('#')[0]})`);
  win.on('unresponsive', () => log('warn', 'Fenêtre cockpit ne répond plus'));
  win.on('responsive', () => log('info', 'Fenêtre cockpit répond de nouveau'));
  win.on('closed', () => {
    log('info', 'Fenêtre cockpit fermée');
    stopWatch();
    // fenêtres secondaires (fiche, CRM) : fermées avec le cockpit
    BrowserWindow.getAllWindows().forEach((w) => { if (!w.isDestroyed()) w.close(); });
  });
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
// Pilotes mémorisés sur ce poste : changement de compte après l'atterrissage avec un code PIN,
// sans retaper e-mail et mot de passe. Les jetons de session sont chiffrés par Windows (safeStorage = DPAPI,
// lisibles seulement par cette session Windows) ; le PIN n'est gardé que haché (PBKDF2).
// Après MAX_PIN_FAILS codes faux, le jeton est effacé : le mot de passe redevient nécessaire.

const PIN_RE = /^\d{4,6}$/;
const MAX_PIN_FAILS = 5;
const accountsPath = () => path.join(app.getPath('userData'), 'accounts.json');
function readAccounts() {
  try { const a = JSON.parse(fs.readFileSync(accountsPath(), 'utf8')); return Array.isArray(a) ? a : []; } catch { return []; }
}
function writeAccounts(list) {
  fs.mkdirSync(path.dirname(accountsPath()), { recursive: true });
  fs.writeFileSync(accountsPath(), JSON.stringify(list, null, 2));
}
const hashPin = (pin, salt) => crypto.pbkdf2Sync(String(pin), Buffer.from(salt, 'base64'), 150000, 32, 'sha256').toString('base64');
const seal = (tokens) => safeStorage.encryptString(JSON.stringify({ access_token: tokens.access_token, refresh_token: tokens.refresh_token })).toString('base64');
const unseal = (s) => JSON.parse(safeStorage.decryptString(Buffer.from(s, 'base64')));
const publicAccount = (a) => ({
  userId: a.userId, email: a.email, name: a.name, pilotId: a.pilotId ?? null, portName: a.portName ?? null,
  hasToken: !!a.token, lastUsed: a.lastUsed ?? 0, pinLength: a.pinLength ?? null,
});
const validTokens = (t) => t && typeof t.access_token === 'string' && typeof t.refresh_token === 'string';

ipcMain.handle('gcs:accounts', () => readAccounts().map(publicAccount).sort((a, b) => b.lastUsed - a.lastUsed));
// mémorise le compte connecté (ou change son PIN) ; les jetons sont ceux de la session en cours de la page
ipcMain.handle('gcs:accountSave', (_e, req) => {
  if (!req?.userId || !validTokens(req.tokens)) throw new Error('Session invalide');
  if (!PIN_RE.test(String(req.pin ?? ''))) throw new Error('Le code doit avoir 4 à 6 chiffres');
  if (!safeStorage.isEncryptionAvailable()) throw new Error('Chiffrement Windows indisponible : compte non mémorisé');
  const list = readAccounts().filter((a) => a.userId !== req.userId);
  const salt = crypto.randomBytes(16).toString('base64');
  list.push({
    userId: req.userId, email: String(req.email ?? ''), name: String(req.name ?? req.email ?? ''), pilotId: req.pilotId ?? null,
    portName: req.portName ?? null, salt, pin: hashPin(req.pin, salt), pinLength: String(req.pin).length, fails: 0, token: seal(req.tokens), lastUsed: Date.now(),
  });
  writeAccounts(list);
  return true;
});
// jetons renouvelés par Supabase (rotation) : gardés à jour pour le prochain changement de compte
ipcMain.handle('gcs:accountTokens', (_e, req) => {
  if (!req?.userId || !validTokens(req.tokens) || !safeStorage.isEncryptionAvailable()) return false;
  const list = readAccounts();
  const a = list.find((x) => x.userId === req.userId);
  if (!a) return false;
  a.token = seal(req.tokens);
  a.lastUsed = Date.now();
  if (req.name) a.name = String(req.name);
  if (req.pilotId !== undefined) a.pilotId = req.pilotId;
  if (req.portName !== undefined) a.portName = req.portName;
  writeAccounts(list);
  return true;
});
ipcMain.handle('gcs:accountUnlock', (_e, req) => {
  const list = readAccounts();
  const a = list.find((x) => x.userId === req?.userId);
  if (!a) return { ok: false, needPassword: true, message: 'Compte inconnu sur ce poste' };
  if (!a.token) return { ok: false, needPassword: true, message: 'Saisissez le mot de passe de ce compte' };
  const given = Buffer.from(hashPin(String(req.pin ?? ''), a.salt), 'base64');
  const stored = Buffer.from(a.pin, 'base64');
  if (given.length !== stored.length || !crypto.timingSafeEqual(given, stored)) {
    a.fails = (a.fails ?? 0) + 1;
    if (a.fails >= MAX_PIN_FAILS) {
      a.token = null;
      a.fails = 0;
      writeAccounts(list);
      return { ok: false, needPassword: true, message: `${MAX_PIN_FAILS} codes faux : saisissez le mot de passe de ce compte` };
    }
    writeAccounts(list);
    const left = MAX_PIN_FAILS - a.fails;
    return { ok: false, message: `Code faux (encore ${left} essai${left > 1 ? 's' : ''})` };
  }
  try {
    const tokens = unseal(a.token);
    a.fails = 0;
    writeAccounts(list);
    return { ok: true, tokens };
  } catch {
    a.token = null;
    writeAccounts(list);
    return { ok: false, needPassword: true, message: 'Session illisible sur ce poste : saisissez le mot de passe' };
  }
});
// session refusée par le serveur (expirée, révoquée) : le mot de passe sera demandé
ipcMain.handle('gcs:accountExpire', (_e, req) => {
  const list = readAccounts();
  const a = list.find((x) => x.userId === req?.userId);
  if (a) { a.token = null; writeAccounts(list); }
  return true;
});
ipcMain.handle('gcs:accountForget', (_e, req) => {
  writeAccounts(readAccounts().filter((x) => x.userId !== req?.userId));
  return true;
});
// avant un changement de compte : les fenêtres secondaires (fiche, CRM) appartiennent à l'ancien compte
ipcMain.handle('gcs:closeOthers', (e) => {
  BrowserWindow.getAllWindows().forEach((w) => { if (w.webContents !== e.sender && !w.isDestroyed()) w.close(); });
  return true;
});
// ---------------------------------------------------------------------------------------------
// Vérification des vols du poste (0.6.6) : la page lit les tlog de Mission Planner des derniers jours et les compare
// à la base en ligne (vols jamais enregistrés, heures ou distance fausses). Lecture seule, dossier des logs uniquement.

/** tlog du dossier des logs modifiés depuis `days` jours (Mission Planner : logs\<TYPE>\<sysid>\) */
ipcMain.handle('gcs:tlogList', (_e, req) => {
  const days = Math.min(Math.max(Number(req?.days) || 7, 1), 90);
  const since = Date.now() - days * 86400e3;
  const out = [];
  const walk = (d, level) => {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { if (level < 3) walk(p, level + 1); continue; }
      if (!e.name.toLowerCase().endsWith('.tlog')) continue;
      try {
        const st = fs.statSync(p);
        if (st.mtimeMs >= since && st.size > 0) out.push({ path: p, dir: d, name: e.name, size: st.size, mtimeMs: st.mtimeMs });
      } catch { /* fichier disparu entre-temps */ }
    }
  };
  const dir = logDir();
  walk(dir, 0);
  return { dir, files: out };
});

/** morceau d'un tlog du dossier des logs ; { busy: true } si Mission Planner le tient ouvert (connexion en cours) */
ipcMain.handle('gcs:tlogRead', (_e, req) => {
  const file = path.resolve(String(req?.path ?? ''));
  const root = path.resolve(logDir());
  if (!file.toLowerCase().endsWith('.tlog') || !file.startsWith(root + path.sep)) throw new Error('Fichier hors du dossier des logs');
  const offset = Math.max(0, Number(req?.offset) || 0);
  const length = Math.min(Math.max(1, Number(req?.length) || READ_CHUNK), 8 * READ_CHUNK);
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch (err) {
    if (err && (err.code === 'EBUSY' || err.code === 'EPERM')) return { busy: true };
    throw err;
  }
  try {
    const buf = Buffer.alloc(length);
    const n = fs.readSync(fd, buf, 0, length, offset);
    return { bytes: buf.subarray(0, n) };
  } catch (err) {
    if (err && (err.code === 'EBUSY' || err.code === 'EPERM')) return { busy: true };
    throw err;
  } finally { fs.closeSync(fd); }
});

// Vérification automatique : fenêtre cachée quelques minutes après le démarrage puis toutes les 6 h.
// Le résultat est gardé par la page (stockage local) ; le cockpit n'en montre qu'un rappel discret.
/** premier passage après le démarrage ; UAV_GCS_CHECK_DELAY_MS le raccourcit (essais) */
const CHECK_FIRST_MS = Number(process.env.UAV_GCS_CHECK_DELAY_MS) || 3 * 60_000;
const CHECK_EVERY_MS = 6 * 3600_000;
const CHECK_TIMEOUT_MS = 20 * 60_000;
let checkWin = null;
function runBackgroundCheck() {
  if (checkWin && !checkWin.isDestroyed()) return;
  const base = appUrl().url.split('#')[0];
  checkWin = new BrowserWindow({ show: false, width: 1000, height: 800, title: 'Vérification des vols', webPreferences: appWebPreferences() });
  const w = checkWin;
  const timer = setTimeout(() => { if (!w.isDestroyed()) { log('warn', 'Vérification des vols : délai dépassé, arrêtée'); w.destroy(); } }, CHECK_TIMEOUT_MS);
  w.on('closed', () => { clearTimeout(timer); if (checkWin === w) checkWin = null; });
  // fenêtre cachée : sans ça Chromium ralentit ses minuteries et la lecture traînerait (processus séparé du cockpit)
  w.webContents.setBackgroundThrottling(false);
  void w.loadURL(`${base}#/verification?auto=1`);
}
ipcMain.handle('gcs:checkDone', (e) => {
  const w = BrowserWindow.fromWebContents(e.sender);
  if (w && w === checkWin) setImmediate(() => { if (!w.isDestroyed()) w.destroy(); });
  return true;
});

ipcMain.handle('gcs:openSite', (_e, route) => {
  const r = typeof route === 'string' && /^\/[\w\-/]*$/.test(route) ? route : '/';
  void shell.openExternal(`${ONLINE_URL}#${r}`);
  return true;
});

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
  autoUpdater.on('error', (e) => log('warn', `Mise à jour : ${String(e?.message ?? e).slice(0, 200)}`));
  autoUpdater.on('error', (e) => send({ state: update.state === 'prete' ? 'prete' : 'erreur', message: String(e?.message ?? e).slice(0, 200) }));
  const check = () => { autoUpdater.checkForUpdates().catch(() => undefined); };
  check();
  setInterval(check, 4 * 3600 * 1000);
}
ipcMain.handle('gcs:updateState', () => update);

// Dernière version publiée avec le site (gcs-version.json, sans installateur) : signalée dans le pied du cockpit.
let latestVersion = null;
const newer = (a, b) => {
  const pa = String(a).split('.').map(Number), pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) { if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0); }
  return false;
};
async function checkLatestVersion() {
  try {
    const res = await net.fetch(`${ONLINE_URL}gcs-version.json?t=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) return;
    const v = String((await res.json())?.version ?? '');
    if (!/^\d+\.\d+\.\d+$/.test(v) || v === latestVersion) return;
    latestVersion = v;
    if (newer(v, APP_VERSION)) log('warn', `Nouvelle version ${v} disponible (installée : ${APP_VERSION})`);
    BrowserWindow.getAllWindows().forEach((w) => { if (!w.isDestroyed()) w.webContents.send('gcs:latest', latestVersion); });
  } catch { /* hors ligne : nouvel essai plus tard */ }
}
ipcMain.handle('gcs:latestVersion', () => latestVersion);
ipcMain.handle('gcs:installUpdate', () => {
  if (update.state === 'prete' && autoUpdater) setImmediate(() => autoUpdater.quitAndInstall(false, true));
  return update.state === 'prete';
});

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => {
    const w = mainWin && !mainWin.isDestroyed() ? mainWin : BrowserWindow.getAllWindows().find((x) => x.isVisible());
    if (w) { if (w.isMinimized()) w.restore(); w.focus(); }
  });
  app.whenReady().then(() => {
    pruneLogs();
    log('info', `Démarrage UAV Maintenance GCS ${APP_VERSION}${app.isPackaged ? '' : ' (développement)'} · Windows ${os.release()} · ${os.hostname()}`);
    serveBundledSite();
    startLan();
    mainWin = createWindow();
    setupUpdates(mainWin);
    setTimeout(runBackgroundCheck, CHECK_FIRST_MS);
    setInterval(runBackgroundCheck, CHECK_EVERY_MS);
    setTimeout(checkLatestVersion, 15_000);
    setInterval(checkLatestVersion, 3 * 3600_000);
  });
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', () => log('info', 'Fermeture de l\'application'));
  // page plantée ou tuée (mémoire, pilote graphique) : à savoir après un incident
  app.on('render-process-gone', (_e, wc, d) => log('error', `Page arrêtée (${d.reason}, code ${d.exitCode}) : ${wc.getURL().split('#')[1] ?? ''}`));
  app.on('child-process-gone', (_e, d) => log('warn', `Processus ${d.type} arrêté (${d.reason})`));
}
