# Reprise 09-C et 09-D

- Base reprise `7f37d00`, publication `14f6419`, décodage `1ecdf7a`, branche `codex/overnight-audio-highlight`, dépôt TESTv1. Le dernier commit fonctionnel porte le titre `Connect language and transcript editing to editorial releases`.
- `918e9f2` contient la connexion, le stockage Supabase, l’aperçu privé et le moteur de publication simulé. `7f37d00` sauvegarde les candidats, les contenus par langue, le décodage MP3 et le comparateur d’alignement.
- Contrôles effectués avant la reprise par le propriétaire : TypeScript et 11 tests ciblés réussis, dont deux builds candidats et un décodage synthétique sous Windows. Les 16 tests locaux d’administration de la session précédente avaient aussi réussi.
- P0 raccordé dans `--remote`, publication désactivée dans l’exemple. TypeScript et 22 tests ciblés passent, dont publication A, publication B et restauration A via le serveur avec fournisseurs simulés.
- Le lot `Support independent MP3 decoding on Linux` ajoute FFmpeg. Décodage indépendant Windows réussi sur un MP3 synthétique, 6 tests Linux simulés réussis. L’essai d’un décodage Linux natif reste à faire sur l’hôte cible.
- Atelier raccordé aux formulaires par langue, à la durée MP3 contrôlée côté serveur, à l’édition de passages et à l’import JSON d’observations. Les brouillons et les corrections sont liés au SHA-256 du média. Le build visiteur isolé est passé avec 60 précaches et aucun des motifs d’administration recherchés dans les bundles ou le Service Worker.
- TypeScript, 31 tests ciblés de l’atelier, 108 tests de rendu, transcription et hors connexion, puis la recette Chrome sont passés. FR23 fictive a été créée et traduite, avec MP3 synthétique, repères importés et corrigés, surlignage mot à mot après rechargement hors connexion et restauration locale de A après B. Un premier essai de sauvegarde concurrente avec sondage a reçu HTTP 500. La cause reste à établir en cas de réapparition.
- Prochaine action pour le propriétaire : suivre [l’activation distante](ACTIVATION-DISTANTE.md), vérifier FFmpeg natif sur l’hôte Linux si retenu, puis autoriser une recette TESTv1 réelle. La génération acoustique reste à raccorder au contrat d’import avec un moteur et un extrait autorisés.
- Recette réelle à autoriser séparément. Préserver `dev-dist/sw.js`, `.ua/`, `AGENTS.md` et les quatre documents techniques locaux.

## Connexion depuis l’audioguide

- `b29e1c4` raccorde la connexion et le retour au site public. Le mode démo exige `NODE_ENV=development`, écoute uniquement sur la boucle locale et conserve ses brouillons dans un dossier temporaire séparé. Sous Windows, lancer `DEMONSTRATION-EDITORIALE.cmd`, ouvrir **Connexion** depuis `http://localhost:44208/` et utiliser `admin` pour les deux champs. L’atelier est à `http://127.0.0.1:44209/`. Garder le lanceur ouvert pendant l’essai.
- TypeScript, 16 tests Node ciblés et la recette Chrome avec captures bureau et mobile réussis. Le build visiteurs isolé a produit 60 précaches et les motifs d’API privée recherchés sont absents du bundle et du worker. La sauvegarde de la station fictive durant la recette a réussi.
- Prochaine action distante : appliquer [la procédure d’activation](ACTIVATION-DISTANTE.md) avec Supabase, SMTP, le service HTTPS persistant et les trois origines, puis autoriser le déploiement du bouton public et la recette en ligne.
