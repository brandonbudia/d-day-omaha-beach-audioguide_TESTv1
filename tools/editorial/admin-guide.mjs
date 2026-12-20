// Le guide utilise les mêmes commandes que l’atelier. Son contenu et sa recherche
// restent disponibles sans service externe et sans interrogation du brouillon.
const routes = {
  dashboard: 'Tableau de bord',
  stations: 'Gestion des stations',
  jobs: 'Centre de suivi',
  publication: 'Publication et historique',
  backups: 'Sauvegardes et récupération',
  museum: 'Paramètres du musée',
  statistics: 'Statistiques',
};

const categories = [
  {
    id: 'decouverte',
    title: 'Découverte de l’atelier',
    topics: [
      {
        title: 'Se connecter et naviguer',
        paragraphs: [
          'Ouvrez l’adresse de l’atelier, puis authentifiez-vous avec l’adresse autorisée par le musée. Chaque administrateur doit utiliser son propre accès.',
          'Le Tableau de bord présente l’état du travail. Le menu principal permet de passer aux stations, aux paramètres, aux statistiques, aux traitements, aux versions ou aux sauvegardes. Choisissez une station dans le catalogue pour accéder à ses informations, traductions, audios et synchronisations.',
          'Le Guide d’utilisation reste accessible depuis le menu principal. Utilisez Se déconnecter lorsque vous avez terminé sur un appareil partagé.',
        ],
        links: ['dashboard', 'stations', 'jobs'],
      },
      {
        title: 'Comprendre le brouillon partagé',
        paragraphs: [
          'Le brouillon est l’espace de travail commun des administrateurs. Utilisez Enregistrer les modifications depuis n’importe quel onglet pour appliquer les saisies et attendre la confirmation de sauvegarde du brouillon partagé.',
          'L’aperçu privé représente l’ensemble des modifications enregistrées dans le brouillon partagé. Seuls les administrateurs autorisés peuvent le consulter avant publication.',
          'Le site visiteurs diffuse la version publique active. Elle change lorsque vous confirmez la publication ou la restauration d’une version.',
        ],
        warning: 'Une saisie en cours peut encore être locale. Utilisez Enregistrer les modifications et attendez la confirmation du serveur avant de quitter l’atelier.',
        links: ['publication', 'backups'],
      },
    ],
  },
  {
    id: 'creation',
    title: 'Créer une nouvelle station de A à Z',
    topics: [
      {
        title: 'Préparer un nouveau contenu en huit étapes',
        paragraphs: ['Le parcours suivant utilise les mêmes formulaires que l’éditeur normal. L’assistant de création peut vous aider à suivre les étapes. Vous pouvez revenir à une station et reprendre le travail enregistré plus tard.'],
        steps: [
          'Dans Gestion des stations, choisissez Nouvelle station. Renseignez Titre public, Secteur, Résumé de parcours et Texte de la fiche. Enregistrez la station.',
          'Dans Médias, choisissez Photo de couverture. Sélectionnez une image personnelle, indiquez son crédit et utilisez Vérifier et joindre. Contrôlez l’aperçu.',
          'Dans Traductions, rédigez et enregistrez la narration française. Sélectionnez les champs voulus et lancez Traduire dans toutes les langues. Comparez les six propositions, corrigez-les et validez les textes après relecture.',
          'Dans Audios, sélectionnez les réglages vocaux par langue. Testez un extrait si nécessaire, puis générez les pistes souhaitées. Écoutez et associez chaque piste au brouillon.',
          'Dans Synchronisation, sélectionnez une langue et le texte de la piste associée. Générez les repères, examinez les avertissements, corrigez et enregistrez la transcription. Validez uniquement les passages réellement relus à l’écoute.',
          'Dans Vérification, examinez les informations générales, les médias, les sept langues et les éventuels contenus obsolètes. Attendez l’enregistrement de toutes vos modifications.',
          'Depuis la station, choisissez Enregistrer et prévisualiser. Si l’aperçu actuel est déjà prêt, il est réutilisé. Sinon, suivez sa préparation, puis choisissez Voir l’aperçu. L’aperçu comprend tout le brouillon partagé. Vérifiez le parcours, les fiches, les pistes et les transcriptions dans l’aperçu privé.',
          'Après vérification de l’aperçu correspondant aux dernières modifications enregistrées, choisissez Publier sur le site et lisez la confirmation. Toutes les modifications de ce brouillon seront mises en ligne. Vérifiez ensuite le site public. Conservez une sauvegarde adaptée au travail réalisé.',
        ],
        warning: 'Toute publication rend les contenus correspondants accessibles aux visiteurs. Gardez les essais, les textes non relus et les médias de travail dans le brouillon ou l’aperçu privé.',
        links: ['stations', 'jobs', 'publication', 'backups'],
      },
    ],
  },
  {
    id: 'stations',
    title: 'Gestion des stations',
    topics: [
      {
        title: 'Créer, retrouver et modifier une station',
        paragraphs: [
          'Recherchez une station par son titre ou son identifiant. Utilisez les filtres pour afficher les stations voulues, puis ouvrez la fiche correspondante. Le panneau de vérification aide à identifier les langues ou les médias qui nécessitent du travail.',
          'Le bouton Nouvelle station crée une fiche à compléter. Le bouton Enregistrer les modifications sauvegarde les informations générales et les autres formulaires modifiés. Les confirmations de validation restent nécessaires.',
          'Le titre et les autres champs éditoriaux décrivent la station. Son identifiant historique sert aux liens et aux QR codes. Conservez cet identifiant et utilisez le titre pour modifier la présentation.',
        ],
        links: ['stations'],
      },
      {
        title: 'Dupliquer, ordonner, archiver et restaurer',
        paragraphs: [
          'Dupliquer la station crée une nouvelle station à partir de la fiche sélectionnée. Lisez la confirmation relative aux médias, puis vérifiez les contenus du nouvel identifiant.',
          'Les commandes Monter et Descendre changent l’ordre des stations actives dans le brouillon. Archiver retire une station du parcours du prochain aperçu tout en conservant son identifiant. Retrouvez-la avec le filtre Archivées et choisissez Restaurer pour la remettre dans le parcours.',
        ],
        warning: 'Une station archivée, déplacée ou dupliquée change le parcours qui sera publié. Vérifiez toujours le résultat dans l’aperçu privé avant publication.',
        links: ['stations'],
      },
      {
        title: 'Ajouter et remplacer une image ou un média',
        paragraphs: [
          'Dans Médias, le catalogue d’origine présente les ressources de référence. Les propositions figurent séparément dans le brouillon. Choisissez l’usage voulu, le fichier et son crédit avant de cliquer sur Vérifier et joindre.',
          'Pour remplacer un média, joignez le nouveau fichier au même usage et, pour un audio, à la langue correspondante. Comparez le rendu et utilisez les commandes de retrait ou d’historique lorsque disponibles.',
          'Indiquez le nom de la source ou du titulaire de droits dans le crédit et vérifiez que le musée est autorisé à diffuser le fichier. Vérifier l’espace de stockage affiche la capacité disponible de l’atelier.',
        ],
        links: ['stations', 'backups'],
      },
    ],
  },
  {
    id: 'traductions',
    title: 'Traductions',
    topics: [
      {
        title: 'Rédiger la narration de référence',
        paragraphs: [
          'Dans les traductions de la station, sélectionnez Français et renseignez le Texte de narration. Ce texte correspond au commentaire destiné à être prononcé. La fiche de la station contient des champs distincts, comme le titre et le résumé.',
          'Utilisez Enregistrer la narration avant de lancer une traduction ou une synthèse. Une modification du texte français peut rendre les traductions existantes obsolètes.',
          'Consacrez par exemple une ligne à une phrase ou à un court passage. Cette organisation facilite la relecture et la préparation de la synchronisation.',
        ],
        links: ['stations'],
      },
      {
        title: 'Traduire automatiquement dans une langue ou dans les six langues',
        steps: [
          'Enregistrez le texte français de référence et les champs de la fiche à traduire.',
          'Sélectionnez les champs voulus dans les réglages de génération.',
          'Choisissez Traduire cette langue pour la langue sélectionnée, ou Traduire dans toutes les langues pour préparer les six traductions cibles.',
          'Suivez le résultat dans le studio ou le Centre de suivi. Comparez le texte actuel et chaque proposition.',
          'Utilisez Utiliser cette traduction pour reprendre une proposition dans le brouillon. Acceptez les résultats utiles avant de lancer un autre traitement sur la même station.',
        ],
        links: ['stations', 'jobs'],
      },
      {
        title: 'Corriger, vérifier et valider une traduction',
        paragraphs: [
          'Sélectionnez la langue voulue. Vous pouvez modifier sa narration avec Enregistrer la narration et éditer ses champs de fiche avec Enregistrer la traduction. Le texte français de référence reste accessible pour comparaison.',
          'Les propositions automatiques arrivent au statut À vérifier. Relisez le sens historique, les dates, les lieux, les termes du musée, la grammaire et la prononciation attendue. Choisissez ensuite l’état validé du formulaire adapté au contenu.',
          'Une traduction peut devenir obsolète après une modification du français ou du glossaire depuis sa génération ou sa dernière validation. Vos corrections humaines sont protégées contre les résultats tardifs. Vérifiez le texte actuel si une proposition est devenue incompatible et relancez uniquement les langues nécessaires.',
        ],
        warning: 'L’acceptation d’une proposition prépare le travail de relecture. Faites relire et valider chaque langue par une personne compétente avant de la publier.',
        links: ['stations', 'jobs'],
      },
    ],
  },
  {
    id: 'audios',
    title: 'Audios',
    topics: [
      {
        title: 'Choisir une voix et tester un extrait',
        paragraphs: [
          'Sélectionnez la langue et vérifiez que le texte destiné à être prononcé est enregistré. Choisissez une voix disponible. Le moteur actuel propose les profils F1 et M1.',
          'La vitesse autorisée pour la synthèse s’étend de 0,8 à 1,3. La pause entre les passages va de 80 à 600 ms. Le volume se règle de −4 à +4 dB dans la limite de la marge de crête.',
          'Tester un extrait génère une courte préécoute. Vous pouvez copier un passage précis de la narration enregistrée (100 caractères). Enregistrer le profil du musée mémorise les préférences pour la langue ; Enregistrer le profil de cette station crée une exception. Les générations groupées respectent ces profils.',
        ],
        links: ['stations', 'jobs'],
      },
      {
        title: 'Générer, régénérer et comparer les pistes',
        steps: [
          'Choisissez Générer l’audio pour utiliser les réglages affichés de la langue sélectionnée.',
          'Pour une génération groupée, cochez les langues voulues et utilisez Générer les audios sélectionnés. Les profils par défaut de ces langues sont utilisés.',
          'Après la fin du traitement, écoutez chaque proposition et vérifiez les dates, les noms propres, les pauses, le rythme et le volume.',
          'Utilisez Associer cet audio au brouillon lorsque la piste convient. Une génération tardive qui concerne un texte ou un audio ancien demande une nouvelle vérification.',
          'Dans Versions précédentes, comparez les pistes et utilisez Rétablir cette piste dans le brouillon pour revenir à une version conservée de cette langue.',
        ],
        warning: 'Régénérer une piste produit une nouvelle version audio. La synchronisation de l’ancienne piste peut devenir obsolète. Chaque langue peut être traitée et restaurée indépendamment.',
        links: ['stations', 'jobs'],
      },
      {
        title: 'Corriger la prononciation et importer un fichier personnel',
        paragraphs: [
          'Le Glossaire du musée permet de renseigner un nom ou une expression, une langue, une traduction préférée, des variantes acceptées et une prononciation. Enregistrer le terme conserve le réglage pour les prochains travaux.',
          'Dans Prononciations de cette station, saisissez par exemple « 1944 = mille neuf cent quarante-quatre ». Une correction locale prime sur le glossaire dans la langue sélectionnée. Le texte éditorial reste intact. Testez la correction dans un extrait puis consultez le texte effectivement prononcé.',
          'Pour utiliser votre propre enregistrement, sélectionnez la langue dans le studio et choisissez Importer un MP3. Joignez le fichier et son crédit avec Vérifier et joindre. Contrôlez ensuite la lecture de la nouvelle piste et sa synchronisation.',
          'La génération de synthèse complète accepte jusqu’à 600 secondes et 12 Mio. Les préécoutes utilisent jusqu’à 100 caractères et expirent après une heure. Une préécoute identique disponible peut être réutilisée.',
        ],
        links: ['stations'],
      },
    ],
  },
  {
    id: 'synchronisation',
    title: 'Synchronisation',
    topics: [
      {
        title: 'Générer les repères temporels',
        steps: [
          'Ouvrez Synchronisation et sélectionnez la langue de la piste audio existante.',
          'Contrôlez l’identité du MP3. Utilisez Utiliser la narration du studio ou saisissez le texte à synchroniser. Placez un court passage par ligne.',
          'Lancez Générer la synchronisation lorsque la commande est disponible. Consultez le Centre de suivi, puis revenez lire les observations.',
          'Examinez les propositions et utilisez Utiliser les temps proposés dans le brouillon pour reprendre les repères.',
          'Enregistrez la transcription et conservez l’état À vérifier tant que sa lecture n’a pas été entièrement contrôlée.',
        ],
        paragraphs: ['L’analyse propose des repères par mot pour le français et l’anglais, et par phrase pour les cinq autres langues. Quand une date ou une prononciation transforme un mot visible en plusieurs mots prononcés, seuls les repères observés sont regroupés ; les correspondances incertaines restent à vérifier. Le traitement actuel accepte les MP3 proposés d’au plus trois minutes, 12 Mio, et jusqu’à 3 600 octets et 900 mots de texte de référence.'],
        links: ['stations', 'jobs'],
      },
      {
        title: 'Corriger les temps et vérifier le surlignage',
        paragraphs: [
          'Utilisez le lecteur de transcription, Vitesse d’écoute et Aller à la position pour comparer les passages et les mots réellement prononcés. Vous pouvez ajouter un passage, corriger ses temps, rechercher un extrait ou annuler la dernière modification.',
          'Les observations peuvent signaler une absence de repère ou des temps incertains. Corrigez les passages étayés par l’écoute. Les Paragraphes de référence non prononcés sont réservés au texte qui ne correspond pas à la piste audio.',
          'Enregistrer la transcription sauvegarde les corrections. Choisissez Relu à l’écoute uniquement après vérification de la piste et de ses repères. Dans l’aperçu privé préparé à partir de cette transcription validée, contrôlez le surlignage pendant la lecture.',
          'L’empreinte du MP3 identifie la piste sur laquelle les temps ont été établis. Après un remplacement audio, examinez tout avertissement de synchronisation obsolète. Reprenez l’analyse sur la piste actuelle lorsque cela est nécessaire.',
        ],
        warning: 'Conservez les repères manquants ou incertains en relecture jusqu’au contrôle humain. Un temps plausible et une transcription réellement synchronisée sont deux preuves distinctes.',
        links: ['stations', 'publication'],
      },
    ],
  },
  {
    id: 'publication',
    title: 'Publication et historique',
    topics: [
      {
        title: 'Préparer et vérifier un aperçu',
        steps: [
          'Enregistrez toutes les modifications de la station et des formulaires par langue ou du musée. Attendez la confirmation du brouillon partagé.',
          'Examinez les avertissements et les contenus à vérifier. Choisissez Préparer l’aperçu ou Enregistrer et prévisualiser depuis la station.',
          'Suivez la préparation de l’aperçu dans Traitements ou dans Publication et historique.',
          'Lorsque l’aperçu est prêt, choisissez Voir l’aperçu. Le navigateur vous permet d’accéder à la version privée authentifiée.',
          'Vérifiez les contenus modifiés, les traductions, les images, les pistes, les transcriptions et les liens importants. Une modification enregistrée depuis la préparation nécessite un nouvel aperçu avant publication.',
        ],
        links: ['publication', 'jobs'],
      },
      {
        title: 'Publier, consulter et revenir à une ancienne version',
        paragraphs: [
          'Dans Publication et historique, repérez la version actuellement publiée et l’aperçu vérifié. Confirmez Publier sur le site pour rendre visibles toutes les modifications du brouillon concerné. Attendez la confirmation de la version publique.',
          'Ouvrez le site public et vérifiez le parcours et les éléments concernés par cette publication. En cas de retour nécessaire, sélectionnez une version restaurable dans la liste des versions et utilisez Revenir à cette ancienne version.',
          'La restauration d’une version publique change le site visiteurs. Pour rétablir les contenus du brouillon partagé, utilisez le parcours séparé de sauvegarde et récupération.',
        ],
        warning: 'Publication et restauration de version ont un effet public. Vérifiez le numéro de version affiché et assurez-vous avec l’autre administrateur que les contenus sont prêts.',
        links: ['publication', 'backups'],
      },
    ],
  },
  {
    id: 'administration',
    title: 'Administration et sauvegardes',
    topics: [
      {
        title: 'Personnaliser le musée',
        paragraphs: [
          'Dans Paramètres du musée, complétez les informations, les textes propres à chaque langue, les liens, l’identité visuelle et les images. Pour chaque langue, repassez sur les champs concernés avant de changer de langue.',
          'Les images de personnalisation sont soumises aux contrôles de format et de taille de l’atelier. Indiquez leur crédit et vérifiez l’aperçu. Enregistrer les paramètres les ajoute au brouillon.',
          'Rétablir tous les paramètres par défaut revient aux valeurs par défaut dans le brouillon. Vérifiez le rendu des changements dans un aperçu privé.',
        ],
        warning: 'Les horaires, coordonnées, fermetures et mentions légales doivent être renseignés avec les informations officielles fournies par le musée.',
        links: ['museum', 'publication'],
      },
      {
        title: 'Lire les statistiques et exporter un CSV',
        paragraphs: [
          'Dans Statistiques, sélectionnez une période, une station, une langue ou un état de connexion selon le besoin. Appliquer les filtres met à jour les indicateurs. Utilisez la comparaison de périodes et Télécharger le CSV pour une analyse complémentaire.',
          'Les compteurs distinguent les données en ligne, hors connexion et indéterminées. Les actions enregistrées avec consentement peuvent arriver au serveur lorsque la connexion est retrouvée. Ces chiffres décrivent l’utilisation mesurée de l’audioguide.',
          'Les paramètres de conservation proposent 30, 90 et 365 jours. Une purge quotidienne traite les données expirées. Le tableau indique l’état de la collecte et applique les protections de confidentialité existantes.',
        ],
        warning: 'L’activation de la collecte réelle dépend de la validation de confidentialité du musée. Lorsque la collecte est désactivée, les indicateurs peuvent être vides.',
        links: ['statistics'],
      },
      {
        title: 'Créer une sauvegarde complète du travail éditorial',
        steps: [
          'Enregistrez le brouillon et ouvrez Sauvegardes et récupération.',
          'Utilisez Préparer les fichiers de sauvegarde. Téléchargez le manifeste et chaque lot de médias proposé.',
          'Conservez l’ensemble des fichiers dans un emplacement sécurisé. Vérifiez qu’ils appartiennent à la même sauvegarde.',
        ],
        paragraphs: [
          'Exporter le brouillon produit un document de travail avec ses métadonnées. L’historique des sauvegardes permet aussi d’exporter un état précédemment enregistré du brouillon.',
          'Le manifeste et ses lots permettent d’archiver les ressources privées référencées dans le brouillon, notamment les versions audio conservées. Le fonds historique et les versions publiques obéissent à leurs propres mécanismes de conservation.',
        ],
        links: ['backups'],
      },
      {
        title: 'Récupérer ou restaurer un brouillon',
        steps: [
          'Préparez une sauvegarde de sécurité du brouillon actuellement partagé et téléchargez tous ses fichiers.',
          'Sélectionnez le manifeste et les lots de la sauvegarde que vous souhaitez récupérer. Attendez la vérification des fichiers et l’aperçu du contenu.',
          'Sélectionnez également les fichiers de la sauvegarde de sécurité du brouillon actuel. L’atelier vérifie qu’ils correspondent toujours au dernier état partagé.',
          'Lisez attentivement les aperçus et la confirmation de Restaurer dans le brouillon. Contrôlez la sauvegarde restaurée et ses médias avant la préparation d’un aperçu.',
        ],
        warning: 'Une restauration remplace les contenus du brouillon partagé, avec incidence pour les deux administrateurs. Si une nouvelle modification est intervenue entre-temps, préparez une nouvelle sauvegarde de sécurité.',
        links: ['backups'],
      },
      {
        title: 'Travailler à deux et gérer un conflit',
        paragraphs: [
          'Chaque administrateur peut travailler depuis son navigateur. Les sauvegardes vérifient la révision partagée. Si un autre poste a enregistré une modification depuis votre dernière lecture, l’atelier protège le brouillon commun et signale un conflit.',
          'Exportez votre propre travail, puis utilisez Recharger la version enregistrée après confirmation. Examinez les différences et réintégrez volontairement les corrections utiles dans le brouillon récent. Prévenez votre collègue avant une restauration ou une modification importante du contenu partagé.',
        ],
        warning: 'L’export de votre travail en conflit permet de le récupérer. Conservez aussi les fichiers médias que vous avez importés et leurs références.',
        links: ['backups', 'stations'],
      },
    ],
  },
  {
    id: 'assistance',
    title: 'Assistance et recette manuelle',
    topics: [
      {
        title: 'Comprendre un traitement long et retrouver son résultat',
        paragraphs: [
          'La traduction automatique, la synthèse, la synchronisation et la préparation de l’aperçu sont exécutées à distance. Le premier retour indique l’envoi ou l’enregistrement de la demande, puis l’attente du serveur de traitement et son état réel.',
          'Le Centre de suivi permet de retrouver les traitements après un changement de page ou un rechargement. Ouvrez la station et la langue concernées pour utiliser les résultats. Le traitement peut continuer lorsque vous fermez le navigateur.',
          'L’atelier dispose actuellement d’un créneau de traitement distant actif à la fois. Attendez sa libération avant d’envoyer une autre demande de ce type. La progression indéterminée est normale lorsqu’aucune mesure fiable de durée restante n’est disponible.',
        ],
        links: ['jobs', 'stations', 'publication'],
      },
      {
        title: 'Réagir à un échec ou une interruption de connexion',
        steps: [
          'Lisez le message et vérifiez si la demande apparaît dans le Centre de suivi. Une réponse réseau perdue peut correspondre à un traitement déjà enregistré.',
          'Si le traitement est encore actif, laissez-le avancer ou utilisez la commande d’annulation lorsqu’elle est disponible.',
          'Après un échec confirmé, corrigez le problème indiqué, vérifiez que le brouillon est enregistré et relancez seulement les langues ou les tâches nécessaires depuis leurs commandes habituelles.',
          'Si la sauvegarde est incertaine, vérifiez l’état du brouillon, puis utilisez Réessayer la sauvegarde si cette commande est proposée. Exportez votre travail avant toute reconnexion ou opération de récupération.',
        ],
        paragraphs: [
          'En cas d’erreur de média, vérifiez le format, la capacité de stockage et la présence du fichier. Si une proposition est incompatible, vérifiez le texte et l’audio de référence actuels.',
          'Une préécoute expirée peut être régénérée au besoin. Une préparation d’aperçu échouée peut être demandée à nouveau après avoir compris et corrigé la cause de l’échec.',
        ],
        links: ['jobs', 'stations', 'backups'],
      },
      {
        title: 'Faire une recette de découverte sans toucher au site public',
        steps: [
          'Connectez-vous et visitez les pages du menu. Vérifiez les informations du Tableau de bord et la recherche et les filtres de la bibliothèque de stations.',
          'Ouvrez une station, sélectionnez ses différents espaces et les langues. Examinez le catalogue de médias et les statuts sans enregistrer de modification historique.',
          'Consultez le Centre de suivi et ouvrez les résultats disponibles. Vérifiez que vous retrouvez les traitements après navigation et rechargement.',
          'Consultez la version publiée et, si un aperçu autorisé est déjà prêt, ouvrez son aperçu privé. Examinez les commandes de publication et de restauration sans les exécuter.',
          'Ouvrez les paramètres du musée, les statistiques et leurs filtres. Consultez les mécanismes de sauvegarde et le présent guide sur ordinateur puis sur mobile.',
        ],
        warning: 'Pour une recette qui modifie du contenu, utilisez une station fictive isolée et une sauvegarde vérifiée du brouillon actuel. Coordonnez la restauration du brouillon avec les autres administrateurs pour préserver leur travail.',
        links: ['dashboard', 'stations', 'jobs', 'publication', 'backups'],
      },
    ],
  },
];

const normalized = (value) => value.normalize('NFD').replace(/\p{M}/gu, '').toLocaleLowerCase('fr');

export function guideTopics(categoryId, query = '') {
  const terms = normalized(query).trim().split(/\s+/).filter(Boolean);
  return categories.flatMap(({ id, title, topics }) =>
    topics
      .filter((topic) => {
        if (!terms.length) return id === categoryId;
        const searchable = normalized([
          title, topic.title, ...(topic.paragraphs ?? []), ...(topic.steps ?? []), topic.warning ?? '',
          ...(topic.links ?? []).map((route) => routes[route]),
        ].join(' '));
        return terms.every((term) => searchable.includes(term));
      })
      .map((topic) => ({ ...topic, category: title })),
  );
}

export function initGuide(container) {
  const doc = container.ownerDocument;
  const node = (tag, text) => {
    const element = doc.createElement(tag);
    if (text !== undefined) element.textContent = text;
    return element;
  };
  const search = node('input');
  search.type = 'search';
  search.id = 'guide-query';
  search.placeholder = 'Ex. exporter, prononciation, conflit';
  search.autocomplete = 'off';
  const label = node('label', 'Rechercher dans le guide');
  label.htmlFor = search.id;
  label.append(search);
  const searchRow = node('div');
  searchRow.className = 'guide-search';
  searchRow.append(label);
  const navigation = node('nav');
  navigation.className = 'guide-nav';
  navigation.setAttribute('aria-label', 'Sommaire du guide');
  const navTitle = node('h2', 'Sommaire');
  const navList = node('ul');
  navigation.append(navTitle, navList);
  const content = node('section');
  content.className = 'guide-content';
  content.setAttribute('aria-labelledby', 'guide-section-title');
  const heading = node('h2');
  heading.id = 'guide-section-title';
  heading.tabIndex = -1;
  const status = node('p');
  status.className = 'guide-search-status';
  status.setAttribute('role', 'status');
  const topics = node('div');
  topics.className = 'guide-topics';
  content.append(heading, status, topics);
  const layout = node('div');
  layout.className = 'guide-layout';
  layout.append(navigation, content);
  container.replaceChildren(searchRow, layout);

  let activeCategory = categories[0].id;
  const buttons = new Map();
  for (const { id, title } of categories) {
    const item = node('li');
    const button = node('button', title);
    button.type = 'button';
    button.className = 'guide-category';
    button.addEventListener('click', () => {
      activeCategory = id;
      search.value = '';
      render();
      heading.focus();
    });
    buttons.set(id, button);
    item.append(button);
    navList.append(item);
  }

  function renderTopic(topic, showCategory) {
    const article = node('article');
    article.className = 'guide-topic';
    if (showCategory) {
      const category = node('p', topic.category);
      category.className = 'guide-topic-category';
      article.append(category);
    }
    article.append(node('h3', topic.title));
    for (const paragraph of topic.paragraphs ?? []) article.append(node('p', paragraph));
    if (topic.steps?.length) {
      const list = node('ol');
      list.append(...topic.steps.map((step) => node('li', step)));
      article.append(list);
    }
    if (topic.warning) {
      const warning = node('aside');
      warning.className = 'guide-callout';
      warning.append(node('strong', 'À vérifier'), node('p', topic.warning));
      article.append(warning);
    }
    if (topic.links?.length) {
      const links = node('p');
      links.className = 'guide-links';
      for (const route of topic.links) {
        const link = node('a', routes[route]);
        link.href = '#' + route;
        links.append(link);
      }
      article.append(links);
    }
    return article;
  }

  function render() {
    const query = search.value.trim();
    for (const [id, button] of buttons) button.setAttribute('aria-pressed', String(!query && id === activeCategory));
    heading.textContent = query ? 'Résultats de recherche' : categories.find(({ id }) => id === activeCategory).title;
    const results = guideTopics(activeCategory, query);
    status.textContent = query ? (results.length ? `${results.length} résultat${results.length === 1 ? '' : 's'}` : 'Aucun résultat') : '';
    topics.replaceChildren(...results.map((topic) => renderTopic(topic, !!query)));
    if (!results.length) {
      const empty = node('p', 'Essayez un autre mot, ou choisissez une rubrique du sommaire.');
      empty.className = 'guide-empty';
      topics.append(empty);
    }
  }

  search.addEventListener('input', render);
  render();
}
