import { addStation, createDraft, duplicateStation, LANGUAGES, MAX_DRAFT_BYTES, moveStation, replaceStudioAudio, STATION_FIELDS, summarizeDraft, validateDraft } from './draft.mjs';
import { inspectMedia } from './media.mjs';
import { setupLanguageEditor } from './language-editor.mjs';
import { setupBackupEditor } from './backup-editor.mjs';
import { setupMuseumEditor } from './museum-editor.mjs';
import { setupStatisticsDashboard } from './statistics-dashboard.mjs';
import { setupStudioEditor } from './studio-editor.mjs';
import { setupAdminShell, stationFacts } from './admin-shell.mjs';
import { setupAdminJobs, createTrackedRequests } from './admin-jobs.mjs';

const $ = (id) => document.getElementById(id);
const form = $('station-form');
const fields = Object.keys(STATION_FIELDS);
const languageNames = new Intl.DisplayNames('fr', { type: 'language' });
const proposals = new Map();
let catalog, baseline, draft, storageKey, selected;
let archived = false;
let studio;
let museumEditor;
let narrationStudio;
let statisticsDashboard;
let cloudflareVisitorUrl;
let pendingSaves = 0;
let saveChain = Promise.resolve();
let localChanges = false;
let conflict = false;
let publicationBusy = false;
let autoSaveTimer;
let publicationTimer;
let adminShell, adminJobs, lastSaved;
let mediaBusy = false;
let saveOperation = null;
let savePhase = null;
let stagingSave = false;
let saveError = '';
let previewStation;
let previewIntent;
let viewedPreviewRevision;
let requestStorage;
try { requestStorage = sessionStorage; } catch { /* The backend still enforces the active slot. */ }

const sharedDraft = () => studio?.remote || studio?.cloudflareSharedDrafts;
const storagePlace = () => sharedDraft() ? 'à distance' : 'sur ce poste';
const hasMediaStore = () => studio && (!studio.cloudflareSharedDrafts || studio.cloudflareMedia);

function status(message, error = false) {
  $('status').textContent = message;
  $('status').toggleAttribute('data-error', error);
  adminShell?.updateStatus();
}

function currentStation() {
  return draft.stations.find(({ id }) => id === selected);
}

function hasUnsavedEdits() {
  const station = currentStation();
  return station && fields.some((key) => form.elements.namedItem(key).value !== station[key]);
}

function canLeave() {
  if (saveOperation) return false;
  return (!hasUnsavedEdits() || window.confirm('Quitter les modifications non enregistrées de cette station ?')) &&
    languages.askLeave() && (narrationStudio?.askLeave() ?? true);
}

function hasPendingInputs() {
  return hasUnsavedEdits() || languages.dirty() || museumEditor?.dirty() || narrationStudio?.dirty();
}

async function rawApi(path, method = 'GET', value) {
  const response = await fetch('/api/' + path, {
    method,
    ...(cloudflareVisitorUrl && { redirect: 'manual' }),
    ...(value !== undefined ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) } : {}),
  });
  if (response.type === 'opaqueredirect') throw new Error('La session a expiré. Exportez votre travail avant de vous reconnecter.');
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error), { status: response.status });
  return result;
}
const tracked = createTrackedRequests(rawApi, requestStorage, undefined, () => window.confirm('Une demande correspondante est terminée. Après vérification dans Traitements, souhaitez-vous vraiment lancer une nouvelle demande ?'));
async function api(path, method = 'GET', value) {
  if (studio?.canListJobs && method === 'POST' && ['studio-job', 'alignment', 'prepare'].includes(path)) {
    try { return await tracked(path, value); }
    finally { void adminJobs?.refresh(); }
  }
  return rawApi(path, method, value);
}

function persistDraft() {
  const snapshot = draft;
  pendingSaves++;
  localChanges = true;
  $('storage-status').textContent = 'Enregistrement du brouillon…';
  renderPublication();
  saveChain = saveChain.then(async () => {
    try {
      if (conflict) throw new Error('Conflit de sauvegarde. Exportez votre travail avant de recharger.');
      const { revision } = await api('draft', 'PUT', { draft: snapshot, revision: studio.revision });
      studio.revision = revision;
      lastSaved = Date.now();
      if (snapshot === draft) {
        localChanges = false;
        saveError = '';
        status(`Brouillon enregistré ${storagePlace()}.`);
        $('storage-status').textContent = `Brouillon enregistré ${storagePlace()}.`;
      }
      if ($('draft-history').open) void refreshDraftHistory();
      return true;
    } catch (error) {
      if (error.status === 409) conflict = true;
      if (snapshot === draft) {
        const message = error instanceof TypeError ?
          'Sauvegarde non confirmée. Vérifiez la connexion, puis réessayez ou exportez le brouillon.' : error.message;
        $('storage-status').textContent = message;
        saveError = message;
        status(message, true);
      }
      return false;
    } finally {
      pendingSaves--;
      renderPublication();
    }
  });
  return saveChain;
}

function persistLocalDraft(message) {
  try {
    localStorage.setItem(storageKey, JSON.stringify(draft));
    localChanges = false;
    saveError = '';
    lastSaved = Date.now();
    status(message);
    return true;
  } catch {
    localChanges = true;
    saveError = 'Stockage local indisponible. Exportez le fichier pour conserver vos modifications.';
    status(saveError, true);
    return false;
  }
}

function updateDraft(next, message) {
  draft = validateDraft(next, catalog);
  previewIntent = undefined;
  viewedPreviewRevision = undefined;
  $('preview-link').hidden = true;
  if (stagingSave) {
    localChanges = true;
    $('storage-status').textContent = 'Modifications en attente d’enregistrement…';
    $('publication-report').hidden = true;
    render();
    return;
  }
  if (studio) {
    status('Le brouillon a changé. Enregistrement en cours.');
    $('publication-report').hidden = true;
    render();
    persistDraft();
    return;
  }
  persistLocalDraft(message);
  render();
}

function changeDraft(change, message) {
  try {
    const next = structuredClone(draft);
    change(next);
    updateDraft(next, message);
    return true;
  } catch (error) { status(error.message, true); return false; }
}

function render() {
  renderPublication();
  museumEditor?.refresh();
  statisticsDashboard?.setStations(draft.stations);
  const changes = summarizeDraft(draft, catalog);
  const activeCount = draft.stations.length - changes.archived.length;
  $('summary').textContent = `${activeCount} actives · ${changes.archived.length} archivées · ${changes.created.length} nouvelles · ${changes.edited.length} modifiées · ${changes.mediaCount} média(s) proposé(s)${changes.reordered ? ' · ordre modifié' : ''}. ${sharedDraft() ? 'Brouillon partagé.' : 'Brouillon local.'}`;
  renderList();
  const station = currentStation();
  $('editor').hidden = !station;
  $('empty-editor').hidden = Boolean(station);
  narrationStudio?.refresh();
  if (!station) { adminShell?.render(); return; }
  const original = baseline.get(selected);
  const active = draft.stations.filter((item) => !item.archived);
  const index = active.findIndex(({ id }) => id === selected);
  $('station-number').textContent = `Station ${selected}${!original ? ' · nouvelle' : ''}`;
  $('station-heading').textContent = station.title;
  $('archive').textContent = station.archived ? 'Restaurer' : 'Archiver';
  $('duplicate-station').disabled = station.archived;
  $('order-label').textContent = station.archived ? 'Station archivée dans le brouillon' : `Position ${index + 1} sur ${active.length}`;
  $('up').disabled = index <= 0;
  $('down').disabled = index < 0 || index >= active.length - 1;
  $('reference-title').hidden = !original?.englishTitle;
  $('reference-title').querySelector('span').textContent = original?.englishTitle ?? '';
  for (const key of fields) {
    const input = form.elements.namedItem(key);
    if (input.value !== station[key]) input.value = station[key];
    input.disabled = station.archived;
  }
  $('media-form').hidden = station.archived;
  $('save').disabled = true;
  $('changes').textContent = '';
  renderPreview();
  renderMedia();
  languages.refresh();
  if ($('language-readiness').open) void renderLanguageReadiness();
  adminShell?.render();
}

function renderList() {
  const normalize = (value) => value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
  const search = normalize($('search').value.trim());
  const changes = summarizeDraft(draft, catalog);
  const filter = adminShell?.filter.value ?? 'all';
  const sorting = adminShell?.sort.value ?? 'order';
  const items = draft.stations.filter((station) => station.archived === archived &&
    normalize(`${station.id} ${station.title} ${station.sector}`).includes(search));
  const entries = items.map(station => ({ station, original: baseline.get(station.id), fact: stationFacts(station, baseline.get(station.id)) }))
    .filter(({ original, fact }) => filter === 'all' || filter === 'attention' && fact.reviewCount || filter === 'new' && !original || filter === 'historical' && !!original);
  if (sorting === 'title') entries.sort((a,b) => a.station.title.localeCompare(b.station.title,'fr'));
  if (sorting === 'audio') entries.sort((a,b) => b.fact.audioCount - a.fact.audioCount);
  const archivedCount = draft.stations.filter((station) => station.archived).length;
  $('active-filter').textContent = `Actives (${draft.stations.length - archivedCount})`;
  $('archived-filter').textContent = `Archivées (${archivedCount})`;
  $('active-filter').setAttribute('aria-pressed', String(!archived));
  $('archived-filter').setAttribute('aria-pressed', String(archived));
  const rows = entries.map(({ station, original, fact }) => {
    const item = document.createElement('li');
    const button = document.createElement('button');
    const identity = document.createElement('span');
    identity.className = 'station-row-title';
    const proposal = station.media.find(media => media.kind === 'image');
    const source = proposalUrl(station.id, proposal) ?? original?.imageUrl;
    const image = document.createElement(source ? 'img' : 'span');
    if (source) { image.src = source; image.loading = 'lazy'; image.decoding = 'async'; image.alt = ''; }
    else { image.className = 'station-image-placeholder'; image.setAttribute('aria-hidden', 'true'); }
    const copy = document.createElement('span');
    const title = document.createElement('strong');
    const detail = document.createElement('small');
    const prefix = `${station.id}. `;
    title.textContent = station.title.startsWith(prefix) ? station.title.slice(prefix.length) : station.title;
    detail.textContent = `${station.id}${station.sector ? ` · ${station.sector}` : ''}`;
    copy.append(title, detail); identity.append(image, copy);
    button.type = 'button';
    button.dataset.station = station.id;
    if (station.id === selected) button.setAttribute('aria-current', 'true');
    const badge = document.createElement('span');
    badge.className = 'status-chip';
    badge.textContent = station.archived ? 'Archivée' : !original ? 'Nouvelle' : changes.edited.includes(station.id) ? 'Modifiée' : 'Historique';
    const audio = document.createElement('span'); audio.className = 'station-value'; audio.textContent = `${fact.audioCount}/7 pistes`;
    const attention = document.createElement('span'); attention.className = `status-chip ${fact.reviewCount ? 'attention' : ''}`;
    attention.textContent = fact.reviewCount ? `${fact.reviewCount} langue(s)` : 'Détail';
    const arrow = document.createElement('span'); arrow.className = 'station-arrow'; arrow.textContent = '›'; arrow.setAttribute('aria-hidden', 'true');
    button.append(identity, badge, audio, attention, arrow);
    item.append(button);
    return item;
  });
  $('stations').replaceChildren(...rows);
  $('empty-list').hidden = entries.length > 0;
}

const proposalKey = (id, { kind, language, sha256 }) => `${id}:${kind}:${language}:${sha256}`;
const proposalUrl = (id, proposal) => proposal && (proposals.get(proposalKey(id, proposal)) ??
  (hasMediaStore() ? `/api/media/${proposal.sha256}` : undefined));

function renderPreview() {
  const original = baseline.get(selected);
  const image = currentStation().media.find(({ kind }) => kind === 'image');
  const source = proposalUrl(selected, image) ?? original?.imageUrl;
  $('preview-title').textContent = form.elements.title.value.trim() || 'Titre à renseigner';
  $('preview-sector').textContent = form.elements.sector.value;
  $('preview-description').textContent = form.elements.description.value || form.elements.subtitle.value;
  const element = $('preview-image');
  if (source && element.getAttribute('src') !== source) element.src = source;
  if (!source) element.removeAttribute('src');
  element.hidden = !source;
}

function renderMedia() {
  const station = currentStation();
  const original = baseline.get(selected);
  const language = $('audio-language').value;
  const resource = original?.audio.find((track) => track.language === language);
  const proposedAudio = station.media.find((item) => item.kind === 'audio' && item.language === language);
  const candidate = proposalUrl(selected, proposedAudio);
  const source = candidate ?? (resource?.status !== 'unavailable' ? resource?.url : '');
  const kilobytes = (bytes) => `${Math.round(bytes / 1024).toLocaleString('fr')} Kio`;
  $('audio-facts').textContent = candidate ? `Aperçu de la proposition · ${proposedAudio.name} · ${kilobytes(proposedAudio.bytes)}` :
    !source ? 'Aucun enregistrement pour cette langue.' :
      `Catalogue · ${resource.status === 'ready' ? 'disponible' : 'à confirmer'} · ${kilobytes(resource.bytes)}`;
  const audio = $('audio-preview');
  if (source && audio.getAttribute('src') !== source) audio.src = source;
  if (!source && audio.hasAttribute('src')) { audio.removeAttribute('src'); audio.load(); }
  audio.hidden = !source;
  showMediaDuration(candidate ? audio.duration : resource?.durationSeconds);
  $('inspect-audio').hidden = !hasMediaStore() || studio?.cloudflareSharedDrafts || !proposedAudio || !candidate;
  $('inspect-audio-result').textContent = '';
  const item = (content) => {
    const node = document.createElement('li');
    node.textContent = content;
    return node;
  };
  $('credits').replaceChildren(...(original?.photos ?? []).map(({ caption, source }) => item([caption, source].filter(Boolean).join(' · '))));
  $('proposed').replaceChildren(...station.media.map((proposal, index) => {
    const { kind, language, name, credit, bytes, sha256 } = proposal;
    const category = kind === 'image' ? 'Couverture' : `Audio ${language.toUpperCase()}`;
    const node = item(`${category} · ${name} · ${kilobytes(bytes)}${credit ? ` · ${credit}` : ''} · SHA-256 ${sha256}`);
    if (!proposalUrl(selected, proposal)) node.append(' · Fichier à sélectionner de nouveau pour l’aperçu.');
    if (hasMediaStore()) {
      const download = document.createElement('a');
      download.href = proposalUrl(selected, proposal);
      download.download = name;
      download.textContent = ' Télécharger le fichier';
      node.append(download);
    }
    if (!station.archived) {
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = 'Retirer';
      remove.setAttribute('aria-label', `Retirer la proposition ${category}`);
      remove.addEventListener('click', () => {
        if (hasUnsavedEdits() || languages.dirty() || narrationStudio?.dirty()) {
          status('Enregistrez d’abord les modifications de la station et de ses contenus par langue.', true);
          return;
        }
        if (kind !== 'audio') removeProposalUrl(selected, proposal);
        changeDraft((next) => {
          const current = next.stations.find(({ id }) => id === selected);
          if (kind === 'audio') replaceStudioAudio(current, language, undefined, undefined);
          else current.media.splice(index, 1);
        }, 'Proposition retirée du brouillon.');
        $('media-kind').focus();
      });
      node.append(remove);
    }
    return node;
  }));
}

function showMediaDuration(seconds) {
  const label = $('media-duration');
  label.hidden = !Number.isFinite(seconds) || seconds <= 0;
  if (label.hidden) return;
  label.textContent = `Durée · ${Math.floor(seconds / 60)} min ${String(Math.floor(seconds % 60)).padStart(2, '0')} s`;
}

$('audio-preview').addEventListener('loadedmetadata', (event) => showMediaDuration(event.currentTarget.duration));

$('media-storage-check').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  const message = $('media-storage-status');
  const size = new Intl.NumberFormat('fr', { style: 'unit', unit: 'megabyte', maximumFractionDigits: 1 });
  button.disabled = true;
  message.textContent = 'Vérification de la capacité réservée…';
  try {
    const { reservedBytes, limitBytes, outsideDraft, stored } = await api('media/usage');
    const remaining = size.format(Math.max(0, limitBytes - reservedBytes) / 1e6);
    message.textContent = `${remaining} disponibles dans la limite de l’atelier · ${stored} fichiers enregistrés · ${outsideDraft} hors du brouillon actuel. Ces derniers peuvent appartenir à d’autres versions.`;
  } catch (error) { message.textContent = error.message; }
  finally { button.disabled = false; }
});

function removeProposalUrl(id, proposal) {
  const key = proposalKey(id, proposal);
  if (!proposals.has(key)) return;
  URL.revokeObjectURL(proposals.get(key));
  proposals.delete(key);
}

window.addEventListener('beforeunload', (event) => {
  if (draft && (hasPendingInputs() || languages.navigationDirty?.() || localChanges || pendingSaves || mediaBusy)) event.preventDefault();
});

function selectStation(id) {
  if (selected === id) return true;
  if (!canLeave() || mediaBusy) return false;
  selected = id;
  $('media-form').reset();
  syncMediaInput();
  render();
  $('station-heading').focus();
  return true;
}

function syncMediaInput() {
  const image = $('media-kind').value === 'image';
  $('media-credit').required = image;
  $('media-file').accept = image ? '.jpg,.jpeg,.png,.webp' : '.mp3,audio/mpeg';
}

const languageReadiness = new Map();
let readinessRequest = 0;

function renderLanguageRow(station, original, language, published) {
  const translation = station.translations?.[language];
  const audio = station.media.find((item) => item.kind === 'audio' && item.language === language);
  const historicalAudio = original?.audio.find((item) => item.language === language);
  const script = station.transcripts?.[language];
  const narration = station.studio?.narrations?.[language];
  const audioSha256 = audio?.sha256 ?? historicalAudio?.sha256;
  const hasCompleteTranslation = Object.keys(STATION_FIELDS).every((key) => !station[key]?.trim() || translation?.fields[key]?.trim());
  const sheetLabel = language === 'fr' ? 'Fiche de référence' : hasCompleteTranslation
    ? translation.status === 'validated' ? 'Fiche traduite et validée' : 'Traduction de la fiche à vérifier'
    : 'Traduction de la fiche à compléter';
  const audioLabel = audio ? 'Audio proposé' : historicalAudio?.status === 'ready' ? 'Audio du catalogue' :
    historicalAudio?.status === 'unverified' ? 'Audio à vérifier' : 'Audio manquant';
  const scriptLabel = script ? script.audioSha256 !== audioSha256 ? 'Repères liés à un autre audio' :
    script.review === 'validated' ? 'Transcription validée' : 'Transcription à relire'
    : audio && audio.sha256 !== historicalAudio?.sha256 ? 'Transcription à préparer pour ce MP3'
    : !original ? 'Transcription manquante'
    : !published ? 'Vérification du texte indisponible'
    : ['missing', 'french-fallback'].includes(published.mode) ? 'Transcription dans cette langue manquante'
    : published.reviewed ? 'Transcription du catalogue relue' : 'Transcription du catalogue à relire';
  const row = document.createElement('li');
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = languageNames.of(language);
  button.addEventListener('click', () => {
    adminShell?.openStation(station.id, 'sync', { lang: language });
  });
  const summary = document.createElement('span');
  const narrationLabel = narration ? narration.status === 'validated' ? 'Narration validée' : 'Narration à vérifier' : '';
  summary.textContent = [sheetLabel, narrationLabel, audioLabel, scriptLabel].filter(Boolean).join(' · ');
  row.append(button, summary);
  if (narrationStudio) {
    const openStudio = document.createElement('button');
    openStudio.type = 'button';
    openStudio.textContent = 'Studio';
    openStudio.setAttribute('aria-label', `Studio · ${languageNames.of(language)}`);
    openStudio.addEventListener('click', () => adminShell?.openStation(station.id, 'translations', { lang: language }));
    row.append(openStudio);
  }
  return row;
}

async function renderLanguageReadiness() {
  const request = ++readinessRequest;
  const station = currentStation();
  if (!station) return;
  const original = baseline.get(station.id);
  const list = $('language-readiness-list');
  const progress = $('language-readiness-status');
  if (list.dataset.station !== station.id) list.replaceChildren();
  list.dataset.station = station.id;
  if (original && !languageReadiness.has(station.id)) {
    const loading = Promise.all(LANGUAGES.map((language) => api(`languages?stationId=${station.id}&language=${language}&summary=1`)
      .catch(() => undefined)));
    languageReadiness.set(station.id, loading);
  }
  progress.textContent = original && !list.children.length ? 'Vérification des contenus du catalogue…' : '';
  const published = await languageReadiness.get(station.id) ?? [];
  if (request !== readinessRequest || currentStation()?.id !== station.id) return;
  if (original && published.some((item) => !item)) languageReadiness.delete(station.id);
  progress.textContent = '';
  list.replaceChildren(...LANGUAGES.map((language, index) => renderLanguageRow(station, original, language, published[index])));
}

$('language-readiness').addEventListener('toggle', (event) => {
  if (event.currentTarget.open) void renderLanguageReadiness();
});

$('search').addEventListener('input', renderList);
$('stations').addEventListener('click', (event) => {
  const button = event.target.closest('[data-station]');
  if (button) {
    if (adminShell) adminShell.openStation(button.dataset.station, 'overview');
    else selectStation(button.dataset.station);
  }
});
for (const [id, value] of [['active-filter', false], ['archived-filter', true]]) {
  $(id).addEventListener('click', () => { archived = value; renderList(); });
}
$('add').addEventListener('click', () => {
  if (!canLeave() || mediaBusy) return;
  changeDraft((next) => {
    selected = addStation(next);
    archived = false;
    $('search').value = '';
  }, 'Nouvelle station ajoutée au brouillon.');
  adminShell?.openStation(selected, 'overview');
  form.elements.title.focus();
});
$('duplicate-station').addEventListener('click', () => {
  if (!canLeave()) return;
  const copyMedia = !!hasMediaStore();
  const mediaMessage = copyMedia ? 'Les médias proposés sont réutilisés. Les fichiers du catalogue d’origine restent attachés à la station source.' :
    'Importez les médias dans la nouvelle station après la copie.';
  if (!window.confirm(`Créer une nouvelle station à partir de « ${currentStation().title} » ? ${mediaMessage}`)) return;
  changeDraft((next) => {
    selected = duplicateStation(next, selected, { copyMedia });
    archived = false;
    $('search').value = '';
  }, 'Copie créée dans le brouillon. Vérifiez le titre et les contenus par langue.');
  adminShell?.openStation(selected, 'overview');
  form.elements.title.focus();
});
form.addEventListener('input', () => {
  $('save').disabled = !hasUnsavedEdits();
  $('changes').textContent = $('save').disabled ? '' : 'Modifications à enregistrer';
  renderPreview();
  clearTimeout(autoSaveTimer);
  if (studio && $('auto-save').checked && !conflict && !$('save').disabled) {
    autoSaveTimer = setTimeout(() => {
      if ($('auto-save').checked && !conflict && hasUnsavedEdits() && form.checkValidity()) form.requestSubmit();
    }, 1200);
  }
});
form.addEventListener('submit', (event) => {
  event.preventDefault();
  clearTimeout(autoSaveTimer);
  changeDraft((next) => {
    const station = next.stations.find(({ id }) => id === selected);
    for (const key of fields) station[key] = form.elements.namedItem(key).value;
  }, 'Station enregistrée dans le brouillon.');
  if (event.submitter && $('save').disabled) $('station-heading').focus();
});
$('archive').addEventListener('click', () => {
  if (!canLeave()) return;
  archived = !currentStation().archived;
  changeDraft((next) => { next.stations.find(({ id }) => id === selected).archived = archived; },
    archived ? 'Station archivée. Son identifiant est conservé.' : 'Station restaurée dans le brouillon.');
});
for (const [id, offset] of [['up', -1], ['down', 1]]) {
  $(id).addEventListener('click', () => {
    if (!canLeave()) return;
    changeDraft((next) => moveStation(next, selected, offset), 'Ordre enregistré dans le brouillon.');
    if ($(id).disabled) $('station-heading').focus();
  });
}
$('audio-language').addEventListener('change', renderMedia);
$('inspect-audio').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  const id = selected;
  const language = $('audio-language').value;
  const proposal = currentStation()?.media.find((item) => item.kind === 'audio' && item.language === language);
  if (!proposal) return;
  button.disabled = true;
  $('inspect-audio-result').textContent = 'Décodage du MP3 en cours…';
  try {
    const result = await api('media/inspect-audio', 'POST', { sha256: proposal.sha256 });
    if (id !== selected || $('audio-language').value !== language) return;
    $('inspect-audio-result').textContent = `Durée décodée · ${result.durationSeconds.toLocaleString('fr', { maximumFractionDigits: 3 })} s · SHA-256 vérifié.`;
  } catch (error) { if (id === selected && $('audio-language').value === language) $('inspect-audio-result').textContent = error.message; }
  finally { button.disabled = false; }
});
$('media-kind').addEventListener('change', syncMediaInput);
$('media-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (mediaBusy) return;
  if (hasUnsavedEdits() || languages.dirty() || narrationStudio?.dirty()) {
    status('Enregistrez d’abord les modifications de la station.', true);
    return;
  }
  const id = selected;
  const kind = $('media-kind').value;
  const language = kind === 'audio' ? $('audio-language').value : null;
  const credit = $('media-credit').value.trim();
  const file = $('media-file').files[0];
  const submit = event.submitter;
  mediaBusy = true;
  submit.disabled = true;
  const submitLabel = submit.textContent;
  submit.textContent = 'Vérification du fichier…';
  submit.classList.add('is-busy');
  submit.setAttribute('aria-busy', 'true');
  try {
    status('Vérification du fichier…');
    const media = hasMediaStore() ? await uploadMedia(file, kind) : await inspectMedia(file, kind);
    const next = structuredClone(draft);
    const station = next.stations.find((item) => item.id === id);
    if (!station || station.archived || id !== selected || $('media-file').files[0] !== file ||
        hasUnsavedEdits() || languages.dirty() || narrationStudio?.dirty()) {
      throw new Error('La station a changé pendant la vérification. Sélectionnez de nouveau le fichier.');
    }
    const previous = station.media.find((item) => item.kind === kind && item.language === language);
    const proposal = { ...media, kind, language, credit };
    if (kind === 'audio') replaceStudioAudio(station, language, proposal,
      previous?.sha256 === proposal.sha256 ? undefined : { sha256: proposal.sha256, origin: 'imported' });
    else {
      station.media = station.media.filter((item) => item !== previous);
      station.media.push(proposal);
    }
    const validated = validateDraft(next, catalog);
    if (kind !== 'audio' && previous && previous.sha256 !== media.sha256) removeProposalUrl(id, previous);
    if (!hasMediaStore() && !proposalUrl(id, proposal)) proposals.set(proposalKey(id, proposal), URL.createObjectURL(file.slice(0, file.size, media.mime)));
    updateDraft(validated, 'Proposition jointe au brouillon. L’original reste disponible.');
    $('media-form').reset();
    syncMediaInput();
  } catch (error) { status(error.message, true); }
  finally { mediaBusy = false; submit.disabled = false; submit.textContent = submitLabel; submit.classList.remove('is-busy'); submit.removeAttribute('aria-busy'); }
});

async function uploadMedia(file, kind, repair = false) {
  if (studio?.remote) {
    const ticket = await api('media/upload', 'POST', { name: file.name, bytes: file.size, kind });
    const response = await fetch(ticket.url, {
      method: 'PUT', body: file, headers: { 'Content-Type': ticket.mime, 'x-upsert': 'false' },
      credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
    });
    if (!response.ok) throw new Error('Le transfert vers le stockage privé a échoué.');
    return await api('media/finish', 'POST', { id: ticket.id });
  }
  const response = await fetch('/api/media?kind=' + kind + (repair ? '&repair=1' : ''), {
    method: 'POST', body: file,
    ...(cloudflareVisitorUrl && { redirect: 'manual' }),
    headers: { 'Content-Type': 'application/octet-stream', 'X-Editorial-File': encodeURIComponent(file.name) },
  });
  if (response.type === 'opaqueredirect') throw new Error('La session a expiré. Reconnectez-vous avant de reprendre l’envoi.');
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}

function getBackupSnapshot() {
  if (!studio?.revision || !hasMediaStore()) throw new Error('Enregistrez d’abord le brouillon partagé.');
  if (pendingSaves || publicationBusy || localChanges || conflict || hasPendingInputs()) {
    throw new Error('Enregistrez les modifications en cours avant de traiter une sauvegarde.');
  }
  return { draft, catalog, revision: studio.revision };
}

const backup = setupBackupEditor({
  getSnapshot: getBackupSnapshot,
  async readMedia(item) {
    const response = await fetch('/api/media/' + item.sha256, { cache: 'no-store', redirect: 'manual' });
    if (response.status !== 200 || response.headers.get('Content-Type')?.split(';')[0] !== item.mime) {
      throw new Error(`Le média « ${item.name} » est indisponible. Réessayez avant de considérer le lot comme sauvegardé.`);
    }
    return response.blob();
  },
  async restore(target, current, report) {
    const workspace = $('workspace');
    const stage = workspace.querySelector('.admin-stage');
    const locked = [workspace.previousElementSibling, document.querySelector('.admin-sidebar'),
      ...[...workspace.children].filter(element => element !== stage && element !== backup.panel),
      ...[...(stage?.children ?? [])].filter(element => !element.contains(backup.panel))].filter(Boolean);
    const previous = locked.map((element) => element.inert);
    locked.forEach((element) => { element.inert = true; });
    try {
      if ((await api('studio')).revision !== current.revision) throw new Error('Un autre poste a enregistré un brouillon plus récent. Rechargez et préparez une nouvelle sauvegarde de sécurité.');
      for (const [index, { item, blob }] of target.media.entries()) {
        report(`Restauration et contrôle du média ${index + 1}/${target.media.length}…`);
        const restored = await uploadMedia(new File([blob], item.name, { type: item.mime }), item.kind, Boolean(studio.cloudflareSharedDrafts));
        if (restored.sha256 !== item.sha256) throw new Error(`Le média « ${item.name} » n’a pas pu être rétabli à l’identique.`);
      }
      const { revision } = await api('draft', 'PUT', { draft: target.draft, revision: current.revision });
      studio.revision = revision;
      lastSaved = Date.now();
      draft = target.draft;
      selected = draft.stations.find((station) => !station.archived)?.id;
      archived = false;
      $('search').value = '';
      $('storage-status').textContent = `Brouillon restauré et enregistré ${storagePlace()}.`;
      render();
      languages.refresh(true);
      narrationStudio?.refresh(true);
    } finally { locked.forEach((element, index) => { element.inert = previous[index]; }); }
  },
});

$('import').addEventListener('click', () => $('draft-file').click());
$('draft-file').addEventListener('change', async (event) => {
  const file = event.currentTarget.files[0];
  event.currentTarget.value = '';
  if (!file || !canLeave()) return;
  if (museumEditor?.dirty()) {
    status('Enregistrez les paramètres du musée avant de remplacer le brouillon.', true);
    return;
  }
  try {
    if (file.size > MAX_DRAFT_BYTES) throw new Error('Le fichier de brouillon dépasse 1 Mio.');
    const next = validateDraft(JSON.parse(await file.text()), catalog);
    if (studio?.cloudflareSharedDrafts && studio.revision && !backup.hasSafetyBackup(getBackupSnapshot())) {
      backup.panel.open = true;
      throw new Error('Vérifiez la sauvegarde du brouillon actuel dans « Sauvegarde et récupération » avant de le remplacer.');
    }
    if (JSON.stringify(draft) !== JSON.stringify(createDraft(catalog)) &&
        !window.confirm('Ouvrir ce fichier remplacera le brouillon de cet atelier. Continuer ?')) return;
    for (const link of proposals.values()) URL.revokeObjectURL(link);
    proposals.clear();
    selected = next.stations.find((station) => !station.archived)?.id;
    archived = false;
    $('search').value = '';
    $('media-form').reset();
    syncMediaInput();
    updateDraft(next, 'Brouillon ouvert et validé.');
    languages.refresh(true);
    narrationStudio?.refresh(true);
  } catch (error) { status(`Impossible d’ouvrir le brouillon. ${error.message}`, true); }
});
function downloadDraft(content, name) {
  const blob = new Blob([content], { type: 'application/json' });
  if (blob.size > MAX_DRAFT_BYTES) throw new Error('Le brouillon dépasse 1 Mio.');
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

let historyRefresh = 0;
async function refreshDraftHistory() {
  const serial = ++historyRefresh;
  const message = $('draft-history-status');
  const list = $('draft-history-list');
  try {
    const { entries } = await api('draft/history');
    if (serial !== historyRefresh) return;
    message.textContent = entries.length ? '' : 'Les nouvelles sauvegardes apparaîtront ici.';
    list.replaceChildren(...entries.map(({ revision, author, savedAt }) => {
      const item = document.createElement('li');
      const label = document.createElement('span');
      label.textContent = `${new Date(savedAt).toLocaleString('fr')} · ${author}`;
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = 'Exporter cette sauvegarde';
      button.setAttribute('aria-label', `${button.textContent} du ${label.textContent}`);
      button.addEventListener('click', async () => {
        button.disabled = true;
        try {
          const previous = validateDraft(await api(`draft/history/${revision}`), catalog);
          downloadDraft(JSON.stringify(previous), `d-day-brouillon-${revision.slice(0, 8)}.json`);
          message.textContent = 'État du brouillon exporté.';
        } catch (error) { message.textContent = error.message; }
        finally { button.disabled = false; }
      });
      item.append(label, button);
      return item;
    }));
  } catch (error) {
    if (serial === historyRefresh) message.textContent = error.message;
  }
}

$('draft-history').addEventListener('toggle', (event) => {
  if (event.currentTarget.open) void refreshDraftHistory();
});

$('export').addEventListener('click', () => {
  try {
    if (hasUnsavedEdits() || languages.dirty()) throw new Error('Enregistrez la station ou son contenu par langue avant d’exporter le brouillon.');
    if (museumEditor?.dirty()) throw new Error('Enregistrez les paramètres du musée avant d’exporter le brouillon.');
    if (narrationStudio?.dirty()) throw new Error('Enregistrez la narration ou le glossaire avant d’exporter le brouillon.');
    const content = JSON.stringify(validateDraft(draft, catalog), null, 2);
    downloadDraft(content, 'd-day-omaha-brouillon.json');
    status('Brouillon exporté. Transmettez les fichiers médias proposés séparément pour revue.');
  } catch (error) { status(error.message, true); }
});

$('export-local-draft').addEventListener('click', () => {
  try {
    const saved = localStorage.getItem(storageKey);
    if (!saved) throw new Error('Aucun brouillon local disponible.');
    downloadDraft(saved, 'd-day-omaha-brouillon-navigateur.json');
    status('Brouillon de ce navigateur exporté.');
  } catch (error) { status(error.message, true); }
});

function publishStatus(message, error = false) {
  $('publication-status').textContent = message;
  $('publication-status').toggleAttribute('data-error', error);
}

const publicationLabels = {
  queued: 'En attente', building: 'Préparation du déploiement', verifying: 'Vérification des fichiers',
  activating: 'Activation en cours', confirming: 'Vérification de la version servie', published: 'Publication vérifiée',
  restored: 'Restauration vérifiée', failed: 'Échec', cancelled: 'Annulée',
};
const finalPublication = new Set(['published', 'restored', 'failed', 'cancelled']);

function publishedBefore(id) {
  return studio.publication?.jobs.some((job) => job.releaseId === id && (job.status === 'published' || job.status === 'restored'));
}

function displayPublicationJob() {
  clearTimeout(publicationTimer);
  const area = $('publication-job');
  if (studio.canBuild) {
    const build = studio.build;
    area.hidden = !build;
    $('cancel-publication').hidden = true;
    if (!build) return false;
    const labels = { queued: 'Demande enregistrée', dispatching: 'En attente du serveur de préparation', running: 'Préparation de l’aperçu en cours',
      ready: 'Aperçu prêt', failed: 'Préparation de l’aperçu interrompue. Vous pouvez relancer la demande.' };
    area.textContent = labels[build.status] + (build.run_id ? ` · exécution ${build.run_id}` : '');
    const pending = ['queued', 'dispatching', 'running'].includes(build.status);
    if (pending) publicationTimer = setTimeout(() => {
      refreshVersions($('version-list').value).catch((error) => { publishStatus(error.message, true); displayPublicationJob(); });
    }, 5000);
    return pending;
  }
  const latest = studio.publication?.jobs.at(-1);
  area.hidden = !latest;
  $('cancel-publication').hidden = !(studio.canActivate && latest && ['queued', 'building', 'verifying'].includes(latest.status));
  if (!latest) return false;
  area.textContent = `${publicationLabels[latest.status]} · version ${latest.releaseId.slice(0, 8)}`;
  const pending = !finalPublication.has(latest.status);
  if (pending) publicationTimer = setTimeout(() => {
    refreshVersions($('version-list').value).catch((error) => publishStatus(error.message, true));
  }, 2500);
  return pending;
}

function renderPublication() {
  if (!studio) return;
  const busy = publicationBusy || !!saveOperation || pendingSaves > 0;
  const pendingPublication = displayPublicationJob();
  const selectedVersion = $('version-list').value;
  $('reload-draft').hidden = !conflict;
  $('reload-draft').disabled = busy;
  $('persist-draft').disabled = busy || conflict;
  $('retry-draft').hidden = !localChanges || busy || conflict;
  $('validate-draft').disabled = busy || !studio.revision || localChanges || conflict;
  $('prepare-release').disabled = busy || conflict || (studio.canBuild && pendingPublication);
  $('prepare-release').textContent = saveOperation === 'preview' ? 'Préparation en cours…' : 'Préparer l’aperçu';
  $('version-list').disabled = busy || !$('version-list').options.length;
  $('preview-release').disabled = studio.canBuild ? busy || !studio.canPreview || !studio.previewVersion :
    $('version-list').disabled || studio.canPreview === false || !studio.versions.some(({ id }) => id === selectedVersion);
  $('preview-release').textContent = studio.canBuild && studio.previewRevision && studio.previewRevision !== studio.revision ? 'Voir l’aperçu antérieur' : 'Voir l’aperçu';
  $('preview-release').hidden = studio.canBuild && !$('preview-link').hidden;
  const active = studio.publication?.active?.releaseId ?? studio.active;
  const restoring = studio.cloudflarePublication && selectedVersion === studio.cloudflarePublication.baseline;
  const obsolete = studio.canBuild && !restoring && (studio.previewVersion !== selectedVersion || studio.previewRevision !== studio.revision);
  $('activate-release').disabled = $('version-list').disabled || !studio.canActivate || pendingPublication || selectedVersion === active ||
    obsolete || localChanges || conflict || hasPendingInputs();
  $('cancel-publication').disabled = busy;
  $('activate-release').textContent = studio.cloudflarePublication
    ? selectedVersion === studio.cloudflarePublication.baseline ? 'Revenir à cette ancienne version' : 'Publier sur le site'
    : studio.remote
    ? publishedBefore(selectedVersion) ? 'Revenir à cette ancienne version' : 'Publier sur le site'
    : studio.active ? 'Remplacer la version locale' : 'Activer sur ce poste';
  adminShell?.updateStatus();
}

function displayVersions(preferred) {
  const versions = new Map(studio.versions.map((item) => [item.id, item.createdAt]));
  for (const job of studio.publication?.jobs ?? []) if (publishedBefore(job.releaseId) && !versions.has(job.releaseId)) {
    versions.set(job.releaseId, job.approvedAt);
  }
  const activeId = studio.publication?.active?.releaseId ?? studio.active;
  $('version-list').replaceChildren(...[...versions].map(([id, createdAt]) => new Option(
    `${new Date(createdAt).toLocaleString('fr')}${id === activeId ? ' · active' : ''} · ${id.slice(0, 8)}`, id)));
  if (preferred && versions.has(preferred)) $('version-list').value = preferred;
  const active = studio.versions.find(({ id }) => id === studio.active);
  $('deployed-version').hidden = !studio.cloudflareSharedDrafts;
  $('deployed-version').textContent = studio.publicVersion ? `Version actuellement publiée · ${studio.publicVersion.slice(0, 8)}.` :
    'Version publique non confirmée pour le moment.';
  const activeLabel = studio.cloudflarePublication ? ''
    : studio.remote ? (studio.publication ? activeId ? `Version publique vérifiée · ${activeId.slice(0, 8)}.` : 'Aucune version publique enregistrée.'
    : studio.canPreview ? 'Aperçu privé disponible. Publication distante à configurer.' : 'Origine d’aperçu privé et publication distante à configurer.') :
    active ? `Version locale active du ${new Date(active.createdAt).toLocaleString('fr')}.` :
    studio.active ? 'La version active est illisible. Sélectionnez une version précédente.' : 'Aucune version activée sur ce poste.';
  $('active-version').textContent = activeLabel + (studio.unreadable?.length ? ' Certaines versions sont illisibles.' : '');
  renderPublication();
}

async function refreshVersions(preferred) {
  const remote = await api('studio');
  const newCandidate = remote.previewVersion && remote.previewVersion !== studio.previewVersion &&
    remote.versions?.some(({ id }) => id === remote.previewVersion) ? remote.previewVersion : null;
  studio.active = remote.active;
  studio.publicVersion = remote.publicVersion;
  studio.versions = remote.versions;
  studio.unreadable = remote.unreadable;
  studio.publication = remote.publication;
  studio.cloudflarePublication = remote.cloudflarePublication;
  studio.canActivate = remote.canActivate;
  studio.build = remote.build;
  studio.canPreview = remote.canPreview;
  studio.previewVersion = remote.previewVersion;
  studio.previewRevision = remote.previewRevision;
  if (studio.canBuild) $('version-tools').hidden = !remote.cloudflarePublication;
  displayVersions(newCandidate ?? preferred);
  if (previewIntent && previewIntent.revision === remote.revision && studio.previewRevision === remote.revision && studio.canPreview) {
    const intent = previewIntent;
    previewIntent = undefined;
    try { await showPreviewLink(studio.previewVersion, intent.station, intent.revision); }
    catch (error) {
      if (saveOperation === 'preview') throw error;
      publishStatus(error.message, true);
    }
  }
  return remote;
}

async function showPreviewLink(id, station, expectedRevision) {
  const { url } = await api('preview', 'POST', { id });
  if (expectedRevision && (studio.revision !== expectedRevision || studio.previewRevision !== expectedRevision ||
      studio.previewVersion !== id || localChanges || conflict || hasPendingInputs())) return;
  const target = new URL(url, location.href);
  if (studio.canBuild && station && /^\d{2}$/.test(station) && target.pathname === '/') {
    target.pathname = `/stop/${station}`;
    target.searchParams.set('hl', 'fr');
  }
  $('preview-link').href = target.href;
  $('preview-link').dataset.revision = studio.previewRevision ?? '';
  $('preview-link').hidden = false;
  renderPublication();
}

$('preview-link').addEventListener('click', () => {
  if ($('preview-link').dataset.revision === studio?.revision) {
    viewedPreviewRevision = studio.revision;
    adminShell?.updateStatus();
  }
});

function validateForm(formElement, section) {
  const invalid = [...formElement.elements].find(control => control.willValidate && !control.validity.valid);
  if (!invalid) return;
  const label = invalid.labels?.[0]?.textContent.trim() || invalid.name || 'Champ à compléter';
  throw new Error(`${section} · ${label} : ${invalid.validationMessage}`);
}

function submitForm(formElement, section) {
  validateForm(formElement, section);
  formElement.requestSubmit();
}

async function prepareCurrentPreview(revision) {
  publishStatus('Vérification de l’aperçu existant…');
  const remote = await refreshVersions();
  if (remote.revision !== revision) {
    conflict = true;
    throw new Error('Un autre administrateur a enregistré des modifications. Rechargez le brouillon avant de préparer l’aperçu.');
  }
  if (studio.canBuild) {
    if (studio.canPreview && studio.previewVersion && studio.previewRevision === revision) {
      displayVersions(studio.previewVersion);
      publishStatus('L’aperçu des modifications enregistrées est prêt. Sélectionnez Voir l’aperçu.');
      return;
    }
    if (['queued', 'dispatching', 'running'].includes(studio.build?.status)) {
      if (studio.build.revision !== revision) throw new Error('Un aperçu d’une autre révision est en cours de préparation. Attendez la fin dans Traitements, puis réessayez.');
      publishStatus('Préparation de l’aperçu déjà en cours. Retrouvez-la dans Traitements.');
      return;
    }
    publishStatus('Demande de préparation de l’aperçu…');
    const result = await api('prepare', 'POST', { revision });
    await refreshVersions();
    publishStatus(result.dispatchConfirmed === false ? 'Demande enregistrée. Confirmation du traitement en attente.' : 'Demande de préparation de l’aperçu enregistrée.');
    return;
  }
  publishStatus('Création et vérification de l’aperçu…');
  const { id } = await api('prepare', 'POST', { revision });
  await refreshVersions(id);
  publishStatus('L’aperçu est prêt. Sélectionnez Voir l’aperçu.');
}

async function saveOrPreview(wantsPreview = false) {
  if (saveOperation || publicationBusy || mediaBusy) return;
  if (conflict) { status('Conflit de sauvegarde. Exportez votre travail avant de recharger.', true); return; }
  if (wantsPreview && !studio) { status('La préparation d’un aperçu nécessite l’atelier connecté.', true); return; }
  saveOperation = wantsPreview ? 'preview' : 'save';
  savePhase = 'saving';
  saveError = '';
  clearTimeout(autoSaveTimer);
  const station = currentStation()?.archived ? undefined : adminShell.current().station;
  let section = 'overview';
  let saved = false;
  const stage = $('workspace').querySelector('.admin-stage');
  const wasInert = stage.inert;
  stage.inert = true;
  status('Enregistrement des modifications…');
  renderPublication();
  try {
    await saveChain;
    if (conflict) throw new Error('Conflit de sauvegarde. Exportez votre travail avant de recharger.');
    if ($('media-file').files.length) {
      section = 'media';
      throw new Error('Médias : joignez le fichier sélectionné avec Vérifier et joindre, ou retirez-le avant d’enregistrer.');
    }
    stagingSave = true;
    try {
      if (hasUnsavedEdits()) {
        submitForm(form, 'Informations de la station');
        if (hasUnsavedEdits()) throw new Error($('status').textContent || 'Les informations restent à enregistrer.');
      }
      section = languages.pendingSection();
      languages.saveChanges((element, title) => {
        section = element.id === 'translation-form' ? 'translations' : 'sync';
        submitForm(element, title);
      });
      section = 'translations';
      await narrationStudio?.saveChanges(validateForm);
      section = 'museum';
      if (museumEditor?.dirty()) {
        submitForm($('museum-settings').querySelector('form'), 'Paramètres du musée');
        if (museumEditor.dirty()) throw new Error(museumEditor.saveProblem() || 'Paramètres du musée : vérifiez les champs ou joignez ou retirez l’image sélectionnée.');
      }
    } finally { stagingSave = false; }
    section = null;
    if (hasPendingInputs()) throw new Error('Des modifications restent à enregistrer. Vérifiez le formulaire concerné.');
    if (studio) {
      if ((localChanges || !studio.revision) && !await persistDraft()) throw new Error(saveError || 'L’enregistrement distant n’est pas confirmé.');
    } else if ((localChanges || !lastSaved) && !persistLocalDraft('Modifications enregistrées sur ce poste.')) throw new Error(saveError);
    if (localChanges || conflict || hasPendingInputs()) throw new Error('L’enregistrement de toutes les modifications n’est pas confirmé.');
    saved = true;
    if (languages.hasUnsentReference()) {
      section = 'sync';
      throw new Error('Le texte à synchroniser reste une saisie de travail. Lancez ou annulez la demande de synchronisation avant de poursuivre.');
    }
    status(`Modifications enregistrées ${storagePlace()}.`);
    if (!wantsPreview) return;
    savePhase = 'preparing';
    $('preview-link').hidden = true;
    previewStation = station;
    previewIntent = studio.canBuild ? { revision: studio.revision, station } : undefined;
    adminShell.navigate('#publication');
    await prepareCurrentPreview(studio.revision);
  } catch (error) {
    if (wantsPreview) previewIntent = undefined;
    if (!saved || section || conflict) saveError = error.message;
    status(error.message, true);
    publishStatus(error.message, true);
  } finally {
    saveOperation = null;
    savePhase = null;
    stage.inert = wasInert;
    if (saveError && section) {
      if (section === 'museum') adminShell.navigate('#museum');
      else if (selected) adminShell.openStation(selected, section);
    }
    renderPublication();
    adminShell?.updateStatus();
  }
}

async function publicationAction(work, trigger = document.activeElement?.closest?.('button')) {
  if (publicationBusy || saveOperation || pendingSaves || mediaBusy) return;
  if (hasPendingInputs()) { publishStatus('Enregistrez vos modifications dans le brouillon avant de continuer.', true); return; }
  publicationBusy = true;
  publishStatus('Envoi de la demande…');
  const action = trigger;
  const label = action?.textContent;
  action?.classList.add('is-busy');
  action?.setAttribute('aria-busy', 'true');
  $('preview-link').hidden = true;
  renderPublication();
  if (action) action.textContent = 'Envoi de la demande…';
  try { await work(); }
  catch (error) { publishStatus(error.message, true); }
  finally { publicationBusy = false; if (action) action.textContent = label; action?.classList.remove('is-busy'); action?.removeAttribute('aria-busy'); renderPublication(); }
}

$('version-list').addEventListener('change', () => { $('preview-link').hidden = true; renderPublication(); });
$('retry-draft').addEventListener('click', () => {
  if (!localChanges || pendingSaves || publicationBusy || conflict || saveOperation) return;
  void saveOrPreview();
});
$('persist-draft').addEventListener('click', () => void saveOrPreview());
$('reload-draft').addEventListener('click', () => {
  if (!window.confirm('Le brouillon affiché sera remplacé. Avez-vous exporté vos modifications ?')) return;
  publicationAction(async () => {
    const remote = await api('studio');
    draft = remote.draft ? validateDraft(remote.draft, catalog) : createDraft(catalog);
    studio = remote;
    conflict = false;
    localChanges = false;
    saveError = '';
    selected = draft.stations.find((station) => !station.archived)?.id;
    $('storage-status').textContent = `Brouillon relu ${storagePlace()}.`;
    displayVersions();
    render();
    languages.refresh(true);
    narrationStudio?.refresh(true);
  });
});

$('sign-out').addEventListener('click', async () => {
  if ((hasPendingInputs() || localChanges || pendingSaves) && !window.confirm('Des saisies peuvent être perdues. Se déconnecter ?')) return;
  if (cloudflareVisitorUrl) {
    const signOut = $('sign-out');
    signOut.disabled = true;
    try { await signOutFromAccess(); }
    catch (error) {
      status(error.message, true);
      signOut.disabled = false;
    }
    return;
  }
  try {
    await api('session/logout', 'POST');
    localChanges = false;
    window.location.replace(studio.visitorUrl ?? '/connexion');
  } catch (error) { status(error.message, true); }
});

async function signOutFromAccess() {
  const options = { cache: 'no-store', credentials: 'same-origin', redirect: 'manual' };
  const logout = await fetch('/cdn-cgi/access/logout', options);
  if (!logout.ok && logout.type !== 'opaqueredirect') throw new Error('Cloudflare Access n’a pas confirmé la déconnexion.');
  const session = await fetch('/api/studio', options);
  if (session.type !== 'opaqueredirect' && session.status !== 401 && session.status !== 403) {
    throw new Error('La fermeture de la session n’a pas pu être vérifiée.');
  }
  localChanges = false;
  window.location.replace(cloudflareVisitorUrl);
}

window.addEventListener('pagehide', () => {
  if (!cloudflareVisitorUrl) return;
  document.body.hidden = true;
  document.body.inert = true;
});

window.addEventListener('pageshow', (event) => {
  if (cloudflareVisitorUrl && event.persisted) window.location.reload();
});

const languages = setupLanguageEditor({
  api,
  getContext(language) {
    const station = currentStation();
    if (!station) return null;
    const original = baseline.get(station.id);
    const publishedAudio = original?.audio.find((track) => track.language === language);
    const proposal = station.media.find((item) => item.kind === 'audio' && item.language === language);
    const mediaUrl = proposal ? proposalUrl(station.id, proposal) : publishedAudio?.status !== 'unavailable' ? publishedAudio?.url : '';
    return { station, original, language, publishedAudio, proposal, mediaUrl, studio: !!studio && (!proposal || !!hasMediaStore()),
      canAlign: !!(studio?.canAlign && proposal && !station.archived),
      sha256: proposal?.sha256 ?? (publishedAudio?.status === 'ready' ? publishedAudio.sha256 : ''), corpusRevision: catalog.revision };
  },
  save(id, kind, language, value) {
    try {
      if (hasUnsavedEdits()) throw new Error('Enregistrez les champs de la station avant son contenu par langue.');
      const next = structuredClone(draft);
      const station = next.stations.find((item) => item.id === id);
      if (!station || station.archived) throw new Error('Cette station est archivée ou indisponible.');
      if (kind === 'transcripts') {
        const previous = station.transcripts?.[language];
        if (value.review !== 'validated' && previous?.review === 'validated') (station.approvedTranscripts ??= {})[language] = previous;
        if (value.review === 'validated' && station.approvedTranscripts) {
          delete station.approvedTranscripts[language];
          if (!Object.keys(station.approvedTranscripts).length) delete station.approvedTranscripts;
        }
      }
      if (kind === 'translations') {
        const sources = station.studio?.translationSources?.[language];
        const previous = station.translations?.[language]?.fields;
        if (sources) {
          for (const [field, source] of Object.entries(sources)) {
            if (!Object.hasOwn(value.fields, field)) delete sources[field];
            else if (value.fields[field] !== previous?.[field]) source.origin = 'edited';
          }
        }
      }
      (station[kind] ??= {})[language] = value;
      updateDraft(next, 'Contenu par langue enregistré dans le brouillon.');
      return true;
    } catch (error) { status(error.message, true); return false; }
  },
});
$('validate-draft').addEventListener('click', () => publicationAction(async () => {
  publishStatus('Vérification en cours…');
  const { errors, warnings } = await api('validate', 'POST', { revision: studio.revision });
  const rows = [
    ...errors.map((message) => ({ message, kind: 'error', label: 'À corriger' })),
    ...warnings.map((message) => ({ message, kind: 'warning', label: 'À savoir' })),
  ];
  $('publication-report').replaceChildren(...rows.map(({ message, kind, label }) => {
    const item = document.createElement('li');
    item.className = kind;
    item.textContent = `${label} — ${message}`;
    return item;
  }));
  $('publication-report').hidden = !rows.length;
  publishStatus(errors.length ? 'Des corrections sont nécessaires.' : 'Vérifications du brouillon terminées.', errors.length > 0);
}));
$('prepare-release').addEventListener('click', () => void saveOrPreview(true));
$('preview-release').addEventListener('click', () => publicationAction(async () => {
  await showPreviewLink(studio.canBuild ? studio.previewVersion : $('version-list').value, previewStation);
  $('preview-link').focus();
  publishStatus('L’aperçu est disponible dans un onglet séparé.');
}));
$('activate-release').addEventListener('click', () => {
  if (publicationBusy || saveOperation || pendingSaves || mediaBusy || $('activate-release').disabled) return;
  const selected = $('version-list').selectedOptions[0];
  const action = studio.cloudflarePublication ? selected?.value === studio.cloudflarePublication.baseline ? 'Restaurer TESTv1 en ligne' : 'Publier TESTv1 en ligne'
    : studio.remote ? publishedBefore(selected?.value) ? 'Restaurer en ligne' : 'Publier en ligne' : 'Activer sur ce poste';
  const restoring = studio.cloudflarePublication && selected?.value === studio.cloudflarePublication.baseline ||
    studio.remote && publishedBefore(selected?.value);
  if (!selected || !window.confirm(restoring ? `Revenir à la version « ${selected.textContent} » pour tous les visiteurs ?` :
    `${action} la version « ${selected.textContent} » ? Toutes les modifications du brouillon correspondant seront visibles par les visiteurs.`)) return;
  publicationAction(async () => {
    const id = selected.value;
    if (studio.cloudflarePublication) {
      await api('activate', 'POST', { id, active: studio.active, generation: studio.cloudflarePublication.generation });
      await refreshVersions(id);
      publishStatus('Version publique TESTv1 confirmée par Cloudflare.');
      return;
    }
    if (studio.remote) {
      const { generation, active } = studio.publication;
      await api('activate', 'POST', { id, active: active?.releaseId ?? null, generation, kind: publishedBefore(id) ? 'restore' : 'publish', key: crypto.randomUUID() });
      await refreshVersions(id);
      publishStatus('Demande enregistrée. Suivez son état ci-dessous.');
      return;
    }
    publishStatus('Vérification des fichiers de la version…');
    await api('activate', 'POST', { id, active: studio.active });
    await refreshVersions(id);
    publishStatus('Version locale active. Les autres versions restent disponibles.');
  });
});

$('cancel-publication').addEventListener('click', () => publicationAction(async () => {
  await api('publication/cancel', 'POST', { id: studio.publication.jobs.at(-1).id });
  await refreshVersions($('version-list').value);
  publishStatus('Demande annulée.');
}));

try {
  const response = await fetch('/catalog.json');
  if (!response.ok) throw new Error('Le catalogue du projet est indisponible.');
  catalog = await response.json();
  baseline = new Map(catalog.stations.map((station) => [station.id, station]));
  storageKey = `dday-editorial-v1:${catalog.revision}`;
  draft = createDraft(catalog);
  const workspaceResponse = await fetch('/api/studio');
  if (workspaceResponse.status !== 404) {
    const workspace = await workspaceResponse.json();
    if (!workspaceResponse.ok) throw new Error(workspace.error || 'Accès à l’atelier refusé.');
    if (typeof workspace.cloudflareDraftScope === 'string' && /^[a-f0-9]{64}$/.test(workspace.cloudflareDraftScope)) {
      cloudflareVisitorUrl = workspace.visitorUrl;
      storageKey += ':' + workspace.cloudflareDraftScope;
      $('sign-out').hidden = false;
      $('editorial-hosted-browser').hidden = !!workspace.cloudflareSharedDrafts;
      if (workspace.cloudflareSharedDrafts) {
        $('editorial-hosted-shared').hidden = false;
        if (workspace.cloudflareMedia) $('editorial-hosted-shared').textContent = 'TESTv1 · Brouillon et médias privés partagés avec les comptes autorisés.';
        try { $('export-local-draft').hidden = !localStorage.getItem(storageKey); } catch { /* Local storage may be disabled. */ }
      }
    }
    if (workspace.enabled !== false) {
      studio = workspace;
      if (workspace.draft) draft = validateDraft(workspace.draft, catalog);
      $('publication').hidden = false;
      $('storage-status').textContent = workspace.draft ? `Brouillon enregistré ${storagePlace()}.` : 'Enregistrez un premier brouillon pour le vérifier.';
      if (workspace.remote || workspace.demo) $('sign-out').hidden = false;
      $('editorial-demo').hidden = !workspace.demo;
      if (workspace.remote) {
        $('publication-label').textContent = 'Brouillon partagé et versions';
        $('draft-state').textContent = 'Brouillon partagé du musée';
        $('version-heading').textContent = 'Aperçu et publication';
      }
      if (workspace.cloudflareSharedDrafts) {
        $('publication-label').textContent = 'Publication et historique';
        $('draft-state').textContent = '1. Enregistrer les modifications';
        $('release-preparation').hidden = !workspace.canBuild;
        $('validate-draft').hidden = !!workspace.canBuild;
        if (workspace.canBuild) {
          $('prepare-release').textContent = 'Préparer l’aperçu';
          $('version-heading').textContent = '3. Publier sur le site et historique';
        }
        $('version-tools').hidden = !workspace.cloudflarePublication;
        $('draft-history').hidden = false;
        $('media-storage').hidden = !workspace.cloudflareMedia;
      }
      displayVersions(workspace.active);
    }
  }
  if (!sharedDraft() && !studio?.draft) {
    try {
      const saved = localStorage.getItem(storageKey);
      if (saved) draft = validateDraft(JSON.parse(saved), catalog);
    } catch { status('Le brouillon local n’a pas pu être relu. Vous pouvez ouvrir un fichier exporté.', true); }
  }
  backup.panel.hidden = !hasMediaStore() || !!studio.remote;
  const museumPanel = $('museum-settings');
  museumEditor = setupMuseumEditor({
    panel: museumPanel,
    read: () => draft.museum,
    canUpload: hasMediaStore,
    upload: (file) => uploadMedia(file, 'image'),
    save(museum) {
      if (hasUnsavedEdits() || languages.dirty()) throw new Error('Enregistrez d’abord les modifications de la station.');
      if (publicationBusy) throw new Error('Attendez la fin de l’opération en cours.');
      if (!changeDraft((next) => {
        if (museum) next.museum = museum;
        else delete next.museum;
      }, 'Paramètres du musée ajoutés aux modifications.')) throw new Error($('status').textContent);
    },
  });
  museumPanel.hidden = false;
  narrationStudio = setupStudioEditor({
    getContext(language) {
      const station = currentStation();
      if (!station) return null;
      const original = baseline.get(station.id);
      const reference = original?.audio.find((track) => track.language === language && track.status !== 'unavailable');
      const activeMedia = station.media.find((item) => item.kind === 'audio' && item.language === language);
      return {
        draft, station, original, currentMedia: activeMedia ?? reference,
        mediaUrl: (media) => media.url ?? proposalUrl(station.id, media),
        studioCapabilities: studio?.studioCapabilities,
      };
    },
    mutate(change, message) {
      if (hasUnsavedEdits() || languages.dirty()) throw new Error('Enregistrez d’abord la station et ses autres contenus par langue.');
      const next = structuredClone(draft);
      const station = next.stations.find(({ id }) => id === selected);
      if (!station || station.archived) throw new Error('Sélectionnez une station active.');
      change(next, station);
      updateDraft(next, message);
    },
    openTimings(language) {
      adminShell?.openStation(selected, 'sync', { lang: language });
    },
    importAudio(language) {
      adminShell?.openStation(selected, 'media');
      $('media-panel').open = true;
      $('media-kind').value = 'audio';
      $('audio-language').value = language;
      syncMediaInput();
      $('media-file').focus();
    },
    async startJob(options) {
      if (hasPendingInputs() || !studio || pendingSaves || localChanges || conflict || !studio.revision) {
        throw new Error('Enregistrez le brouillon avant de lancer un traitement.');
      }
      return (await api('studio-job', 'POST', { revision: studio.revision, ...options })).job;
    },
    async readJob({ station, id }) {
      const query = new URLSearchParams({ station, ...(id ? { id } : {}) });
      return (await api(`studio-job?${query}`)).job;
    },
    cancelJob({ station, id }) {
      return api(`studio-job?${new URLSearchParams({ station, id })}`, 'DELETE');
    },
  });
  if (studio?.cloudflareStatistics) {
    const panel = $('statistics-panel');
    statisticsDashboard = setupStatisticsDashboard({ panel, api, stations: draft.stations });
    panel.hidden = false;
  }
  selected = draft.stations.find((station) => !station.archived)?.id;
  $('audio-language').replaceChildren(...LANGUAGES.map((id) => new Option(languageNames.of(id), id)));
  $('catalog').hidden = false;
  $('import').disabled = false;
  $('export').disabled = false;
  adminShell = setupAdminShell({
    state: () => ({ draft, catalog, baseline, studio, selected, conflict, pendingSaves, localChanges,
      dirty: hasPendingInputs() || languages.navigationDirty(), lastSaved, saveOperation, savePhase, saveError, publicationBusy, mediaBusy, viewedPreviewRevision }), selectStation, report: status,
    async selectLanguage(tab, language) {
      if (tab === 'sync') languages.openLanguage(language);
      else if (tab === 'audio' || tab === 'translations') {
        await narrationStudio?.openLanguage(language);
        if (tab === 'translations' && !languages.navigationDirty()) languages.openLanguage(language);
      }
    },
    async openJob(route) {
      if (route.tab === 'sync') await languages.openJob(route.job, route.language);
      else await narrationStudio?.openJob(route.job, route.language);
    },
    save: () => void saveOrPreview(), preview: () => void saveOrPreview(true),
  });
  for (const control of [adminShell.filter, adminShell.sort]) control.addEventListener('change', renderList);
  adminJobs = setupAdminJobs({ container: adminShell.jobPage, enabled: () => !!studio?.canListJobs, api,
    onChange: (jobs, stale) => adminShell.setJobs(jobs, stale),
    isVisible: () => adminShell.current().page === 'jobs', stationTitle: id => draft.stations.find(station => station.id === id)?.title,
    onOpen(job) {
      if (job.kind === 'build') { adminShell.navigate('#publication'); return; }
      const tab = job.kind === 'alignment' ? 'sync' : job.kind === 'translate' ? 'translations' : 'audio';
      adminShell.openStation(job.station, tab, { lang: job.languages[0], job: job.id });
    },
  });
  syncMediaInput();
  render();
  adminShell.start();
  if (adminShell.current().page === 'dashboard') void statisticsDashboard?.refresh();
  void adminJobs.refresh();
} catch (error) {
  $('summary').textContent = 'Atelier indisponible';
  status(error.message, true);
}
