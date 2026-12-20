# Mission 18-C/D — Point de reprise

Périmètre TESTv1, branche `codex/overnight-audio-highlight`, depuis `231821a`. La version publique de référence reste `0362d5d2`. Les échantillons de recette sont synthétiques et conservés localement, hors dépôt public.

## Avancement

- Commit `1559627` : profils vocaux par station et par langue, empreintes des réglages et du glossaire, variantes de traduction, corrections de prononciation locales, préécoute d’un passage choisi, réutilisation des préécoutes identiques pendant leur durée de validité, conservation du texte prononcé, projection conservatrice des observations acoustiques vers le texte éditorial.
- Normalisation linguistique dans les sept langues. Le dictionnaire de la station prend la priorité sur le glossaire. Les correspondances textuelles sont exprimées en offsets UTF-16 ; toute correspondance incertaine reste à vérifier.
- Commit `f72925e` : moteur Marian FR–EN épinglé (Apache 2.0) pour l’anglais, M2M100 conservé pour les cinq autres langues, corrections contextualisées et contrôle du glossaire ; normalisation de synthèse avec num2words 0.5.14. M2M100 anglais : 48,09 s pour deux textes contre 5,68 s pour Marian sur le même CPU et corpus. Marian DE a été écarté après constat d’une divergence de sens. Les six sorties du moteur final ont été produites localement.
- Supertonic 3 F1/M1 (OpenRAIL-M) conservé après comparaison avec Kokoro et Piper SIWIS. Les résultats mesurés et les 29 extraits synthétiques sont conservés dans le dossier local `mission-18cd` (sous-dossiers `translation`, `voice` et `normalization`).
- Sept MP3 normalisés produits par le chemin Python de production en une exécution locale de 49,68 s. Durées de 7,965 à 9,454 s ; décodage FFmpeg intégral. La qualité perçue et les prononciations doivent encore être écoutées.

## Validations acquises

- 25 tests Node ciblés (studio, alignement, atelier protégé, traitements distants).
- 5 tests de traitements après ajout de la réutilisation de la préécoute.
- 2 tests Chrome isolés (navigation de l’atelier, réglages par station, passage de préécoute, protection des saisies et commandes).
- TypeScript et build Vite/PWA de production réussis, avec sortie dans un dossier externe au dépôt.
- 25 tests Python réussis (9 normalisation, 9 traduction, 7 moteur existant).
- Commit `09dd0ff` : recette isolée sur runner Linux standard, sans accès D1 ni données privées. Les deux jobs translation et synthèse ont réussi dans l’exécution [50689871310](https://github.com/brandonbudia/d-day-omaha-beach-audioguide_TESTv1/actions/runs/50689871310).
- Recette acoustique réelle sur les sept MP3 fictifs. FR 18/18 mots, EN 16/17, l’année 1944 reconnue et horodatée dans les deux langues. DE, IT, NL : une phrase complète proposée ; ES et PL : phrase incomplète, repères à vérifier manuellement. Aucun repère interpolé. Preuve locale `voice/production/projection-summary.json`.
- Avant déploiement, l’atelier authentifié indique 24 stations actives (dont 22 historiques), quatre propositions média, zéro traitement actif et version publique `0362d5d2`. Export local du brouillon de 29 587 octets, SHA-256 `CA0198A452E83D2AC08EEAD8044F3B7BEE742893AC7CD193B7231E5E3A47755B`. Collecte publique désactivée, epoch 0 ; cron `0 4 * * *` vérifié.

## Reprise

Construire le seul Worker administratif à partir du commit final exact et coordonner la référence GitHub Actions. Vérifier à nouveau le brouillon, les traitements, la version publique et la configuration statistique après le déploiement. Conserver les preuves des recettes isolées. Ne publier aucun candidat de recette. Les avis linguistiques et la qualité vocale humaine restent à confirmer à partir des extraits comparatifs.
