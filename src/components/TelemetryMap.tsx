import { useEffect, useRef } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import type { MissionItem } from '../lib/tlog/mavlink';

/** Commandes MAVLink qui portent une position de navigation */
const NAV_COMMANDS = new Set([16, 17, 18, 19, 21, 31, 84, 85]);

/**
 * Carte du vol suivi par télémétrie : mission prévue (tirets), trace volée, position du drone,
 * point de départ et point de largage. Recadrage automatique tant que l'utilisateur n'a pas déplacé la carte
 * (double-clic : reprendre le suivi automatique).
 */
export default function TelemetryMap({ mission, track, drone, home, drop, height = 360 }: {
  mission: MissionItem[] | null;
  track: [number, number][];
  drone: { lat: number; lon: number } | null;
  home: { lat: number; lon: number } | null;
  drop: { lat: number; lon: number } | null;
  height?: number;
}) {
  const box = useRef<HTMLDivElement>(null);
  const map = useRef<L.Map | null>(null);
  const layers = useRef<{ mission: L.Polyline; track: L.Polyline; marks: L.LayerGroup; drone: L.Marker } | null>(null);
  const userMoved = useRef(false);
  const missionKey = useRef('');

  useEffect(() => {
    if (!box.current || map.current) return;
    const m = L.map(box.current, { zoomControl: true, scrollWheelZoom: true, doubleClickZoom: false }).setView([-18.9, 47.5], 6);
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 18,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
    }).addTo(m);
    layers.current = {
      track: L.polyline([], { color: '#3987e5', weight: 3 }).addTo(m),
      // mission par-dessus la trace (elles se superposent quand le vol suit le plan)
      mission: L.polyline([], { color: '#e2e8f0', weight: 2, opacity: 0.9, dashArray: '4 8' }).addTo(m),
      marks: L.layerGroup().addTo(m),
      drone: L.marker([0, 0], {
        icon: L.divIcon({ className: 'map-dot-wrap', html: '<span class="map-dot hot" style="width:14px;height:14px"></span>', iconSize: [14, 14], iconAnchor: [7, 7] }),
        title: 'Drone',
      }),
    };
    // geste de l'utilisateur (pas les recadrages programmés) : on cesse de suivre automatiquement
    const stopFollow = () => { userMoved.current = true; };
    for (const ev of ['mousedown', 'wheel', 'touchstart']) box.current.addEventListener(ev, stopFollow, { passive: true });
    box.current.addEventListener('dblclick', () => { userMoved.current = false; });
    map.current = m;
    const ro = new ResizeObserver(() => m.invalidateSize());
    ro.observe(box.current);
    return () => { ro.disconnect(); m.remove(); map.current = null; layers.current = null; };
  }, []);

  useEffect(() => {
    const m = map.current, g = layers.current;
    if (!m || !g) return;
    const wps = (mission ?? []).filter((it) => NAV_COMMANDS.has(it.command) && (it.lat !== 0 || it.lon !== 0) && it.seq > 0);
    g.mission.setLatLngs(wps.map((w) => [w.lat, w.lon] as [number, number]));
    g.track.setLatLngs(track);
    g.marks.clearLayers();
    const dot = (p: { lat: number; lon: number }, cls: string, title: string) =>
      L.marker([p.lat, p.lon], { icon: L.divIcon({ className: 'map-dot-wrap', html: `<span class="${cls}"></span>`, iconSize: [12, 12], iconAnchor: [6, 6] }), title }).bindTooltip(title).addTo(g.marks);
    if (home) dot(home, 'map-base', 'Départ');
    if (drop) dot(drop, 'map-dot', 'Point de largage');
    if (drone) {
      g.drone.setLatLng([drone.lat, drone.lon]);
      if (!m.hasLayer(g.drone)) g.drone.addTo(m);
    } else if (m.hasLayer(g.drone)) g.drone.remove();

    // nouvelle mission : on recadre de nouveau
    const key = wps.map((w) => w.seq).join(',');
    if (key !== missionKey.current) { missionKey.current = key; userMoved.current = false; }
    if (userMoved.current) return;
    const pts: L.LatLngExpression[] = [...wps.map((w) => [w.lat, w.lon] as [number, number]), ...track];
    if (drone) pts.push([drone.lat, drone.lon]);
    if (pts.length > 1) m.fitBounds(L.latLngBounds(pts), { padding: [24, 24], maxZoom: 14, animate: false });
    else if (pts.length === 1) m.setView(pts[0], 13, { animate: false });
  }, [mission, track, drone, home, drop]);

  return <div ref={box} className="delivery-map" style={{ height }} />;
}
