// Publie l'installeur construit par « npm run gcs:exe » comme release GitHub « vX.Y.Z » du dépôt :
// les applications installées la trouvent (electron-updater lit latest.yml), la téléchargent en arrière-plan
// et l'installent à leur fermeture. Monter la version dans desktop/package.json avant chaque publication.
// Utilise la CLI gh (compte connecté avec le droit d'écrire sur le dépôt).
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(join(here, 'package.json'), 'utf8'));
const { version } = pkg;
const { owner, repo } = pkg.build.publish[0];
const dist = join(here, 'dist');
const exe = join(dist, `UAV-Maintenance-GCS-Setup-${version}.exe`);
const files = [exe, `${exe}.blockmap`, join(dist, 'latest.yml')];
for (const f of files) {
  if (!existsSync(f)) { console.error(`Fichier absent : ${f}\nConstruisez d'abord l'installeur : npm run gcs:exe`); process.exit(1); }
}
const latest = readFileSync(join(dist, 'latest.yml'), 'utf8');
if (!latest.includes(`version: ${version}`)) { console.error(`latest.yml ne correspond pas à la version ${version} : reconstruisez l'installeur.`); process.exit(1); }

const tag = `v${version}`;
const notes = process.argv.slice(2).join(' ') || `Application GCS ${version}.`;
execFileSync('gh', ['release', 'create', tag, ...files, '--repo', `${owner}/${repo}`, '--title', `UAV Maintenance GCS ${version}`, '--notes', notes], { stdio: 'inherit' });
console.log(`Release ${tag} publiée : les postes GCS se mettront à jour à leur prochaine fermeture.`);
