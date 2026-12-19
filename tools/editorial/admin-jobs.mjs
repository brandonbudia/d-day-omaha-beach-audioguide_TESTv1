const pendingStates = new Set(['queued', 'dispatching', 'running']);
const labels = { translate: 'Traduction', synthesize: 'Génération audio', preview: 'Préécoute', alignment: 'Synchronisation', build: 'Préparation de l’aperçu' };
const statuses = { queued: 'Demande enregistrée', dispatching: 'En attente du runner', running: 'En cours', ready: 'Terminé', failed: 'Intervention nécessaire', cancelled: 'Annulé' };
const names = new Intl.DisplayNames('fr', { type: 'language' });
const duration = (a, b) => {
  const seconds = Math.max(0, Math.round((b - a) / 1000));
  return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
};
function node(tag, className = '', text = '') {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text) element.textContent = text;
  return element;
}
function button(text, handler, className = '') {
  const control = node('button', className, text);
  control.type = 'button'; control.addEventListener('click', handler);
  return control;
}

export function setupAdminJobs({ container, enabled, api, onChange, onOpen, isVisible, stationTitle }) {
  const top = node('div', 'admin-card section-title');
  const heading = node('div');
  heading.append(node('h3', '', 'File de traitement'), node('p', 'muted', 'Les demandes sont conservées sur TESTv1. Les résultats restent à examiner dans le brouillon.'));
  const info = node('p', 'muted');
  info.setAttribute('role', 'status');
  const list = node('div', 'admin-job-list');
  const reload = button('Actualiser', () => void refresh());
  top.append(heading, reload);
  container.append(top, info, list);
  let latest = null;
  let timer;
  let loading = false;
  const cancelling = new Set();
  function draw() {
    list.replaceChildren();
    for (const job of latest ?? []) {
      const card = node('article', 'admin-job admin-card');
      const description = node('div');
      const title = job.station ? `${labels[job.kind] ?? 'Traitement'} · Station ${job.station}` : labels[job.kind] ?? 'Traitement';
      description.append(node('h3', '', title));
      if (job.station && stationTitle(job.station)) description.append(node('p', 'muted', stationTitle(job.station)));
      if (job.languages?.length) description.append(node('p', 'muted', job.languages.map(language => names.of(language)).join(' · ')));
      description.append(node('p', 'muted', `Demandé le ${new Date(job.createdAt).toLocaleString('fr-FR')}`));
      const progress = node('div');
      progress.append(node('span', `status-chip ${job.status === 'ready' ? 'ready' : job.status === 'failed' ? 'error' : 'attention'}`,
        job.status === 'ready' && job.errorCount > 0 ? `${job.errorCount} langue(s) à reprendre` : statuses[job.status] ?? job.status));
      progress.append(node('p', 'muted', duration(job.createdAt, pendingStates.has(job.status) ? Date.now() : job.updatedAt)));
      const actions = node('div', 'admin-job-actions');
      const openLabel = job.kind === 'build' ? 'Ouvrir les versions' : job.resultAvailable ? 'Voir le résultat' : job.status === 'failed' || job.status === 'cancelled' ? 'Ouvrir pour réessayer' : 'Ouvrir le traitement';
      actions.append(button(openLabel, () => onOpen(job), job.resultAvailable ? 'primary' : ''));
      if (job.canCancel) {
        const cancel = button('Annuler', async () => {
          if (cancelling.has(job.id) || !window.confirm('Confirmer l’annulation de cette demande de traitement ?')) return;
          cancelling.add(job.id); cancel.disabled = true; cancel.classList.add('is-busy'); cancel.textContent = 'Annulation…';
          try { await api(`studio-job?${new URLSearchParams({ station: job.station, id: job.id })}`, 'DELETE'); await refresh(); }
          catch (error) { info.textContent = error.message; }
          finally { cancelling.delete(job.id); cancel.disabled = false; cancel.classList.remove('is-busy'); cancel.textContent = 'Annuler'; }
        });
        cancel.disabled = cancelling.has(job.id);
        actions.append(cancel);
      }
      card.append(description, progress, actions);
      if (job.runId) {
        const details = node('details');
        details.append(node('summary', '', 'Informations techniques'));
        const run = node('a', '', `Exécution GitHub ${job.runId}`);
        run.href = `https://github.com/brandonbudia/d-day-omaha-beach-audioguide_TESTv1/actions/runs/${job.runId}`;
        run.target = '_blank'; run.rel = 'noopener noreferrer';
        details.append(run); card.append(details);
      }
      list.append(card);
    }
    if (!latest?.length && latest !== null) list.append(node('div', 'admin-card muted', 'Aucune demande enregistrée.'));
  }
  async function refresh() {
    clearTimeout(timer);
    if (!enabled()) {
      info.textContent = 'Le suivi distant est disponible dans l’atelier TESTv1 connecté.';
      reload.disabled = true;
      return;
    }
    if (loading || document.hidden) return;
    loading = true; reload.disabled = true; reload.classList.add('is-busy');
    try {
      const { jobs } = await api('jobs');
      const changed = JSON.stringify(latest) !== JSON.stringify(jobs);
      latest = jobs;
      if (changed || isVisible() && !list.contains(document.activeElement)) draw();
      info.textContent = `Actualisé à ${new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}.`;
      onChange(latest);
    } catch (error) {
      info.textContent = `Actualisation indisponible. ${error.message}`;
      onChange(latest, true);
    } finally {
      loading = false; reload.disabled = false; reload.classList.remove('is-busy');
      if (!document.hidden) timer = setTimeout(refresh, latest?.some(job => pendingStates.has(job.status)) ? 15000 : 60000);
    }
  }
  document.addEventListener('visibilitychange', () => { if (document.hidden) clearTimeout(timer); else void refresh(); });
  return { refresh };
}

export function createTrackedRequests(transport, storage, createId = () => crypto.randomUUID(), allowRetry = () => false) {
  const inflight = new Map();
  const memory = new Map();
  const read = key => {
    try { return JSON.parse(storage?.getItem(key) ?? 'null') ?? memory.get(key); } catch { return memory.get(key); }
  };
  const write = (key, value) => {
    memory.set(key, value);
    try { storage?.setItem(key, JSON.stringify(value)); } catch { /* browser storage may be unavailable */ }
  };
  const remove = key => {
    memory.delete(key);
    try { storage?.removeItem(key); } catch { /* browser storage may be unavailable */ }
  };
  return async (path, body) => {
    const bytes = new TextEncoder().encode(JSON.stringify([path, body]));
    const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(byte => byte.toString(16).padStart(2, '0')).join('');
    const key = `dday-editorial-request:${hash}`;
    if (inflight.has(key)) return inflight.get(key);
    const task = (async () => {
      const old = read(key);
      let request = old ?? { id: createId(), at: Date.now() };
      write(key, request);
      try {
        if (old) {
          const known = await transport(`jobs?id=${request.id}`);
          if (!known.jobs.length) {
            const { jobs } = await transport('jobs');
            const kind = path === 'prepare' ? 'build' : path === 'alignment' ? 'alignment' : body.operation;
            const station = body.station ?? body.stationId ?? null;
            const possible = jobs.filter(job => job.createdAt >= request.at - 5000 && job.kind === kind && job.station === station &&
              (!body.revision || job.revision === body.revision) && (!body.languages || body.languages.every(language => job.languages.includes(language))));
            if (possible.some(job => pendingStates.has(job.status))) throw new Error('Une demande correspondante est en cours. Retrouvez-la dans Traitements.');
            if (possible.length) {
              if (!allowRetry()) throw new Error('Une demande correspondante est terminée. Retrouvez son résultat dans Traitements.');
              request = { id: createId(), at: Date.now() };
              write(key, request);
            }
          }
        }
        const result = await transport(path, 'POST', { ...body, requestId: request.id });
        remove(key);
        return result;
      } catch (error) {
        if (error.status && error.status < 500) remove(key);
        throw error;
      }
    })();
    inflight.set(key, task);
    try { return await task; } finally { inflight.delete(key); }
  };
}
