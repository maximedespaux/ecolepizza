const crypto = require('crypto');
const db = require('../config/database.js');
const { logAudit } = require('../lib/audit.js');
const { sendMail, envoiPossible, appUrl } = require('../lib/mailer.js');
const orgContext = require('../lib/orgContext.js');
const {
    MODELES_MAIL, CLES_MAIL, JETONS_GROUPE, lireModeleMail, lireEnvoiGroupe, rendre,
} = require('../lib/mailsPersonnalises.js');
const { DECLENCHEURS, UNITES, SENS, phraseRegle, lireRegle } = require('../lib/mailsProgrammes.js');
const { JETONS_REGLE } = require('../lib/passageMailsProgrammes.js');
/* Les règles déclenchées par un document + le ciblage stagiaire/entreprise (migration 196). */
const { DECLENCHEURS_DOC, DECLENCHEURS_REMISE, DESTINATAIRES, estDeclencheurEvenement } = require('../lib/reglesDocument.js');
const { colonneExiste, tableExiste } = require('../lib/colonnes.js');
const { signerLienQcm, lienQcmUrl, lienQcmMarkdown } = require('../lib/lienQcm.js');
const { materialiserQcm } = require('../lib/materialiserQcm.js');
const modeles = require('../lib/mailTemplates.js');

/**
 * MAILING — les e-mails de l'école : ceux qu'elle réécrit, et ceux qu'elle écrit (2026-09-23).
 *
 * DEUX CHOSES BIEN DISTINCTES, dans un seul contrôleur parce qu'elles partagent tout le reste
 * (les jetons, le rendu, la coquille) :
 *   · les e-mails AUTOMATIQUES, dont l'école peut changer l'objet, le titre et la prose ;
 *   · un e-mail ÉCRIT À UN GROUPE, envoyé une fois, à des stagiaires choisis.
 *
 * L'ENVOI À UN GROUPE EST UN MESSAGE DE SERVICE, et l'écran le dit : convocation, rappel, document
 * à signer. Pas de démarchage — celui-là relèverait du consentement, qui a son registre et ses
 * règles (cf. lib/consentements.js), et se ferait alors avec un lien de désinscription. L'école a
 * tranché le 2026-09-23 : ce Mailing ne sert qu'aux messages liés à la formation.
 *
 * TOLÈRE LA 178 NON JOUÉE : les modèles reviennent au texte livré, et l'envoi répond 503 avec la
 * phrase qui le dit, plutôt qu'une erreur 500 qu'il faudrait aller lire dans les journaux.
 */

const MIGRATION = 'Migration 178 non jouée : les e-mails personnalisés ne sont pas encore disponibles.';
const sansTable = (err) => err && (err.code === 'ER_NO_SUCH_TABLE' || err.code === 'ER_BAD_FIELD_ERROR');
/* Un envoi à un groupe reste un geste humain : au-delà, c'est une campagne, et ce n'est pas ce
   que cet écran promet (ni ce que le SMTP de l'école encaisse d'un coup). */
const MAX_DESTINATAIRES = 200;
/* LES JETONS D'UN ENVOI DE GROUPE : les quatre d'identité + {Lien QCM}, facultatif, qui se résout
   quand on JOINT un QCM à l'envoi (il se matérialise alors dans l'espace de chaque stagiaire, comme
   une règle programmée). Sans QCM joint, le jeton reste connu mais vide. */
const JETONS_ENVOI = [...JETONS_GROUPE, 'Lien QCM'];
/* Un lien d'EXEMPLE pour l'aperçu et la relecture d'un envoi : {Lien QCM} n'est vraiment posé qu'à
   l'envoi (il vise une instance matérialisée), donc on montre où tombe « Répondre au questionnaire »
   plutôt qu'un blanc. */
const LIEN_QCM_EXEMPLE = lienQcmMarkdown(lienQcmUrl('apercu'));

/* ── LES IMAGES D'UN MESSAGE (migration 180) ────────────────────────────────────────────────
   Le texte porte des marqueurs `![légende](image:<id>)` ; on charge les images citées, et elles
   partent EN PIÈCE JOINTE avec le message (cid:), jamais par une URL que le client mail irait
   chercher — il les bloquerait, et une image distante trace qui ouvre le courrier. */
const MAX_IMAGES = 5;
const idsImages = (texte) => [...new Set(
    [...String(texte || '').matchAll(/!\[[^\]]*\]\(image:([\w-]{4,60})\)/gi)].map((m) => m[1].toLowerCase()),
)].slice(0, MAX_IMAGES);

/** Les images citées par ce texte, pour cet organisme. Table absente → aucune, sans erreur. */
async function chargerImages(conn, orgId, texte) {
    const ids = idsImages(texte);
    if (!ids.length) return [];
    try {
        const [rows] = await conn.query(
            'SELECT id, nom, mime, octets FROM mail_image WHERE organization_id = ? AND id IN (?)',
            [orgId, ids]);
        return rows;
    } catch (err) {
        if (sansTable(err)) return [];
        throw err;
    }
}

/** Les mêmes images, en pièces jointes « inline » pour nodemailer. */
const piecesImages = (images) => images.map((i) => ({
    filename: i.nom || 'image', content: i.octets, cid: `img-${i.id}`, contentDisposition: 'inline',
}));

/** GET /api/mailing/modeles — le catalogue, avec le texte de l'école là où elle en a écrit un. */
const getModeles = async (req, res) => {
    const orgId = req.user.organization_id;
    let ecrits = {};
    let disponible = true;
    try {
        const [rows] = await db.promise().query(
            'SELECT cle, objet, titre, intro, pied, updated_at FROM mail_modele WHERE organization_id = ?', [orgId]);
        ecrits = Object.fromEntries(rows.map((r) => [r.cle, r]));
    } catch (err) {
        if (!sansTable(err)) { console.error('Erreur lecture modèles mail :', err); return res.status(500).json({ error: 'Internal Server Error' }); }
        disponible = false;
    }
    res.json({
        data: CLES_MAIL.map((cle) => {
            const d = MODELES_MAIL[cle];
            const e = ecrits[cle] || null;
            return {
                cle, libelle: d.libelle, jetons: d.jetons, charpente: d.charpente,
                defauts: { objet: d.objet, titre: d.titre, intro: d.intro, pied: d.pied },
                /* `perso` DIT S'IL Y A UN TEXTE DE L'ÉCOLE, et l'écran s'en sert pour proposer
                   « revenir au texte d'origine » — sans quoi on ne saurait pas distinguer un
                   texte réécrit à l'identique d'un texte jamais touché. */
                perso: !!e,
                valeurs: e ? { objet: e.objet, titre: e.titre, intro: e.intro || '', pied: e.pied || '' }
                    : { objet: d.objet, titre: d.titre, intro: d.intro, pied: d.pied },
                modifie_le: e ? e.updated_at : null,
            };
        }),
        disponible,
        message: disponible ? null : MIGRATION,
    });
};

/** PUT /api/mailing/modeles/:cle — l'école réécrit un e-mail automatique. */
const saveModele = async (req, res) => {
    const orgId = req.user.organization_id;
    const cle = String(req.params.cle || '');
    const lu = lireModeleMail(cle, req.body || {});
    if (lu.erreur) return res.status(422).json({ message: lu.erreur });
    try {
        await db.promise().query(
            `INSERT INTO mail_modele (id, organization_id, cle, objet, titre, intro, pied, updated_by)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE objet = VALUES(objet), titre = VALUES(titre),
                    intro = VALUES(intro), pied = VALUES(pied), updated_by = VALUES(updated_by)`,
            [crypto.randomUUID(), orgId, cle, lu.valeurs.objet, lu.valeurs.titre,
                lu.valeurs.intro, lu.valeurs.pied, req.user.id]);
        /* LE CACHE EST RAFRAÎCHI TOUT DE SUITE : il l'est aussi toutes les dix minutes, mais
           attendre dix minutes pour voir sa propre correction partir donnerait l'impression que
           l'enregistrement n'a pas pris. */
        await orgContext.charger();
        logAudit(req, 'mail.modele', 'MailModele', cle);
        res.json({ data: { cle, ...lu.valeurs } });
    } catch (err) {
        if (sansTable(err)) return res.status(503).json({ message: MIGRATION });
        console.error('Erreur enregistrement modèle mail :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

/** DELETE /api/mailing/modeles/:cle — revenir au texte livré avec l'application. */
const resetModele = async (req, res) => {
    const cle = String(req.params.cle || '');
    if (!MODELES_MAIL[cle]) return res.status(422).json({ message: 'Type d’e-mail inconnu.' });
    try {
        await db.promise().query('DELETE FROM mail_modele WHERE organization_id = ? AND cle = ?',
            [req.user.organization_id, cle]);
        await orgContext.charger();
        logAudit(req, 'mail.modele.defaut', 'MailModele', cle);
        res.json({ data: { cle } });
    } catch (err) {
        if (sansTable(err)) return res.status(503).json({ message: MIGRATION });
        console.error('Erreur retour au modèle par défaut :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

/**
 * POST /api/mailing/apercu — l'e-mail tel qu'il partira, avec des valeurs d'exemple.
 *
 * L'APERÇU PASSE PAR LES MÊMES GABARITS que l'envoi réel : c'est tout l'intérêt. Un aperçu
 * reconstruit à côté montrerait un e-mail que personne ne recevra jamais.
 */
const apercu = async (req, res) => {
    const b = req.body || {};
    const orgName = orgContext.orgInfo().short_name || orgContext.orgInfo().legal_name || null;
    if (b.cle) {
        const lu = lireModeleMail(String(b.cle), b);
        if (lu.erreur) return res.status(422).json({ message: lu.erreur });
        /* ON REND AVEC LE TEXTE ENVOYÉ, pas avec celui en base : l'école regarde ce qu'elle vient
           de taper, avant d'enregistrer. D'où le passage par un cache temporaire. */
        return res.json({ data: rendreApercu(String(b.cle), lu.valeurs, orgName) });
    }
    /* L'APERÇU D'UNE RÈGLE (Envois programmés) connaît plus de jetons qu'« Écrire à un groupe » : la
       formation, la session, les dates, et {Document} pour un déclencheur de document. Sans ça,
       l'aperçu d'une règle qui porte {Document} répondait « jeton inconnu », et l'école, qui venait
       d'y glisser une image, croyait l'image en cause. */
    const estRegle = b.contexte === 'regle';
    const lu = lireEnvoiGroupe(b, estRegle ? JETONS_REGLE : JETONS_ENVOI);
    if (lu.erreur) return res.status(422).json({ message: lu.erreur });
    const valeurs = estRegle
        ? { 'Civilité': 'Madame', 'Prénom': 'Camille', Nom: 'BERGER', Organisme: orgName || 'École Pizza',
            Formation: 'Pizzaïolo Niveau I', Session: 'RS7404 du 18/05/2026',
            'Date de début': '18/05/2026', 'Date de fin': '22/05/2026', Document: 'Convention de formation',
            /* {Lien QCM} (220) n'est rempli qu'à l'envoi (il vise une vraie instance matérialisée) : à
               l'aperçu, un lien d'EXEMPLE pour que l'école VOIE où tombe « Répondre au questionnaire »,
               au lieu d'un blanc qui laisse croire que le lien manque. */
            'Lien QCM': LIEN_QCM_EXEMPLE }
        : { 'Civilité': 'Madame', 'Prénom': 'Camille', Nom: 'BERGER', Organisme: orgName || 'École Pizza',
            /* Un envoi de groupe peut AUSSI joindre un QCM : même lien d'exemple à l'aperçu. */
            'Lien QCM': LIEN_QCM_EXEMPLE };
    /* `pourApercu` : les images entrent dans le HTML en `data:`. L'aperçu vit dans une iframe en
       bac à sable — sans origine ni cookie, elle ne peut rien aller chercher à l'API. */
    const images = await chargerImages(db.promise(), req.user.organization_id, lu.valeurs.corps);
    res.json({ data: modeles.messageGroupeEmail({
        objet: rendre(lu.valeurs.objet, valeurs),
        corps: rendre(lu.valeurs.corps, valeurs),
        /* L'ADRESSE DE RÉPONSE AUSSI DANS L'APERÇU : elle décide du pied de page, et une école qui
           relit son message doit voir la phrase que le stagiaire lira. */
        orgName, images, pourApercu: true, repondreA: orgContext.orgInfo().email || null,
    }) });
};

/* Les valeurs d'exemple d'un aperçu, par type : celles que le code passe en vrai. */
const EXEMPLES = {
    credentials: { firstName: 'Camille', email: 'camille.berger@exemple.fr', password: 'Aq7-42xb', loginUrl: '' },
    reset: { firstName: 'Camille', password: 'Aq7-42xb', loginUrl: '' },
    forgot: { firstName: 'Camille', resetUrl: '' },
    security: { firstName: 'Camille', kind: 'email', detail: '', cancelUrl: '' },
    notifications: { firstName: 'Camille', title: 'Émargement à signer', body: 'La feuille du 5 octobre attend votre signature.', link: '' },
};
const GABARIT = {
    credentials: 'credentialsEmail', reset: 'resetEmail', forgot: 'resetLinkEmail',
    security: 'securityAlertEmail', notifications: 'notificationEmail',
};

function rendreApercu(cle, valeurs, orgName) {
    const url = appUrl();
    const args = { ...EXEMPLES[cle], orgName };
    for (const k of ['loginUrl', 'resetUrl', 'cancelUrl', 'link']) if (k in args) args[k] = url;
    /* LE TEXTE EN COURS DE FRAPPE PREND LE PAS, le temps de l'aperçu : on pose un modèle
       temporaire que `modeleMail` renverra, puis on le retire — même si le rendu échoue. */
    const rendu = orgContext.avecModeleTemporaire(cle, valeurs, () => modeles[GABARIT[cle]](args));
    /* Les images (logo, signature) passent en `data:` pour l'iframe de l'aperçu : un `cid:` n'y
       désigne rien (cf. logoPourApercu). Sans ça, l'aperçu des textes montrait un logo cassé. */
    return { subject: rendu.subject, html: modeles.logoPourApercu(rendu.html) };
}

/**
 * LES DESTINATAIRES D'UN ENVOI — une session, une formation, ou des stagiaires choisis.
 *
 * SANS ADRESSE, PAS DE DESTINATAIRE, et l'écran le dit plutôt que de les compter : une session de
 * douze où trois fiches n'ont pas d'e-mail enverrait neuf messages en annonçant douze.
 * LES DOUBLONS SONT ÉCARTÉS : une même personne inscrite à deux sessions d'une formation ne doit
 * pas recevoir deux fois le même message.
 */
async function resoudreCibles(conn, orgId, b) {
    const type = String(b.type || '');
    const ids = Array.isArray(b.ids) ? b.ids.filter((x) => typeof x === 'string') : [];
    if (type === 'session' && b.id) {
        const [rows] = await conn.query(
            `SELECT DISTINCT l.id, l.civility, l.first_name, l.last_name, l.email
               FROM enrollment e JOIN learner l ON l.id = e.learner_id
              WHERE e.session_id = ? AND e.organization_id = ?
              ORDER BY l.last_name, l.first_name`, [b.id, orgId]);
        const [[s]] = await conn.query(
            `SELECT p.title, p.code, DATE_FORMAT(s.start_date, '%d/%m/%Y') AS debut
               FROM training_session s LEFT JOIN training_program p ON p.id = s.program_id
              WHERE s.id = ? AND s.organization_id = ?`, [b.id, orgId]);
        return { liste: rows, cible: s ? `Session ${s.code || s.title || ''} du ${s.debut || '?'}`.trim() : 'Session' };
    }
    /* UNE SEMAINE, ET NON UNE SESSION : l'école écrit aux gens QU'ELLE A CETTE SEMAINE-LÀ
       (demandé le 2026-09-23). La semaine 38 porte deux sessions et cinq personnes ; en visant
       les sessions une par une, on écrivait deux fois — et le deuxième message, écrit dix
       minutes plus tard, ne disait jamais tout à fait la même chose que le premier.
       LE DÉDOUBLONNAGE EST DANS LE `DISTINCT` : quelqu'un d'inscrit aux deux sessions de la
       semaine ne reçoit qu'un message. */
    if (type === 'semaine' && b.semaine) {
        const annee = Number(b.annee) || new Date().getFullYear();
        const sem = Number(b.semaine) || 0;
        const [rows] = await conn.query(
            `SELECT DISTINCT l.id, l.civility, l.first_name, l.last_name, l.email
               FROM enrollment e
               JOIN training_session s ON s.id = e.session_id
               JOIN learner l ON l.id = e.learner_id
              WHERE s.year = ? AND s.week = ? AND e.organization_id = ?
              ORDER BY l.last_name, l.first_name`, [annee, sem, orgId]);
        const [[n]] = await conn.query(
            'SELECT COUNT(*) AS n FROM training_session WHERE year = ? AND week = ? AND organization_id = ?',
            [annee, sem, orgId]);
        const nb = Number((n && n.n) || 0);
        return { liste: rows, cible: `Semaine ${sem} — ${annee} (${nb} session${nb > 1 ? 's' : ''})` };
    }
    if (type === 'formation' && b.id) {
        const [rows] = await conn.query(
            `SELECT DISTINCT l.id, l.civility, l.first_name, l.last_name, l.email
               FROM enrollment e
               JOIN training_session s ON s.id = e.session_id
               JOIN learner l ON l.id = e.learner_id
              WHERE s.program_id = ? AND e.organization_id = ?
              ORDER BY l.last_name, l.first_name`, [b.id, orgId]);
        const [[p]] = await conn.query('SELECT code, title FROM training_program WHERE id = ? AND organization_id = ?',
            [b.id, orgId]);
        return { liste: rows, cible: p ? `Formation ${p.code || p.title}` : 'Formation' };
    }
    if (type === 'stagiaires' && ids.length) {
        const [rows] = await conn.query(
            `SELECT id, civility, first_name, last_name, email FROM learner
              WHERE organization_id = ? AND id IN (?) ORDER BY last_name, first_name`, [orgId, ids]);
        return { liste: rows.map((l) => ({ ...l, kind: 'stagiaire' })),
            cible: `${rows.length} stagiaire${rows.length > 1 ? 's' : ''} choisi${rows.length > 1 ? 's' : ''}` };
    }
    /* UNE ENTREPRISE : ses stagiaires ET son représentant, pour que l'école CHOISISSE à la case qui
       reçoit (demandé le 2026-10-01). « Ses stagiaires » = `learner.company_id`, le lien de la fiche
       entreprise (cf. company.controller : learner_count, liste des stagiaires) — pas l'inscription,
       qui ne dirait que ceux d'une session. Le représentant est une case de plus, pas un stagiaire :
       son adresse est celle de son espace (user.email) sinon celle de la fiche (company.email), comme
       le crochet des règles (196). Sans adresse, il n'apparaît pas — on ne coche pas un vide. */
    if (type === 'entreprise' && b.id) {
        const [stagiaires] = await conn.query(
            `SELECT id, civility, first_name, last_name, email FROM learner
              WHERE company_id = ? AND organization_id = ? ORDER BY last_name, first_name`, [b.id, orgId]);
        const [[c]] = await conn.query(
            `SELECT c.name, c.email AS cemail, u.email AS uemail,
                    c.representative_first_name AS rfirst, c.representative_name AS rlast
               FROM company c LEFT JOIN user u ON u.id = c.user_id
              WHERE c.id = ? AND c.organization_id = ?`, [b.id, orgId]);
        const liste = stagiaires.map((l) => ({ ...l, kind: 'stagiaire' }));
        const repEmail = c && (c.uemail || c.cemail);
        if (repEmail) {
            liste.push({ id: `rep:${b.id}`, first_name: (c.rfirst || ''), last_name: (c.rlast || c.name || ''),
                email: repEmail, kind: 'representant', company_id: b.id });
        }
        return { liste, cible: c ? `Entreprise ${c.name || ''}`.trim() : 'Entreprise' };
    }
    /* UNE SÉLECTION MIXTE : des stagiaires choisis un à un ET/OU des représentants d'entreprise — ce
       que l'envoi porte dès qu'on décoche une case d'un envoi « entreprise ». Un représentant n'est
       pas un `learner` : il ne se redésigne pas par un id de stagiaire mais par l'id de SON
       entreprise, réouvert ici côté serveur (jamais une adresse venue du client). */
    if (type === 'choisis') {
        const sIds = Array.isArray(b.stagiaires) ? b.stagiaires.filter((x) => typeof x === 'string') : [];
        const rIds = Array.isArray(b.representants) ? b.representants.filter((x) => typeof x === 'string') : [];
        const liste = [];
        if (sIds.length) {
            const [rows] = await conn.query(
                `SELECT id, civility, first_name, last_name, email FROM learner
                  WHERE organization_id = ? AND id IN (?) ORDER BY last_name, first_name`, [orgId, sIds]);
            for (const l of rows) liste.push({ ...l, kind: 'stagiaire' });
        }
        for (const cid of rIds) {
            const [[c]] = await conn.query(
                `SELECT c.name, c.email AS cemail, u.email AS uemail,
                        c.representative_first_name AS rfirst, c.representative_name AS rlast
                   FROM company c LEFT JOIN user u ON u.id = c.user_id
                  WHERE c.id = ? AND c.organization_id = ?`, [cid, orgId]);
            const repEmail = c && (c.uemail || c.cemail);
            if (repEmail) {
                liste.push({ id: `rep:${cid}`, first_name: (c.rfirst || ''), last_name: (c.rlast || c.name || ''),
                    email: repEmail, kind: 'representant', company_id: cid });
            }
        }
        const n = liste.length;
        return { liste, cible: `${n} destinataire${n > 1 ? 's' : ''} choisi${n > 1 ? 's' : ''}` };
    }
    /* TOUS LES STAGIAIRES (demandé le 2026-10-07), filtrés par COMPTE et par ANNÉE(S) :
       · compte = 'avec' (a un espace, `learner.user_id` rempli) / 'sans' (aucun) / 'tous' ;
       · annees = [] (toutes) ou PLUSIEURS années (2026-10-07) — on restreint alors à ceux INSCRITS à
         une session de l'une de ces années (jointure enrollment + session, `s.year IN (?)`). Le
         singulier `annee` reste accepté par repli. Le plafond d'envoi (MAX_DESTINATAIRES) s'applique
         comme à toute cible : au-delà, c'est la newsletter (migration 202) qui étale. */
    if (type === 'tous') {
        const compte = b.compte === 'avec' ? 'avec' : b.compte === 'sans' ? 'sans' : 'tous';
        let annees = Array.isArray(b.annees) ? b.annees.map(Number).filter(Number.isFinite) : [];
        if (!annees.length && Number(b.annee)) annees = [Number(b.annee)]; // repli : ancien champ unique
        annees = [...new Set(annees)].sort((a, x) => a - x);
        const where = ['l.organization_id = ?']; const params = [orgId];
        let from = 'learner l';
        if (annees.length) {
            from += ' JOIN enrollment e ON e.learner_id = l.id JOIN training_session s ON s.id = e.session_id';
            where.push('s.year IN (?)'); params.push(annees);
        }
        if (compte === 'avec') where.push('l.user_id IS NOT NULL');
        else if (compte === 'sans') where.push('l.user_id IS NULL');
        const [rows] = await conn.query(
            `SELECT DISTINCT l.id, l.civility, l.first_name, l.last_name, l.email
               FROM ${from} WHERE ${where.join(' AND ')} ORDER BY l.last_name, l.first_name`, params);
        const libCompte = compte === 'avec' ? 'avec compte' : compte === 'sans' ? 'sans compte' : 'avec et sans compte';
        const libAnnees = annees.length ? `, ${annees.join(', ')}` : '';
        return { liste: rows, cible: `Tous les stagiaires (${libCompte}${libAnnees})` };
    }
    return { liste: [], cible: '' };
}

/** POST /api/mailing/destinataires — qui recevrait ce message, avant de l'envoyer. */
const getDestinataires = async (req, res) => {
    try {
        const conn = db.promise();
        const { liste, cible } = await resoudreCibles(conn, req.user.organization_id, req.body || {});
        const avec = liste.filter((l) => l.email);
        res.json({ data: {
            cible,
            destinataires: avec.map((l) => ({ id: l.id, nom: [l.last_name, l.first_name].filter(Boolean).join(' ') || l.email,
                email: l.email, kind: l.kind || 'stagiaire', company_id: l.company_id || null })),
            /* CEUX QU'ON NE PEUT PAS JOINDRE SE DISENT AUSSI : ils sont l'information utile, pas
               un détail à masquer — c'est une fiche à compléter. */
            sans_email: liste.filter((l) => !l.email).map((l) => [l.last_name, l.first_name].filter(Boolean).join(' ')),
            envoi_possible: envoiPossible(),
            /* L'ADRESSE DE L'ÉCOLE, pour que l'écran puisse annoncer la copie — et dire qu'il n'y
               en aura pas quand l'organisme n'a pas d'adresse renseignée, plutôt que de laisser
               croire à une copie qui ne partira jamais. */
            copie_ecole: orgContext.orgInfo().email || null,
        } });
    } catch (err) {
        console.error('Erreur destinataires mailing :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

/**
 * UN DOSSIER PAR STAGIAIRE — pour matérialiser un QCM joint à un envoi de groupe.
 *
 * Un destinataire d'envoi de groupe est une PERSONNE (dédoublonnée), pas un dossier ; or un QCM se
 * pose dans l'espace d'un DOSSIER (`document_formation` → `enrollment`). On choisit donc, par
 * stagiaire : le dossier de la SESSION visée si l'envoi cible une session, celui de la FORMATION
 * visée s'il cible une formation, sinon le dossier le PLUS RÉCENT (sa formation du moment, par la
 * date de début de session). Un stagiaire sans aucun dossier — et un représentant d'entreprise —
 * n'en reçoit pas : il n'a pas d'espace de formation où poser le QCM.
 */
async function dossiersParStagiaire(conn, orgId, learnerIds, { sessionId, programId } = {}) {
    if (!learnerIds.length) return new Map();
    const where = ['e.organization_id = ?', 'e.learner_id IN (?)'];
    const params = [orgId, learnerIds];
    if (sessionId) { where.push('e.session_id = ?'); params.push(sessionId); }
    else if (programId) { where.push('s.program_id = ?'); params.push(programId); }
    const [rows] = await conn.query(
        `SELECT e.learner_id, e.id AS enrollment_id
           FROM enrollment e JOIN training_session s ON s.id = e.session_id
          WHERE ${where.join(' AND ')}
          ORDER BY s.start_date DESC, e.id DESC`, params);
    /* Le premier par stagiaire gagne (tri décroissant = le plus récent). */
    const m = new Map();
    for (const r of rows) if (!m.has(r.learner_id)) m.set(r.learner_id, r.enrollment_id);
    return m;
}

/**
 * POST /api/mailing/envoi — écrire à un groupe, une fois.
 *
 * ENVOI SÉQUENTIEL, ET ASSUMÉ. Trente e-mails partent en quelques secondes ; le parallélisme
 * ferait gagner peu et mettrait le SMTP de l'école en face d'une rafale, ce que les fournisseurs
 * traitent comme du spam. `sendMail` ne rejette jamais : chaque échec est COMPTÉ, l'envoi
 * continue, et le journal garde le nombre — un envoi à moitié parti doit se voir.
 */
const envoyerGroupe = async (req, res) => {
    const orgId = req.user.organization_id;
    const b = req.body || {};
    const lu = lireEnvoiGroupe(b, JETONS_ENVOI);
    if (lu.erreur) return res.status(422).json({ message: lu.erreur });
    /* ON PEUT JOINDRE UN QCM (comme une règle programmée) : il se matérialise dans l'espace de
       chaque stagiaire et {Lien QCM} porte son lien de réponse. Si un QCM est joint, le jeton est
       EXIGÉ — sans lui, le mail partirait sans moyen de répondre. Aucune migration : on réutilise
       `generated_document`/`document_formation`, qui existent de longue date. */
    const quizId = b.quiz_id ? String(b.quiz_id) : null;
    if (quizId && !/\{\s*Lien QCM\s*\}/.test(`${lu.valeurs.objet}\n${lu.valeurs.corps}`)) {
        return res.status(422).json({ message: 'Un QCM est joint : placez le jeton {Lien QCM} dans le message pour que chacun puisse répondre.' });
    }
    if (!envoiPossible()) return res.status(409).json({ message: 'Aucun SMTP configuré : rien ne peut partir.' });
    try {
        const conn = db.promise();
        const { liste, cible } = await resoudreCibles(conn, orgId, b);
        const avec = liste.filter((l) => l.email);
        if (!avec.length) return res.status(422).json({ message: 'Aucun destinataire avec une adresse e-mail.' });
        if (avec.length > MAX_DESTINATAIRES) {
            return res.status(422).json({ message: `Un envoi porte ${MAX_DESTINATAIRES} destinataires au plus.` });
        }

        /* LE QCM JOINT : on vérifie qu'il est de l'organisme et actif AVANT d'envoyer (un refus
           net vaut mieux qu'un lien vide chez tout le monde), puis on résout un dossier par
           stagiaire pour l'y matérialiser. Un envoi ciblé session/formation donne le dossier exact ;
           sinon on prend le plus récent. */
        let dossiers = new Map();
        if (quizId) {
            const [[q]] = await conn.query(
                'SELECT id FROM quiz WHERE id = ? AND organization_id = ? AND active = 1', [quizId, orgId]);
            if (!q) return res.status(422).json({ message: 'QCM introuvable (ou inactif).' });
            const idsStag = avec
                .filter((l) => (l.kind || 'stagiaire') === 'stagiaire' && !String(l.id).startsWith('rep:'))
                .map((l) => l.id);
            const scope = b.type === 'session' ? { sessionId: b.id }
                : b.type === 'formation' ? { programId: b.id } : {};
            dossiers = await dossiersParStagiaire(conn, orgId, idsStag, scope);
        }

        const o = orgContext.orgInfo();
        const orgName = o.short_name || o.legal_name || null;
        const adresseEcole = o.email || null;
        /* CHARGÉES UNE FOIS pour tout l'envoi : quinze destinataires, une seule lecture — et les
           mêmes octets réutilisés pour chaque message. */
        const images = await chargerImages(conn, orgId, lu.valeurs.corps);
        let envoyes = 0;
        let echecs = 0;
        let qcmPoses = 0;        // QCM matérialisés (un par stagiaire joignable)
        let qcmSansDossier = 0;  // stagiaires visés sans aucun dossier → pas de lien
        let premierLien = '';    // le 1er lien posé, pour l'exemplaire de l'école

        /* UN MESSAGE PAR PERSONNE, ET C'EST LE SEUL MODE (revenu au 2026-09-23 après essai).
           Un envoi unique en copie cachée avait été écrit : il interdit toute personnalisation —
           un seul corps pour tout le monde, donc aucun {Prénom} rempli. L'école a tranché pour la
           boucle : chacun reçoit SON message. Personne ne voit l'adresse d'un autre, puisque
           personne ne partage d'enveloppe. */
        for (const l of avec) {
            /* LE QCM, PAR STAGIAIRE : on le matérialise dans SON espace (idempotent) et on en tire
               SON lien. Un représentant, ou un stagiaire sans dossier, n'en reçoit pas — {Lien QCM}
               reste vide pour lui (le mail part quand même). */
            let lienQcm = '';
            if (quizId && (l.kind || 'stagiaire') === 'stagiaire') {
                const enrId = dossiers.get(l.id);
                const docId = enrId ? await materialiserQcm(conn, { quizId, enrollmentId: enrId, learnerId: l.id, orgId }) : null;
                if (docId) {
                    lienQcm = lienQcmMarkdown(lienQcmUrl(signerLienQcm(docId, orgId)));
                    qcmPoses += 1;
                    if (!premierLien) premierLien = lienQcm;
                } else {
                    qcmSansDossier += 1;
                }
            }
            const valeurs = {
                'Civilité': l.civility || '', 'Prénom': l.first_name || '', Nom: l.last_name || '', Organisme: orgName || 'École Pizza',
                'Lien QCM': lienQcm,
            };
            const { subject, html } = modeles.messageGroupeEmail({
                objet: rendre(lu.valeurs.objet, valeurs),
                corps: rendre(lu.valeurs.corps, valeurs),
                orgName, images, repondreA: adresseEcole,
            });
            /* PAS DE `kind` : les cinq interrupteurs coupent des e-mails AUTOMATIQUES. Celui-ci
               est un geste délibéré, déclenché à l'instant — le couper au nom d'un réglage fait
               pour les envois automatiques rendrait le bouton muet sans rien expliquer. */
            /* `replyTo` ET `repondreA` PORTENT LA MÊME ADRESSE, exprès : le pied de page dit
               « vous pouvez y répondre » exactement quand la réponse a où aller. L'expéditeur,
               lui, reste la boîte technique — OVH n'en accepte pas d'autre. */
            const r = await sendMail({ to: l.email, replyTo: adresseEcole, subject, html, attachments: piecesImages(images) });
            if (r.sent) envoyes += 1; else echecs += 1;
        }
        /* UNE SEULE COPIE À L'ÉCOLE, et non une par destinataire : la mettre en copie de chaque
           message lui en ferait quinze dans sa boîte pour un seul envoi. Elle reçoit donc UN
           exemplaire, annoncé pour ce qu'il est — sans quoi il se lirait comme un message qui lui
           est adressé. */
        if (adresseEcole && envoyes > 0) {
            const valeurs = { 'Civilité': avec[0].civility || '', 'Prénom': avec[0].first_name || '', Nom: avec[0].last_name || '', Organisme: orgName || 'École Pizza',
                /* L'exemplaire de l'école montre un vrai lien (le 1er posé), pas un blanc. */
                'Lien QCM': premierLien };
            const entete = '<p style="margin:0 0 14px;padding:10px 12px;background:#f7f8fb;border:1px solid #e6e8ee;'
                + `border-radius:8px;font-size:13px;color:#5e5e68">Copie de l’envoi à ${envoyes} destinataire`
                + `${envoyes > 1 ? 's' : ''} — ${cible || 'groupe'}. Chacun a reçu ce message avec ses propres informations.</p>`;
            const { subject, html } = modeles.messageGroupeEmail({
                objet: rendre(lu.valeurs.objet, valeurs),
                corps: rendre(lu.valeurs.corps, valeurs),
                orgName, images, repondreA: adresseEcole,
            });
            await sendMail({ to: adresseEcole, subject: `[Copie] ${subject}`,
                html: html.replace('<h1', `${entete}<h1`), attachments: piecesImages(images) });
        }

        /* LA TRACE, MÊME PARTIELLE : ce qui est parti est parti. Une table absente ne doit pas
           faire croire à un échec d'envoi — on le dit, sans perdre le compte. */
        let journalise = true;
        try {
            await conn.query(
                `INSERT INTO mail_envoi (id, organization_id, objet, corps, cible, destinataires, echecs,
                        learner_ids, envoye_par)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [crypto.randomUUID(), orgId, lu.valeurs.objet, lu.valeurs.corps, cible,
                    envoyes, echecs, avec.map((l) => l.id).join(','), req.user.id]);
        } catch (err) {
            if (!sansTable(err)) throw err;
            journalise = false;
        }
        logAudit(req, 'mail.envoi', 'MailEnvoi', null);
        res.json({ data: { envoyes, echecs, cible, journalise, copie: !!adresseEcole,
            qcm_poses: qcmPoses, qcm_sans_dossier: qcmSansDossier } });
    } catch (err) {
        console.error('Erreur envoi groupe :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

/** GET /api/mailing/envois — l'historique, pour savoir ce qui est déjà parti. */
const getEnvois = async (req, res) => {
    try {
        const [rows] = await db.promise().query(
            `SELECT e.id, e.objet, e.cible, e.destinataires, e.echecs,
                    DATE_FORMAT(e.created_at, '%Y-%m-%d %H:%i') AS quand,
                    TRIM(CONCAT(COALESCE(u.first_name, ''), ' ', COALESCE(u.last_name, ''))) AS par
               FROM mail_envoi e LEFT JOIN user u ON u.id = e.envoye_par
              WHERE e.organization_id = ? ORDER BY e.created_at DESC LIMIT 30`,
            [req.user.organization_id]);
        /* LES QCM À JOINDRE, pour « Écrire à un groupe » : l'écran peut attacher un QCM à un envoi
           ponctuel, pas seulement à une règle. Pas de migration en jeu ici (le QCM se matérialise à
           l'envoi) — on sert juste la liste des QCM actifs de l'organisme. */
        let quizzes = [];
        try {
            const [qz] = await db.promise().query(
                'SELECT id, title FROM quiz WHERE organization_id = ? AND active = 1 ORDER BY title',
                [req.user.organization_id]);
            quizzes = qz;
        } catch { quizzes = []; }
        res.json({ data: rows, quizzes });
    } catch (err) {
        if (sansTable(err)) return res.json({ data: [], quizzes: [], message: MIGRATION });
        console.error('Erreur historique mailing :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

/**
 * GET /api/mailing/envois/:id — le message d'un envoi déjà parti, rendu comme il l'a été.
 *
 * LE CORPS EST DÉJÀ EN BASE (migration 178 : objet + corps du message de groupe, aussi écrits par
 * la newsletter). On le REND par les MÊMES gabarits que l'aperçu et l'envoi réel — sinon on
 * montrerait un e-mail que personne n'a reçu. Les jetons ({Prénom}…) prennent des valeurs
 * d'EXEMPLE : chaque destinataire a reçu le sien avec ses propres informations, et le journal n'en
 * garde pas la copie nominative. Images en `data:` (`pourApercu`) : l'iframe de l'écran est en bac
 * à sable, sans origine ni cookie, elle ne va rien chercher à l'API.
 */
const getEnvoi = async (req, res) => {
    try {
        const [rows] = await db.promise().query(
            `SELECT e.id, e.objet, e.corps, e.cible, e.destinataires, e.echecs, e.learner_ids,
                    DATE_FORMAT(e.created_at, '%Y-%m-%d %H:%i') AS quand,
                    TRIM(CONCAT(COALESCE(u.first_name, ''), ' ', COALESCE(u.last_name, ''))) AS par
               FROM mail_envoi e LEFT JOIN user u ON u.id = e.envoye_par
              WHERE e.id = ? AND e.organization_id = ?`,
            [req.params.id, req.user.organization_id]);
        const e = rows[0];
        if (!e) return res.status(404).json({ message: 'Envoi introuvable.' });

        /* Les destinataires NOMMÉS, best-effort et bornés à l'organisme : un dossier supprimé
           depuis est simplement absent. On ne les nomme que pour un petit groupe (envoi d'une
           session, d'une semaine, d'une entreprise) ; pour une newsletter à plusieurs centaines,
           la cible dit déjà « Newsletter (N stagiaires) » et une liste de noms n'apprendrait rien. */
        let noms = [];
        const ids = String(e.learner_ids || '').split(',').map((s) => s.trim()).filter(Boolean);
        if (ids.length && ids.length <= 60) {
            const places = ids.map(() => '?').join(',');
            const [ln] = await db.promise().query(
                `SELECT TRIM(CONCAT(COALESCE(first_name, ''), ' ', COALESCE(last_name, ''))) AS nom
                   FROM learner WHERE id IN (${places}) AND organization_id = ?
                  ORDER BY last_name, first_name`,
                [...ids, req.user.organization_id]);
            noms = ln.map((r) => r.nom).filter(Boolean);
        }

        const orgName = orgContext.orgInfo().short_name || orgContext.orgInfo().legal_name || null;
        /* {Lien QCM} relu avec un lien d'exemple (un envoi a pu joindre un QCM) : chacun a reçu le
           sien, le journal n'en garde pas la copie nominative. */
        const valeurs = { 'Civilité': 'Madame', 'Prénom': 'Camille', Nom: 'BERGER', Organisme: orgName || 'École Pizza',
            'Lien QCM': LIEN_QCM_EXEMPLE };
        const images = await chargerImages(db.promise(), req.user.organization_id, e.corps);
        const rendu = modeles.messageGroupeEmail({
            objet: rendre(e.objet, valeurs),
            corps: rendre(e.corps, valeurs),
            orgName, images, pourApercu: true, repondreA: orgContext.orgInfo().email || null,
        });
        res.json({ data: {
            id: e.id, objet: e.objet, cible: e.cible, destinataires: e.destinataires,
            echecs: e.echecs, quand: e.quand, par: e.par, noms,
            subject: rendu.subject, html: rendu.html,
        } });
    } catch (err) {
        if (sansTable(err)) return res.status(503).json({ message: MIGRATION });
        console.error('Erreur lecture envoi mailing :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

/**
 * DELETE /api/mailing/envois/:id — retirer une ligne de l'historique des envois de groupe.
 *
 * NE RATTRAPE RIEN : l'e-mail est parti, on n'efface que la TRACE (la carte « Déjà envoyés »).
 * `mail_envoi` ne sert à aucun anti-doublon (les règles programmées ont `mail_regle_envoi`) : la
 * retirer n'a donc aucun effet de bord sur un envoi futur. On journalise la suppression — c'est la
 * trace qui remplace la trace. Bornée à l'organisme ; 404 si elle n'existe pas (ou n'est pas à lui).
 */
const supprimerEnvoi = async (req, res) => {
    try {
        const [r] = await db.promise().query('DELETE FROM mail_envoi WHERE id = ? AND organization_id = ?',
            [req.params.id, req.user.organization_id]);
        if (!r.affectedRows) return res.status(404).json({ message: 'Envoi introuvable.' });
        logAudit(req, 'mail.envoi.suppression', 'MailEnvoi', req.params.id);
        res.json({ data: { id: req.params.id } });
    } catch (err) {
        if (sansTable(err)) return res.status(503).json({ message: MIGRATION });
        console.error('Erreur suppression envoi mailing :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

/**
 * POST /api/mailing/images — déposer une image dans la bibliothèque du mailing.
 *
 * ELLE EST REDIMENSIONNÉE PAR LE NAVIGATEUR avant l'envoi, comme les photos de la communauté :
 * une photo de téléphone fait quatre mégaoctets, et quatre mégaoctets en pièce jointe d'un
 * courrier partent en indésirable. Le serveur borne quand même — on ne fait jamais confiance au
 * client sur une taille.
 */
const MAX_IMAGE_OCTETS = 600 * 1024;
const MIMES_IMAGE = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];

const televerserImage = async (req, res) => {
    const f = req.file;
    if (!f) return res.status(422).json({ message: 'Aucun fichier reçu.' });
    if (!MIMES_IMAGE.includes(f.mimetype)) {
        return res.status(422).json({ message: 'Format accepté : PNG, JPEG, WebP ou GIF.' });
    }
    if (f.size > MAX_IMAGE_OCTETS) {
        return res.status(413).json({ message: `Image trop lourde (${Math.round(f.size / 1024)} Ko) : ${Math.round(MAX_IMAGE_OCTETS / 1024)} Ko au plus.` });
    }
    try {
        const id = crypto.randomUUID();
        await db.promise().query(
            'INSERT INTO mail_image (id, organization_id, nom, mime, octets, created_by) VALUES (?, ?, ?, ?, ?, ?)',
            [id, req.user.organization_id, String(f.originalname || 'image').slice(0, 160), f.mimetype, f.buffer, req.user.id]);
        logAudit(req, 'mail.image', 'MailImage', id);
        res.status(201).json({ data: { id, nom: f.originalname || 'image', mime: f.mimetype, octets: f.size } });
    } catch (err) {
        if (sansTable(err)) return res.status(503).json({ message: 'Migration 180 non jouée : les images ne sont pas encore disponibles.' });
        console.error('Erreur dépôt image mail :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

/** GET /api/mailing/images — la bibliothèque, sans les octets (on ne charge pas ce qu'on liste). */
const listerImages = async (req, res) => {
    try {
        const [rows] = await db.promise().query(
            `SELECT id, nom, mime, LENGTH(octets) AS octets, DATE_FORMAT(created_at, '%Y-%m-%d') AS quand
               FROM mail_image WHERE organization_id = ? ORDER BY created_at DESC LIMIT 60`,
            [req.user.organization_id]);
        res.json({ data: rows });
    } catch (err) {
        if (sansTable(err)) return res.json({ data: [], message: 'Migration 180 non jouée.' });
        console.error('Erreur liste images mail :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

/**
 * GET /api/mailing/images/:id — l'image elle-même, pour la bibliothèque à l'écran.
 *
 * L'APERÇU, LUI, NE PASSE PAS PAR ICI : son iframe est en bac à sable, sans cookie ni origine.
 * Cette route sert la vignette de la bibliothèque, dans la page elle-même.
 */
const servirImage = async (req, res) => {
    try {
        const [[img]] = await db.promise().query(
            'SELECT mime, octets FROM mail_image WHERE id = ? AND organization_id = ?',
            [req.params.id, req.user.organization_id]);
        if (!img) return res.status(404).json({ message: 'Image introuvable.' });
        /* `no-store` COMME TOUT LE RESTE : l'invariant de cette application est que rien de servi
           par l'API ne se garde sur le disque du navigateur, et une vignette de bibliothèque ne
           vaut pas qu'on rouvre la porte (cf. cache-documents.test.js). */
        res.set('Content-Type', img.mime).set('Cache-Control', 'no-store').send(img.octets);
    } catch (err) {
        if (sansTable(err)) return res.status(404).json({ message: 'Image introuvable.' });
        console.error('Erreur lecture image mail :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

/** DELETE /api/mailing/images/:id — retirer une image de la bibliothèque. */
const supprimerImage = async (req, res) => {
    try {
        const [r] = await db.promise().query('DELETE FROM mail_image WHERE id = ? AND organization_id = ?',
            [req.params.id, req.user.organization_id]);
        if (!r.affectedRows) return res.status(404).json({ message: 'Image introuvable.' });
        logAudit(req, 'mail.image.suppression', 'MailImage', req.params.id);
        /* LES MESSAGES DÉJÀ ENVOYÉS NE CHANGENT PAS : leur image est partie avec eux. Un texte
           programmé qui la citait encore la perdra — le marqueur s'efface au rendu. */
        res.json({ data: { id: req.params.id } });
    } catch (err) {
        if (sansTable(err)) return res.status(503).json({ message: 'Migration 180 non jouée.' });
        console.error('Erreur suppression image mail :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

/* ── LES ENVOIS PROGRAMMÉS (migration 179) ─────────────────────────────────────────────────── */

const MIGRATION_179 = 'Migration 179 non jouée : les envois programmés ne sont pas encore disponibles.';
const MIGRATION_196 = 'Migration 196 non jouée : les règles par document et le ciblage stagiaire/entreprise ne sont pas encore disponibles.';
const MIGRATION_198 = 'Migration 198 non jouée : viser plusieurs formations n’est pas encore disponible.';
const MIGRATION_220 = 'Migration 220 non jouée : joindre un QCM à une règle n’est pas encore disponible.';

/* Écrit les formations d'une règle dans la table d'association (migration 198). Sans la table, ne
   fait rien : la règle garde son unique `mail_regle.program_id` (repli). On remplace en bloc
   (DELETE puis INSERT) : c'est plus simple à raisonner qu'un diff, et une règle a peu de formations. */
async function ecrireFormations(conn, regleId, programIds) {
    if (!(await tableExiste(conn, 'mail_regle_formation'))) return;
    await conn.query('DELETE FROM mail_regle_formation WHERE regle_id = ?', [regleId]);
    const ids = Array.isArray(programIds) ? programIds.filter(Boolean) : [];
    if (ids.length) {
        await conn.query('INSERT INTO mail_regle_formation (regle_id, program_id) VALUES ?',
            [ids.map((pid) => [regleId, pid])]);
    }
}

/* Écrit le QCM joint d'une règle À PART (migration 220), tolérant : sans la colonne, ne fait rien —
   la règle garde son comportement d'avant (aucun QCM). Séparé de l'INSERT/UPDATE de la règle pour ne
   pas démultiplier ses branches, comme `ecrireFormations`. NULL efface le rattachement. */
async function ecrireQuizRegle(conn, regleId, orgId, quizId) {
    if (!(await colonneExiste(conn, 'mail_regle', 'quiz_id'))) return;
    await conn.query('UPDATE mail_regle SET quiz_id = ? WHERE id = ? AND organization_id = ?',
        [quizId || null, regleId, orgId]);
}

/* LE VOCABULAIRE DE L'ÉCRAN, au même endroit que les règles (pas une liste recopiée à côté) :
   déclencheurs de date ET d'événement, destinataires, unités, sens, modèles de document, jetons. */
function catalogueRegles(modeles = [], remises = []) {
    return {
        declencheurs: Object.entries(DECLENCHEURS).map(([cle, d]) => ({ cle, libelle: d.libelle })),
        /* Les déclencheurs d'ÉVÉNEMENT, à part : l'écran cache le décalage pour eux et montre un filtre.
           Documents (envoyé / signé) → filtre par modèle ; REMISE (déposée) → filtre par type de remise. */
        declencheursDoc: Object.entries(DECLENCHEURS_DOC).map(([cle, d]) => ({ cle, libelle: d.libelle })),
        declencheursRemise: Object.entries(DECLENCHEURS_REMISE).map(([cle, d]) => ({ cle, libelle: d.libelle })),
        destinataires: Object.entries(DESTINATAIRES).map(([cle, libelle]) => ({ cle, libelle })),
        unites: Object.entries(UNITES).map(([cle, libelle]) => ({ cle, libelle })),
        sens: Object.entries(SENS).map(([cle, libelle]) => ({ cle, libelle })),
        modeles,
        /* Les types de REMISE (id → intitulé), pour le filtre d'une règle « remise déposée » — stocké
           dans template_slug (cf. regleViseRemise). */
        remises,
        jetons: JETONS_REGLE,
    };
}

/** GET /api/mailing/regles — les règles, leur phrase, et ce qu'elles ont déjà envoyé. */
const getRegles = async (req, res) => {
    try {
        const conn = db.promise();
        const orgId = req.user.organization_id;
        /* Les modèles de document, pour filtrer une règle d'événement (« quand CE modèle est signé »). */
        let modeles = [];
        try {
            const [ms] = await conn.query(
                "SELECT slug, COALESCE(label, slug) AS label FROM document_template WHERE organization_id = ? AND deleted = 0 ORDER BY label",
                [orgId]);
            modeles = ms;
        } catch (e) { if (!sansTable(e)) throw e; }
        /* Les types de remise ACTIFS, pour cibler une règle « remise déposée » (ex. AGEFICE). */
        let remises = [];
        try {
            const [rs] = await conn.query(
                'SELECT id, label FROM remise_type WHERE organization_id = ? AND active = 1 ORDER BY label', [orgId]);
            remises = rs;
        } catch (e) { if (!sansTable(e)) throw e; } // migration 160 non jouée : aucune remise à proposer
        /* Le ciblage et le destinataire arrivent avec la 196 : sans les colonnes, on lit les règles
           d'avant (stagiaire, aucun ciblage) et les envois des règles d'événement n'existent pas. */
        const a196 = await colonneExiste(conn, 'mail_regle', 'destinataire');
        const cols196 = a196
            ? `, r.template_slug, r.destinataire, r.learner_id, r.company_id,
               tp.label AS modele_titre,
               NULLIF(TRIM(CONCAT_WS(' ', tl.civility, tl.first_name, tl.last_name)), '') AS cible_stagiaire,
               tc.name AS cible_entreprise`
            : '';
        const join196 = a196
            ? `LEFT JOIN document_template tp ON tp.organization_id = r.organization_id AND tp.slug = r.template_slug AND tp.deleted = 0
               LEFT JOIN learner tl ON tl.id = r.learner_id
               LEFT JOIN company tc ON tc.id = r.company_id`
            : '';
        /* QCM JOINT (migration 220) : le QCM rattaché à la règle, pour l'afficher dans l'éditeur. Sans
           la colonne, on lit les règles comme avant et l'écran ne propose pas de QCM (`quiz_dispo`). */
        const aQuiz = await colonneExiste(conn, 'mail_regle', 'quiz_id');
        const colsQuiz = aQuiz ? ', r.quiz_id, q.title AS quiz_titre' : '';
        const joinQuiz = aQuiz ? 'LEFT JOIN quiz q ON q.id = r.quiz_id' : '';
        /* Les QCM de l'organisme à proposer (id → intitulé), quand la 220 est jouée. */
        let quizzes = [];
        if (aQuiz) {
            const [qs] = await conn.query(
                'SELECT id, title FROM quiz WHERE organization_id = ? AND active = 1 ORDER BY title', [orgId]);
            quizzes = qs;
        }
        /* Les envois d'une règle d'ÉVÉNEMENT vivent dans mail_regle_doc, ceux d'une règle de DATE dans
           mail_regle_envoi ; une règle n'est que de l'une des deux familles, donc on additionne. */
        const envDoc = a196 ? "+ (SELECT COUNT(*) FROM mail_regle_doc y WHERE y.regle_id = r.id AND y.statut = 'envoye')" : '';
        const echDoc = a196 ? "+ (SELECT COUNT(*) FROM mail_regle_doc y WHERE y.regle_id = r.id AND y.statut = 'echec')" : '';
        const [rows] = await conn.query(
            `SELECT r.id, r.nom, r.declencheur, r.sens, r.decalage, r.unite, r.program_id,
                    r.objet, r.corps, r.actif, DATE_FORMAT(r.depuis, '%Y-%m-%d') AS depuis,
                    p.code AS formation_code, p.title AS formation_titre${cols196}${colsQuiz},
                    ((SELECT COUNT(*) FROM mail_regle_envoi x WHERE x.regle_id = r.id AND x.statut = 'envoye') ${envDoc}) AS envoyes,
                    ((SELECT COUNT(*) FROM mail_regle_envoi x WHERE x.regle_id = r.id AND x.statut = 'echec') ${echDoc}) AS echecs,
                    (SELECT DATE_FORMAT(MAX(x.envoye_le), '%Y-%m-%d %H:%i') FROM mail_regle_envoi x WHERE x.regle_id = r.id) AS dernier
               FROM mail_regle r
               LEFT JOIN training_program p ON p.id = r.program_id
               ${join196}
               ${joinQuiz}
              WHERE r.organization_id = ? ORDER BY r.created_at DESC`, [orgId]);
        /* LES FORMATIONS DE CHAQUE RÈGLE (migration 198) : la table d'association si elle existe,
           sinon l'unique program_id (repli). On rend `formations` (avec les noms, pour l'affichage) et
           `program_ids` (pour l'éditeur), plus un drapeau `formations_multiples` pour que l'écran ne
           propose le multi que quand la table est là. */
        const a198 = await tableExiste(conn, 'mail_regle_formation');
        const formationsParRegle = new Map();
        if (a198 && rows.length) {
            const [fs] = await conn.query(
                `SELECT mrf.regle_id, p.id, p.code, p.title
                   FROM mail_regle_formation mrf JOIN training_program p ON p.id = mrf.program_id
                  WHERE mrf.regle_id IN (?)`, [rows.map((r) => r.id)]);
            for (const f of fs) {
                if (!formationsParRegle.has(f.regle_id)) formationsParRegle.set(f.regle_id, []);
                formationsParRegle.get(f.regle_id).push({ id: f.id, code: f.code, title: f.title });
            }
        }
        res.json({
            data: rows.map((r) => {
                const multi = formationsParRegle.get(r.id) || [];
                const formations = multi.length ? multi
                    : (r.program_id ? [{ id: r.program_id, code: r.formation_code, title: r.formation_titre }] : []);
                return { ...r, formations, program_ids: formations.map((f) => f.id), phrase: phraseRegle(r) };
            }),
            catalogue: catalogueRegles(modeles, remises),
            formations_multiples: a198,
            quiz_dispo: aQuiz,
            quizzes,
            disponible: true,
        });
    } catch (err) {
        if (sansTable(err)) {
            return res.json({ data: [], disponible: false, message: MIGRATION_179, catalogue: catalogueRegles() });
        }
        console.error('Erreur lecture règles mail :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

/**
 * POST /api/mailing/regles — créer une règle.
 *
 * `depuis` VAUT AUJOURD'HUI, ET N'EST PAS DEMANDÉ. C'est le garde-fou : une règle « trois mois
 * après la fin » qui rattraperait le passé écrirait d'un coup à trois ans d'anciens stagiaires.
 * L'école l'a tranché le 2026-09-23 — rien avant la création.
 */
const creerRegle = async (req, res) => {
    const lu = lireRegle(req.body || {}, { jetons: JETONS_REGLE });
    if (lu.erreur) return res.status(422).json({ message: lu.erreur });
    const v = lu.valeurs;
    try {
        const conn = db.promise();
        const a196 = await colonneExiste(conn, 'mail_regle', 'destinataire');
        /* Une règle d'ÉVÉNEMENT, ou qui cible / choisit un destinataire, a besoin des colonnes de la
           196 : le dire (503) plutôt que d'écrire une règle amputée. Une règle de DATE ordinaire passe. */
        const besoin196 = estDeclencheurEvenement(v.declencheur) || v.template_slug || v.learner_id || v.company_id || v.destinataire !== 'stagiaire';
        if (besoin196 && !a196) return res.status(503).json({ message: MIGRATION_196 });
        /* PLUSIEURS FORMATIONS (198) : le dire plutôt que de retomber en silence sur « toutes » (une
           seule formation, elle, tient dans program_id, donc passe sans la 198). */
        if (v.program_ids.length > 1 && !(await tableExiste(conn, 'mail_regle_formation'))) {
            return res.status(503).json({ message: MIGRATION_198 });
        }
        /* QCM JOINT (220) : le dire plutôt que d'enregistrer une règle sans son QCM. */
        if (v.quiz_id && !(await colonneExiste(conn, 'mail_regle', 'quiz_id'))) {
            return res.status(503).json({ message: MIGRATION_220 });
        }
        const id = crypto.randomUUID();
        if (a196) {
            await conn.query(
                `INSERT INTO mail_regle (id, organization_id, nom, declencheur, sens, decalage, unite,
                        program_id, template_slug, destinataire, learner_id, company_id, objet, corps, actif, depuis, created_by)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURDATE(), ?)`,
                [id, req.user.organization_id, v.nom, v.declencheur, v.sens, v.decalage, v.unite,
                    v.program_id, v.template_slug, v.destinataire, v.learner_id, v.company_id, v.objet, v.corps, v.actif, req.user.id]);
        } else {
            await conn.query(
                `INSERT INTO mail_regle (id, organization_id, nom, declencheur, sens, decalage, unite,
                        program_id, objet, corps, actif, depuis, created_by)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURDATE(), ?)`,
                [id, req.user.organization_id, v.nom, v.declencheur, v.sens, v.decalage, v.unite,
                    v.program_id, v.objet, v.corps, v.actif, req.user.id]);
        }
        await ecrireFormations(conn, id, v.program_ids);
        await ecrireQuizRegle(conn, id, req.user.organization_id, v.quiz_id);
        logAudit(req, 'mail.regle', 'MailRegle', id);
        res.status(201).json({ data: { id, ...v, phrase: phraseRegle(v) } });
    } catch (err) {
        if (sansTable(err)) return res.status(503).json({ message: MIGRATION_179 });
        console.error('Erreur création règle mail :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

/** PUT /api/mailing/regles/:id — modifier une règle. `depuis` NE BOUGE PAS : elle a déjà servi. */
const modifierRegle = async (req, res) => {
    const lu = lireRegle(req.body || {}, { jetons: JETONS_REGLE });
    if (lu.erreur) return res.status(422).json({ message: lu.erreur });
    const v = lu.valeurs;
    try {
        const conn = db.promise();
        const a196 = await colonneExiste(conn, 'mail_regle', 'destinataire');
        const besoin196 = estDeclencheurEvenement(v.declencheur) || v.template_slug || v.learner_id || v.company_id || v.destinataire !== 'stagiaire';
        if (besoin196 && !a196) return res.status(503).json({ message: MIGRATION_196 });
        if (v.program_ids.length > 1 && !(await tableExiste(conn, 'mail_regle_formation'))) {
            return res.status(503).json({ message: MIGRATION_198 });
        }
        if (v.quiz_id && !(await colonneExiste(conn, 'mail_regle', 'quiz_id'))) {
            return res.status(503).json({ message: MIGRATION_220 });
        }
        const [r] = a196
            ? await conn.query(
                `UPDATE mail_regle SET nom = ?, declencheur = ?, sens = ?, decalage = ?, unite = ?,
                        program_id = ?, template_slug = ?, destinataire = ?, learner_id = ?, company_id = ?,
                        objet = ?, corps = ?, actif = ?
                  WHERE id = ? AND organization_id = ?`,
                [v.nom, v.declencheur, v.sens, v.decalage, v.unite, v.program_id, v.template_slug,
                    v.destinataire, v.learner_id, v.company_id, v.objet, v.corps, v.actif,
                    req.params.id, req.user.organization_id])
            : await conn.query(
                `UPDATE mail_regle SET nom = ?, declencheur = ?, sens = ?, decalage = ?, unite = ?,
                        program_id = ?, objet = ?, corps = ?, actif = ?
                  WHERE id = ? AND organization_id = ?`,
                [v.nom, v.declencheur, v.sens, v.decalage, v.unite, v.program_id, v.objet, v.corps,
                    v.actif, req.params.id, req.user.organization_id]);
        if (!r.affectedRows) return res.status(404).json({ message: 'Règle introuvable.' });
        await ecrireFormations(conn, req.params.id, v.program_ids);
        await ecrireQuizRegle(conn, req.params.id, req.user.organization_id, v.quiz_id);
        logAudit(req, 'mail.regle', 'MailRegle', req.params.id);
        res.json({ data: { id: req.params.id, ...v, phrase: phraseRegle(v) } });
    } catch (err) {
        if (sansTable(err)) return res.status(503).json({ message: MIGRATION_179 });
        console.error('Erreur modification règle mail :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

/**
 * DELETE /api/mailing/regles/:id — supprimer une règle.
 *
 * ELLE PART AVEC SA MÉMOIRE (cascade sur `mail_regle_envoi`), et c'est assumé : une règle
 * supprimée ne reviendra pas, et garder la trace d'envois d'une règle disparue n'aide personne.
 * Pour l'arrêter sans perdre la mémoire, il y a l'interrupteur « active ».
 */
const supprimerRegle = async (req, res) => {
    try {
        const [r] = await db.promise().query('DELETE FROM mail_regle WHERE id = ? AND organization_id = ?',
            [req.params.id, req.user.organization_id]);
        if (!r.affectedRows) return res.status(404).json({ message: 'Règle introuvable.' });
        logAudit(req, 'mail.regle.suppression', 'MailRegle', req.params.id);
        res.json({ data: { id: req.params.id } });
    } catch (err) {
        if (sansTable(err)) return res.status(503).json({ message: MIGRATION_179 });
        console.error('Erreur suppression règle mail :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

/* ── LA SIGNATURE DES E-MAILS (migration 197) ──────────────────────────────────────────────────
   Un bloc de marque au bas de CHAQUE e-mail (cf. coquille, mailer). Composé par l'école : son logo,
   un sous-titre, ses réseaux, ses labels qualité, une mention. Le reste (nom, tél., e-mail, adresse)
   vient de l'organisme — on ne le ressaisit pas ici. */
const MIGRATION_197 = 'Migration 197 non jouée : la signature des e-mails n’est pas encore disponible.';

/** GET /api/mailing/signature — la signature enregistrée, telle quelle, pour l'éditeur. */
const getSignature = async (req, res) => {
    try {
        const [[row]] = await db.promise().query(
            'SELECT email_signature FROM organization WHERE id = ?', [req.user.organization_id]);
        let config = null;
        /* Lecture LÉNIENTE (et non parseConfig) : l'éditeur doit voir ce qui est stocké même si la
           signature est désactivée (actif:false) — parseConfig, lui, la masquerait. */
        try { config = row && row.email_signature ? JSON.parse(row.email_signature) : null; } catch { config = null; }
        res.json({ data: config, disponible: true });
    } catch (err) {
        if (sansTable(err)) return res.json({ data: null, disponible: false, message: MIGRATION_197 });
        console.error('Erreur signature (lecture) :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

/** PUT /api/mailing/signature — enregistre la signature (validée : PNG/JPEG/GIF, liens http(s)…). */
const saveSignature = async (req, res) => {
    const sig = require('../lib/signatureEmail.js');
    const { erreur, valeur } = sig.validerConfig(req.body || {});
    if (erreur) return res.status(422).json({ message: erreur });
    try {
        await db.promise().query('UPDATE organization SET email_signature = ? WHERE id = ?',
            [JSON.stringify(valeur), req.user.organization_id]);
        /* On RELIT la signature tout de suite (comme les textes, 178) : sans ce rappel, l'école
           attendrait le sondage des dix minutes pour que sa signature parte avec les e-mails. */
        orgContext.charger().catch(() => {});
        logAudit(req, 'mail.signature', 'Organization', req.user.organization_id);
        res.json({ data: valeur });
    } catch (err) {
        if (sansTable(err)) return res.status(503).json({ message: MIGRATION_197 });
        console.error('Erreur signature (enregistrement) :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

/** POST /api/mailing/signature/apercu — le bloc rendu (images en data:) pour l'aperçu de l'éditeur. */
const apercuSignature = (req, res) => {
    const sig = require('../lib/signatureEmail.js');
    const { erreur, valeur } = sig.validerConfig(req.body || {});
    if (erreur) return res.status(422).json({ message: erreur });
    const html = sig.signatureHtml(valeur, orgContext.orgInfo(), { pourApercu: true }) || '';
    res.json({ data: { html } });
};

module.exports = { getModeles, saveModele, resetModele, apercu, getDestinataires, envoyerGroupe, getEnvois, getEnvoi, supprimerEnvoi,
    getRegles, creerRegle, modifierRegle, supprimerRegle,
    televerserImage, listerImages, servirImage, supprimerImage, chargerImages, piecesImages,
    getSignature, saveSignature, apercuSignature,
    resoudreCibles, dossiersParStagiaire, MAX_DESTINATAIRES, MIGRATION, JETONS_GROUPE, JETONS_ENVOI };
