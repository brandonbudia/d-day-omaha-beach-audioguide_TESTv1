// Run with installed Chrome: node --test tests/browser/install-entry.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHarness } from './harness.mjs';

const installAction = '.museum-install-action';

function useFixtureInstallation() {
  // Exercise the UI with controlled eligibility. The test does not install an app.
  window.addEventListener('beforeinstallprompt', (event) => {
    if (!event.isTrusted) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);
  if (new URLSearchParams(location.search).has('fixture-ios')) {
    Object.defineProperty(navigator, 'userAgent', { value: 'iPhone fixture' });
  }
  window.__ddayFixturePromptCalls = 0;
}

async function offerInstallation(tab, outcome) {
  const handled = await tab.evaluate((outcome) => !window.dispatchEvent(Object.assign(new Event('beforeinstallprompt', { cancelable: true }), {
    userChoice: Promise.resolve({ outcome, platform: 'fixture' }),
    async prompt() { window.__ddayFixturePromptCalls += 1; },
  })), outcome);
  assert.equal(handled, true, 'The existing hook must intercept the installation offer.');
}

test('public home uses one translated installation action with browser and iOS guide paths', async (context) => {
  const harness = await createHarness();
  try {
    const build = await harness.build('public-install-entry');
    await harness.serve(build);
    const browser = await harness.openBrowser({ install: useFixtureInstallation });

    await context.test('a browser prompt is only exposed on home while eligible', async () => {
      const tab = await browser.openTab();
      try {
        await tab.navigate('/?hl=fr');
        await tab.waitFor(() => document.documentElement.lang === 'fr' && Boolean(document.querySelector('.museum-start-visit')));
        assert.equal(await tab.evaluate(() => document.querySelectorAll('.museum-header-controls button').length), 3);
        assert.equal(await tab.evaluate(() => Boolean(document.querySelector('.museum-profile-symbol, .museum-header .museum-install-button, .museum-install-action'))), false);
        await offerInstallation(tab, 'dismissed');
        await tab.waitFor(() => Boolean(document.querySelector('.offline-manager + .museum-install-action')));
        assert.equal(await tab.evaluate(() => document.querySelector('.museum-install-action').hasAttribute('aria-haspopup')), false);

        await tab.click('.museum-start-visit');
        await tab.waitFor(() => location.pathname === '/parcours');
        assert.equal(await tab.evaluate(() => Boolean(document.querySelector('.museum-install-action'))), false);
        await tab.click('.museum-home-link');
        await tab.click(installAction, 'Installer l’audioguide');
        await tab.waitFor(() => window.__ddayFixturePromptCalls === 1 && !document.querySelector('.museum-install-action'));
        assert.equal(await tab.evaluate(() => document.querySelector('.pwa-install-dialog').open), false);

        await offerInstallation(tab, 'accepted');
        await tab.click(installAction, 'Installer l’audioguide');
        await tab.waitFor(() => window.__ddayFixturePromptCalls === 2 && !document.querySelector('.museum-install-action'));
        await offerInstallation(tab, 'dismissed');
        assert.equal(await tab.evaluate(() => Boolean(document.querySelector('.museum-install-action'))), false);
      } finally {
        await tab.close();
      }
    });

    await context.test('the iOS eligibility branch opens the existing guide and restores focus', async () => {
      const tab = await browser.openTab();
      try {
        await tab.navigate('/?hl=en&fixture-ios=1');
        await tab.waitFor(() => document.documentElement.lang === 'en' && document.querySelector('.museum-install-action')?.getAttribute('aria-haspopup') === 'dialog');
        await tab.click(installAction, 'Install Audio Guide');
        await tab.waitFor(() => document.querySelector('.pwa-install-dialog')?.open && document.querySelector('.pwa-install-dialog').innerText.includes('Home Screen'));
        assert.equal(await tab.evaluate(() => window.__ddayFixturePromptCalls), 0);
        await tab.click('.pwa-install-dialog button', 'Close');
        await tab.waitFor(() => !document.querySelector('.pwa-install-dialog').open && document.activeElement?.matches('.museum-install-action'));
      } finally {
        await tab.close();
      }
    });
    context.diagnostic(`${browser.product}; offres navigateur simulées et branche iOS émulée; aucune installation réelle.`);
  } finally {
    await harness.close();
  }
});
