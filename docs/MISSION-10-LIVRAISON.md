# Mission 10 — Préparation à la livraison TESTv1

## Corrections vérifiées

- Après une restauration, l’ancienne URL MP3 de la station fictive 23 renvoyait `200 text/html` sur TESTv1. Le Worker renvoie désormais `404` sans corps et avec `Cache-Control: no-store` lorsque le repli de la SPA répond HTML sur une URL MP3. Dans Workerd, le correctif couvre `GET`, `GET` avec Range et `HEAD` avec Range. La page `/stop/15` renvoie toujours le HTML et une plage de 64 octets sur FR10 répond `206`.
- Dans l’atelier authentifié, l’empreinte SHA‑256 de la transcription étendait la largeur du document à 487 px pour 305 px disponibles. Le retour à la ligne conserve l’empreinte entière. Chrome 158, avec le HTML et le CSS de l’atelier en local, confirme une largeur de contenu égale à la largeur disponible à 320 et 768 px.

## Vérifications et preuves réutilisées

| Périmètre | Preuve |
|---|---|
| Navigation et lisibilité | Sur TESTv1, le parcours affiche 22 stations à 320 et 768 px, avec texte agrandi et contraste élevé. Le focus rejoint le contenu principal et aucun défilement horizontal n’apparaît sur le parcours. |
| Lecture et reprise | Sur TESTv1, FR10 est mise en pause à 8,49 s. L’accueil propose de reprendre la station à 00:08. Le lecteur repart à 8,49 s et atteint 12,91 s. L’audibilité n’a pas été mesurée pendant ce contrôle. |
| Installation PWA | Les tests existants couvrent la demande d’installation et l’aide iOS avec simulation navigateur. L’installation sur appareil physique reste à vérifier. |
| Pack et lecture hors connexion | La recette B2 couvre le téléchargement et l’intégrité du pack français. La Mission 09‑E a vérifié la lecture et le surlignage hors connexion après rechargement. Les tests ciblés de cette mission couvrent le cache, les plages et le catalogue des 154 pistes. |
| Gestion éditoriale | Le bouton Connexion ouvre l’atelier authentifié. Les commandes de versions et d’alignement de la station 23 ont été inspectées sans modifier le brouillon. Les recettes précédentes couvrent la publication et la restauration. |
| Protection | La route d’alignement en ligne redirige une requête anonyme vers Cloudflare Access. Les tests Worker vérifient le refus sans identité et le rejet d’une écriture depuis une autre origine. La recette précédente couvre la déconnexion et le retour arrière. |

## Contrôles restant avant la livraison

- Effectuer une connexion HTTPS avec un compte extérieur à la liste Cloudflare Access et constater le refus.
- Sur iPhone ou iPad et Android physiques, vérifier l’installation, la réouverture hors connexion, la sortie audio et la navigation avec VoiceOver ou TalkBack.
- Déployer les deux correctifs sur TESTv1 en coordonnant les références GitHub Actions et Worker, puis confirmer l’absence de débordement dans l’atelier déployé et le `404` de l’ancien MP3 sur le site public.
