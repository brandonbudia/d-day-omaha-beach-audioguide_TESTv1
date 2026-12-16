import assert from 'node:assert/strict';
import test from 'node:test';
import visitor from '../tools/editorial/cloudflare-visitor';
import { visitorAssetsWithStatistics, statisticsCollectorBinding } from '../tools/editorial/visitor-assets';

test('only the public statistics route can invoke the isolated collector; previews remain unmeasured', async () => {
  const site = 'dday-audioguide-testv1.brandonbudia19.workers.dev';
  const seen: string[] = [];
  const env = {
    ASSETS: { fetch: async () => new Response('asset') },
    STATISTICS_COLLECTOR: { fetch: async (request: Request) => {
      seen.push(new URL(request.url).pathname);
      return Response.json({ enabled: true, epoch: 2 });
    } },
  };
  for (const host of ['22334455-' + site, 'candidate-' + site]) {
    const result = await visitor.fetch(new Request(`https://${host}/api/statistics`), env);
    assert.deepEqual(await result.json(), { enabled: false, epoch: 0 });
  }
  const publicConfig = await visitor.fetch(new Request(`https://${site}/api/statistics`), env);
  assert.deepEqual(await publicConfig.json(), { enabled: true, epoch: 2 });
  assert.equal(await (await visitor.fetch(new Request(`https://${site}/api/draft`), env)).text(), 'asset');
  assert.deepEqual(seen, ['/api/statistics']);
  assert.deepEqual(visitorAssetsWithStatistics(true).run_worker_first, ['/audio/*', '/api/statistics']);
  assert.deepEqual(visitorAssetsWithStatistics(false).run_worker_first, ['/audio/*']);
  assert.equal(statisticsCollectorBinding.entrypoint, 'StatisticsCollector');
});
