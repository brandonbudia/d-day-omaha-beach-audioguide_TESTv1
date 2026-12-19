import { LANGUAGES, STATION_FIELDS } from './draft.mjs';

const $ = (id) => document.getElementById(id);
const names = new Intl.DisplayNames('fr', { type: 'language' });
const labels = { title: 'Titre public', subtitle: 'Résumé de parcours', description: 'Texte de la fiche', sector: 'Secteur' };
const reviewed = { draft: 'brouillon', review: 'à vérifier', validated: 'validée pour une prochaine version' };
const observedStates = { omitted: 'omission', ambiguous: 'ambiguïté', untimed: 'temps non confirmé' };
const wordLanguage = (language) => language === 'fr' || language === 'en';
const clone = (value) => structuredClone(value);
const emptyRow = () => ({ text: '', startSeconds: '', endSeconds: '', words: '[]' });

function rowsOf({ segments, untimedPhrases = [] }) {
  const rows = segments.map(({ text, startSeconds, endSeconds, wordTimings }) => ({
    text, startSeconds: String(startSeconds), endSeconds: endSeconds === undefined ? '' : String(endSeconds),
    words: JSON.stringify(wordTimings ?? [], null, 2),
  }));
  untimedPhrases.forEach(({ text, beforeSegment }, index) => rows.splice(beforeSegment + index, 0, { ...emptyRow(), text }));
  return rows;
}

export function rowsFromAlignment(comparison, previous, language) {
  return comparison.reference.map((text, index) => {
    const identical = previous[index]?.text === text ? previous[index] : undefined;
    const words = comparison.wordTimings.filter(({ phraseIndex }) => phraseIndex === index).map(({ phraseIndex, ...word }) => word);
    let bounds = comparison.segments.find(({ phraseIndex }) => phraseIndex === index);
    if (!bounds && wordLanguage(language)) {
      const units = comparison.units.filter(({ phraseIndex }) => phraseIndex === index);
      const first = units[0]?.timing;
      const last = units.at(-1)?.timing;
      if (first && last) bounds = { startSeconds: first.startSeconds, endSeconds: last.endSeconds };
    }
    return { ...emptyRow(), ...identical, text,
      ...(bounds ? { startSeconds: String(bounds.startSeconds), endSeconds: String(bounds.endSeconds) } : {}),
      ...(wordLanguage(language) ? { words: JSON.stringify(words, null, 2) } : {}) };
  });
}

function field(text, kind, value, onInput) {
  const label = document.createElement('label');
  label.textContent = text;
  const input = document.createElement(kind === 'textarea' ? 'textarea' : 'input');
  if (kind === 'number') { input.type = 'number'; input.step = '0.001'; input.min = '0'; }
  if (kind === 'textarea') input.rows = 2;
  input.value = value;
  input.addEventListener('input', () => onInput(input.value));
  label.append(input);
  return label;
}

function action(text, callback) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = text;
  button.addEventListener('click', callback);
  return button;
}

export function setupLanguageEditor({ getContext, save, api }) {
  const selector = $('editor-language');
  const audio = $('transcript-audio');
  const alignmentPanel = $('alignment-panel');
  const languagePanel = $('language-panel');
  const acousticStart = $('acoustic-start');
  const compareButton = $('alignment-form').querySelector('button[type=submit]');
  const acousticLabel = acousticStart.textContent;
  const compareLabel = compareButton.textContent;
  const referenceButton = action('Reprendre le texte de la demande', () => {
    if (!acousticJob?.reference || sameReference(acousticJob.reference)) return;
    if ($('acoustic-reference').value.trim() && !window.confirm('Remplacer le texte de synchronisation par celui de cette demande ?')) return;
    $('acoustic-reference').value = acousticJob.reference.join('\n');
    acousticSeen = true;
    referenceEdited = true;
    renderAcousticJob();
    $('acoustic-reference').focus();
  });
  referenceButton.hidden = true;
  $('acoustic-status').after(referenceButton);
  selector.replaceChildren(...LANGUAGES.map((id) => new Option(names.of(id), id)));
  let context, model, saved, original, comparison, intervalEnd, activeKey;
  let acousticJob, acousticTimer, acousticResult = false, acousticSeen = false, referenceEdited = false, acousticQuery = 0;
  let acousticRequest, requestedJobId, acousticError;
  const acousticSends = new Set();
  const comparisonSends = new Set();
  const undo = [];

  function report(message, error = false) {
    $('transcript-status').textContent = message;
    $('transcript-status').toggleAttribute('data-error', error);
  }

  const dirty = () => model && JSON.stringify(model) !== JSON.stringify(saved);
  const translationDirty = () => model && saved && (JSON.stringify(model.fields) !== JSON.stringify(saved.fields) || model.translationReview !== saved.translationReview);
  const transcriptDirty = () => model && saved && (JSON.stringify(model.rows) !== JSON.stringify(saved.rows) || model.review !== saved.review || model.reference !== saved.reference);
  const unsentReference = () => referenceEdited && Boolean($('acoustic-reference').value.trim()) &&
    !sameReference(acousticJob?.reference);
  const navigationDirty = () => dirty() || unsentReference();
  const askLeave = () => !navigationDirty() || window.confirm('Quitter les changements de langue ou de transcription sans les enregistrer ?');
  const checkpoint = () => {
    const latest = JSON.stringify(model);
    if (undo.at(-1) !== latest) undo.push(latest);
    if (undo.length > 35) undo.shift();
    $('transcript-undo').disabled = !undo.length || context.station.archived;
  };

  function clearComparison() {
    comparison = undefined;
    acousticResult = false;
    $('alignment-report').textContent = '';
    $('alignment-issues').replaceChildren();
    $('alignment-apply').hidden = true;
  }

  function showComparison(result, generated = false) {
    comparison = result;
    acousticResult = generated;
    const issues = comparison.units.filter(({ status }) => status !== 'timed').map(({ text, status, phraseIndex }) =>
      `Passage ${phraseIndex + 1} · ${observedStates[status] ?? status} · ${text}`);
    issues.push(...comparison.insertions.map(({ text }) => `Ajout observé · ${text}`), ...comparison.warnings);
    $('alignment-issues').replaceChildren(...issues.slice(0, 60).map(value => {
      const item = document.createElement('li');
      item.textContent = value;
      return item;
    }));
    $('alignment-report').textContent = `${comparison.metrics.timed}/${comparison.metrics.referenceUnits} éléments horodatés · ${issues.length} observations à examiner${issues.length > 60 ? ' · 60 affichées' : ''}.`;
    $('alignment-apply').hidden = !comparison.reference.length;
  }

  const acousticReference = () => $('acoustic-reference').value.split(/\r?\n/).map(text => text.trim()).filter(Boolean);
  const sameReference = (reference) => JSON.stringify(reference) === JSON.stringify(acousticReference());
  const acousticPending = () => ['queued', 'dispatching', 'running'].includes(acousticJob?.status);
  const acousticSelection = () => ({ stationId: context.station.id, language: context.language, audioSha256: context.sha256 });
  const canWatchAcoustic = () => context?.canAlign && languagePanel.open && alignmentPanel.open && !alignmentPanel.hidden;

  function pauseAcousticPolling() {
    clearTimeout(acousticTimer);
    acousticQuery++;
    acousticRequest = undefined;
  }

  function syncAcousticControls() {
    const sending = acousticSends.has(activeKey);
    const checking = acousticRequest?.query === acousticQuery;
    acousticStart.disabled = sending || checking || acousticPending();
    acousticStart.textContent = sending ? 'Envoi de la demande…' : acousticLabel;
    acousticStart.classList.toggle('is-busy', sending);
    acousticStart.setAttribute('aria-busy', String(sending));
  }

  function syncComparisonControls() {
    const sending = comparisonSends.has(activeKey);
    compareButton.disabled = sending;
    compareButton.textContent = sending ? 'Comparaison en cours…' : compareLabel;
    compareButton.classList.toggle('is-busy', sending);
    compareButton.setAttribute('aria-busy', String(sending));
  }

  function renderAcousticJob() {
    syncAcousticControls();
    referenceButton.hidden = true;
    if (acousticSends.has(activeKey)) {
      $('acoustic-status').textContent = 'Envoi de la demande…';
      return;
    }
    if (!acousticJob) {
      if (acousticError) $('acoustic-status').textContent = acousticError;
      return;
    }
    const labels = { queued: 'Demande enregistrée', dispatching: 'En attente du runner GitHub', running: 'Analyse en cours',
      failed: 'Analyse interrompue. Vérifiez la durée du MP3 puis relancez si nécessaire.', ready: 'Proposition prête pour la relecture',
      cancelled: 'Analyse annulée' };
    $('acoustic-status').textContent = (labels[acousticJob.status] ?? 'Traitement enregistré') + (acousticJob.runId ? ` · exécution ${acousticJob.runId}` : '');
    if (acousticJob.status === 'ready') {
      if (sameReference(acousticJob.reference) && acousticJob.result?.comparison) showComparison(acousticJob.result.comparison, true);
      else {
        if (acousticResult) clearComparison();
        if (requestedJobId && acousticJob.result?.comparison) {
          showComparison(acousticJob.result.comparison, true);
          $('alignment-apply').hidden = true;
        }
        referenceButton.hidden = !acousticJob.reference?.length;
        $('acoustic-status').textContent += ' · Le texte affiché a changé depuis cette demande.';
      }
    }
    if (acousticError) $('acoustic-status').textContent = `${acousticError} · ${$('acoustic-status').textContent}`;
  }

  async function loadAcousticJob() {
    if (!canWatchAcoustic() || acousticSends.has(activeKey)) return;
    clearTimeout(acousticTimer);
    if (acousticRequest?.query === acousticQuery) return;
    const request = { key: activeKey, query: acousticQuery };
    acousticRequest = request;
    syncAcousticControls();
    const current = () => request.query === acousticQuery && request.key === activeKey && canWatchAcoustic();
    try {
      const { job } = await api(`alignment?${new URLSearchParams({ ...acousticSelection(), ...(requestedJobId ? { id: requestedJobId } : {}) })}`);
      if (!current()) return;
      if (job && !acousticSeen && !$('acoustic-reference').value.trim()) $('acoustic-reference').value = job.reference.join('\n');
      acousticSeen = true;
      acousticJob = job;
      renderAcousticJob();
      if (!job && requestedJobId) $('acoustic-status').textContent = 'Ce traitement est indisponible pour le MP3 actuel.';
      if (acousticPending()) acousticTimer = setTimeout(loadAcousticJob, 6000);
    } catch (error) {
      if (current()) {
        $('acoustic-status').textContent = error.message;
        if (acousticPending()) acousticTimer = setTimeout(loadAcousticJob, 10000);
      }
    } finally {
      if (acousticRequest === request) {
        acousticRequest = undefined;
        syncAcousticControls();
      }
    }
  }

  function renderTranslation() {
    const { language, station } = context;
    const panel = $('translation-form');
    panel.hidden = language === 'fr';
    $('translation-review').value = model.translationReview;
    $('translation-fields').replaceChildren(...Object.entries(STATION_FIELDS).map(([key, length]) => {
      const group = document.createElement('div');
      if (key === 'description' || key === 'subtitle') group.className = 'wide';
      const reference = document.createElement('p');
      reference.className = 'muted language-reference';
      reference.lang = 'fr';
      reference.textContent = station[key] ? `FR · ${station[key]}` : 'FR · champ vide';
      const label = field(labels[key], 'textarea', model.fields[key] ?? '', (value) => {
        model.fields[key] = value;
        if (model.translationReview === 'validated') $('translation-review').value = model.translationReview = 'review';
      });
      label.lastChild.name = key;
      label.lastChild.maxLength = length;
      label.lastChild.lang = language;
      group.append(label, reference);
      return group;
    }));
    for (const element of panel.elements) element.disabled = station.archived;
  }

  function renderRows() {
    const search = $('transcript-search').value.trim().toLocaleLowerCase(context.language);
    const disabled = context.station.archived;
    $('transcript-rows').replaceChildren(...model.rows.flatMap((row, index) => {
      if (search && !row.text.toLocaleLowerCase(context.language).includes(search)) return [];
      const item = document.createElement('fieldset');
      item.className = 'transcript-row';
      item.disabled = disabled;
      const title = document.createElement('legend');
      title.textContent = `Passage ${index + 1}`;
      const description = field('Texte du passage', 'textarea', row.text, (value) => {
        if (value !== row.text && row.words !== '[]') {
          row.words = '[]';
          if (wordsInput) wordsInput.value = row.words;
          report('Texte modifié. Revérifiez les repères mot à mot de ce passage.');
        }
        row.text = value;
        markForReview();
      });
      description.lastChild.lang = context.language;
      description.lastChild.maxLength = 4000;
      const bounds = document.createElement('div');
      bounds.className = 'transfer transcript-bounds';
      const start = field('Début en secondes', 'number', row.startSeconds, (value) => { row.startSeconds = value; markForReview(); });
      const end = field('Fin en secondes', 'number', row.endSeconds, (value) => { row.endSeconds = value; markForReview(); });
      bounds.append(start, end);
      item.append(title, description, bounds);
      let wordsInput;
      if (wordLanguage(context.language)) {
        const words = document.createElement('details');
        const summary = document.createElement('summary');
        summary.textContent = 'Repères mot à mot';
        const input = field('Mots horodatés (JSON)', 'textarea', row.words, (value) => { row.words = value; markForReview(); });
        wordsInput = input.lastChild;
        words.append(summary, input);
        item.append(words);
      }
      const controls = document.createElement('div');
      controls.className = 'transfer';
      const play = action('Écouter le passage', async () => {
        try {
          if (row.startSeconds === '' || !audio.hasAttribute('src')) throw new Error('Choisissez un passage minuté avec une piste disponible.');
          intervalEnd = row.endSeconds === '' ? null : Number(row.endSeconds);
          audio.currentTime = Number(row.startSeconds);
          await audio.play();
        } catch (error) { report(error.message, true); }
      });
      controls.append(play, action('Retirer le passage', () => { checkpoint(); model.rows.splice(index, 1); markForReview(); renderRows(); }));
      item.append(controls);
      item.addEventListener('focusin', (event) => { if (event.target.matches('textarea,input')) checkpoint(); });
      return [item];
    }));
  }

  function renderStatus() {
    const { language, station, publishedAudio, proposal } = context;
    const translation = station.translations?.[language];
    const script = station.transcripts?.[language];
    const changedAudio = proposal && publishedAudio?.sha256 && proposal.sha256 !== publishedAudio.sha256;
    const translationStatus = language === 'fr' ? 'fiche de référence' : translation ?
      `${reviewed[translation.status]}${Object.keys(STATION_FIELDS).some((key) => (key === 'title' || station[key]?.trim()) && !translation.fields[key]?.trim()) ? ', incomplète' : ''}` :
      language === 'en' && context.original?.englishTitle ? 'titre d’origine disponible' : 'aucune proposition';
    const narrationStatus = proposal ? `MP3 proposé${changedAudio ? ', nouvel audio' : ''}` : publishedAudio?.status === 'ready' ? 'MP3 disponible' :
      publishedAudio?.status === 'unverified' ? 'audio à vérifier' : 'audio indisponible';
    const transcriptStatus = script ? script.audioSha256 === context.sha256 ? reviewed[script.review] : 'empreinte devenue incompatible' :
      original ? changedAudio ? 'texte d’origine, anciens repères incompatibles' : 'texte d’origine disponible' : 'transcription indisponible';
    $('language-availability').textContent = `Fiche · ${translationStatus} | Audio · ${narrationStatus} | Transcription · ${transcriptStatus}`;
    $('transcript-identity').textContent = context.sha256 ? `SHA-256 audio · ${context.sha256}` : 'Choisissez un MP3 pour lier et enregistrer une transcription.';
    $('transcript-original').hidden = !original;
    $('transcript-original').disabled = station.archived;
  }

  function markForReview() {
    if (model.review === 'validated') $('transcript-review').value = model.review = 'review';
  }

  function renderTranscript() {
    $('transcript-reference').value = model.reference;
    $('transcript-review').value = model.review;
    for (const id of ['transcript-reference', 'transcript-review', 'transcript-add', 'transcript-save']) $(id).disabled = context.station.archived;
    $('transcript-save').disabled ||= !context.sha256;
    $('transcript-undo').disabled = !undo.length || context.station.archived;
    $('alignment-panel').hidden = !context.studio || !context.sha256 || context.station.archived;
    $('acoustic-form').hidden = !context.canAlign;
    $('acoustic-use-narration').hidden = !context.station.studio?.narrations?.[context.language]?.text?.trim();
    renderRows();
    renderStatus();
  }

  function refresh(reset = false, watchJobs = true) {
    const previous = context;
    context = getContext(selector.value);
    if (!context?.station) {
      pauseAcousticPolling();
      activeKey = undefined;
      model = undefined;
      return;
    }
    const { station, language, mediaUrl } = context;
    const key = `${station.id}:${language}:${context.sha256 ?? ''}`;
    const script = station.transcripts?.[language];
    const translation = station.translations?.[language];
    if (!reset && key === activeKey && previous?.station.archived === station.archived) {
      if (!dirty() && JSON.stringify(translation) !== JSON.stringify(previous?.station.translations?.[language])) {
        model.fields = clone(translation?.fields ?? {});
        model.translationReview = translation?.status ?? 'draft';
        saved = clone(model);
        renderTranslation();
      }
      renderStatus();
      return;
    }
    activeKey = key;
    pauseAcousticPolling();
    acousticJob = null;
    requestedJobId = undefined;
    acousticError = undefined;
    acousticSeen = false;
    referenceEdited = false;
    $('acoustic-reference').value = '';
    $('acoustic-text-file').value = '';
    $('acoustic-status').textContent = '';
    renderAcousticJob();
    syncComparisonControls();
    original = undefined;
    undo.length = 0;
    model = {
      fields: clone(translation?.fields ?? {}), translationReview: translation?.status ?? 'draft',
      rows: script ? (script.audioSha256 === context.sha256 ? rowsOf(script) : rowsOf(script).map(({ text }) => ({ ...emptyRow(), text }))) : [],
      review: script?.audioSha256 === context.sha256 ? script?.review ?? 'draft' : 'draft',
      reference: script?.referenceOnlyParagraphs.join('\n\n') ?? '',
    };
    saved = clone(model);
    $('transcript-search').value = '';
    clearComparison();
    report('');
    intervalEnd = null;
    if (mediaUrl && audio.getAttribute('src') !== mediaUrl) audio.src = mediaUrl;
    if (!mediaUrl && audio.hasAttribute('src')) { audio.removeAttribute('src'); audio.load(); }
    $('transcript-player').hidden = !mediaUrl;
    renderTranslation();
    renderTranscript();
    if (watchJobs) void loadAcousticJob();
    if (!context.original) return;
    const params = new URLSearchParams({ stationId: station.id, language });
    api(`languages?${params}`).then((result) => {
      if (activeKey !== key) return;
      original = result.published.transcript;
      renderStatus();
    }).catch(() => { if (activeKey === key) report('Le texte d’origine est momentanément indisponible.', true); });
  }

  function openLanguage(language, watchJobs = true) {
    if (!LANGUAGES.includes(language)) return false;
    if (language === context?.language) return true;
    if (!askLeave()) { selector.value = context.language; return false; }
    selector.value = language;
    refresh(true, watchJobs);
    return true;
  }
  selector.addEventListener('change', () => { openLanguage(selector.value); });
  $('translation-review').addEventListener('change', (event) => { model.translationReview = event.target.value; });
  $('translation-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const { station, language } = context;
    const missing = Object.keys(STATION_FIELDS).filter(key => (key === 'title' || station[key]?.trim()) && !model.fields[key]?.trim());
    if (model.translationReview === 'validated' && missing.length) {
      report(`Complétez les champs traduits avant de valider la fiche : ${missing.map(key => labels[key]).join(', ')}.`, true);
      return;
    }
    const translation = { id: station.id, language, status: model.translationReview, fields: clone(model.fields) };
    if (save(station.id, 'translations', language, translation)) {
      saved.fields = clone(model.fields); saved.translationReview = model.translationReview;
      $('translation-form').querySelector('[type=submit]').focus();
      report('Traduction ajoutée aux modifications.');
    }
  });
  $('transcript-add').addEventListener('click', () => {
    checkpoint(); model.rows.push(emptyRow()); $('transcript-search').value = ''; markForReview(); renderRows();
    $('transcript-rows').lastElementChild.querySelector('textarea').focus();
  });
  $('transcript-undo').addEventListener('click', () => {
    if (!undo.length) return;
    const { rows, review, reference } = JSON.parse(undo.pop());
    Object.assign(model, { rows, review, reference });
    renderTranscript();
    report('Dernière modification de transcription annulée.');
  });
  $('transcript-reference').addEventListener('focus', checkpoint);
  $('transcript-reference').addEventListener('input', (event) => { model.reference = event.target.value; markForReview(); });
  $('transcript-review').addEventListener('change', (event) => { checkpoint(); model.review = event.target.value; });
  $('transcript-original').addEventListener('click', () => {
    if (model.rows.length && !window.confirm('Remplacer les passages affichés par le texte d’origine ?')) return;
    checkpoint();
    model.rows = original.audioSha256 && original.audioSha256 === context.sha256 && original.segments.length ? rowsOf(original) :
      original.paragraphs.map((text) => ({ ...emptyRow(), text }));
    model.reference = original.referenceOnlyParagraphs.join('\n\n');
    model.review = 'review';
    renderTranscript();
  });
  $('transcript-search').addEventListener('input', renderRows);
  $('transcript-speed').addEventListener('change', (event) => { if (event.target.checkValidity() && event.target.valueAsNumber) audio.playbackRate = event.target.valueAsNumber; });
  $('transcript-seek').addEventListener('click', () => {
    const input = $('transcript-position');
    if (Number.isFinite(input.valueAsNumber) && input.checkValidity() && Number.isFinite(audio.duration)) {
      intervalEnd = null;
      audio.currentTime = Math.min(input.valueAsNumber, audio.duration);
    }
  });
  audio.addEventListener('timeupdate', () => { if (intervalEnd !== null && audio.currentTime >= intervalEnd) { audio.pause(); intervalEnd = null; } });
  $('transcript-form').addEventListener('submit', (event) => {
    event.preventDefault();
    try {
      const { language, station, sha256, corpusRevision } = context;
      const segments = [];
      const untimedPhrases = [];
      for (const row of model.rows) {
        if (!row.text.trim()) throw new Error('Renseignez le texte de chaque passage ou retirez le passage vide.');
        if (row.startSeconds === '') {
          if (row.endSeconds !== '' || (wordLanguage(language) && row.words.trim() !== '[]')) throw new Error('Un passage sans début ne peut pas contenir de repères.');
          untimedPhrases.push({ text: row.text, beforeSegment: segments.length });
          continue;
        }
        const startSeconds = Number(row.startSeconds);
        const bounds = row.endSeconds === '' ? {} : { endSeconds: Number(row.endSeconds) };
        const words = wordLanguage(language) ? { wordTimings: JSON.parse(row.words) } : {};
        segments.push({ text: row.text, startSeconds, ...bounds, ...words });
      }
      const referenceOnlyParagraphs = model.reference.split(/\n\s*\n/).map((text) => text.trim()).filter(Boolean);
      // FR/EN support unaligned words inside timed passages. Unaligned whole passages stay readable as reference.
      if (wordLanguage(language) && untimedPhrases.length) {
        if (segments.length && model.review === 'validated') throw new Error('Pour FR ou EN, rattachez les mots sans repère à leur passage relu, ou classez les passages sans temps en référence.');
        if (model.review === 'validated') referenceOnlyParagraphs.unshift(...untimedPhrases.splice(0).map(({ text }) => text));
      }
      if (model.review === 'validated' && !window.confirm('Confirmez-vous la relecture de ces passages et de leurs repères à l’écoute ?')) return;
      const transcript = { id: station.id, language, review: model.review, audioSha256: sha256, corpusRevision, segments, untimedPhrases, referenceOnlyParagraphs };
      if (save(station.id, 'transcripts', language, transcript)) {
        saved = { ...saved, rows: clone(model.rows), review: model.review, reference: model.reference };
        report('Transcription ajoutée aux modifications. Préparez un aperçu pour vérifier le surlignage du lecteur.');
      }
    } catch (error) { report(error instanceof SyntaxError ? 'Le JSON des repères mot à mot est invalide.' : error.message, true); }
  });

  $('alignment-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const key = activeKey;
    const query = acousticQuery;
    if (comparisonSends.has(key)) return;
    comparisonSends.add(key);
    syncComparisonControls();
    clearComparison();
    $('alignment-report').textContent = 'Examen des observations…';
    const current = () => activeKey === key && query === acousticQuery;
    try {
      const { language, station, sha256 } = context;
      const file = $('alignment-file').files[0];
      if (!file || file.size > 440 * 1024) throw new Error('Sélectionnez un fichier JSON de 440 Kio maximum.');
      const referenceSource = $('alignment-reference').value;
      const referenceSegments = referenceSource === 'manual' ? model.rows.map(({ text }) => text) : undefined;
      const observations = JSON.parse(await file.text());
      if (!current()) return;
      const result = await api('languages/compare', 'POST', {
        stationId: station.id, language, audioSha256: sha256, referenceSource, observations,
        ...(referenceSegments ? { referenceSegments } : {}),
      });
      if (!current()) return;
      showComparison(result.comparison);
    } catch (error) {
      if (current()) $('alignment-report').textContent = error instanceof SyntaxError ? 'Le fichier JSON est illisible.' : error.message;
    } finally {
      comparisonSends.delete(key);
      syncComparisonControls();
    }
  });
  const watchPanel = () => {
    if (canWatchAcoustic()) void loadAcousticJob();
    else pauseAcousticPolling();
  };
  alignmentPanel.addEventListener('toggle', watchPanel);
  languagePanel.addEventListener('toggle', watchPanel);
  $('acoustic-reference').addEventListener('input', () => {
    acousticSeen = true;
    referenceEdited = true;
    renderAcousticJob();
  });
  $('acoustic-use-narration').addEventListener('click', () => {
    const narration = context?.station.studio?.narrations?.[context.language]?.text?.trim();
    if (!narration) return;
    if (new TextEncoder().encode(narration).length > 3600) {
      $('acoustic-status').textContent = 'La narration dépasse 3 600 octets. Vérifiez le découpage avant de lancer une analyse.';
      return;
    }
    const input = $('acoustic-reference');
    if (input.value.trim() && input.value.trim() !== narration && !window.confirm('Remplacer le texte à synchroniser par la narration du studio ?')) return;
    input.value = narration;
    acousticSeen = true;
    referenceEdited = true;
    renderAcousticJob();
    input.focus();
  });
  $('acoustic-text-file').addEventListener('change', async (event) => {
    const file = event.target.files[0];
    if (!file) return;
    if (file.size > 3600) { $('acoustic-status').textContent = 'Le texte importé dépasse 3 600 octets.'; return; }
    const key = activeKey;
    try {
      const content = await file.text();
      if (activeKey !== key) return;
      $('acoustic-reference').value = content;
      acousticSeen = true;
      referenceEdited = true;
      renderAcousticJob();
    } catch { if (activeKey === key) $('acoustic-status').textContent = 'Impossible de lire ce fichier texte.'; }
  });
  $('acoustic-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!context?.canAlign || acousticSends.has(activeKey) || acousticRequest?.query === acousticQuery || acousticPending()) return;
    const key = activeKey;
    const reference = acousticReference();
    pauseAcousticPolling();
    requestedJobId = undefined;
    acousticError = undefined;
    const query = acousticQuery;
    acousticSends.add(key);
    renderAcousticJob();
    try {
      await api('alignment', 'POST', { ...acousticSelection(), reference });
      if (activeKey === key && query === acousticQuery) clearComparison();
    } catch (error) {
      if (activeKey === key && query === acousticQuery) acousticError = $('acoustic-status').textContent = error.message;
    } finally {
      acousticSends.delete(key);
      if (activeKey === key) {
        syncAcousticControls();
        void loadAcousticJob();
      }
    }
  });
  $('alignment-apply').addEventListener('click', () => {
    if (acousticResult && !sameReference(comparison?.reference)) return;
    if (!comparison || !window.confirm('Utiliser les propositions sur ces passages ? Examinez les anomalies avant la validation.')) return;
    checkpoint();
    model.rows = rowsFromAlignment(comparison, model.rows, context.language);
    model.review = 'review';
    renderTranscript();
    report('Propositions reprises pour relecture. Les bornes de passages manquantes sont à saisir à l’écoute.');
  });

  return { refresh, dirty, navigationDirty, askLeave, openLanguage,
    pendingSection: () => translationDirty() ? 'translations' : 'sync',
    saveChanges(submit) {
      if (translationDirty()) {
        submit($('translation-form'), 'Traduction de la fiche');
        if (translationDirty()) throw new Error($('transcript-status').hasAttribute('data-error') ? $('transcript-status').textContent : 'La traduction de la fiche reste à enregistrer.');
      }
      if (transcriptDirty()) {
        submit($('transcript-form'), 'Transcription');
        if (transcriptDirty()) throw new Error($('transcript-status').hasAttribute('data-error') ? $('transcript-status').textContent : 'Confirmez la relecture ou choisissez un état de transcription non validé.');
      }
    },
    hasUnsentReference: unsentReference,
    openJob: async (id, language = context?.language) => {
    if (!openLanguage(language, false)) return false;
    pauseAcousticPolling();
    requestedJobId = id;
    acousticJob = undefined;
    acousticError = undefined;
    clearComparison();
    if (!referenceEdited) {
      $('acoustic-reference').value = '';
      acousticSeen = false;
    }
    languagePanel.open = true;
    alignmentPanel.open = true;
    if (!context?.canAlign) {
      report('Ce traitement est indisponible pour le MP3 actuel.', true);
      return false;
    }
    $('acoustic-status').textContent = 'Recherche du traitement…';
    renderAcousticJob();
    await loadAcousticJob();
    return true;
  } };
}
