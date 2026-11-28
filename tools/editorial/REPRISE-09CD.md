# Reprise 09-C et 09-D

- Base reprise `7f37d00`, lot P0 `14f6419`, branche `codex/overnight-audio-highlight`, dépôt TESTv1.
- `918e9f2` contient la connexion, le stockage Supabase, l’aperçu privé et le moteur de publication simulé. `7f37d00` sauvegarde les candidats, les contenus par langue, le décodage MP3 et le comparateur d’alignement.
- Contrôles effectués avant la reprise par le propriétaire : TypeScript et 11 tests ciblés réussis, dont deux builds candidats et un décodage synthétique sous Windows. Les 16 tests locaux d’administration de la session précédente avaient aussi réussi.
- P0 raccordé dans `--remote`, publication désactivée dans l’exemple. TypeScript et 22 tests ciblés passent, dont publication A, publication B et restauration A via le serveur avec fournisseurs simulés.
- Le lot `Support independent MP3 decoding on Linux` ajoute FFmpeg. Décodage indépendant Windows réussi sur un MP3 synthétique, 6 tests Linux simulés réussis. L’essai d’un décodage Linux natif reste à faire sur l’hôte cible.
- Prochaine action : valider les formulaires de langue et l’import d’observations avec un candidat de station fictive dans Chrome, puis sauvegarder ce lot.
- Recette réelle à autoriser séparément. Préserver `dev-dist/sw.js`, `.ua/`, `AGENTS.md` et les quatre documents techniques locaux.
