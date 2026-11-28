import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { buildEditorialCandidate } from '../../tools/editorial/candidate-build.ts';
import { startEditorialDemo } from '../../tools/editorial/demo.ts';
import { launchChrome } from './chrome.mjs';

const publicRoot = process.env.DDAY_DEMO_VISITOR_DIR;
const languages = ['fr', 'en', 'de', 'it', 'pl', 'nl', 'es'];

async function capture(tab, name) {
  if (!process.env.EDITORIAL_CAPTURE_DIR) return;
  const { data } = await tab.send('Page.captureScreenshot', { format: 'webp', quality: 94, fromSurface: true });
  await writeFile(join(process.env.EDITORIAL_CAPTURE_DIR, name + '.webp'), Buffer.from(data, 'base64'));
}

async function viewport(tab, width, height) {
  await tab.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
}

async function assertFits(tab, width, selector) {
  await tab.waitFor((width) => innerWidth === width, width);
  const layout = await tab.evaluate((selector) => {
    const element = document.querySelector(selector);
    const rect = element?.getBoundingClientRect();
    return {
      width: document.documentElement.clientWidth,
      scrollWidth: document.documentElement.scrollWidth,
      left: rect?.left, right: rect?.right, elementWidth: rect?.width, elementHeight: rect?.height,
    };
  }, selector);
  assert(layout.scrollWidth <= layout.width + 1, `${width}px ${selector}: ${JSON.stringify(layout)}`);
  assert(layout.elementWidth > 0 && layout.elementHeight > 0 && layout.left >= -1 && layout.right <= width + 1, JSON.stringify(layout));
}

async function status(origin, path = '/api/studio') {
  const response = await fetch(new URL(path, origin), { redirect: 'manual' });
  await response.body?.cancel();
  return response.status;
}

async function fill(tab, selector, value) {
  await tab.click(selector);
  await tab.evaluate((selector) => document.querySelector(selector).select(), selector);
  await tab.send('Input.insertText', { text: value });
}

test('Chrome opens the existing workshop from the local visitor site, protects it, and returns after logout', {
  skip: !publicRoot && 'DDAY_DEMO_VISITOR_DIR must point to a fresh isolated demo visitor build', timeout: 120000,
}, async (context) => {
  const parent = await realpath(tmpdir());
  const directory = await mkdtemp(join(parent, 'dday-browser-editorial-demo-'));
  const previousEnv = process.env.NODE_ENV;
  let demo, browser;
  try {
    const options = {
      publicRoot, visitorPort: 0, editorPort: 0, open: false,
      build: (input) => buildEditorialCandidate({ ...input, fixtureAudio: ['fr/10'] }),
    };
    process.env.NODE_ENV = 'production';
    await assert.rejects(async () => {
      const unexpected = await startEditorialDemo(options);
      await unexpected.close();
    }, /development|développement|production/i);
    process.env.NODE_ENV = 'development';
    demo = await startEditorialDemo(options);
    assert.match(demo.publicOrigin, /^http:\/\/localhost:\d+$/);
    assert.match(demo.editorialOrigin, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.notEqual(demo.publicOrigin, demo.editorialOrigin);
    assert.equal(await status(demo.editorialOrigin), 401);
    assert.equal(await status(demo.editorialOrigin, '/'), 303);
    assert.equal(await status(demo.publicOrigin), 404);
    assert.equal(await status(demo.publicOrigin, '/connexion?demo=1'), 404);
    browser = await launchChrome({ profile: join(directory, 'chrome-profile'), origin: demo.publicOrigin, width: 1440, height: 980 });
    const tab = await browser.openTab();
    await tab.navigate('/?hl=fr');
    await tab.waitFor(() => Boolean(document.querySelector('.museum-start-visit')));
    const signIn = await tab.waitFor(() => document.querySelector('.museum-editorial-sign-in')?.href);
    assert.equal(signIn, new URL('/connexion', demo.editorialOrigin).href);

    for (const width of [768, 390]) {
      await viewport(tab, width, 870);
      for (const language of languages) {
        await tab.navigate(`/?hl=${language}`);
        await tab.waitFor((language) => document.documentElement.lang === language && Boolean(document.querySelector('.museum-editorial-sign-in')), language);
        await assertFits(tab, width, '.museum-editorial-sign-in');
        const label = await tab.evaluate(() => document.querySelector('.museum-editorial-sign-in').textContent.trim());
        assert(label);
      }
      await tab.click('header button[aria-pressed]');
      await tab.waitFor(() => document.documentElement.dataset.theme === 'light');
      await assertFits(tab, width, '.museum-editorial-sign-in');
      await tab.click('header button[aria-pressed]');
      await tab.waitFor(() => document.documentElement.dataset.theme === 'dark');
    }

    const ios = await browser.openTab();
    try {
      await viewport(ios, 390, 870);
      await ios.send('Page.addScriptToEvaluateOnNewDocument', { source: `(${() => {
        window.addEventListener('beforeinstallprompt', (event) => {
          if (!event.isTrusted) return;
          event.preventDefault();
          event.stopImmediatePropagation();
        }, true);
        Object.defineProperty(navigator, 'userAgent', { value: 'iPhone fixture' });
      }})()` });
      await ios.navigate('/?hl=en');
      await ios.waitFor(() => document.querySelector('.museum-install-action')?.getAttribute('aria-haspopup') === 'dialog' &&
        Boolean(document.querySelector('.museum-editorial-sign-in')));
      await ios.click('.museum-install-action', 'Install Audio Guide');
      await ios.waitFor(() => document.querySelector('.pwa-install-dialog')?.open && document.querySelector('.pwa-install-dialog').innerText.includes('Home Screen'));
      await ios.click('.pwa-install-dialog button', 'Close');
      await ios.waitFor(() => !document.querySelector('.pwa-install-dialog').open && document.activeElement?.matches('.museum-install-action'));
    } finally { await ios.close(); }

    await tab.navigate('/?hl=fr');
    await tab.click('.museum-editorial-sign-in');
    await tab.waitFor((origin) => location.origin === origin && location.pathname === '/connexion' &&
      document.querySelector('#demo-form')?.hidden === false && document.querySelector('#connection-demo')?.hidden === false, demo.editorialOrigin);
    assert(await tab.evaluate(() => document.querySelector('#connection-demo')?.textContent.includes('Mode démonstration locale')));
    await assertFits(tab, 390, '#demo-form');
    await capture(tab, 'connexion-mobile');
    await viewport(tab, 1440, 980);
    await capture(tab, 'connexion-bureau');

    await fill(tab, '#demo-user', 'admin');
    await fill(tab, '#demo-password', 'identifiant-de-recette-invalide');
    await tab.click('#demo-form button[type=submit]');
    await tab.waitFor(() => /incorrect|invalide|refus/i.test(document.querySelector('#connection-status').textContent));
    assert.equal(await tab.evaluate(() => document.cookie), '');
    assert.equal(await status(demo.editorialOrigin), 401);

    await fill(tab, '#demo-user', 'admin');
    await fill(tab, '#demo-password', 'admin');
    await tab.click('#demo-form button[type=submit]');
    await tab.waitFor(() => location.pathname === '/' && document.querySelectorAll('#stations button').length === 22);
    assert.equal(await tab.evaluate(async () => (await fetch('/api/studio')).status), 200);
    assert.equal(await tab.evaluate(() => document.cookie), '', 'Editorial JavaScript must not be able to read the session cookie');
    const { cookies } = await tab.send('Network.getCookies', { urls: [demo.editorialOrigin + '/'] });
    const now = Date.now() / 1000;
    assert(cookies.some(({ httpOnly, expires }) => httpOnly && expires > now && expires <= now + 901));
    assert(await tab.evaluate(() => document.querySelector('#editorial-demo')?.hidden === false));
    await capture(tab, 'atelier-authentifie-bureau');
    await viewport(tab, 390, 870);
    await assertFits(tab, 390, '#station-heading');
    await capture(tab, 'atelier-authentifie-mobile');
    await viewport(tab, 1440, 980);

    const title = 'Station fictive · recette de connexion';
    await tab.click('#add');
    await fill(tab, 'input[name="title"]', title);
    await tab.click('#save');
    await tab.waitFor((title) => document.querySelector('#station-heading')?.textContent === title &&
      document.querySelector('#storage-status')?.textContent.includes('Brouillon enregistré'), title);
    const draft = await tab.evaluate(async () => (await (await fetch('/api/studio')).json()).draft);
    assert(draft.stations.some((station) => station.id === '23' && station.title === title));
    await tab.click('#publication summary');
    await tab.click('#prepare-release');
    await tab.waitFor(() => document.querySelector('#publication-status')?.textContent.includes('est prêt'));
    await tab.click('#preview-release');
    const url = await tab.waitFor(() => {
      const link = document.querySelector('#preview-link');
      return !link.hidden && link.href;
    });
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
    assert.equal(await status(url, '/stop/23?hl=fr'), 401);
    const preview = await browser.openTab();
    try {
      const navigation = await preview.send('Page.navigate', { url: new URL('/stop/23?hl=fr', url).href });
      assert.equal(navigation.errorText, undefined);
      await preview.waitFor((title) => document.querySelector('.museum-piece-heading h2')?.textContent === title, title);
      assert.equal(await preview.evaluate(async () => (await fetch('/api/studio')).status), 404);
      assert.equal(await preview.evaluate(async () => (await fetch('/sw.js')).status), 404);
      assert.equal(await preview.evaluate(async () => Boolean(document.getElementById('vite-plugin-pwa:register-sw') ||
        (await navigator.serviceWorker.getRegistration()))), false);
    } finally { await preview.close(); }

    await tab.click('#sign-out');
    await tab.waitFor((origin) => location.origin === origin && Boolean(document.querySelector('.museum-start-visit')), demo.publicOrigin);
    assert.equal(await status(demo.editorialOrigin), 401);
    assert.equal(await status(url, '/stop/23?hl=fr'), 401);
    const signedOut = await tab.send('Network.getCookies', { urls: [demo.editorialOrigin + '/'] });
    assert(!signedOut.cookies.some((cookie) => cookies.some((original) => original.name === cookie.name)), 'Logout must remove the session cookie');
    await tab.click('.museum-editorial-sign-in');
    await tab.waitFor(() => location.pathname === '/connexion' && Boolean(document.querySelector('#demo-form')));
    assert.equal(await tab.evaluate(async () => (await fetch('/api/studio')).status), 401);
    context.diagnostic(`${browser.product} · 7 langues, 2 thèmes, bureau/tablette/mobile, guide iOS (émulation), brouillon et aperçu réels, accès anonyme et mot de passe incorrect refusés, retour public après déconnexion.`);
  } finally {
    if (previousEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousEnv;
    try { await browser?.close(); }
    finally {
      try { await demo?.close(); }
      finally {
        const owned = await realpath(directory);
        assert.equal(dirname(owned), parent);
        assert(basename(owned).startsWith('dday-browser-editorial-demo-'));
        await rm(owned, { recursive: true, maxRetries: 3 });
      }
    }
  }
});
