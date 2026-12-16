import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { startEditorialServer } from '../../tools/editorial/serve.ts';
import { launchChrome } from './chrome.mjs';

const original = 'Le 6 juin 1944, à Omaha Beach, la 29e division a traversé une plage longue de 8 kilomètres.';
const correction = 'On 6 June 1944, the 29th Division crossed an eight-kilometre beach at Omaha Beach.';

async function set(tab, selector, value, type = 'input') {
  await tab.evaluate(({ selector, value, type }) => {
    const control = document.querySelector(selector);
    control.value = value;
    control.dispatchEvent(new Event(type, { bubbles: true }));
  }, { selector, value, type });
}

async function capture(tab, name) {
  if (!process.env.EDITORIAL_CAPTURE_DIR) return;
  await tab.evaluate(() => document.getElementById('narration-studio').scrollIntoView());
  const { data } = await tab.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
  await writeFile(join(process.env.EDITORIAL_CAPTURE_DIR, name), Buffer.from(data, 'base64'));
}

test('the studio saves independent narration and glossary entries through the normal editor', { timeout: 60_000 }, async () => {
  const temp = await realpath(tmpdir());
  const directory = await mkdtemp(join(temp, 'dday-browser-studio-'));
  let server, browser;
  try {
    server = await startEditorialServer(0, { workspaceDirectory: join(directory, 'atelier'), codeRevision: 'studio-fixture' });
    browser = await launchChrome({ profile: join(directory, 'chrome-profile'), origin: server.origin,
      width: 1440, height: 1100, install: () => { window.confirm = () => true; } });
    const tab = await browser.openTab();
    const saved = () => document.querySelector('#storage-status')?.textContent === 'Brouillon enregistré sur ce poste.';
    const status = () => tab.evaluate(() => document.querySelector('#studio-language-status').textContent);
    const studio = () => tab.evaluate(async () => (await (await fetch('/api/studio')).json()).draft);
    await tab.navigate();
    await tab.waitFor(() => document.querySelectorAll('#stations button').length === 22);
    await tab.click('#add');
    await tab.waitFor(() => document.querySelectorAll('#stations button').length === 23 && document.querySelector('#storage-status')?.textContent === 'Brouillon enregistré sur ce poste.');
    await tab.click('#narration-studio > summary');
    await set(tab, '#studio-narration', original);
    await tab.click('#studio-narration-form button[type=submit]');
    await tab.waitFor(saved);
    await set(tab, '#studio-language', 'en', 'change');
    await set(tab, '#studio-narration', correction);
    await set(tab, '#studio-narration-status', 'validated', 'change');
    await tab.click('#studio-narration-form button[type=submit]');
    await tab.waitFor(saved);
    assert.match(await status(), /Validé/);
    await tab.click('#studio-glossary > summary');
    await set(tab, '#studio-glossary-term', 'Omaha Beach');
    await set(tab, '#studio-glossary-pronunciation', 'O-ma-ha Beach');
    await tab.click('#studio-glossary-preserve');
    await tab.click('#studio-glossary-form button[type=submit]');
    await tab.waitFor(saved);
    const draft = await studio();
    assert.equal(draft.stations.find(({ id }) => id === '23').studio.narrations.fr.text, original);
    assert.equal(draft.stations.find(({ id }) => id === '23').studio.narrations.en.text, correction);
    assert.equal(draft.studio.glossary[0].pronunciations.fr, 'O-ma-ha Beach');
    assert.equal(draft.studio.glossary[0].preserve, true);
    await tab.click('#studio-french-reference > summary');
    await capture(tab, 'studio-ordinateur.png');
    await tab.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 1180, deviceScaleFactor: 1, mobile: true });
    assert(await tab.evaluate(() => document.documentElement.scrollWidth <= 390));
    await capture(tab, 'studio-mobile.png');
    await tab.navigate();
    await tab.waitFor(() => document.querySelectorAll('#stations button').length === 23);
    await tab.click('#stations button[data-station="23"]');
    await tab.click('#narration-studio > summary');
    assert.equal(await tab.evaluate(() => document.querySelector('#studio-narration').value), original);
    await set(tab, '#studio-language', 'en', 'change');
    assert.equal(await tab.evaluate(() => document.querySelector('#studio-narration').value), correction);
    await set(tab, '#studio-narration', 'Modification à annuler');
    await tab.click('#studio-discard');
    assert.equal(await tab.evaluate(() => document.querySelector('#studio-narration').value), correction);
  } finally {
    try { await browser?.close(); }
    finally {
      try { await server?.close(); }
      finally {
        const owned = await realpath(directory);
        assert.equal(dirname(owned), temp);
        assert(basename(owned).startsWith('dday-browser-studio-'));
        await rm(owned, { recursive: true, maxRetries: 3 });
      }
    }
  }
});
