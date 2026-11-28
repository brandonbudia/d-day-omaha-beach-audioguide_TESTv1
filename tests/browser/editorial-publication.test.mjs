import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { PNG } from 'pngjs';
import { buildEditorialCandidate } from '../../tools/editorial/candidate-build.ts';
import { startEditorialServer } from '../../tools/editorial/serve.ts';
import { launchChrome } from './chrome.mjs';
import { offlineProof, recordAudio } from './offline-scenario.mjs';

const addedStation = '23';
const testWords = ['Parcours', 'fictif'];

function approveConfirmations() {
  window.editorialConfirmations = [];
  window.confirm = (message) => { window.editorialConfirmations.push(message); return true; };
}

async function saveTestTranscript(tab, audioSha256) {
  await tab.click('#language-panel summary');
  await tab.click('#transcript-add');
  await tab.evaluate(({ words, audioSha256 }) => {
    const row = '#transcript-rows fieldset';
    const fields = {
      [`${row} > label > textarea`]: words.join(' ') + '.',
      [`${row} .transcript-bounds > label:first-child input`]: '0',
      [`${row} .transcript-bounds > label:last-child input`]: '4',
    };
    for (const [selector, value] of Object.entries(fields)) {
      const element = document.querySelector(selector);
      element.value = value;
      element.dispatchEvent(new Event('input', { bubbles: true }));
    }
    const file = new File([JSON.stringify({ mode: 'words', audioSha256, language: 'fr',
      engine: { id: 'fixture', version: '1' },
      items: words.map((text, index) => ({ text, timing: { startSeconds: index * 2, endSeconds: (index + 1) * 2 - .1 } })),
    })], 'observations.json', { type: 'application/json' });
    const data = new DataTransfer();
    data.items.add(file);
    document.querySelector('#alignment-file').files = data.files;
  }, { words: testWords, audioSha256 });
  await tab.click('#alignment-panel summary');
  await tab.click('#alignment-form button[type="submit"]');
  await tab.waitFor(() => document.querySelector('#alignment-report').textContent.startsWith('2/2 éléments horodatés'));
  await tab.click('#alignment-apply');
  await tab.click('#transcript-rows fieldset details summary');
  await tab.evaluate(() => {
    const element = document.querySelector('#transcript-rows fieldset details textarea');
    const words = JSON.parse(element.value);
    if (words[1]?.endSeconds !== 3.9) throw new Error('Timing import missing');
    words[1].endSeconds = 4;
    element.value = JSON.stringify(words);
    element.dispatchEvent(new Event('input', { bubbles: true }));
    const review = document.querySelector('#transcript-review');
    review.value = 'validated';
    review.dispatchEvent(new Event('change', { bubbles: true }));
  });
  assert(await tab.evaluate(() => document.querySelector('#transcript-form').checkValidity()), 'The transcript form accepts the fixture times.');
  await tab.click('#transcript-save');
  const saveState = await tab.waitFor(() => {
    const result = document.querySelector('#transcript-status');
    const storage = document.querySelector('#storage-status').textContent;
    if (result.hasAttribute('data-error')) return result.textContent;
    return result.textContent.startsWith('Transcription enregistrée.') && !storage.includes('Enregistrement du brouillon…') && storage;
  });
  assert.equal(saveState, 'Brouillon enregistré sur ce poste.');
  const saved = await tab.evaluate(async (id) => {
    const { draft } = await (await fetch('/api/studio')).json();
    return draft?.stations.find((station) => station.id === id)?.transcripts?.fr;
  }, addedStation);
  assert.equal(saved?.review, 'validated');
  assert.equal(saved.audioSha256, audioSha256);
  assert.equal(saved.segments[0].wordTimings[1].endSeconds, 4);
}

async function saveTestTranslation(tab) {
  await tab.evaluate(() => {
    const language = document.querySelector('#editor-language');
    language.value = 'en';
    language.dispatchEvent(new Event('change', { bubbles: true }));
    const values = { title: 'Fictional exhibit', subtitle: 'Exhibit summary', description: 'Exhibit description', sector: 'Museum' };
    for (const [name, value] of Object.entries(values)) {
      const input = document.querySelector(`#translation-fields [name="${name}"]`);
      input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
    const review = document.querySelector('#translation-review');
    review.value = 'validated';
    review.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await tab.click('#translation-form button[type="submit"]');
  await tab.waitFor(() => document.querySelector('#transcript-status').textContent.startsWith('Traduction enregistrée') &&
    document.querySelector('#storage-status').textContent === 'Brouillon enregistré sur ce poste.');
}

async function verifyOfflineTranscript(preview, url, audioSha256) {
  const audioURL = new URL(`/audio/fr/${audioSha256}/stop-${addedStation}.mp3`, url).href;
  await preview.send('Page.addScriptToEvaluateOnNewDocument', { source: `(${recordAudio.toString()})()` });
  await preview.send('Page.navigate', { url: new URL('/?hl=fr', url).href });
  await preview.waitFor(async () => (await navigator.serviceWorker.getRegistration())?.active?.state === 'activated');
  await preview.reload();
  await preview.waitFor(() => navigator.serviceWorker.controller?.state === 'activated' &&
    document.documentElement.lang === 'fr' && Boolean(document.querySelector('.offline-manager summary')));
  await preview.click('.offline-manager summary');
  await preview.click('.offline-manager button', 'Télécharger cette langue');
  await preview.waitFor(() => document.querySelector('.offline-manager')?.innerText.includes('Visite prête hors connexion'));
  const verified = await preview.evaluate(async (audioURL) => {
    const response = await caches.match(audioURL, { cacheName: 'dday-verified-media-v1' });
    return response?.headers.get('x-dday-verified-sha256');
  }, audioURL);
  assert.equal(verified, audioSha256);

  await preview.offline(true);
  try {
    await offlineProof(preview, '/preuve-coupure-recette');
    const instant = await preview.evaluate(() => performance.timeOrigin);
    const networkMark = preview.events.length;
    await preview.reload();
    await preview.waitFor((before) => performance.timeOrigin !== before && !navigator.onLine &&
      navigator.serviceWorker.controller?.state === 'activated' && Boolean(document.querySelector('.museum-start-visit')), instant);
    await preview.click('.museum-start-visit');
    await preview.click(`a[href^="/stop/${addedStation}"]`);
    await preview.waitFor((id) => location.pathname === `/stop/${id}`, addedStation);
    await preview.click('.museum-piece-listen');
    await preview.waitFor(() => location.pathname === '/player' && Boolean(document.querySelector('.player-page')));
    if (await preview.evaluate(() => document.querySelector('.player-view-toggle')?.getAttribute('aria-expanded') === 'false')) {
      await preview.click('.player-view-toggle');
    }
    const decoded = await preview.waitFor(({ words, audioURL }) => {
      const audio = window.__ddayFixtureAudio?.find((item) => item.currentSrc === audioURL);
      const buttons = [...document.querySelectorAll('.synced-transcript[lang="fr"] .transcript-word')];
      return audio && !audio.error && !audio.paused && audio.currentTime >= 2 &&
        audio.webkitAudioDecodedByteCount > 0 && buttons.length === words.length &&
        buttons.every((button, index) => button.textContent === words[index]) &&
        buttons[1].getAttribute('aria-current') === 'true' && audio.webkitAudioDecodedByteCount;
    }, { words: testWords, audioURL });
    assert(decoded > 0);
    assert(preview.events.slice(networkMark).some(({ type, data }) => type === 'Network.responseReceived' &&
      data.response.url === audioURL && data.response.status === 206 && data.response.fromServiceWorker));
    return decoded;
  } finally {
    await preview.offline(false);
  }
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
    const audioPath = join(directory, 'recette-fr23.mp3');
    // MPEG-1 Layer III silence to test decoded audio and the playhead without importing visitor media.
    const frame = Buffer.alloc(417);
    frame.set([0xff, 0xfb, 0x90, 0x64]);
    const audio = Buffer.concat(Array(200).fill(frame));
    const audioSha256 = createHash('sha256').update(audio).digest('hex');
    await writeFile(audioPath, audio);
    await tab.evaluate(() => {
      const input = document.querySelector('#media-kind');
      input.value = 'audio';
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await selectFile(tab, audioPath);
    await tab.click('#media-form button');
    await tab.waitFor(() => document.querySelector('#proposed').textContent.includes('recette-fr23.mp3') &&
      document.querySelector('#storage-status').textContent === 'Brouillon enregistré sur ce poste.');
    await tab.click('#inspect-audio');
    await tab.waitFor(() => /Durée décodée.+SHA-256 vérifié/.test(document.querySelector('#inspect-audio-result').textContent));
    await saveTestTranscript(tab, audioSha256);
    await saveTestTranslation(tab);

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
    async function viewVersion(title, checkOffline = false) {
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
        if (checkOffline) {
          await preview.send('Page.navigate', { url: new URL(`/stop/${addedStation}?hl=en`, url).href });
          await preview.waitFor(() => document.querySelector('.museum-piece-heading h2[lang="en"]')?.textContent === 'Fictional exhibit' &&
            !document.querySelector('.museum-piece-listen')?.matches(':enabled'));
          return await verifyOfflineTranscript(preview, url, audioSha256);
        }
      } finally { await preview.close(); }
    }
    const a = await prepare();
    const decoded = await viewVersion('Pièce de recette A', true);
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
    context.diagnostic(`${browser.product} · brouillon et couverture récupérés, FR23 hors connexion et mot actif, ${decoded} octets audio décodés, A/B, échec simulé, restauration A.`);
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
