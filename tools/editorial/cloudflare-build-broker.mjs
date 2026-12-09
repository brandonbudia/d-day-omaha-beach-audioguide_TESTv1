const origin = 'https://dday-editorial-builder-testv1.brandonbudia19.workers.dev';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.origin !== origin || !url.pathname.startsWith('/builds/')) return new Response('Not found', { status: 404 });
    return env.EDITORIAL_BUILDS.fetch(request);
  },
};
