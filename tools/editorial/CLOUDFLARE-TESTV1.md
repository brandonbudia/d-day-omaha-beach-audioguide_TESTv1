# Premier essai HTTPS de l’atelier TESTv1

## Avant le déploiement

1. Ouvrir le [tableau de bord Cloudflare](https://dash.cloudflare.com/) avec le compte destiné à TESTv1. Dans **Zero Trust**, choisir un nom d’équipe et le forfait **Free**. Cloudflare demande des coordonnées de paiement pour cette inscription et indique que le forfait Free n’est pas facturé. Le titulaire saisit ces informations dans Cloudflare. Arrêter si l’écran indique un prix ou un forfait payant. [Configuration officielle](https://developers.cloudflare.com/cloudflare-one/setup/)
2. Garder Workers Free. Réserver le sous-domaine gratuit `workers.dev` si le tableau de bord le demande. Pour cette recette, aucune modification du DNS du musée. Reporter D1, R2 et GitHub Actions au jalon suivant. R2 a sa propre souscription et peut facturer les dépassements. [Sous-domaines Workers](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/) · [Tarifs R2](https://developers.cloudflare.com/r2/pricing/)

## Worker de vérification isolé

Déployer directement [cloudflare-access-check.mjs](cloudflare-access-check.mjs) sur `dday-editorial-testv1`. Le script répond par un texte fixe quand Cloudflare fournit une identité authentifiée et refuse les autres accès. Pour la première publication, Wrangler a correctement authentifié le profil TESTv1 mais la lecture des déploiements d’un Worker encore inexistant a été refusée. Le téléversement direct du module du commit `916583d` avec l’API officielle a réussi. Le Worker a été vérifié avec `workers.dev` et les URL de prévisualisation désactivés avant d’y rattacher la politique Access. [API de téléversement du Worker](https://developers.cloudflare.com/api/resources/workers/subresources/scripts/methods/update/)

Dans **Zero Trust → Access controls → Policies**, créer une règle dédiée **Allow → Include → Emails** avec une ou deux adresses précises. Les adresses restent dans Cloudflare. Dans **Workers & Pages → dday-editorial-testv1 → Access**, sélectionner uniquement cette règle, choisir **All traffic** et une durée de session d’une heure, puis appliquer. Activer ensuite le domaine principal `workers.dev` du Worker. La recette utilise le fournisseur **Cloudflare** proposé à l’écran de connexion. [Protection du Worker](https://developers.cloudflare.com/workers/configuration/cloudflare-access/) · [Règles Access](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/)

## Recette sur l’adresse HTTPS

- **HTTPS et accès anonyme vérifiés.** Sur l’[adresse TESTv1](https://dday-editorial-testv1.brandonbudia19.workers.dev/), la validation du certificat réussit. Les chemins `/` et `/admin` renvoient `302` vers la connexion Access sans session. Les URL de prévisualisation sont désactivées.
- **Compte autorisé et déconnexion vérifiés.** Le navigateur affiche « TESTv1 — Authentification Cloudflare Access confirmée. » après la connexion. Après `/cdn-cgi/access/logout`, la même adresse demande de nouveau une connexion. [Déconnexion Access](https://developers.cloudflare.com/cloudflare-one/access-controls/access-settings/session-management/#log-out-as-a-user)
- **Compte hors liste à vérifier avant la mise en production définitive.** Ce contrôle est reporté et le raccordement TESTv1 peut avancer. Utiliser un compte Cloudflare contrôlé, avec une adresse absente de la règle, dans une fenêtre privée. Relever le refus dans le navigateur ou les journaux d’authentification Access. Le testeur de politique ne dispose que de l’identité déjà connue. [Journaux d’authentification Access](https://developers.cloudflare.com/cloudflare-one/insights/logs/dashboard-logs/access-authentication-logs/)

## Raccordement TESTv1

Le Worker protégé sert les fichiers existants de l’atelier, le catalogue et les API de langue. Le brouillon reste dans le navigateur, séparé par compte, et peut être importé et exporté. Les médias publiés viennent de l’audioguide TESTv1. Les écritures partagées, la compilation, la publication et la restauration en ligne restent à raccorder. Les autres modes de l’atelier gardent leur fonctionnement.

Dans un dossier de préparation hors du dépôt, créer le sous-dossier `admin` avec `node tools/editorial/cloudflare-workshop-build.mjs <chemin-absolu-vers-admin>`. Le paquet ne contient que les six fichiers d’interface autorisés et un module Worker. La configuration impose le passage par le Worker avant chaque fichier et désactive les URL de version. Vérifier la règle Access sur **All traffic** avant le déploiement.

Construire l’audioguide de TESTv1 dans le sous-dossier `visitor` avec `VITE_EDITORIAL_AUTH_READY=true` et `VITE_EDITORIAL_SIGN_IN_URL=https://dday-editorial-testv1.brandonbudia19.workers.dev/connexion`. Copier `cloudflare-visitor.json` à côté du dossier `visitor` pour servir le build public. Le bouton existant doit ouvrir l’origine protégée sur un hôte distinct. Les fichiers de l’atelier et les brouillons restent hors du build visiteurs.
