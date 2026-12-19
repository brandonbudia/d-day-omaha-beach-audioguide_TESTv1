import { LANGUAGES, MUSEUM_FIELDS, MUSEUM_IMAGES, MUSEUM_IMAGE_LIMIT, MUSEUM_LINKS, MUSEUM_TONES, validateMuseum } from './draft.mjs';

const groups = [
  ['Identité et accueil', {
    name: 'Nom du musée', welcomeTitle: 'Titre de l’accueil', welcomeText: 'Texte d’accueil',
    startLabel: 'Bouton de début de visite', resumeLabel: 'Bouton de reprise', heroAlt: 'Alternative textuelle de la couverture',
    presentationAlt: 'Alternative textuelle de la photo de présentation',
  }],
  ['Préparer sa visite', {
    hours: 'Horaires d’ouverture', address: 'Adresse', contact: 'Coordonnées',
    practical: 'Informations pratiques', instructions: 'Consignes de visite',
    announcement: 'Annonce temporaire', closure: 'Fermeture exceptionnelle',
  }],
  ['Pied de page et mentions', {
    footer: 'Texte du pied de page', footerAlt: 'Alternative textuelle de l’image du pied de page', legal: 'Mentions légales', privacy: 'Confidentialité',
  }],
];
const imageLabels = { logo: 'Logo du musée', hero: 'Couverture de l’accueil', presentation: 'Photo de présentation', footer: 'Image du pied de page' };
const linkLabels = { website: 'Site officiel', facebook: 'Facebook', instagram: 'Instagram', other: 'Autre réseau social' };
const toneLabels = { primary: 'Couleur principale', secondary: 'Couleur secondaire' };

function node(tag, content) {
  const element = document.createElement(tag);
  if (content !== undefined) element.textContent = content;
  return element;
}

function labelInput(label, input) {
  const wrapper = node('label', label);
  wrapper.append(input);
  return wrapper;
}

function section(form, title, initiallyOpen = false) {
  const group = node('details');
  group.open = initiallyOpen;
  group.append(node('summary', title));
  const fields = node('div');
  fields.className = 'fields';
  group.append(fields);
  form.append(group);
  return fields;
}

export function setupMuseumEditor({ panel, read, save, upload, canUpload }) {
  const form = panel.querySelector('form');
  const submit = form.querySelector('button[type=submit]');
  const reset = form.querySelector('button[type=button]');
  const actions = submit.parentElement;
  const status = panel.querySelector('[role=status]');
  const language = node('select');
  language.name = 'museumLanguage';
  const names = new Intl.DisplayNames('fr', { type: 'language' });
  language.replaceChildren(...LANGUAGES.map((id) => new Option(names.of(id), id)));
  form.insertBefore(labelInput('Langue des textes', language), actions);
  const fields = {};
  const shared = {};
  const images = {};
  let model, lastSaved, activeLanguage = language.value;
  let busy = false;
  let changed = false;

  function report(message = '', error = false) {
    status.textContent = message;
    status.toggleAttribute('data-error', error);
  }

  function setButtons() {
    submit.disabled = busy || !changed;
    reset.disabled = busy || (!lastSaved && !changed);
  }

  function markChanged() {
    changed = true;
    setButtons();
    report('Modifications à enregistrer dans le brouillon.');
  }

  for (const [title, labels] of groups) {
    const area = section(form, title, !Object.keys(fields).length);
    for (const [field, label] of Object.entries(labels)) {
      const input = node(MUSEUM_FIELDS[field] > 400 ? 'textarea' : 'input');
      input.maxLength = MUSEUM_FIELDS[field];
      input.name = field;
      if (input.tagName === 'TEXTAREA') input.rows = 3;
      fields[field] = input;
      input.addEventListener('input', () => {
        model.locales[activeLanguage] ??= {};
        model.locales[activeLanguage][field] = input.value;
        markChanged();
      });
      area.append(labelInput(label, input));
    }
  }

  for (const [group, title, labels, keys] of [
    ['colors', 'Couleurs de l’audioguide', toneLabels, MUSEUM_TONES],
    ['links', 'Liens officiels', linkLabels, MUSEUM_LINKS],
  ]) {
    const area = section(form, title);
    for (const key of keys) {
      const input = node('input');
      input.name = key;
      input.placeholder = group === 'colors' ? '#245D64' : 'https://';
      if (group === 'links') { input.inputMode = 'url'; input.maxLength = 500; }
      else { input.maxLength = 7; input.spellcheck = false; }
      const wrapper = labelInput(labels[key], input);
      const picker = group === 'colors' ? node('input') : null;
      shared[key] = { group, input, picker };
      input.addEventListener('input', () => {
        model[group][key] = input.value;
        if (picker && /^#[a-f0-9]{6}$/i.test(input.value)) picker.value = input.value;
        markChanged();
      });
      if (picker) {
        picker.type = 'color';
        picker.addEventListener('input', () => {
          input.value = model[group][key] = picker.value;
          markChanged();
        });
        const row = node('div');
        row.className = 'museum-palette-field';
        row.append(wrapper, labelInput('Choisir', picker));
        area.append(row);
      } else area.append(wrapper);
    }
  }

  const imageArea = section(form, 'Logo et photographies');
  imageArea.parentElement.hidden = !canUpload();
  for (const slot of MUSEUM_IMAGES) {
    const item = node('fieldset');
    item.className = 'museum-image-editor';
    item.dataset.museumImage = slot;
    const preview = node('img');
    preview.alt = '';
    preview.hidden = true;
    const description = node('p');
    description.className = 'muted';
    const file = node('input');
    file.type = 'file';
    file.accept = 'image/jpeg,image/png,image/webp';
    const credit = node('input');
    credit.maxLength = 400;
    const attach = node('button', 'Joindre l’image');
    const clear = node('button', 'Effacer la sélection du fichier');
    const remove = node('button', 'Revenir à l’image par défaut');
    attach.type = clear.type = remove.type = 'button';
    clear.hidden = true;
    const buttons = node('div');
    buttons.className = 'form-actions';
    buttons.append(attach, clear, remove);
    item.append(node('legend', imageLabels[slot]), preview, description,
      labelInput('Fichier JPEG, PNG ou WebP · 5 Mio maximum', file), labelInput('Crédit de l’image', credit), buttons);
    imageArea.append(item);
    images[slot] = { preview, description, file, credit, clear, remove };
    file.addEventListener('change', () => { clear.hidden = !file.files.length; });
    clear.addEventListener('click', () => { file.value = credit.value = ''; clear.hidden = true; });
    attach.addEventListener('click', async () => {
      if (busy) return;
      const selected = file.files[0];
      const source = credit.value.trim();
      if (!selected || !source || selected.size > MUSEUM_IMAGE_LIMIT) {
        report('Choisissez une image de 5 Mio maximum et indiquez son crédit.', true);
        return;
      }
      busy = true;
      item.disabled = true;
      setButtons();
      report('Vérification et envoi de l’image…');
      try {
        const uploaded = await upload(selected);
        model.media[slot] = { ...uploaded, kind: 'image', language: null, credit: source };
        renderImage(slot);
        markChanged();
      } catch (error) { report(error.message, true); }
      finally { busy = false; item.disabled = false; setButtons(); }
    });
    remove.addEventListener('click', () => {
      if (busy) return;
      delete model.media[slot];
      renderImage(slot);
      markChanged();
    });
  }

  form.append(actions, status);

  function renderImage(slot) {
    const media = model.media[slot];
    const { preview, description, file, credit, clear, remove } = images[slot];
    preview.hidden = !media || !canUpload();
    if (media && canUpload()) preview.src = '/api/media/' + media.sha256;
    else preview.removeAttribute('src');
    description.textContent = media ? `${media.name} · ${media.credit}` : 'Image par défaut';
    file.value = credit.value = '';
    clear.hidden = true;
    remove.hidden = !media;
  }

  function renderLocale() {
    activeLanguage = language.value;
    for (const [key, input] of Object.entries(fields)) input.value = model.locales[activeLanguage]?.[key] ?? '';
  }

  function load(value) {
    model = { locales: {}, colors: {}, links: {}, media: {}, ...(structuredClone(value) ?? {}) };
    renderLocale();
    for (const [key, { group, input, picker }] of Object.entries(shared)) {
      input.value = model[group][key] ?? '';
      if (picker) picker.value = input.value || '#245D64';
    }
    MUSEUM_IMAGES.forEach(renderImage);
  }

  function refresh(force = false) {
    const value = read();
    const key = value && JSON.stringify(value);
    if (!force && model && key === lastSaved) return;
    lastSaved = key;
    load(value);
    changed = false;
    setButtons();
    report();
  }

  language.addEventListener('change', renderLocale);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (busy || !changed) return;
    if (Object.values(images).some(({ file }) => file.files.length > 0)) {
      report('Joignez l’image sélectionnée ou retirez-la avant d’enregistrer.', true);
      return;
    }
    try {
      save(validateMuseum(model));
      refresh(true);
      report('Paramètres ajoutés aux modifications. Prévisualisez le site pour vérifier le résultat avant publication.');
    } catch (error) { report(error.message, true); }
  });
  reset.addEventListener('click', () => {
    if (!window.confirm('Rétablir les valeurs par défaut de tous les paramètres du musée dans ce brouillon ?')) return;
    load(undefined);
    markChanged();
  });

  return {
    refresh,
    dirty: () => busy || changed || Object.values(images).some(({ file }) => file.files.length > 0),
    saveProblem: () => status.hasAttribute('data-error') ? status.textContent : '',
  };
}
