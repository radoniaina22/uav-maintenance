// Fenêtre « Vérification des vols de ce poste » (application GCS, 0.6.6) : séparée du cockpit.
// Les tlog de Mission Planner des derniers jours sont relus et comparés à la base : vol jamais enregistré
// (à enregistrer ici, avec la préparation habituelle), vol enregistré avec d'autres heures / distance / tension
// (à corriger par un administrateur), vol en attente d'envoi. Ouverte depuis le menu du compte ou le rappel du cockpit ;
// aussi lancée cachée par l'application quelques minutes après le démarrage puis toutes les 6 h (?auto=1).
import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { useApp } from '../lib/app';
import { analyzeTlogs, asSummary, compareWithDb, ignoredKeys, setIgnored, storeResult } from '../lib/flightCheck';
import type { Analysis, CheckRow, Progress } from '../lib/flightCheck';
import { flushQueue } from '../lib/gcsFlights';
import { gcsLog } from '../lib/gcsLog';
import { gcsBridge } from '../lib/tlog/source';
import { flightWarnings, toFlightFields } from '../lib/tlog/flightFields';
import { defaultPrep, loadPrepRefs, PrepForm, saveTlogFlight } from '../components/cockpit/FlightPrep';
import type { Prep, PrepRefs } from '../components/cockpit/FlightPrep';
import '../components/cockpit/cockpit.css';

const PERIODS = [7, 30, 90];
const STATUS: Record<CheckRow['status'], { label: string; cls: string }> = {
  manquant: { label: 'Non enregistré', cls: 'is-danger' },
  ecart: { label: 'Valeurs différentes', cls: 'is-warn' },
  attente: { label: "En attente d'envoi", cls: 'is-warn' },
  inconnu: { label: 'Drone non reconnu', cls: 'is-dim' },
  ok: { label: 'Enregistré', cls: 'is-ok' },
};
const ORDER: CheckRow['status'][] = ['manquant', 'ecart', 'attente', 'inconnu', 'ok'];

const dmy = (iso: string) => iso.split('-').reverse().join('/');
const hm = (t: string | null) => (t ? t.slice(0, 5) : '—');
const fr = (x: number | null | undefined, d = 1) => (x == null ? '—' : x.toFixed(d).replace('.', ','));
const openFlight = (id: string) => { window.open(`#/vols/${id}`); };

type Phase = { s: 'lecture'; p: Progress | null } | { s: 'comparaison' } | { s: 'fini' } | { s: 'erreur'; message: string };

export default function FlightCheck() {
  const auto = new URLSearchParams(useLocation().search).get('auto') === '1';
  const { myPort } = useApp();
  const portId = myPort?.id ?? null;
  const [days, setDays] = useState(7);
  const [phase, setPhase] = useState<Phase>({ s: 'lecture', p: null });
  const [analysis, setAnalysis] = useState<Analysis | null>(null);
  const [rows, setRows] = useState<CheckRow[]>([]);
  const [ignored, setIgnoredState] = useState(() => ignoredKeys());
  const [showOk, setShowOk] = useState(false);
  const [openKey, setOpenKey] = useState<string | null>(null);
  const running = useRef(false);

  useEffect(() => { document.title = 'Vérification des vols · UAV Maintenance GCS'; }, []);

  const run = useCallback(async (d: number) => {
    if (running.current) return;
    running.current = true;
    setPhase({ s: 'lecture', p: null });
    setOpenKey(null);
    let last = 0;
    try {
      const a = await analyzeTlogs(d, (p) => {
        const now = Date.now();
        if (now - last > 250 || p.done >= p.total) { last = now; setPhase({ s: 'lecture', p }); }
      });
      setAnalysis(a);
      setPhase({ s: 'comparaison' });
      const r = await compareWithDb(a, portId);
      setRows(r);
      const res = storeResult(r, d);
      setPhase({ s: 'fini' });
      gcsLog(res.pending ? 'warn' : 'info', `Vérification des vols (${d} j, ${a.files.length} tlog${auto ? ', automatique' : ''}) : ${r.length} vol(s) lus, ${res.missing} non enregistré(s), ${res.mismatched} écart(s)${a.busy.length ? `, ${a.busy.length} fichier(s) tenu(s) par Mission Planner` : ''}`);
    } catch (e) {
      const message = (e as Error).message;
      setPhase({ s: 'erreur', message });
      gcsLog('warn', `Vérification des vols impossible : ${message}`);
    } finally {
      running.current = false;
      if (auto) void gcsBridge()?.checkDone?.();
    }
  }, [auto, portId]);

  useEffect(() => { void run(days); }, [days, run]);

  const update = (key: string, patch: Partial<CheckRow>) => {
    setRows((prev) => {
      const next = prev.map((r) => (r.key === key ? { ...r, ...patch } : r));
      storeResult(next, days);
      return next;
    });
  };
  const toggleIgnore = (key: string, on: boolean) => {
    setIgnored(key, on);
    const s = ignoredKeys();
    setIgnoredState(s);
    storeResult(rows, days);
  };

  const visible = rows.filter((r) => showOk || r.status !== 'ok' || openKey === r.key)
    .sort((a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status));
  const count = (s: CheckRow['status']) => rows.filter((r) => r.status === s && (s === 'ok' || !ignored.has(r.key))).length;
  const pending = count('manquant') + count('ecart');
  const busy = phase.s === 'lecture' || phase.s === 'comparaison';

  return (
    <div className="ck ck-check">
      <header className="ck-check-bar">
        <img src="./gcs-icon.svg" alt="" width={30} height={30} />
        <div className="ck-check-title">
          <b>Vérification des vols de ce poste</b>
          <small>Tlog de Mission Planner comparés aux vols enregistrés{analysis ? ` · ${analysis.dir}` : ''}</small>
        </div>
        <label className="ck-check-period">
          <span>Période</span>
          <select className="ck-select" value={days} disabled={busy} onChange={(e) => setDays(Number(e.target.value))}>
            {PERIODS.map((d) => <option key={d} value={d}>{d} derniers jours</option>)}
          </select>
        </label>
        <button type="button" className="ck-btn" disabled={busy} onClick={() => void run(days)}>Relancer</button>
        <button type="button" className="ck-btn" onClick={() => window.close()}>Fermer la fenêtre</button>
      </header>

      <main className="ck-check-body">
        {phase.s === 'lecture' && (
          <section className="ck-panel ck-check-state">
            <b>Lecture des tlog…</b>
            {phase.p && phase.p.total > 0 ? (
              <>
                <span className="ck-progress is-wide"><i style={{ width: `${Math.round((phase.p.done / phase.p.total) * 100)}%` }} /></span>
                <small className="ck-dim">{Math.round((phase.p.done / phase.p.total) * 100)} %{phase.p.file ? ` · ${phase.p.file}` : ''} · la première lecture prend quelques minutes, les suivantes ne relisent que les nouveaux fichiers</small>
              </>
            ) : <small className="ck-dim">Recherche des fichiers…</small>}
          </section>
        )}
        {phase.s === 'comparaison' && <section className="ck-panel ck-check-state"><b>Comparaison avec les vols enregistrés…</b></section>}
        {phase.s === 'erreur' && (
          <section className="ck-panel is-led-warn ck-check-state">
            <b>Vérification impossible</b>
            <span>{phase.message}</span>
            <small className="ck-dim">Sans connexion au serveur, la comparaison attend le retour du réseau : relancez ensuite.</small>
          </section>
        )}

        {phase.s === 'fini' && analysis && (
          <>
            <section className={`ck-panel ck-check-summary ${pending ? 'is-led-danger' : 'is-led-ok'}`}>
              <div className="ck-check-counts">
                <span className={count('manquant') ? 'is-danger' : ''}><b>{count('manquant')}</b> non enregistré{count('manquant') > 1 ? 's' : ''}</span>
                <span className={count('ecart') ? 'is-warn' : ''}><b>{count('ecart')}</b> avec des valeurs différentes</span>
                {count('attente') > 0 && <span className="is-warn"><b>{count('attente')}</b> en attente d'envoi</span>}
                {count('inconnu') > 0 && <span><b>{count('inconnu')}</b> drone non reconnu</span>}
                <span className="is-ok"><b>{count('ok')}</b> correct{count('ok') > 1 ? 's' : ''}</span>
              </div>
              <small className="ck-dim">
                {analysis.files.length} tlog lu{analysis.files.length > 1 ? 's' : ''} sur {days} jours · armements au sol ignorés
                {analysis.busy.length > 0 && ` · en cours d'écriture par Mission Planner (lu après la déconnexion) : ${analysis.busy.join(', ')}`}
              </small>
              {analysis.errors.map((e) => <small key={e} className="is-warn">▲ {e}</small>)}
              <label className="ck-check-showok">
                <input type="checkbox" checked={showOk} onChange={(e) => setShowOk(e.target.checked)} /> Afficher aussi les vols corrects
              </label>
            </section>

            {rows.length === 0 && <p className="ck-dim ck-check-empty">Aucun vol dans les tlog de cette période.</p>}
            {rows.length > 0 && visible.length === 0 && <p className="ck-dim ck-check-empty">✓ Tous les vols des tlog sont enregistrés avec les mêmes valeurs.</p>}

            <ul className="ck-check-list">
              {visible.map((r) => (
                <CheckItem key={r.key} row={r} ignored={ignored.has(r.key)} open={openKey === r.key}
                  onOpen={(o) => setOpenKey(o ? r.key : null)} onIgnore={(on) => toggleIgnore(r.key, on)}
                  onSaved={(patch) => update(r.key, patch)} />
              ))}
            </ul>
          </>
        )}
      </main>
    </div>
  );
}

function CheckItem({ row, ignored, open, onOpen, onIgnore, onSaved }: {
  row: CheckRow; ignored: boolean; open: boolean;
  onOpen: (open: boolean) => void; onIgnore: (on: boolean) => void; onSaved: (patch: Partial<CheckRow>) => void;
}) {
  const f = row.f;
  const ff = toFlightFields(asSummary(f));
  const st = STATUS[row.status];
  const [sending, setSending] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const resend = async () => {
    setSending(true);
    const r = await flushQueue();
    setSending(false);
    if (r.sent) onSaved({ status: 'ok' });
    else setMsg(r.errors[0] ?? 'Toujours pas de connexion au serveur : réessayez plus tard.');
  };
  return (
    <li className={`ck-panel ck-check-item ${ignored ? 'is-ignored' : ''}`}>
      <div className="ck-check-row">
        <span className={`ck-check-status ${ignored ? 'is-dim' : st.cls}`}>{ignored ? 'Masqué' : st.label}</span>
        <b className="ck-check-when">{row.drone?.code ?? `sysid ${f.vehicle.sysid}`} · {dmy(ff.flight_date)} · {hm(ff.takeoff_time)} → {hm(ff.landing_time)}</b>
        <span className="ck-dim">{fr(ff.distance_km)} km · {fr(ff.voltage_start_v, 2)} V au départ{ff.consumption_mah != null ? ` · ${ff.consumption_mah.toLocaleString('fr-FR')} mAh` : ''}</span>
        <span className="ck-dim ck-check-file" title="Fichier tlog">{row.file}</span>
        <span className="ck-check-actions">
          {row.db && <button type="button" className="ck-btn" onClick={() => openFlight(row.db!.id)}>Ouvrir la fiche</button>}
          {row.status === 'manquant' && !ignored && !open && <button type="button" className="ck-btn is-accent" onClick={() => onOpen(true)}>Enregistrer ce vol…</button>}
          {row.status === 'attente' && <button type="button" className="ck-btn" disabled={sending} onClick={() => void resend()}>{sending ? 'Envoi…' : 'Envoyer maintenant'}</button>}
          {(row.status === 'manquant' || row.status === 'ecart') && (
            <button type="button" className="ck-btn" onClick={() => onIgnore(!ignored)}
              title={ignored ? 'Compter de nouveau ce vol dans le rappel du cockpit' : 'Ne plus le signaler sur ce poste (écart connu, vol de test…)'}>
              {ignored ? 'Ne plus masquer' : 'Masquer'}
            </button>
          )}
        </span>
      </div>
      {row.status === 'ecart' && !ignored && (
        <div className="ck-check-detail">
          <ul>{row.diffs.map((d) => <li key={d}>{d}</li>)}</ul>
          <small className="ck-dim">
            Le vol en base{row.db?.status === 'cloture' ? ' est clôturé : un administrateur doit le rouvrir puis le corriger' : ' peut être corrigé depuis sa fiche'} avec les valeurs du tlog.
          </small>
        </div>
      )}
      {row.status === 'inconnu' && (
        <div className="ck-check-detail"><small className="ck-dim">Carte de vol {f.vehicle.boardUid ?? '?'} associée à aucun drone visible par ce compte : associez-la dans le cockpit en choisissant le drone.</small></div>
      )}
      {msg && <div className="ck-check-detail"><small className="is-warn">▲ {msg}</small></div>}
      {open && row.drone && <SaveForm row={row} onCancel={() => onOpen(false)} onSaved={(patch) => { onOpen(false); onSaved(patch); }} />}
    </li>
  );
}

/** vol jamais enregistré : préparation habituelle (valeurs proposées) puis enregistrement, comme dans le bilan */
function SaveForm({ row, onCancel, onSaved }: { row: CheckRow; onCancel: () => void; onSaved: (patch: Partial<CheckRow>) => void }) {
  const { pilot } = useApp();
  const drone = row.drone!;
  const f = asSummary(row.f);
  const [refs, setRefs] = useState<PrepRefs | null>(null);
  const [prep, setPrep] = useState<Prep | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const ended = f.disarmedAt !== null;

  useEffect(() => {
    let alive = true;
    loadPrepRefs(drone).then((r) => {
      if (!alive) return;
      setRefs(r);
      setPrep(defaultPrep(r, f.mission, pilot?.id ?? null));
    }).catch((e) => { if (alive) setError((e as Error).message); });
    return () => { alive = false; };
  }, [drone.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const save = async () => {
    if (!refs || !prep) return;
    setSaving(true);
    setError(null);
    try {
      const res = await saveTlogFlight({ drone, f, prep, refs, est: null, warnings: flightWarnings(f), health: null,
        note: `Rattrapé par la vérification des vols du poste (${row.file}).` });
      if (res.queued) {
        gcsLog('warn', `Vérification : vol ${drone.code} ${row.key} mis en file d'attente (hors ligne)`);
        onSaved({ status: 'attente' });
      } else {
        gcsLog('info', `Vérification : vol ${drone.code} ${row.key} enregistré${res.manual ? ' (déjà saisi à la main)' : ''} : ${res.id}`);
        onSaved({ status: 'ok', db: { id: res.id } as CheckRow['db'] });
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  if (!ended) {
    return (
      <div className="ck-check-detail">
        <small className="is-warn">▲ Fin du vol absente du tlog (télémétrie perdue) : enregistrez-le depuis le cockpit (Rejeu de ce fichier), qui demande l'heure d'atterrissage et le compteur mAh.</small>
        <div><button type="button" className="ck-btn" onClick={onCancel}>Fermer</button></div>
      </div>
    );
  }
  return (
    <div className="ck-check-save">
      {!refs || !prep ? <small className="ck-dim">{error ?? 'Chargement des listes du drone port…'}</small> : (
        <>
          <small className="ck-dim">Valeurs proposées d'après la mission et le dernier vol du drone : vérifiez le CSB, le pack, l'équipage et le colis.</small>
          <PrepForm refs={refs} prep={prep} onChange={setPrep} validated={false} />
          {flightWarnings(f).map((w) => <small key={w} className="is-warn">▲ {w}</small>)}
          {error && <small className="is-danger">■ {error}</small>}
          <div className="ck-check-save-foot">
            <button type="button" className="ck-btn" onClick={onCancel} disabled={saving}>Annuler</button>
            <button type="button" className="ck-btn is-primary" onClick={() => void save()} disabled={saving}>{saving ? 'Enregistrement…' : 'Enregistrer le vol'}</button>
          </div>
        </>
      )}
    </div>
  );
}
