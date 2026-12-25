import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { fileURLToPath } from 'url';
import { defineConfig, type Plugin } from 'vite';

const ROOT_DIR = path.dirname(fileURLToPath(import.meta.url));

/**
 * Production Content-Security-Policy injected into `dist/index.html` at build time
 * (Opus Round 4 BYO security hardening).
 *
 * - Blocks inline scripts, eval, and all third-party script hosts (`script-src 'self'`).
 * - Restricts `connect-src` strictly to same-origin (`'self'`) and `https://openrouter.ai`.
 * - Note: `<meta>` CSP cannot enforce `frame-ancestors` on static GitHub Pages; deploy on
 *   a dedicated custom origin and avoid sharing an origin with untrusted apps.
 */
export const PRODUCTION_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data: blob:",
  "connect-src 'self' https://openrouter.ai",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'none'",
].join('; ');

function productionCspPlugin(): Plugin {
  return {
    name: 'elo-drill-production-csp',
    apply: 'build',
    transformIndexHtml(html) {
      const metaTag = `    <meta http-equiv="Content-Security-Policy" content="${PRODUCTION_CSP}" />`;
      return html.replace('<meta charset="UTF-8" />', `<meta charset="UTF-8" />\n${metaTag}`);
    },
  };
}

export default defineConfig({
  base: process.env.VITE_BASE_PATH || './',
  plugins: [react(), tailwindcss(), productionCspPlugin()],
  resolve: {
    alias: {
      '@': path.resolve(ROOT_DIR, '.'),
    },
  },
});
