const emailForm = document.getElementById('email-form');
const codeForm = document.getElementById('code-form');
const email = document.getElementById('email');
const code = document.getElementById('code');
const status = document.getElementById('connection-status');
const demoForm = document.getElementById('demo-form');
const demoUser = document.getElementById('demo-user');
const demoPassword = document.getElementById('demo-password');
const passwordToggle = document.getElementById('password-toggle');
let submittedEmail;

async function submit(path, body) {
  const response = await fetch(`/api/session/${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const message = await response.json();
  if (!response.ok) throw new Error(message.error);
}

function run(form, pending, action) {
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = form.querySelector('[type=submit]');
    if (button.disabled) return;
    button.disabled = true;
    form.setAttribute('aria-busy', 'true');
    status.removeAttribute('data-error');
    status.textContent = pending;
    try { await action(); }
    catch (error) { showError(error); }
    finally { button.disabled = false; form.removeAttribute('aria-busy'); }
  });
}

function showError(error) {
  status.dataset.error = '';
  status.textContent = error instanceof TypeError ? 'La connexion est momentanément indisponible.' : error.message;
}

run(demoForm, 'Vérification des identifiants…', async () => {
  await submit('demo', { username: demoUser.value, password: demoPassword.value });
  demoPassword.value = '';
  window.location.replace('/');
});

passwordToggle.addEventListener('click', () => {
  const hidden = demoPassword.type === 'password';
  demoPassword.type = hidden ? 'text' : 'password';
  passwordToggle.textContent = hidden ? 'Masquer le mot de passe' : 'Afficher le mot de passe';
});

run(emailForm, 'Demande de code en cours…', async () => {
  submittedEmail = email.value.trim();
  await submit('code', { email: submittedEmail });
  status.textContent = 'Si votre adresse dispose d’un accès, vous recevrez un code. Vérifiez vos e-mails.';
  emailForm.hidden = true;
  codeForm.hidden = false;
  code.focus();
});

run(codeForm, 'Vérification du code…', async () => {
  await submit('verify', { email: submittedEmail, code: code.value });
  window.location.replace('/');
});

document.getElementById('change-email').addEventListener('click', () => {
  code.value = '';
  codeForm.hidden = true;
  emailForm.hidden = false;
  status.textContent = 'Saisissez l’adresse associée à votre accès.';
  email.focus();
});

document.getElementById('resend-code').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  button.disabled = true;
  status.removeAttribute('data-error');
  status.textContent = 'Demande de code en cours…';
  try {
    await submit('code', { email: submittedEmail });
    code.value = '';
    status.textContent = 'Si votre adresse dispose d’un accès, vérifiez vos e-mails pour obtenir le nouveau code.';
    code.focus();
  } catch (error) { showError(error); }
  finally { button.disabled = false; }
});

try {
  const response = await fetch('/api/session/context');
  if (!response.ok) throw new Error('La connexion est momentanément indisponible.');
  const { mode, visitorUrl } = await response.json();
  if (mode !== 'email' && mode !== 'demo') throw new Error('L’accès à l’atelier est indisponible.');
  const demo = mode === 'demo';
  demoForm.hidden = !demo;
  emailForm.hidden = demo;
  document.getElementById('connection-demo').hidden = !demo;
  status.textContent = demo ? 'Connectez-vous pour accéder aux brouillons de cette démonstration.' : 'Utilisez votre adresse autorisée pour l’atelier.';
  if (visitorUrl) {
    const back = document.getElementById('connection-return');
    back.href = visitorUrl;
    back.hidden = false;
  }
} catch (error) { showError(error); }
