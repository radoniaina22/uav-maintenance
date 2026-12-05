// Annonces vocales de la page Pilotage.
// Voix neuronale hors ligne Piper dans l'application Windows GCS (window.gcs.tts : aucun compte, aucun réseau) ;
// dans un navigateur (rejeu) ou si Piper manque : meilleure voix française du navigateur.
// Les phrases déjà synthétisées restent en mémoire : une alerte répétée est rejouée sans recalcul.
import { useEffect, useState } from 'react';
import { gcsBridge } from './tlog/source';

/** voix Piper livrées avec l'appli Windows (même liste que PIPER_VOICES dans desktop/main.cjs) */
export const PIPER_VOICES = [
  { id: 'siwis', label: 'Siwis (femme)' },
  { id: 'tom', label: 'Tom (homme)' },
] as const;

export interface VoiceSettings { on: boolean; voice: string; rate: number }
const KEY = 'uav.pilotage.voice';
const DEFAULTS: VoiceSettings = { on: true, voice: PIPER_VOICES[0].id, rate: 1.05 };

function load(): VoiceSettings {
  try {
    const v = { ...DEFAULTS, ...JSON.parse(localStorage.getItem(KEY) ?? '{}') } as VoiceSettings;
    return PIPER_VOICES.some((x) => x.id === v.voice) ? v : { ...v, voice: DEFAULTS.voice };
  } catch { return { ...DEFAULTS }; }
}
let settings = load();
const listeners = new Set<() => void>();
export function setVoiceSettings(patch: Partial<VoiceSettings>) {
  settings = { ...settings, ...patch };
  try { localStorage.setItem(KEY, JSON.stringify(settings)); } catch { /* sans stockage */ }
  if (!settings.on) stopSpeaking();
  listeners.forEach((l) => l());
}
export function useVoiceSettings(): VoiceSettings {
  const [, set] = useState(0);
  useEffect(() => { const l = () => set((n) => n + 1); listeners.add(l); return () => { listeners.delete(l); }; }, []);
  return settings;
}

/** voix Piper disponibles sur ce poste (null tant que l'appli n'a pas répondu, [] dans un navigateur) ; la voix choisie est préchargée */
export function usePiperVoices(): string[] | null {
  const [voices, setVoices] = useState<string[] | null>(null);
  const s = useVoiceSettings();
  useEffect(() => {
    const b = gcsBridge();
    if (!b?.ttsInfo) { setVoices([]); return; }
    b.ttsInfo().then((i) => setVoices(i.available ? i.voices : [])).catch(() => setVoices([]));
  }, []);
  useEffect(() => {
    if (s.on && voices?.length) void gcsBridge()?.ttsWarm?.(s.voice, s.rate).catch(() => undefined);
  }, [s.on, s.voice, s.rate, voices]);
  return voices;
}

/** moteur utilisé pour la dernière annonce : 'piper' = voix neuronale hors ligne, 'navigateur' = repli */
let engine: 'piper' | 'navigateur' | null = null;
let piperDownUntil = 0;
export const voiceEngine = () => engine;

// ---- voix du navigateur (repli) : « Natural » d'Edge, « Google » de Chrome, sinon voix locale ----
const synth = typeof window !== 'undefined' && 'speechSynthesis' in window ? window.speechSynthesis : null;
const score = (v: SpeechSynthesisVoice) => (/natural/i.test(v.name) ? 100 : 0) + (/google/i.test(v.name) ? 40 : 0) + (/online/i.test(v.name) ? 30 : 0)
  + (/fr[-_]FR/i.test(v.lang) ? 10 : 0) + (/denise|vivienne|henri|remy|julie|paul/i.test(v.name) ? 5 : 0);
function browserSay(text: string): Promise<void> {
  return new Promise((resolve) => {
    if (!synth) { resolve(); return; }
    const v = synth.getVoices().filter((x) => /^fr\b|^fr[-_]/i.test(x.lang)).sort((a, b) => score(b) - score(a))[0];
    const u = new SpeechSynthesisUtterance(text);
    if (v) { u.voice = v; u.lang = v.lang; } else u.lang = 'fr-FR';
    u.rate = settings.rate;
    u.onend = () => resolve();
    u.onerror = () => resolve();
    synth.speak(u);
  });
}

// ---- voix Piper (appli Windows) ----
const cache = new Map<string, string>();
async function piperUrl(text: string): Promise<string> {
  const b = gcsBridge();
  if (!b?.tts) throw new Error('Piper indisponible');
  const key = `${settings.voice}|${settings.rate}|${text}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const wav = await b.tts(text, settings.voice, settings.rate);
  const url = URL.createObjectURL(new Blob([wav as BlobPart], { type: 'audio/wav' }));
  if (cache.size > 80) { const [k, u] = cache.entries().next().value!; URL.revokeObjectURL(u); cache.delete(k); }
  cache.set(key, url);
  return url;
}

let audio: HTMLAudioElement | null = null;
function play(url: string): Promise<void> {
  return new Promise((resolve, reject) => {
    audio = new Audio(url);
    audio.onended = () => resolve();
    audio.onerror = () => reject(new Error('lecture audio impossible'));
    audio.play().catch(reject);
  });
}

/** petit signal sonore avant une alerte rouge (deux bips) */
function chime(): Promise<void> {
  try {
    const ctx = new AudioContext();
    [0, 0.22].forEach((t) => {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.frequency.value = 880;
      g.gain.setValueAtTime(0.0001, ctx.currentTime + t);
      g.gain.exponentialRampToValueAtTime(0.25, ctx.currentTime + t + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + t + 0.16);
      o.connect(g).connect(ctx.destination);
      o.start(ctx.currentTime + t);
      o.stop(ctx.currentTime + t + 0.18);
    });
    return new Promise((r) => setTimeout(() => { void ctx.close(); r(); }, 500));
  } catch { return Promise.resolve(); }
}

// ---- file d'attente : une annonce à la fois, les urgentes passent devant ----
const queue: { text: string; urgent: boolean }[] = [];
let busy = false;
let speakingListener: ((on: boolean) => void) | null = null;
export const onSpeaking = (fn: ((on: boolean) => void) | null) => { speakingListener = fn; };

async function pump() {
  if (busy) return;
  const next = queue.shift();
  if (!next) return;
  busy = true;
  speakingListener?.(true);
  try {
    if (next.urgent) await chime();
    let done = false;
    if (gcsBridge()?.tts && Date.now() > piperDownUntil) {
      try {
        await play(await piperUrl(next.text));
        engine = 'piper';
        done = true;
      } catch {
        // Piper absent ou en erreur : voix du navigateur pendant 2 min avant de réessayer
        piperDownUntil = Date.now() + 120000;
      }
    }
    if (!done) { engine = 'navigateur'; await browserSay(next.text); }
  } finally {
    busy = false;
    speakingListener?.(false);
    void pump();
  }
}

export function speak(text: string, urgent = false) {
  if (!settings.on || !text) return;
  if (urgent) queue.unshift({ text, urgent }); else queue.push({ text, urgent });
  if (queue.length > 4) queue.length = 4;
  void pump();
}

export function stopSpeaking() {
  queue.length = 0;
  audio?.pause();
  synth?.cancel();
}
