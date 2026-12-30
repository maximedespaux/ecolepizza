const express = require('express');
const cors = require('cors');
const cookieParser = require('cookie-parser');
const dotenv = require('dotenv');
const path = require('path');

dotenv.config({ path: path.join(__dirname, 'config', '.env') });

const port = process.env.PORT || 3000;
const app = express();

// N'annonce pas « Express » dans les en-têtes : un attaquant apprend d'autant moins la pile.
app.disable('x-powered-by');

// --- Routes ---
const authRoutes = require('./routes/auth.routes.js');
const userRoutes = require('./routes/user.routes.js');
const learnerRoutes = require('./routes/learner.routes.js');
const companyRoutes = require('./routes/company.routes.js');
const repRoutes = require('./routes/rep.routes.js');
const formationProgramRoutes = require('./routes/formationProgram.routes.js');
const sessionRoutes = require('./routes/session.routes.js');
const enrollmentRoutes = require('./routes/enrollment.routes.js');
const partnerRoutes = require('./routes/partner.routes.js');
const espaceRoutes = require('./routes/espace.routes.js');
const recipeRoutes = require('./routes/recipe.routes.js');
const mercurialeRoutes = require('./routes/mercuriale.routes.js');
const communityRoutes = require('./routes/community.routes.js');
const documentRoutes = require('./routes/document.routes.js');
const publicRoutes = require('./routes/public.routes.js');
const suiviRoutes = require('./routes/suivi.routes.js');
const organizationRoutes = require('./routes/organization.routes.js');
const saleRoutes = require('./routes/sale.routes.js');
const attendanceRoutes = require('./routes/attendance.routes.js');
const auditRoutes = require('./routes/audit.routes.js');
const statistiquesRoutes = require('./routes/statistiques.routes.js');
const invoiceRoutes = require('./routes/invoice.routes.js');
const notificationRoutes = require('./routes/notification.routes.js');
const memoRoutes = require('./routes/memo.routes.js');
const mailingRoutes = require('./routes/mailing.routes.js');
const inventoryRoutes = require('./routes/inventory.routes.js');
const shopRequestRoutes = require('./routes/shopRequest.routes.js');
const badgesRoutes = require('./routes/badges.routes.js');
const comptabiliteRoutes = require('./routes/comptabilite.routes.js');
const carteRoutes = require('./routes/carte.routes.js');
const quizRoutes = require('./routes/quiz.routes.js');
const questStructureRoutes = require('./routes/questStructure.routes.js');
const templateRoutes = require('./routes/template.routes.js');
const conditionRoutes = require('./routes/condition.routes.js');
const intervenantRoutes = require('./routes/intervenant.routes.js');
const equivalenceRoutes = require('./routes/equivalence.routes.js');
const emargementTemplateRoutes = require('./routes/emargementTemplate.routes.js');
const equipeRoutes = require('./routes/equipe.routes.js');
const platformRoutes = require('./routes/platform.routes.js');
const opcoRoutes = require('./routes/opco.routes.js');
const pieceRoutes = require('./routes/piece.routes.js');
const remiseRoutes = require('./routes/remise.routes.js');
const accessProfileRoutes = require('./routes/accessProfile.routes.js');
const evaluationRoutes = require('./routes/evaluation.routes.js');
const examenRoutes = require('./routes/examen.routes.js');
const notationRoutes = require('./routes/notation.routes.js');
const billingProfileRoutes = require('./routes/billingProfile.routes.js');
const eventsRoutes = require('./routes/events.routes.js');

/* --- CORS : QUI A LE DROIT D'APPELER L'API ---
 *
 * La liste vient de l'environnement, parce qu'elle change d'une machine à l'autre et qu'une
 * adresse de production n'a rien à faire dans le dépôt. Format : origines séparées par des
 * virgules, SANS barre oblique finale — le navigateur envoie `https://app.exemple.fr`, et
 * `https://app.exemple.fr/` ne lui est pas égal.
 *
 *     CORS_ORIGINS=https://app.exemple.fr
 *
 * `https://doc-gestionary.onrender.com` A ÉTÉ RETIRÉE. C'était un essai de déploiement, jamais
 * mis en service — mais l'API continuait de lui faire confiance. Une origine autorisée qu'on ne
 * contrôle plus est une porte ouverte sur un nom qui, un jour, appartiendra à quelqu'un d'autre.
 *
 * Le repli sur `localhost:5173` garde le développement fonctionnel sans réglage.
 */
const allowedOrigins = (process.env.CORS_ORIGINS || 'http://localhost:5173')
    .split(',').map((o) => o.trim().replace(/\/+$/, '')).filter(Boolean);

app.use(cors({
    origin(origin, callback) {
        if (!origin || allowedOrigins.includes(origin)) {
            callback(null, true);
        } else {
            callback(new Error('Not allowed by CORS'));
        }
    },
    credentials: true,
}));

// En-têtes de sécurité de base (sans dépendance).
/* QUI EST LE CLIENT. `req.ip` n'honore `x-forwarded-for` que si on le lui dit ici — et par
   défaut on ne lui dit pas. C'est ce qui rend le limiteur anti-force brute inviolable : sans
   proxy déclaré, l'adresse vient de la SOCKET, que le client ne choisit pas. L'en-tête, lui,
   est fourni par l'appelant : le lire sans condition permettait d'obtenir une identité neuve
   à chaque requête, donc de ne jamais atteindre aucun plafond.
   Derrière un reverse proxy (nginx, Traefik…), régler TRUST_PROXY — « 1 » pour un seul saut,
   ou une liste d'adresses. Ne l'activer QUE si un proxy réécrit vraiment l'en-tête, sinon on
   rouvre exactement le trou qu'on vient de fermer. */
app.set('trust proxy', process.env.TRUST_PROXY || false);

app.use((req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('X-Frame-Options', 'DENY');
    res.set('Referrer-Policy', 'no-referrer');
    res.set('X-Permitted-Cross-Domain-Policies', 'none');
    // L'API ne renvoie que du JSON/binaire : une CSP stricte limite l'impact
    // d'une éventuelle injection (aucun script/ressource tiers autorisé).
    res.set('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    /* RIEN NE SE MET EN CACHE PAR DÉFAUT — le pendant côté POSTE du chiffrement au repos.
       Sans en-tête, un navigateur applique une heuristique et garde volontiers sur son DISQUE
       une réponse 200 sans validateur : un contrat signé, une facture, une feuille d'émargement
       nominative restaient alors lisibles dans le cache du poste APRÈS la déconnexion — sur un
       ordinateur partagé, c'est exactement la fuite que le chiffrement en base vient de fermer.

       ICI ET PAS DANS CHAQUE CONTRÔLEUR : deux routes sur quinze le posaient, et la seizième
       l'aurait oublié. La position fermée est le défaut ; ce qui veut être gardé le DIT — la
       photo de profil et l'image de publication réécrivent cet en-tête, et `res.set` remplace.
       C'est sans coût : l'API ne sert aucune ressource statique. */
    res.set('Cache-Control', 'no-store');
    // HSTS en production (l'app est servie en HTTPS).
    if (process.env.NODE_ENV === 'production') {
        res.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
});

app.use(cookieParser());
app.use(express.json({ limit: '2mb' })); // limite la taille du corps (signatures dataURL)
app.use(express.urlencoded({ extended: true, limit: '2mb' }));

// Accès menu par utilisateur : bloque les modifications sur une rubrique en lecture seule.
const { enforceSectionMode } = require('./middlewares/sectionAccess.middleware.js');
app.use(enforceSectionMode);

// Diffusion temps réel : après toute modification réussie, notifie l'organisation (SSE).
const { broadcastMutations } = require('./middlewares/realtime.middleware.js');
app.use(broadcastMutations);

// --- Endpoints ---
app.use('/api/auth', authRoutes);
app.use('/api/user', userRoutes);
app.use('/api/stagiaires', learnerRoutes);
app.use('/api/companies', companyRoutes);
app.use('/api/rep', repRoutes);
app.use('/api/formations', formationProgramRoutes);
app.use('/api/sessions', sessionRoutes);
app.use('/api/enrollments', enrollmentRoutes);
app.use('/api/partenaires', partnerRoutes);
app.use('/api/mon-espace', espaceRoutes);
app.use('/api/recipes', recipeRoutes);
app.use('/api/mercuriale', mercurialeRoutes);
app.use('/api/community', communityRoutes);
app.use('/api/documents', documentRoutes);
app.use('/api/suivi', suiviRoutes);
app.use('/api/organisation', organizationRoutes);
app.use('/api/mailing', mailingRoutes);
app.use('/api/ventes', saleRoutes);
app.use('/api/boutique', shopRequestRoutes);
app.use('/api/attendance', attendanceRoutes);
app.use('/api/audit', auditRoutes);
app.use('/api/statistiques', statistiquesRoutes);
app.use('/api/factures', invoiceRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/memos', memoRoutes);
app.use('/api/inventaire', inventoryRoutes);
app.use('/api/badges', badgesRoutes);
app.use('/api/comptabilite', comptabiliteRoutes);
app.use('/api/carte', carteRoutes);
app.use('/api/quizzes', quizRoutes);
app.use('/api/quest', questStructureRoutes);
app.use('/api/templates', templateRoutes);
app.use('/api/conditions', conditionRoutes);
app.use('/api/intervenant', intervenantRoutes);
app.use('/api/equivalences', equivalenceRoutes);
app.use('/api/emargement-templates', emargementTemplateRoutes);
app.use('/api/equipe', equipeRoutes);
app.use('/api/platform', platformRoutes);
app.use('/api/opcos', opcoRoutes);
// Pièces justificatives fournies par le stagiaire (migration 127).
app.use('/api/pieces', pieceRoutes);
app.use('/api/remises', remiseRoutes);
/* Évaluation pratique : grille par formation, notes par dossier (migration 148). */
app.use('/api/evaluations', evaluationRoutes);
app.use('/api/examens', examenRoutes);
app.use('/api/notation', notationRoutes);
app.use('/api/access-profiles', accessProfileRoutes);
app.use('/api/emetteurs', billingProfileRoutes);
app.use('/api/events', eventsRoutes);

// PUBLIC (sans authentification) : lien de signature partageable.
app.use('/api/public', publicRoutes);

app.get('/api/health', (req, res) => res.json({ status: 'ok', service: 'impastio-api' }));

/* DERNIER MAILLON : LES ERREURS LEVÉES HORS D'UN CONTRÔLEUR.
   Il n'y en avait AUCUN. Tout ce qui échoue AVANT que le code métier ne voie la requête —
   multer refusant un fichier trop lourd, un corps JSON illisible — tombait sur le gestionnaire
   par défaut d'Express, qui répond en HTML. Le front, lui, lit du JSON : il n'y trouvait ni
   `message` ni `error` et affichait son texte de repli. « Envoi du fichier échoué » ne dit ni
   ce qui s'est passé ni quoi faire, et c'est ce qu'a vu l'école en déposant un justificatif de
   5,1 Mo sur une pièce plafonnée plus bas.

   Quatre arguments OBLIGATOIRES : c'est à l'arité qu'Express reconnaît un gestionnaire
   d'erreurs. En retirer un le transformerait en middleware ordinaire, jamais appelé — et la
   panne serait invisible, puisque tout continuerait de fonctionner sauf ce cas-ci. */
app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    const code = err && err.code;
    if (code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({ message: 'Fichier trop lourd : il dépasse la taille maximale acceptée.' });
    }
    if (code === 'LIMIT_FILE_COUNT' || code === 'LIMIT_UNEXPECTED_FILE') {
        return res.status(422).json({ message: 'Envoi refusé : trop de fichiers, ou un champ de fichier inattendu.' });
    }
    /* Corps JSON malformé : `express.json()` lève une SyntaxError avec le statut déjà posé. */
    if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
        return res.status(400).json({ message: 'Requête illisible (JSON invalide).' });
    }
    console.error('Erreur non rattrapée :', err);
    /* Le détail ne sort JAMAIS : un message d'erreur porte des chemins de fichiers, parfois des
       fragments de requête SQL. Le journal du serveur, lui, garde tout. */
    res.status(500).json({ error: 'Internal Server Error' });
});

app.listen(port, () => {
    console.log(`Impastio API en écoute sur http://localhost:${port}`);
    // Le pool est PARESSEUX (cf. config/database.js) : sans cet appel, rien ne toucherait la
    // base avant la première requête d'un utilisateur, et une panne de connexion ne se
    // découvrirait qu'à ce moment-là. On garde donc le diagnostic au démarrage, en l'assumant.
    require('./config/database.js').verifierConnexion();
    // Coordonnées de l'organisme pour le pied de page des e-mails : chargées ici (au runtime, pas
    // à l'import — sinon les tests ouvriraient une connexion) puis rafraîchies toutes les 10 min.
    const org = require('./lib/orgContext.js');
    org.charger();
    setInterval(() => org.charger(), 10 * 60 * 1000).unref?.();
    /* RELANCES D'ÉMARGEMENT — « Émargement à signer » le jour même, à chaque demi-journée commencée
       et non signée (lib/relancesEmargement.js). Toutes les cinq minutes : l'alerte arrive au
       plus tard cinq minutes après le début du cours. Un passage peu après le démarrage, pour
       qu'un redéploiement en pleine matinée ne fasse pas attendre le suivant. Ici et pas à
       l'import, pour la même raison que ci-dessus : les tests ne doivent rien lancer. */
    const { relancerEmargements } = require('./lib/relancesEmargement.js');
    const { notify } = require('./controllers/notification.controller.js');
    const { publish } = require('./lib/events.js');
    const relancer = () => relancerEmargements({ conn: require('./config/database.js').promise(), notifier: notify, publier: publish })
        .catch((err) => console.error('Relances d\u2019émargement :', err.message));
    setTimeout(relancer, 30 * 1000).unref?.();
    setInterval(relancer, 5 * 60 * 1000).unref?.();

    /* LA VEILLE SE CLÔT — une case d'émargement vide ne s'imprime « Non signé » qu'une fois son jour
       passé, et la feuille archivée ne se refait qu'à chaque signature : sans ce passage, le coffre
       gardait les cases blanches du dernier jour d'une session (lib/emargement.js, `cloreLaVeille`).
       Toutes les heures ; la fonction ne travaille qu'une fois par veille. */
    const { cloreLaVeille } = require('./lib/emargement.js');
    const clore = () => cloreLaVeille({ conn: require('./config/database.js').promise() })
        .then((n) => { if (n) console.log(`[émargement] ${n} feuille(s) de la veille close(s)`); })
        .catch((err) => console.error('Clôture de la veille :', err.message));
    setTimeout(clore, 2 * 60 * 1000).unref?.();
    setInterval(clore, 60 * 60 * 1000).unref?.();

    /* « FORMATION À VALIDER » — un dossier à 100 %, session terminée, dont la formation n'est
       pas encore marquée terminée (lib/relancesFinFormation.js). TOUTES LES SIX HEURES : la
       question ne change qu'une fois par jour, et une alerte posée reste jusqu'à ce qu'on la
       lise — repasser plus souvent ne ferait que relire la base pour rien. Une seule alerte par
       dossier, et seulement sur les sessions terminées dans les 45 derniers jours : sans cette
       fenêtre, le premier passage poserait des années de dossiers d'un coup. */
    const { relancerFinFormation } = require('./lib/relancesFinFormation.js');
    const relancerFin = () => relancerFinFormation({ conn: require('./config/database.js').promise(), notifier: notify })
        .then((n) => { if (n) console.log(`[formations] ${n} formation(s) à valider signalée(s)`); })
        .catch((err) => console.error('Formations à valider :', err.message));
    setTimeout(relancerFin, 90 * 1000).unref?.();
    setInterval(relancerFin, 6 * 60 * 60 * 1000).unref?.();

    /* ENVOIS PROGRAMMÉS — « trois mois après la fin de la session » (migration 179).
       TOUTES LES TRENTE MINUTES, et non toutes les cinq : la granularité d'une règle est le
       JOUR. Repasser plus souvent ne ferait qu'interroger la base pour rien ; repasser moins
       souvent retarderait d'autant un message attendu le matin. Le passage rattrape les jours
       manqués (fenêtre de `depuis` à aujourd'hui), si bien qu'un serveur arrêté une nuit ne perd
       aucun envoi. Premier passage deux minutes après le démarrage, pour ne pas peser sur le
       redéploiement lui-même. */
    const { passerLesReglesMail } = require('./lib/passageMailsProgrammes.js');
    /* LE MÊME ENVOYEUR que le crochet des règles de document (lib/envoiGroupe.js) : le texte est écrit
       par l'école, les images citées sont attachées, et le Reply-To est l'adresse de l'école — une
       relance « trois mois après la fin » appelle une réponse. Pas de `kind` : une règle est SON envoi,
       arrêté par son propre interrupteur « active », pas par ceux des cinq e-mails du code (138). */
    const { construireEnvoyeur } = require('./lib/envoiGroupe.js');
    const passerMails = () => passerLesReglesMail({
        conn: require('./config/database.js').promise(),
        orgName: org.orgInfo().short_name || org.orgInfo().legal_name || null,
        envoyer: construireEnvoyeur(),
    }).then((r) => { if (r.envoyes || r.echecs) console.log(`[mailing] ${r.envoyes} envoyé(s), ${r.echecs} échec(s)`); })
        .catch((err) => console.error('Envois programmés :', err.message));
    setTimeout(passerMails, 2 * 60 * 1000).unref?.();
    setInterval(passerMails, 30 * 60 * 1000).unref?.();

    /* ÉVALUATIONS À FROID — pousser un QCM (et sa notification à lien direct) quelques mois après la
       FIN de la formation (migration 219). Même cadence et même envoyeur que les envois programmés ;
       l'anti-doublon est l'existence du QCM dans l'espace du stagiaire, et sans la colonne le passage
       sort sans rien faire. Premier passage trois minutes après le démarrage. */
    const { passerLesQcmFroids } = require('./lib/passageQcmFroid.js');
    const passerFroids = () => passerLesQcmFroids({
        conn: require('./config/database.js').promise(),
        orgName: org.orgInfo().short_name || org.orgInfo().legal_name || null,
        envoyer: construireEnvoyeur(),
    }).then((r) => { if (r.qcm || r.envoyes || r.echecs) console.log(`[éval à froid] ${r.qcm} QCM poussé(s), ${r.envoyes} notif(s), ${r.echecs} échec(s)`); })
        .catch((err) => console.error('Évaluations à froid :', err.message));
    setTimeout(passerFroids, 3 * 60 * 1000).unref?.();
    setInterval(passerFroids, 30 * 60 * 1000).unref?.();

    /* PROFILS DÉSACTIVÉS — un stagiaire qui a demandé la désactivation de son profil et ne s'est pas
       reconnecté depuis 15 SEMAINES voit ses données non essentielles supprimées et son accès coupé
       (migration 199, lib/purgeComptesDesactives.js). UNE FOIS PAR JOUR : le délai se compte en
       semaines, repasser plus souvent n'avancerait rien. Premier passage trois minutes après le
       démarrage. Sans la colonne, le passage sort sans rien faire. */
    const { purgerComptesDesactives } = require('./lib/purgeComptesDesactives.js');
    const purgerDesactives = () => purgerComptesDesactives({ conn: require('./config/database.js').promise() })
        .then((n) => { if (n) console.log(`[désactivation] ${n} profil(s) purgé(s) et désactivé(s)`); })
        .catch((err) => console.error('Purge des profils désactivés :', err.message));
    setTimeout(purgerDesactives, 3 * 60 * 1000).unref?.();
    setInterval(purgerDesactives, 24 * 60 * 60 * 1000).unref?.();

    /* MÉMOS FAITS — un pense-bête coché « fait » est SUPPRIMÉ, en base, UN JOUR plus tard (lui, ses
       liens et pièces jointes par cascade ; lib/purgeMemosFaits.js). Décocher le remet à faire et l'y
       soustrait. TOUTES LES HEURES, non une fois par jour : le délai se compte en jours, mais un
       passage horaire colle au « 1 jour après » sans peser. Premier passage quatre minutes après le
       démarrage. Sans la table (migration 176 non jouée), le passage ne fait rien. */
    const { purgerMemosFaits } = require('./lib/purgeMemosFaits.js');
    const purgerMemos = () => purgerMemosFaits({ conn: require('./config/database.js').promise() })
        .then((n) => { if (n) console.log(`[mémos] ${n} mémo(s) fait(s) supprimé(s)`); })
        .catch((err) => console.error('Purge des mémos faits :', err.message));
    setTimeout(purgerMemos, 4 * 60 * 1000).unref?.();
    setInterval(purgerMemos, 60 * 60 * 1000).unref?.();
});
