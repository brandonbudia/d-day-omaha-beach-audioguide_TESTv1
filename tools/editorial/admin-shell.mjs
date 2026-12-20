import { LANGUAGES, summarizeDraft, studioSourceText, studioTextSha256 } from './draft.mjs';
import { initGuide } from './admin-guide.mjs';

const pages = {
  dashboard: 'Tableau de bord', stations: 'Stations', jobs: 'Traitements',
  museum: 'Paramètres du musée', statistics: 'Statistiques', publication: 'Publication et historique',
  backups: 'Sauvegardes et récupération', guide: 'Guide d’utilisation',
};
const tabs = { overview: 'Informations', media: 'Médias', translations: 'Traductions', audio: 'Audios', sync: 'Synchronisation', review: 'Vérification' };
const names = new Intl.DisplayNames('fr', { type: 'language' });
const $ = id => document.getElementById(id);
function node(tag, className = '', text = '') {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text) element.textContent = text;
  return element;
}
function link(text, href, className = '') {
  const element = node('a', className, text);
  element.href = href;
  return element;
}
function button(text, handler, className = '') {
  const element = node('button', className, text);
  element.type = 'button';
  element.addEventListener('click', handler);
  return element;
}

export function parseAdminRoute(hash) {
  const [path, query] = hash.replace(/^#/, '').split('?');
  const [originalPage, station, tab] = path.split('/');
  const page = originalPage === 'studio' ? 'stations' : originalPage;
  if (!Object.hasOwn(pages, page)) return { page: 'dashboard' };
  if (page === 'stations' && /^\d{2}$/.test(station ?? '')) {
    const params = new URLSearchParams(query);
    return { page, station, tab: Object.hasOwn(tabs, tab) ? tab : originalPage === 'studio' ? 'translations' : 'overview',
      language: LANGUAGES.includes(params.get('lang')) ? params.get('lang') : undefined,
      job: /^[a-f0-9-]{36}$/.test(params.get('job') ?? '') ? params.get('job') : undefined };
  }
  return { page };
}

export function stationFacts(station, original) {
  const byLanguage = LANGUAGES.map(language => {
    const narration = station.studio?.narrations?.[language];
    const translation = station.translations?.[language];
    const proposal = station.media.find(media => media.kind === 'audio' && media.language === language);
    const historical = original?.audio?.find(media => media.language === language);
    const script = station.transcripts?.[language];
    const audio = proposal || historical?.status === 'ready';
    const scriptMismatch = !!script && script.audioSha256 !== (proposal?.sha256 ?? historical?.sha256);
    const newTranslation = !!narration?.text.trim() || language !== 'fr' && !!translation;
    const review = scriptMismatch || !!script && script.review !== 'validated' ||
      !!narration && narration.status !== 'validated' || !!translation && translation.status !== 'validated';
    return { language, narration, translation, proposal, audio: !!audio, script, scriptMismatch, newTranslation, review,
      needsAudio: !audio, needsText: !original && !newTranslation,
      needsScript: !script && (!original || !!proposal) };
  });
  const audioCount = byLanguage.filter(item => item.audio).length;
  const textCount = byLanguage.filter(item => item.newTranslation).length;
  const reviewCount = byLanguage.filter(item => item.review || item.needsText || item.needsAudio || item.needsScript).length;
  const complete = !original && audioCount === LANGUAGES.length && textCount === LANGUAGES.length &&
    reviewCount === 0 && byLanguage.every(item => item.script?.review === 'validated' && item.narration?.status === 'validated');
  return { byLanguage, audioCount, textCount, reviewCount, complete, original: !!original };
}

export function setupAdminShell({ state, selectStation, report, selectLanguage, openJob, save, preview }) {
  const workspace = $('workspace');
  const header = document.querySelector('.masthead');
  const layout = node('div', 'admin-layout');
  const sidebar = node('aside', 'admin-sidebar');
  const main = node('div', 'admin-main');
  const nav = node('nav', 'admin-nav');
  nav.setAttribute('aria-label', 'Navigation de l’atelier');
  const brand = node('div', 'admin-brand');
  brand.append(node('span', 'brand-symbol', 'O'), node('div', 'brand-name', 'D-Day Omaha'), node('span', 'brand-subtitle', 'Atelier éditorial'));
  const navLinks = new Map();
  for (const [page, title] of Object.entries(pages)) {
    const item = link(title, `#${page}`);
    item.dataset.page = page;
    if (page === 'jobs') item.append(node('span', 'nav-count', '—'));
    navLinks.set(page, item);
    nav.append(item);
  }
  const sidebarFooter = node('div', 'admin-sidebar-footer');
  const visitorLink = link('Voir l’audioguide public', state().studio?.visitorUrl ?? '/');
  visitorLink.target = '_blank';
  visitorLink.rel = 'noopener noreferrer';
  visitorLink.hidden = !state().studio?.visitorUrl;
  sidebarFooter.append(visitorLink, node('small', '', 'Espace de travail TESTv1'));
  sidebar.append(brand, nav, sidebarFooter);
  layout.append(sidebar, main);
  document.body.insertBefore(layout, header);
  main.append(header, workspace);
  const heading = header.querySelector('.heading');
  heading.querySelector('.kicker').hidden = true;
  heading.querySelector('h1').textContent = 'Atelier éditorial';
  const narrowMenu = matchMedia('(max-width: 1000px)');
  layout.classList.toggle('menu-open', !narrowMenu.matches);
  const toggle = button('Menu', () => {
    const expanded = layout.classList.toggle('menu-open');
    toggle.setAttribute('aria-expanded', String(expanded));
  }, 'menu-toggle');
  toggle.setAttribute('aria-expanded', String(!narrowMenu.matches));
  narrowMenu.addEventListener('change', () => {
    layout.classList.toggle('menu-open', !narrowMenu.matches);
    toggle.setAttribute('aria-expanded', String(!narrowMenu.matches));
  });
  toggle.setAttribute('aria-controls', 'admin-sidebar');
  sidebar.id = 'admin-sidebar';
  header.prepend(toggle);
  const headerActions = header.querySelector('.transfer');
  const globalSave = button('Enregistrer les modifications', save, 'primary admin-global-save');
  const globalPreview = button('Enregistrer et prévisualiser', preview, 'admin-global-preview');
  const editorialActions = node('div', 'editorial-actions');
  const jobLink = link('Traitements', '#jobs', 'admin-header-link');
  jobLink.append(node('span', 'nav-count', '—'));
  headerActions.prepend(jobLink);
  const stage = node('div', 'admin-stage');
  const breadcrumb = node('div', 'admin-breadcrumb');
  const pageTitle = node('h2', 'admin-page-title');
  pageTitle.tabIndex = -1;
  const saveState = node('p', 'admin-save-state');
  saveState.setAttribute('role', 'status');
  const top = node('div', 'admin-page-heading');
  editorialActions.append(globalSave, globalPreview, saveState);
  header.append(editorialActions);
  top.append(breadcrumb, pageTitle);
  const existingSummary = workspace.querySelector('.workspace-summary');
  existingSummary.classList.add('admin-notice');
  workspace.prepend(top);
  workspace.append(stage);
  const routePages = new Map();
  for (const name of Object.keys(pages).concat('editor')) {
    const section = node('section', `admin-page admin-${name}`);
    section.dataset.route = name;
    section.hidden = true;
    routePages.set(name, section);
    stage.append(section);
  }
  const dashboard = routePages.get('dashboard');
  const dashboardIntro = node('div', 'dashboard-intro');
  const dashboardTitle = node('h3', '', 'État du catalogue');
  dashboardIntro.append(dashboardTitle, $('summary'));
  const quickActions = node('div', 'admin-quick-actions');
  quickActions.append(button('Créer une station', () => $('add').click(), 'primary'), link('Voir le catalogue', '#stations', 'admin-action'), link('Préparer l’aperçu', '#publication', 'admin-action'));
  dashboardIntro.append(quickActions);
  const metrics = node('div', 'dashboard-metrics');
  const dashboardBody = node('div', 'dashboard-grid');
  const interventions = node('section', 'admin-card');
  const recent = node('section', 'admin-card');
  const statusCard = node('section', 'admin-card dashboard-status');
  const statisticsState = node('p', 'muted');
  const backupState = node('p', 'muted');
  const updateStatistics = () => {
    statisticsState.textContent = $('statistics-coverage').textContent.trim() || 'État de la collecte à consulter dans Statistiques.';
  };
  new MutationObserver(updateStatistics).observe($('statistics-coverage'), { childList: true, characterData: true, subtree: true });
  updateStatistics();
  const updateBackup = () => {
    backupState.textContent = $('backup-status').textContent.trim() || 'État de la sauvegarde complète à vérifier dans Sauvegardes.';
  };
  new MutationObserver(updateBackup).observe($('backup-status'), { childList: true, characterData: true, subtree: true });
  updateBackup();
  dashboardBody.append(interventions, recent, statusCard);
  dashboard.append(dashboardIntro, metrics, dashboardBody);

  const library = routePages.get('stations');
  library.append($('catalog'));
  const librarySubtitle = node('p', 'muted');
  $('catalog').querySelector('.section-title').after(librarySubtitle);
  const filterRow = node('div', 'library-options');
  const filterLabel = node('label', '', 'État éditorial');
  const filter = node('select');
  filter.id = 'station-completeness-filter';
  filter.replaceChildren(new Option('Tous les états', 'all'), new Option('À compléter ou vérifier', 'attention'), new Option('Nouvelles stations', 'new'), new Option('Stations historiques', 'historical'));
  filterLabel.append(filter);
  const sortLabel = node('label', '', 'Trier par');
  const sort = node('select');
  sort.id = 'station-sort';
  sort.replaceChildren(new Option('Ordre du parcours', 'order'), new Option('Titre', 'title'), new Option('Complétude audio', 'audio'));
  sortLabel.append(sort);
  filterRow.append(filterLabel, sortLabel);
  $('catalog').querySelector('.filters').after(filterRow);
  const tableHeader = node('div', 'library-table-heading');
  for (const label of ['Station', 'État', 'Audios', 'À examiner', '']) tableHeader.append(node('span', '', label));
  $('stations').before(tableHeader);
  for (const [name, id] of Object.entries({ museum: 'museum-settings', statistics: 'statistics-panel', publication: 'publication', backups: 'backup' })) {
    const panel = $(id);
    panel.classList.add('admin-detail');
    routePages.get(name).append(panel);
    panel.querySelector(':scope > summary').hidden = true;
  }
  const voiceProfiles = node('section', 'admin-card');
  voiceProfiles.append(node('h3', '', 'Profils vocaux du musée'), node('p', 'muted', 'Ces préférences s’appliquent aux stations sans profil personnalisé. Ouvrez la langue à régler et enregistrez le profil du musée dans les réglages de génération.'));
  const profileList = node('ul');
  voiceProfiles.append(profileList);
  routePages.get('museum').append(voiceProfiles);
  const transfer = node('div', 'admin-card admin-transfer');
  transfer.append(node('h3', '', 'Brouillon et fichiers JSON'), node('p', 'muted', 'Le fichier JSON contient le brouillon. Une sauvegarde complète de travail inclut aussi les médias proposés.'));
  const actions = node('div', 'transfer');
  actions.append($('import'), $('draft-file'), $('export'), $('export-local-draft'));
  transfer.append(actions);
  const draftHistory = $('draft-history');
  routePages.get('backups').append(transfer, draftHistory);
  const publicationHint = node('div', 'admin-card publication-explanation');
  publicationHint.append(node('h3', '', 'Du brouillon à la version publique'));
  const sequence = node('ol', 'publication-steps');
  for (const [title, body] of [['1. Enregistrer les modifications', 'Vos modifications restent privées.'], ['2. Prévisualiser le site', 'Vérifiez l’ensemble du brouillon partagé dans l’aperçu privé.'], ['3. Publier sur le site', 'Toutes les modifications de cette version deviennent visibles après confirmation.']]) {
    const step = node('li');
    step.append(node('strong', '', title), node('span', '', body));
    sequence.append(step);
  }
  publicationHint.append(sequence, $('deployed-version'), node('p', 'muted', 'Revenir à une ancienne version modifie le site public. Le brouillon partagé reste disponible.'));
  routePages.get('publication').prepend(publicationHint);
  const candidateState = node('p', 'candidate-state');
  const previewPanel = node('section', 'preview-stage');
  previewPanel.append(node('h2', '', '2. Prévisualiser le site'), candidateState, $('release-preparation'));
  const previewActions = node('div', 'transfer');
  previewActions.append($('preview-release'), $('preview-link'));
  previewPanel.append(previewActions, $('publication-job'));
  $('version-tools').before(previewPanel);
  $('version-heading').after(node('p', 'muted', 'La publication rend visibles toutes les modifications de la version choisie.'));
  const editor = $('editor');
  routePages.get('editor').append(editor, $('empty-editor'));
  const editorBack = link('Retour au catalogue', '#stations', 'editor-back');
  const editorHeader = editor.querySelector('.station-title');
  editor.prepend(editorBack);
  const tablist = node('nav', 'station-tabs');
  tablist.setAttribute('role', 'tablist');
  tablist.setAttribute('aria-label', 'Éditeur de station');
  const tabButtons = new Map();
  for (const [tab, title] of Object.entries(tabs)) {
    const tabButton = button(title, () => navigate(stationHref(current.station, tab)));
    tabButton.id = `admin-tab-${tab}`;
    tabButton.setAttribute('role', 'tab');
    tabButton.setAttribute('aria-controls', 'admin-tab-content');
    tabButtons.set(tab, tabButton);
    tablist.append(tabButton);
  }
  const tabContent = node('div', 'admin-tab-content');
  tabContent.id = 'admin-tab-content';
  tabContent.setAttribute('role', 'tabpanel');
  const originalChildren = [...editor.children].filter(element => ![editorBack, editorHeader].includes(element));
  tabContent.append(...originalChildren);
  editor.append(tablist, tabContent);
  for (const id of ['media-panel', 'language-readiness', 'narration-studio', 'language-panel']) {
    $(id).classList.add('admin-detail');
    $(id).querySelector(':scope > summary').hidden = true;
  }
  const wizard = node('section', 'admin-wizard');
  wizard.setAttribute('aria-label', 'Assistant de création');
  const wizardToggle = button('Assistant de création', () => { wizardBody.hidden = !wizardBody.hidden; wizardToggle.setAttribute('aria-expanded', String(!wizardBody.hidden)); });
  wizardToggle.setAttribute('aria-expanded', 'false');
  wizardToggle.setAttribute('aria-controls', 'admin-wizard-body');
  const wizardBody = node('div', 'wizard-body');
  wizardBody.id = 'admin-wizard-body';
  wizardBody.hidden = true;
  wizard.append(wizardToggle, wizardBody);
  tablist.before(wizard);
  const languageMatrix = node('div', 'studio-matrix');
  $('language-readiness').prepend(languageMatrix);
  const jobPage = routePages.get('jobs');
  initGuide(routePages.get('guide'));

  let current = { page: 'dashboard' };
  let acceptedHash = '#dashboard';
  let jobs = null;
  let jobsError = false;
  let started = false;
  const stationHref = (id, tab = 'overview', params = {}) => {
    const query = new URLSearchParams(Object.entries(params).filter(([, value]) => value));
    return `#stations/${id}/${tab}${query.size ? `?${query}` : ''}`;
  };
  const sectionName = route => route.station ? 'editor' : route.page;
  function applyRoute(route, hash, focus = true) {
    const view = state();
    if (!view.draft) return false;
    if (route.station && !view.draft.stations.some(station => station.id === route.station)) {
      report('Cette station n’est plus disponible dans le brouillon.', true);
      route = { page: route.page }; hash = `#${route.page}`;
    }
    if (route.station && view.selected !== route.station && !selectStation(route.station)) return false;
    current = route;
    acceptedHash = hash;
    const page = sectionName(route);
    for (const [name, section] of routePages) section.hidden = name !== page;
    for (const [name, item] of navLinks) {
      if (route.page === name) item.setAttribute('aria-current', 'page');
      else item.removeAttribute('aria-current');
    }
    breadcrumb.replaceChildren(link('Atelier', '#dashboard'), node('span', '', ' / '), route.station ? link(pages[route.page], `#${route.page}`) : node('span', '', pages[route.page]));
    pageTitle.textContent = route.station ? `Station ${route.station} · ${tabs[route.tab]}` : pages[route.page];
    editorBack.href = '#stations';
    librarySubtitle.textContent = 'Retrouvez vos stations, leurs médias et les éléments qui demandent votre attention.';
    $('catalog-title').textContent = 'Bibliothèque des stations';
    globalSave.hidden = route.page === 'publication' && !!view.studio;
    globalPreview.hidden = !route.station || !view.studio || view.studio.cloudflareSharedDrafts && !view.studio.canBuild;
    editor.dataset.tab = route.tab ?? 'overview';
    for (const [tab, control] of tabButtons) {
      const active = tab === route.tab;
      control.setAttribute('aria-selected', String(active));
      control.tabIndex = active ? 0 : -1;
    }
    tabContent.setAttribute('aria-labelledby', `admin-tab-${route.tab ?? 'overview'}`);
    for (const [name, id] of Object.entries({ museum: 'museum-settings', statistics: 'statistics-panel', publication: 'publication', backups: 'backup' })) $(id).open = route.page === name;
    $('media-panel').open = route.tab === 'media';
    $('language-readiness').open = route.tab === 'review';
    $('narration-studio').open = route.tab === 'translations' || route.tab === 'audio';
    $('language-panel').open = route.tab === 'translations' || route.tab === 'sync';
    $('alignment-panel').open = route.tab === 'sync';
    if (route.tab === 'translations' || route.tab === 'audio') $('studio-generation-options').open = true;
    if (route.job) void openJob(route);
    else if (route.language) void selectLanguage(route.tab, route.language);
    if (narrowMenu.matches) {
      layout.classList.remove('menu-open');
      toggle.setAttribute('aria-expanded', 'false');
    }
    render();
    if (focus) pageTitle.focus({ preventScroll: true });
    if (focus) window.scrollTo({ top: 0 });
    return true;
  }
  function navigate(hash, focus = true) {
    const route = parseAdminRoute(hash);
    if (!applyRoute(route, hash, focus)) return false;
    if (location.hash !== acceptedHash) history.pushState(null, '', acceptedHash);
    return true;
  }
  // Keep the existing browser history when arriving through a link or going back.
  window.addEventListener('hashchange', () => {
    if (!started || location.hash === acceptedHash) return;
    if (!applyRoute(parseAdminRoute(location.hash), location.hash)) history.replaceState(null, '', acceptedHash);
  });
  layout.addEventListener('click', event => {
    const anchor = event.target.closest('a[href^="#"]');
    if (!anchor || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const hash = anchor.getAttribute('href');
    if (!Object.hasOwn(pages, hash.slice(1).split(/[/?]/)[0])) return;
    event.preventDefault();
    navigate(hash);
  });
  tablist.addEventListener('keydown', event => {
    const controls = [...tabButtons.values()];
    const index = controls.indexOf(document.activeElement);
    if (index < 0 || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const target = event.key === 'Home' ? controls[0] : event.key === 'End' ? controls.at(-1) : controls[(index + (event.key === 'ArrowRight' ? 1 : -1) + controls.length) % controls.length];
    target.click(); target.focus();
  });
  function card(title, number, detail) {
    const card = node('article', 'dashboard-metric');
    card.append(node('span', '', title), node('strong', '', String(number)), node('small', '', detail));
    return card;
  }
  function render() {
    const view = state();
    if (!view.draft) return;
    const { draft, baseline, catalog, studio } = view;
    const active = draft.stations.filter(station => !station.archived);
    const profileStation = active.find(station => station.id === view.selected) ?? active[0];
    profileList.replaceChildren(...LANGUAGES.map(language => {
      const profile = draft.studio?.voices?.[language];
      const item = node('li');
      const label = `${names.of(language)} · ${profile?.id ?? 'F1'} · ${profile?.speed ?? 1}×`;
      item.append(profileStation ? link(label, stationHref(profileStation.id, 'audio', { lang: language }), 'admin-text-link') : node('span', '', label));
      return item;
    }));
    const changes = summarizeDraft(draft, catalog);
    const facts = active.map(station => ({ station, ...stationFacts(station, baseline.get(station.id)) }));
    const readyTracks = facts.reduce((total, fact) => total + fact.audioCount, 0);
    const outstanding = facts.filter(fact => fact.reviewCount);
    metrics.replaceChildren(card('Stations actives', active.length, `${changes.created.length} nouvelles · ${changes.archived.length} archivées`),
      card('Pistes disponibles', `${readyTracks}/${active.length * LANGUAGES.length}`, 'Catalogue et propositions'),
      card('Stations à examiner', outstanding.length, `${facts.filter(fact => fact.complete).length} nouvelle(s) complète(s)`),
      card('Traitements actifs', jobs ? jobs.filter(job => ['queued', 'dispatching', 'running'].includes(job.status)).length : '—', jobsError ? 'Actualisation interrompue' : 'File de traitement'));
    interventions.replaceChildren(node('h3', '', 'À poursuivre'));
    const newFacts = facts.filter(fact => !fact.original);
    if (newFacts.length) interventions.append(node('p', 'muted', `Nouvelles stations · ${newFacts.reduce((sum, fact) => sum + fact.byLanguage.filter(item => item.needsText).length, 0)} texte(s) à renseigner · ${newFacts.reduce((sum, fact) => sum + fact.byLanguage.filter(item => item.needsAudio).length, 0)} audio(s) manquant(s) · ${newFacts.reduce((sum, fact) => sum + fact.byLanguage.filter(item => item.needsScript || item.scriptMismatch || item.script && item.script.review !== 'validated').length, 0)} synchronisation(s) à préparer ou relire.`));
    if (!outstanding.length) interventions.append(node('p', 'muted', 'Aucun élément manquant ou à relire dans les données du brouillon.'));
    for (const fact of outstanding.slice(0, 5)) {
      const item = link(`${fact.station.id} · ${fact.station.title}`, `#stations/${fact.station.id}/review`, 'dashboard-row');
      item.append(node('span', 'status-chip attention', `${fact.reviewCount} langue(s) à examiner`));
      interventions.append(item);
    }
    interventions.append(link('Voir toutes les stations', '#stations', 'admin-text-link'));
    recent.replaceChildren(node('h3', '', 'Traitements récents'));
    const labels = { translate: 'Traduction', synthesize: 'Synthèse audio', preview: 'Préécoute', alignment: 'Synchronisation', build: 'Préparation de l’aperçu' };
    for (const job of (jobs ?? []).slice(0, 4)) {
      const item = link(labels[job.kind] ?? 'Traitement', '#jobs', 'dashboard-row');
      item.append(node('span', 'muted', new Date(job.createdAt).toLocaleString('fr-FR')));
      recent.append(item);
    }
    if (!jobs?.length) recent.append(node('p', 'muted', jobs === null ? 'Suivi distant indisponible ou en cours de chargement.' : 'Aucun traitement enregistré.'));
    recent.append(link('Centre de suivi', '#jobs', 'admin-text-link'));
    statusCard.replaceChildren(node('h3', '', 'Publication et sauvegardes'),
      node('p', 'muted', studio?.publicVersion ? `Version publique ${studio.publicVersion.slice(0, 8)}` : 'Version publique non renseignée'),
      node('p', '', `${changes.edited.length + changes.created.length} station(s) avec propositions dans le brouillon`),
      link('Consulter les versions', '#publication', 'admin-text-link'),
      backupState, link('Créer ou vérifier une sauvegarde', '#backups', 'admin-text-link'), statisticsState, link('Consulter les statistiques', '#statistics', 'admin-text-link'));
    const station = active.find(item => item.id === view.selected) ?? draft.stations.find(item => item.id === view.selected);
    wizard.hidden = !station || !!baseline.get(station.id);
    if (station && !wizard.hidden) {
      const fact = stationFacts(station, baseline.get(station.id));
      const steps = [['Informations', 'overview', station.title.trim() && station.title !== 'Nouvelle station'], ['Médias', 'media', station.media.some(media => media.kind === 'image')], ['Traductions', 'translations', fact.textCount === LANGUAGES.length], ['Audios', 'audio', fact.audioCount === LANGUAGES.length], ['Synchronisation', 'sync', fact.byLanguage.every(item => item.script?.review === 'validated' && !item.scriptMismatch)], ['Vérification', 'review', fact.complete]];
      wizardBody.replaceChildren(node('p', 'muted', 'Avancez à votre rythme. Les étapes restent accessibles; la publication demande une décision explicite.'));
      const wizardSteps = node('ol', 'wizard-steps');
      for (const [title, tab, done] of steps) {
        const row = node('li');
        const step = link(title, stationHref(station.id, tab));
        if (current.station === station.id && current.tab === tab) step.setAttribute('aria-current', 'step');
        row.append(step, node('small', done ? 'step-done' : 'muted', `${current.station === station.id && current.tab === tab ? 'Étape actuelle · ' : ''}${done ? 'Renseigné' : 'À compléter'}`));
        wizardSteps.append(row);
      }
      for (const [title, detail] of [
        ['Prévisualiser le site', studio?.previewRevision && studio.previewRevision === studio.revision ? 'Aperçu prêt' : 'Préparer l’aperçu du brouillon actuel'],
        ['Publication', 'Décision explicite après vérification'],
      ]) {
        const row = node('li');
        row.append(link(title, '#publication'), node('small', 'muted', detail));
        wizardSteps.append(row);
      }
      wizardBody.append(wizardSteps, link('Lire le guide A à Z', '#guide', 'admin-text-link'));
    }
    if (station) {
      languageMatrix.replaceChildren(node('h3', '', 'État des sept langues'));
      const table = node('div', 'language-matrix');
      for (const fact of stationFacts(station, baseline.get(station.id)).byLanguage) {
        const row = node('div', 'language-matrix-row');
        const textState = node('span', '', fact.narration ? `Narration ${fact.narration.status === 'validated' ? 'validée' : 'à relire'}` : fact.translation ? `Fiche ${fact.translation.status === 'validated' ? 'validée' : 'à relire'}` : baseline.has(station.id) ? 'Catalogue' : 'Texte à renseigner');
        const audioState = node('span', '', fact.audio ? fact.proposal ? 'MP3 proposé' : 'MP3 du catalogue' : 'Audio manquant');
        row.append(node('strong', '', names.of(fact.language)), textState, audioState,
          node('span', '', fact.scriptMismatch ? 'Repères incompatibles' : fact.script ? fact.script.review === 'validated' ? 'Repères validés' : 'Repères à relire' : fact.needsScript ? 'Synchronisation à préparer' : 'Voir le détail du catalogue'),
          link('Traduction', stationHref(station.id, 'translations', { lang: fact.language }), 'admin-text-link'), link('Audio', stationHref(station.id, 'audio', { lang: fact.language }), 'admin-text-link'), link('Repères', stationHref(station.id, 'sync', { lang: fact.language }), 'admin-text-link'));
        table.append(row);
        const matchingJobs = (jobs ?? []).filter(job => job.station === station.id && job.languages.includes(fact.language));
        const matching = matchingJobs.find(job => ['queued', 'dispatching', 'running'].includes(job.status)) ?? matchingJobs.find(job => job.resultAvailable);
        if (matching) {
          const tab = matching.kind === 'alignment' ? 'sync' : matching.kind === 'translate' ? 'translations' : 'audio';
          const label = ['queued', 'dispatching', 'running'].includes(matching.status) ? 'Traitement en cours' : 'Résultat disponible';
          row.firstElementChild.append(node('br'), link(label, stationHref(station.id, tab, { lang: fact.language, job: matching.id }), 'admin-text-link'));
        }
        const source = fact.narration?.sourceSha256;
        const trackSource = station.studio?.audio?.[fact.language]?.textSha256;
        const fields = station.studio?.translationSources?.[fact.language] ?? {};
        if (source || trackSource || Object.keys(fields).length) {
          void Promise.all([
            source && studioTextSha256(studioSourceText(station, 'narration')),
            trackSource && studioTextSha256(fact.narration?.text ?? ''),
            Promise.all(Object.entries(fields).map(async ([field, value]) => value.sourceSha256 !== await studioTextSha256(studioSourceText(station, field)))),
          ]).then(([sourceHash, trackHash, staleFields]) => {
            if (!row.isConnected) return;
            if (sourceHash && source !== sourceHash || staleFields.some(Boolean)) textState.textContent += ' · Texte source modifié';
            if (trackHash && trackHash !== trackSource) audioState.textContent += ' · Narration modifiée';
          }).catch(() => { if (row.isConnected) textState.textContent += ' · Cohérence à vérifier'; });
        }
      }
      languageMatrix.append(table);
    }
    updateStatus();
  }
  function updateStatus() {
    const view = state();
    if (!view.draft) return;
    const currentPreview = !!view.studio?.previewRevision && view.studio.previewRevision === view.studio.revision;
    const published = currentPreview && view.studio.previewVersion === view.studio.publicVersion;
    const busy = view.pendingSaves > 0 || !!view.saveOperation || view.publicationBusy || view.mediaBusy;
    const label = view.conflict ? 'Conflit d’enregistrement · exportez votre travail' : view.savePhase === 'preparing' ? 'Modifications enregistrées · préparation de l’aperçu…' : view.pendingSaves || view.saveOperation ? 'Enregistrement en cours…' : view.saveError ? view.saveError : view.dirty || view.localChanges ? 'Modifications non enregistrées' :
      published ? 'Version enregistrée et publiée' : view.lastSaved ? `Modifications enregistrées à ${new Date(view.lastSaved).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}${view.studio ? ' · non publiées' : ''}` : view.studio?.revision ? 'Brouillon enregistré · consulter la version publique' : 'Brouillon chargé';
    if (saveState.textContent !== label) saveState.textContent = label;
    saveState.dataset.state = view.conflict || view.saveError ? 'warning' : busy ? 'busy' : view.dirty || view.localChanges ? 'warning' : 'ready';
    globalSave.disabled = globalPreview.disabled = busy || view.conflict;
    globalSave.classList.toggle('is-busy', view.saveOperation === 'save');
    globalPreview.classList.toggle('is-busy', view.saveOperation === 'preview');
    globalSave.textContent = view.saveOperation === 'save' ? 'Enregistrement…' : 'Enregistrer les modifications';
    globalPreview.textContent = view.saveOperation === 'preview' ? view.savePhase === 'preparing' ? 'Préparation de l’aperçu…' : 'Enregistrement…' : 'Enregistrer et prévisualiser';
    const pending = ['queued', 'dispatching', 'running'].includes(view.studio?.build?.status);
    candidateState.textContent = pending ? 'Préparation de l’aperçu en cours. Consultez Traitements pour suivre son avancement.' :
      currentPreview && !view.dirty && !view.localChanges ? 'Aperçu prêt pour les modifications enregistrées.' :
      view.studio?.previewVersion ? 'Un aperçu antérieur est disponible. Préparez l’aperçu des modifications actuelles avant publication.' : 'Préparez l’aperçu privé de l’ensemble du brouillon partagé.';
    const next = view.dirty || view.localChanges || view.conflict || !view.studio?.revision ? 0 :
      published ? -1 : !currentPreview || pending || view.viewedPreviewRevision !== view.studio.revision ? 1 : 2;
    [...sequence.children].forEach((step, index) => {
      if (index === next) step.setAttribute('aria-current', 'step');
      else step.removeAttribute('aria-current');
    });
  }
  document.addEventListener('input', () => queueMicrotask(updateStatus));
  document.addEventListener('change', () => queueMicrotask(updateStatus));
  return { navigate, render, updateStatus, current: () => current, stationHref, filter, sort, jobPage,
    start() { started = true; const hash = location.hash || '#dashboard'; navigate(hash, false); },
    openStation(id, tab, params) { return navigate(stationHref(id, tab, params)); },
    setJobs(value, stale = false) {
      jobs = value; jobsError = stale;
      const count = jobs?.filter(job => ['queued', 'dispatching', 'running'].includes(job.status)).length;
      for (const badge of layout.querySelectorAll('.nav-count')) badge.textContent = count === undefined ? '—' : String(count);
      render();
    },
  };
}
