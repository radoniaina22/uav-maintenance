// Déclinaison magnétique au home (radial / QDM magnétiques annoncés à la tour, instrument HOME de Pilotage).
// Modèle magnétique mondial WMM2025 (NOAA NCEI / BGS, domaine public, valide de 2025,0 à 2030,0), calculé en local :
// pas de réseau nécessaire sur le terrain. Coefficients copiés de WMM.COF (WMM2025COF.zip, 13/11/2024) :
// n m g h dg/dt dh/dt (nT, nT/an). Contrôlé sur les valeurs de test officielles (WMM2025_TestValues.txt).
// Le paramètre COMPASS_DEC des drones n'est pas utilisé : sur les tlogs du MAL3 il vaut −2,3° au lieu d'environ −19°.

const EPOCH = 2025.0;
const COF = `
1 0 -29351.8 0.0 12.0 0.0
1 1 -1410.8 4545.4 9.7 -21.5
2 0 -2556.6 0.0 -11.6 0.0
2 1 2951.1 -3133.6 -5.2 -27.7
2 2 1649.3 -815.1 -8.0 -12.1
3 0 1361.0 0.0 -1.3 0.0
3 1 -2404.1 -56.6 -4.2 4.0
3 2 1243.8 237.5 0.4 -0.3
3 3 453.6 -549.5 -15.6 -4.1
4 0 895.0 0.0 -1.6 0.0
4 1 799.5 278.6 -2.4 -1.1
4 2 55.7 -133.9 -6.0 4.1
4 3 -281.1 212.0 5.6 1.6
4 4 12.1 -375.6 -7.0 -4.4
5 0 -233.2 0.0 0.6 0.0
5 1 368.9 45.4 1.4 -0.5
5 2 187.2 220.2 0.0 2.2
5 3 -138.7 -122.9 0.6 0.4
5 4 -142.0 43.0 2.2 1.7
5 5 20.9 106.1 0.9 1.9
6 0 64.4 0.0 -0.2 0.0
6 1 63.8 -18.4 -0.4 0.3
6 2 76.9 16.8 0.9 -1.6
6 3 -115.7 48.8 1.2 -0.4
6 4 -40.9 -59.8 -0.9 0.9
6 5 14.9 10.9 0.3 0.7
6 6 -60.7 72.7 0.9 0.9
7 0 79.5 0.0 -0.0 0.0
7 1 -77.0 -48.9 -0.1 0.6
7 2 -8.8 -14.4 -0.1 0.5
7 3 59.3 -1.0 0.5 -0.8
7 4 15.8 23.4 -0.1 0.0
7 5 2.5 -7.4 -0.8 -1.0
7 6 -11.1 -25.1 -0.8 0.6
7 7 14.2 -2.3 0.8 -0.2
8 0 23.2 0.0 -0.1 0.0
8 1 10.8 7.1 0.2 -0.2
8 2 -17.5 -12.6 0.0 0.5
8 3 2.0 11.4 0.5 -0.4
8 4 -21.7 -9.7 -0.1 0.4
8 5 16.9 12.7 0.3 -0.5
8 6 15.0 0.7 0.2 -0.6
8 7 -16.8 -5.2 -0.0 0.3
8 8 0.9 3.9 0.2 0.2
9 0 4.6 0.0 -0.0 0.0
9 1 7.8 -24.8 -0.1 -0.3
9 2 3.0 12.2 0.1 0.3
9 3 -0.2 8.3 0.3 -0.3
9 4 -2.5 -3.3 -0.3 0.3
9 5 -13.1 -5.2 0.0 0.2
9 6 2.4 7.2 0.3 -0.1
9 7 8.6 -0.6 -0.1 -0.2
9 8 -8.7 0.8 0.1 0.4
9 9 -12.9 10.0 -0.1 0.1
10 0 -1.3 0.0 0.1 0.0
10 1 -6.4 3.3 0.0 0.0
10 2 0.2 0.0 0.1 -0.0
10 3 2.0 2.4 0.1 -0.2
10 4 -1.0 5.3 -0.0 0.1
10 5 -0.6 -9.1 -0.3 -0.1
10 6 -0.9 0.4 0.0 0.1
10 7 1.5 -4.2 -0.1 0.0
10 8 0.9 -3.8 -0.1 -0.1
10 9 -2.7 0.9 -0.0 0.2
10 10 -3.9 -9.1 -0.0 -0.0
11 0 2.9 0.0 0.0 0.0
11 1 -1.5 0.0 -0.0 -0.0
11 2 -2.5 2.9 0.0 0.1
11 3 2.4 -0.6 0.0 -0.0
11 4 -0.6 0.2 0.0 0.1
11 5 -0.1 0.5 -0.1 -0.0
11 6 -0.6 -0.3 0.0 -0.0
11 7 -0.1 -1.2 -0.0 0.1
11 8 1.1 -1.7 -0.1 -0.0
11 9 -1.0 -2.9 -0.1 0.0
11 10 -0.2 -1.8 -0.1 0.0
11 11 2.6 -2.3 -0.1 0.0
12 0 -2.0 0.0 0.0 0.0
12 1 -0.2 -1.3 0.0 -0.0
12 2 0.3 0.7 -0.0 0.0
12 3 1.2 1.0 -0.0 -0.1
12 4 -1.3 -1.4 -0.0 0.1
12 5 0.6 -0.0 -0.0 -0.0
12 6 0.6 0.6 0.1 -0.0
12 7 0.5 -0.1 -0.0 -0.0
12 8 -0.1 0.8 0.0 0.0
12 9 -0.4 0.1 0.0 -0.0
12 10 -0.2 -1.0 -0.1 -0.0
12 11 -1.3 0.1 -0.0 0.0
12 12 -0.7 0.2 -0.1 -0.1
`;

const N = 12;
const A = 6378.137; // demi-grand axe WGS84 (km)
const F = 1 / 298.257223563;
const E2 = F * (2 - F);
const RE = 6371.2; // rayon de référence géomagnétique (km)

let coefs: { g: number[][]; h: number[][]; dg: number[][]; dh: number[][] } | null = null;

function table() {
  if (coefs) return coefs;
  const z = () => Array.from({ length: N + 1 }, () => new Array<number>(N + 1).fill(0));
  const c = { g: z(), h: z(), dg: z(), dh: z() };
  for (const line of COF.trim().split('\n')) {
    const [n, m, g, h, dg, dh] = line.trim().split(/\s+/).map(Number);
    c.g[n][m] = g; c.h[n][m] = h; c.dg[n][m] = dg; c.dh[n][m] = dh;
  }
  coefs = c;
  return c;
}

/** année décimale d'une date (ex. 2026,93) */
export function decimalYear(d: Date): number {
  const y = d.getUTCFullYear();
  const start = Date.UTC(y, 0, 1);
  return y + (d.getTime() - start) / (Date.UTC(y + 1, 0, 1) - start);
}

/**
 * Déclinaison magnétique (degrés, positive vers l'est : magnétique = vrai − déclinaison).
 * lat / lon en degrés WGS84, altitude en km au-dessus de l'ellipsoïde, année décimale.
 */
export function magneticDeclination(lat: number, lon: number, altKm = 0, year = decimalYear(new Date())): number {
  const { g, h, dg, dh } = table();
  const t = year - EPOCH;
  const phi = (lat * Math.PI) / 180;
  const lam = (lon * Math.PI) / 180;
  // géodésique → géocentrique
  const sinp = Math.sin(phi), cosp = Math.cos(phi);
  const rc = A / Math.sqrt(1 - E2 * sinp * sinp);
  const p = (rc + altKm) * cosp;
  const zz = (rc * (1 - E2) + altKm) * sinp;
  const r = Math.hypot(p, zz);
  const phic = Math.asin(zz / r);
  const x = Math.sin(phic), c = Math.cos(phic);
  // fonctions de Legendre associées (semi-normalisées de Schmidt) et leurs dérivées par rapport à la latitude
  const P = Array.from({ length: N + 1 }, () => new Array<number>(N + 1).fill(0));
  const dP = Array.from({ length: N + 1 }, () => new Array<number>(N + 1).fill(0));
  P[0][0] = 1;
  P[1][0] = x; dP[1][0] = c;
  P[1][1] = c; dP[1][1] = -x;
  for (let n = 2; n <= N; n++) {
    for (let m = 0; m <= n; m++) {
      if (m === n) {
        const k = Math.sqrt((2 * n - 1) / (2 * n));
        P[n][n] = k * c * P[n - 1][n - 1];
        dP[n][n] = k * (c * dP[n - 1][n - 1] - x * P[n - 1][n - 1]);
      } else {
        const k1 = 2 * n - 1;
        const k2 = Math.sqrt((n - 1) * (n - 1) - m * m);
        const k3 = Math.sqrt(n * n - m * m);
        P[n][m] = (k1 * x * P[n - 1][m] - k2 * P[n - 2][m]) / k3;
        dP[n][m] = (k1 * (c * P[n - 1][m] + x * dP[n - 1][m]) - k2 * dP[n - 2][m]) / k3;
      }
    }
  }
  let X = 0, Y = 0, Z = 0;
  for (let n = 1; n <= N; n++) {
    const ar = (RE / r) ** (n + 2);
    for (let m = 0; m <= n; m++) {
      const gm = g[n][m] + t * dg[n][m];
      const hm = h[n][m] + t * dh[n][m];
      const cm = Math.cos(m * lam), sm = Math.sin(m * lam);
      X -= ar * (gm * cm + hm * sm) * dP[n][m];
      Y += ar * m * (gm * sm - hm * cm) * P[n][m];
      Z -= ar * (n + 1) * (gm * cm + hm * sm) * P[n][m];
    }
  }
  Y /= c;
  // repère géocentrique → géodésique (seule la composante nord change ; Y reste vers l'est)
  const north = X * Math.cos(phic - phi) - Z * Math.sin(phic - phi);
  return (Math.atan2(Y, north) * 180) / Math.PI;
}
