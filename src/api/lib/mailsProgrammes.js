/**
 * LES ENVOIS PROGRAMMÉS — « trois mois après la fin de la session » (2026-09-23, migration 179).
 *
 * ─────────────────────────────────────────────────────────────────────────────────────────────
 * LE CALCUL EST ICI, PAS DANS UNE REQUÊTE. Une règle dit une DATE DE DÉPART (fin de session,
 * début de session, inscription) et un DÉCALAGE (7 jours avant, 3 mois après). On aurait pu
 * écrire `DATE_ADD(s.end_date, INTERVAL ? MONTH)` et laisser la base décider : ce module existe
 * pour que la règle soit éprouvable SANS base — le 31 janvier plus un mois, une année bissextile,
 * un décalage négatif, autant de cas qu'on veut voir échouer dans un test plutôt qu'en février.
 *
 * LA DATE CIBLE SE CALCULE EN AVANT (date de départ → date d'envoi), et le passage quotidien
 * compare cette cible à AUJOURD'HUI. L'autre sens — remonter d'aujourd'hui vers la date de départ
 * pour filtrer en SQL — paraît plus efficace et se trompe : « un mois avant le 31 mars » n'a pas
 * d'inverse unique, et deux sessions différentes retomberaient sur la même borne.
 *
 * ON RATTRAPE LES JOURS MANQUÉS. La fenêtre va de `depuis` (la création de la règle) à
 * aujourd'hui, et non « exactement aujourd'hui » : un serveur redémarré, une panne d'une nuit, et
 * un envoi programmé ne partirait jamais — personne ne s'en apercevrait, puisque rien n'échoue.
 */

/* Les déclencheurs d'ÉVÉNEMENT (document envoyé / signé, migration 196) vivent à part : ils ne se
   calculent pas dans le temps, ils partent quand le document change d'état. On les lit ici pour que la
   même fonction `lireRegle` valide les deux familles de règles. */
const { DECLENCHEURS_DOC, DECLENCHEURS_REMISE, estDeclencheurEvenement, destinataireValide } = require('./reglesDocument.js');

/** Les trois dates de départ possibles. L'écran propose exactement celles-là. */
const DECLENCHEURS = {
    fin_session: {
        libelle: 'la fin de la session',
        /* La colonne lue, et la table où la chercher : le contrôleur compose la requête avec. */
        colonne: 's.end_date',
    },
    debut_session: { libelle: 'le début de la session', colonne: 's.start_date' },
    inscription: { libelle: 'l’inscription du stagiaire', colonne: 'e.created_at' },
};
const UNITES = { jour: 'jour(s)', mois: 'mois', annee: 'année(s)' };
const SENS = { apres: 'après', avant: 'avant' };
const MAX_DECALAGE = { jour: 730, mois: 60, annee: 5 };
/* Un passage n'envoie pas plus que ça : au-delà, c'est une campagne, et le SMTP de l'école la
   traiterait comme telle. Le reste part au passage suivant — rien n'est perdu. */
const MAX_PAR_PASSAGE = 100;

/** AAAA-MM-JJ d'une date, quelle que soit sa forme d'origine (Date, chaîne, datetime). */
function jourDe(v) {
    if (!v) return null;
    if (typeof v === 'string') {
        const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(v.trim());
        return m ? m[0] : null;
    }
    if (v instanceof Date && !Number.isNaN(v.getTime())) {
        const p = (n) => String(n).padStart(2, '0');
        return `${v.getFullYear()}-${p(v.getMonth() + 1)}-${p(v.getDate())}`;
    }
    return null;
}

/**
 * AAAA-MM-JJ (ou une Date) → JJ/MM/AAAA, le format FRANÇAIS. Vide / méconnaissable → vide.
 * ON DÉCOUPE LA CHAÎNE (via `jourDe`), jamais `new Date(v).getDate()` : ce dernier lit une date SANS
 * heure comme minuit UTC puis la rend dans le fuseau local — un 16 devient un 15 à l'ouest de
 * Greenwich. Les e-mails programmés affichaient les dates en AAAA-MM-JJ, telles que les rend
 * `DATE_FORMAT` ; cette fonction les met en français À L'AFFICHAGE, sans toucher à la valeur qui
 * sert au calcul de `dateCible`.
 */
function dateFr(v) {
    const j = jourDe(v);
    if (!j) return '';
    const [a, m, d] = j.split('-');
    return `${d}/${m}/${a}`;
}

/**
 * La date d'envoi : la date de départ, décalée.
 *
 * LES MOIS ET LES ANNÉES SE COMPTENT EN MOIS, PAS EN JOURS — « trois mois après le 30 novembre »
 * est le 28 février ou le 1er mars selon qu'on compte en mois ou en 90 jours. On garde le mois
 * civil, et on BORNE AU DERNIER JOUR du mois d'arrivée : le 31 janvier plus un mois donnerait
 * sinon le 3 mars, ce que personne n'appelle « un mois plus tard ».
 */
function dateCible({ depart, sens = 'apres', decalage = 0, unite = 'jour' }) {
    const jour = jourDe(depart);
    if (!jour) return null;
    const [a, m, j] = jour.split('-').map(Number);
    const signe = sens === 'avant' ? -1 : 1;
    const n = Math.max(0, Math.round(Number(decalage) || 0)) * signe;
    if (unite === 'jour') {
        const d = new Date(Date.UTC(a, m - 1, j + n));
        return d.toISOString().slice(0, 10);
    }
    const mois = unite === 'annee' ? n * 12 : n;
    const total = (a * 12) + (m - 1) + mois;
    const annee = Math.floor(total / 12);
    const moisCible = (total % 12 + 12) % 12;
    /* Le 0e jour du mois SUIVANT est le dernier du mois visé : 28, 29, 30 ou 31, sans table. */
    const dernier = new Date(Date.UTC(annee, moisCible + 1, 0)).getUTCDate();
    const d = new Date(Date.UTC(annee, moisCible, Math.min(j, dernier)));
    return d.toISOString().slice(0, 10);
}

/** « 3 mois après la fin de la session » — la règle dite en une ligne, pour l'écran et le journal. */
function phraseRegle(r) {
    /* Un déclencheur d'événement n'a ni décalage ni sens : il se dit « Quand un document est signé ». */
    if (r && estDeclencheurEvenement(r.declencheur)) {
        const evt = DECLENCHEURS_DOC[r.declencheur] || DECLENCHEURS_REMISE[r.declencheur];
        return `Quand ${evt.libelle}`;
    }
    const d = DECLENCHEURS[r && r.declencheur];
    if (!d) return '';
    const n = Math.max(0, Math.round(Number(r.decalage) || 0));
    if (n === 0) return `Le jour de ${d.libelle}`;
    const unite = UNITES[r.unite] || UNITES.jour;
    return `${n} ${unite} ${SENS[r.sens] || SENS.apres} ${d.libelle}`;
}

/**
 * Ce que l'école enregistre pour une règle → `{ valeurs }` ou `{ erreur }`.
 *
 * LE DÉCALAGE EST BORNÉ, et pas seulement « positif » : « 4000 jours après » n'est pas une règle,
 * c'est une faute de frappe qui dormirait onze ans avant de se voir.
 */
function lireRegle(b = {}, { jetons = [] } = {}) {
    const nom = String(b.nom == null ? '' : b.nom).replace(/\s+/g, ' ').trim().slice(0, 120);
    if (!nom) return { erreur: 'Donnez un nom à cette règle : c’est ce qui la distingue dans la liste.' };
    const declencheur = String(b.declencheur || '');
    const estEvt = estDeclencheurEvenement(declencheur); // document OU remise : immédiat
    if (!estEvt && !DECLENCHEURS[declencheur]) return { erreur: 'Choisissez à partir de quel événement l’envoi se fait.' };

    /* LE DÉCALAGE N'EXISTE QUE POUR LES DÉCLENCHEURS DE DATE : un événement (document envoyé / signé,
       remise déposée) part à l'instant. Pour une règle d'événement, sens et décalage restent neutres. */
    let unite = 'jour';
    let sens = 'apres';
    let decalage = 0;
    if (!estEvt) {
        unite = UNITES[b.unite] ? b.unite : 'jour';
        sens = SENS[b.sens] ? b.sens : 'apres';
        decalage = Math.max(0, Math.round(Number(b.decalage) || 0));
        if (decalage > MAX_DECALAGE[unite]) {
            return { erreur: `Le décalage ne peut pas dépasser ${MAX_DECALAGE[unite]} ${UNITES[unite]}.` };
        }
        /* UNE INSCRIPTION N'A PAS D'AVANT : elle n'est pas connue avant d'exister. Le dire vaut mieux
           que d'enregistrer une règle qui ne partirait jamais. */
        if (declencheur === 'inscription' && sens === 'avant' && decalage > 0) {
            return { erreur: 'Une inscription ne se connaît pas à l’avance : choisissez « après ».' };
        }
    }
    /* À QUI part le message (migration 196) : le stagiaire par défaut, comme les règles d'avant. */
    const destinataire = destinataireValide(b.destinataire) ? b.destinataire : 'stagiaire';
    const objet = String(b.objet == null ? '' : b.objet).replace(/\s+/g, ' ').trim().slice(0, 200);
    const corps = String(b.corps == null ? '' : b.corps).replace(/\r\n?/g, '\n').trim().slice(0, 4000);
    if (!objet) return { erreur: 'L’objet est obligatoire.' };
    if (!corps) return { erreur: 'Écrivez le message qui partira.' };
    const connus = new Set(jetons);
    const inconnu = [...(objet.match(/\{[^{}]+\}/g) || []), ...(corps.match(/\{[^{}]+\}/g) || [])]
        .map((j) => j.slice(1, -1).trim()).find((j) => !connus.has(j));
    if (inconnu) return { erreur: `Le jeton {${inconnu}} n’existe pas. Disponibles : ${jetons.map((j) => `{${j}}`).join(', ')}.` };
    /* UNE OU PLUSIEURS FORMATIONS (migration 198). `program_ids` est la liste choisie ; vide = toutes.
       `program_id` reste EN PHASE : une seule formation → cette colonne la porte (et un revert de la
       198 la conserve) ; zéro ou plusieurs → NULL. L'ancien client n'envoie que `program_id` : on le
       relit comme une liste d'un élément, pour ne rien perdre d'une page ouverte avant le déploiement. */
    const brut = Array.isArray(b.program_ids) ? b.program_ids : (b.program_id ? [b.program_id] : []);
    const program_ids = [...new Set(brut.filter((x) => typeof x === 'string' && x).map(String))].slice(0, 50);
    const program_id = program_ids.length === 1 ? program_ids[0] : null;
    /* QCM JOINT (migration 220). Si la règle joint un QCM, le jeton {Lien QCM} DOIT figurer dans
       l'objet ou le message : sans lui, l'e-mail partirait sans lien et le stagiaire ne pourrait pas
       répondre. Le passage, lui, matérialise le QCM et remplit le jeton. */
    const quiz_id = b.quiz_id ? String(b.quiz_id) : null;
    if (quiz_id && !/\{\s*Lien QCM\s*\}/.test(`${objet}\n${corps}`)) {
        return { erreur: 'Vous joignez un QCM : placez le jeton {Lien QCM} dans l’objet ou le message pour que le stagiaire puisse y répondre.' };
    }
    return { valeurs: {
        nom, declencheur, sens, decalage, unite,
        program_id, program_ids, quiz_id,
        /* Le modèle filtré n'a de sens que pour un événement de document ; une règle de date filtre
           par formation. Le ciblage stagiaire / entreprise vaut pour les deux familles. */
        template_slug: (estEvt && b.template_slug) ? String(b.template_slug).slice(0, 60) : null,
        destinataire,
        learner_id: b.learner_id ? String(b.learner_id) : null,
        company_id: b.company_id ? String(b.company_id) : null,
        objet, corps, actif: b.actif === false ? 0 : 1,
    } };
}

/**
 * LES VALEURS DES JETONS D'UNE RÈGLE — une seule fois pour les TROIS points d'envoi : le passage des
 * règles de DATE, le crochet des DOCUMENTS et le crochet des REMISES. Chacun recopiait cette liste,
 * et c'est ainsi que {Civilité} manquait partout (il n'existait qu'« Écrire à un groupe ») et que les
 * dates sortaient en AAAA-MM-JJ : trois copies à corriger, dont deux qu'on oubliait. Les dates
 * arrivent en AAAA-MM-JJ (`DATE_FORMAT`) et servent AUSSI au calcul de `dateCible` : on ne les met au
 * format français qu'ICI. {Document} ne vaut que pour une règle d'événement ; une règle de date le
 * laisse vide (son appelant ne le passe pas).
 */
function valeursRegle({ civility, first_name, last_name, formation, code, debut, fin, document } = {}, orgName) {
    return {
        'Civilité': civility || '', 'Prénom': first_name || '', Nom: last_name || '',
        Organisme: orgName || 'École Pizza',
        Formation: formation || code || '',
        Session: [code, dateFr(debut)].filter(Boolean).join(' du '),
        'Date de fin': dateFr(fin), 'Date de début': dateFr(debut),
        Document: document || '',
        /* Vide par défaut : le passage le remplace par le lien signé quand la règle JOINT un QCM
           (migration 220). Présent ici pour que JETONS_REGLE le propose et que `lireRegle` l'accepte. */
        'Lien QCM': '',
    };
}

module.exports = {
    DECLENCHEURS, UNITES, SENS, MAX_DECALAGE, MAX_PAR_PASSAGE,
    jourDe, dateFr, dateCible, phraseRegle, lireRegle, valeursRegle,
};
