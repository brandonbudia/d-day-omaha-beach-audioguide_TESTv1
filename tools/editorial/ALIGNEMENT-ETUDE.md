# Synchroniser une transcription avec la narration

## Décision proposée

Utiliser le texte éditorial comme référence et comparer séparément les mots et bornes observés dans l’audio. Chaque divergence appelle une vérification à l’écoute. Une reconnaissance automatique produit une observation de ce qui a été prononcé. Un alignement forcé reçoit un texte donné et cherche où le situer dans l’audio. Le jugement éditorial tranche les omissions, les ajouts et les reprises avant de produire la synchronisation publiée.

Le prototype de ce lot compare des observations importées. Il peut donc servir à relire les résultats futurs d’un moteur ou les relevés manuels. Il conserve le mot à mot en français et anglais, ainsi que les bornes par phrase en allemand, italien, polonais, néerlandais et espagnol.

## Options évaluées sur documentation

| Approche | Apport | Contraintes à mesurer sur des extraits |
|---|---|---|
| WhisperX | Reconnaissance de la parole puis alignement phonétique des mots reconnus. Peut produire des observations comparables à la référence. Le code est sous licence BSD‑2‑Clause. | Le modèle d’alignement dépend de la langue et possède ses propres conditions. Une date en chiffres ou un mot hors dictionnaire peut rester sans borne. La parole superposée pose aussi problème. [README officiel](https://github.com/m-bain/whisperX/blob/main/README.md) |
| Montreal Forced Aligner | Situe une référence fournie dans l’audio, avec un dictionnaire et un modèle acoustique. Intéressant pour affiner les bornes d’une narration fidèle au texte. Le code est sous licence MIT. | Vérifier la prononciation des noms propres, la présence des mots dans le dictionnaire et le traitement des divergences entre texte et parole. Contrôler séparément les licences des modèles français et anglais. [Dépôt officiel](https://github.com/MontrealCorpusTools/Montreal-Forced-Aligner) · [Processus d’alignement](https://montreal-forced-aligner.readthedocs.io/en/latest/user_guide/workflows/alignment.html) · [Modèle français](https://huggingface.co/MontrealCorpusTools/french_mfa) · [Modèle anglais](https://huggingface.co/MontrealCorpusTools/english_mfa) |
| Reconnaissance horodatée et comparaison de texte | `faster-whisper` peut produire des mots horodatés. `scripts/align-transcript.py` utilise déjà cette famille d’outils avec un modèle local explicitement choisi. La comparaison permet de conserver la référence et de signaler les écarts observés. Le code de `faster-whisper` est sous licence MIT. | Il faut vérifier à l’écoute si un écart provient de la narration ou d’une erreur de reconnaissance. Les bornes héritent des erreurs du moteur. [Dépôt officiel](https://github.com/SYSTRAN/faster-whisper) |
| Alignement forcé par CTC | Candidat pour comparer les bornes d’un passage dont le texte et l’audio concordent. | Sélectionner un modèle couvrant les langues et vérifier sa licence. Le tutoriel TorchAudio indique le retrait en 2.9 des API qu’il présente. Valider l’API d’alignement réellement disponible avant toute intégration. [Tutoriel officiel](https://docs.pytorch.org/audio/2.9.0/tutorials/ctc_forced_alignment_api_tutorial.html) |

L’option à essayer en premier est l’import de mots horodatés suivis d’une comparaison avec la référence. MFA devient un second candidat pour des extraits où l’écoute confirme la concordance. Les deux options peuvent ainsi être comparées sur les mêmes bornes manuelles sans mêler la détection des divergences et la précision des horodatages.

## Fonctionnement du prototype

- `compareAlignment` reçoit le code langue, le SHA-256 et la durée de l’audio, les phrases intactes du texte de référence, puis des observations de même langue et même SHA-256 avec l’identité et la version de leur moteur. Les temps sont facultatifs. Le prototype contrôle leur ordre, leur fin et leurs limites. Il compare les SHA-256 déclarés et ne lit aucun octet audio.
- La comparaison examine toutes les correspondances lexicales optimales. Elle signale les mots omis ou ajoutés lors de la comparaison et marque les répétitions ambiguës. Une observation signalée comme incertaine reste visible et ses bornes restent à vérifier. La ponctuation, les apostrophes et la normalisation Unicode permettent le rapprochement des mots sans réécrire la référence. Une différence d’accent reste apparente.
- Le résultat restitue les phrases, les observations originales, les divergences et les bornes admissibles avec le statut `review-required`. Les repères mot à mot sont réservés aux observations de granularité mot en FR et EN. Les observations par phrase produisent des segments, y compris en FR et EN si le relevé ne comporte que cette granularité. Les repères ambigus ou absents restent vides.
- Un TXT peut fournir les phrases de référence sans bornes. Le contrat structuré du prototype est représentable en JSON, avec un niveau explicite. Un importeur SRT ou WebVTT pourra transmettre les intervalles effectivement présents dans les sous-titres. Le prototype ne comporte pas de parseur pour ces fichiers et ne déduit pas d’horodatage mot à mot d’un début et d’une fin de sous-titre. [Spécification WebVTT](https://www.w3.org/TR/webvtt1/)
- Les deux matrices du calcul sont plafonnées à deux millions de cellules chacune, soit 8 000 000 octets au total pour ces matrices. Un document dépassant ce plafond doit être découpé en passages délimités d’après une source vérifiable. La mesure de la taille des matrices exclut les chaînes, les objets et la mémoire du processus.

## Expérimentation exécutée

Commande `node --import tsx --test tests/editorial-alignment.test.ts`. Cinq tests réussis. Chaque jeu fournit du texte et des observations horodatées synthétiques. L’inspection des modules Python a trouvé `torch` et `torchaudio`, sans `whisperx`, `faster_whisper` ou `montreal_forced_aligner` dans cet interpréteur. Aucun moteur ni modèle acoustique n’a été exécuté. Aucun audio ou alignement historique n’a été lu ou modifié.

| Jeu d’essai | Résultat observé | Matrices | Temps du comparateur sur une exécution |
|---|---|---:|---:|
| FR avec apostrophe, accent Unicode décomposé, ponctuation, date, omission et ajout | 5 unités horodatées sur 7 (71,4 %), 1 omission, 1 ajout, 1 observation incertaine sans borne proposée. Écart absolu moyen et maximum de 50 ms sur 10 bornes, valeur introduite dans le jeu d’essai. | 256 octets | 9,498 ms |
| EN avec une phrase répétée et une seule occurrence observée | 2 unités horodatées sur 8 (25 %), 6 unités ambiguës sans borne proposée. | 216 octets | 0,575 ms |
| Observations vides, accent absent, sous-titres et import invalide | Aucun repère créé à partir d’un jeu vide ou d’un mot de graphie différente. Deux phrases allemandes retrouvent leurs bornes. Un sous-titre anglais reste au niveau de son intervalle. Les conflits d’identité, de granularité, de bornes et de dimension sont rejetés. | — | — |

Les temps du tableau portent sur la validation et la comparaison par le programme, lors d’une mesure unique. Les 50 ms vérifient le calcul et la restitution d’un décalage connu. La précision acoustique, la consommation totale du moteur, son temps d’exécution et le temps de correction humaine restent à mesurer sur audio.

## Essai audio à préparer avant intégration

1. Sur des extraits explicitement autorisés en FR et EN, établir des bornes manuelles indépendantes. Inclure un nom propre, une date ou un sigle, une pause, une répétition et un écart réel par rapport au texte. Documenter l’incertitude des bornes difficiles.
2. Pour chaque moteur effectivement disponible, noter versions, modèle et licence, matériel, paramètres, temps de traitement et mémoire. Comparer la couverture, les absences ou ajouts, les mots ambigus, les écarts absolus moyens et maximaux par rapport aux bornes manuelles, puis le temps de correction à l’écoute. Rapporter aussi les pistes ou passages rejetés.
3. L’atelier accepte désormais les sorties importées dans le format `AlignmentInput.observations`. La comparaison vérifie le SHA-256 et laisse les propositions en attente de relecture. Les transcriptions révisées peuvent entrer dans un candidat après contrôle du minutage contre le catalogue final.
4. Pour intégrer un moteur, conserver le traitement hors des requêtes HTTP dans un worker privé. Le script `scripts/align-transcript.py` accepte un MP3, son SHA-256, une langue, des segments de référence déjà bornés et un instantané local de modèle. Il dépend de `faster-whisper`, charge les ressources en mode local et écrit dans un dossier de sortie hors du dépôt. Préparer une tâche durable avec référence du texte, SHA-256, version du moteur et du modèle. L’adaptateur doit convertir les mots réellement observés et leurs bornes en JSON du comparateur, sans déduire de bornes pour les segments qui n’en ont pas. Une preuve acoustique sur extrait autorisé et une revue humaine restent nécessaires avant d’ouvrir la génération automatique au personnel.

## Mission 09-E sur TESTv1

Dans l’atelier, ouvrir une station, choisir la langue, joindre un MP3 et enregistrer le brouillon. Dans « Langues et transcriptions », ouvrir « Examiner des observations horodatées ». Saisir un passage par ligne ou importer un TXT, puis choisir « Générer la synchronisation ». La proposition enregistrée dans D1 est retrouvée après rechargement. « Utiliser les temps proposés dans le brouillon » remplit l’éditeur. Les bornes restent modifiables. La compilation du candidat ne prend le nouveau texte qu’après enregistrement au statut « Relu à l’écoute ». Une transcription déjà validée reste disponible pour la même empreinte audio pendant la révision.

Le runner Linux standard utilise Faster-Whisper 1.2.1, le modèle multilingue `small` épinglé à `536b0662742c02347bc0e980a01041f333bce120` et deux threads CPU. Les poids font 483 546 902 octets. L’analyse se fait sans service d’inférence externe après téléchargement des poids, dans le stockage temporaire du runner. Le workflow reçoit un identifiant de tâche et s’authentifie par OIDC. Le résultat est privé dans D1 et porte les empreintes exactes du MP3 et du texte. Le lot accepte un MP3 de trois minutes et 12 Mio maximum. Les observations incertaines ou ambiguës n’obtiennent pas de borne. En allemand, italien, polonais, néerlandais et espagnol, une borne de phrase exige une suite complète, contiguë et sûre de mots observés.

### Mesures et recette

| Contrôle | Résultat observé |
|---|---|
| Français, 3,82 s | Cinq mots reconnus sur cinq. Écart absolu moyen de 140 ms, maximum de 330 ms sur dix bornes mesurées indépendamment sur le MP3. Le calcul sur le runner a pris 2,179 s, avec un pic de 753 072 Kio. L’exécution GitHub `48223257569` a duré 1 min 53 s, préparation comprise. |
| Anglais, 3,75 s | Quatre mots reconnus sur cinq sur l’extrait fictif. Sur les quatre mots reconnus, l’écart moyen était de 268 ms et le maximum de 410 ms avant filtrage. L’exécution `48423129617`, lancée depuis l’atelier, a livré trois repères sur cinq. L’éditeur signale `the` comme omis, `museum` comme temps non confirmé et `they` comme ajout observé. La proposition anglaise reste privée pour relecture. |
| Cinq langues à la phrase | Contrôle du comparateur avec deux phrases en allemand, italien, polonais, néerlandais et espagnol. Dans chaque cas, deux intervalles de phrase et aucun repère mot à mot. |
| Reprise et relecture | La proposition française du run d’origine a été retrouvée dans un nouvel onglet. Les cinq bornes ont été corrigées, validées après écoute confirmée par le propriétaire, puis retrouvées dans le brouillon après rechargement. |
| Publication | L’exécution `48422262631` a compilé la version `0be76c3b`. Les cinq mots s’affichaient dans l’aperçu privé, puis Chrome les a surlignés dans l’ordre sur l’origine publique et après coupure réseau vérifiée et rechargement. Hors connexion, Workbox a répondu `206` et le MP3 en cache de 31 437 octets avait le SHA-256 du brouillon. |
| Restauration | L’atelier a réactivé `4c80f5e0`. Le parcours public présente de nouveau exactement les stations 01 à 22. |

Les mesures portent sur deux courts extraits synthétiques fictifs. L’anglais montre que les propositions peuvent demander une correction manuelle même lorsque la plupart des mots sont reconnus. Aucune piste historique n’a été utilisée pour cette recette.
