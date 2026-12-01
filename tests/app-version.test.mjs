import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildOf, isNewBuild, versionCheck } from '../src/native/app-version.ts';

const page = build => `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8" /><meta name="robots" content="noindex, nofollow" />
  <script type="module" crossorigin src="/assets/index-I67Mx50S.js"></script>${build === null ? '' : `<meta name="nina-build" content="${build}">`}</head><body><div id="root"></div></body></html>`;

test('app version: reads the build id from the published index.html', () => {
  assert.equal(buildOf(page('2026-12-01T12:00:00.000Z')), '2026-12-01T12:00:00.000Z');
  assert.equal(buildOf(`<meta content='abc' name='nina-build'>`), 'abc');
  assert.equal(buildOf(page(null)), null);
  assert.equal(buildOf('<html>erro do proxy</html>'), null);
  assert.equal(buildOf(`<meta name="nina-build-x" content="outro"><meta name="nina-build" content="certo">`), 'certo');
});

test('app version: only a different published id counts as a new version', () => {
  assert.equal(isNewBuild('A', page('A')), false);
  assert.equal(isNewBuild('A', page('B')), true);
  // HTML sem identificador (página de erro, versão antiga) nunca dispara o aviso.
  assert.equal(isNewBuild('A', page(null)), false);
  assert.equal(isNewBuild('', page('B')), false);
  assert.ok(versionCheck.minGap >= 60_000 && versionCheck.every >= versionCheck.minGap);
});

test('app version: the build carries the id, the page checks a no-store index.html and the agent area has a fallback', () => {
  const vite = readFileSync(new URL('../vite.config.ts', import.meta.url), 'utf8');
  assert.match(vite, /__BUILD_ID__: JSON\.stringify\(buildId\)/);
  assert.match(vite, /name: 'nina-build', content: buildId/);
  // O aviso depende de o servidor nunca guardar o index.html em cache.
  assert.match(readFileSync(new URL('../deploy/nginx.conf', import.meta.url), 'utf8'), /location = \/index\.html \{[^}]*Cache-Control "no-store"/);
  const notice = readFileSync(new URL('../src/native/UpdateNotice.tsx', import.meta.url), 'utf8');
  assert.match(notice, /fetch\('\/index\.html', \{ cache: 'no-store'/);
  assert.match(notice, /vite:preloadError/);
  const app = readFileSync(new URL('../src/native/NativeApp.tsx', import.meta.url), 'utf8');
  assert.match(app, /<UpdateNotice \/>/);
  assert.match(app, /<PageBoundary><Suspense[^]*<AgentStudioPage \/><\/Suspense><\/PageBoundary>/);
});
