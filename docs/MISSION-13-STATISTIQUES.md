# Statistiques de l’audioguide TESTv1

## Lecture des chiffres

**Statistiques** se trouve dans l’atelier protégé par Cloudflare Access. Une session enregistrée commence après consentement et reprend le même compteur après une fermeture ou un changement d’onglet s’il y a moins de trente minutes d’inactivité. Elle est classée selon la connexion au démarrage. La langue correspond au choix dans l’application.

Une lecture commence au premier intervalle réellement joué. Une pause ou une reprise conserve cette lecture. La complétion demande une fin native, au moins 90 % des positions entendues durant la lecture et l’écoute de la fin de piste. Le taux rattache la complétion à la date et à la connexion du début de lecture. Le compteur de complétions indique le moment de la fin. La durée moyenne rapporte le temps mesuré dans le filtre aux lectures commencées dans ce filtre. Une lecture à cheval sur deux périodes peut donc contribuer du temps à l’une et un début à l’autre.

Le temps publié correspond aux secondes effectivement jouées, indépendamment de la vitesse, avec une séparation aux changements de connexion observés et aux bornes de jour à Paris. Les interruptions de mesure longues restent exclues. Une réponse réseau récente sert d’indice pour « En ligne », une perte signalée par le navigateur pour « Hors connexion ». L’absence d’indice donne « Indéterminé », inclus dans le total. La date de l’action reste celle du jour local du musée. Une réception après un changement de jour ou avec au moins trente minutes de retard est classée différée.

Un téléchargement est compté une fois le pack vérifié, si au moins un fichier a dû être téléchargé. Les chiffres couvrent les usages enregistrés et reçus avec consentement. Un appareil qui reste hors réseau, la suppression des données et la perte d’une transaction locale peuvent laisser des usages manquants.

## Confidentialité et capacité

La collecte est désactivée à la création de la base. Son activation exige une configuration de confidentialité validée côté serveur et une action dans l’atelier. L’accord facultatif est explicite et sa mémorisation expire après 180 jours. Le refus et le retrait laissent toutes les fonctions de visite disponibles. Le retrait enlève la file non envoyée et interrompt les envois locaux encore annulables. Les agrégats déjà reçus suivent la rétention choisie. Le musée doit valider son information de confidentialité avant toute activation. [Recommandations de la CNIL](https://www.cnil.fr/fr/mesurer-la-frequentation-de-vos-sites-web-et-de-vos-applications)

Le navigateur conserve au plus 600 lignes et écarte les actions de plus de sept jours à la reprise ou à la synchronisation. Les identifiants aléatoires sont propres à chaque événement. Aucune adresse IP, identité, localisation ni empreinte du navigateur n’entre dans les tables. Les reçus de déduplication et les agrégats journaliers sont séparés. Les agrégats sont conservés 30, 90 ou 365 jours. Une purge quotidienne libère les lignes expirées, y compris si la collecte est désactivée. Le rapprochement entre navigation et fréquentation physique reste impossible avec ces données.

Un exemple local de 28 événements représente environ 4,13 kB par visite sur le réseau. La fréquence réelle dépend des stations, des lectures et des changements réseau. Le plafond de 6 000 réceptions par jour s’applique à la date de réception UTC et réserve de la capacité au reste de TESTv1.

| Sessions par jour | Demande indicative | Corps JSON avant plafond | Envoi par lots pleins |
|---:|---:|---:|---:|
| 100 | 2 800 événements | 0,41 Mo | au moins 88 requêtes |
| 500 | 14 000 événements | 2,06 Mo | au moins 438 requêtes |
| 1 000 | 28 000 événements | 4,13 Mo | au moins 875 requêtes |
| 5 000 | 140 000 événements | 20,65 Mo | au moins 4 375 requêtes |

Un lot accepte au maximum 32 événements. Les journées proches de la saturation reportent les envois selon la durée locale autorisée. Avec la limite d’admission, le majorant retenu est de 48 000 écritures journalières pour l’ingestion et d’environ 31 000 pour la purge dans le cas haut. Le stockage est plafonné à 50 000 reçus et 100 000 agrégats. D1 Free inclut actuellement 100 000 lignes écrites et 5 millions lues par jour, avec 5 Go de stockage partagé. Workers Free inclut 100 000 invocations par jour. Ces plafonds sont partagés au niveau du compte. Des appels publics abusifs peuvent encore consommer des invocations, et les chiffres reçus restent déclaratifs. [D1 Free](https://developers.cloudflare.com/d1/platform/pricing/) · [Workers Free](https://developers.cloudflare.com/workers/platform/pricing/)

## Déploiement TESTv1 après autorisation

1. Relever les versions de l’atelier et du site public, la référence GitHub et la capacité D1 Free disponible. Créer une base D1 Free isolée au nom `dday-testv1-statistics` et appliquer [la migration 0001](../tools/editorial/d1-statistics/0001_statistics.sql) sur cette base uniquement. Confirmer l’état désactivé.
2. Construire le Worker administratif avec les liaisons existantes, `DDAY_TESTV1_STATISTICS_D1_ID` et la référence exacte du commit autorisé. Laisser `DDAY_TESTV1_STATISTICS_PRIVACY_APPROVED` absent. Coordonner la référence GitHub Actions et le Worker. Programmer le nettoyage quotidien à 04 h 00 UTC. [Cron Triggers Cloudflare](https://developers.cloudflare.com/workers/configuration/cron-triggers/)
3. Vérifier le tableau de bord protégé, le verrou d’activation et l’absence de collecte. Le prochain candidat embarque la liaison de service vers le seul point d’entrée de collecte. Son aperçu privé reste exclu des mesures. Prévisualiser le candidat, puis confirmer la version publiée et sa version de restauration. [Liaisons de service Cloudflare](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/http/)
4. Depuis **Paramètres du musée**, rédiger et publier la notice de confidentialité dans les sept langues. Dans **Statistiques**, choisir la durée de conservation, renseigner le responsable, le contact et l’adresse HTTPS de la notice publiée, puis confirmer les quatre vérifications humaines. La validation est conservée dans D1 et n’active pas la collecte. Activer ensuite explicitement la collecte dans les paramètres de statistiques. Retirer la validation arrête la collecte ; une durée différente exige une nouvelle validation. La collecte requiert toujours l’accord du visiteur. La migration 0002 est additive et peut être initialisée par la route administrative authentifiée si la table est absente.

Pour interrompre les mesures, désactiver la collecte dans l’atelier. Pour revenir à un site sans cette fonctionnalité, restaurer sa version publique précédente. Garder la base dédiée et sa tâche de purge pour les données déjà reçues. La restauration publique ne remplace jamais le brouillon partagé.
