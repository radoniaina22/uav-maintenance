import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite';
import type { Plugin } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * Publie avec le site le numéro de la dernière version de l'application Windows GCS (desktop/package.json) :
 * l'application installée le compare au sien et signale qu'une nouvelle version est à installer.
 * L'installateur lui-même n'est jamais publié (décision du 2026-12-12).
 */
function gcsVersion(): Plugin {
  return {
    name: 'gcs-version',
    generateBundle() {
      const { version } = JSON.parse(readFileSync(new URL('./desktop/package.json', import.meta.url), 'utf8')) as { version: string };
      this.emitFile({ type: 'asset', fileName: 'gcs-version.json', source: JSON.stringify({ version }) });
    },
  };
}

// base relative : fonctionne sur GitHub Pages (https://<user>.github.io/<repo>/) sans configuration.
export default defineConfig({
  plugins: [react(), gcsVersion()],
  base: './',
  server: {
    // sorties des tests Playwright : leur réécriture verrouille les fichiers sous Windows (EBUSY) et fait planter le serveur
    watch: { ignored: ['**/playwright-report/**', '**/test-results/**', '**/backups/**', '**/non-public data/**'] },
  },
  build: {
    rollupOptions: {
      output: {
        // bibliothèques dans des fichiers séparés : mises en cache par le navigateur d'une version à l'autre
        manualChunks: {
          react: ['react', 'react-dom', 'react-router-dom'],
          supabase: ['@supabase/supabase-js'],
          leaflet: ['leaflet'],
        },
      },
    },
  },
});