import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { startEditorialServer } from '../../tools/editorial/serve.ts';
import { launchChrome, until } from './chrome.mjs';

function installStatisticsFixture() {
  const fetchNormally = window.fetch.bind(window);
  const metrics = ['sessions', 'consultations', 'starts', 'completions', 'listenMs', 'downloads', 'cohortCompletions', 'events', 'late'];
  const day = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Paris' }).format(new Date());
  const fixture = [];
  const requests = [];
  let settings = { enabled: false, retentionDays: 90, canEnable: false, privacy: null };
  for (let offset = 0; offset < 40; offset++) {
    const date = new Date(Date.parse(day) - offset * 86_400_000).toISOString().slice(0, 10);
    for (const [index, network] of ['online', 'offline', 'unknown'].entries()) {
      const count = index === 2 ? 1 : (offset * (2 + index) + 7) % 17 + 3;
      fixture.push({
        day: date, network, station: index ? '10' : '01', language: index === 1 ? 'en' : 'fr',
        sessions: count, consultations: 3 * count, starts: 2 * count, completions: count,
        cohortCompletions: count, listenMs: 132_800 * count, downloads: count, late: index ? count : 0, events: 8 * count,
      });
    }
  }
  function summarize(selected, fields) {
    const groups = new Map();
    for (const row of selected) {
      const index = JSON.stringify(fields.map((field) => row[field]));
      if (!groups.has(index)) {
        const group = { day: null, station: null, language: null, network: row.network };
        for (const field of fields) group[field] = row[field];
        for (const metric of metrics) group[metric] = 0;
        groups.set(index, group);
      }
      const group = groups.get(index);
      for (const metric of metrics) group[metric] += row[metric];
    }
    return [...groups.values()];
  }
  window.statisticsTestRequests = requests;
  window.fetch = async (target, options) => {
    const url = new URL(target, location.href);
    if (url.pathname !== '/api/statistics') return fetchNormally(target, options);
    if (options?.method === 'PUT') {
      settings = { ...settings, ...JSON.parse(options.body) };
      return Response.json({ settings });
    }
    const query = Object.fromEntries(url.searchParams);
    requests.push(query);
    const selected = fixture.filter((row) => row.day >= query.start && row.day <= query.end &&
      ['station', 'language', 'network'].every((field) => !query[field] || query[field] === row[field]));
    return Response.json({
      settings, coverage: { firstDay: fixture.at(-1).day, lastDay: day, storageRows: 120,
        rollupCapacity: 100000, retainedReceipts: 680, receiptCapacity: 50000, dailyLimit: 6000, todayReceived: 72 },
      timeline: summarize(selected, ['day', 'network']), stations: summarize(selected, ['station', 'language', 'network']),
      languages: summarize(selected, ['language', 'network']),
    });
  };
}

async function capture(tab, name) {
  if (!process.env.EDITORIAL_CAPTURE_DIR) return;
  await tab.evaluate(() => document.getElementById('statistics-panel').scrollIntoView());
  const { data } = await tab.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
  await writeFile(join(process.env.EDITORIAL_CAPTURE_DIR, name), Buffer.from(data, 'base64'));
}

test('the statistics dashboard renders its four network columns, filters and exports a fixture report on desktop and mobile', { timeout: 60_000 }, async () => {
  const temp = await realpath(tmpdir());
  const directory = await mkdtemp(join(temp, 'dday-browser-statistics-dashboard-'));
  let server, browser;
  try {
    server = await startEditorialServer(0, { workspaceDirectory: join(directory, 'atelier'), codeRevision: 'fixture-statistics' });
    browser = await launchChrome({ profile: join(directory, 'chrome-profile'), origin: server.origin,
      width: 1440, height: 1450, install: installStatisticsFixture });
    const tab = await browser.openTab();
    await tab.navigate();
    await tab.waitFor(() => document.querySelectorAll('#stations button').length === 22);
    await tab.evaluate(async () => {
      const { setupStatisticsDashboard } = await import('/statistics-dashboard.mjs');
      const { stations } = await (await fetch('/catalog.json')).json();
      setupStatisticsDashboard({
        panel: document.getElementById('statistics-panel'),
        stations,
        api: async (path, method, value) => (await fetch('/api/' + path,
          value ? { method, body: JSON.stringify(value) } : undefined)).json(),
      });
    });
    await tab.click('.admin-nav [data-page="statistics"]');
    await tab.waitFor(() => document.querySelectorAll('#statistics-overview tbody tr').length === 8);
    assert.deepEqual(await tab.evaluate(() => Array.from(document.querySelectorAll('#statistics-overview thead th'), (element) => element.innerText)),
      ['Indicateur', 'En ligne', 'Hors connexion', 'Indéterminé', 'Total']);
    assert(await tab.evaluate(() => document.getElementById('statistics-coverage').textContent.includes('Collecte désactivée')));
    assert(await tab.evaluate(() => document.getElementById('statistics-updated').textContent.includes('Dernière actualisation réussie')));
    assert(await tab.evaluate(() => document.getElementById('statistics-explanation').textContent.includes('après reconnexion')));
    assert(await tab.evaluate(() => document.getElementById('statistics-privacy-status').textContent.includes('Aucune validation enregistrée')));
    await capture(tab, 'statistiques-ordinateur.png');

    assert(await tab.evaluate(() => document.querySelector('#statistics-settings').closest('details').open));
    assert.equal(await tab.evaluate(() => document.querySelector('#statistics-settings [name=enabled]').disabled), true);
    await tab.evaluate(() => { document.querySelector('#statistics-settings [name=retentionDays]').value = '30'; });
    await tab.click('#statistics-settings button');
    await tab.waitFor(() => document.getElementById('statistics-settings-status').textContent.includes('enregistrés'));
    await tab.click('#statistics-panel details:has(#statistics-settings) > summary', 'Activation et conservation des statistiques');

    await tab.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 1710, deviceScaleFactor: 1, mobile: true });
    assert(await tab.evaluate(() => document.documentElement.scrollWidth <= 390 &&
      document.querySelector('.statistics-cards').getBoundingClientRect().right <= 390));
    await capture(tab, 'statistiques-mobile.png');
    await tab.evaluate(() => {
      const filters = document.getElementById('statistics-filters').elements;
      filters.period.value = 'week';
      filters.language.value = 'en';
      filters.network.value = 'offline';
      filters.compare.checked = true;
    });
    await tab.click('#statistics-filters button');
    await tab.waitFor(() => document.getElementById('statistics-comparison').textContent.includes('Période précédente'));
    const queries = await tab.evaluate(() => window.statisticsTestRequests.slice(-2));
    assert.equal(queries.length, 2);
    assert(queries.every((query) => query.language === 'en' && query.network === 'offline'));
    assert(queries[1].end < queries[0].start);
    const [online, offline, unknown, total] = await tab.evaluate(() =>
      Array.from(document.querySelectorAll('#statistics-overview tbody tr:first-child td'), (cell) => cell.textContent));
    assert.deepEqual([online, unknown], ['—', '—']);
    assert.equal(offline, total);
    await tab.send('Emulation.clearDeviceMetricsOverride');
    await tab.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: directory });
    await tab.evaluate(() => { document.querySelector('#statistics-export select').value = 'days'; });
    await tab.click('#statistics-export button');
    const name = await until(async () => {
      const error = tab.events.find(({ type }) => type === 'Runtime.exceptionThrown');
      if (error) throw new Error(error.data.exceptionDetails.exception?.description ?? error.data.exceptionDetails.text);
      return (await readdir(directory)).find((file) => file.endsWith('.csv'));
    }, 'Export CSV téléchargé');
    const csv = await readFile(join(directory, name), 'utf8');
    assert(csv.startsWith('\uFEFF'));
    assert.match(csv, /"En ligne";"Hors connexion";"Indéterminé";"Total"/);
    assert.match(csv, /"Langue \(filtre\)"/);
    assert.equal(csv.trimEnd().split('\r\n').length, 1 + 7 * 8);
  } finally {
    try { await browser?.close(); }
    finally {
      try { await server?.close(); }
      finally {
        const owned = await realpath(directory);
        assert.equal(dirname(owned), temp);
        assert(basename(owned).startsWith('dday-browser-statistics-dashboard-'));
        await rm(owned, { recursive: true, maxRetries: 3 });
      }
    }
  }
});
