function unavailable(status) {
  return Response.json({ error: 'A loja não conseguiu conectar ao servidor de pedidos. Tente novamente.' }, {
    status, headers: { 'Cache-Control': 'no-store' },
  });
}

export default {
  async fetch(request, env) {
    const { pathname, search } = new URL(request.url);
    if (!pathname.startsWith('/api/') && !pathname.startsWith('/painel/imprimir/')) {
      return env.ASSETS.fetch(request);
    }

    let upstream;
    try {
      upstream = new URL(env.BACKEND_ORIGIN);
    } catch {
      return unavailable(503);
    }
    if (upstream.protocol !== 'https:' || upstream.href !== `${upstream.origin}/`) return unavailable(503);

    upstream.pathname = pathname;
    upstream.search = search;
    const headers = new Headers(request.headers);
    headers.delete('host');
    try {
      return await fetch(new Request(upstream, request), { headers, redirect: 'manual', cache: 'no-store' });
    } catch {
      return unavailable(502);
    }
  },
};
