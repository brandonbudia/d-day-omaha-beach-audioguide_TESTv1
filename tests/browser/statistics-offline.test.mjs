import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import test from 'node:test';
import { buildEditorialCandidate } from '../../tools/editorial/candidate-build.ts';
import { editorialCatalog } from '../../tools/editorial/catalogue.ts';
import { createDraft } from '../../tools/editorial/draft.mjs';
import { startEditorialPreview } from '../../tools/editorial/serve.ts';
import { serveStatisticsAdmin, serveStatisticsPublic } from '../../tools/editorial/statistics.ts';
import { launchChrome, until } from './chrome.mjs';
import { offlineProof, recordAudio } from './offline-scenario.mjs';

const migration = new URL('../../tools/editorial/d1-statistics/0001_statistics.sql', import.meta.url);

function database(sqlite) {
  const wrap = (query, parameters = []) => ({
    bind: (...values) => wrap(query, values),
    first: async () => sqlite.prepare(query).get(...parameters) ?? null,
    results: () => sqlite.prepare(query).all(...parameters),
  });
  return {
    prepare: wrap,
    async batch(statements) {
      sqlite.exec('BEGIN IMMEDIATE');
      try {
        const results = statements.map((statement) => ({ success: true, results: statement.results() }));
        sqlite.exec('COMMIT');
        return results;
      } catch (error) { sqlite.exec('ROLLBACK'); throw error; }
    },
  };
}

async function filePaths(root, prefix = '') {
  const entries = await readdir(join(root, prefix), { withFileTypes: true });
  return (await Promise.all(entries.map((entry) => {
    const path = prefix + entry.name;
    return entry.isDirectory() ? filePaths(root, path + '/') : path;
  }))).flat();
}

function queuedInBrowser() {
  return indexedDB.databases().then((items) => {
    if (!items.some(({ name }) => name === 'dday-visit-statistics-v1')) return [];
    return new Promise((resolve, reject) => {
      const request = indexedDB.open('dday-visit-statistics-v1');
      request.onerror = reject;
      request.onsuccess = () => {
        const db = request.result;
        const records = db.transaction('events').objectStore('events').getAll();
        records.onerror = reject;
        records.onsuccess = () => { resolve(records.result); db.close(); };
      };
    });
  });
}

test('Chrome preserves offline listening over a full reopen and a lost acknowledgement', { timeout: 120000 }, async (context) => {
  const temp = await realpath(tmpdir());
  const directory = await mkdtemp(join(temp, 'dday-browser-statistics-'));
  const sqlite = new DatabaseSync(':memory:');
  let browser, preview, server;
  try {
    sqlite.exec(await readFile(migration, 'utf8'));
    const db = database(sqlite);
    const output = join(directory, 'candidate');
    await buildEditorialCandidate({
      outputDirectory: output, draft: createDraft(editorialCatalog), fixtureAudio: ['fr/10'],
      mediaPath: async () => assert.fail('Unexpected proposed media'),
    });
    preview = await startEditorialPreview(output, await filePaths(output));
    let origin;
    let disconnected = false;
    let loseResponse = false;
    let responseLost = false;
    const sent = new Map();
    server = createServer((incoming, outgoing) => {
      void (async () => {
        const url = new URL(incoming.url, origin);
        let response;
        if (url.pathname === '/api/statistics') {
          if (disconnected) { outgoing.writeHead(503, { 'Retry-After': '1' }).end(); return; }
          const headers = new Headers(incoming.headers);
          const chunks = [];
          for await (const chunk of incoming) chunks.push(chunk);
          const body = chunks.length ? Buffer.concat(chunks).toString('utf8') : undefined;
          if (body) {
            for (const event of JSON.parse(body).events) sent.set(event.id, (sent.get(event.id) ?? 0) + 1);
          }
          response = await serveStatisticsPublic(new Request(url, { method: incoming.method, headers, body }), db);
          if (loseResponse && body && response.status === 200) {
            loseResponse = false;
            responseLost = true;
            outgoing.destroy();
            return;
          }
        } else {
          const headers = incoming.headers.range ? { Range: incoming.headers.range } : {};
          response = await fetch(new URL(url.pathname + url.search, preview.origin), { method: incoming.method, headers });
        }
        outgoing.writeHead(response.status, Object.fromEntries(response.headers));
        if (response.body) Readable.fromWeb(response.body).pipe(outgoing);
        else outgoing.end();
      })().catch(() => { if (!outgoing.headersSent) outgoing.writeHead(500).end(); else outgoing.destroy(); });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${server.address().port}`;
    const settings = await serveStatisticsAdmin(new Request(origin + '/api/statistics', {
      method: 'PUT', headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true, retentionDays: 90 }),
    }), db, { allowEnable: true });
    assert.equal(settings.status, 200);

    const openBrowser = () => launchChrome({ profile: join(directory, 'chrome-profile'), origin, install: recordAudio });
    browser = await openBrowser();
    let tab = await browser.openTab();
    const choose = (label) => tab.waitFor((label) => {
      const disclosure = document.querySelector('.museum-statistics-disclosure');
      if (!disclosure) return false;
      if (disclosure.getAttribute('aria-expanded') !== 'true') {
        disclosure.click();
        return false;
      }
      const option = [...document.querySelectorAll('.museum-statistics-actions button')]
        .find((button) => button.textContent === label);
      if (!option) return false;
      option.click();
      return true;
    }, label);
    await tab.navigate('/?hl=fr');
    await choose('Refuser');
    await tab.navigate('/stop/10?hl=fr');
    await tab.waitFor(() => Boolean(document.querySelector('.museum-piece-listen')));
    assert.deepEqual(await tab.evaluate(queuedInBrowser), []);
    assert.equal(sent.size, 0);

    await tab.navigate('/?hl=fr');
    await choose('Accepter');
    await tab.waitFor(async () => (await navigator.serviceWorker.getRegistration())?.active?.state === 'activated');
    await tab.reload();
    await tab.waitFor(() => navigator.serviceWorker.controller?.state === 'activated');
    await tab.click('.offline-manager summary');
    await tab.click('.offline-manager button', 'Télécharger cette langue');
    await tab.waitFor(() => document.querySelector('.offline-manager')?.innerText.includes('Visite prête hors connexion'));

    async function listen(tab) {
      await tab.navigate('/stop/10?hl=fr');
      await tab.click('.museum-piece-listen');
      const start = await tab.waitFor(() => {
        const audio = window.__ddayFixtureAudio?.find((item) => !item.paused && !item.error);
        return audio && { position: audio.currentTime };
      });
      await tab.waitFor((position) => window.__ddayFixtureAudio?.some((audio) => !audio.paused &&
        audio.currentTime >= position + 1.2 && !audio.error && audio.webkitAudioDecodedByteCount > 0), start.position);
      await tab.click('.player-play-button');
      await tab.waitFor(() => window.__ddayFixtureAudio?.every((audio) => audio.paused));
    }

    await listen(tab);
    disconnected = true;
    await tab.offline(true);
    await offlineProof(tab, '/stats-offline-check');
    await listen(tab);
    const pending = await until(async () => {
      const rows = await tab.evaluate(queuedInBrowser);
      return rows.some(({ kind, network }) => kind === 'listen' && network === 'offline') && rows;
    }, 'écoute hors connexion persistée');
    const offlineEvents = pending.filter(({ kind, network }) => kind === 'listen' && network === 'offline');
    const listenId = offlineEvents[0].id;
    const offlineMilliseconds = offlineEvents.reduce((sum, item) => sum + item.milliseconds, 0);
    assert(offlineMilliseconds >= 900);

    await browser.close();
    browser = await openBrowser();
    tab = await browser.openTab();
    await tab.offline(true);
    await tab.navigate('/?hl=fr');
    await tab.waitFor(() => navigator.onLine === false && Boolean(document.querySelector('#welcome-title')));
    assert((await tab.evaluate(queuedInBrowser)).some(({ id }) => id === listenId));
    await tab.navigate('/stop/10?hl=fr');
    await tab.waitFor(() => Boolean(document.querySelector('.museum-piece-listen')));

    loseResponse = true;
    disconnected = false;
    await tab.offline(false);
    await until(() => responseLost, 'première réception confirmée en base avec réponse perdue');
    await tab.reload();
    await until(() => (sent.get(listenId) ?? 0) >= 2, 'retransmission du même identifiant');
    await until(async () => !(await tab.evaluate(queuedInBrowser)).some(({ id }) => id === listenId), 'retrait après confirmation');
    const sibling = await browser.openTab();
    await sibling.navigate('/stop/10?hl=fr');
    await sibling.waitFor(() => Boolean(document.querySelector('.museum-piece-listen')));
    const day = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Paris' }).format(new Date());
    const report = await (await serveStatisticsAdmin(new Request(origin + `/api/statistics?start=${day}&end=${day}`), db)).json();
    const offline = report.timeline.find(({ network }) => network === 'offline');
    const online = report.timeline.find(({ network }) => network === 'online');
    assert.equal(offline.listenMs, offlineMilliseconds);
    assert.equal(offline.starts, 1);
    assert.equal(online.starts, 1);
    assert.equal(report.timeline.reduce((sum, item) => sum + item.sessions, 0), 1);
    assert.equal(sqlite.prepare('SELECT count(*) AS total FROM statistics_receipt WHERE id = ?').get(listenId).total, 1);
    context.diagnostic(`Écoute hors connexion : ${offline.listenMs} ms, ${sent.get(listenId)} transmissions, 1 reçu, 1 session totale.`);

    await tab.navigate('/?hl=fr');
    await choose('Retirer mon accord');
    await until(async () => (await tab.evaluate(queuedInBrowser)).length === 0, 'file effacée après retrait');
  } finally {
    try { await browser?.close(); }
    finally {
      server?.closeAllConnections();
      if (server?.listening) await new Promise((resolve) => server.close(resolve));
      await preview?.close();
      sqlite.close();
      const owned = await realpath(directory);
      assert.equal(dirname(owned), temp);
      assert(basename(owned).startsWith('dday-browser-statistics-'));
      await rm(owned, { recursive: true, maxRetries: 3 });
    }
  }
});
