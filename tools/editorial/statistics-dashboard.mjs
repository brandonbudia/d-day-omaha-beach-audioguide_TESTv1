const timeZone = 'Europe/Paris';
const dayMs = 86_400_000;
const retentionOptions = [30, 90, 365];
const languages = new Map([
  ['fr', 'Français'], ['en', 'Anglais'], ['de', 'Allemand'], ['it', 'Italien'],
  ['pl', 'Polonais'], ['nl', 'Néerlandais'], ['es', 'Espagnol'],
]);
const networks = [
  ['online', 'En ligne'], ['offline', 'Hors connexion'], ['unknown', 'Indéterminé'], ['total', 'Total'],
];
const metrics = {
  sessions: 'Sessions commencées',
  consultations: 'Consultations de stations',
  starts: 'Lectures commencées',
  completions: 'Lectures terminées',
  listenMs: 'Temps d’écoute',
  mean: 'Durée moyenne par lecture commencée',
  rate: 'Taux de complétion sur la période',
  downloads: 'Packs téléchargés',
};
const keys = Object.keys(metrics);
const additive = [...keys.filter((key) => key !== 'mean' && key !== 'rate'), 'cohortCompletions', 'events', 'late'];
const formattedNumber = new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 1 });
const formattedPercent = new Intl.NumberFormat('fr-FR', { style: 'percent', maximumFractionDigits: 1 });
const calendarDate = new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const shortDate = new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const localDate = new Intl.DateTimeFormat('fr-FR', { year: 'numeric', month: '2-digit', day: '2-digit', timeZone });

function node(tag, value) {
  const element = document.createElement(tag);
  if (value !== undefined) element.textContent = value;
  return element;
}

function parisDay(now) {
  const fields = Object.fromEntries(localDate.formatToParts(now).map(({ type, value }) => [type, value]));
  return `${fields.year}-${fields.month}-${fields.day}`;
}

const dayAt = (stamp) => new Date(stamp).toISOString().slice(0, 10);
const bump = (date, days) => dayAt(Date.parse(date) + days * dayMs);
const inclusiveDays = ({ start, end }) => (Date.parse(end) - Date.parse(start)) / dayMs + 1;
const dateLabel = (date) => calendarDate.format(new Date(date));

export function statisticsPeriod(period, now = Date.now(), custom = {}) {
  const end = parisDay(now);
  if (period === 'custom') return { start: custom.start, end: custom.end };
  if (period === 'week') return { start: bump(end, -6), end };
  if (period === 'month') return { start: bump(end, -29), end };
  if (period === 'year') return { start: `${end.slice(0, 4)}-01-01`, end };
  if (period === 'quarter') {
    const [year, month, day] = end.split('-').map(Number);
    const shifted = new Date(Date.UTC(year, month - 4, 1));
    const lastDay = new Date(Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth() + 1, 0)).getUTCDate();
    shifted.setUTCDate(Math.min(day, lastDay));
    return { start: bump(dayAt(shifted), 1), end };
  }
  return { start: end, end };
}

export function previousStatisticsPeriod(range) {
  return { start: bump(range.start, -inclusiveDays(range)), end: bump(range.start, -1) };
}

export function tallyStatistics(rows) {
  const totals = Object.fromEntries(networks.map(([network]) => [network, Object.fromEntries(additive.map((key) => [key, 0]))]));
  for (const row of rows) {
    for (const key of additive) {
      const count = row[key] ?? 0;
      totals[row.network][key] += count;
      totals.total[key] += count;
    }
  }
  return totals;
}

function valueFor(values, key) {
  if (key === 'mean') return values.starts ? values.listenMs / values.starts : null;
  if (key === 'rate') return values.starts && values.cohortCompletions <= values.starts ? values.cohortCompletions / values.starts : null;
  return values[key];
}

function duration(milliseconds) {
  const seconds = Math.round(milliseconds / 1000);
  if (seconds < 60) return `${formattedNumber.format(seconds)} s`;
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  return hours ? `${formattedNumber.format(hours)} h ${minutes % 60} min` : `${minutes} min ${seconds % 60} s`;
}

function formatValue(value, key) {
  if (value === null) return '—';
  if (key === 'listenMs' || key === 'mean') return duration(value);
  if (key === 'rate') return formattedPercent.format(value);
  return formattedNumber.format(value);
}

function grouped(rows, dimension) {
  const groups = new Map();
  for (const row of rows) {
    const group = row[dimension];
    if (group === null) continue;
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(row);
  }
  return groups;
}

function activeValue(tallies, network, metric, filter) {
  if (filter && network !== filter && network !== 'total') return null;
  return valueFor(tallies[network === 'total' && filter ? filter : network], metric);
}

function networkTable(caption, heading, entries, filter) {
  const frame = node('div');
  frame.className = 'statistics-table-frame';
  const table = node('table');
  table.className = 'statistics-table';
  const header = table.createTHead().insertRow();
  for (const [key, label] of [['', heading], ...networks]) {
    const text = key === 'total' && filter ? 'Total du filtre' : label;
    const mobile = key === 'offline' ? 'Hors ligne' : key === 'unknown' ? 'État inconnu' : undefined;
    const cell = node('th', mobile ? undefined : text);
    if (mobile) {
      const wide = node('span', text);
      wide.className = 'statistics-label-wide';
      const short = node('span', mobile);
      short.className = 'statistics-label-short';
      cell.setAttribute('aria-label', text);
      cell.append(wide, short);
    }
    cell.scope = 'col';
    if (key) cell.dataset.network = key;
    header.append(cell);
  }
  table.createCaption().textContent = caption;
  const body = table.createTBody();
  for (const { label, tally, metric } of entries) {
    const row = body.insertRow();
    const title = node('th', label);
    title.scope = 'row';
    row.append(title);
    for (const [network] of networks) {
      const cell = row.insertCell();
      cell.dataset.network = network;
      cell.textContent = formatValue(activeValue(tally, network, metric, filter), metric);
    }
  }
  frame.append(table);
  if (entries.length) {
    frame.tabIndex = 0;
    frame.setAttribute('role', 'region');
    frame.setAttribute('aria-label', caption);
  }
  return frame;
}

function metricsTable(caption, tally, filter, selectedKeys = keys) {
  return networkTable(caption, 'Indicateur', selectedKeys.map((metric) => ({ label: metrics[metric], metric, tally })), filter);
}

function csvCell(value) {
  if (value === null || value === undefined) return '""';
  if (typeof value === 'number') return String(Math.round(value * 1000) / 1000).replace('.', ',');
  const text = /^[\t\r\n]/.test(value) || /^[=+\-@]/.test(value.trimStart()) ? "'" + value : value;
  return '"' + text.replaceAll('"', '""') + '"';
}

export function statisticsCsv(entries, range, scope, filter = {}) {
  const header = ['Du', 'Au', 'Date', 'Station (filtre)', 'Langue (filtre)', 'Connexion (filtre)', scope,
    'Indicateur', 'Unité', ...networks.map(([, title]) => title)];
  const networkLabel = networks.find(([network]) => network === filter.network)?.[1] ?? '';
  const rows = entries.flatMap(({ id, label, tally, day = '' }) => keys.map((metric) => {
    const scale = metric === 'rate' ? 100 : metric === 'mean' || metric === 'listenMs' ? 0.001 : 1;
    const unit = metric === 'rate' ? '%' : scale === 0.001 ? 'secondes' : 'nombre';
    const values = networks.map(([network]) => {
      const value = activeValue(tally, network, metric, filter.network);
      return value === null ? null : value * scale;
    });
    return [range.start, range.end, day, filter.station ?? '', filter.language ?? '', networkLabel,
      id ? `${id} · ${label}` : label, metrics[metric], unit, ...values];
  }));
  return '\uFEFF' + [header, ...rows].map((row) => row.map(csvCell).join(';')).join('\r\n') + '\r\n';
}

function downloadCsv(name, contents) {
  const url = URL.createObjectURL(new Blob([contents], { type: 'text/csv;charset=utf-8' }));
  const link = node('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function choices(select, entries, includeAll) {
  const previous = select.value;
  select.replaceChildren(...(includeAll ? [new Option(includeAll, '')] : []),
    ...entries.map(([value, label]) => new Option(label, value)));
  if (Array.from(select.options).some(({ value }) => value === previous)) select.value = previous;
}

/** Mount the authenticated workshop view. api accepts an /api-relative path, method and optional JSON body. */
export function setupStatisticsDashboard({ panel, api, stations = [] }) {
  const find = (selector) => panel.querySelector(selector);
  const filterForm = find('#statistics-filters');
  const filters = filterForm.elements;
  const settingsForm = find('#statistics-settings');
  const settings = settingsForm.elements;
  const exportForm = find('#statistics-export');
  const chartMetric = find('#statistics-trend-metric');
  const status = find('#statistics-status');
  const settingsStatus = find('#statistics-settings-status');
  const body = find('#statistics-content');
  const ranking = find('#statistics-ranking');
  const reportButton = find('#statistics-filters button[type="submit"]');
  const settingsButton = find('#statistics-settings button[type="submit"]');
  const privacyForm = find('#statistics-privacy-form');
  const privacyButton = privacyForm.querySelector('button[type="submit"]');
  const privacyRevoke = find('#statistics-privacy-revoke');
  const privacyStatus = find('#statistics-privacy-status');
  let stationsById = new Map();
  let view;
  let reporting = false;
  let writing = false;
  let confirmedSettings;

  function updateSettingsButton() {
    settingsButton.textContent = confirmedSettings && settings.enabled.checked !== confirmedSettings.enabled
      ? settings.enabled.checked ? 'Activer la collecte' : 'Désactiver la collecte'
      : 'Enregistrer la conservation et les paramètres';
  }

  function setStations(items) {
    stationsById = new Map(items.map(({ id, title }) => [id, title]));
    choices(filters.station, Array.from(stationsById, ([id, title]) => [id, title]), 'Toutes les stations');
  }
  const stationLabel = (id) => stationsById.get(id) || `Station ${id}`;
  const languageLabel = (id) => languages.get(id) || id;

  function stationEntries(groups, filter) {
    const ids = filter.station ? [filter.station] : [...new Set([...stationsById.keys(), ...groups.keys()])];
    return ids.map((id) => ({ id, label: stationLabel(id), tally: tallyStatistics(groups.get(id) ?? []) }));
  }

  function languageEntries(groups, filter) {
    const ids = filter.language ? [filter.language] : [...languages.keys()];
    return ids.map((id) => ({ id, label: languageLabel(id), tally: tallyStatistics(groups.get(id) ?? []) }));
  }

  function message(area, text, error = false) {
    area.textContent = text;
    area.toggleAttribute('data-error', error);
  }

  function setSettings(value) {
    confirmedSettings = value;
    settings.enabled.checked = value.enabled;
    settings.retentionDays.value = String(value.retentionDays);
    settings.enabled.disabled = !value.enabled && value.canEnable === false;
    find('#statistics-consent-lock').hidden = !settings.enabled.disabled;
    settings.retentionDays.disabled = settingsButton.disabled = false;
    updateSettingsButton();
    if (Object.hasOwn(value, 'privacy')) {
      const approval = value.privacy;
      privacyStatus.textContent = approval
        ? `Validation enregistrée le ${new Date(approval.approvedAt).toLocaleString('fr-FR')} · ${approval.retentionDays} jours. Responsable : ${approval.controller}. Contact : ${approval.contact}. Notice : ${approval.noticeUrl}. ${value.canEnable ? 'Activation disponible.' : 'Durée modifiée : nouvelle validation requise.'}`
        : 'Aucune validation enregistrée. Complétez les informations et confirmez après vérification humaine.';
      privacyForm.hidden = !!approval && value.canEnable;
      privacyRevoke.hidden = !approval;
      privacyButton.disabled = value.enabled;
    }
  }

  function dateFields() {
    const range = statisticsPeriod(filters.period.value === 'custom' ? 'month' : filters.period.value);
    const custom = filters.period.value === 'custom';
    for (const label of panel.querySelectorAll('[data-statistics-custom]')) {
      label.hidden = !custom;
      label.querySelector('input').required = custom;
      label.querySelector('input').max = parisDay(Date.now());
    }
    if (!custom || !filters.from.value) filters.from.value = range.start;
    if (!custom || !filters.to.value) filters.to.value = range.end;
  }

  function reportPath(range, filter) {
    const params = new URLSearchParams(range);
    for (const [key, value] of Object.entries(filter)) if (value) params.set(key, value);
    return 'statistics?' + params;
  }

  function drawCards(tally, before) {
    const cards = ['sessions', 'consultations', 'starts', 'completions', 'listenMs', 'downloads'];
    find('#statistics-snapshot').replaceChildren(...cards.map((metric) => {
      const card = node('div');
      card.append(node('dt', metrics[metric]), node('dd', formatValue(tally.total[metric], metric)));
      if (before) card.append(node('dd', `Précédent · ${formatValue(before.total[metric], metric)}`));
      return card;
    }));
  }

  function drawChart() {
    const { timeline, range, filter } = view;
    const chosen = chartMetric.value;
    const count = inclusiveDays(range);
    const width = Math.ceil(count / 10);
    const groups = grouped(timeline, 'day');
    const buckets = [];
    for (let offset = 0; offset < count; offset += width) {
      const start = bump(range.start, offset);
      const end = bump(range.start, Math.min(offset + width, count) - 1);
      const rows = [];
      for (let day = offset; day < Math.min(offset + width, count); day++) rows.push(...(groups.get(bump(range.start, day)) ?? []));
      const label = shortDate.format(new Date(start)) + (end === start ? '' : ' – ' + shortDate.format(new Date(end)));
      buckets.push({ label, metric: chosen, tally: tallyStatistics(rows) });
    }
    const figure = node('figure');
    figure.className = 'statistics-chart';
    figure.append(node('figcaption', metrics[chosen]));
    const bars = node('ol');
    bars.setAttribute('aria-hidden', 'true');
    const max = Math.max(1, ...buckets.map(({ tally }) => valueFor(tally.total, chosen)));
    for (const { label, tally } of buckets) {
      const bar = node('progress');
      const value = valueFor(tally.total, chosen);
      bar.max = max;
      bar.value = value;
      const line = node('li');
      line.append(node('span', label), bar, node('strong', formatValue(value, chosen)));
      bars.append(line);
    }
    const detail = node('details');
    detail.className = 'statistics-detail-table';
    detail.append(node('summary', 'Valeurs du graphique'), networkTable('Valeurs de l’évolution', 'Période', buckets, filter.network));
    figure.append(bars, detail);
    find('#statistics-chart').replaceChildren(figure);
  }

  function detailsControl(label, items, render) {
    const control = node('div');
    const wrapper = node('label', label);
    const select = node('select');
    choices(select, items);
    wrapper.append(select);
    const details = node('div');
    const redraw = () => details.replaceChildren(...render(select.value));
    select.addEventListener('change', redraw);
    control.append(wrapper, details);
    redraw();
    return control;
  }

  function drawStations() {
    const { stations: rows, filter } = view;
    const groups = grouped(rows, 'station');
    const metric = ranking.value;
    const data = stationEntries(groups, filter).map((entry) => ({ ...entry, metric }))
      .sort((left, right) => right.tally.total[metric] - left.tally.total[metric] || left.id.localeCompare(right.id));
    const region = find('#statistics-stations');
    if (!data.length) {
      region.replaceChildren(node('p', 'Aucune action par station reçue pour cette sélection.'));
      return;
    }
    const detail = detailsControl('Détails par station', data.map(({ id, label }) => [id, label]), (id) => {
      const items = groups.get(id) ?? [];
      const byLanguage = grouped(items, 'language');
      const languagesUsed = languageEntries(byLanguage, filter).map((entry) => ({ ...entry, metric: 'starts' }));
      return [
        metricsTable(stationLabel(id), tallyStatistics(items), filter.network, ['consultations', 'starts', 'completions', 'listenMs', 'mean', 'rate']),
        networkTable('Lectures commencées par langue', 'Langue', languagesUsed, filter.network),
      ];
    });
    region.replaceChildren(networkTable(metrics[metric], 'Station', data, filter.network), detail);
  }

  function drawLanguages() {
    const { languages: rows, filter } = view;
    const groups = grouped(rows, 'language');
    const data = languageEntries(groups, filter).map((entry) => ({ ...entry, metric: 'starts' }));
    const options = data.map(({ id, label }) => [id, label]);
    find('#statistics-languages').replaceChildren(
      networkTable(metrics.starts, 'Langue', data, filter.network),
      detailsControl('Détails par langue', options, (code) => [metricsTable(languageLabel(code), tallyStatistics(groups.get(code) ?? []), filter.network)]),
    );
  }

  function drawOffline(tally) {
    const { languages: rows, stations: stationRows, filter } = view;
    const region = find('#statistics-network');
    if (filter.network && filter.network !== 'offline') {
      region.replaceChildren(node('p', 'Choisissez « Toutes les utilisations » ou « Hors connexion » pour voir cette section.'));
      return;
    }
    const offline = tally.offline;
    const share = (part, total) => formatValue(total ? part / total : null, 'rate');
    const fraction = filter.network ? '' : ` Part du temps mesuré · ${share(offline.listenMs, tally.total.listenMs)}.`;
    const summary = node('p', `Temps d’écoute hors connexion · ${duration(offline.listenMs)}.${fraction}`);
    const delayed = node('p', `Réception différée · ${share(tally.total.late, tally.total.events)} des événements reçus sur la période.`);
    const packs = Array.from(grouped(rows, 'language'), ([code, items]) => ({
      label: languageLabel(code), metric: 'downloads', tally: tallyStatistics(items),
    }));
    const listening = Array.from(grouped(stationRows, 'station'), ([id, items]) => ({
      label: stationLabel(id), metric: 'listenMs', tally: tallyStatistics(items.filter((row) => row.network === 'offline')),
    })).filter(({ tally }) => tally.offline.listenMs > 0).sort((a, b) => b.tally.offline.listenMs - a.tally.offline.listenMs);
    region.replaceChildren(summary, delayed);
    if (packs.length) region.append(networkTable('Packs téléchargés', 'Langue', packs, filter.network));
    if (listening.length) region.append(networkTable('Stations écoutées hors connexion', 'Station', listening, 'offline'));
  }

  function ready(report, comparison, comparisonUnavailable) {
    const tally = tallyStatistics(report.timeline);
    const before = comparison?.timeline.length ? tallyStatistics(comparison.timeline) : null;
    const { range, filter, compare } = view;
    const { firstDay, lastDay, storageRows, dailyLimit, todayReceived, rollupCapacity, retainedReceipts, receiptCapacity } = report.coverage;
    const coverage = firstDay && lastDay ? `Actions reçues du ${dateLabel(firstDay)} au ${dateLabel(lastDay)}.` : 'Aucune action reçue à ce jour.';
    const collection = find('#statistics-coverage');
    collection.textContent = `Collecte ${report.settings.enabled ? 'activée' : 'désactivée'}. ${coverage}`;
    collection.dataset.enabled = String(report.settings.enabled);
    find('#statistics-explanation').textContent = [
      !report.settings.enabled ? 'La collecte est désactivée : aucune nouvelle action ne peut être reçue.' :
        'Les actions sont comptabilisées après consentement et réception par le serveur.',
      !report.timeline.length ? 'Les compteurs sont à zéro pour la sélection actuelle : aucune action reçue ne correspond à ces filtres.' : '',
      'Les écoutes hors connexion sont comptabilisées à la date de l’écoute lorsque l’appareil transmet les événements après reconnexion.',
    ].filter(Boolean).join(' ');
    find('#statistics-storage').textContent = [
      `Stockage · ${formattedNumber.format(storageRows)} groupes conservés sur ${formattedNumber.format(rollupCapacity)} autorisés`,
      `${formattedNumber.format(retainedReceipts)} confirmations techniques sur ${formattedNumber.format(receiptCapacity)}`,
      `Quota du jour (UTC) · ${formattedNumber.format(todayReceived)} événements reçus sur ${formattedNumber.format(dailyLimit)} autorisés`,
    ].join('. ') + '.';
    const comparisonLine = find('#statistics-comparison');
    comparisonLine.hidden = !compare;
    comparisonLine.textContent = before
      ? `Période précédente · du ${dateLabel(previousStatisticsPeriod(range).start)} au ${dateLabel(previousStatisticsPeriod(range).end)}.`
      : comparisonUnavailable ? 'La période précédente est temporairement indisponible.' : 'Aucune donnée reçue pour comparer avec la période précédente.';
    drawCards(tally, before);
    find('#statistics-overview').replaceChildren(metricsTable('Utilisation de l’audioguide', tally, filter.network));
    drawChart();
    drawStations();
    drawLanguages();
    drawOffline(tally);
    body.hidden = false;
  }

  async function refresh() {
    if (reporting || writing) return;
    const range = statisticsPeriod(filters.period.value, Date.now(), { start: filters.from.value, end: filters.to.value });
    if (!range.start || !range.end || range.start > range.end || range.end > parisDay(Date.now()) || inclusiveDays(range) > 366) {
      message(status, 'Choisissez une période valide, de 366 jours maximum, jusqu’à aujourd’hui.', true);
      return;
    }
    const filter = { station: filters.station.value, language: filters.language.value, network: filters.network.value };
    const compare = filters.compare.checked;
    reporting = true;
    reportButton.disabled = true;
    body.setAttribute('aria-busy', 'true');
    message(status, 'Chargement des statistiques…');
    try {
      const report = await api(reportPath(range, filter));
      let comparison, comparisonUnavailable = false;
      if (compare) {
        try { comparison = await api(reportPath(previousStatisticsPeriod(range), filter)); }
        catch { comparisonUnavailable = true; }
      }
      view = { range, filter, compare, ...report };
      setSettings(report.settings);
      ready(report, comparison, comparisonUnavailable);
      find('#statistics-updated').textContent = `Dernière actualisation réussie : ${new Date().toLocaleString('fr-FR')}`;
      message(status, report.timeline.length ? `Période affichée · du ${dateLabel(range.start)} au ${dateLabel(range.end)}.`
        : `Aucune donnée reçue du ${dateLabel(range.start)} au ${dateLabel(range.end)} pour cette sélection.`);
    } catch (error) {
      message(status, error.message || 'Statistiques temporairement indisponibles.', true);
      if (!view) find('#statistics-coverage').textContent = 'État de la collecte non vérifié.';
      else find('#statistics-coverage').textContent = `Dernier état connu : collecte ${confirmedSettings.enabled ? 'activée' : 'désactivée'}. Actualisation indisponible.`;
    } finally {
      reporting = false;
      reportButton.disabled = false;
      body.removeAttribute('aria-busy');
    }
  }

  filterForm.addEventListener('submit', (event) => { event.preventDefault(); void refresh(); });
  settings.enabled.addEventListener('change', updateSettingsButton);
  privacyForm.addEventListener('submit', async event => {
    event.preventDefault();
    if (writing || reporting || !confirmedSettings || confirmedSettings.enabled) return;
    const values = privacyForm.elements;
    const payload = { controller: values.controller.value, contact: values.contact.value, noticeUrl: values.noticeUrl.value,
      retentionDays: confirmedSettings.retentionDays, noticePublished: values.noticePublished.checked,
      rightsReviewed: values.rightsReviewed.checked, processorsReviewed: values.processorsReviewed.checked, authorized: values.authorized.checked };
    writing = true;
    privacyButton.disabled = true;
    try {
      await api('statistics/privacy', 'POST', payload);
      privacyForm.reset();
      message(privacyStatus, 'Validation enregistrée. La collecte reste désactivée.');
    } catch (error) { message(privacyStatus, error.message, true); return; }
    finally { writing = false; privacyButton.disabled = false; }
    await refresh();
  });
  privacyRevoke.addEventListener('click', async () => {
    if (writing || reporting || !window.confirm('Retirer la validation et arrêter la collecte ? Les données reçues suivent leur conservation habituelle.')) return;
    writing = true;
    privacyRevoke.disabled = true;
    try { await api('statistics/privacy', 'DELETE'); }
    catch (error) { message(privacyStatus, error.message, true); return; }
    finally { writing = false; privacyRevoke.disabled = false; }
    await refresh();
  });
  filters.period.addEventListener('change', dateFields);
  chartMetric.addEventListener('change', drawChart);
  ranking.addEventListener('change', drawStations);
  settingsForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (writing || reporting) return;
    const payload = { enabled: settings.enabled.checked, retentionDays: Number(settings.retentionDays.value) };
    writing = true;
    settingsButton.disabled = true;
    message(settingsStatus, 'Enregistrement des paramètres…');
    try {
      const result = await api('statistics', 'PUT', payload);
      setSettings(result.settings);
      message(settingsStatus, 'Paramètres des statistiques enregistrés.');
    } catch (error) {
      message(settingsStatus, error.message || 'Échec de l’enregistrement.', true);
      return;
    } finally { writing = false; settingsButton.disabled = false; }
    await refresh();
  });
  exportForm.addEventListener('submit', (event) => {
    event.preventDefault();
    if (!view) return;
    const scope = exportForm.elements.scope.value;
    const { timeline, stations: stationRows, languages: languageRows, range, filter } = view;
    const selection = {
      overview: () => [{ label: 'Ensemble', tally: tallyStatistics(timeline) }],
      stations: () => stationEntries(grouped(stationRows, 'station'), filter),
      languages: () => languageEntries(grouped(languageRows, 'language'), filter),
      days: () => {
        const groups = grouped(timeline, 'day');
        return Array.from({ length: inclusiveDays(range) }, (_, index) => {
          const day = bump(range.start, index);
          return { day, label: 'Jour', tally: tallyStatistics(groups.get(day) ?? []) };
        });
      },
    };
    const labels = { overview: 'Vue générale', stations: 'Station', languages: 'Langue', days: 'Jour' };
    downloadCsv(`statistiques-musee-${scope}-${range.start}-${range.end}.csv`, statisticsCsv(selection[scope](), range, labels[scope], filter));
  });
  panel.addEventListener('toggle', () => { if (panel.open && !view) void refresh(); });
  setStations(stations);
  choices(filters.language, Array.from(languages), 'Toutes les langues');
  choices(chartMetric, keys.filter((key) => key !== 'rate' && key !== 'mean').map((key) => [key, metrics[key]]));
  chartMetric.value = 'consultations';
  choices(settings.retentionDays, retentionOptions.map((days) => [String(days), `${days} jours`]));
  dateFields();
  panel.hidden = false;
  if (panel.open) void refresh();
  return { refresh, setStations };
}
