// Sources de paquets tlog pour la page Pilotage :
//  - en direct : l'application Windows (Electron, dossier desktop/) surveille le dossier des logs de Mission Planner
//    et envoie les octets ajoutés au tlog en cours via window.gcs ;
//  - rejeu : un ou plusieurs tlogs choisis dans le navigateur, rejoués à vitesse réglable (essais, formation).
import { TlogReader } from './mavlink.ts';
import type { TlogPacket } from './mavlink.ts';

/** Pont exposé par le preload Electron (desktop/preload.cjs). Absent dans un navigateur. */
export interface GcsBridge {
  getConfig(): Promise<{ logDir: string | null; defaultLogDir: string; udpPort?: number; version: string }>;
  chooseLogDir(): Promise<string | null>;
  /** commence la surveillance ; à l'appel, le tlog le plus récent est relu s'il a été modifié il y a moins de 10 min */
  watch(): Promise<void>;
  stop(): Promise<void>;
  /** nouveau fichier suivi (début de lecture) */
  onFile(cb: (f: { name: string; path: string; size: number }) => void): () => void;
  /** octets ajoutés au fichier suivi */
  onData(cb: (bytes: Uint8Array) => void): () => void;
  /** état de la surveillance (dossier absent, en attente d'un tlog…) */
  onStatus(cb: (s: { state: 'attente' | 'lecture' | 'erreur'; message: string }) => void): () => void;
  /** synthèse vocale hors ligne (Piper) : voix installées, et WAV d'une phrase (absent dans les anciennes versions de l'appli) */
  ttsInfo?(): Promise<{ available: boolean; voices: string[] }>;
  ttsWarm?(voice: string, rate: number): Promise<boolean>;
  tts?(text: string, voice: string, rate: number): Promise<Uint8Array>;
  /** mise à jour automatique (versions 0.2+) : téléchargée en arrière-plan, installée à la fermeture */
  updateState?(): Promise<GcsUpdate>;
  onUpdate?(cb: (u: GcsUpdate) => void): () => void;
  installUpdate?(): Promise<boolean>;
  /** pilotes mémorisés sur ce poste (versions 0.6+) : voir src/lib/gcs.ts */
  accounts?(): Promise<GcsAccount[]>;
  accountSave?(req: { userId: string; email: string; name: string; pilotId: string | null; portName: string | null; pin: string; tokens: GcsTokens }): Promise<boolean>;
  accountTokens?(req: { userId: string; tokens: GcsTokens; name?: string; pilotId?: string | null; portName?: string | null }): Promise<boolean>;
  accountUnlock?(userId: string, pin: string): Promise<{ ok: true; tokens: GcsTokens } | { ok: false; message: string; needPassword?: boolean }>;
  accountExpire?(userId: string): Promise<boolean>;
  accountForget?(userId: string): Promise<boolean>;
  /** ferme les autres fenêtres de l'application (fiche, CRM) */
  closeOthers?(): Promise<boolean>;
  /** ouvre une page du site en ligne dans le navigateur par défaut */
  openSite?(route: string): Promise<boolean>;
  /** journal local du poste, un fichier par jour (versions 0.6.3+) */
  log?(level: 'info' | 'warn' | 'error', message: string): Promise<boolean>;
  /** ouvre le dossier des journaux dans l'Explorateur */
  openLogs?(): Promise<boolean>;
  /** empêche la mise en veille de l'écran et du portable (télémétrie reçue ou vol en cours) */
  keepAwake?(on: boolean): Promise<boolean>;
  /** trafic par le réseau local (versions 0.6.4+) : voir src/lib/lanTraffic.ts */
  lanSend?(msg: Record<string, unknown>): Promise<boolean>;
  lanInfo?(): Promise<{ port: number; instance: string; error: string | null }>;
  /** dernière version de l'application publiée avec le site (null = pas encore lue) */
  latestVersion?(): Promise<string | null>;
  onLatest?(cb: (version: string) => void): () => void;
  onLan?(cb: (msg: Record<string, unknown> & { instance: string; from: string; receivedAt: number; sentAt: number }) => void): () => void;
  /** vérification des vols du poste (versions 0.6.6+) : tlog du dossier des logs modifiés depuis `days` jours */
  tlogList?(days: number): Promise<{ dir: string; files: TlogFileInfo[] }>;
  /** morceau d'un tlog ; busy = fichier tenu par Mission Planner (connexion en cours) */
  tlogRead?(path: string, offset: number, length: number): Promise<{ bytes: Uint8Array } | { busy: true }>;
  /** fin de la vérification automatique (fenêtre cachée) */
  checkDone?(): Promise<boolean>;
}

export interface TlogFileInfo { path: string; dir: string; name: string; size: number; mtimeMs: number }

export interface GcsTokens { access_token: string; refresh_token: string }
export interface GcsAccount { userId: string; email: string; name: string; pilotId: string | null; portName: string | null; hasToken: boolean; lastUsed: number; pinLength: number | null }

export interface GcsUpdate { state: 'aucune' | 'telechargement' | 'prete' | 'erreur'; version: string | null; message: string | null }

declare global {
  interface Window {
    gcs?: GcsBridge;
  }
}

export const gcsBridge = (): GcsBridge | null => (typeof window !== 'undefined' && window.gcs ? window.gcs : null);

export interface PacketSink {
  /** début d'un fichier : le lecteur MAVLink repart de zéro, le suivi de vol continue */
  file(name: string): void;
  packet(p: TlogPacket): void;
}

/** Suivi en direct via l'application Windows */
export function startLive(bridge: GcsBridge, sink: PacketSink, onStatus: (s: { state: string; message: string }) => void) {
  let reader = new TlogReader();
  const offs = [
    bridge.onFile((f) => {
      reader = new TlogReader();
      sink.file(f.name);
    }),
    bridge.onData((bytes) => {
      for (const p of reader.push(bytes)) sink.packet(p);
    }),
    bridge.onStatus(onStatus),
  ];
  void bridge.watch();
  return () => {
    offs.forEach((off) => off());
    void bridge.stop();
  };
}

const CHUNK = 256 * 1024;

/** Rejeu de fichiers tlog à vitesse réglable (Infinity = le plus vite possible) */
export class ReplaySource {
  speed = 10;
  playing = false;
  done = false;
  /** heure simulée (ms, horloge du tlog) */
  simTime: number | null = null;
  readonly totalBytes: number;
  readBytes = 0;

  private files: File[];
  private sink: PacketSink;
  private fileIdx = -1;
  private buf: Uint8Array | null = null;
  private offset = 0;
  private reader = new TlogReader();
  private queue: TlogPacket[] = [];
  private head = 0;
  private timer = 0;
  private loading = false;
  private onChange: () => void;

  constructor(files: File[], sink: PacketSink, onChange: () => void) {
    this.files = [...files].sort((a, b) => a.name.localeCompare(b.name));
    this.totalBytes = this.files.reduce((s, f) => s + f.size, 0);
    this.sink = sink;
    this.onChange = onChange;
  }

  get progress() {
    return this.totalBytes ? this.readBytes / this.totalBytes : 0;
  }

  play() {
    if (this.done) return;
    this.playing = true;
    clearInterval(this.timer);
    this.timer = window.setInterval(() => void this.tick(100), 100);
    this.onChange();
  }

  pause() {
    this.playing = false;
    clearInterval(this.timer);
    this.onChange();
  }

  stop() {
    this.pause();
    this.done = true;
  }

  /** charge le fichier suivant ; faux s'il n'y en a plus */
  private async nextFile(): Promise<boolean> {
    if (this.buf) this.readBytes += this.buf.length - this.offset;
    this.fileIdx++;
    if (this.fileIdx >= this.files.length) {
      this.buf = null;
      return false;
    }
    const f = this.files[this.fileIdx];
    this.buf = new Uint8Array(await f.arrayBuffer());
    this.offset = 0;
    this.reader = new TlogReader();
    this.sink.file(f.name);
    return true;
  }

  /** remplit la file d'attente de paquets ; faux en fin de données */
  private async fill(): Promise<boolean> {
    while (this.queue.length - this.head < 2000) {
      if (!this.buf || this.offset >= this.buf.length) {
        if (!(await this.nextFile())) return this.queue.length > this.head;
        continue;
      }
      const end = Math.min(this.buf.length, this.offset + CHUNK);
      for (const p of this.reader.push(this.buf.subarray(this.offset, end))) this.queue.push(p);
      this.readBytes += end - this.offset;
      this.offset = end;
    }
    return true;
  }

  private async tick(stepMs: number) {
    if (this.loading || !this.playing) return;
    this.loading = true;
    try {
      const budget = this.speed === Infinity ? 40000 : Number.MAX_SAFE_INTEGER;
      let n = 0;
      /** heure simulée à atteindre à la fin de ce pas (fixée une fois par pas) */
      let limit: number | null = this.simTime === null ? null : this.simTime + stepMs * this.speed;
      for (;;) {
        if (this.head >= this.queue.length) {
          this.queue = [];
          this.head = 0;
          if (!(await this.fill())) {
            this.done = true;
            this.pause();
            return;
          }
        }
        const p = this.queue[this.head];
        if (this.simTime === null) this.simTime = p.time;
        if (this.speed !== Infinity) {
          if (limit === null) limit = this.simTime + stepMs * this.speed;
          // temps mort (drone éteint, changement de fichier) : on saute directement au paquet suivant
          if (p.time - limit > 30000) limit = p.time;
          else if (p.time > limit) {
            this.simTime = limit;
            break;
          }
        } else if (n >= budget) break;
        this.sink.packet(p);
        this.simTime = Math.max(this.simTime, p.time);
        this.head++;
        n++;
      }
    } finally {
      this.loading = false;
      this.onChange();
    }
  }
}
