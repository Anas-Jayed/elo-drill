import express, { type Express } from 'express';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

/**
 * Minimal zero-API dev + static server.
 *
 * The app is 100% static/local: no LLM provider, no API keys, no outbound
 * network calls. This process only serves the Vite dev middleware (development)
 * or the built `dist/` bundle (production) plus a tiny `/api/health` probe.
 */

const PORT = Number(process.env.PORT) || 3000;

export interface CreateAppOptions {
  /** Skip starting the Vite dev middleware (unit tests, static-only hosting). */
  skipVite?: boolean;
}

/** Builds the express app. Separated from `startServer` so tests can bind port 0. */
export async function createApp(options: CreateAppOptions = {}): Promise<Express> {
  const app = express();

  app.get('/api/health', (_req, res) => {
    res.status(200).json({ ok: true, mode: 'static-local' });
  });

  if (options.skipVite !== true && process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        ws: false,
      },
      appType: 'spa',
    });

    // Prevent Vite 8 /@vite/client from opening a failing HMR WebSocket behind HTTPS proxies
    app.get('/@vite/client', async (_req, res, next) => {
      try {
        const result = await vite.transformRequest('/@vite/client');
        if (!result) return next();
        const patchedCode = result.code.replace(
          /transport\.connect\(createHMRHandler\(handleMessage\)\);?/,
          '/* HMR WebSocket disabled in middleware mode */'
        );
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
        return res.send(patchedCode);
      } catch (err) {
        return next(err);
      }
    });

    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  return app;
}

async function startServer(): Promise<void> {
  const app = await createApp();
  await new Promise<void>((resolve) => {
    app.listen(PORT, '0.0.0.0', resolve);
  });
  console.log(`Server listening on http://0.0.0.0:${PORT} (static-local mode, zero API)`);
}

/** True only when this module is the process entrypoint (works on Linux + Windows). */
function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const resolvedEntry = path.resolve(entry);
    const resolvedSelf = fileURLToPath(import.meta.url);
    if (process.platform === 'win32') {
      return resolvedEntry.toLowerCase() === resolvedSelf.toLowerCase();
    }
    return pathToFileURL(resolvedEntry).href === import.meta.url;
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  startServer().catch((err) => {
    console.error('Failed to start server:', err);
    process.exit(1);
  });
}