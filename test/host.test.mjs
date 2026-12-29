import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  createMagpieQuotaReader,
  isTrustedRequest,
  magpieCandidateBases,
  normalizeMagpieQuota,
} from '../magpie.js';

/* The manifest is what DSH checks before it loads any of this code. Both copies
 * of the range must stay in step, and the upper bound must admit through the 0.5 line. */
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
assert.equal(manifest.engines.dsh, '>=0.2.2-rc.3 <0.6.0-0', 'the DSH engine range admits 0.5 prereleases and 0.5.0');
assert.equal(manifest.dsh.compatibility.dsh, manifest.engines.dsh, 'both declared DSH ranges agree');

const request = (host, origin, site) => ({
  headers: {
    host,
    ...(origin === undefined ? {} : { origin }),
    ...(site === undefined ? {} : { 'sec-fetch-site': site }),
  },
});

assert.equal(isTrustedRequest(request('127.0.0.1:7832', 'http://127.0.0.1:7832', 'same-origin')), true);
assert.equal(isTrustedRequest(request('localhost:7832', undefined)), true);
assert.equal(isTrustedRequest(request('example.com', 'http://example.com')), false);
assert.equal(isTrustedRequest(request('127.0.0.1:7832', 'http://evil.example')), false);
assert.equal(isTrustedRequest(request('127.0.0.1:7832', undefined, 'cross-site')), false);

const publicRow = normalizeMagpieQuota({
  provider: 'codex', name: 'Codex', kind: 'subscription', plan: 'Pro',
  user: 'private@example.com', key: 'must-not-cross-the-boundary',
  windows: [{ name: '7 days', used: 25, remaining: 75, display: 'private account text' }],
});
assert.equal(publicRow.provider, 'codex');
assert.equal(publicRow.windows[0].remaining, 75);
assert.equal('user' in publicRow, false);
assert.equal('key' in publicRow, false);
assert.equal('display' in publicRow.windows[0], false);

{
  const bases = await magpieCandidateBases({
    MAGPIE_URL: 'https://magpie.example.test/v1/',
    HOME: '/home/example',
  }, async file => {
    assert.ok(file.endsWith('settings.json'));
    return JSON.stringify({ port: 4567 });
  });
  assert.deepEqual(bases, [
    'https://magpie.example.test/v1',
    'http://127.0.0.1:4567',
    'http://127.0.0.1:3425',
  ]);
}

{
  const urls = [];
  const read = createMagpieQuotaReader({
    env: { MAGPIE_BASE_URL: 'http://127.0.0.1:9999/v1' },
    readFile: async () => { throw new Error('no config'); },
    fetchImpl: async url => {
      urls.push(url);
      return {
        ok: true,
        text: async () => JSON.stringify({ data: [{ provider: 'custom', balance: '1200 credits', user: 'hidden' }] }),
      };
    },
  });
  const [first, second] = await Promise.all([read(), read()]);
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(first.providers[0].balance, '1200 credits');
  assert.equal('user' in first.providers[0], false);
  assert.equal((await read()).ok, true);
  assert.deepEqual(urls, ['http://127.0.0.1:9999/v1/magpie/quotas'], 'in-flight and TTL reads are deduplicated');
}

{
  const read = createMagpieQuotaReader({
    env: { MAGPIE_CONFIG_DIR: '/unused' },
    readFile: async () => JSON.stringify({ port: 4567 }),
    fetchImpl: async () => { throw new Error('offline'); },
    timeout: 10,
  });
  const result = await read();
  assert.equal(result.ok, false);
  assert.deepEqual(result.providers, [], 'no gateway is an empty answer, not a plugin failure');
}



/* ------------------------------------------------------------------ apply idempotency */
/*
 * 2026-11-22: the profile showed the plugin as 异常 with
 *   webserver: duplicate exact route "/api/vendor-quick-switch/magpie-quotas"
 * The route was registered twice in one process. Registration must therefore be
 * idempotent: a second apply has to reuse the existing route instead of throwing,
 * because the throw escaped apply and marked the whole plugin as failed.
 */
{
  const { apply } = await import('../index.js');
  const routes = new Map();
  const server = {
    register(route) {
      if (routes.has(route.path)) throw new Error(`webserver: duplicate ${route.kind} route "${route.path}"`);
      routes.set(route.path, route);
      return () => routes.delete(route.path);
    },
  };
  const ctx = { get: (name) => (name === 'webServer' ? server : undefined) };

  const disposeFirst = apply(ctx);
  assert.equal(routes.size, 1, 'the first apply registers the route once');

  // Second apply in the same process must not throw, and must not double-register.
  const disposeSecond = apply(ctx);
  assert.equal(routes.size, 1, 'a repeated apply leaves exactly one route');
  assert.equal(typeof disposeSecond, 'function', 'a repeated apply still returns a disposer');

  // The duplicate disposer must not remove the original route.
  disposeSecond();
  assert.equal(routes.size, 1, 'disposing the duplicate apply keeps the original route');

  // The owner still cleans up.
  disposeFirst();
  assert.equal(routes.size, 0, 'the owning disposer removes the route');
}

{
  // A route owned by someone else (not this module) is tolerated, not fatal.
  const { apply } = await import('../index.js');
  const routes = new Map();
  const foreign = () => {};
  routes.set('/api/vendor-quick-switch/magpie-quotas', { path: '/api/vendor-quick-switch/magpie-quotas' });
  const server = {
    register(route) {
      if (routes.has(route.path)) throw new Error(`webserver: duplicate ${route.kind} route "${route.path}"`);
      routes.set(route.path, route);
      return () => routes.delete(route.path);
    },
  };
  const ctx = { get: (name) => (name === 'webServer' ? server : undefined) };
  assert.doesNotThrow(() => apply(ctx), 'a foreign owner of the same path must not fail the plugin');
  assert.equal(routes.size, 1, 'the foreign route is left alone');
  void foreign;
}

console.log('vendor quick switch: Magpie host discovery, privacy, and trust tests passed');
