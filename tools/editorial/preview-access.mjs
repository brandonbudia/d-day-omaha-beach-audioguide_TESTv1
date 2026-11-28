const grant = location.hash.slice(1);
history.replaceState(null, '', '/apercu');
try {
  if (!/^[a-f0-9]{64}$/.test(grant)) throw new Error();
  const response = await fetch('/api/preview/redeem', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: grant });
  if (!response.ok) throw new Error();
  location.replace('/');
} catch {
  document.getElementById('preview-status').textContent = 'L’accès à cet aperçu a expiré. Ouvrez un nouveau lien depuis l’atelier.';
}
