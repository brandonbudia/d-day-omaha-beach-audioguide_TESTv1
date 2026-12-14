import { assertMedia, createBackup, openBackup } from './backup.mjs';

const $ = (id) => document.getElementById(id);

function download(blob, name) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function setupBackupEditor({ getSnapshot, readMedia, restore }) {
  const panel = $('backup');
  const parts = $('backup-parts');
  const targetInput = $('backup-source');
  const safetyInput = $('backup-safety');
  const apply = $('backup-apply');
  let target, safety;
  let busy = false;

  function report(message, error = false) {
    $('backup-status').textContent = message;
    $('backup-status').toggleAttribute('data-error', error);
  }

  function buttons() {
    for (const button of [$('backup-create'), ...parts.querySelectorAll('button'), targetInput, safetyInput]) button.disabled = busy;
    apply.disabled = busy || !target || !safety;
  }

  async function run(action) {
    if (busy) return;
    busy = true;
    buttons();
    try { await action(); }
    catch (error) { report(error.message || 'La sauvegarde n’a pas pu être traitée.', true); }
    finally { busy = false; buttons(); }
  }

  function addDownload(name, text, action) {
    const item = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = text;
    button.addEventListener('click', () => void run(async () => {
      download(await action(), name);
      report(`${text} envoyé au navigateur. Conservez tous les fichiers ensemble.`);
    }));
    item.append(button);
    parts.append(item);
  }

  $('backup-create').addEventListener('click', () => void run(async () => {
    const { draft, catalog, revision } = getSnapshot();
    const backup = await createBackup(draft, catalog, revision);
    parts.replaceChildren();
    addDownload(backup.manifestName, 'Télécharger le manifeste', async () => new Blob([backup.manifest], { type: 'application/json' }));
    backup.parts.forEach((part, index) => {
      const size = new Intl.NumberFormat('fr', { style: 'unit', unit: 'megabyte', maximumFractionDigits: 1 }).format(part.bytes / 1e6);
      addDownload(part.name, `Télécharger les médias ${index + 1}/${backup.parts.length} · ${size}`, async () => {
        const files = [];
        for (const item of part.items) {
          report(`Vérification du média ${files.length + 1}/${part.items.length}…`);
          const blob = await readMedia(item);
          await assertMedia(blob, item);
          files.push(blob);
        }
        return new Blob(files, { type: 'application/octet-stream' });
      });
    });
    report(`Sauvegarde préparée. Téléchargez le manifeste et les ${backup.parts.length} lot(s) indiqués.`);
  }));

  function invalidateSafety() {
    safety = undefined;
    safetyInput.value = '';
    $('backup-safety-result').textContent = '';
    buttons();
  }

  function hasSafetyBackup({ draft, revision }) {
    return !!safety && safety.revision === revision && JSON.stringify(safety.draft) === JSON.stringify(draft);
  }

  targetInput.addEventListener('change', () => {
    target = undefined;
    $('backup-preview').textContent = '';
    void run(async () => {
      if (!targetInput.files.length) return;
      report('Vérification du manifeste et des médias…');
      target = await openBackup(targetInput.files, getSnapshot().catalog);
      const active = target.draft.stations.filter((station) => !station.archived);
      const date = new Intl.DateTimeFormat('fr', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(target.createdAt));
      $('backup-preview').textContent = `${date} · ${active.length} stations actives · ${target.draft.stations.length - active.length} archivées · ${target.media.length} médias vérifiés. Stations actives : ${active.map(({ id, title }) => `${id} ${title}`).join(' · ')}`;
      report('Aperçu vérifié. Sélectionnez les fichiers de la sauvegarde du brouillon actuel.');
    });
  });

  safetyInput.addEventListener('change', () => {
    safety = undefined;
    $('backup-safety-result').textContent = '';
    void run(async () => {
      if (!safetyInput.files.length) return;
      report('Vérification de la sauvegarde de sécurité…');
      safety = await openBackup(safetyInput.files, getSnapshot().catalog);
      if (!hasSafetyBackup(getSnapshot())) {
        invalidateSafety();
        throw new Error('Cette sauvegarde ne correspond plus au brouillon actuel. Préparez une nouvelle sauvegarde de sécurité.');
      }
      $('backup-safety-result').textContent = 'Sauvegarde du brouillon actuel vérifiée.';
      report('La sauvegarde de sécurité peut être réutilisée en cas de besoin.');
    });
  });

  apply.addEventListener('click', () => void run(async () => {
    const current = getSnapshot();
    if (!target || !hasSafetyBackup(current)) throw new Error('Préparez et vérifiez une sauvegarde du brouillon actuel.');
    if (!window.confirm('Remplacer le brouillon partagé par cette sauvegarde ? Le site visiteurs reste sur sa version publiée.')) return;
    await restore(target, current, report);
    target = undefined;
    targetInput.value = '';
    $('backup-preview').textContent = '';
    invalidateSafety();
    report('Brouillon restauré. Vérifiez-le dans l’atelier avant de préparer une publication.');
  }));

  buttons();
  return { panel, hasSafetyBackup, invalidateSafety };
}
