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

Copier [l’exemple de configuration](.env.editorial.example) dans un fichier privé hors du dépôt, ou saisir les mêmes variables dans le gestionnaire de secrets de l’hôte. Renseigner l’URL Supabase, la clé publiable et la clé secrète de service dans leurs variables respectives. Réserver la clé secrète au serveur. Renseigner les origines HTTPS exactes sans chemin ni barre finale. Définir `DDAY_EDITORIAL_PREVIEW_ORIGIN` pour activer l’aperçu séparé. Le fichier privé et les clés restent hors des archives de code, des journaux et des échanges de support.

Depuis la racine de TESTv1, lancer le processus avec le chemin absolu du dossier dédié. Avec les variables déjà injectées par l’hébergeur, retirer l’option `--env-file` de la commande.

```powershell
node --env-file="<fichier-prive-hors-du-depot>" --import tsx tools/editorial/serve.ts --remote "<dossier-dedie>"
```

Ouvrir `/connexion` sur l’origine de l’atelier. Vérifier la réception du code, le rejet d’un code incorrect ou expiré et la connexion des deux rôles. Tester ensuite avec deux sessions autorisées qu’un brouillon périmé déclenche un conflit au lieu d’écraser une édition plus récente. `GET /api/studio` donne l’état de l’espace et de la session, et `PUT /api/draft` exige la révision du brouillon. Le serveur détermine l’espace avant d’accéder aux données.

Pour les médias, `/api/media/upload` délivre une autorisation d’envoi temporaire vers un emplacement privé. Après l’envoi, `/api/media/finish` relit le fichier, vérifie sa taille, son type et son SHA-256, puis enregistre une référence adressée par empreinte. La préparation d’un candidat par `/api/prepare` vérifie des conditions supplémentaires, dont la durée des MP3. Tester un petit fichier autorisé et vérifier qu’un autre espace ou un membre révoqué ne peut pas y accéder.

L’aperçu utilise son propre cookie HTTPS et un lien d’accès à usage unique, avec une session de quinze minutes au maximum. Le processus conserve les autorisations d’aperçu en mémoire. Après redémarrage, générer un nouveau lien. Pour la première recette, utiliser une seule instance du service. Vérifier qu’une navigation anonyme échoue et que l’aperçu n’installe aucun Service Worker. La PWA publique conserve son origine et ses caches habituels.

## 4. Préparer la publication publique

L’exemple de configuration active les fonctions privées. Pour qu’un administrateur puisse publier, le service doit recevoir un moteur configuré et un processus durable doit traiter ses demandes. Le moteur enregistre déjà en base les demandes, l’état, la génération du déploiement actif et les éléments nécessaires à la vérification. L’option `--remote` ne raccorde actuellement ni le déploiement intermédiaire ni le processus qui exécute la file.

1. Préparer un déploiement immuable à partir du candidat attesté sur un projet TESTv1 dédié. Vérifier tous les fichiers avant approbation et conserver les ressources référencées par les versions encore utilisées. La préparation du déploiement doit servir le marqueur public `/dday-release.json` avec `releaseId` et `artifactSha256`, et renseigner les mêmes valeurs dans les métadonnées Vercel `ddayReleaseId` et `ddayArtifactSha256`. L’empreinte doit porter sur le manifeste attesté des fichiers sans compter le marqueur qui la contient. Garder les candidats privés jusqu’à l’approbation. Vérifier la protection des déploiements intermédiaires et l’absence d’affectation automatique de l’adresse publique. [Protection des déploiements](https://vercel.com/docs/deployment-protection) · [Promotion d’un déploiement](https://vercel.com/docs/deployments/promoting-a-deployment)
2. Configurer un processus unique qui traite les demandes persistées pour l’espace avec `step()`. Restreindre l’adaptateur Vercel au projet et à l’origine publics autorisés. Vérifier l’identité du déploiement prêt, l’affectation de l’alias public et le marqueur servi après activation. Garder un seul dispositif habilité à modifier l’alias et suspendre les promotions concurrentes. Si une réponse est ambiguë, rétablir l’état par inspection de l’alias et du marqueur avant toute nouvelle action. [Affecter un alias](https://vercel.com/docs/rest-api/aliases/assign-an-alias) · [Lire un alias](https://vercel.com/docs/rest-api/aliases/get-an-alias)
3. Faire une recette avec une adresse TESTv1 approuvée. Vérifier un refus pour le rôle `editor`, une demande `administrator`, une activation de A vers B et une restauration de A. Vérifier depuis un ancien navigateur que les liens et fichiers précédemment distribués répondent encore. Obtenir l’accord du propriétaire avant d’affecter l’adresse publique cible.

### Hébergement et coûts à vérifier

- Supabase annonce 1 Go de stockage de fichiers dans l’offre Free et une mise en pause des projets Free après une semaine d’inactivité. L’offre Pro affichée commence à 25 USD par mois et annonce sept jours de sauvegardes quotidiennes. Vérifier le coût du stockage, des transferts, de l’hôte Node, du SMTP et de la conservation des versions selon l’usage prévu. [Tarifs Supabase](https://supabase.com/pricing)
- Vercel réserve Hobby à un usage personnel non commercial. Sa limite d’entrée et de sortie par défaut pour les Functions est de 4,5 MB. La hausse documentée à 20 MiB est une bêta sous conditions de forfait et d’exécution. L’atelier accepte des MP3 jusqu’à 30 Mio et utilise une URL signée pour les envoyer directement au stockage privé. Vérifier aussi les limites d’envoi des sources selon la méthode de déploiement choisie. La configuration du dépôt ne prouve ni le forfait actif ni les droits de publication. [Offre Hobby](https://vercel.com/docs/plans/hobby) · [Limite des Functions](https://vercel.com/docs/functions/limitations#request-body-size) · [Limites d’envoi des sources](https://vercel.com/docs/limits#static-file-uploads)

## 5. Sauvegarder et vérifier la reprise

- Sauvegarder la base, les comptes et les appartenances, les brouillons et leur historique, les références médias, les demandes de publication et l’identifiant de la version active. Vérifier la rétention proposée par le forfait. Les sauvegardes de base Supabase contiennent les métadonnées Storage. Copier séparément les objets du bucket privé vers un stockage protégé et vérifier leurs empreintes. [Sauvegardes Supabase](https://supabase.com/docs/guides/platform/backups)
- Sauvegarder le dossier persistant de l’atelier et les artefacts attestés des versions publiées, avec le manifeste de fichiers et les médias historiques encore référencés. Relever les références du code et du fichier de verrouillage des dépendances. Coordonner les copies pendant une période sans publication ni envoi en cours.
- Conserver séparément les paramètres TLS, SMTP, Supabase et Vercel dans le gestionnaire de secrets autorisé. Prévoir la rotation des clés et le rétablissement des droits d’administration. Tester la restauration dans un environnement TESTv1 isolé. Vérifier les connexions, les derniers brouillons, un média par empreinte, l’ouverture d’une ancienne version et l’alias actif avant de réautoriser le processus de publication. [Restauration Supabase](https://supabase.com/docs/guides/self-hosting/restore-from-platform)
