import React, { Suspense, lazy } from 'react';
import ReactDOM from 'react-dom/client';
import { HashRouter } from 'react-router-dom';
import App from './App';
import { isGcsApp } from './lib/gcs';
import './styles.css';
import './theme.css';

// Application Windows GCS (preload Electron présent) : cockpit et pages d'après-vol seulement
const GcsApp = lazy(() => import('./GcsApp'));
if (isGcsApp()) {
  document.title = 'UAV Maintenance GCS';
  document.querySelector<HTMLLinkElement>('link[rel~="icon"]')?.setAttribute('href', './gcs-icon.svg');
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    {/* HashRouter : compatible GitHub Pages (pas de réécriture d'URL côté serveur) */}
    <HashRouter>
      {isGcsApp() ? <Suspense fallback={null}><GcsApp /></Suspense> : <App />}
    </HashRouter>
  </React.StrictMode>,
);
