// Pont minimal entre la page (sans accès Node) et le processus principal : window.gcs.
// Voir l'interface GcsBridge dans src/lib/tlog/source.ts.
const { contextBridge, ipcRenderer } = require('electron');

const on = (channel, cb) => {
  const handler = (_e, data) => cb(data);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
};

contextBridge.exposeInMainWorld('gcs', {
  getConfig: () => ipcRenderer.invoke('gcs:getConfig'),
  chooseLogDir: () => ipcRenderer.invoke('gcs:chooseLogDir'),
  watch: () => ipcRenderer.invoke('gcs:watch'),
  stop: () => ipcRenderer.invoke('gcs:stop'),
  onFile: (cb) => on('gcs:file', cb),
  onData: (cb) => on('gcs:data', (d) => cb(new Uint8Array(d))),
  onStatus: (cb) => on('gcs:status', cb),
  // synthèse vocale hors ligne (Piper) : WAV en octets
  ttsInfo: () => ipcRenderer.invoke('gcs:ttsInfo'),
  ttsWarm: (voice, rate) => ipcRenderer.invoke('gcs:ttsWarm', { voice, rate }),
  tts: (text, voice, rate) => ipcRenderer.invoke('gcs:tts', { text, voice, rate }).then((d) => new Uint8Array(d)),
  // mise à jour automatique de l'application
  updateState: () => ipcRenderer.invoke('gcs:updateState'),
  onUpdate: (cb) => on('gcs:update', cb),
  installUpdate: () => ipcRenderer.invoke('gcs:installUpdate'),
  // pilotes mémorisés sur ce poste (jetons chiffrés par Windows, code PIN)
  accounts: () => ipcRenderer.invoke('gcs:accounts'),
  accountSave: (req) => ipcRenderer.invoke('gcs:accountSave', req),
  accountTokens: (req) => ipcRenderer.invoke('gcs:accountTokens', req),
  accountUnlock: (userId, pin) => ipcRenderer.invoke('gcs:accountUnlock', { userId, pin }),
  accountExpire: (userId) => ipcRenderer.invoke('gcs:accountExpire', { userId }),
  accountForget: (userId) => ipcRenderer.invoke('gcs:accountForget', { userId }),
  closeOthers: () => ipcRenderer.invoke('gcs:closeOthers'),
  openSite: (route) => ipcRenderer.invoke('gcs:openSite', route),
  // journal local (un fichier par jour) et anti-veille pendant un vol (0.6.3+)
  log: (level, message) => ipcRenderer.invoke('gcs:log', { level, message }),
  openLogs: () => ipcRenderer.invoke('gcs:openLogs'),
  keepAwake: (on) => ipcRenderer.invoke('gcs:keepAwake', !!on),
  // trafic entre les portables du drone port par le réseau local (0.6.4+)
  lanSend: (msg) => ipcRenderer.invoke('gcs:lanSend', msg),
  lanInfo: () => ipcRenderer.invoke('gcs:lanInfo'),
  onLan: (cb) => on('gcs:lan', cb),
  // dernière version publiée avec le site (sans installateur)
  latestVersion: () => ipcRenderer.invoke('gcs:latestVersion'),
  onLatest: (cb) => on('gcs:latest', cb),
  // vérification des vols du poste (0.6.6+) : tlog des derniers jours, lus par morceaux
  tlogList: (days) => ipcRenderer.invoke('gcs:tlogList', { days }),
  tlogRead: (path, offset, length) => ipcRenderer.invoke('gcs:tlogRead', { path, offset, length })
    .then((r) => (r.busy ? { busy: true } : { bytes: new Uint8Array(r.bytes) })),
  checkDone: () => ipcRenderer.invoke('gcs:checkDone'),
});
