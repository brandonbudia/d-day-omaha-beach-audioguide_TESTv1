# Mission 18-C/D — Point de reprise

Périmètre TESTv1, branche `codex/overnight-audio-highlight`, depuis `231821a`. La version publique de référence reste `0362d5d2`. Les échantillons de recette sont synthétiques et conservés localement, hors dépôt public.

## Avancement

- Commit `1559627` : profils vocaux par station et par langue, empreintes des réglages et du glossaire, variantes de traduction, corrections de prononciation locales, préécoute d’un passage choisi, réutilisation des préécoutes identiques pendant leur durée de validité, conservation du texte prononcé, projection conservatrice des observations acoustiques vers le texte éditorial.
- Normalisation linguistique dans les sept langues. Le dictionnaire de la station prend la priorité sur le glossaire. Les correspondances textuelles sont exprimées en offsets UTF-16 ; toute correspondance incertaine reste à vérifier.
- Comparaison de traduction ciblée M2M100/Marian et comparaison vocale Supertonic/Kokoro/Piper engagées avec corpus fictifs. Les résultats mesurés sont conservés dans le dossier local `mission-18cd` (sous-dossiers `translation`, `voice` et `normalization`).
- Sept MP3 normalisés produits par le chemin Python de production en une exécution locale de 49,68 s. Durées de 7,965 à 9,454 s ; décodage FFmpeg intégral. La qualité perçue et les prononciations doivent encore être écoutées.

## Validations acquises

- 25 tests Node ciblés (studio, alignement, atelier protégé, traitements distants).
- 5 tests de traitements après ajout de la réutilisation de la préécoute.
- 2 tests Chrome isolés (navigation de l’atelier, réglages par station, passage de préécoute, protection des saisies et commandes).
- TypeScript et build Vite/PWA de production réussis, avec sortie dans un dossier externe au dépôt.
- 9 tests Python de normalisation réussis. Les comparaisons de traduction et de voix doivent être consolidées avec les derniers résultats avant la validation finale.

## Reprise

Terminer la comparaison des alternatives, confirmer le choix de moteur par langue et les licences, tester le runner complet avec les dépendances épinglées, sécuriser la taille des résultats, committer le lot Python/runner puis construire le seul Worker administratif à partir du commit exact. Vérifier la révision du brouillon, les traitements actifs, la version publique et l’état des statistiques avant et après le déploiement. Conserver les preuves des recettes isolées. Ne publier aucun candidat de recette.
