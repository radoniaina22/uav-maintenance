// Perte de liaison en vol : dernière position connue du drone, en grand, pour l'équipe de récupération
// (coordonnées à copier, QR code « geo: » à scanner avec un téléphone), et position estimée d'après le plan.
import { useState } from 'react';
import { QrCode } from '../QrCode';
import { num } from './instruments';

export interface KnownPosition {
  lat: number;
  lon: number;
  /** altitude relative au décollage (m) */
  relAlt: number | null;
  heading: number | null;
  /** vitesse sol (m/s) */
  speed: number | null;
  phase: string | null;
  /** heure de la dernière donnée reçue (ms) */
  at: number;
}

const MG_OFFSET_MS = 3 * 3600e3;
const hms = (t: number) => new Date(t + MG_OFFSET_MS).toISOString().slice(11, 19);
const dec = (v: number) => v.toFixed(5);
/** degrés minutes secondes, comme sur une carte papier ou un GPS de poche */
function dms(v: number, pos: string, neg: string) {
  const a = Math.abs(v);
  const d = Math.floor(a), mf = (a - d) * 60, m = Math.floor(mf), s = (mf - m) * 60;
  return `${d}°${String(m).padStart(2, '0')}'${s.toFixed(1).padStart(4, '0')}"${v < 0 ? neg : pos}`;
}
const dmsPair = (lat: number, lon: number) => `${dms(lat, 'N', 'S')} ${dms(lon, 'E', 'W')}`;
const chrono = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

export function LastPosition({ drone, last, estimated, lostS }: {
  drone: string;
  last: KnownPosition;
  /** position probable maintenant, d'après le plan WindPath (pas mesurée) */
  estimated: { lat: number; lon: number; nextName: string | null } | null;
  lostS: number;
}) {
  const [open, setOpen] = useState(true);
  const [copied, setCopied] = useState(false);
  const text = [
    `UAV ${drone} – dernière position connue à ${hms(last.at)} (heure de Madagascar) : ${dec(last.lat)}, ${dec(last.lon)} (${dmsPair(last.lat, last.lon)})`,
    [last.relAlt != null ? `altitude ${Math.round(last.relAlt)} m sol` : null, last.heading != null ? `cap ${Math.round(last.heading)}°` : null,
      last.speed != null ? `${num(last.speed, 0)} m/s` : null, last.phase].filter(Boolean).join(', '),
    estimated ? `Position estimée d'après le plan à ${hms(Date.now())} : ${dec(estimated.lat)}, ${dec(estimated.lon)}` : null,
  ].filter(Boolean).join('. ') + '.';
  const copy = async () => {
    try { await navigator.clipboard.writeText(text); setCopied(true); window.setTimeout(() => setCopied(false), 2500); } catch { /* presse-papiers refusé */ }
  };

  if (!open) {
    return (
      <button type="button" className="ck-lastpos-chip" onClick={() => setOpen(true)} title="Afficher la dernière position connue du drone">
        ▲ Dernière position {dec(last.lat)}, {dec(last.lon)}
      </button>
    );
  }
  return (
    <section className="ck-lastpos" role="alert" aria-label="Dernière position connue du drone">
      <header>
        <b>Dernière position connue · {drone}</b>
        <span>liaison perdue depuis {chrono(lostS)}</span>
        <button type="button" className="ck-btn" onClick={() => setOpen(false)} aria-label="Réduire">—</button>
      </header>
      <div className="ck-lastpos-body">
        <div>
          <div className="ck-lastpos-coord">{dec(last.lat)}, {dec(last.lon)}</div>
          <div className="ck-lastpos-dms">{dmsPair(last.lat, last.lon)}</div>
          <dl>
            <div><dt>Heure</dt><dd>{hms(last.at)}</dd></div>
            <div><dt>Altitude</dt><dd>{last.relAlt != null ? `${Math.round(last.relAlt)} m sol` : '—'}</dd></div>
            <div><dt>Cap</dt><dd>{last.heading != null ? `${Math.round(last.heading)}°` : '—'}</dd></div>
            <div><dt>Vitesse</dt><dd>{last.speed != null ? `${num(last.speed, 0)} m/s` : '—'}</dd></div>
            {last.phase && <div><dt>Phase</dt><dd>{last.phase}</dd></div>}
          </dl>
          {estimated && (
            <p className="ck-lastpos-est">
              Estimée maintenant d'après le plan (pas mesurée) : <b>{dec(estimated.lat)}, {dec(estimated.lon)}</b>
              {estimated.nextName ? ` · vers ${estimated.nextName}` : ''}
            </p>
          )}
          <button type="button" className="ck-btn is-accent" onClick={copy}>{copied ? '✓ Copié' : 'Copier pour l\'équipe'}</button>
        </div>
        <figure>
          <QrCode value={`geo:${dec(last.lat)},${dec(last.lon)}`} size={132} title="QR code de la dernière position (ouvre la carte du téléphone)" />
          <figcaption>Scanner : ouvre la carte du téléphone</figcaption>
        </figure>
      </div>
    </section>
  );
}
