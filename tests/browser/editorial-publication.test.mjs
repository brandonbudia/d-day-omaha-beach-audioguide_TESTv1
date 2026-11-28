import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { PNG } from 'pngjs';
import { buildEditorialCandidate } from '../../tools/editorial/candidate-build.ts';
import { startEditorialServer } from '../../tools/editorial/serve.ts';
import { launchChrome } from './chrome.mjs';

function approveConfirmations() {
  window.editorialConfirmations = [];
  window.confirm = (message) => { window.editorialConfirmations.push(message); return true; };
}

async function selectFile(tab, path) {
  const { root } = await tab.send('DOM.getDocument');
  const { nodeId } = await tab.send('DOM.querySelector', { nodeId: root.nodeId, selector: '#media-file' });
  assert(nodeId);
  await tab.send('DOM.setFileInputFiles', { nodeId, files: [path] });
}

async function fillTitle(tab, title) {
  await tab.evaluate(() => document.querySelector('input[name="title"]').select());
  await tab.send('Input.insertText', { text: title });
  await tab.click('#save');
  await tab.waitFor((title) => document.querySelector('#station-heading').textContent === title &&
    document.querySelector('#storage-status').textContent === 'Brouillon enregistré sur ce poste.', title);
}

async function capture(tab, basename) {
  if (!process.env.EDITORIAL_CAPTURE_DIR) return;
  const { data } = await tab.send('Page.captureScreenshot', { format: 'webp', quality: 94, fromSurface: true });
  await writeFile(join(process.env.EDITORIAL_CAPTURE_DIR, basename + '.webp'), Buffer.from(data, 'base64'));
}

test('Chrome previews, activates, and restores real isolated Vite builds while keeping a failed build inactive', { timeout: 120000 }, async (context) => {
  const temp = await realpath(tmpdir());
  const directory = await mkdtemp(join(temp, 'dday-browser-editorial-publish-'));
  let server, browser;
  try {
    server = await startEditorialServer(0, {
      workspaceDirectory: join(directory, 'atelier'),
      codeRevision: 'fixture',
      build: async (input) => {
        if (input.draft.stations.some(({ title }) => title === 'Échec de recette')) {
          throw new Error('Échec intentionnel au stade du build');
        }
        return buildEditorialCandidate({ ...input, fixtureAudio: ['fr/10'] });
      },
    });
    const openBrowser = () => launchChrome({ profile: join(directory, 'chrome-profile'), origin: server.origin, width: 1440, height: 980, install: approveConfirmations });
    browser = await openBrowser();
    let tab = await browser.openTab();
    await tab.navigate();
    await tab.waitFor(() => document.querySelectorAll('#stations button').length === 22);
    await tab.click('#add');
    await fillTitle(tab, 'Pièce de recette A');
    await tab.click('#up');
    await tab.waitFor(() => document.querySelector('#order-label').textContent === 'Position 22 sur 23');
    const imagePath = join(directory, 'couverture.png');
    const image = new PNG({ width: 4, height: 4 });
    image.data.fill(220);
    await writeFile(imagePath, PNG.sync.write(image));
    await tab.click('#media-panel summary');
    await selectFile(tab, imagePath);
    await tab.click('#media-credit');
    await tab.send('Input.insertText', { text: 'Image de recette' });
    await tab.click('#media-form button');
    await tab.waitFor(() => document.querySelector('#proposed').textContent.includes('Image de recette') &&
      document.querySelector('#preview-image').naturalWidth === 4 &&
      document.querySelector('#storage-status').textContent === 'Brouillon enregistré sur ce poste.');

    await browser.close();
    browser = await openBrowser();
    tab = await browser.openTab();
    await tab.navigate();
    await tab.waitFor(() => document.querySelectorAll('#stations button').length === 23);
    await tab.click('[data-station="23"]');
    await tab.waitFor(() => document.querySelector('#station-heading').textContent === 'Pièce de recette A' &&
      document.querySelector('#preview-image').naturalWidth === 4);
    await tab.click('#publication summary');
    await tab.click('#validate-draft');
    await tab.waitFor(() => document.querySelector('#publication-status').textContent.includes('terminées'));

    async function prepare() {
      await tab.click('#prepare-release');
      return tab.waitFor(() => document.querySelector('#publication-status').textContent.includes('est prêt') &&
        document.querySelector('#version-list').value);
    }
    async function activate() {
      await tab.click('#activate-release');
      await tab.waitFor(() => document.querySelector('#publication-status').textContent.startsWith('Version locale active'));
    }
    async function viewVersion(title) {
      await tab.click('#preview-release');
      const url = await tab.waitFor(() => {
        const link = document.querySelector('#preview-link');
        return !link.hidden && link.href;
      });
      assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
      assert.notEqual(new URL(url).origin, server.origin);
      const preview = await browser.openTab();
      try {
        await preview.send('Page.navigate', { url: new URL('/stop/23?hl=fr', url).href });
        await preview.waitFor((title) => document.querySelector('.museum-piece-heading h2')?.textContent === title &&
          document.querySelector('.museum-piece-cover img')?.naturalWidth === 4, title);
        assert.equal(await preview.evaluate(() => Boolean(document.querySelector('.museum-editorial-sign-in'))), false);
        assert.equal(await preview.evaluate(async () => (await fetch('/api/studio')).status), 404);
        await capture(preview, 'apercu-audioguide');
      } finally { await preview.close(); }
    }
    const a = await prepare();
    await viewVersion('Pièce de recette A');
    await activate();
    await fillTitle(tab, 'Pièce de recette B');
    const b = await prepare();
    assert.notEqual(a, b);
    await activate();
    await viewVersion('Pièce de recette B');
    await fillTitle(tab, 'Échec de recette');
    await tab.click('#prepare-release');
    await tab.waitFor(() => document.querySelector('#publication-status').textContent.includes('dernière version active'));
    assert.equal(await tab.evaluate(async () => (await (await fetch('/api/studio')).json()).active), b);
    await tab.evaluate((id) => {
      const list = document.querySelector('#version-list');
      list.value = id;
      list.dispatchEvent(new Event('change', { bubbles: true }));
    }, a);
    await activate();
    assert.equal(await tab.evaluate(async () => (await (await fetch('/api/studio')).json()).active), a);
    assert.equal(await tab.evaluate(() => window.editorialConfirmations.length), 3);
    await viewVersion('Pièce de recette A');
    await tab.click('#auto-save');
    await tab.evaluate(() => document.querySelector('input[name="title"]').select());
    await tab.send('Input.insertText', { text: 'Pièce de recette A' });
    await tab.waitFor(() => document.querySelector('#station-heading').textContent === 'Pièce de recette A' &&
      document.querySelector('#storage-status').textContent === 'Brouillon enregistré sur ce poste.' &&
      document.querySelector('#status').textContent === 'Brouillon enregistré sur ce poste.');

    await tab.send('Page.bringToFront');
    await tab.evaluate(() => scrollTo(0, 0));
    await capture(tab, 'publication-bureau');
    await tab.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
    assert(await tab.evaluate(() => document.documentElement.scrollWidth === document.documentElement.clientWidth));
    await capture(tab, 'publication-mobile');
    context.diagnostic(`${browser.product} · FR10 seule dans les builds, brouillon et couverture récupérés, aperçu réel, A/B, échec simulé, restauration A.`);
  } finally {
    try { await browser?.close(); }
    finally {
      try { await server?.close(); }
      finally {
        const owned = await realpath(directory);
        assert.equal(dirname(owned), temp);
        assert(basename(owned).startsWith('dday-browser-editorial-publish-'));
        await rm(owned, { recursive: true, maxRetries: 3 });
      }
    }
  }
});
