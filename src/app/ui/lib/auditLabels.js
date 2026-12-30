/**
 * Traduit les codes techniques du journal d'audit en libellés lisibles.
 *
 * POURQUOI ÇA VIT ICI, ET PAS EN BASE. Le journal enregistre un code stable — `invoice.facturx`,
 * `sale.checkout` — parce qu'une trace d'audit ne doit jamais changer de sens après coup : ce
 * qui a été écrit reste écrit. Mais un code stable n'est pas fait pour être lu par un humain.
 * La traduction est une affaire d'affichage, elle appartient donc à l'interface. On garde la
 * vérité en base, on la rend lisible à l'écran — les deux ne sont pas le même métier.
 *
 * La table précédente ne couvrait que 8 codes sur 64. Tout le reste tombait sur le code brut :
 * l'écran affichait « invoice.facturx », « emargement_template.update », « accessprofile.system »
 * — exactement ce qu'un journal est censé éviter, puisqu'il existe pour être relu.
 *
 * Les tons suivent la NATURE de l'action, pas son sujet : une suppression est rouge où qu'elle
 * arrive, un envoi est bleu. La couleur doit répondre « dois-je m'en inquiéter ? » d'un coup
 * d'œil, avant même la lecture du libellé.
 */

/* Tons du composant Badge : g vert (positif) · a ambre (modification) · r rouge (destructif)
   · b bleu (émission / envoi) · n neutre. */
const G = 'g'; const A = 'a'; const R = 'r'; const B = 'b'; const N = 'n';

/** action → [libellé, ton]. La clé est le code exact posé par logAudit. */
const ACTION_LABEL = {
    // Documents de dossier
    'document.create': ['Document préparé', N],
    /* « EN Word », « EN PDF » plutôt qu'entre parenthèses : la cloche ajoute le NOM du document
       entre parenthèses (« Document généré en PDF (Convention de formation) ») — deux parenthèses
       de suite se lisaient mal (2026-09-28). */
    'document.docx': ['Document généré en Word', B],
    'document.pdf': ['Document généré en PDF', B],
    'document.preuve': ['Attestation de signature téléchargée', B],
    'document.send': ['Document envoyé', B],
    'document.sign': ['Document signé', G],
    'document.saisies': ['Zones à remplir complétées', G],
    /* IMPORTÉ, et le libellé le dit. L'étape passe à SIGNÉ et compte dans la conformité, mais
       aucune signature électronique n'a eu lieu ici : « Document signé » au journal effacerait
       justement la distinction que l'import doit préserver. */
    'document.import': ['Document reçu et importé', B],
    // Étape avancée SANS document ni signature (CGV, livret d'accueil remis) — jamais « signé ».
    'document.marque_fait': ['Étape marquée faite', B],
    'document.sign_link': ['Lien de signature émis', B],
    /* Document de SESSION envoyé à un intervenant externe pour signature (contrat d'hygiène…).
       Journalisé des deux côtés : l'envoi engage l'organisme, la signature engage l'intervenant. */
    'document.session_externe': ['Document envoyé à un intervenant', G],
    'document.sign_externe': ['Document signé par un intervenant', G],
    'document.delete': ['Document supprimé', R],
    'enrollment.delete': ['Stagiaire retiré d\'une session', R],
    // Le suivi du règlement (acompte / solde) saisi à la main sur la fiche stagiaire (2026-09-30).
    'enrollment.reglement': ['Règlement d\'un dossier mis à jour', A],

    // Facturation et ventes
    'invoice.create': ['Facture créée', G],
    // Le modèle et le règlement posés sur un brouillon avant de l'émettre (2026-09-28).
    'invoice.completer': ['Brouillon de facture complété', A],
    'invoice.facturx': ['Facture Factur-X téléchargée', B],
    // La suppression ne laissait aucune trace ; son numéro peut ressortir sur un autre document.
    'invoice.delete': ['Facture supprimée', R],
    'payment.record': ['Paiement enregistré', G],
    'sale.create': ['Vente enregistrée', G],
    'sale.checkout': ['Vente encaissée', G],

    // Inventaire
    'inventory.create': ['Article ajouté à l\'inventaire', G],
    'inventory.sell': ['Article vendu', A],

    // Émargements
    'attendance.generate': ['Émargement généré', B],
    'attendance.sign': ['Émargement signé', G],
    // La demi-journée suit entre parenthèses (« RS7404 · 14/09 matin ») : elle dit déjà l'émargement.
    'attendance.rattrapage': ['Présence rattrapée par l\'école', A],
    'attendance.resign': ['Signature d\'émargement refaite', A],
    'emargement.regenerate': ['Émargement régénéré', A],
    'intervenant.emargement.sign': ['Émargement signé par un intervenant', G],
    'emargement_template.create': ['Modèle d\'émargement créé', G],
    'emargement_template.update': ['Modèle d\'émargement modifié', A],
    'emargement_template.delete': ['Modèle d\'émargement supprimé', R],

    // Modèles de documents
    'template.save': ['Modèle enregistré', A],
    'template.upload': ['Modèle importé', G],
    'template.duplicate': ['Modèle dupliqué', G],
    /* LA FONCTIONNALITÉ A ÉTÉ RETIRÉE (2026-09-09), PAS SON LIBELLÉ. Plus aucun code
       « template.rename » ne sera écrit, mais ceux DÉJÀ inscrits au journal le resteront : une
       trace d'audit ne se réécrit pas. Supprimer l'entrée rendrait ces lignes-là illisibles —
       exactement ce qu'un journal existe pour empêcher. */
    'template.rename': ['Identifiant de modèle renommé', A],
    'template.reorder': ['Modèles réordonnés', A],
    'template.delete': ['Modèle supprimé', R],
    'template.reset': ['Modèle revenu à sa version d\'origine', A],
    'template.customTokens': ['Jetons personnalisés modifiés', A],

    /* Remise à zéro de la progression Pizza Quest. ROUGE : elle détruit les étoiles ET les
       cadres qui en découlent, sans retour possible. Elle ne peut viser que soi — le serveur
       prend l'identité du compte connecté — mais elle mérite une trace : c'est la seule
       opération de l'espace stagiaire qui efface un acquis. */
    'quest.reset': ['Progression Pizza Quest effacée', R],

    // Conditions et champs de document
    'condition.create': ['Condition créée', G],
    'condition.update': ['Condition modifiée', A],
    'condition.delete': ['Condition supprimée', R],
    'condition_field.save': ['Champs de document modifiés', A],
    'equivalence.create': ['Équivalence créée', G],
    'equivalence.update': ['Équivalence modifiée', A],
    'equivalence.delete': ['Équivalence supprimée', R],

    // Sessions et intervenants
    'session.create': ['Session planifiée', G],
    'session.intervenant.add': ['Intervenant ajouté à une session', G],
    'session.intervenant.slots': ['Créneaux d\'intervenant modifiés', A],
    'session.intervenant.remove': ['Intervenant retiré d\'une session', R],

    // Stagiaires et équipe
    'learner.create': ['Stagiaire ajouté', G],
    /* L'identifiant de connexion a suivi la correction de l'e-mail sur la fiche. Journalisé
       parce qu'on change LA CLÉ D'ENTRÉE de quelqu'un dans l'application : si la personne ne
       peut plus se connecter demain, c'est la première ligne à regarder. */
    'learner.account_email': ['E-mail de connexion mis à jour', G],
    'equipe.convert': ['Membre converti en stagiaire', A],
    'equipe.revert_stagiaire': ['Retour au statut stagiaire', A],

    // Comptabilité
    'expense.create': ['Dépense ajoutée', G],
    'expense.delete': ['Dépense supprimée', R],
    'revenueextra.create': ['Recette annexe ajoutée', G],
    'revenueextra.update': ['Recette annexe modifiée', A],
    'revenueextra.delete': ['Recette annexe supprimée', R],
    'accountingsettings.update': ['Réglages comptables modifiés', A],

    // Partenaires (OPCO, financeurs)
    'partner.create': ['Partenaire créé', G],
    'partner.update': ['Partenaire modifié', A],
    'partner.delete': ['Partenaire supprimé', R],
    /* CES TROIS-LÀ NE PARLENT PAS DU PARTENAIRE, MAIS DE DONNÉES PERSONNELLES.
       `partner_disclosure.create` se lisait « Partenaire créé » — mot pour mot le libellé de
       `partner.create`. Or c'est l'ENVOI EFFECTIF des coordonnées de stagiaires consentants à
       une entreprise : l'événement RGPD le plus lourd du journal, rendu indiscernable d'une
       création de fiche. Les deux `partner.destinataire.*`, eux, ne se lisaient pas du tout
       (code brut à l'écran) : ils disent qui a le droit de recevoir ces coordonnées. */
    'partner_disclosure.create': ['Coordonnées transmises à un partenaire', B],
    'partner.destinataire.oui': ['Partenaire déclaré destinataire de données', A],
    'partner.destinataire.non': ['Partenaire retiré des destinataires', N],
    'partner.contribution.create': ['Financement enregistré', G],
    'partner.contribution.delete': ['Financement supprimé', R],
    // Catalogue vendu par un partenaire, visible des stagiaires : ces prix les engagent, donc
    // leurs modifications se tracent comme le reste.
    'partner.product.create': ['Produit partenaire ajouté', G],
    'partner.product.update': ['Produit partenaire modifié', A],
    'partner.product.delete': ['Produit partenaire retiré', R],
    'opco.create': ['OPCO créé', G],

    // Quiz
    /* « QCM » et non « Quiz » : c'est le mot de l'interface (menu « Modèles de QCM », page
       « Résultats QCM »), et le journal parlait seul sa propre langue. */
    'quiz.create': ['QCM créé', G],
    'quiz.save': ['QCM enregistré', A],
    'quiz.duplicate': ['QCM dupliqué', G],
    'quiz.submit': ['QCM passé par un stagiaire', N],
    'quiz.send': ['QCM envoyé', B],
    'quiz.response_delete': ['Réponse QCM supprimée', R],

    /* Pièces justificatives fournies par le STAGIAIRE — le sens inverse du reste. Le dépôt et
       la vérification se tracent : ce sont des copies de pièces d'identité, et « qui a vu quoi,
       quand » est précisément ce qu'un contrôle demandera. La suppression d'un fichier est en
       ROUGE et non en neutre : rien ne s'efface de lui-même (règle de conservation tranchée le
       2026-09-15), ce retrait EST la purge manuelle — elle doit se repérer d'un coup d'œil dans
       le journal. */
    /* « Pièce justificative créée » laissait croire qu'un stagiaire venait d'en déposer une.
       Ce sont les TYPES de pièces (carte d'identité, RIB…) que l'organisme paramètre, avec leur
       poids maximum et leurs formats — le dépôt, lui, c'est `piece.depot`. */
    'piecetype.create': ['Type de pièce créé', G],
    'piecetype.update': ['Type de pièce modifié', A],
    'piecetype.delete': ['Type de pièce supprimé', R],
    /* Évaluation pratique (migration 148). La GRILLE est un réglage — on y fixe le barème ;
       la NOTE est un résultat d'examen, qui appartient à un stagiaire. */
    'evaluation.grille': ['Grille d\'évaluation enregistrée', A],
    'evaluation.grille.retrait': ['Grille d\'évaluation retirée', A],
    'evaluation.note': ['Note d\'évaluation saisie', B],
    'evaluation.verdict': ['Avis du jury enregistré', B],
    'evaluation.cloture': ['Évaluation du jury clôturée', B],
    'examen.commission': ['Commission de délibération enregistrée', A],
    'examen.decision': ['Décision de jury enregistrée', B],
    'examen.cloture': ['Commission de délibération clôturée', B],
    'examen.numero': ['Numéro de certification attribué', B],
    'examen.pv': ['Procès-verbal de jury édité', B],
    'piece.depot': ['Pièce déposée', B],
    'piece.validee': ['Pièce validée', G],
    'piece.refusee': ['Pièce refusée', R],
    'piece.fichier_supprime': ['Fichier de pièce supprimé', R],

    /* REMISES (migration 160) — le sens inverse des pièces : l'école remet un document nominatif
       au stagiaire, qui en accuse réception. « Remis » et « reçu » sont deux événements
       DISTINCTS, et c'est tout l'intérêt : déposer n'est pas remettre. Les confondre en une
       seule ligne de journal effacerait la seule chose qu'un contrôle vient y lire. */
    'remise.depot': ['Document remis au stagiaire', B],
    'remise.accusee': ['Réception confirmée par le stagiaire', G],
    'remise.fichier_supprime': ['Document remis retiré', R],
    /* Les deux sens du même geste. « Écartée » n'est pas « supprimée » : rien n'est effacé,
       l'étape sort seulement du décompte pour cette personne-là. */
    'remise.sans_objet': ['Remise écartée pour ce stagiaire', A],
    'remise.reintegree': ['Remise réintégrée au dossier', A],
    'remise_type.create': ['Type de remise créé', A],
    'remise_type.update': ['Type de remise modifié', A],
    'remise_type.delete': ['Type de remise supprimé', R],

    /* Communauté — modération. Ces trois codes ne sont posés que quand on agit sur le message
       d'UN AUTRE : supprimer sa propre publication ne regarde personne. Rouge pour les deux
       suppressions — irréversibles, les réponses et l'image partent par cascade ; ambre pour la
       correction, qui met des mots dans la bouche de quelqu'un sans rien détruire. */
    'community.post_supprime': ['Publication supprimée (modération)', R],
    'community.reponse_supprimee': ['Réponse supprimée (modération)', R],
    'community.post_modifie': ['Publication corrigée (modération)', A],

    /* Newsletter — le stagiaire règle lui-même la réception des actualités par e-mail (opt-out).
       Comme un consentement : vert pour l'inscription, ambre pour le retrait. La désinscription par
       le lien de l'e-mail, elle, n'a pas de compte et ne passe donc pas par le journal — la preuve
       vit au registre des consentements. */
    'newsletter.inscrit': ['Inscription à la newsletter', G],
    'newsletter.desinscrit': ['Désinscription de la newsletter', A],

    /* Communauté — modération. Retirer la publication de quelqu'un doit laisser une trace
       lisible : « fiche retirée » et non un code, sinon le journal ne sert qu'à qui l'a écrit.
       Le ton est ROUGE comme les suppressions, sans en être une : la fiche redevient privée,
       son auteur la garde. C'est bien un retrait de la vue de tous. */
    'recipe.unshare': ['Fiche retirée de la communauté', R], // gardé : d'anciennes lignes l'emploient
    /* Depuis le 2026-10-14, la modération SUPPRIME la fiche (retirée de la communauté ET des fiches
       de l'auteur) au lieu de la dépublier — d'où ce code, posé par deleteRecipe en modération. */
    'recipe.delete': ['Fiche technique supprimée (modération)', R],
    /* Depuis le 2026-10-15, un membre qui modère peut aussi CORRIGER la fiche d'un autre
       (updateRecipe en modération) — même règle que la suppression ; la trace le dit. */
    'recipe.update': ['Fiche technique modifiée (modération)', R],

    // Organisme et accès
    'organization.update': ['Organisme modifié', A],
    'mail.modele': ['Texte d\'un e-mail automatique modifié', A],
    'mail.modele.defaut': ['E-mail automatique revenu au texte d\'origine', A],
    'mail.envoi': ['E-mail envoyé à un groupe', A],
    'mail.envoi.suppression': ['Envoi de groupe retiré de l\'historique', A],
    'mail.regle': ['Envoi programmé enregistré', A],
    'mail.regle.suppression': ['Envoi programmé supprimé', A],
    'mail.image': ['Image ajoutée au mailing', A],
    'mail.image.suppression': ['Image du mailing supprimée', A],
    'mail.signature': ['Signature des e-mails modifiée', A],
    'organization.locations': ['Lieux de formation modifiés', A],
    'accessprofile.create': ['Profil d\'accès créé', G],
    'accessprofile.system': ['Profil d\'accès système modifié', A],
    'platform.org.create': ['Organisme créé (plateforme)', G],

    // Entités émettrices (identités de facturation)
    'billing_profile.create': ['Entité émettrice créée', G],
    'billing_profile.update': ['Entité émettrice modifiée', A],
    'billing_profile.default': ['Entité émettrice par défaut modifiée', A],
    // Le prochain numéro ramené juste après le dernier document existant (2026-09-30).
    'billing_profile.compteur': ['Numérotation d\'une entité reprise', A],
    'billing_profile.delete': ['Entité émettrice supprimée', R],

    // Archives
    'archive.bulk_delete': ['Archives supprimées en lot', R],
    /* Bleu, pas vert : rien n'est créé ni modifié, mais des copies — pièces d'identité comprises —
       sortent du coffre. La ligne doit se remarquer dans le journal sans passer pour une alerte. */
    'archive.export': ['Archive ZIP téléchargée', B],
    // Des fichiers ajoutés au dossier d'un stagiaire depuis Suivi Qualiopi → Archives (2026-09-28).
    'archive.dossier': ['Fichier ajouté aux archives du stagiaire', G],
    'archivetree.save': ["Arborescence d'archivage enregistrée", A],
};

/**
 * Verbes génériques, désambiguïsés par l'entité.
 *
 * Certaines actions sont enregistrées sous un simple `CREATE` / `UPDATE` / `DELETE` : seule
 * l'entité dit de quoi il s'agit. « CREATE » seul n'apprend rien ; « Chapitre créé » si.
 */
/**
 * CODES CONSTRUITS À L'EXÉCUTION — reconnus par leur PRÉFIXE, faute de pouvoir être énumérés.
 *
 * Trois points d'appel fabriquent leur code au vol : `consent.${accorde ? 'accorde' : 'refuse'}`
 * suivi de la finalité, parfois de la source (« consent.accorde.partenaires.espace »). Aucune
 * table exhaustive n'est possible — une finalité ajoutée demain en créerait deux de plus.
 *
 * Sans cette règle, le repli affichait le CODE BRUT : un consentement RGPD, c'est-à-dire la
 * pièce qui prouve qu'un stagiaire a dit oui ou non à la transmission de ses coordonnées,
 * s'écrivait « consent.refuse.partenaires » dans le journal. Illisible là où il faut justement
 * pouvoir relire.
 *
 * La finalité n'est pas reprise dans le libellé : elle varie, et « Consentement accordé » suffit
 * à l'écran — le journal garde le code entier, lui, qui reste la trace exacte.
 */
const PREFIXE = [
    ['consent.accorde.', ['Consentement accordé', G]],
    ['consent.refuse.', ['Consentement refusé', A]],
];

const VERBE = {
    CREATE: ['créé', G], UPDATE: ['modifié', A], DELETE: ['supprimé', R],
};

/**
 * Verbes reconnus dans un code de la forme `entité.verbe`.
 *
 * `VERBE` ci-dessus n'est indexé que sur des actions NUES (« CREATE », « UPDATE »…), jamais
 * sur la forme composée que produit la majeure partie du journal. Résultat : tout code non
 * nommé un à un dans ACTION_LABEL retombait sur son écriture brute — on lisait
 * « template.rename » dans l'activité récente du tableau de bord.
 *
 * Ce dernier repli travaille sur le SUFFIXE, ce qui rend lisible tout code ajouté demain sans
 * qu'il faille penser à l'inscrire quelque part.
 */
const SUFFIXE = {
    create: ['créé', G], add: ['ajouté', G], save: ['enregistré', G], update: ['modifié', A],
    edit: ['modifié', A], rename: ['renommé', A], duplicate: ['dupliqué', B], copy: ['dupliqué', B],
    delete: ['supprimé', R], remove: ['retiré', R], purge: ['purgé', R],
    send: ['envoyé', B], download: ['téléchargé', B], export: ['exporté', B], import: ['importé', B],
    sign: ['signé', G], cancel: ['annulé', R], restore: ['restauré', G],
    open: ['ouvert', N], close: ['clôturé', N], read: ['consulté', N],
};

/** entité technique → nom lisible, et son genre (pour accorder le participe). */
const ENTITY_LABEL = {
    // La remise à zéro de Pizza Quest vise le STAGIAIRE lui-même : c'est sa progression qui
    // disparaît, pas un objet qu'il possède.
    Learner: ['Stagiaire', 'm'],
    Company: ['Entreprise', 'f'],
    CommunityPost: ['Publication', 'f'],
    CommunityAnswer: ['Réponse', 'f'],
    PieceType: ['Type de pièce', 'm'],
    PieceDepot: ['Dépôt de pièce', 'm'],
    RemiseType: ['Type de remise', 'm'],
    RemiseDocument: ['Document remis', 'm'],
    EvaluationGrille: ['Grille d\'évaluation', 'f'],
    EvaluationNote: ['Note d\'évaluation', 'f'],
    EvaluationVerdict: ['Avis du jury', 'm'],
    ExamSession: ['Commission de délibération', 'f'],
    Recipe: ['Fiche technique', 'f'],
    Invoice: ['Facture', 'f'],
    MaterialSale: ['Vente de matériel', 'f'],
    InventoryItem: ['Article d\'inventaire', 'm'],
    GeneratedDocument: ['Document', 'm'],
    DocumentTemplate: ['Modèle de document', 'm'],
    DocumentCondition: ['Condition de document', 'f'],
    DocumentEquivalence: ['Équivalence de document', 'f'],
    ConditionField: ['Champ de document', 'm'],
    EmargementTemplate: ['Modèle d\'émargement', 'm'],
    AttendanceSheet: ['Feuille d\'émargement', 'f'],
    AttendanceRecord: ['Présence (émargement)', 'f'],
    TrainingSession: ['Session de formation', 'f'],
    Quiz: ['QCM', 'm'],
    QuizResponse: ['Réponse QCM', 'f'],
    Expense: ['Dépense', 'f'],
    RevenueExtra: ['Recette annexe', 'f'],
    AccountingSettings: ['Réglages comptables', 'm'],
    Partner: ['Partenaire', 'm'],
    PartnerContribution: ['Financement', 'm'],
    PartnerProduct: ['Produit partenaire', 'm'],
    partner_category: ['Catégorie de partenaire', 'f'],
    Opco: ['OPCO', 'm'],
    Organization: ['Organisme', 'm'],
    MailModele: ['Modèle d\'e-mail', 'm'],
    MailEnvoi: ['Envoi groupé', 'm'],
    MailRegle: ['Envoi programmé', 'm'],
    MailImage: ['Image de mailing', 'f'],
    AccessProfile: ['Profil d\'accès', 'm'],
    BillingProfile: ['Entité émettrice', 'f'],
    Archive: ['Archive', 'f'],
    User: ['Membre', 'm'],
    quest_category: ['Catégorie (Pizza Quest)', 'f'],
    quest_chapter: ['Chapitre (Pizza Quest)', 'm'],
    quest_difficulty: ['Difficulté (Pizza Quest)', 'f'],
    quest_prerequisite: ['Prérequis (Pizza Quest)', 'm'],
    quest_question: ['Question (Pizza Quest)', 'f'],
};

/**
 * Libellé et ton d'une ligne d'audit.
 *
 * L'ordre compte : un code explicite prime toujours sur le verbe générique. Ce n'est qu'à
 * défaut qu'on compose « <Entité> <verbe accordé> », et en dernier recours qu'on rend le code
 * brut — pour qu'un code AJOUTÉ demain reste lisible tel quel plutôt que de disparaître.
 *
 * @returns {{ label: string, tone: string }}
 */
function auditLabel(action, entity) {
    const exact = ACTION_LABEL[action];
    if (exact) return { label: exact[0], tone: exact[1] };

    // Familles à code variable (cf. PREFIXE) — avant les règles génériques, qui découpent sur
    // les points et prendraient la finalité pour un verbe.
    const pre = PREFIXE.find(([p]) => String(action || '').startsWith(p));
    if (pre) return { label: pre[1][0], tone: pre[1][1] };

    const v = VERBE[action];
    if (v) {
        const [nomEntite, genre] = ENTITY_LABEL[entity] || [entity || 'Élément', 'm'];
        const [participe, ton] = v;
        // Accord du participe au féminin : « créé » → « créée ».
        const accorde = genre === 'f' ? `${participe}e` : participe;
        return { label: `${nomEntite} ${accorde}`, tone: ton };
    }

    // Dernier repli : décomposer `entité.verbe`. C'est ce qui manquait — sans lui, tout code
    // non listé un à un s'affichait tel quel à l'écran.
    const pt = String(action || '').split('.');
    const suf = SUFFIXE[pt[pt.length - 1]];
    if (suf) {
        const [nomEntite, genre] = ENTITY_LABEL[entity] || ENTITY_LABEL[pt[0]] || [pt[0] || 'Élément', 'm'];
        const [participe, ton] = suf;
        const accorde = genre === 'f' ? `${participe}e` : participe;
        return { label: `${nomEntite} ${accorde}`, tone: ton };
    }

    return { label: action, tone: N };
}

/**
 * « Devis particulier, Convention de formation » : une liste de noms, COURTE. Jusqu'à quatre, tous ;
 * au-delà, les trois premiers et le compte du reste (« A, B, C et 5 autres »). Quatre s'écrivent en
 * entier parce que « et 1 autre » prendrait la place du nom qu'il cache.
 */
function listeCourte(noms, max = 4) {
    const l = (noms || []).filter(Boolean);
    if (l.length <= max) return l.join(', ');
    return `${l.slice(0, max - 1).join(', ')} et ${l.length - (max - 1)} autres`;
}

/**
 * LE LIBELLÉ ET CE QU'IL DÉSIGNE : « Document signé (Devis particulier) » — demandé le 2026-09-28,
 * « Document signé ×2 » ne disait pas LESQUELS. Les objets viennent du serveur
 * (lib/precisionsActivite.js) : des NOMS, jamais un libellé d'action.
 *
 * Entre parenthèses, comme l'utilisateur l'a écrit ; un libellé qui en porte déjà prend un deux-points
 * (« Publication supprimée (modération) : … »). Pas de tiret long : il a quitté l'interface le
 * 2026-08-03 (commit 5bc392e4).
 */
function avecObjets(label, objets) {
    const liste = listeCourte(objets);
    if (!liste) return label;
    return /\)$/.test(label) ? `${label}\u00a0: ${liste}` : `${label} (${liste})`;
}

/** Nom lisible d'une entité, pour la colonne de droite. Rend l'entité brute si inconnue. */
function entityLabel(entity) {
    if (!entity) return '';
    const e = ENTITY_LABEL[entity];
    return e ? e[0] : entity;
}

export { auditLabel, entityLabel, avecObjets, listeCourte, ACTION_LABEL, ENTITY_LABEL };
