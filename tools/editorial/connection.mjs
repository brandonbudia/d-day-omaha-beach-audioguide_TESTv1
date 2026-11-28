const emailForm = document.getElementById('email-form');
const codeForm = document.getElementById('code-form');
const email = document.getElementById('email');
const code = document.getElementById('code');
const status = document.getElementById('connection-status');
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
    status.textContent = pending;
    try { await action(); }
    catch (error) { status.textContent = error.message; }
    finally { button.disabled = false; }
  });
}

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
