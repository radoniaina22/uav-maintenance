import { FormEvent, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { supabase, unwrap } from '../lib/supabase';
import { useApp } from '../lib/app';
import type { PartRow } from '../lib/types';
import { PART_STATUS, useTransferDestinations } from '../lib/parts';
import { extractDroneCode, extractPartCode, scanFeedback, useQrCamera } from '../components/QrScanner';
import { QuickChips } from '../components/FormKit';
import { Badge, ErrorBox } from '../components/ui';
import { Icon } from '../components/icons';

/**
 * Transfert groupé de pièces de rechange vers un autre drone port.
 * On scanne les étiquettes (caméra, douchette ou saisie) : chaque pièce est vérifiée puis ajoutée à la liste,
 * on choisit la destination et on valide en une fois. La base refuse tout le lot si une pièce n'est pas transférable.
 * La liste peut aussi venir des pièces cochées dans l'inventaire (`?ids=`).
 */

type Toast = { text: string; tone: 'ok' | 'warn' | 'danger' };
const TRANSFERABLE: PartRow['status'][] = ['stock', 'quarantaine'];

/** Pièce par son code, ou par son ancien code tant que les anciennes étiquettes sont en place */
async function loadPart(code: string) {
  const { data } = await supabase.from('v_parts').select('*').or(`code.eq.${code},legacy_code.eq.${code}`).limit(1).maybeSingle();
  return data as PartRow | null;
}

/** Raison pour laquelle une pièce ne peut pas entrer dans le lot (null = acceptée) */
function refusal(p: PartRow, list: PartRow[], to: string): Toast | null {
  if (list.some((x) => x.id === p.id)) return { text: `${p.code} est déjà dans la liste.`, tone: 'warn' };
  if (p.status === 'monte') return { text: `${p.code} est montée sur ${p.drone_code ?? 'un drone'} : démontez-la d'abord.`, tone: 'danger' };
  if (!TRANSFERABLE.includes(p.status)) return { text: `${p.code} est ${PART_STATUS[p.status].label.toLowerCase()} : elle ne peut pas être transférée.`, tone: 'danger' };
  if (to && p.drone_port_id === to) return { text: `${p.code} est déjà au drone port de destination.`, tone: 'warn' };
  return null;
}

export default function PartTransfer() {
  const { isAdmin, myPort } = useApp();
  const ports = useTransferDestinations();
  const [params] = useSearchParams();
  const video = useRef<HTMLVideoElement>(null);
  const [list, setList] = useState<PartRow[]>([]);
  const [to, setTo] = useState('');
  const [reason, setReason] = useState('');
  const [manual, setManual] = useState('');
  const [toast, setToast] = useState<Toast | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{ count: number; port: string; codes: string[] } | null>(null);
  const last = useRef({ text: '', at: 0 });
  const looking = useRef(false);
  const toastTimer = useRef(0);
  const listRef = useRef(list);
  listRef.current = list;
  const toRef = useRef(to);
  toRef.current = to;

  const flash = (t: Toast) => {
    setToast(t);
    clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), t.tone === 'ok' ? 2500 : 4500);
  };
  useEffect(() => () => clearTimeout(toastTimer.current), []);

  // pièces cochées dans l'inventaire : on les reprend (les non transférables sont signalées)
  useEffect(() => {
    const ids = (params.get('ids') ?? '').split(',').filter(Boolean);
    if (!ids.length) return;
    supabase.from('v_parts').select('*').in('id', ids).then(({ data }) => {
      const rows = (data ?? []) as PartRow[];
      const ok = rows.filter((p) => TRANSFERABLE.includes(p.status));
      setList(ok);
      if (ok.length < ids.length) flash({ text: `${ids.length - ok.length} pièce(s) de la sélection écartée(s) : montée(s) ou au rebut.`, tone: 'warn' });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function handle(raw: string, manualEntry = false) {
    const text = raw.trim();
    if (!text) return;
    const now = Date.now();
    // même étiquette encore devant la caméra : ignorée quelques secondes
    if (!manualEntry && text === last.current.text && now - last.current.at < 3000) return;
    last.current = { text, at: now };
    if (looking.current) return;
    looking.current = true;
    try {
      if (extractDroneCode(text)) { scanFeedback(false); flash({ text: 'Étiquette de drone : seules les pièces se transfèrent ici.', tone: 'warn' }); return; }
      const code = extractPartCode(text) ?? (manualEntry ? text.toUpperCase() : null);
      if (!code) { scanFeedback(false); flash({ text: `« ${text.slice(0, 40)} » n'est pas une étiquette de pièce.`, tone: 'warn' }); return; }
      const p = await loadPart(code);
      if (!p) { scanFeedback(false); flash({ text: `Pièce ${code} introuvable, ou hors de votre drone port.`, tone: 'danger' }); return; }
      const why = refusal(p, listRef.current, toRef.current);
      if (why) { scanFeedback(false); flash(why); return; }
      scanFeedback();
      setDone(null);
      setList((l) => [p, ...l]);
      flash({ text: `✓ ${p.code} ajoutée · ${p.type_name}`, tone: 'ok' });
    } finally { looking.current = false; }
  }

  const listening = !busy;
  const cam = useQrCamera(video, listening, (t) => { void handle(t); });

  const fromPorts = useMemo(() => [...new Set(list.map((p) => p.drone_port_name ?? '—'))], [list]);
  // destination : drone ports actifs, sauf celui de toutes les pièces (cas courant : un seul port d'origine)
  const dest = (ports ?? []).filter((p) => !(list.length && list.every((x) => x.drone_port_id === p.id)));
  const atDest = to ? list.filter((p) => p.drone_port_id === to) : [];
  const destName = ports?.find((p) => p.id === to)?.name;
  const quarantined = list.filter((p) => p.status === 'quarantaine').length;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!to || !list.length || atDest.length) return;
    setBusy(true); setError(null);
    try {
      const n = unwrap(await supabase.rpc('transfer_parts', { p_parts: list.map((p) => p.id), p_to_port: to, p_reason: reason.trim() || null })) as number;
      scanFeedback();
      setDone({ count: n, port: destName ?? '', codes: list.map((p) => p.code) });
      setList([]); setReason('');
    } catch (err) {
      scanFeedback(false);
      setError(err instanceof Error ? err.message : String(err));
    } finally { setBusy(false); }
  };
  const submitManual = (e: FormEvent) => { e.preventDefault(); void handle(manual, true); setManual(''); };

  return (
    <div className="ss tr-page">
      <div className="ss-top">
        <Link className="btn btn-sm" to="/pieces">← Pièces</Link>
        <div className="ss-title"><Icon name="scan" size={18} /> Transfert groupé{list.length > 0 && <span className="ss-count">{list.length} pièce{list.length > 1 ? 's' : ''}</span>}</div>
        <span className="ss-drone ghost small tr-from">{isAdmin ? 'Toutes les pièces visibles' : `Depuis ${myPort?.name ?? 'votre drone port'}`}</span>
      </div>

      <div className="ss-grid has-part">
        <div className="ss-left">
          <div className={`ss-cam${cam.camOn ? ' on' : ''}${listening ? '' : ' paused'}`}>
            <video ref={video} muted playsInline />
            {cam.camOn ? <span className="scanner-frame" aria-hidden /> : <span className="small muted ss-cam-msg">{cam.camError ?? 'Ouverture de la caméra…'}</span>}
            {cam.camOn && <span className="ss-cam-hint">{listening ? 'Scannez les pièces à transférer' : 'Transfert en cours…'}</span>}
            {cam.torchAvailable && (
              <button type="button" className={`ss-torch${cam.torch ? ' on' : ''}`} onClick={cam.toggleTorch} aria-pressed={cam.torch} aria-label="Lampe torche">
                <Icon name="bolt" size={18} />
              </button>
            )}
            {toast && <div className={`ss-toast ${toast.tone}`} role="status">{toast.text}</div>}
          </div>
          <form className="ss-manual" onSubmit={submitManual}>
            <input value={manual} onChange={(e) => setManual(e.target.value)} placeholder="Code pièce (nouveau ou ancien)" title="Saisie manuelle ou douchette USB" aria-label="Code pièce"
              autoCapitalize="characters" autoCorrect="off" spellCheck={false} />
            <button className="btn btn-primary" type="submit" disabled={!manual.trim()}>Ajouter</button>
          </form>
        </div>

        <div className="ss-right">
          {done && (
            <div className="alert alert-ok tr-done">
              <strong>✓ {done.count} pièce{done.count > 1 ? 's' : ''} transférée{done.count > 1 ? 's' : ''} vers {done.port}</strong>
              <span className="small">{done.codes.join(' · ')}</span>
            </div>
          )}
          <form className="ss-flow" onSubmit={submit}>
            <div className="ss-step"><span>1</span> Pièces à transférer {list.length > 0 && <em>· {list.length}{fromPorts.length ? ` depuis ${fromPorts.join(', ')}` : ''}</em>}</div>
            {!list.length ? (
              <div className="ss-aim"><Icon name="scan" size={18} /> Scannez les étiquettes des pièces une par une…</div>
            ) : (
              <ul className="tr-list">
                {list.map((p) => (
                  <li key={p.id} className={to && p.drone_port_id === to ? 'bad' : ''}>
                    <div>
                      <strong className="tr-code">{p.code}</strong>
                      <span className="small muted">{p.type_name}{p.serial_number ? ` · S/N ${p.serial_number}` : ''}{p.legacy_code ? ` · ex-${p.legacy_code}` : ''}</span>
                    </div>
                    <span className="tr-meta">
                      {p.status === 'quarantaine' && <Badge level="warn">Quarantaine</Badge>}
                      <span className="small muted">{p.drone_port_name ?? '—'}</span>
                    </span>
                    <button type="button" className="tr-del" onClick={() => setList((l) => l.filter((x) => x.id !== p.id))} aria-label={`Retirer ${p.code}`} title="Retirer de la liste">✕</button>
                  </li>
                ))}
              </ul>
            )}
            {list.length > 1 && <button type="button" className="link-btn small tr-clear" onClick={() => setList([])}>Vider la liste</button>}

            <div className="ss-step"><span>2</span> Drone port de destination</div>
            {ports == null && <div className="small muted">Chargement…</div>}
            {ports != null && !dest.length && <div className="alert alert-warn">Aucun autre drone port actif.</div>}
            <div className="ss-pills">
              {dest.map((p) => <button key={p.id} type="button" className={`ss-pill${to === p.id ? ' active' : ''}`} onClick={() => setTo(p.id)}>{p.name}</button>)}
            </div>
            {atDest.length > 0 && (
              <div className="fk-note warn"><Icon name="alert" size={14} /> {atDest.map((p) => p.code).join(', ')} {atDest.length > 1 ? 'sont' : 'est'} déjà à {destName} : retirez-{atDest.length > 1 ? 'les' : 'la'} de la liste.</div>
            )}

            <div className="ss-step"><span>3</span> Motif</div>
            <QuickChips replace items={['Réapprovisionnement', 'Rupture de stock', 'Expertise / réparation', 'Retour au magasin central']} value={reason} onChange={setReason} />
            <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Motif (facultatif)" aria-label="Motif" />
            {quarantined > 0 && <div className="fk-note warn"><Icon name="alert" size={14} /> {quarantined} pièce{quarantined > 1 ? 's' : ''} en quarantaine : elle{quarantined > 1 ? 's restent' : ' reste'} en quarantaine à l'arrivée.</div>}

            <ErrorBox error={error} />
            <div className="ss-flow-actions">
              <Link className="btn" to="/pieces">Annuler</Link>
              <button className="btn btn-primary" disabled={busy || !to || !list.length || atDest.length > 0}>
                {busy ? 'Transfert…' : `⇄ Transférer ${list.length || ''} pièce${list.length > 1 ? 's' : ''}${destName ? ` vers ${destName}` : ''}`}
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
}
