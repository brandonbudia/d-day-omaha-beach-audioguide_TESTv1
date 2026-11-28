# Configurer l’atelier éditorial distant de TESTv1

Le serveur sait gérer les connexions par code e-mail, les brouillons partagés, les médias privés, les versions préparées et l’aperçu privé. Le démarrage `--remote` configure ces fonctions. La publication publique exige en plus un processus de préparation des déploiements et un processus de traitement des demandes. Les tests des échanges avec les fournisseurs ont utilisé des simulations. L’envoi du premier code, l’envoi au stockage privé et le déploiement restent à vérifier sur un environnement approuvé.

## 1. Réserver les trois origines

- Garder l’adresse publique de la PWA et de son Service Worker. Réserver deux noms d’hôte HTTPS séparés pour l’atelier et l’aperçu, par exemple `atelier.example.org` et `apercu.example.org`.
- Terminer TLS sur un proxy inverse pour ces deux hôtes. Les transmettre au processus Node sur `http://127.0.0.1:44209` en conservant les en-têtes `Host` et `Origin`. Seul le proxy doit être joignable depuis l’extérieur. Appliquer les contrôles d’accès et la limitation de débit du proxy sans mettre en cache les pages ni l’API privée. Masquer les cookies, les corps de requêtes et les paramètres d’URL signés dans les journaux.
- Prévoir un hôte Node avec une version compatible Vite, par exemple Node 22.12 ou ultérieure, les dépendances du dépôt et un dossier privé persistant dédié. Le processus de service doit être seul à pouvoir modifier ce dossier. Il contient notamment les versions préparées et leurs fichiers.

## 2. Créer l’espace privé dans Supabase

1. Créer ou sélectionner le projet Supabase approuvé pour TESTv1. Dans son éditeur SQL, appliquer la migration [supabase-001.sql](supabase-001.sql). Elle prépare les tables des espaces, membres, brouillons et historiques, les enregistrements médias et l’état de publication. Elle crée le bucket privé `dday-editorial-private` et réserve les tables et fonctions éditoriales au rôle de service.
2. Installer un transport SMTP et un expéditeur vérifié. Dans les modèles d’authentification, afficher `{{ .Token }}` dans le message de connexion par code. Vérifier le modèle envoyé effectivement avant d’inviter l’équipe. Le SMTP fourni par défaut a des restrictions de destinataires et de débit. [Configuration SMTP](https://supabase.com/docs/guides/auth/auth-smtp) · [Modèles des e-mails](https://supabase.com/docs/guides/auth/auth-email-templates)
3. Créer le premier compte dans Supabase Auth et vérifier son adresse. Le portail demande les codes avec `create_user: false`. Copier l’identifiant UUID du compte confirmé et créer l’espace puis son premier membre.

```sql
insert into public.dday_editorial_workspaces (id) values ('museum-testv1');

insert into public.dday_editorial_members (workspace, subject, role)
values ('museum-testv1', '<uuid-du-compte-confirme>'::uuid, 'administrator');
```

Attribuer `editor` aux personnes qui préparent les brouillons et `administrator` aux seules personnes qui peuvent approuver une activation après configuration du moteur. Le même identifiant d’espace doit être utilisé dans la configuration du serveur. Pour un accès temporaire, renseigner `expires_at`. En cas de départ, renseigner `revoked_at`, révoquer la session dans le fournisseur et vérifier le refus d’accès. Le code e-mail constitue un seul facteur d’authentification.

## 3. Configurer et démarrer le serveur

Copier [l’exemple de configuration](.env.editorial.example) dans un fichier privé hors du dépôt, ou saisir les mêmes variables dans le gestionnaire de secrets de l’hôte. Renseigner l’URL Supabase, la clé publiable et la clé secrète de service dans leurs variables respectives. Réserver la clé secrète au serveur. Renseigner les origines HTTPS exactes sans chemin ni barre finale. Définir `DDAY_EDITORIAL_PREVIEW_ORIGIN` pour activer l’aperçu séparé et `DDAY_EDITORIAL_VISITOR_ORIGIN` pour permettre le retour à l’audioguide depuis la page Connexion et à la déconnexion. Le fichier privé et les clés restent hors des archives de code, des journaux et des échanges de support.

Depuis la racine de TESTv1, lancer le processus avec le chemin absolu du dossier dédié. Avec les variables déjà injectées par l’hébergeur, retirer l’option `--env-file` de la commande.

```powershell
node --env-file="<fichier-prive-hors-du-depot>" --import tsx tools/editorial/serve.ts --remote "<dossier-dedie>"
```

Ouvrir `/connexion` sur l’origine de l’atelier. Vérifier la réception du code, le rejet d’un code incorrect ou expiré et la connexion des deux rôles. Tester ensuite avec deux sessions autorisées qu’un brouillon périmé déclenche un conflit au lieu d’écraser une édition plus récente. `GET /api/studio` donne l’état de l’espace et de la session, et `PUT /api/draft` exige la révision du brouillon. Le serveur détermine l’espace avant d’accéder aux données.

Régler l’hébergeur pour démarrer et redémarrer automatiquement le service `--remote` avec le dossier persistant. Une fois la connexion à l’origine HTTPS vérifiée, activer `VITE_EDITORIAL_AUTH_READY=true` et `VITE_EDITORIAL_SIGN_IN_URL=https://<hote-de-l-atelier>/connexion` dans les paramètres de build du site public. Après une publication autorisée, tester **Connexion**, le code e-mail, la sauvegarde du brouillon, puis **Se déconnecter** et le retour à l’origine publique. Le site reste accessible aux visiteurs sans authentification.

Pour les médias, `/api/media/upload` délivre une autorisation d’envoi temporaire vers un emplacement privé. Après l’envoi, `/api/media/finish` relit le fichier, vérifie sa taille, son type et son SHA-256, puis enregistre une référence adressée par empreinte. La préparation d’un candidat par `/api/prepare` vérifie des conditions supplémentaires, dont la durée des MP3. Tester un petit fichier autorisé et vérifier qu’un autre espace ou un membre révoqué ne peut pas y accéder.

L’aperçu utilise son propre cookie HTTPS et un lien d’accès à usage unique, avec une session de quinze minutes au maximum. Le processus conserve les autorisations d’aperçu en mémoire. Après redémarrage, générer un nouveau lien. Pour la première recette, utiliser une seule instance du service. Vérifier qu’une navigation anonyme échoue et que l’aperçu n’installe aucun Service Worker. La PWA publique conserve son origine et ses caches habituels.

## 4. Préparer la publication publique

1. Dans le SQL Editor Supabase du projet dédié, appliquer `supabase-002.sql` après `supabase-001.sql`. Le worker revérifie le rôle administrateur et la révocation avant le déploiement intermédiaire et avant l’affectation du domaine.
2. Dans Vercel, préparer un projet statique TESTv1 dédié, sans dépôt Git lié, avec préréglage Other et commandes et répertoires personnalisés désactivés. Faire initialiser la production avec un artefact visiteurs déjà autorisé avant de confier des candidats privés à l’atelier. Régler Vercel Authentication sur Standard Protection pour protéger les URL de déploiement générées tout en laissant le domaine public autorisé accessible. Ajouter le domaine au projet, confirmer son DNS, puis créer le secret Protection Bypass for Automation pour les contrôles du serveur. Le jeton Vercel doit pouvoir envoyer des fichiers, créer et lire les déploiements, lire le projet et le domaine et gérer son alias, dans une équipe dédiée qui limite la portée effective du jeton. Conserver les deux secrets dans le coffre du service Node. [Protection des déploiements](https://vercel.com/docs/deployment-protection) · [Téléversement de fichiers](https://vercel.com/docs/rest-api/deployments/upload-deployment-files)
3. Renseigner les variables `DDAY_VERCEL_*` de l’exemple, puis activer `DDAY_EDITORIAL_PUBLICATION_ENABLED=true` uniquement pour un essai autorisé. Si l’alias dessert déjà une version initiale sans marqueur, relever via Vercel son identifiant exact dans `DDAY_VERCEL_BASELINE_DEPLOYMENT_ID`. Cette valeur protège l’amorçage. Pour rendre cette version restaurable depuis l’atelier, la publier d’abord comme version A vérifiée. Retirer ensuite la référence d’amorçage après réussite de la recette.
4. Configurer le service Node `--remote` en démarrage automatique sur une seule instance avec volume persistant. Le serveur traite en arrière-plan les demandes Supabase. À partir d’un candidat approuvé, il atteste le manifeste, crée un déploiement d’aperçu, vérifie le refus d’accès anonyme, compare le marqueur `/dday-release.json` et les fichiers essentiels, puis affecte le domaine. Il compare ensuite l’alias, l’identité du déploiement et le marqueur effectivement servi. Conserver le dossier de versions et `vercel-intents/`. Maintenir un seul gestionnaire du domaine. [Création d’un déploiement](https://vercel.com/docs/rest-api/deployments/create-a-new-deployment) · [Affectation d’un alias](https://vercel.com/docs/rest-api/aliases/assign-an-alias)
5. Faire la recette dans le navigateur avec un compte éditeur et un administrateur. Enchaîner brouillon, aperçu privé, publication A, publication B, restauration A. Le personnel utilise l’atelier pour ces actions. En cas de réponse d’activation ambiguë, laisser le serveur vérifier l’alias sans répéter l’écriture. Si la confirmation persiste, le propriétaire inspecte les deux preuves avec Vercel avant toute reprise. Vérifier ensuite l’ancien media dans un navigateur conservant sa version précédente. Les médias d’une version plus récente peuvent demander une vérification supplémentaire après retour vers un artefact plus ancien.

Sur Linux, fournir FFmpeg depuis l’hôte (`/usr/bin/ffmpeg` par défaut ou chemin absolu `DDAY_EDITORIAL_FFMPEG_PATH`). Tester un MP3 autorisé sur cet hôte avant la recette publique. Sur Windows, le serveur garde Windows Media Foundation.

### Hébergement et coûts à vérifier

- Supabase annonce 1 Go de stockage de fichiers dans l’offre Free et une mise en pause des projets Free après une semaine d’inactivité. L’offre Pro affichée commence à 25 USD par mois et annonce sept jours de sauvegardes quotidiennes. Vérifier le coût du stockage, des transferts, de l’hôte Node, du SMTP et de la conservation des versions selon l’usage prévu. [Tarifs Supabase](https://supabase.com/pricing)
- Vercel réserve Hobby à un usage personnel non commercial. Sa limite d’entrée et de sortie par défaut pour les Functions est de 4,5 MB. La hausse documentée à 20 MiB est une bêta sous conditions de forfait et d’exécution. L’atelier accepte des MP3 jusqu’à 30 Mio et utilise une URL signée pour les envoyer directement au stockage privé. Vérifier aussi les limites d’envoi des sources selon la méthode de déploiement choisie. La configuration du dépôt ne prouve ni le forfait actif ni les droits de publication. [Offre Hobby](https://vercel.com/docs/plans/hobby) · [Limite des Functions](https://vercel.com/docs/functions/limitations#request-body-size) · [Limites d’envoi des sources](https://vercel.com/docs/limits#static-file-uploads)

## 5. Sauvegarder et vérifier la reprise

- Sauvegarder la base, les comptes et les appartenances, les brouillons et leur historique, les références médias, les demandes de publication et l’identifiant de la version active. Vérifier la rétention proposée par le forfait. Les sauvegardes de base Supabase contiennent les métadonnées Storage. Copier séparément les objets du bucket privé vers un stockage protégé et vérifier leurs empreintes. [Sauvegardes Supabase](https://supabase.com/docs/guides/platform/backups)
- Sauvegarder le dossier persistant de l’atelier et les artefacts attestés des versions publiées, avec le manifeste de fichiers et les médias historiques encore référencés. Relever les références du code et du fichier de verrouillage des dépendances. Coordonner les copies pendant une période sans publication ni envoi en cours.
- Conserver séparément les paramètres TLS, SMTP, Supabase et Vercel dans le gestionnaire de secrets autorisé. Prévoir la rotation des clés et le rétablissement des droits d’administration. Tester la restauration dans un environnement TESTv1 isolé. Vérifier les connexions, les derniers brouillons, un média par empreinte, l’ouverture d’une ancienne version et l’alias actif avant de réautoriser le processus de publication. [Restauration Supabase](https://supabase.com/docs/guides/self-hosting/restore-from-platform)
