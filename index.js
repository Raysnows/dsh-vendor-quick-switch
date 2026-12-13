import { createMagpieQuotaReader, isTrustedRequest, MAGPIE_ROUTE } from './magpie.js';

export const inject = ['webServer'];

/**
 * Optional same-origin Magpie bridge. The model switcher itself needs no Host
 * service; when Magpie is absent this route simply answers with no providers.
 *
 * Idempotent on purpose. The Host calls `apply` once per load, but a reload can
 * compose the same bundle twice (the plugin manager reinstalls it, a profile
 * patch inserts it again, or the loader retries after a failed start). The
 * webserver refuses a second `exact` route for the same path with
 * `webserver: duplicate exact route "..."`, which did not just log a warning:
 * the throw escaped `apply`, the plugin was reported as failed, and the whole
 * plugin list showed 异常 until the next restart.
 *
 * The fix is to treat "this route is already mine" as success. Registration
 * returns a disposer, so the first owner keeps it; a re-entrant apply hands back
 * a disposer of its own that simply does nothing, and the original route keeps
 * serving. That keeps the route available exactly once no matter how many times
 * the module is composed.
 */
export function apply(ctx) {
  const server = ctx.get('webServer');
  if (!server || typeof server.register !== 'function') return undefined;

  /* Claimed by a previous apply in this process: reuse it instead of throwing. */
  const claimed = claimedRoutes.get(server);
  if (claimed !== undefined && claimed.has(MAGPIE_ROUTE)) {
    return () => {
      /* The owner disposes the real route; a duplicate apply owns nothing. */
    };
  }

  const readQuotas = createMagpieQuotaReader();
  let dispose;
  try {
    dispose = server.register({
      name: 'dsh-vendor-quick-switch-magpie',
      kind: 'exact',
      path: MAGPIE_ROUTE,
      handler: async (req, res) => {
        const send = (status, payload) => {
          const body = JSON.stringify(payload);
          res.writeHead(status, {
            'content-type': 'application/json; charset=utf-8',
            'content-length': Buffer.byteLength(body),
            'cache-control': 'no-store',
          });
          res.end(req.method === 'HEAD' ? undefined : body);
        };
        if (!isTrustedRequest(req)) return send(403, { ok: false, providers: [] });
        if (!['GET', 'HEAD'].includes(String(req.method ?? 'GET').toUpperCase())) {
          return send(405, { ok: false, providers: [] });
        }
        return send(200, await readQuotas());
      },
    });
  } catch (error) {
    /* Someone outside this module already owns the path. Losing the race is not a
     * failure of this plugin: the route exists, which is all this half promises. */
    if (String(error?.message ?? '').includes('duplicate')) {
      rememberClaim(server, MAGPIE_ROUTE);
      return () => {};
    }
    throw error;
  }

  rememberClaim(server, MAGPIE_ROUTE);
  return () => {
    claimedRoutes.get(server)?.delete(MAGPIE_ROUTE);
    dispose();
  };
}

/**
 * Routes this module has already taken, per webserver instance.
 *
 * Keyed by the instance (not by path) so two Harness homes in one process — the
 * smoke harness composes several — never mistake each other's routes for their
 * own. A WeakMap keeps the bookkeeping from outliving the server it describes.
 */
const claimedRoutes = new WeakMap();

function rememberClaim(server, routePath) {
  let entry = claimedRoutes.get(server);
  if (entry === undefined) {
    entry = new Set();
    claimedRoutes.set(server, entry);
  }
  entry.add(routePath);
}
