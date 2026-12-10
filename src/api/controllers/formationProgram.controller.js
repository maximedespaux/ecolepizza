const crypto = require('crypto');
const { normaliserGroupesPieces } = require('../lib/groupesPieces.js');
const { colonneOuNull, tableExiste, colonneExiste } = require('../lib/colonnes.js');
const { logAudit } = require('../lib/audit.js');
const Arbo = require('../lib/arborescenceArchive.js');
const { rattacherSiOrphelin, detacherFormation } = require('../lib/qcmFormations.js');
const db = require('../config/database.js');
const { matchFormation, matchStep, stepSigners } = require('../lib/documents.js');
const { matchCustom, loadConditionMap } = require('../lib/conditions.js');
const { loadEquivalences, equivalenceMap, alertesParSlug } = require('../lib/equivalence.js');
const { loadOrgSteps } = require('./template.controller.js');
const { lireMontant } = require('../lib/montantSaisi.js');

/* LE MONTANT NET D'UNE FORMATION se TAPE en français (« 1 250,00 ») : il partait TEL QUEL dans
   l'INSERT, et MariaDB, en mode strict, refuse « 1250,00 » dans un DECIMAL — erreur 500, formation
   non enregistrée (hors mode strict : 1250, les centimes perdus en silence). Vide → NULL, comme
   avant ; illisible → NaN, que l'appelant REFUSE ; lisible → la base garde le point. */
const prixFormation = (v) => (v === '' || v == null ? null : lireMontant(v));
const PRIX_ILLISIBLE = 'Montant net illisible : écrivez-le par exemple 1250,00.';

// Parse d'une condition `applies_when` stockée (chaîne JSON en base, ou déjà objet). Tolérant :
// une valeur illisible vaut « aucune condition » plutôt que de casser tout le parcours.
const parseAW = (v) => {
    if (v == null) return {};
    if (typeof v === 'object') return v;
    try { return JSON.parse(v); } catch { return {}; }
};

/**
 * Étapes documentaires d'une formation : documents candidats (selon rs/hygiène/
 * jours) + surcharge program_step (inclusion/ordre). Renvoie la liste ordonnée
 * avec un drapeau `active`.
 */
async function formationSteps(conn, orgId, program) {
    const orgSteps = await loadOrgSteps(orgId);
    const candidates = orgSteps.filter((s) => s.active && matchFormation(s.applies_when, program));
    let rows = [];
    /* `facultatif` (migration 188) : sondé une fois, puis demandé dans chaque forme de la cascade
       ci-dessous — sans la colonne, `0`, et toutes les étapes comptent comme avant. */
    const fac = await colonneExiste(conn, 'program_step', 'facultatif') ? ', facultatif' : ', 0 AS facultatif';
    try {
        [rows] = await conn.query(`SELECT slug, sort_order, active, or_group, applies_when${fac} FROM program_step WHERE program_id = ?`, [program.id]);
    } catch (e) {
        if (!(e && e.code === 'ER_BAD_FIELD_ERROR')) throw e;
        // applies_when (migration 140) absente : on relit sans. Puis, si or_group (052) manque
        // aussi, on retombe sur le minimum. Le parcours doit rester lisible sans ces colonnes.
        try {
            [rows] = await conn.query(`SELECT slug, sort_order, active, or_group${fac} FROM program_step WHERE program_id = ?`, [program.id]);
        } catch (e2) {
            if (!(e2 && e2.code === 'ER_BAD_FIELD_ERROR')) throw e2;
            [rows] = await conn.query(`SELECT slug, sort_order, active${fac} FROM program_step WHERE program_id = ?`, [program.id]);
        }
    }
    const overlay = new Map(rows.map((r) => [r.slug, r]));
    // Facultative DANS CETTE FORMATION (migration 188) : visible, faisable, hors décompte.
    const facultatif = (slug) => !!(overlay.get(slug) && Number(overlay.get(slug).facultatif));

    // Étapes documentaires classiques. or_group : surcharge program_step sinon défaut.
    const docSteps = candidates.map((s) => {
        const o = overlay.get(s.slug);
        return {
            slug: s.slug, label: s.label, doc_type: s.doc_type, quiz_id: null, day: null,
            applies_when: s.applies_when || {},
            signable: !!s.signable, stagiaire_sign: !!s.stagiaire_sign, company_sign: !!s.company_sign,
            signers: stepSigners(s), // liste des signataires requis (pour le badge « à signer »)
            company_level: !!s.company_level,
            or_group: o ? (o.or_group || null) : (s.or_group || null),
            sort_order: o ? o.sort_order : s.sort_order,
            /* SANS EXCEPTION ENREGISTRÉE, C'EST LE MODÈLE QUI DÉCIDE. Un modèle du socle, ou
               créé avant la migration 155, entre dans le parcours comme toujours. Un modèle
               créé depuis n'y entre QUE si on l'y active — sans quoi il fallait penser à le
               désactiver dans chaque formation, une par une, à chaque création.
               Même logique que les pièces et les feuilles d'émargement juste en dessous :
               jamais imposées d'office à toutes les formations. */
            active: o ? !!o.active : s.parcours_defaut !== 0,
            facultatif: facultatif(s.slug),
        };
    });

    /* PIÈCES À FOURNIR (slug « piece:<id> ») — la troisième nature d'étape, à côté des
     * documents et des QCM. Le sens est inversé : ce n'est pas l'école qui produit, c'est le
     * stagiaire qui envoie (copie de pièce d'identité recto/verso…). Elles sont proposées ici
     * pour que le POINT DE RUPTURE joue aussi sur elles : « pas d'accès à l'émargement tant
     * que l'identité n'est pas validée » se règle alors sans écrire une ligne.
     * Requête à part et try/catch : la table arrive avec la migration 127, et le parcours doit
     * rester utilisable sans elle. */
    let pieceSteps = [];
    try {
        // Condition DE TYPE (migration 209) : sondée à part, sinon son absence ferait disparaître
        // TOUTES les pièces du parcours (le catch ci-dessous avale ER_BAD_FIELD_ERROR). Repli : NULL.
        const awType = await colonneExiste(conn, 'piece_type', 'applies_when') ? 'applies_when' : 'NULL AS applies_when';
        const [pieces] = await conn.query(
            `SELECT id, label, consigne, fichiers_attendus, ${awType} FROM piece_type WHERE organization_id = ? AND active = 1 ORDER BY label`,
            [orgId]);
        pieceSteps = pieces.map((pc) => {
            const slug = `piece:${pc.id}`;
            const o = overlay.get(slug);
            return {
                slug, label: pc.label, doc_type: 'PIECE', quiz_id: null, piece_id: pc.id,
                consigne: pc.consigne, fichiers_attendus: pc.fichiers_attendus, day: null,
                // Une pièce ne se signe pas : elle se DÉPOSE puis se vérifie. Les badges de
                // signature n'ont donc aucun sens ici, et les afficher tromperait.
                signable: false, stagiaire_sign: false, company_sign: false, company_level: false,
                // Choix « OU » PAR FORMATION : quelles pièces sont interchangeables (or_group), et
                // sous quelle condition CELLE-CI est demandée (applies_when). Portés par program_step,
                // distincts des équivalences d'organisme (réservées aux documents).
                or_group: o ? (o.or_group || null) : null,
                applies_when: parseAW(o && o.applies_when),
                // Condition DE TYPE (migration 209), réglée dans Modèles comme pour un document :
                // elle s'ajoute à celle par formation (le `passes()` de resoudreVariantes exige les deux).
                cond_type: parseAW(pc.applies_when),
                sort_order: o ? o.sort_order : 15, // tôt dans le parcours : c'est un préalable
                active: o ? !!o.active : false,    // jamais imposée d'office à toutes les formations
                facultatif: facultatif(slug),
            };
        });
    } catch (e) { if (!(e && (e.code === 'ER_NO_SUCH_TABLE' || e.code === 'ER_BAD_FIELD_ERROR'))) throw e; }

    /* REMISES (slug « remise:<id> ») — la QUATRIÈME nature d'étape, et le miroir de la
     * précédente : ici c'est l'école qui remet un fichier NOMINATIF au stagiaire (diplôme obtenu
     * ailleurs, attestation d'un certificateur, carte professionnelle), et le stagiaire qui en
     * accuse réception. À ne pas confondre avec un modèle dont le corps est un PDF : celui-là
     * est identique pour tout le monde, c'est précisément ce qui le disqualifie ici.
     * Même prudence qu'au-dessus : la table arrive avec la migration 160, le parcours doit
     * rester utilisable sans elle. */
    let remiseSteps = [];
    try {
        /* À QUI la remise va (migration 188) : le stagiaire, ou son entreprise. Sans la colonne,
           au stagiaire — le comportement d'avant. */
        const dest = await colonneExiste(conn, 'remise_type', 'destinataire') ? 'destinataire' : "'STAGIAIRE' AS destinataire";
        // Nombre de documents (migration 203) : porté par l'étape, pour afficher « fichiers / max ».
        const nb = await colonneExiste(conn, 'remise_type', 'nb_documents') ? 'nb_documents, nb_mode' : "0 AS nb_documents, 'PLAFOND' AS nb_mode";
        // Condition DE TYPE (migration 209) : sondée à part (sinon son absence masquerait toutes les remises). Repli : NULL.
        const awType = await colonneExiste(conn, 'remise_type', 'applies_when') ? 'applies_when' : 'NULL AS applies_when';
        const [remises] = await conn.query(
            `SELECT id, label, consigne, ${dest}, ${nb}, ${awType} FROM remise_type WHERE organization_id = ? AND active = 1 ORDER BY label`,
            [orgId]);
        remiseSteps = remises.map((rm) => {
            const slug = `remise:${rm.id}`;
            const o = overlay.get(slug);
            return {
                slug, label: rm.label, doc_type: 'REMISE', quiz_id: null, piece_id: null, remise_id: rm.id,
                consigne: rm.consigne, day: null,
                // Une remise ne se signe pas : elle se dépose, puis s'accuse. Afficher des badges
                // de signature ferait attendre un geste qui n'existe pas.
                signable: false, stagiaire_sign: false, company_sign: false, company_level: false,
                or_group: o ? (o.or_group || null) : null,
                applies_when: parseAW(o && o.applies_when),
                // Condition DE TYPE (migration 209), réglée dans Modèles comme pour un document : s'ajoute à la condition par formation.
                cond_type: parseAW(rm.applies_when),
                // TARD dans le parcours, à l'inverse d'une pièce à fournir : on remet un diplôme
                // à la fin, on demande une carte d'identité au début.
                sort_order: o ? o.sort_order : 900,
                active: o ? !!o.active : false,    // jamais imposée d'office à toutes les formations
                facultatif: facultatif(slug),
                destinataire: rm.destinataire === 'ENTREPRISE' ? 'ENTREPRISE' : 'STAGIAIRE',
                nb_documents: Number(rm.nb_documents) || 0,
                nb_mode: rm.nb_mode === 'REQUIS' ? 'REQUIS' : 'PLAFOND',
            };
        });
    } catch (e) { if (!(e && (e.code === 'ER_NO_SUCH_TABLE' || e.code === 'ER_BAD_FIELD_ERROR'))) throw e; }

    // QCM ajoutables comme étapes (slug « quiz:<id> ») : ceux rattachés à cette
    // formation, ET ceux non rattachés (program_id NULL) — pour qu'un QCM nouvellement
    // créé soit proposé dans le parcours de n'importe quelle formation.
    /* `parcours_defaut` (migration 156) est facultative : sans elle on relit sans, et un QCM est
       réputé entrer dans les parcours — le comportement d'avant. Le parcours doit rester lisible
       que la migration soit jouée ou non. */
    /* UN QCM PEUT SERVIR À PLUSIEURS FORMATIONS (migration 163) : il est candidat ici si CETTE
       formation est l'une des siennes (`quiz_program`, ou sa formation principale), ou s'il n'en a
       AUCUNE. Et son jour est celui de cette formation — « Hygiène » tombe au jour 3 en HYG, au
       jour 4 en NIV1H. Sans la table, le filtre d'avant, inchangé. */
    const avecLiens = await tableExiste(conn, 'quiz_program');
    let quizzes = [];
    const selQuiz = (col) => (avecLiens
        ? `SELECT q.id, q.title, COALESCE(qp.day, q.day) AS day${col ? ', q.parcours_defaut' : ''}
             FROM quiz q
             LEFT JOIN quiz_program qp ON qp.quiz_id = q.id AND qp.program_id = ?
            WHERE q.organization_id = ? AND q.active = 1
              AND (qp.quiz_id IS NOT NULL OR q.program_id = ?
                   OR (q.program_id IS NULL AND NOT EXISTS (SELECT 1 FROM quiz_program x WHERE x.quiz_id = q.id)))
            ORDER BY (qp.quiz_id IS NULL AND q.program_id IS NULL), q.title`
        : `SELECT id, title, day${col} FROM quiz
          WHERE organization_id = ? AND (program_id = ? OR program_id IS NULL) AND active = 1
          ORDER BY (program_id IS NULL), title`);
    const paramsQuiz = avecLiens ? [program.id, orgId, program.id] : [orgId, program.id];
    try {
        [quizzes] = await conn.query(selQuiz(', parcours_defaut'), paramsQuiz);
    } catch (e) {
        if (!(e && e.code === 'ER_BAD_FIELD_ERROR')) throw e;
        [quizzes] = await conn.query(selQuiz(''), paramsQuiz);
    }
    const quizSteps = quizzes.map((q) => {
        const slug = `quiz:${q.id}`;
        const o = overlay.get(slug);
        // Ordre par défaut d'après le jour : négatif (avant) en tête, sinon intercalé (jour*10+5).
        const dflt = q.day != null ? Number(q.day) * 10 + 5 : 555;
        return {
            slug, label: q.title, doc_type: 'QCM', quiz_id: q.id, day: q.day,
            signable: true, stagiaire_sign: true, company_level: false,
            sort_order: o ? o.sort_order : dflt,
            /* MÊME RÈGLE QUE LES DOCUMENTS (migrations 155/156) : sans exception enregistrée,
               c'est le QCM qui décide. Un QCM non rattaché était candidat dans TOUTES les
               formations et y entrait actif — dupliquer un QCM l'ajoutait donc partout d'un
               coup, la duplication le créant volontairement non rattaché. Le rattachement dit
               désormais qui PEUT l'utiliser, ce réglage s'il y entre TOUT SEUL. */
            active: o ? !!o.active : q.parcours_defaut !== 0,
            facultatif: facultatif(slug),
        };
    });

    // Modèles de feuille d'émargement, ajoutés comme étapes attribuables (opt-in).
    // Contrairement aux documents classiques, ils sont INACTIFS par défaut : on ne
    // les génère que si on les ajoute explicitement au parcours de la formation.
    let emargSteps = [];
    try {
        let tpls;
        try {
            [tpls] = await conn.query(
                'SELECT slug, name, sort_order, applies_when, config FROM emargement_template WHERE organization_id = ? AND active = 1 ORDER BY sort_order, name',
                [orgId]
            );
        } catch (e2) {
            if (e2 && e2.code === 'ER_BAD_FIELD_ERROR') {
                [tpls] = await conn.query('SELECT slug, name, sort_order, config FROM emargement_template WHERE organization_id = ? AND active = 1 ORDER BY sort_order, name', [orgId]);
            } else { throw e2; }
        }
        const parseJSON = (v) => { if (!v) return {}; try { return typeof v === 'string' ? JSON.parse(v) : v; } catch { return {}; } };
        emargSteps = (tpls || []).map((t) => {
            const aw = parseJSON(t.applies_when);
            const cfg = parseJSON(t.config);
            return { slug: t.slug, name: t.name, sort_order: t.sort_order, applies_when: aw, config: cfg };
        }).filter((t) => matchFormation(t.applies_when, program)).map((t) => {
            const o = overlay.get(t.slug);
            return {
                slug: t.slug, label: t.name, doc_type: 'EMARGEMENT', quiz_id: null, day: null,
                applies_when: t.applies_when || {}, signable: true, stagiaire_sign: true, company_level: false,
                or_group: o ? (o.or_group || null) : null, emargement: true,
                sort_order: o ? o.sort_order : (t.sort_order || 75),
                active: o ? !!o.active : false,
                facultatif: facultatif(t.slug),
            };
        });
    } catch (e) { if (!(e && (e.code === 'ER_BAD_FIELD_ERROR' || e.code === 'ER_NO_SUCH_TABLE'))) throw e; }

    return [...docSteps, ...quizSteps, ...pieceSteps, ...remiseSteps, ...emargSteps].sort((a, b) => a.sort_order - b.sort_order);
}

/**
 * Résolution des choix « OU » d'un parcours — fonction PURE (sans base, donc testable seule).
 *   `active` = étapes actives ; `ctx` = dossier (financement, RS…) ; `conds` = conditions
 *   personnalisées (map) ; `eq` = équivalences d'organisme (map slug → { group }).
 *
 * Une étape ISOLÉE passe si ses conditions correspondent au dossier. Un groupe « OU » ne garde
 * qu'UNE variante : la plus spécifique qui s'applique, sinon la première — une copie marquée
 * `repli`, affichée (jamais de jalon perdu) mais jamais exigée (lib/pointDeRupture.js).
 * DEUX sources de groupe, disjointes : les DOCUMENTS par équivalence d'organisme, les PIÈCES par
 * `program_step.or_group` (par formation) — d'où le préfixe `piece:` qui isole leurs espaces.
 */
/* Clé d'un pas dans la carte d'équivalences « OU ». Une FEUILLE D'ÉMARGEMENT vit dans son propre
   espace de noms (`emarg:`) — jamais fusionnée avec un document qui aurait le même slug, comme les
   pièces le sont via `piece:`. Un document garde son slug nu (compat : rien ne change pour eux). */
const cleEquivalence = (s) => (s.emargement ? `emarg:${s.slug}` : s.slug);

function resoudreVariantes(active, ctx, conds, eq) {
    // Une étape « passe » si c'est un QCM ou si ses conditions correspondent au dossier.
    // `cond_type` = condition DE TYPE des pièces/remises (migration 209), en PLUS de celle par
    // formation (`applies_when`). Les deux doivent tenir. Absent (documents, QCM) → matchCustom rend true.
    const passes = (s) => s.quiz_id || (matchStep(s.applies_when, ctx) && matchCustom(s.applies_when, ctx, conds) && matchCustom(s.cond_type, ctx, conds));
    const groupOf = (s) => {
        const e = eq && eq.get(cleEquivalence(s));
        if (e) return e.group; // équivalences d'organisme (documents ET feuilles d'émargement)
        // Pièces à fournir : choix « OU » PAR FORMATION porté par program_step.or_group. Espace de
        // noms distinct (préfixe) pour ne JAMAIS fusionner une pièce avec un groupe d'équivalence.
        if (s.doc_type === 'PIECE' && s.or_group) return `piece:${s.or_group}`;
        return null;
    };
    // Spécificité d'une variante = nombre de contraintes (built-in + conditions perso).
    // Sert à départager plusieurs variantes qui s'appliquent au même dossier : on garde
    // la PLUS SPÉCIFIQUE (ex. « Devis entreprise » [pro + OPCO] l'emporte sur « Devis pro »
    // [pro] quand le dossier est pro AVEC un OPCO), indépendamment de l'ordre.
    const specificity = (s) => {
        const a = s.applies_when || {};
        let n = 0;
        for (const k of ['financing', 'rs', 'hygiene', 'jours', 'agefice']) if (a[k] != null) n++;
        if (Array.isArray(a.conditions)) n += a.conditions.length;
        return n;
    };

    // Pour un groupe « OU » : on garde UNE seule variante — la plus spécifique qui
    // s'applique au dossier, sinon la première (défaut) pour ne JAMAIS faire disparaître
    // le jalon. Pour une étape isolée : filtrée par ses propres conditions.
    const out = [];
    const seen = new Set();
    for (const s of active) {
        const g = groupOf(s);
        if (!g) { if (passes(s)) out.push(s); continue; }
        if (seen.has(g)) continue;
        seen.add(g);
        const members = active.filter((m) => groupOf(m) === g);
        const passing = members.filter(passes);
        /* LE REPLI EST MARQUÉ. Aucune variante ne s'applique : la première reste pour que le jalon
           soit VISIBLE, mais ce dossier n'aura pas ce document. On le dit (`repli: true`), sur une
           COPIE — l'étape d'origine sert aussi aux dossiers pour qui elle s'applique. Sans ce
           marquage, le point d'accès réclamait le `contrat` des particuliers à une stagiaire
           professionnelle : seul membre ACTIF du groupe, la variante professionnelle vivant dans
           la section entreprise (constaté le 2026-09-24). */
        const chosen = passing.length
            ? passing.reduce((best, m) => (specificity(m) > specificity(best) ? m : best), passing[0])
            : { ...members[0], repli: true };
        out.push(chosen);
    }
    return out;
}

/**
 * Collapse des choix « OU » pour le parcours ENTREPRISE (`company_steps`).
 *
 * DIFFÉRENCE AVEC `resoudreVariantes` : ici on NE FILTRE PAS les étapes isolées par leurs
 * conditions. La section entreprise est une liste EXPLICITE, choisie à la main — chaque document
 * qu'on y a mis doit y rester, quel que soit le financement du dossier. On ne touche qu'aux
 * GROUPES d'équivalence : deux variantes interchangeables (devis professionnel / devis AGEFICE)
 * ne doivent compter que pour UN jalon, et c'est la variante applicable au dossier (par son
 * financeur / ses conditions) qui est retenue — sinon la première du groupe, marquée `repli`
 * (visible mais jamais exigée), pour ne JAMAIS faire disparaître le jalon.
 *
 * POURQUOI C'EST NÉCESSAIRE. `companyParcours` renvoie les slugs de `company_steps` tels quels,
 * sans collapser. Si l'on y met les deux devis (via le « + OU » du parcours entreprise), le
 * Suivi et la feuille de route comptaient DEUX étapes « devis » et en affichaient deux, là où le
 * stagiaire n'en remplit qu'une. La complétion, elle, suivait déjà (matchDoc retombe sur le même
 * `doc_type`) ; c'est le DÉCOMPTE et l'AFFICHAGE qu'il faut corriger.
 */
function resoudreVariantesEntreprise(steps, ctx, conds, eq) {
    // `cond_type` = condition DE TYPE des pièces/remises (migration 209), en PLUS de celle par
    // formation (`applies_when`). Les deux doivent tenir. Absent (documents, QCM) → matchCustom rend true.
    const passes = (s) => s.quiz_id || (matchStep(s.applies_when, ctx) && matchCustom(s.applies_when, ctx, conds) && matchCustom(s.cond_type, ctx, conds));
    const specificity = (s) => {
        const a = s.applies_when || {};
        let n = 0;
        for (const k of ['financing', 'rs', 'hygiene', 'jours', 'agefice']) if (a[k] != null) n++;
        if (Array.isArray(a.conditions)) n += a.conditions.length;
        return n;
    };
    const groupOf = (s) => { const e = eq && eq.get(cleEquivalence(s)); return e ? e.group : null; };
    /* UN DOCUMENT de la section entreprise est une liste EXPLICITE : choisi à la main, il reste —
       SAUF s'il porte une CONDITION PERSO (Modèles → Conditions), qui doit alors FILTRER, exactement
       comme une PIÈCE / REMISE. Sans ça, un document « OPCO » (programme de formation) restait sur un
       dossier entreprise SANS OPCO (relevé le 2026-10-21, B. LANNUZEL via LA TOSC — ni lui ni
       l'entreprise n'a d'OPCO, et sa condition `company.opco`/`learner.opco` non vide était ignorée).
       Un document SANS condition reste toujours montré. La condition est évaluée avec les faits DU
       DOSSIER (`ctx`) — donc l'OPCO de CE stagiaire et de SON entreprise.
       Les pièces/remises, elles, sont filtrées par leur condition de type et de formation depuis le
       2026-10-19 (variantes AGEFICE/FAFCEA qui restaient toutes). Le court-circuit « aucune équivalence
       → tout passe » a été retiré à cette occasion : on boucle toujours, groupOf rendant null si eq vide. */
    const aUneConditionPerso = (s) => {
        const c = (s.applies_when || {}).conditions;
        return Array.isArray(c) && c.length > 0;
    };
    const gardee = (s) => {
        if (s.doc_type === 'PIECE' || s.doc_type === 'REMISE') return passes(s);
        return !aUneConditionPerso(s) || passes(s); // document : filtré seulement s'il a une condition
    };
    const out = [];
    const seen = new Set();
    for (const s of steps) {
        const g = groupOf(s);
        if (!g) { if (gardee(s)) out.push(s); continue; } // isolée : document gardé, pièce/remise filtrée
        if (seen.has(g)) continue;
        seen.add(g);
        const membres = steps.filter((m) => groupOf(m) === g);
        if (membres.length < 2) { out.push(s); continue; } // un seul membre présent : pas de « OU » réel
        const passing = membres.filter(passes);
        const chosen = passing.length
            ? passing.reduce((best, m) => (specificity(m) > specificity(best) ? m : best), passing[0])
            : { ...membres[0], repli: true };
        out.push(chosen);
    }
    return out;
}

/**
 * Parcours documentaire d'un DOSSIER précis : parcours de la formation filtré par
 * les conditions du dossier (financement, AGEFICE…) pour ne garder que la bonne
 * variante (devis particulier/entreprise, attestation d'assiduité, etc.).
 * ctx = { financing, rsCode, hygiene, jours, agefice }.
 */
async function enrollmentSteps(conn, orgId, program, ctx, condById, eqMap) {
    const steps = await formationSteps(conn, orgId, program);
    // Conditions personnalisées (Modeles → Conditions) évaluées en plus des intégrées.
    const conds = condById || await loadConditionMap(conn, orgId);
    // Carte des équivalences « OU » (slug -> groupe) pour collapser les variantes.
    const eq = eqMap || equivalenceMap(await loadEquivalences(conn, orgId));
    return resoudreVariantes(steps.filter((s) => s.active), ctx, conds, eq);
}

/**
 * GET /api/formations — catalogue des formations de l'organisme.
 */
/**
 * GET /api/formations — la liste, AVEC le nombre de choix « OU » mal conditionnés.
 *
 * Le diagnostic est fait UNE fois pour tout l'organisme : un groupe cassé l'est indépendamment
 * de la formation. Ce qui varie, c'est de savoir QUELLES formations l'utilisent réellement —
 * d'où une seule requête sur les étapes actives, et non une par formation.
 *
 * Toute cette partie est en try/catch : un diagnostic est un CONFORT. S'il échoue, la liste des
 * formations doit sortir quand même — l'inverse ferait disparaître la page pour un badge.
 */
const getPrograms = async (req, res) => {
    try {
        const conn = db.promise();
        const orgId = req.user.organization_id;
        const [progs] = await conn.query(
            `SELECT id, organization_id, code, level, color, title, days, hours, price, audience,
                    objectives, objective_general, duration_detail, program_detail,
                    ${await colonneOuNull(conn, 'training_program', 'prerequisites')},
                    rs_code, hygiene, active, sort_order, created_at
             FROM training_program WHERE organization_id = ? ORDER BY sort_order, code`, [orgId]);
        try {
            const bySlug = new Map((await loadOrgSteps(orgId)).map((x) => [x.slug, x]));
            const alertes = alertesParSlug(await loadEquivalences(conn, orgId), bySlug);
            if (alertes.size) {
                const [actives] = await conn.query(
                    'SELECT program_id, slug FROM program_step WHERE organization_id = ? AND active = 1', [orgId]);
                const parProg = new Map();
                for (const a of actives) {
                    if (!alertes.has(a.slug)) continue;
                    // Un même groupe cassé touche plusieurs slugs : on compte les GROUPES, pas
                    // les étapes, sinon un « OU » à deux variantes s'annoncerait comme deux
                    // problèmes distincts.
                    (parProg.get(a.program_id) || parProg.set(a.program_id, new Set()).get(a.program_id))
                        .add(alertes.get(a.slug).groupe);
                }
                progs.forEach((p) => { p.alertes_conditions = (parProg.get(p.id)?.size) || 0; });
            }
        } catch (e) { console.error('Diagnostic conditions (non bloquant) :', e.message); }
        return res.json({ data: progs });
    } catch (err) {
        console.error('Erreur récupération formations :', err);
        return res.status(500).json({ error: 'Internal Server Error' });
    }
};


/**
 * GET /api/formations/:id
 */
const getProgram = (req, res) => {
    db.query(
        'SELECT * FROM training_program WHERE id = ? AND organization_id = ?',
        [req.params.id, req.user.organization_id],
        (err, results) => {
            if (err) {
                console.error('Erreur récupération formation :', err);
                return res.status(500).json({ error: 'Internal Server Error' });
            }
            if (results.length === 0) {
                return res.status(404).json({ message: 'Formation introuvable' });
            }
            res.json({ data: results[0] });
        }
    );
};

/**
 * POST /api/formations
 */
/* COLONNES RÉCENTES : celles qu'un repli retire quand la migration n'est pas encore jouée.
 *
 * POURQUOI CETTE TABLE EXISTE. Le repli faisait son travail — enregistrer le reste plutôt que de
 * tout refuser — mais il répondait « Formation mise à jour » comme si de rien n'était. L'utilisateur
 * saisissait ses prérequis, voyait le message de succès, rouvrait la fiche : champ vide. Aucun
 * moyen de deviner que la valeur avait été jetée en route, ni qu'il fallait jouer une migration.
 * Un enregistrement qui ment est pire qu'un refus : le refus, au moins, se comprend.
 *
 * On nomme donc ce qui n'a pas été gardé, et la migration qui le débloque. Même esprit que le
 * 409 « Migration 131 non jouée » des partenaires destinataires. */
const COLONNES_RECENTES = {
    horaires: { libelle: 'Horaires', migration: '056' },
    prerequisites: { libelle: 'Prérequis', migration: '143' },
};

/** Message d'avertissement pour les colonnes qu'un repli vient d'écarter, ou null. */
function avertissementColonnes(colonnes) {
    const connues = colonnes.filter((c) => COLONNES_RECENTES[c]);
    if (!connues.length) return null;
    const noms = connues.map((c) => COLONNES_RECENTES[c].libelle).join(', ');
    const migs = [...new Set(connues.map((c) => COLONNES_RECENTES[c].migration))].join(', ');
    return `${noms} NON enregistré${connues.length > 1 ? 's' : ''} : migration ${migs} non jouée.`;
}

const CREATE_FIELDS = [
    'code', 'title', 'level', 'color', 'days', 'hours', 'price', 'audience', 'objectives',
    'objective_general', 'duration_detail', 'program_detail', 'prerequisites',
    'rs_code', 'hygiene', 'needs_emargement', 'horaires', 'active',
];
const createProgram = (req, res) => {
    const b = req.body || {};
    if (!b.code || !b.title) {
        return res.status(422).json({ error: 'Code et intitulé requis' });
    }
    const prix = prixFormation(b.price);
    if (Number.isNaN(prix)) return res.status(422).json({ error: PRIX_ILLISIBLE });
    const cols = [];
    const vals = [];
    for (const f of CREATE_FIELDS) {
        if (b[f] === undefined) continue;
        let v = b[f];
        if (f === 'hygiene' || f === 'active' || f === 'needs_emargement') v = v ? 1 : 0;
        else if (f === 'price') v = prix === null ? null : prix.toFixed(2);
        else if (v === '') v = null; // champ vidé -> NULL (colonnes nullables)
        cols.push(f);
        vals.push(v);
    }
    const runInsert = (colList, valList, allowRetry, avertissement = null) => {
        db.query(
            `INSERT INTO training_program (id, organization_id, ${colList.join(', ')})
             VALUES (UUID(), ?, ${colList.map(() => '?').join(', ')})`,
            [req.user.organization_id, ...valList],
            (err) => {
                if (err) {
                    if (err.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'Ce code de formation est déjà utilisé.' });
                    if (err.code === 'ER_BAD_FIELD_ERROR' && allowRetry) {
                        const drop = new Set(['horaires', 'prerequisites']); // colonnes récentes, cf. migrations
                        const fCols = [], fVals = [], ecartees = [];
                        colList.forEach((c, i) => {
                            if (drop.has(c)) { ecartees.push(c); return; }
                            fCols.push(c); fVals.push(valList[i]);
                        });
                        return runInsert(fCols, fVals, false, avertissementColonnes(ecartees));
                    }
                    console.error('Erreur création formation :', err);
                    return res.status(500).json({ error: 'Internal Server Error' });
                }
                res.status(201).json({ message: 'Formation créée', avertissement });
            }
        );
    };
    runInsert(cols, vals, true);
};

/**
 * PATCH /api/formations/:id — modifier une formation (champs éditables).
 */
const updateProgram = (req, res) => {
    const ALLOWED = [
        'code', 'title', 'level', 'color', 'days', 'hours', 'price', 'audience', 'objectives',
        'objective_general', 'duration_detail', 'program_detail', 'prerequisites',
        'rs_code', 'hygiene', 'needs_emargement', 'horaires', 'active', 'sort_order',
    ];
    const prix = prixFormation(req.body.price);
    if (Number.isNaN(prix)) return res.status(422).json({ error: PRIX_ILLISIBLE });
    const sets = [];
    const values = [];
    for (const f of ALLOWED) {
        if (req.body[f] === undefined) continue;
        let v = req.body[f];
        if (f === 'hygiene' || f === 'active' || f === 'needs_emargement') v = v ? 1 : 0;
        else if (f === 'price') v = prix === null ? null : prix.toFixed(2);
        else if (f === 'code') {
            v = String(v).trim();
            if (!v) continue; // le code est obligatoire : on ignore une valeur vide
        } else if (v === '') v = null; // champ vidé -> NULL
        sets.push(`${f} = ?`);
        values.push(v);
    }
    if (sets.length === 0) {
        return res.status(400).json({ message: 'Aucun champ valide à mettre à jour' });
    }
    values.push(req.params.id, req.user.organization_id);

    // Exécution avec repli : si une colonne récente (ex. horaires) n'existe pas
    // encore (migration non passée), on rejoue la requête sans ce champ pour ne
    // pas bloquer l'enregistrement du reste.
    const runUpdate = (setList, valList, allowRetry, avertissement = null) => {
        db.query(
            `UPDATE training_program SET ${setList.join(', ')} WHERE id = ? AND organization_id = ?`,
            valList,
            (err, result) => {
                if (err) {
                    if (err.code === 'ER_DUP_ENTRY') {
                        return res.status(409).json({ error: 'Ce code de formation est déjà utilisé.' });
                    }
                    if (err.code === 'ER_BAD_FIELD_ERROR' && allowRetry) {
                        // Retire les colonnes récentes potentiellement absentes puis réessaie.
                        const drop = new Set(['horaires', 'prerequisites']); // colonnes récentes, cf. migrations
                        const fSets = [], fVals = [], ecartees = [];
                        setList.forEach((s, i) => {
                            const col = s.split(' = ')[0];
                            if (drop.has(col)) { ecartees.push(col); return; }
                            fSets.push(s); fVals.push(valList[i]);
                        });
                        fVals.push(valList[valList.length - 2], valList[valList.length - 1]);
                        const avert = avertissementColonnes(ecartees);
                        if (fSets.length === 0) {
                            return res.status(200).json({ success: true, message: 'Formation mise à jour', avertissement: avert });
                        }
                        return runUpdate(fSets, fVals, false, avert);
                    }
                    console.error('Erreur mise à jour formation :', err);
                    return res.status(500).json({ error: 'Internal Server Error' });
                }
                if (result.affectedRows === 0) {
                    return res.status(404).json({ message: 'Formation introuvable' });
                }
                res.status(200).json({ success: true, message: 'Formation mise à jour', avertissement });
            }
        );
    };
    runUpdate(sets, values, true);
};

/**
 * DELETE /api/formations/:id — supprime une formation. Refuse si des sessions
 * l'utilisent (données planifiées) ; détache les QCM rattachés.
 */
const deleteProgram = async (req, res) => {
    try {
        const conn = db.promise();
        const orgId = req.user.organization_id;
        const [[prog]] = await conn.query(
            'SELECT id FROM training_program WHERE id = ? AND organization_id = ?', [req.params.id, orgId]
        );
        if (!prog) return res.status(404).json({ message: 'Formation introuvable' });

        const [[c]] = await conn.query(
            'SELECT COUNT(*) AS n FROM training_session WHERE program_id = ? AND organization_id = ?', [req.params.id, orgId]
        );
        if (c.n > 0) {
            return res.status(409).json({ error: `Impossible de supprimer : ${c.n} session(s) planifiée(s) utilisent cette formation. Supprimez-les d'abord.` });
        }
        /* Détache les QCM — ils gardent leurs AUTRES formations (migration 163) — et retire le
           parcours documentaire propre à la formation. AVANT la suppression, et SANS avaler
           l'erreur : `quiz.program_id` porte ON DELETE CASCADE, et une formation supprimée alors
           que le détachement a échoué emporterait ses QCM avec leurs réponses. Mieux vaut un
           refus de supprimer qu'une perte silencieuse. */
        await detacherFormation(conn, orgId, req.params.id);
        await conn.query('DELETE FROM program_step WHERE program_id = ? AND organization_id = ?', [req.params.id, orgId]).catch(() => {});
        await conn.query('DELETE FROM training_program WHERE id = ? AND organization_id = ?', [req.params.id, orgId]);
        res.json({ success: true, message: 'Formation supprimée.' });
    } catch (err) {
        console.error('Erreur suppression formation :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

/**
 * PUT /api/formations/reorder — définit l'ordre d'affichage des formations.
 * Corps : { ids: [id ordonnés] }.
 */
const reorderPrograms = (req, res) => {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids : null;
    if (!ids || !ids.length) return res.status(422).json({ error: 'Liste ordonnée requise.' });
    const conn = db.promise();
    (async () => {
        try {
            for (let i = 0; i < ids.length; i++) {
                await conn.query(
                    'UPDATE training_program SET sort_order = ? WHERE id = ? AND organization_id = ?',
                    [(i + 1) * 10, ids[i], req.user.organization_id]
                );
            }
            res.json({ success: true, message: 'Ordre enregistré.' });
        } catch (e) {
            console.error('Erreur réordonnancement formations :', e);
            res.status(500).json({ error: 'Internal Server Error' });
        }
    })();
};

/** GET /api/formations/:id/steps — parcours documentaire de la formation. */
const getFormationSteps = async (req, res) => {
    try {
        const conn = db.promise();
        const [[program]] = await conn.query(
            'SELECT id, code, days, hygiene, rs_code FROM training_program WHERE id = ? AND organization_id = ?',
            [req.params.id, req.user.organization_id]
        );
        if (!program) return res.status(404).json({ message: 'Formation introuvable' });
        const steps = await formationSteps(conn, req.user.organization_id, program);
        /* Les groupes « OU » mal conditionnés, marqués SUR l'étape concernée. Le diagnostic est
         * porté par la donnée plutôt que recalculé à l'écran : la liste des formations pose la
         * même question, et deux calculs auraient divergé. */
        const bySlug = new Map(steps.map((x) => [x.slug, x]));
        const alertes = alertesParSlug(await loadEquivalences(conn, req.user.organization_id), bySlug);
        /* Un « OU » entre pièces n'existe qu'à partir de DEUX variantes actives (cf.
           lib/groupesPieces.js). Normalisé ici, à la lecture, pour que les parcours déjà
           enregistrés — dont celui où « Justificatif » dormait collé à « Pièce d'identité » —
           se présentent correctement sans qu'on ait à les rouvrir un par un. */
        const propres = normaliserGroupesPieces(steps);
        res.json({ data: propres.map((x) => (alertes.has(x.slug) ? { ...x, alerte: alertes.get(x.slug) } : x)) });
    } catch (err) {
        console.error('Erreur étapes formation :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

/* L'ARBORESCENCE PAR FORMATION ne s'enregistre plus (2026-09-24) : PUT /formations/:id/archive-tree
   est parti avec l'onglet qui l'appelait. Ses colonnes (053, 083) restent lues par l'archive ZIP tant
   que l'arborescence COMMUNE n'est pas enregistrée — c'est ce qui la fait marcher avant la 182 — et
   servent de point de départ à la proposition. */

/* ═══════════════════════════════════════════════════════════════════════════════════════════
   L'ARBORESCENCE D'ARCHIVAGE COMMUNE (migration 182, 2026-09-24) — une fois pour toutes les
   formations, au lieu d'une par formation (cf. lib/arborescenceArchive.js pour le pourquoi).
   ═══════════════════════════════════════════════════════════════════════════════════════════ */

/**
 * LA PALETTE DE L'ORGANISME : chaque document d'au moins une formation, UNE fois — un QCM par titre
 * (« Évaluation Formative du Mardi » existe dans cinq formations : c'est une seule entrée, que chacune
 * remplit avec la sienne) —, avec les formations qui l'ont, dans le parcours du dossier ET dans le
 * volet entreprise (`company_steps`, lu par le `SELECT *` ; sans lui, un document réservé aux
 * entreprises n'était proposé nulle part, cf. Arbo.paletteDesFormations).
 *
 * Plus les DOCUMENTS DE SESSION, qu'aucun parcours ne porte (« Contrat Hygiène ») : ceux que la page
 * d'une session propose d'envoyer — la même fonction qui les y liste, pour qu'ils ne divergent pas.
 *
 * DEUX LECTEURS, UNE FONCTION : l'éditeur de l'arborescence, qui en tire sa liste et son aperçu, et
 * l'archive ZIP (suivi.controller.js), qui laisse dehors ce qu'une formation propose sans que
 * l'arborescence le range. Calculés deux fois, l'aperçu et l'archive finiraient par ne plus dire la
 * même chose.
 */
async function paletteDeLOrganisme(conn, orgId) {
    const [programmes] = await conn.query('SELECT * FROM training_program WHERE organization_id = ? ORDER BY sort_order, code', [orgId]);
    const entrees = [];
    const tousLesSlugs = new Set();
    /* LE LIBELLÉ ACTUEL DE CHAQUE MODÈLE — tous, pas seulement ceux d'un parcours : c'est lui que
       prend un modèle quand le « OU » qui le rangeait n'existe plus (Arbo.actualiserLesOu). */
    const libelles = new Map();
    for (const s of await loadOrgSteps(orgId)) if (s && s.slug) libelles.set(s.slug, s.label);
    for (const p of programmes) {
        const etapes = await formationSteps(conn, orgId, p);
        for (const s of etapes) {
            tousLesSlugs.add(s.slug);
            if (!s.quiz_id && !libelles.has(s.slug)) libelles.set(s.slug, s.label);
        }
        entrees.push({ id: p.id, code: p.code, title: p.title, etapes, volet: p.company_steps });
    }
    const { modelesExternes } = require('./documentSession.controller.js');
    return { programmes, tousLesSlugs, libelles, ...Arbo.paletteDesFormations(entrees, await modelesExternes(orgId)) };
}

/**
 * GET /api/formations/arborescence — l'arborescence commune, la palette des documents de TOUTES les
 * formations, et ce que chacune a dans son parcours et à l'arrivée par entreprise (pour l'aperçu
 * formation par formation, dans chacun des deux arbres).
 *
 * TANT QUE RIEN N'EST ENREGISTRÉ, la réponse PROPOSE la fusion des arborescences déjà réglées sur
 * les formations (`propose: true`), avec ses conflits et ce qu'elle a retiré : l'école part de ce
 * qu'elle a déjà fait, et le relit une fois. Rien n'est écrit avant qu'elle enregistre.
 */
const getArborescence = async (req, res) => {
    try {
        const conn = db.promise();
        const orgId = req.user.organization_id;
        const disponible = await colonneExiste(conn, 'organization', 'archive_tree');
        let enregistree = null;
        if (disponible) {
            const [[o]] = await conn.query('SELECT archive_tree, company_archive_tree FROM organization WHERE id = ?', [orgId]);
            if (o && (o.archive_tree != null || o.company_archive_tree != null)) {
                enregistree = { tree: Arbo.lireArbre(o.archive_tree) || { folders: [] }, company_tree: Arbo.lireArbre(o.company_archive_tree) || { folders: [] } };
            }
        }
        const { programmes, tousLesSlugs, libelles, documents, formations } = await paletteDeLOrganisme(conn, orgId);

        const groupes = new Map((await loadEquivalences(conn, orgId)).map((e) => [e.key, { members: e.members, label: e.label }]));
        const libelleDe = (slug) => (tousLesSlugs.has(slug) || libelles.has(slug) ? libelles.get(slug) || slug : null);
        /* Le SEUL modèle actuel qui porte ce nom exact — pour qu'un membre disparu d'un « OU » (un slug
           dupliqué depuis) retrouve sa place sous son nom d'aujourd'hui. Deux homonymes : on ne devine pas. */
        const parNom = new Map();
        for (const [slug, label] of libelles) {
            const k = Arbo.normaliserTitre(label);
            parNom.set(k, parNom.has(k) ? null : { slug, label });
        }
        const homonymeDe = (nom) => parNom.get(Arbo.normaliserTitre(nom)) || null;

        /* L'ARBORESCENCE ENREGISTRÉE, LUE AVEC LES « OU » D'AUJOURD'HUI : un « OU » supprimé dans Modèles →
           Équivalences s'affichait encore (relevé en production le 2026-09-25). Il se déplie ici, à sa
           place ; l'écran le DIT, et l'école enregistre pour le garder. */
        let ajustements = [];
        if (enregistree) {
            const st = Arbo.actualiserLesOu(enregistree.tree, groupes, libelleDe, homonymeDe);
            const en = Arbo.actualiserLesOu(enregistree.company_tree, groupes, libelleDe, homonymeDe);
            enregistree = { tree: st.tree, company_tree: en.tree };
            ajustements = [...st.ajustements.map((a) => ({ ...a, arbre: 'stagiaire' })), ...en.ajustements.map((a) => ({ ...a, arbre: 'entreprise' }))];
        }

        let proposition = null;
        if (!enregistree) {
            const [qcms] = await conn.query('SELECT id, title, active FROM quiz WHERE organization_id = ?', [orgId]);
            const titres = new Map(qcms.map((q) => [q.id, q.title]));
            const titresActifs = new Set(qcms.filter((q) => q.active).map((q) => Arbo.normaliserTitre(q.title)));
            const existe = (it) => (it.type === 'quiz' && it.titre ? titresActifs.has(Arbo.normaliserTitre(it.titre))
                : it.group ? Arbo.slugsDe(it).some((x) => tousLesSlugs.has(x)) : tousLesSlugs.has(it.ref));
            /* La formation la plus FOURNIE d'abord : c'est elle qui l'emporte en cas de conflit, et son
               squelette sert de base. */
            const compte = (t) => { let n = 0; const w = (fs) => (fs || []).forEach((f) => { n += (f.items || []).length; w(f.children); }); w(t && t.folders); return n; };
            const entrees = (col) => programmes
                .map((p) => ({ code: p.code, tree: Arbo.lireArbre(p[col]) }))
                .filter((e) => compte(e.tree) > 0 || Arbo.aDesDossiers(e.tree))
                .sort((a, b) => compte(b.tree) - compte(a.tree));
            const opts = { titreDuQcm: (id) => titres.get(id) || null, existe, groupes, libelleDe, homonymeDe };
            const st = Arbo.fusionnerArbres(entrees('archive_tree'), opts);
            const en = Arbo.fusionnerArbres(entrees('company_archive_tree'), opts);
            proposition = {
                tree: st.tree, company_tree: en.tree,
                // Les formations dont la proposition part, pour le dire à l'écran.
                sources: [...new Set([...entrees('archive_tree'), ...entrees('company_archive_tree')].map((e) => e.code))],
                conflits: [...st.conflits.map((c) => ({ ...c, arbre: 'stagiaire' })), ...en.conflits.map((c) => ({ ...c, arbre: 'entreprise' }))],
                retires: [...st.retires.map((c) => ({ ...c, arbre: 'stagiaire' })), ...en.retires.map((c) => ({ ...c, arbre: 'entreprise' }))],
            };
        }
        /* LES ÉVALUATIONS NE S'ARCHIVENT PLUS (2026-09-25) : leurs places sortent de l'arbre montré, et
           l'écran le dit — comme un « OU » supprimé, rien n'est gardé tant que l'école n'enregistre pas. */
        const st = Arbo.sansEvaluations(enregistree ? enregistree.tree : proposition.tree);
        const en = Arbo.sansEvaluations(enregistree ? enregistree.company_tree : proposition.company_tree);
        res.json({
            data: {
                disponible,
                propose: !enregistree,
                tree: st.tree,
                company_tree: en.tree,
                sources: proposition ? proposition.sources : [],
                ajustements,
                evaluations_retirees: enregistree
                    ? [...st.retirees.map((r) => ({ ...r, arbre: 'stagiaire' })), ...en.retirees.map((r) => ({ ...r, arbre: 'entreprise' }))] : [],
                conflits: proposition ? proposition.conflits : [],
                retires: proposition ? proposition.retires : [],
                documents,
                formations,
            },
        });
    } catch (err) {
        console.error('Erreur arborescence commune :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

/** PUT /api/formations/arborescence — enregistre l'arborescence commune. Corps : { tree, company_tree }. */
const saveArborescence = async (req, res) => {
    let tree; let companyTree;
    try {
        // Une évaluation n'a plus de place à garder : un écran d'avant pourrait encore en envoyer.
        tree = Arbo.sansEvaluations(Arbo.validerArbre((req.body || {}).tree) || { folders: [] }).tree;
        companyTree = Arbo.sansEvaluations(Arbo.validerArbre((req.body || {}).company_tree) || { folders: [] }).tree;
    } catch (e) {
        if (e && e.code === 'ARBRE_INVALIDE') return res.status(422).json({ error: e.message });
        throw e;
    }
    try {
        const conn = db.promise();
        try {
            await conn.query('UPDATE organization SET archive_tree = ?, company_archive_tree = ? WHERE id = ?',
                [JSON.stringify(tree), JSON.stringify(companyTree), req.user.organization_id]);
        } catch (e) {
            if (e && e.code === 'ER_BAD_FIELD_ERROR') {
                return res.status(503).json({ error: "Migration 182 non jouée : l'arborescence commune ne peut pas encore être enregistrée." });
            }
            throw e;
        }
        logAudit(req, 'archivetree.save', 'Organization', req.user.organization_id);
        res.json({ success: true, message: "Arborescence d'archivage enregistrée pour toutes les formations." });
    } catch (err) {
        console.error('Erreur enregistrement arborescence commune :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

/** PUT /api/formations/:id/steps — enregistre le parcours (ordre + inclusion). */
const saveFormationSteps = async (req, res) => {
    const steps = Array.isArray(req.body?.steps) ? req.body.steps : null;
    if (!steps) return res.status(422).json({ error: 'Liste des étapes requise.' });
    try {
        const conn = db.promise();
        const [[program]] = await conn.query(
            'SELECT id FROM training_program WHERE id = ? AND organization_id = ?',
            [req.params.id, req.user.organization_id]
        );
        if (!program) return res.status(404).json({ message: 'Formation introuvable' });
        await conn.query('DELETE FROM program_step WHERE program_id = ? AND organization_id = ?',
            [req.params.id, req.user.organization_id]);
        // Colonne or_group disponible ? (migration 052)
        let hasOrGroup = true;
        try { await conn.query('SELECT or_group FROM program_step LIMIT 1'); }
        catch (e) { if (e && e.code === 'ER_BAD_FIELD_ERROR') hasOrGroup = false; else throw e; }
        // Colonne piece_id disponible ? (migration 127) — même sonde, même raison.
        let hasPiece = true;
        try { await conn.query('SELECT piece_id FROM program_step LIMIT 1'); }
        catch (e) { if (e && e.code === 'ER_BAD_FIELD_ERROR') hasPiece = false; else throw e; }
        // Colonne applies_when disponible ? (migration 140) — condition « OU » des pièces.
        /* `remise_id` (migration 160) : même sonde que `piece_id` juste au-dessus. Sans elle, le
           parcours s'enregistre quand même — une étape de remise garde son slug et perd
           seulement sa clé étrangère, donc elle ne remonte pas dans le dossier. Dégradé, pas
           cassé : c'est ce que « le code marche avant et après » veut dire. */
        let hasRemise = true;
        try { await conn.query('SELECT remise_id FROM program_step LIMIT 1'); }
        catch (e) { if (e && e.code === 'ER_BAD_FIELD_ERROR') hasRemise = false; else throw e; }
        let hasAppliesWhen = true;
        try { await conn.query('SELECT applies_when FROM program_step LIMIT 1'); }
        catch (e) { if (e && e.code === 'ER_BAD_FIELD_ERROR') hasAppliesWhen = false; else throw e; }
        // `facultatif` (migration 188) : sans la colonne, le parcours s'enregistre, et on le DIT.
        const hasFacultatif = await colonneExiste(conn, 'program_step', 'facultatif');
        let facultatifsEcartes = 0;
        // Même règle à l'écriture : un groupe devenu solitaire ne doit pas être réenregistré,
        // sinon il ressurgit au prochain chargement et le nettoyage ne finit jamais.
        const aEcrire = normaliserGroupesPieces(steps);
        for (let i = 0; i < aEcrire.length; i++) {
            const slug = String(aEcrire[i].slug || '').trim().toLowerCase();
            if (!slug) continue;
            const og = aEcrire[i].or_group ? String(aEcrire[i].or_group).slice(0, 60) : null;
            if (hasOrGroup) {
                await conn.query(
                    'INSERT INTO program_step (id, organization_id, program_id, slug, sort_order, active, or_group) VALUES (?, ?, ?, ?, ?, ?, ?)',
                    [crypto.randomUUID(), req.user.organization_id, req.params.id, slug, (i + 1) * 10, aEcrire[i].active ? 1 : 0, og]
                );
            } else {
                await conn.query(
                    'INSERT INTO program_step (id, organization_id, program_id, slug, sort_order, active) VALUES (?, ?, ?, ?, ?, ?)',
                    [crypto.randomUUID(), req.user.organization_id, req.params.id, slug, (i + 1) * 10, aEcrire[i].active ? 1 : 0]
                );
            }
            /* Une pièce à fournir porte son identifiant DANS SA COLONNE, pas seulement dans le
             * slug : c'est `piece_id` que joignent les requêtes de dépôt, et lire un préfixe de
             * chaîne dans un JOIN serait à la fois lent et fragile. Le slug reste la clé du
             * parcours, la colonne est la clé étrangère. */
            if (hasPiece && slug.startsWith('piece:')) {
                await conn.query('UPDATE program_step SET piece_id = ? WHERE program_id = ? AND slug = ?',
                    [slug.slice(6), req.params.id, slug]).catch(() => {});
            }
            /* Condition « OU » de CETTE pièce dans son groupe (migration 140), PAR formation —
             * comme un document a la sienne, mais globalement. Pièces ET remises : les deux
             * natures se règlent par formation, et les traiter différemment obligerait à
             * expliquer pourquoi. NULL = variante par défaut (aucune condition : demandée quand
             * aucune autre du groupe ne correspond). */
            /* Une remise porte son identifiant dans SA colonne, exactement comme une pièce et
             * pour la même raison : c'est `remise_id` que joignent les requêtes du dossier. */
            if (hasRemise && slug.startsWith('remise:')) {
                await conn.query('UPDATE program_step SET remise_id = ? WHERE program_id = ? AND slug = ?',
                    [slug.slice(7), req.params.id, slug]).catch(() => {});
            }
            if (hasAppliesWhen && (slug.startsWith('piece:') || slug.startsWith('remise:'))) {
                const cond = aEcrire[i].applies_when;
                const aw = cond && typeof cond === 'object' && Object.keys(cond).length ? JSON.stringify(cond) : null;
                await conn.query('UPDATE program_step SET applies_when = ? WHERE program_id = ? AND slug = ?',
                    [aw, req.params.id, slug]).catch(() => {});
            }
            /* FACULTATIVE DANS CETTE FORMATION (migration 188) : visible et faisable, mais hors du
               décompte de l'avancement et de tout point d'accès. */
            if (hasFacultatif) {
                await conn.query('UPDATE program_step SET facultatif = ? WHERE program_id = ? AND slug = ?',
                    [aEcrire[i].facultatif ? 1 : 0, req.params.id, slug]);
            } else if (aEcrire[i].facultatif) {
                facultatifsEcartes += 1;
            }
            // QCM ajouté au parcours et rattaché à AUCUNE formation : on le lie à celle-ci.
            if (aEcrire[i].active && slug.startsWith('quiz:')) {
                await rattacherSiOrphelin(conn, req.user.organization_id, slug.slice(5), req.params.id).catch(() => {});
            }
        }
        // Point d'accès à l'émargement : slug de l'étape juste avant le point de rupture (ou null).
        if (Object.prototype.hasOwnProperty.call(req.body || {}, 'break_slug')) {
            const bs = req.body.break_slug ? String(req.body.break_slug).trim().toLowerCase().slice(0, 191) : null;
            try {
                await conn.query('UPDATE training_program SET emargement_break_slug = ? WHERE id = ? AND organization_id = ?',
                    [bs, req.params.id, req.user.organization_id]);
            } catch (e) { if (!e || e.code !== 'ER_BAD_FIELD_ERROR') throw e; } // migration 076 non jouée
        }
        // Section « à l'arrivée via une entreprise » (migration 092) : liste ordonnée
        // de slugs (documents de groupe ET stagiaire) formant le sous-parcours entreprise.
        if (Object.prototype.hasOwnProperty.call(req.body || {}, 'company_steps')) {
            const raw = Array.isArray(req.body.company_steps) ? req.body.company_steps : [];
            const slugs = [...new Set(raw
                .map((s) => String(s || '').trim().toLowerCase())
                .filter(Boolean))].slice(0, 100);
            const json = slugs.length ? JSON.stringify(slugs) : null;
            try {
                await conn.query('UPDATE training_program SET company_steps = ? WHERE id = ? AND organization_id = ?',
                    [json, req.params.id, req.user.organization_id]);
            } catch (e) { if (!e || e.code !== 'ER_BAD_FIELD_ERROR') throw e; } // migration 092 non jouée
        }
        // Point d'accès à l'émargement DU SOUS-PARCOURS ENTREPRISE (migration 100) :
        // slug de l'étape de la section entreprise juste avant le point de rupture.
        if (Object.prototype.hasOwnProperty.call(req.body || {}, 'company_break_slug')) {
            const cbs = req.body.company_break_slug ? String(req.body.company_break_slug).trim().toLowerCase().slice(0, 191) : null;
            try {
                await conn.query('UPDATE training_program SET company_break_slug = ? WHERE id = ? AND organization_id = ?',
                    [cbs, req.params.id, req.user.organization_id]);
            } catch (e) { if (!e || e.code !== 'ER_BAD_FIELD_ERROR') throw e; } // migration 100 non jouée
        }
        res.json({
            success: true, message: 'Parcours enregistré.',
            ...(facultatifsEcartes ? {
                avertissement: `${facultatifsEcartes} étape(s) cochée(s) « facultative » ne le sont pas encore : `
                    + "la migration 188 n'est pas jouée.",
            } : {}),
        });
    } catch (err) {
        console.error('Erreur enregistrement parcours :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

module.exports = {
    getPrograms, getProgram, createProgram, updateProgram, reorderPrograms,
    getFormationSteps, saveFormationSteps, formationSteps, enrollmentSteps, resoudreVariantes, resoudreVariantesEntreprise, deleteProgram,
    getArborescence, saveArborescence, paletteDeLOrganisme,
};
