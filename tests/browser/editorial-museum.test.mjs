import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { PNG } from 'pngjs';
import { buildEditorialCandidate } from '../../tools/editorial/candidate-build.ts';
import { LANGUAGES } from '../../tools/editorial/draft.mjs';
import { startEditorialServer } from '../../tools/editorial/serve.ts';
import { launchChrome } from './chrome.mjs';
import { offlineProof } from './offline-scenario.mjs';

test('museum settings reach a compiled visitor version in seven languages and survive offline reload and rollback', { timeout: 120000 }, async () => {
  const temp = await realpath(tmpdir());
  const directory = await mkdtemp(join(temp, 'dday-browser-museum-'));
  let server, browser;
  try {
    server = await startEditorialServer(0, {
      workspaceDirectory: join(directory, 'workspace'),
      codeRevision: 'fixture-museum',
      build: (input) => buildEditorialCandidate({ ...input, fixtureAudio: ['fr/10'] }),
    });
    browser = await launchChrome({
      profile: join(directory, 'chrome-profile'), origin: server.origin, width: 390, height: 844,
      install: () => { window.confirm = () => true; },
    });
    const tab = await browser.openTab();
    const storageSaved = () => document.querySelector('#storage-status')?.textContent === 'Brouillon enregistré sur ce poste.';
    const studio = () => tab.evaluate(async () => (await fetch('/api/studio')).json());
    const settings = '#museum-settings';
    const save = `${settings} button[type=submit]`;
    const museumName = (language) => `Musée d’essai – ${language.toUpperCase()}`;
    const welcome = (language) => `Bienvenue $& ${language.toUpperCase()}`;
    await tab.navigate();
    await tab.click('#publication > summary');
    await tab.click('#persist-draft');
    await tab.waitFor(storageSaved);

    async function prepare() {
      await tab.click('#prepare-release');
      return tab.waitFor(() => document.querySelector('#publication-status')?.textContent.includes('est prêt') &&
        document.querySelector('#version-list').value);
    }

    async function activate() {
      await tab.click('#activate-release');
      await tab.waitFor(() => document.querySelector('#publication-status')?.textContent.startsWith('Version locale active'));
    }

    async function preview() {
      await tab.click('#preview-release');
      const url = await tab.waitFor(() => {
        const link = document.querySelector('#preview-link');
        return !link.hidden && link.href;
      });
      assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
      assert.notEqual(new URL(url).origin, server.origin);
      return url;
    }

    const baseline = await prepare();
    await activate();
    await tab.click(`${settings} > summary`);
    await tab.evaluate((languages) => {
      const form = document.querySelector('#museum-settings form');
      const fill = (name, value) => {
        const input = form.elements.namedItem(name);
        input.value = value;
        input.dispatchEvent(new Event('input', { bubbles: true }));
      };
      for (const language of languages) {
        form.elements.museumLanguage.value = language;
        form.elements.museumLanguage.dispatchEvent(new Event('change', { bubbles: true }));
        fill('name', `Musée d’essai – ${language.toUpperCase()}`);
        fill('welcomeTitle', `Bienvenue $& ${language.toUpperCase()}`);
        fill('hours', `Horaires ${language}`);
        fill('privacy', `Confidentialité ${language}`);
        fill('heroAlt', `Photographie ${language}`);
      }
      form.elements.museumLanguage.value = 'fr';
      form.elements.museumLanguage.dispatchEvent(new Event('change', { bubbles: true }));
      fill('startLabel', 'Découvrir le parcours');
      fill('closure', 'Fermeture de recette');
      fill('primary', '#102030');
      fill('secondary', '#FABE55');
      fill('website', 'https://example.test/musee');
    }, LANGUAGES);
    const fixture = new PNG({ width: 8, height: 5 });
    fixture.data.fill(192);
    const imageBytes = PNG.sync.write(fixture);
    const imageSha = createHash('sha256').update(imageBytes).digest('hex');
    const imagePath = join(directory, 'musee.png');
    await writeFile(imagePath, imageBytes);
    await tab.click(`${settings} details > summary`, 'Logo et photographies');
    const image = '[data-museum-image="hero"]';
    const { root } = await tab.send('DOM.getDocument');
    const { nodeId } = await tab.send('DOM.querySelector', { nodeId: root.nodeId, selector: `${image} input[type=file]` });
    assert(nodeId);
    await tab.send('DOM.setFileInputFiles', { nodeId, files: [imagePath] });
    await tab.click(`${image} input:not([type=file])`);
    await tab.send('Input.insertText', { text: 'Photographie de recette' });
    await tab.click(`${image} button`, 'Joindre l’image');
    await tab.waitFor(() => document.querySelector('[data-museum-image=hero] img').naturalWidth === 8);
    assert(await tab.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await tab.click(save);
    await tab.waitFor(storageSaved);
    assert.equal((await studio()).active, baseline, 'Saving settings does not change the active version.');
    await tab.reload();
    await tab.click(`${settings} > summary`);
    await tab.waitFor((name) => document.querySelector('#museum-settings input[name=name]').value === name, museumName('fr'));
    assert.equal((await studio()).draft.museum.media.hero.sha256, imageSha);

    await tab.click('#publication > summary');
    const candidate = await prepare();
    assert.notEqual(candidate, baseline);
    assert.equal((await studio()).active, baseline, 'Preparing the candidate leaves the active version alone.');
    const candidateUrl = await preview();
    const visitors = await browser.openTab();
    const openLocale = (locale, origin = candidateUrl) => visitors.send('Page.navigate', { url: new URL(`/?hl=${locale}`, origin).href });
    for (const language of LANGUAGES) {
      await openLocale(language);
      await visitors.waitFor(({ language, title }) => document.documentElement.lang === language &&
        document.querySelector('#welcome-title')?.textContent === title, { language, title: welcome(language) });
      const values = await visitors.evaluate(() => ({
        name: document.querySelector('.museum-welcome .museum-eyebrow').textContent,
        hours: document.querySelector('.museum-editorial-details dd').textContent,
        privacy: document.querySelector('.museum-editorial-footer details p').textContent,
        widthFits: document.documentElement.scrollWidth <= innerWidth,
      }));
      assert.deepEqual(values, { name: museumName(language), hours: `Horaires ${language}`, privacy: `Confidentialité ${language}`, widthFits: true });
    }

    await visitors.send('Emulation.setDeviceMetricsOverride', { width: 1366, height: 900, deviceScaleFactor: 1, mobile: false });
    await openLocale('fr');
    await visitors.waitFor(() => document.querySelector('.museum-welcome-photos img')?.naturalWidth === 8 &&
      document.querySelector('.museum-start-visit')?.textContent === 'Découvrir le parcours');
    assert.deepEqual(await visitors.evaluate(() => {
      const paint = (selector) => {
        const { backgroundColor, color } = getComputedStyle(document.querySelector(selector));
        return [backgroundColor, color];
      };
      return {
        primary: paint('.museum-start-visit'), secondary: paint('.museum-editorial-notice'),
        alt: document.querySelector('.museum-welcome-photos img').alt,
      };
    }), {
      primary: ['rgb(16, 32, 48)', 'rgb(255, 255, 255)'], secondary: ['rgb(250, 190, 85)', 'rgb(0, 0, 0)'], alt: 'Photographie fr',
    });
    await visitors.waitFor(async () => (await navigator.serviceWorker.getRegistration())?.active?.state === 'activated');
    await visitors.reload();
    await visitors.waitFor(() => navigator.serviceWorker.controller?.state === 'activated' && Boolean(document.querySelector('.offline-manager summary')));
    await visitors.click('.offline-manager summary');
    await visitors.click('.offline-manager button', 'Télécharger cette langue');
    await visitors.waitFor(() => document.querySelector('.offline-manager')?.innerText.includes('Visite prête hors connexion'));
    assert.equal(await visitors.evaluate(async (sha) => {
      const cached = await caches.match('/images/editorial/' + sha + '.png', { cacheName: 'dday-verified-media-v1' });
      if (!cached || cached.headers.get('x-dday-verified-sha256') !== sha) return null;
      const digest = await crypto.subtle.digest('SHA-256', await cached.arrayBuffer());
      return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
    }, imageSha), imageSha);
    await visitors.offline(true);
    try {
      await offlineProof(visitors, '/mission-12-coupure');
      const before = await visitors.evaluate(() => performance.timeOrigin);
      await visitors.reload();
      await visitors.waitFor((before) => performance.timeOrigin !== before && !navigator.onLine &&
        document.querySelector('#welcome-title')?.textContent === 'Bienvenue $& FR' &&
        document.querySelector('.museum-welcome-photos img')?.naturalWidth === 8, before);
    } finally { await visitors.offline(false); }

    await activate();
    assert.equal((await studio()).active, candidate);
    await tab.evaluate((baseline) => {
      const versions = document.querySelector('#version-list');
      versions.value = baseline;
      versions.dispatchEvent(new Event('change', { bubbles: true }));
    }, baseline);
    await activate();
    assert.equal((await studio()).active, baseline);
    await openLocale('fr', await preview());
    await visitors.waitFor(() => document.querySelector('#welcome-title')?.textContent && !document.querySelector('.museum-editorial-footer'));
    assert.notEqual(await visitors.evaluate(() => document.querySelector('#welcome-title').textContent), welcome('fr'));
    await tab.click(`${settings} button[type=button]`, 'Rétablir tous les paramètres par défaut');
    await tab.click(save);
    await tab.waitFor(storageSaved);
    assert.equal((await studio()).draft.museum, undefined);
  } finally {
    try { await browser?.close(); }
    finally {
      try { await server?.close(); }
      finally {
        const owned = await realpath(directory);
        assert.equal(dirname(owned), temp);
        assert(basename(owned).startsWith('dday-browser-museum-'));
        await rm(owned, { recursive: true, maxRetries: 3 });
      }
    }
  }
});
