# Atelier éditorial local de TESTv1

Le [guide du musée](GUIDE-MUSEE.md) décrit la préparation, l’aperçu, l’activation locale et la restauration. Le [guide propriétaire](GUIDE-PROPRIETAIRE.md) explique l’installation locale et l’accès distant à préparer. Les étapes ci-dessous décrivent aussi le mode d’origine, sans dossier de travail serveur.

## Ouvrir l’atelier

Depuis la racine de TESTv1, avec les dépendances du projet déjà disponibles, lancer `node --import tsx tools/editorial/serve.ts`, puis ouvrir [l’atelier dans Chrome](http://127.0.0.1:44209/). La commande écoute sur la boucle locale. Elle se termine avec `Ctrl+C`.

La colonne Stations lit les 22 fiches du catalogue. Sélectionner une station pour modifier son titre français, son secteur, son résumé et le texte court de sa fiche. L’aperçu suit la saisie. **Enregistrer la station** conserve la modification dans le brouillon du navigateur. Les identifiants restent fixes. Les boutons Monter et Descendre modifient l’ordre du brouillon. Archiver conserve la fiche et son emplacement pour une restauration.

Sous **Médias et crédits**, le sélecteur de langue permet de consulter les métadonnées et de préécouter un audio local disponible. L’atelier lit les crédits de la galerie et accepte une proposition de couverture JPEG, PNG ou WebP jusqu’à 10 Mio, ou un MP3 jusqu’à 30 Mio pour la langue sélectionnée. Il vérifie le format attendu, la structure du fichier, sa taille et le SHA-256. La prévisualisation est assurée par le navigateur. La vérification du fichier ne valide ni le contenu historique ni la conformité à une transcription.

**Exporter le brouillon** enregistre un JSON versionné avec l’ordre, les fiches, les états d’archivage et les métadonnées des propositions. Conserver séparément les fichiers médias proposés. Leur contenu ne figure pas dans le JSON. Après rechargement, les métadonnées sont toujours là et les fichiers doivent être sélectionnés de nouveau pour l’aperçu. **Ouvrir un brouillon** vérifie le schéma, les identifiants et la révision du catalogue. Garder une copie exportée avant de changer de navigateur ou de version du projet. L’atelier est prévu pour un poste et une session d’édition à la fois.

## Décision

Le besoin démontrable est de préparer des modifications sans éditer directement du TypeScript, sans écraser des originaux et avec une trace transférable. La fréquence des modifications et le nombre de personnes qui publieront restent à confirmer avec le musée.

| Approche | Gain | Conditions et coût |
|---|---|---|
| CMS Git Decap, Keystatic ou Sveltia | Formulaires, historique Git et revue à plusieurs | Les catalogues et fiches actuels demandent d’abord un schéma éditorial distinct et une validation de publication. Le mode Git distant demande une configuration d’accès. Sveltia propose une édition locale sur les fichiers choisis, avec des écritures directes et un support navigateur précisé dans sa documentation. |
| CMS avec backend, par exemple Strapi | Rôles, collaboration et médiathèque | Serveur, base, stockage, sauvegardes, autorisations et mises à jour à gérer. La PWA aurait encore besoin d’un export statique. |
| Administration React sur mesure | Contrôles adaptés au musée et mise en page homogène | Pour un accès distant, ajouter un service d’authentification et des autorisations d’écriture vérifiées côté serveur, des journaux et une chaîne de mise en ligne. |
| Éditeur local, retenu | Préparation des stations, contrôle des fichiers et export réutilisable | Fonctionne avec les dépendances de TESTv1 et sans service externe. Validation éditoriale et application du brouillon restent des opérations séparées. |
| Hybride | Collaboration privée et audioguide public statique | À réévaluer si une équipe et un volume de publications le justifient. Demande les prérequis du backend et une publication statique cohérente, réversible et testée. |

[Decap et GitHub](https://decapcms.org/docs/github-backend/) · [Keystatic et GitHub](https://keystatic.com/docs/github-mode) · [Flux local Sveltia](https://sveltiacms.app/docs/workflows/local) · [Rôles Strapi](https://docs.strapi.io/cms/features/rbac)

## Portée du brouillon et préparation d’une publication

Le serveur de l’atelier présente en lecture seule les champs nécessaires de TESTv1. Il sert des routes exactes en GET ou HEAD sur `127.0.0.1`. Les brouillons restent dans l’origine locale de l’atelier ou dans un fichier exporté. L’atelier est séparé de la PWA et du service worker publics. Il convient à un poste de confiance.

Pour préparer une publication future, revoir d’abord l’export et vérifier qu’il correspond à la version de départ. L’export conserve les identifiants historiques, y compris les archives. Avant de rendre un archivage public, prévoir la résolution des liens directs et des données d’écoute pour les anciennes stations.

Un lot de publication devra associer les fiches, les langues réellement disponibles, les crédits, les empreintes et les manifestes à la même version. Les fichiers proposés devront être fournis et leur SHA-256 recalculé. Pour un audio remplacé, conserver les octets des versions antérieures à des URL durables et isoler les transcriptions dont l’empreinte ne correspond plus. Un paramètre `?v=<sha256>` sur un nom commun distingue les clés de cache, tandis que la conservation des anciens octets nécessite que l’hébergement puisse servir ces versions.

La configuration présente dans le dépôt cible Vercel. Le forfait, les limites du projet hébergé et la stratégie de restauration n’ont pas été confirmés. La taille des médias doit être prise en compte avant de choisir un mode d’envoi. [Limites Vercel](https://vercel.com/docs/limits#static-file-uploads)

La future interface de transcription pourra lier un brouillon texte ou timing à la station, à la langue et au SHA-256 de l’audio. L’atelier actuel prépare ces identités et la préécoute. La saisie des traductions, l’édition des timings, l’application automatique au catalogue et la publication restent des chantiers distincts.
