# Mise en service et maintenance

## Choix d’architecture

Le site visiteurs demeure statique, construit avec React/Vite. L’atelier réutilise son schéma versionné, ses formulaires, ses contrôles médias et son catalogue de référence. Le serveur de secours écoute uniquement sur `127.0.0.1`. Le mode avec dossier de travail ajoute les données et la publication locales. Les aperçus sont de vrais builds Vite sur des ports locaux séparés du service éditorial. Gardez ce service sur un poste de confiance. Pour des comptes distants, l’API d’aperçu reste fermée tant qu’une origine privée avec contrôle de session n’est pas raccordée.

| Option | Usage pertinent et arbitrage |
|---|---|
| CMS Git, Decap, Keystatic ou Sveltia | Bon historique et revue via Git. Une migration du catalogue et un traitement spécialisé des médias et versions resteraient nécessaires. Les permissions de Git et le fournisseur d’identité sont à configurer. |
| Backend géré, Supabase ou Firebase | Supabase est retenu comme piste pour les invitations, les sessions, la gestion de membres avec des règles par ressource et les objets privés. Firebase propose aussi des règles et des rôles, avec un modèle de données et un modèle de portabilité différents. |
| Administration sur mesure avec GitHub App | Une application GitHub peut limiter l’écriture à un dépôt autorisé et à une branche de proposition. Le rôle du musée doit être contrôlé avant toute demande. Une automatisation de build et de revue reste nécessaire. |
| Hybride | Piste pour la production. L’atelier privé stocke les brouillons et les médias. Les visiteurs reçoivent les versions statiques une fois les contrôles terminés. Clerk est une option pour l’identité seule. Auth.js demanderait aussi une intégration d’identités et de sessions dans un serveur adapté. |
| Évolution locale, réalisée | Réutilisation de l’atelier sans abonnement ni dépendance supplémentaire dans le dépôt. Les dossiers d’atelier sont exportables comme fichiers. Le poste et les sauvegardes relèvent du propriétaire. |

[CMS Git Decap](https://decapcms.org/docs/github-backend/) · [Keystatic](https://keystatic.com/docs/github-mode) · [Sveltia](https://sveltiacms.app/docs/workflows/local) · [Supabase, authentification multifacteur](https://supabase.com/docs/guides/auth/auth-mfa) · [Supabase, accès au stockage](https://supabase.com/docs/guides/storage/security/access-control) · [Firebase, rôles](https://firebase.google.com/docs/auth/admin/custom-claims) · [Clerk, autorisations](https://clerk.com/docs/guides/secure/authorization-checks) · [Auth.js, sessions](https://authjs.dev/concepts/session-strategies) · [Permissions GitHub Apps](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/choosing-permissions-for-a-github-app)

## Démarrage local

Pour essayer le parcours **Connexion** sous Windows, double-cliquer sur `DEMONSTRATION-EDITORIALE.cmd` à la racine du dépôt. Le lanceur prépare une copie visiteurs temporaire, démarre les deux serveurs locaux et ouvre l’audioguide à `http://localhost:44208/`. Utiliser **Connexion**, puis `admin` comme identifiant et mot de passe. L’atelier s’ouvre à `http://127.0.0.1:44209/`. La session de démonstration expire après quinze minutes. Les brouillons et les versions de cet essai se trouvent dans un dossier temporaire distinct créé à chaque démarrage. Laisser la fenêtre du lanceur ouverte pendant l’essai et utiliser `Ctrl+C` pour arrêter les services.

Le lanceur demande le mode développement et reste réservé à la boucle locale. Le mode réel utilise exclusivement la connexion Supabase avec les comptes autorisés. [Configuration distante](ACTIVATION-DISTANTE.md)

Depuis la racine de TESTv1, lancez une fois le service avec Node et les dépendances déjà installées. Choisissez un dossier privé, absolu et hors du dépôt. Exemple à adapter au poste :

```powershell
node --import tsx tools/editorial/serve.ts --workspace "D:\Audioguide\Atelier"
```

Ouvrez [l’atelier sur ce poste](http://127.0.0.1:44209/). La commande sans `--workspace` garde le mode initial avec brouillon navigateur et export JSON. Le personnel peut ensuite passer du brouillon à une version locale depuis le navigateur. Si le code ou les ressources source changent, redémarrez l’atelier avant de construire. L’empreinte de départ correspond aux sources de ce lancement. Le serveur refuse une compilation si elles ont changé.

Sauvegardez le dossier de travail entier lorsque l’atelier est arrêté. Il contient le dernier brouillon, les octets des médias par empreinte, les dossiers des versions et la référence de la version active. Conservez une copie des sources et du verrou de dépendances pour reconstruire. Les éditions restent dans le dossier de travail. Git conserve le code. Sur Windows, réservez le dossier de travail aux comptes qui administrent le poste.

Après une interruption brutale, vérifiez d’abord que le processus éditorial est arrêté avant d’examiner les verrous restants. Conservez une copie du dossier avant d’intervenir. Si une version est endommagée, son activation est refusée. Sélectionnez une autre version vérifiée ou récupérez la copie sauvegardée.

## Prérequis avant tout accès distant

Ces étapes sont réservées au propriétaire autorisé. Elles décrivent le raccordement restant. Aucune ressource distante n’est configurée par le code local.

1. **Hébergement** — Réserver une origine HTTPS administrative distincte. Vérifier l’éligibilité du musée au forfait utilisé, la limite des téléchargements, la protection des aperçus et le coût du stockage et du trafic. Garder l’audioguide public indépendant de ce service.
2. **Identité** — Dans la console du fournisseur retenu, configurer l’adresse de retour HTTPS exacte et les invitations privées. Désactiver l’inscription ouverte. Configurer la récupération, le retrait d’accès et le second facteur pour les comptes capables de publier.
3. **Premier administrateur** — Après invitation et contrôle d’identité, créer sa ligne de membre du musée côté serveur ou depuis la console d’administration autorisée. L’API doit relire le rôle et la révocation à partir de cette source. Les rôles reposent sur l’identifiant du compte vérifié, pas sur un champ envoyé par le navigateur.
4. **Brouillons et médias privés** — Raccorder les adaptateurs de stockage et de session. Appliquer la comparaison de révision au serveur et limiter chaque accès au périmètre du musée. Émettre des autorisations courtes et limitées pour les envois directs de gros fichiers. Contrôler la taille, le type, l’empreinte des octets reçus et la propriété du brouillon avant réutilisation.
5. **Publication** — Installer une application GitHub uniquement sur le dépôt autorisé si ce mécanisme est retenu. Limiter les droits à la lecture des métadonnées et à l’écriture des contenus et propositions nécessaires. Utiliser une branche éditoriale et une revue protégée. Préserver les anciens octets sous des URL immuables et vérifier les liens, plages audio et packs avant activation.
6. **Recette privée** — Tester invitation, MFA, refus anonyme, refus d’un membre sans rôle, expiration, révocation, déconnexion et refus de publication par un éditeur. Tester une restauration depuis une copie conservée et une panne du fournisseur. Vérifier à nouveau l’origine de l’aperçu, les caches et l’adresse de connexion avant de rendre le lien visible.
7. **Lien public** — Une fois le service réel validé, renseigner dans les paramètres de build public `VITE_EDITORIAL_AUTH_READY=true` et `VITE_EDITORIAL_SIGN_IN_URL=https://atelier.example.invalid/connexion` avec l’adresse vraie du musée. La destination doit être HTTPS et sans informations de session. Ces deux valeurs sont publiques. Les clés du fournisseur, de GitHub et du stockage doivent rester côté serveur. Ne pas exposer le service loopback depuis Internet.

Matrice locale du contrat : l’éditeur peut lire son périmètre, enregistrer un brouillon, joindre un média, vérifier et préparer une version. L’administrateur peut en plus en activer ou restaurer une. Le serveur refuse une session absente, expirée, révoquée, d’un autre périmètre ou sans rôle. La recette de ce contrat utilise un adaptateur de test. Le branchement d’un fournisseur, les invitations et l’aperçu autorisé à distance restent à implémenter.

Vercel réserve Hobby à l’usage personnel non commercial et documente un plafond de 4,5 Mo par requête ou réponse de fonction. Les MP3 ne doivent donc pas transiter en bloc par une fonction Vercel. Le forfait réel et les droits du musée restent à confirmer. Les coûts d’hébergement et de conservation des versions dépendent des quotas du projet et du trafic. [Conditions Hobby](https://vercel.com/docs/plans/hobby) · [Limites des fonctions](https://vercel.com/docs/functions/limitations) · [Envois directs Vercel Blob](https://vercel.com/docs/vercel-blob/client-upload)

Le musée doit valider le contenu historique, les crédits, les droits de traitement des comptes administratifs, les durées de conservation et l’accès aux journaux avant l’exploitation distante. L’atelier local ne collecte ni compte visiteur ni mesure publicitaire.
