const headers = {
  'Cache-Control': 'private, no-store',
  'Content-Type': 'text/plain; charset=utf-8',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': 'noindex, nofollow',
};

export default {
  async fetch(request, _env, context) {
    const reply = (status, message, extra = {}) => new Response(request.method === 'HEAD' ? null : message, {
      status, headers: { ...headers, ...extra },
    });

    // Worker-level Access supplies the trusted context. Client headers cannot substitute for it.
    if (!context?.access) return reply(403, 'Accès TESTv1 refusé.\n');

    let identity;
    try { identity = await context.access.getIdentity(); }
    catch { return reply(503, 'Vérification de la session indisponible.\n'); }
    if (typeof identity?.email !== 'string' || !identity.email.trim()) return reply(403, 'Accès TESTv1 refusé.\n');

    if (new URL(request.url).pathname !== '/') return reply(404, 'Page introuvable.\n');
    if (request.method !== 'GET' && request.method !== 'HEAD') return reply(405, 'Méthode refusée.\n', { Allow: 'GET, HEAD' });
    return reply(200, 'TESTv1 — Authentification Cloudflare Access confirmée.\n');
  },
};
