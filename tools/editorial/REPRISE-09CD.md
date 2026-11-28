# Reprise 09-C et 09-D

- Base reprise `7f37d00`, branche `codex/overnight-audio-highlight`, dépôt TESTv1. Le commit `Connect the durable TESTv1 publication pipeline` marque le lot P0 suivant.
- `918e9f2` contient la connexion, le stockage Supabase, l’aperçu privé et le moteur de publication simulé. `7f37d00` sauvegarde les candidats, les contenus par langue, le décodage MP3 et le comparateur d’alignement.
- Contrôles effectués avant la reprise par le propriétaire : TypeScript et 11 tests ciblés réussis, dont deux builds candidats et un décodage synthétique sous Windows. Les 16 tests locaux d’administration de la session précédente avaient aussi réussi.
- P0 raccordé dans `--remote`, publication désactivée dans l’exemple. TypeScript et 22 tests ciblés passent, dont publication A, publication B et restauration A via le serveur avec fournisseurs simulés.
- Prochaine action : connecter l’édition des langues, la transcription et l’import d’observations à l’atelier, puis vérifier un candidat de station fictive dans le navigateur.
- Recette réelle à autoriser séparément. Préserver `dev-dist/sw.js`, `.ua/`, `AGENTS.md` et les quatre documents techniques locaux.
