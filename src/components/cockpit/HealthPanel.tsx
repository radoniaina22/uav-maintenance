// Onglet « Santé » de Pilotage : vibrations, estimateur de navigation (EKF) et moteurs VTOL en direct,
// avec les alertes du vol. Les seuils et leur calibration sont dans lib/tlog/health.ts.
import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { supabase } from '../../lib/supabase';
import { HEALTH_LIMITS } from '../../lib/tlog/health';
import type { HealthFinding, HealthMonitor } from '../../lib/tlog/health';
import { Panel, num } from './instruments';
import type { CkLevel } from './instruments';

/** au-delà (s), une valeur est grisée : le drone ne l'envoie plus */
const OLD_S = 5;

const lvl = (v: number | null | undefined, warn: number, danger: number): CkLevel | null =>
  v == null ? null : v > danger ? 'danger' : v > warn ? 'warn' : 'ok';

/** barre horizontale graduée avec zones ambre / rouge */
function Bar({ label, value, max, warn, danger, unit, digits = 0, old, sub }: {
  label: string; value: number | null; max: number; warn?: number; danger?: number; unit?: string; digits?: number; old?: boolean; sub?: ReactNode;
}) {
  const l = warn != null && danger != null ? lvl(value, warn, danger) : null;
  const pct = (x: number) => `${Math.min(100, Math.max(0, (x / max) * 100))}%`;
  return (
    <div className={`ck-hl-bar${old ? ' is-old' : ''}`}>
      <span className="ck-hl-bar-label">{label}</span>
      <span className="ck-hl-track">
        {warn != null && <i className="ck-hl-zone is-warn" style={{ left: pct(warn), width: `calc(${pct(danger ?? max)} - ${pct(warn)})` }} />}
        {danger != null && <i className="ck-hl-zone is-danger" style={{ left: pct(danger), right: 0 }} />}
        {value != null && <b className={`ck-hl-fill is-${l ?? 'info'}`} style={{ width: pct(value) }} />}
      </span>
      <span className={`ck-hl-val${l ? ` lvl-${l}` : ''}`}>{value == null ? '—' : num(value, digits)}{unit && value != null && <small>{unit}</small>}</span>
      {sub && <span className="ck-hl-sub">{sub}</span>}
    </div>
  );
}

const signedPts = (v: number) => `${v > 0.5 ? '+' : v < -0.5 ? '−' : ''}${num(Math.abs(v))}`;

export function HealthPanel({ hm, strip, now, time, droneLabel }: {
  hm: HealthMonitor;
  strip: ReactNode;
  /** horloge des paquets (ms) */
  now: number;
  /** heure affichée d'un événement */
  time: (t: number) => string;
  droneLabel: string;
}) {
  const old = (x: { t: number } | null) => !x || (now - x.t) / 1000 > OLD_S;
  const alerts = hm.alerts;
  const kindLevel = (...k: string[]): CkLevel | null => {
    const a = alerts.filter((x) => k.includes(x.kind));
    return a.some((x) => x.level === 'danger') ? 'danger' : a.length ? 'warn' : null;
  };
  const vib = hm.vib;
  const ekf = hm.ekf;
  const ref = hm.motorReference;
  const vibLed = kindLevel('vibration', 'saturation') ?? (vib ? 'ok' : null);
  const ekfLed = kindLevel('ekf') ?? (ekf ? 'ok' : null);
  const motLed = kindLevel('bras', 'moteurs') ?? (hm.arms || hm.motors ? 'ok' : null);
  const events = [...hm.events].reverse();

  return (
    <main className="ck-hl">
      <div className="ck-tw-strip">{strip}</div>

      <Panel title="Vibrations" led={vibLed} className="ck-hl-vib">
        <div className="ck-hl-bars">
          {(['x', 'y', 'z'] as const).map((k) => (
            <Bar key={k} label={k.toUpperCase()} value={vib ? vib[k] : null} max={90} warn={HEALTH_LIMITS.vibWarn} danger={HEALTH_LIMITS.vibDanger} unit="m/s²" digits={1} old={old(vib)} />
          ))}
        </div>
        <div className="ck-hl-figs">
          <div><span>Moyenne 30 s en croisière</span><strong className={hm.vibMean != null ? `lvl-${lvl(hm.vibMean, HEALTH_LIMITS.vibWarn, HEALTH_LIMITS.vibDanger)}` : ''}>{hm.vibMean == null ? '—' : `${num(hm.vibMean, 1)} m/s²`}</strong></div>
          <div><span>Saturations accéléromètre (vol)</span><strong className={hm.clipSinceArm ? 'lvl-warn' : ''}>{hm.clipSinceArm}</strong></div>
        </div>
        <p className="ck-hl-note">Jugées en croisière établie seulement : la transition et l'arrêt des moteurs VTOL vibrent normalement (45-90 m/s²). Bon &lt; {HEALTH_LIMITS.vibWarn}, problème &gt; {HEALTH_LIMITS.vibDanger}.</p>
      </Panel>

      <Panel title="Estimateur de navigation (EKF)" led={ekfLed} className="ck-hl-ekf">
        <div className="ck-hl-bars">
          <Bar label="Vitesse" value={ekf?.velocity ?? null} max={1.2} warn={HEALTH_LIMITS.ekfWarn} danger={HEALTH_LIMITS.ekfDanger} digits={2} old={old(ekf)} />
          <Bar label="Position horiz." value={ekf?.posHoriz ?? null} max={1.2} warn={HEALTH_LIMITS.ekfWarn} danger={HEALTH_LIMITS.ekfDanger} digits={2} old={old(ekf)} />
          <Bar label="Position vert." value={ekf?.posVert ?? null} max={1.2} warn={HEALTH_LIMITS.ekfWarn} danger={HEALTH_LIMITS.ekfDanger} digits={2} old={old(ekf)} />
          <Bar label="Compas" value={ekf?.compass ?? null} max={1.2} warn={HEALTH_LIMITS.ekfWarn} danger={HEALTH_LIMITS.ekfDanger} digits={2} old={old(ekf)} />
        </div>
        <p className="ck-hl-note">Variances normalisées (0 = parfait). Failsafe EKF d'ArduPilot à {num(HEALTH_LIMITS.ekfDanger, 1)} sur deux variances. Le compas seul monte souvent à 0,5-0,7 en croisière (moteur de croisière) : pas d'alerte pour lui seul.</p>
      </Panel>

      <Panel title="Moteurs VTOL" led={motLed} className="ck-hl-mot"
        right={ref ? (ref.source === 'historique' ? `référence : ${ref.flights} vols de ${droneLabel}` : 'référence : début du stationnaire') : undefined}>
        {hm.arms ? (
          <>
            <div className="ck-hl-bars">
              <Bar label="Bras 1" value={hm.arms.a[0]} max={80} unit="A" old={old(hm.arms)} />
              <Bar label="Bras 2" value={hm.arms.a[1]} max={80} unit="A" old={old(hm.arms)} />
            </div>
            <div className="ck-hl-figs">
              <div><span>Écart entre bras (10 s, stationnaire)</span>
                <strong className={hm.armImbalance != null ? `lvl-${lvl(hm.armImbalance, HEALTH_LIMITS.armWarnPct, HEALTH_LIMITS.armDangerPct)}` : ''}>{hm.armImbalance == null ? '—' : `${num(hm.armImbalance, 1)} %`}</strong></div>
            </div>
            <p className="ck-hl-note">Vol normal : jusqu’à ~13 %. Ambre &gt; {HEALTH_LIMITS.armWarnPct} %, rouge &gt; {HEALTH_LIMITS.armDangerPct} % (au crash du MAL3 : 25-45 % une trentaine de secondes avant l'impact). Mesuré en stationnaire, après {HEALTH_LIMITS.hoverSettleS} s.</p>
          </>
        ) : hm.motors ? (
          <>
            <table className="ck-hl-esc">
              <thead><tr><th>ESC</th><th>Courant</th><th>Tours/min</th><th>Temp.</th><th>Part</th><th>vs réf.</th></tr></thead>
              <tbody>
                {hm.motors.current.map((c, i) => {
                  const d = hm.motorDelta?.[i] ?? null;
                  const l = d == null ? null : lvl(Math.abs(d), HEALTH_LIMITS.motorWarnPts, HEALTH_LIMITS.motorDangerPts);
                  return (
                    <tr key={i} className={old(hm.motors) ? 'is-old' : ''}>
                      <th>{i + 5}</th>
                      <td>{num(c, 1)} A</td>
                      <td>{num(hm.motors!.rpm[i])}</td>
                      <td>{num(hm.motors!.temp[i])} °C</td>
                      <td>{hm.motorDeviation ? `${signedPts(hm.motorDeviation[i])} %` : '—'}</td>
                      <td className={l && l !== 'ok' ? `lvl-${l}` : ''}>{d == null ? '—' : `${signedPts(d)} pts`}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <p className="ck-hl-note">« Part » = écart du moteur à la moyenne des quatre en stationnaire (20 s). Chaque drone a sa signature (MAL2.2 : ESC 5 ≈ +40 %, ESC 6 ≈ −35 %) : l'alerte porte sur l'écart à cette référence, ambre &gt; {HEALTH_LIMITS.motorWarnPts} points, rouge &gt; {HEALTH_LIMITS.motorDangerPts}.</p>
          </>
        ) : (
          <p className="ck-hl-empty">Pas de mesure par moteur dans le flux (capteurs de courant par bras ou télémétrie des ESC 5-8).</p>
        )}
      </Panel>

      <Panel title="Alertes santé du vol" led={kindLevel('vibration', 'saturation', 'ekf', 'bras', 'moteurs') ?? (vib || ekf ? 'ok' : null)} className="ck-hl-log">
        {alerts.length > 0 && (
          <ul className="ck-hl-active">
            {alerts.map((a) => <li key={a.kind} className={`is-${a.level}`}><b>{a.level === 'danger' ? 'ALERTE' : 'ATTENTION'}</b>{a.text}</li>)}
          </ul>
        )}
        {events.length ? (
          <ol className="ck-hl-events">
            {events.map((e, i) => <li key={i} className={`is-${e.level}`}><time>{time(e.t)}</time><span>{e.text}</span></li>)}
          </ol>
        ) : (
          <p className="ck-hl-empty">{vib || ekf ? 'Aucune alerte depuis l\'armement.' : 'En attente des messages VIBRATION et EKF_STATUS_REPORT.'}</p>
        )}
      </Panel>
    </main>
  );
}

/**
 * Constats de santé après le vol (bilan) : chacun propose un ordre de travail, créé d'un clic une fois le vol
 * enregistré (un seul OT par constat et par vol : work_orders.source_flight_id / source_code).
 */
export function HealthFindings({ findings, flightId, droneId, flightLabel, onOpen }: {
  findings: HealthFinding[];
  /** vol enregistré (null : pas encore) */
  flightId: string | null;
  droneId: string | null;
  flightLabel: string;
  onOpen: (workOrderId: string) => void;
}) {
  const [orders, setOrders] = useState<Record<string, { id: string; number: string | null }>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setOrders({});
    if (!flightId) return;
    let alive = true;
    void supabase.from('work_orders').select('id, number, source_code').eq('source_flight_id', flightId).then(({ data }) => {
      if (!alive || !data) return;
      setOrders(Object.fromEntries((data as { id: string; number: string | null; source_code: string }[]).map((w) => [w.source_code, { id: w.id, number: w.number }])));
    });
    return () => { alive = false; };
  }, [flightId]);
  const create = async (f: HealthFinding) => {
    if (!flightId || !droneId || !f.workOrder) return;
    setBusy(f.code);
    setError(null);
    const { data, error: e } = await supabase.from('work_orders').insert({
      drone_id: droneId, title: f.workOrder.title, kind: f.workOrder.kind, priority: f.workOrder.priority,
      description: `${f.title}. ${f.detail}
Constat du vol du ${flightLabel} (santé mesurée en vol, application GCS).`,
      source_flight_id: flightId, source_code: f.code,
    }).select('id, number').single();
    setBusy(null);
    if (e) { setError(/duplicate|unique/i.test(e.message) ? 'Un OT existe déjà pour ce constat.' : e.message); return; }
    const w = data as { id: string; number: string | null };
    setOrders((o) => ({ ...o, [f.code]: w }));
  };
  return (
    <section className="ck-hf" aria-label="Santé du drone">
      <h4>Santé du drone</h4>
      {findings.length === 0 ? (
        <p className="ck-hf-ok">✓ Aucun constat : vibrations, estimateur de navigation et moteurs VTOL normaux.</p>
      ) : (
        <ul>
          {findings.map((f) => {
            const wo = orders[f.code];
            return (
              <li key={f.code} className={`is-${f.level}`}>
                <div><strong>{f.title}</strong><span>{f.detail}</span></div>
                {f.workOrder && (wo ? (
                  <button type="button" className="ck-btn" onClick={() => onOpen(wo.id)}>{wo.number ?? 'OT'} ↗</button>
                ) : (
                  <button type="button" className="ck-btn" disabled={!flightId || busy !== null} title={flightId ? f.workOrder.title : "Enregistrez d'abord le vol"}
                    onClick={() => void create(f)}>{busy === f.code ? 'Création…' : "Créer l'OT"}</button>
                ))}
              </li>
            );
          })}
        </ul>
      )}
      {findings.some((f) => f.workOrder) && !flightId && <p className="ck-dim">Les ordres de travail proposés se créent une fois le vol enregistré.</p>}
      {error && <p className="ck-prep-missing" role="alert">▲ {error}</p>}
    </section>
  );
}
