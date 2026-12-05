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
});
