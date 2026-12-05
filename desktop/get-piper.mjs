// Télécharge le moteur de synthèse vocale Piper (hors ligne, licence MIT) et les voix françaises
// dans desktop/tts/ (ignoré par git : ~150 Mo de binaires). À lancer une fois par poste de développement
// ou avant de construire l'installeur : `npm run gcs:piper`.
import { createWriteStream, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const DIR = join(dirname(fileURLToPath(import.meta.url)), 'tts');
const ENGINE = 'https://github.com/rhasspy/piper/releases/download/2023.11.14-2/piper_windows_amd64.zip';
const HF = 'https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/fr/fr_FR';
/** voix proposées dans la page Pilotage (même liste que PIPER_VOICES dans src/lib/voice.ts) */
const VOICES = ['siwis/medium/fr_FR-siwis-medium', 'tom/medium/fr_FR-tom-medium'];

async function download(url, file) {
  if (existsSync(file)) { console.log(`déjà présent : ${file}`); return; }
  console.log(`téléchargement : ${url}`);
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`${url} : HTTP ${res.status}`);
  mkdirSync(dirname(file), { recursive: true });
  await pipeline(Readable.fromWeb(res.body), createWriteStream(`${file}.part`));
  renameSync(`${file}.part`, file);
}

mkdirSync(DIR, { recursive: true });
if (!existsSync(join(DIR, 'piper', 'piper.exe'))) {
  const zip = join(DIR, 'piper.zip');
  await download(ENGINE, zip);
  // tar de Windows 10+ (bsdtar) sait extraire les .zip ; celui de Git Bash (GNU) non, d'où le chemin complet
  const tar = process.platform === 'win32' ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
  execFileSync(tar, ['-xf', zip, '-C', DIR], { stdio: 'inherit' });
  rmSync(zip);
}
for (const v of VOICES) {
  const name = v.split('/').pop();
  await download(`${HF}/${v}.onnx`, join(DIR, 'voices', `${name}.onnx`));
  await download(`${HF}/${v}.onnx.json`, join(DIR, 'voices', `${name}.onnx.json`));
}
console.log(`Piper prêt dans ${DIR}`);
