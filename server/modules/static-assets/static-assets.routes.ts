import { readFileSync } from 'node:fs';
import path from 'node:path';

import express, { Router } from 'express';

function createAssetRoutes(clientDirectory: string, publicDirectory?: string, previousDirectory?: string) {
  const router = Router();
  router.get('/sw.js', (_request, response, next) => {
    response.sendFile(path.join(clientDirectory, 'sw.js'), {
      headers: { 'Cache-Control': 'no-cache' },
    }, (error) => {
      if (!error) return;
      if ('status' in error && error.status === 404) next();
      else next(error);
    });
  });
  if (publicDirectory) router.use(express.static(publicDirectory));
  router.use(express.static(clientDirectory, {
    setHeaders(response, filePath) {
      if (filePath.endsWith('.html')) {
        response.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        response.setHeader('Pragma', 'no-cache');
        response.setHeader('Expires', '0');
      } else if (filePath.match(/\.(js|css|woff2?|ttf|eot|svg|png|jpg|jpeg|gif|ico)$/)) {
        response.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      }
    },
  }));
  // Existing tabs can still lazy-load hashed chunks from the preceding release.
  if (previousDirectory) router.use('/assets', express.static(path.join(previousDirectory, 'assets')));
  router.use((_request, response, next) => {
    response.locals.clientDirectory = clientDirectory;
    next();
  });
  return router;
}

/** Used by the server entrypoint to serve a complete frontend release for each request. */
export function createStaticAssetsRouter(applicationRoot: string, localCheckout = false) {
  const regular = createAssetRoutes(path.join(applicationRoot, 'dist'), path.join(applicationRoot, 'public'));
  if (!localCheckout) return regular;

  const state = path.join(applicationRoot, '.local-build');
  const a = path.join(state, 'client-a');
  const b = path.join(state, 'client-b');
  const slots = { a: createAssetRoutes(a, undefined, b), b: createAssetRoutes(b, undefined, a) };
  const router = Router();
  router.use((request, response, next) => {
    let routes = regular;
    try {
      const slot = readFileSync(path.join(state, 'current'), 'utf8').trim();
      if (slot !== 'a' && slot !== 'b') throw new Error('Invalid local frontend release');
      routes = slots[slot];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return next(error);
    }
    routes(request, response, next);
  });
  return router;
}
