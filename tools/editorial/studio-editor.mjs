import {
  LANGUAGES, STUDIO_GLOSSARY_LIMIT, STUDIO_NARRATION_LIMIT, STUDIO_TRANSLATION_FIELDS,
  replaceStudioAudio, restoreStudioAudio, studioSourceText, studioTargetSha256, studioTextSha256, studioTranslationSha256,
  studioVoiceProfile, studioAudioPreferencesSha256, studioGlossarySha256,
} from './draft.mjs';

const fieldLabels = { title: 'Titre', subtitle: 'Résumé', description: 'Description', sector: 'Secteur', narration: 'Narration' };
const reviewLabels = { draft: 'Brouillon', review: 'À vérifier', validated: 'Validé' };
const originLabels = { manual: 'Saisie manuelle', generated: 'Proposition automatique', edited: 'Corrigé manuellement' };
const audioLabels = { generated: 'Voix de synthèse', edited: 'Audio modifié', imported: 'MP3 importé' };
const jobLabels = { queued: 'Demande enregistrée', dispatching: 'Envoi en cours', running: 'Traitement en cours',
  ready: 'Propositions disponibles', completed: 'Propositions disponibles', succeeded: 'Propositions disponibles',
  failed: 'Traitement interrompu', cancelled: 'Traitement annulé' };
const pending = (job) => ['queued', 'dispatching', 'running'].includes(job?.status);
const languageNames = new Intl.DisplayNames('fr', { type: 'language' });
const node = (tag, content = '') => Object.assign(document.createElement(tag), { textContent: content });
const clock = (seconds) => Number.isFinite(seconds)
  ? `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}` : '—';

function mediaSource(audio, source) {
  audio.hidden = !source;
  if (source && audio.getAttribute('src') !== source) audio.src = source;
  if (!source && audio.hasAttribute('src')) {
    audio.removeAttribute('src');
    audio.load();
  }
}

/**
 * Narrow form and review controls. The parent owns draft transactions, jobs
 * and private asset URLs.
 */
export function setupStudioEditor({ getContext, mutate, openTimings, importAudio, startJob, readJob, cancelJob }) {
  const $ = (id) => document.getElementById(id);
  const panel = $('narration-studio');
  const picker = $('studio-language');
  const narration = $('studio-narration');
  const review = $('studio-narration-status');
  const audio = $('studio-audio');
  const comparison = $('studio-audio-previous');
  const versions = $('studio-audio-version');
  const passages = $('studio-passage');
  const gallery = $('studio-proposals');
  const glossarySelect = $('studio-glossary-entry');
  const glossaryLanguage = $('studio-glossary-language');
  const voice = $('studio-voice');
  const speed = $('studio-speed');
  const pause = $('studio-pause');
  const gain = $('studio-gain');
  const previewText = $('studio-preview-text');
  const pronunciationRules = $('studio-pronunciation-rules');
  const audioBatch = $('studio-audio-languages');
  let language = 'fr';
  let contextIdentity = '';
  let savedNarration = { text: '', status: 'draft' };
  let savedGlossaryInputs;
  let savedGlossarySelection;
  let savedPronunciations = '';
  let glossary = [];
  let availableVoices = [];
  let segments = [];
  let stopAudioAt;
  let generation = 0;
  let pollTimer;
  let monitored;
  let job;
  let jobStation;
  let requestedJobId;
  const requests = new Map();
  const cancellations = new Set();
  const startControls = ['studio-translate', 'studio-translate-all', 'studio-synthesize', 'studio-synthesize-batch',
    'studio-preview-voice'].map($);
  const startLabels = new Map(startControls.map(control => [control, control.textContent]));

  function syncJobControls() {
    const station = read()?.station.id;
    const request = requests.get(station);
    const checking = monitored?.station === station && monitored?.generation === generation;
    for (const control of startControls) {
      control.disabled = Boolean(request || checking || pending(job) || cancellations.has(job?.id));
      const sending = request?.button === control;
      const label = sending ? 'Envoi de la demande…' : startLabels.get(control);
      if (control.textContent !== label) control.textContent = label;
      control.classList.toggle('is-busy', sending);
      control.setAttribute('aria-busy', String(sending));
    }
    if (request) $('studio-job-status').textContent = 'Envoi de la demande…';
  }

  function pauseMonitoring() {
    clearTimeout(pollTimer);
    generation++;
    monitored = undefined;
  }

  picker.replaceChildren(...LANGUAGES.map((id) => new Option(languageNames.of(id), id)));
  glossaryLanguage.replaceChildren(...LANGUAGES.map((id) => new Option(languageNames.of(id), id)));
  narration.maxLength = STUDIO_NARRATION_LIMIT;
  for (const field of STUDIO_TRANSLATION_FIELDS) {
    const label = node('label');
    const input = Object.assign(node('input'), { type: 'checkbox', value: field, checked: field === 'narration' });
    label.append(input, fieldLabels[field]);
    $('studio-translation-fields').append(label);
  }
  for (const id of LANGUAGES) {
    const label = node('label');
    const input = Object.assign(node('input'), { type: 'checkbox', value: id });
    label.append(input, languageNames.of(id));
    audioBatch.append(label);
  }
  const fields = () => [...$('studio-translation-fields').querySelectorAll('input:checked')].map((input) => input.value);
  const read = () => getContext(language);
  const narrationDirty = () => narration.value !== savedNarration.text || review.value !== savedNarration.status;
  const glossaryInputs = () => ({
    term: $('studio-glossary-term').value, translation: $('studio-glossary-translation').value,
    pronunciation: $('studio-glossary-pronunciation').value, preserve: $('studio-glossary-preserve').checked,
    variants: $('studio-glossary-variants').value,
  });
  const glossaryDirty = () => !!savedGlossaryInputs && JSON.stringify(glossaryInputs()) !== JSON.stringify(savedGlossaryInputs);
  const pronunciationDirty = () => pronunciationRules.value !== savedPronunciations;
  const dirty = () => narrationDirty() || glossaryDirty() || pronunciationDirty();
  const askLeave = () => !dirty() || window.confirm('Quitter les modifications du studio sans les enregistrer ?');
  const requireClean = () => {
    if (dirty()) throw new Error('Enregistrez ou annulez les modifications du studio avant de continuer.');
  };
  const report = (message = '', error = false) => {
    const element = $('studio-feedback');
    element.textContent = message;
    element.toggleAttribute('data-error', error);
  };
  const action = (work) => async (event) => {
    event.preventDefault();
    const startingStation = read()?.station.id;
    const startingLanguage = language;
    try { await work(event); }
    catch (error) {
      if (read()?.station.id === startingStation && language === startingLanguage) report(error.message, true);
    }
  };

  function loadNarration(entry) {
    savedNarration = { text: entry?.text ?? '', status: entry?.status ?? 'draft' };
    narration.value = savedNarration.text;
    review.value = savedNarration.status;
  }

  function loadGlossaryInputs(index, key) {
    const entry = glossary[index];
    glossarySelect.value = entry ? String(index) : '';
    glossaryLanguage.value = key;
    $('studio-glossary-term').value = entry?.term ?? '';
    $('studio-glossary-translation').value = entry?.translations?.[key] ?? '';
    $('studio-glossary-pronunciation').value = entry?.pronunciations?.[key] ?? '';
    $('studio-glossary-variants').value = (entry?.variants?.[key] ?? []).join('\n');
    $('studio-glossary-preserve').checked = entry?.preserve ?? false;
    $('studio-remove-term').hidden = !entry;
    savedGlossaryInputs = glossaryInputs();
    savedGlossarySelection = { index: glossarySelect.value, language: key };
  }

  function refreshGlossary(next, reset = false) {
    if (!reset && glossaryDirty()) return;
    const term = glossary[glossarySelect.value]?.term;
    glossary = next;
    glossarySelect.replaceChildren(new Option('Ajouter un terme', ''), ...glossary.map(({ term }, index) => new Option(term, String(index))));
    loadGlossaryInputs(glossary.findIndex((entry) => entry.term === term), glossaryLanguage.value || 'fr');
  }

  function audioHistory(context) {
    const history = context.station.studio?.audioHistory?.[language] ?? [];
    const original = context.original?.audio.find((track) => track.language === language && track.status !== 'unavailable');
    const entries = history.map(({ media }) => ({ id: media.sha256, label: `${media.name} · ${media.sha256.slice(0, 10)}`, url: context.mediaUrl(media) }));
    if (original?.sha256 && context.currentMedia?.sha256 && original.sha256 !== context.currentMedia.sha256) {
      entries.push({ id: 'catalogue', label: 'Piste du catalogue', url: original.url });
    }
    return entries;
  }

  function refreshAudio(context) {
    const currentMedia = context.currentMedia;
    const track = context.station.studio?.audio?.[language];
    mediaSource(audio, currentMedia && context.mediaUrl(currentMedia));
    const baseLine = currentMedia ? track ? audioLabels[track.origin] : 'Piste disponible' : 'Piste manquante';
    $('studio-audio-note').textContent = currentMedia?.sha256 ? `${baseLine} · SHA-256 ${currentMedia.sha256}` : baseLine;
    const transcript = context.station.transcripts?.[language];
    segments = currentMedia?.sha256 && transcript?.audioSha256 === currentMedia.sha256 ? transcript.segments : [];
    const selected = passages.value;
    passages.replaceChildren(new Option('Choisir un passage', ''), ...segments.map((segment, index) =>
      new Option(`${clock(segment.startSeconds)} · ${segment.text.slice(0, 105)}`, String(index))));
    if (segments[selected]) passages.value = selected;
    passages.hidden = $('studio-passage-label').hidden = !segments.length || audio.hidden;
    const previous = versions.value;
    const history = audioHistory(context);
    $('studio-audio-history').hidden = !history.length;
    versions.replaceChildren(...history.map(({ id, label }) => new Option(label, id)));
    if (history.some(({ id }) => id === previous)) versions.value = previous;
    mediaSource(comparison, history.find(({ id }) => id === versions.value)?.url);
    $('studio-restore-audio').disabled = context.station.archived;
  }

  function refreshVoices(context, reset) {
    const capabilities = context.studioCapabilities ?? {};
    availableVoices = capabilities.voices?.[language] ?? [];
    $('studio-generation').hidden = context.station.archived || !capabilities.translate &&
      !Object.values(capabilities.voices ?? {}).some((entries) => entries.length);
    $('studio-translate').hidden = !capabilities.translate || language === 'fr';
    $('studio-translate-all').hidden = !capabilities.translate;
    $('studio-synthesize').hidden = !availableVoices.length;
    $('studio-voice-settings').hidden = !availableVoices.length;
    const audioLanguages = [...audioBatch.querySelectorAll('input')];
    for (const input of audioLanguages) {
      input.disabled = !capabilities.voices?.[input.value]?.length ||
        !context.station.studio?.narrations?.[input.value]?.text?.trim();
      if (input.disabled) input.checked = false;
    }
    $('studio-audio-batch').hidden = !audioLanguages.some((input) => !input.disabled);
    const profile = studioVoiceProfile(context.draft, context.station, language);
    const local = !!context.station.studio?.voices?.[language];
    $('studio-reset-station-voice').hidden = !local;
    $('studio-voice-scope').textContent = local ? 'Profil personnalisé de cette station.' : 'Profil du musée pour cette langue.';
    const chosen = reset ? profile?.id : voice.value;
    voice.replaceChildren(...availableVoices.map(({ id, label }) => new Option(label ?? id, id)));
    if (availableVoices.some(({ id }) => id === chosen)) voice.value = chosen;
    if (reset) {
      speed.value = String(profile?.speed ?? 1);
      pause.value = String(profile?.pauseMs ?? 180);
      gain.value = String(profile?.gainDb ?? 0);
    }
    syncSpeed();
  }

  function syncSpeed() {
    const model = availableVoices.find(({ id }) => id === voice.value);
    const adjustable = Number.isFinite(model?.minSpeed) && Number.isFinite(model?.maxSpeed) && model.minSpeed < model.maxSpeed;
    speed.closest('label').hidden = !adjustable;
    if (!adjustable) { speed.value = '1'; return; }
    speed.min = String(model.minSpeed);
    speed.max = String(model.maxSpeed);
    speed.step = String(model.step ?? 0.05);
    speed.value = String(Math.max(model.minSpeed, Math.min(model.maxSpeed, Number(speed.value) || 1)));
  }

  async function summarize(context, current) {
    const { station } = context;
    const entry = station.studio?.narrations?.[language];
    const track = station.studio?.audio?.[language];
    const version = station.studio?.translationSources?.[language] ?? {};
    const currentLang = language;
    const badges = entry ? [reviewLabels[entry.status], originLabels[entry.origin]] : ['Narration à rédiger'];
    const [sourceSha, audioTextSha, staleFields, preferencesSha, glossarySha] = await Promise.all([
      entry?.sourceSha256 && studioTextSha256(studioSourceText(station, 'narration')),
      track?.textSha256 && studioTextSha256(entry?.text ?? ''),
      Promise.all(Object.entries(version).map(async ([field, { sourceSha256 }]) =>
        await studioTextSha256(studioSourceText(station, field)) === sourceSha256 ? null : fieldLabels[field])),
      track?.preferencesSha256 && studioAudioPreferencesSha256(context.draft, station, currentLang),
      studioGlossarySha256(context.draft, currentLang),
    ]);
    if (current !== contextIdentity || station !== read()?.station || currentLang !== language) return;
    if (sourceSha && sourceSha !== entry.sourceSha256) badges.push('Narration à revoir après modification du français');
    if (audioTextSha && audioTextSha !== track.textSha256) badges.push('Audio lié à une version précédente du texte');
    if (preferencesSha && preferencesSha !== track.preferencesSha256) badges.push('Réglages vocaux ou prononciations modifiés depuis la génération');
    if (staleFields.some(Boolean)) badges.push(`Traduction à revoir · ${staleFields.filter(Boolean).join(', ')}`);
    const glossarySources = [entry, ...Object.values(version)];
    if (glossarySources.some(item => item?.glossarySha256 && glossarySha !== item.glossarySha256)) badges.push('Glossaire modifié depuis une traduction');
    $('studio-language-status').textContent = badges.join(' · ');
  }

  function refresh(reset = false, watchJobs = true) {
    const context = read();
    panel.hidden = !context;
    if (!context) {
      pauseMonitoring();
      contextIdentity = '';
      jobStation = requestedJobId = job = undefined;
      syncJobControls();
      return;
    }
    const identity = `${context.station.id}:${language}:${context.station.archived}`;
    const changed = reset || identity !== contextIdentity;
    if (changed) {
      previewText.value = '';
      contextIdentity = identity;
      stopAudioAt = undefined;
      audio.pause();
      comparison.pause();
      pauseMonitoring();
      if (reset || jobStation !== context.station.id) {
        jobStation = context.station.id;
        job = requestedJobId = undefined;
        gallery.replaceChildren();
        $('studio-job-status').textContent = '';
      }
      report();
    }
    if (changed || !narrationDirty()) loadNarration(context.station.studio?.narrations?.[language]);
    if (changed || !pronunciationDirty()) {
      savedPronunciations = (context.station.studio?.pronunciations?.[language] ?? []).map(({ term, spoken }) => `${term} = ${spoken}`).join('\n');
      pronunciationRules.value = savedPronunciations;
    }
    $('studio-pronunciations').hidden = context.station.archived;
    const speech = context.station.studio?.audio?.[language]?.speech;
    $('studio-current-speech').hidden = !speech;
    $('studio-current-spoken').textContent = speech?.spokenText ?? '';
    const original = studioSourceText(context.station, 'narration');
    $('studio-french-text').textContent = original;
    $('studio-french-reference').hidden = language === 'fr' || !original;
    for (const control of $('studio-narration-form').elements) {
      if (control.matches('textarea, select, button')) control.disabled = context.station.archived;
    }
    $('studio-import-audio').disabled = context.station.archived;
    refreshGlossary(context.draft.studio?.glossary ?? [], reset);
    if (panel.open) refreshAudio(context);
    else {
      mediaSource(audio, undefined);
      mediaSource(comparison, undefined);
    }
    refreshVoices(context, changed);
    syncJobControls();
    void summarize(context, identity).catch(() => undefined);
    if (changed && panel.open && watchJobs) void monitor();
  }

  async function selectLanguage(next, watchJobs = true) {
    if (!LANGUAGES.includes(next)) return false;
    if (next === language) return true;
    if ((narrationDirty() || pronunciationDirty()) && !window.confirm('Quitter la narration ou les prononciations sans enregistrer ?')) {
      picker.value = language;
      return false;
    }
    language = picker.value = next;
    refresh(false, watchJobs);
    return true;
  }

  function renderTranslationResult(context, result, article) {
    for (const note of result.translation.reviewNotes ?? []) article.append(node('p', note));
    const selected = Object.keys(result.translation.fields);
    const comparison = node('div');
    comparison.className = 'fields';
    for (const field of selected) {
      const current = field === 'narration' ? context.station.studio?.narrations?.[result.language]?.text
        : context.station.translations?.[result.language]?.fields?.[field];
      for (const [label, text] of [['Brouillon actuel', current], ['Proposition', result.translation.fields[field]]]) {
        const view = node('section');
        view.append(node('h4', `${fieldLabels[field]} · ${label}`), Object.assign(node('p', text || '—'), { className: 'language-reference' }));
        comparison.append(view);
      }
    }
    const accept = Object.assign(node('button', 'Utiliser cette traduction'), { type: 'button' });
    accept.addEventListener('click', action(async () => {
      requireClean();
      const actual = read();
      if (!actual || actual.station.id !== context.station.id || actual.station.archived) return;
      const [source, target, glossarySha] = await Promise.all([
        studioTranslationSha256(actual.station, selected), studioTargetSha256(actual.station, result.language, selected),
        studioGlossarySha256(actual.draft, result.language),
      ]);
      if (source !== result.translation.sourceSha256 || target !== result.translation.targetSha256 ||
          (result.translation.glossarySha256 && glossarySha !== result.translation.glossarySha256)) {
        throw new Error('Le français, le brouillon de cette langue ou le glossaire a changé. La proposition reste disponible pour comparaison.');
      }
      if (!window.confirm(`Utiliser les champs proposés en ${languageNames.of(result.language)} dans le brouillon ? Ils seront à vérifier.`)) return;
      const hashes = Object.fromEntries(await Promise.all(selected.map(async (field) =>
        [field, await studioTextSha256(studioSourceText(actual.station, field))])));
      if (read()?.draft !== actual.draft || read()?.station !== actual.station) throw new Error('Le brouillon a changé. Vérifiez la proposition avant de recommencer.');
      mutate((next, station) => {
        const studio = station.studio ??= {};
        const sheet = selected.filter((field) => field !== 'narration');
        if (sheet.length) {
          const entry = (station.translations ??= {})[result.language] ??= {
            id: station.id, language: result.language, fields: {}, status: 'review',
          };
          const sources = ((studio.translationSources ??= {})[result.language] ??= {});
          for (const field of sheet) {
            entry.fields[field] = result.translation.fields[field];
            sources[field] = { sourceSha256: hashes[field], origin: 'generated', glossarySha256: result.translation.glossarySha256 };
          }
          entry.status = 'review';
        }
        if (selected.includes('narration')) {
          (studio.narrations ??= {})[result.language] = { text: result.translation.fields.narration, status: 'review',
            origin: 'generated', sourceSha256: hashes.narration, glossarySha256: result.translation.glossarySha256 };
        }
      }, 'Traduction proposée enregistrée pour relecture.');
      accept.disabled = true;
      refresh();
    }));
    article.append(comparison, accept);
  }

  function renderAudioResult(context, result, article) {
    const player = Object.assign(node('audio'), { controls: true, preload: 'none' });
    const resource = result.audio.privateUrl ? new URL(result.audio.privateUrl, location.origin) : null;
    const privateSource = resource?.origin === location.origin && resource.pathname.startsWith('/api/') ? resource.href : undefined;
    mediaSource(player, privateSource ?? context.mediaUrl({ ...result.audio.media, url: undefined }));
    const { voice: name, speed: rate, pauseMs, gainDb } = result.audio.provenance;
    const description = [`Voix ${name}`, `vitesse ${rate}×`];
    if (pauseMs !== undefined) description.push(`pause ${pauseMs} ms`);
    if (gainDb !== undefined) description.push(`volume ${gainDb} dB`);
    article.append(node('p', description.join(' · ')));
    for (const note of result.audio.reviewNotes ?? []) article.append(node('p', note));
    if (result.audio.provenance.speech) {
      const details = node('details');
      details.append(node('summary', 'Texte prononcé'), Object.assign(node('p', result.audio.provenance.speech.spokenText), { className: 'language-reference' }));
      article.append(details);
    }
    article.append(player);
    if (result.audio.preview) return;
    const accept = Object.assign(node('button', 'Associer cet audio au brouillon'), { type: 'button' });
    accept.addEventListener('click', action(async () => {
      requireClean();
      const actual = getContext(result.language);
      if (!actual || actual.station.id !== context.station.id || actual.station.archived) return;
      const [textSha, preferencesSha] = await Promise.all([
        studioTextSha256(actual.station.studio?.narrations?.[result.language]?.text ?? ''),
        studioAudioPreferencesSha256(actual.draft, actual.station, result.language),
      ]);
      if (actual.currentMedia?.sha256 !== (result.audio.baseAudioSha256 ?? undefined) || textSha !== result.audio.provenance.textSha256 ||
          (result.audio.provenance.preferencesSha256 && preferencesSha !== result.audio.provenance.preferencesSha256)) {
        throw new Error('Le texte, la piste ou les réglages de synthèse ont changé. Comparez les versions avant de relancer la génération.');
      }
      if (!window.confirm(`Associer la piste ${result.language.toUpperCase()} au brouillon ? Vérifiez ensuite sa transcription.`)) return;
      if (getContext(result.language)?.draft !== actual.draft || getContext(result.language)?.station !== actual.station) throw new Error('Le brouillon a changé.');
      mutate((next, station) => replaceStudioAudio(station, result.language, result.audio.media, result.audio.provenance),
        'Piste prête à être relue avec sa transcription.');
      accept.disabled = true;
      refresh();
    }));
    article.append(accept);
  }

  function renderJob(context, next) {
    job = next;
    const status = $('studio-job-status');
    const results = next?.results ?? [];
    const successful = results.filter(({ translation, audio }) => translation || audio).length;
    const label = next?.status === 'ready' && results.length
      ? `${successful}/${results.length} résultat(s) à examiner` : jobLabels[next?.status] ?? 'Traitement enregistré';
    status.textContent = next ? label + (next.runId ? ` · exécution ${next.runId}` : '') :
      requestedJobId ? 'Ce traitement est indisponible pour cette station.' : '';
    gallery.replaceChildren();
    if (pending(next) && cancelJob) {
      const button = Object.assign(node('button', 'Annuler le traitement'), { type: 'button' });
      button.disabled = cancellations.has(next.id);
      button.addEventListener('click', action(async () => {
        if (cancellations.has(next.id)) return;
        cancellations.add(next.id);
        button.disabled = true;
        button.classList.add('is-busy');
        button.setAttribute('aria-busy', 'true');
        pauseMonitoring();
        status.textContent = 'Annulation demandée…';
        try { await cancelJob({ station: context.station.id, id: next.id }); }
        finally {
          cancellations.delete(next.id);
          if (read()?.station.id === context.station.id) {
            button.disabled = false;
            button.classList.remove('is-busy');
            button.setAttribute('aria-busy', 'false');
            syncJobControls();
            await monitor();
          }
        }
      }));
      gallery.append(button);
    }
    for (const result of results) {
      if (!LANGUAGES.includes(result.language)) continue;
      const article = node('article');
      article.append(node('h4', languageNames.of(result.language)));
      if (result.error) article.append(node('p', result.error));
      else if (result.language !== 'fr' && result.translation?.fields &&
          Object.keys(result.translation.fields).every((field) => STUDIO_TRANSLATION_FIELDS.includes(field))) {
        renderTranslationResult(context, result, article);
      } else if (result.audio?.media) renderAudioResult(context, result, article);
      gallery.append(article);
    }
    syncJobControls();
  }

  async function monitor() {
    clearTimeout(pollTimer);
    const context = read();
    if (!readJob || !context || !panel.open || $('studio-generation').hidden ||
      requests.has(context.station.id) || cancellations.has(job?.id)) return;
    if (monitored?.generation === generation) return;
    const request = { generation, station: context.station.id };
    monitored = request;
    syncJobControls();
    const current = () => generation === request.generation && read()?.station.id === request.station && panel.open;
    try {
      const next = await readJob({ station: request.station, ...(requestedJobId ? { id: requestedJobId } : {}) });
      if (!current()) return;
      renderJob(read(), next);
      if (pending(next)) pollTimer = setTimeout(monitor, 6000);
    } catch (error) {
      if (!current()) return;
      $('studio-job-status').textContent = error.message;
      if (pending(job)) pollTimer = setTimeout(monitor, 10000);
    } finally {
      if (monitored === request) {
        monitored = undefined;
        syncJobControls();
      }
    }
  }

  function voiceSettings() {
    if ([speed, pause, gain].some((control) => !control.checkValidity() || !Number.isFinite(control.valueAsNumber))) {
      throw new Error('Vérifiez la vitesse, la pause et le volume de la voix.');
    }
    return { id: voice.value, speed: speed.valueAsNumber, pauseMs: pause.valueAsNumber, gainDb: gain.valueAsNumber };
  }

  async function generate(operation, languages, button, useDefaultVoices = false) {
    const context = read();
    requireClean();
    const station = context.station.id;
    if (requests.has(station) || monitored?.station === station || pending(job) || cancellations.has(job?.id)) return;
    const selected = fields();
    if (operation === 'translate' && (!selected.length || selected.some((field) => !studioSourceText(context.station, field).trim()))) {
      throw new Error('Cochez les champs à traduire et renseignez leur contenu français.');
    }
    if (operation !== 'translate' && (!languages.length ||
      languages.some((id) => !context.station.studio?.narrations?.[id]?.text?.trim()))) {
      throw new Error('Sélectionnez les langues dont la narration a été enregistrée.');
    }
    const options = operation === 'translate' ? { fields: selected } : {};
    if (operation !== 'translate' && !useDefaultVoices) options.voice = voiceSettings();
    if (operation === 'preview' && previewText.value.trim()) {
      const excerpt = previewText.value.trim();
      if (!context.station.studio?.narrations?.[language]?.text.includes(excerpt)) throw new Error('Copiez un passage exact de la narration enregistrée.');
      options.previewText = excerpt;
    }
    pauseMonitoring();
    requestedJobId = undefined;
    const request = generation;
    requests.set(station, { button });
    syncJobControls();
    report();
    try {
      const next = await startJob({ station, operation, languages, ...options });
      if (generation === request && read()?.station.id === station && panel.open) {
        requests.delete(station);
        requestedJobId = next?.id;
        renderJob(read(), next);
      }
    } finally {
      requests.delete(station);
      if (read()?.station.id === station) {
        syncJobControls();
        if (panel.open) void monitor();
      }
    }
  }

  picker.addEventListener('change', () => void selectLanguage(picker.value));
  panel.addEventListener('toggle', () => {
    if (!panel.open) pauseMonitoring();
    refresh();
    if (panel.open) void monitor();
  });
  narration.addEventListener('input', () => {
    if (narration.value !== savedNarration.text && review.value === 'validated') review.value = 'review';
  });
  $('studio-discard').addEventListener('click', () => loadNarration(read()?.station.studio?.narrations?.[language]));
  async function saveNarration() {
    const context = read();
    const currentLanguage = language;
    const previous = context.station.studio?.narrations?.[currentLanguage];
    const value = narration.value.trim();
    const status = review.value;
    if (!value && previous && !window.confirm('Retirer la narration du brouillon pour cette langue ?')) return false;
    const origin = previous?.origin === 'generated' && previous.text !== value ? 'edited' : previous?.origin ?? 'manual';
    const sourceSha256 = previous?.sourceSha256 && status === 'validated'
      ? await studioTextSha256(studioSourceText(context.station, 'narration')) : previous?.sourceSha256;
    const glossarySha256 = previous?.glossarySha256 && status === 'validated'
      ? await studioGlossarySha256(context.draft, currentLanguage) : previous?.glossarySha256;
    if (language !== currentLanguage || read()?.station !== context.station) throw new Error('La station ou la langue a changé.');
    mutate((next, station) => {
      const narrations = ((station.studio ??= {}).narrations ??= {});
      if (value) narrations[currentLanguage] = { text: value, status, origin, ...(sourceSha256 ? { sourceSha256 } : {}), ...(glossarySha256 ? { glossarySha256 } : {}) };
      else delete narrations[currentLanguage];
    }, 'Narration enregistrée dans le brouillon.');
    loadNarration(read()?.station.studio?.narrations?.[language]);
    refresh();
    return true;
  }
  $('studio-narration-form').addEventListener('submit', action(saveNarration));
  $('studio-import-audio').addEventListener('click', action(() => { requireClean(); importAudio(language); }));
  $('studio-edit-timings').addEventListener('click', action(() => { requireClean(); openTimings(language); }));
  versions.addEventListener('change', () => {
    const context = read();
    mediaSource(comparison, audioHistory(context).find(({ id }) => id === versions.value)?.url);
  });
  $('studio-restore-audio').addEventListener('click', action(() => {
    requireClean();
    if (!versions.value || !window.confirm('Rétablir cette piste uniquement dans le brouillon ?')) return;
    const hash = versions.value === 'catalogue' ? undefined : versions.value;
    mutate((next, station) => restoreStudioAudio(station, language, hash), 'Piste rétablie dans le brouillon.');
  }));
  audio.addEventListener('timeupdate', () => {
    $('studio-audio-time').textContent = `${clock(audio.currentTime)} / ${clock(audio.duration)}`;
    if (stopAudioAt !== undefined && audio.currentTime >= stopAudioAt) {
      audio.pause();
      stopAudioAt = undefined;
    }
  });
  audio.addEventListener('loadedmetadata', () => {
    $('studio-audio-time').textContent = `${clock(audio.currentTime)} / ${clock(audio.duration)}`;
  });
  passages.addEventListener('change', action(async () => {
    const segment = segments[passages.value];
    if (!segment) return;
    audio.currentTime = segment.startSeconds;
    stopAudioAt = Number.isFinite(segment.endSeconds) ? segment.endSeconds : undefined;
    await audio.play();
  }));
  voice.addEventListener('change', syncSpeed);
  $('studio-default-voice').addEventListener('click', action(() => {
    requireClean();
    const profile = voiceSettings();
    mutate((next) => (((next.studio ??= {}).voices ??= {})[language] = profile), 'Profil vocal du musée enregistré.');
  }));
  $('studio-station-voice').addEventListener('click', action(() => {
    requireClean();
    const profile = voiceSettings();
    mutate((next, station) => (((station.studio ??= {}).voices ??= {})[language] = profile), 'Profil vocal de la station enregistré.');
    refresh();
  }));
  $('studio-reset-station-voice').addEventListener('click', action(() => {
    requireClean();
    mutate((next, station) => { delete station.studio.voices[language]; }, 'Profil du musée rétabli.');
    refreshVoices(read(), true);
  }));
  function savePronunciations() {
    const rules = pronunciationRules.value.split(/\r?\n/).map(line => line.trim()).filter(Boolean).map(line => {
      const separator = line.indexOf('=');
      if (separator <= 0) throw new Error('Utilisez une ligne « terme = prononciation » par correction.');
      const term = line.slice(0, separator).trim();
      const spoken = line.slice(separator + 1).trim();
      if (!term || !spoken || term.length > 120 || spoken.length > 160) throw new Error('Correction invalide ou trop longue.');
      return { term, spoken };
    });
    if (rules.length > STUDIO_GLOSSARY_LIMIT || new Set(rules.map(({ term }) => term.toLowerCase().normalize('NFC'))).size !== rules.length) {
      throw new Error('Limitez les corrections à 60 termes distincts.');
    }
    mutate((next, station) => {
      const dictionary = ((station.studio ??= {}).pronunciations ??= {});
      if (rules.length) dictionary[language] = rules;
      else delete dictionary[language];
    }, 'Prononciations locales enregistrées.');
    savedPronunciations = pronunciationRules.value;
    refresh();
  }
  $('studio-pronunciation-form').addEventListener('submit', action(savePronunciations));
  $('studio-translate').addEventListener('click', action((event) => generate('translate', [language], event.currentTarget)));
  $('studio-translate-all').addEventListener('click', action((event) => generate('translate', LANGUAGES.filter((id) => id !== 'fr'), event.currentTarget)));
  $('studio-synthesize').addEventListener('click', action((event) => generate('synthesize', [language], event.currentTarget)));
  $('studio-synthesize-batch').addEventListener('click', action((event) => generate('synthesize',
    [...audioBatch.querySelectorAll('input:checked')].map((input) => input.value), event.currentTarget, true)));
  $('studio-preview-voice').addEventListener('click', action((event) => generate('preview', [language], event.currentTarget)));
  for (const element of [glossarySelect, glossaryLanguage]) {
    element.addEventListener('change', () => {
      if (glossaryDirty() && !window.confirm('Quitter les modifications du glossaire sans les enregistrer ?')) {
        glossarySelect.value = savedGlossarySelection.index;
        glossaryLanguage.value = savedGlossarySelection.language;
        return;
      }
      loadGlossaryInputs(glossarySelect.value === '' ? -1 : Number(glossarySelect.value), glossaryLanguage.value);
    });
  }
  function saveGlossary() {
    const { term, translation, pronunciation, preserve, variants } = glossaryInputs();
    const index = glossarySelect.value === '' ? glossary.length : Number(glossarySelect.value);
    if (index >= STUDIO_GLOSSARY_LIMIT) throw new Error(`Le glossaire peut contenir ${STUDIO_GLOSSARY_LIMIT} termes.`);
    const lang = glossaryLanguage.value;
    const previous = glossary[index];
    const accepted = variants.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    if (accepted.length > 5 || accepted.some(item => item.length > 100) || new Set(accepted.map(item => item.toLowerCase())).size !== accepted.length) {
      throw new Error('Saisissez au maximum cinq variantes différentes, de 100 caractères chacune.');
    }
    const next = { ...previous, term, preserve, translations: { ...previous?.translations }, pronunciations: { ...previous?.pronunciations },
      variants: { ...previous?.variants } };
    if (accepted.length) next.variants[lang] = accepted;
    else delete next.variants[lang];
    for (const [field, value] of [['translations', translation], ['pronunciations', pronunciation]]) {
      if (value.trim()) next[field][lang] = value.trim();
      else delete next[field][lang];
    }
    mutate((draft) => (((draft.studio ??= {}).glossary ??= [])[index] = next), 'Terme enregistré dans le glossaire.');
    refreshGlossary(read().draft.studio?.glossary ?? [], true);
    loadGlossaryInputs(index, lang);
  }
  $('studio-glossary-form').addEventListener('submit', action(saveGlossary));
  $('studio-remove-term').addEventListener('click', action(() => {
    if (!glossary[glossarySelect.value] || !window.confirm('Retirer ce terme du glossaire ?')) return;
    mutate((draft) => draft.studio.glossary.splice(Number(glossarySelect.value), 1), 'Terme retiré du glossaire.');
    refreshGlossary(read().draft.studio?.glossary ?? [], true);
  }));
  return { refresh, dirty, askLeave,
    async saveChanges(validate) {
      if (narrationDirty()) {
        validate($('studio-narration-form'), 'Narration');
        if (!await saveNarration()) throw new Error('Confirmez le retrait de la narration avant d’enregistrer.');
      }
      if (glossaryDirty()) {
        validate($('studio-glossary-form'), 'Glossaire');
        saveGlossary();
      }
      if (pronunciationDirty()) savePronunciations();
    },
    openLanguage: async (target) => {
    if (!await selectLanguage(target)) return false;
    panel.open = true;
    picker.focus();
    return true;
  }, openJob: async (id, target = language) => {
    if (!await selectLanguage(target, false)) return false;
    pauseMonitoring();
    requestedJobId = id;
    job = undefined;
    gallery.replaceChildren();
    $('studio-job-status').textContent = 'Recherche du traitement…';
    panel.open = true;
    syncJobControls();
    await monitor();
    return true;
  } };
}
