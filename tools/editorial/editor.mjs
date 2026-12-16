import { addStation, createDraft, duplicateStation, LANGUAGES, MAX_DRAFT_BYTES, moveStation, replaceStudioAudio, STATION_FIELDS, summarizeDraft, validateDraft } from './draft.mjs';
import { inspectMedia } from './media.mjs';
import { setupLanguageEditor } from './language-editor.mjs';
import { setupBackupEditor } from './backup-editor.mjs';
import { setupMuseumEditor } from './museum-editor.mjs';
import { setupStatisticsDashboard } from './statistics-dashboard.mjs';
import { setupStudioEditor } from './studio-editor.mjs';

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

const sharedDraft = () => studio?.remote || studio?.cloudflareSharedDrafts;
const storagePlace = () => sharedDraft() ? 'à distance' : 'sur ce poste';
const hasMediaStore = () => studio && (!studio.cloudflareSharedDrafts || studio.cloudflareMedia);

function status(message, error = false) {
  $('status').textContent = message;
  $('status').toggleAttribute('data-error', error);
}

function currentStation() {
  return draft.stations.find(({ id }) => id === selected);
}

function hasUnsavedEdits() {
  const station = currentStation();
  return station && fields.some((key) => form.elements.namedItem(key).value !== station[key]);
}

function canLeave() {
  return (!hasUnsavedEdits() || window.confirm('Quitter les modifications non enregistrées de cette station ?')) &&
    languages.askLeave() && (narrationStudio?.askLeave() ?? true);
}

function hasPendingInputs() {
  return hasUnsavedEdits() || languages.dirty() || museumEditor?.dirty() || narrationStudio?.dirty();
}

async function api(path, method = 'GET', value) {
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
      if (snapshot === draft) {
        localChanges = false;
        status(`Brouillon enregistré ${storagePlace()}.`);
        $('storage-status').textContent = `Brouillon enregistré ${storagePlace()}.`;
      }
      if ($('draft-history').open) void refreshDraftHistory();
    } catch (error) {
      if (error.status === 409) conflict = true;
      if (snapshot === draft) {
        const message = error instanceof TypeError ?
          'Sauvegarde non confirmée. Vérifiez la connexion, puis réessayez ou exportez le brouillon.' : error.message;
        $('storage-status').textContent = message;
        status(message, true);
      }
    } finally {
      pendingSaves--;
      renderPublication();
    }
  });
}

function updateDraft(next, message) {
  draft = validateDraft(next, catalog);
  if (studio) {
    status('Le brouillon a changé. Enregistrement en cours.');
    $('publication-report').hidden = true;
    render();
    persistDraft();
    return;
  }
  try {
    localStorage.setItem(storageKey, JSON.stringify(draft));
    status(message);
  } catch {
    status(`${message} Stockage local indisponible. Exportez le fichier pour le conserver.`, true);
  }
  render();
}

function changeDraft(change, message) {
  try {
    const next = structuredClone(draft);
    change(next);
    updateDraft(next, message);
  } catch (error) { status(error.message, true); }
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
  if (!station) return;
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
}

function renderList() {
  const normalize = (value) => value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
  const search = normalize($('search').value.trim());
  const items = draft.stations.filter((station) => station.archived === archived &&
    normalize(`${station.id} ${station.title} ${station.sector}`).includes(search));
  const archivedCount = draft.stations.filter((station) => station.archived).length;
  $('active-filter').textContent = `Actives (${draft.stations.length - archivedCount})`;
  $('archived-filter').textContent = `Archivées (${archivedCount})`;
  $('active-filter').setAttribute('aria-pressed', String(!archived));
  $('archived-filter').setAttribute('aria-pressed', String(archived));
  const rows = items.map((station) => {
    const item = document.createElement('li');
    const button = document.createElement('button');
    const id = document.createElement('span');
    const title = document.createElement('span');
    id.textContent = station.id;
    id.className = 'index';
    const prefix = `${station.id}. `;
    title.textContent = station.title.startsWith(prefix) ? station.title.slice(prefix.length) : station.title;
    button.type = 'button';
    button.dataset.station = station.id;
    if (station.id === selected) button.setAttribute('aria-current', 'true');
    button.append(id, title);
    item.append(button);
    return item;
  });
  $('stations').replaceChildren(...rows);
  $('empty-list').hidden = items.length > 0;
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
  if (draft && (hasPendingInputs() || localChanges)) event.preventDefault();
});

function selectStation(id) {
  if (selected === id || !canLeave()) return;
  selected = id;
  $('media-form').reset();
  syncMediaInput();
  render();
  $('station-heading').focus();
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
    if (!languages.openLanguage(language)) return;
    $('language-panel').open = true;
    $('editor-language').focus();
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
    openStudio.addEventListener('click', () => void narrationStudio.openLanguage(language));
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
  if (button) selectStation(button.dataset.station);
});
for (const [id, value] of [['active-filter', false], ['archived-filter', true]]) {
  $(id).addEventListener('click', () => { archived = value; renderList(); });
}
$('add').addEventListener('click', () => {
  if (!canLeave()) return;
  changeDraft((next) => {
    selected = addStation(next);
    archived = false;
    $('search').value = '';
  }, 'Nouvelle station ajoutée au brouillon.');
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
  submit.disabled = true;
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
  finally { submit.disabled = false; }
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
    const locked = [workspace.previousElementSibling, ...[...workspace.children].filter((element) => element !== backup.panel)];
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
    const labels = { queued: 'Demande enregistrée', dispatching: 'GitHub Actions attend le runner', running: 'Compilation en cours',
      ready: 'Candidat prêt pour l’aperçu privé', failed: 'Compilation interrompue. Vous pouvez relancer la demande.' };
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
  const busy = publicationBusy || pendingSaves > 0;
  const pendingPublication = displayPublicationJob();
  const selectedVersion = $('version-list').value;
  $('reload-draft').hidden = !conflict;
  $('reload-draft').disabled = busy;
  $('persist-draft').disabled = busy || conflict;
  $('retry-draft').hidden = !localChanges || busy || conflict;
  $('validate-draft').disabled = busy || !studio.revision || localChanges || conflict;
  $('prepare-release').disabled = $('validate-draft').disabled || (studio.canBuild && pendingPublication);
  $('version-list').disabled = busy || !$('version-list').options.length;
  $('preview-release').disabled = $('version-list').disabled || studio.canPreview === false || !studio.versions.some(({ id }) => id === selectedVersion);
  if (studio.canBuild && studio.previewVersion !== selectedVersion) $('preview-release').disabled = true;
  const active = studio.publication?.active?.releaseId ?? studio.active;
  $('activate-release').disabled = $('version-list').disabled || !studio.canActivate || pendingPublication || selectedVersion === active;
  $('cancel-publication').disabled = busy;
  $('activate-release').textContent = studio.cloudflarePublication
    ? selectedVersion === studio.cloudflarePublication.baseline ? 'Restaurer cette version' : 'Publier cette version'
    : studio.remote
    ? publishedBefore(selectedVersion) ? 'Restaurer cette version' : 'Publier cette version'
    : studio.active ? 'Remplacer la version locale' : 'Activer sur ce poste';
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
  if (studio.canBuild) $('version-tools').hidden = !remote.cloudflarePublication;
  displayVersions(newCandidate ?? preferred);
}

async function publicationAction(work) {
  if (hasPendingInputs()) { publishStatus('Enregistrez vos modifications dans le brouillon avant de continuer.', true); return; }
  publicationBusy = true;
  $('preview-link').hidden = true;
  renderPublication();
  try { await work(); }
  catch (error) { publishStatus(error.message, true); }
  finally { publicationBusy = false; renderPublication(); }
}

$('version-list').addEventListener('change', () => { $('preview-link').hidden = true; renderPublication(); });
$('retry-draft').addEventListener('click', () => {
  if (!localChanges || pendingSaves || publicationBusy || conflict) return;
  status('Nouvelle tentative de sauvegarde…');
  $('status').focus();
  persistDraft();
});
$('persist-draft').addEventListener('click', () => {
  if (hasUnsavedEdits() || languages.dirty()) {
    publishStatus('Enregistrez la station ou son contenu par langue avant d’enregistrer le brouillon.', true);
    return;
  }
  if (museumEditor?.dirty()) {
    publishStatus('Enregistrez les paramètres du musée avant d’enregistrer le brouillon.', true);
    return;
  }
  if (narrationStudio?.dirty()) {
    publishStatus('Enregistrez la narration ou le glossaire avant d’enregistrer le brouillon.', true);
    return;
  }
  persistDraft();
});
$('reload-draft').addEventListener('click', () => {
  if (!window.confirm('Le brouillon affiché sera remplacé. Avez-vous exporté vos modifications ?')) return;
  publicationAction(async () => {
    const remote = await api('studio');
    draft = remote.draft ? validateDraft(remote.draft, catalog) : createDraft(catalog);
    studio = remote;
    conflict = false;
    localChanges = false;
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
$('prepare-release').addEventListener('click', () => publicationAction(async () => {
  if (studio.canBuild) {
    await api('prepare', 'POST', { revision: studio.revision });
    await refreshVersions();
    publishStatus('Demande de compilation enregistrée.');
    return;
  }
  publishStatus('Création et vérification de l’aperçu…');
  const { id } = await api('prepare', 'POST', { revision: studio.revision });
  await refreshVersions(id);
  publishStatus('L’aperçu est prêt. Ouvrez-le pour vérifier le rendu.');
}));
$('preview-release').addEventListener('click', () => publicationAction(async () => {
  const { url } = await api('preview', 'POST', { id: $('version-list').value });
  $('preview-link').href = url;
  $('preview-link').hidden = false;
  $('preview-link').focus();
  publishStatus('L’aperçu est disponible dans un onglet séparé.');
}));
$('activate-release').addEventListener('click', () => {
  const selected = $('version-list').selectedOptions[0];
  const action = studio.cloudflarePublication ? selected?.value === studio.cloudflarePublication.baseline ? 'Restaurer TESTv1 en ligne' : 'Publier TESTv1 en ligne'
    : studio.remote ? publishedBefore(selected?.value) ? 'Restaurer en ligne' : 'Publier en ligne' : 'Activer sur ce poste';
  if (!selected || !window.confirm(`${action} la version « ${selected.textContent} » après vérification de ses fichiers ?`)) return;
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
        $('publication-label').textContent = workspace.canBuild || workspace.cloudflarePublication ? 'Brouillon et versions TESTv1' : 'Brouillon partagé TESTv1';
        $('draft-state').textContent = 'Brouillon partagé';
        $('release-preparation').hidden = !workspace.canBuild;
        $('validate-draft').hidden = !!workspace.canBuild;
        if (workspace.canBuild) {
          $('prepare-release').textContent = 'Compiler un candidat';
          $('version-heading').textContent = 'Aperçu privé et publication TESTv1';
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
      changeDraft((next) => {
        if (museum) next.museum = museum;
        else delete next.museum;
      }, 'Paramètres du musée enregistrés dans le brouillon.');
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
      if (!languages.openLanguage(language)) return;
      $('language-panel').open = true;
      $('editor-language').focus();
    },
    importAudio(language) {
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
  syncMediaInput();
  render();
} catch (error) {
  $('summary').textContent = 'Atelier indisponible';
  status(error.message, true);
}
