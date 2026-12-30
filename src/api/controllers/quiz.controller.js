const crypto = require('crypto');
const db = require('../config/database.js');
const { logAudit } = require('../lib/audit.js');
const { colonneExiste, colonneOuNull } = require('../lib/colonnes.js');
// Réponse libre (type TEXT, migration 164) : compte des mots et limite, les mêmes partout.
const { compterMots, motsMaxDe, reponseLibreDisponible, CARACTERES_MAX } = require('../lib/reponseLibre.js');
// Crochet des règles d'e-mail déclenchées par un document (migration 196) — jamais bloquant.
const { declencherPuisOublier } = require('../lib/crochetMailsDocument.js');
// Un QCM peut servir à PLUSIEURS formations (migration 163) : toute lecture du rattachement passe par là.
const { formationsDesQcm, jourPour, formationsDemandees, enregistrerFormations } = require('../lib/qcmFormations.js');
// Évaluation à froid (migration 219) : les jetons autorisés dans l'e-mail de notification.
const { JETONS_FROID } = require('../lib/passageQcmFroid.js');

const STAFF = ['SUPER_ADMIN', 'ADMIN_ORGANISME', 'SECRETARIAT', 'FORMATEUR'];
const GRID_TYPES = new Set(['GRID_SINGLE', 'GRID_MULTI']);

/**
 * UNE LIGNE DE GRILLE EST-ELLE JUSTE ? — la règle, écrite UNE fois.
 *
 * Exactement les bonnes colonnes, ni plus ni moins. Une ligne sans bonne réponse déclarée n'est pas
 * notée : elle rend `null`, jamais `false`, pour ne pas compter comme une faute ce que l'école n'a
 * pas corrigé.
 *
 * TROIS ENDROITS L'APPLIQUENT : la NOTE au moment de l'envoi, la CORRECTION montrée au stagiaire, et
 * le RÉCAPITULATIF de l'école. S'ils la réécrivaient chacun, un stagiaire pourrait lire « juste » sur
 * une ligne qui ne lui a rapporté aucun point.
 */
function ligneJuste(bonnes, choisies) {
    const b = new Set((bonnes || []).map(Number));
    if (!b.size) return null;
    const c = new Set((choisies || []).map(Number));
    return b.size === c.size && [...b].every((x) => c.has(x));
}

/** La valeur stockée d'une grille — `{ "<ligne>": [<colonnes>] }` par POSITION — ou `{}`. */
function lireGrille(v) {
    if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Set)) return v;
    try { const o = JSON.parse(v || '{}'); return o && typeof o === 'object' && !Array.isArray(o) ? o : {}; }
    catch { return {}; }
}
const parseJSON = (v, dflt) => { if (v == null || v === '') return dflt; try { const x = JSON.parse(v); return x == null ? dflt : x; } catch { return dflt; } };

// Lignes des questions « grille » (quiz_row). Renvoie { [questionId]: [{id,text,correct:[positions]}] }.
// `withCorrect` = false pour la passation (on ne révèle pas les bonnes réponses).
async function loadGridRows(conn, qids, withCorrect) {
    const byQ = {};
    if (!qids.length) return byQ;
    let rows;
    try {
        [rows] = await conn.query('SELECT id, question_id, position, text, correct, points FROM quiz_row WHERE question_id IN (?) ORDER BY position', [qids]);
    } catch (e) {
        if (e && e.code === 'ER_BAD_FIELD_ERROR') { // colonne points absente (migration 064)
            try { [rows] = await conn.query('SELECT id, question_id, position, text, correct FROM quiz_row WHERE question_id IN (?) ORDER BY position', [qids]); }
            catch (e2) { if (e2 && e2.code === 'ER_NO_SUCH_TABLE') return byQ; throw e2; }
        } else if (e && e.code === 'ER_NO_SUCH_TABLE') { return byQ; }
        else throw e;
    }
    for (const r of rows) {
        const base = withCorrect
            ? { id: r.id, text: r.text, correct: parseJSON(r.correct, []), points: r.points != null ? r.points : 1 }
            : { id: r.id, text: r.text };
        (byQ[r.question_id] = byQ[r.question_id] || []).push(base);
    }
    return byQ;
}

const todayISO = () => new Date().toISOString().slice(0, 10);

// Date (YYYY-MM-DD) du jour ouvré N à partir d'une date de début (offset = N-1).
function businessDayISO(startStr, offset) {
    if (!startStr) return null;
    const d = new Date(startStr);
    if (Number.isNaN(d.getTime())) return null;
    let added = 0;
    while (added < offset) {
        d.setDate(d.getDate() + 1);
        const wd = d.getDay();
        if (wd !== 0 && wd !== 6) added += 1;
    }
    return d.toISOString().slice(0, 10);
}

// Date où le QCM doit être rempli, selon le jour paramétré :
//  · day >= 1 : jour ouvré `day` de la session (J1 = premier jour) ;
//  · day <= 0 : |day| jours calendaires AVANT le début (J-3 = 3 jours avant).
function quizDayDate(startStr, day) {
    if (!startStr || day == null || day === '') return null;
    const d = Number(day);
    if (!Number.isFinite(d)) return null;
    if (d < 0) {
        const dt = new Date(startStr);
        if (Number.isNaN(dt.getTime())) return null;
        dt.setDate(dt.getDate() + d);          // d négatif → avant le début
        return dt.toISOString().slice(0, 10);
    }
    return businessDayISO(startStr, d <= 1 ? 0 : d - 1);
}

// Sessions où le QCM peut être envoyé AUJOURD'HUI, dans CHACUNE de ses formations et au jour
// de chacune (`liens` = [{ program_id, day }], jour déjà résolu par `jourPour`) :
// le jour J est arrivé (dayDate <= today) et la session n'est pas terminée.
async function eligibleSessionsFor(conn, orgId, liens) {
    const avecJour = liens.filter((l) => l.program_id && l.day != null && l.day !== '');
    if (!avecJour.length) return [];
    const jourDe = new Map(avecJour.map((l) => [String(l.program_id), l.day]));
    const [sessions] = await conn.query(
        `SELECT s.id, s.program_id, DATE_FORMAT(s.start_date, '%Y-%m-%d') AS start_date,
                DATE_FORMAT(s.end_date, '%Y-%m-%d') AS end_date
         FROM training_session s
         WHERE s.organization_id = ? AND s.program_id IN (?)`,
        [orgId, [...jourDe.keys()]]
    );
    const today = todayISO();
    return sessions.filter((s) => {
        const dayDate = quizDayDate(s.start_date, jourDe.get(String(s.program_id)));
        if (!dayDate) return false;
        if (dayDate > today) return false;                 // le jour J n'est pas encore arrivé
        if (s.end_date && s.end_date < today) return false; // session terminée
        return true;
    });
}

/* ------------------------------ Administration ------------------------------ */

/**
 * Les formations des QCM `rows`, prêtes à afficher : Map quizId → [{ program_id, code, title,
 * color, day, jour }] triées par code. `day` = jour propre à la formation (ou null), `jour` = le
 * jour qui s'applique vraiment (le sien, sinon celui du QCM).
 */
async function formationsDesFiches(conn, orgId, rows) {
    const liens = await formationsDesQcm(conn, orgId, rows.map((r) => r.id));
    if (!liens.size) return new Map();
    const [programmes] = await conn.query(
        'SELECT id, code, title, color FROM training_program WHERE organization_id = ?', [orgId]);
    const parId = new Map(programmes.map((p) => [String(p.id), p]));
    const out = new Map();
    for (const r of rows) {
        const liste = (liens.get(r.id) || []).map((l) => {
            const p = parId.get(String(l.program_id));
            return p ? { program_id: l.program_id, code: p.code, title: p.title, color: p.color || null, day: l.day, jour: jourPour(r, l) } : null;
        }).filter(Boolean).sort((a, b) => String(a.code).localeCompare(String(b.code)));
        if (liste.length) out.set(r.id, liste);
    }
    return out;
}

/** GET /api/quizzes — liste des QCM de l'organisme. */
const listQuizzes = async (req, res) => {
    try {
        const conn = db.promise();
        const [rows] = await conn.query(
            `SELECT q.id, q.title, q.kind, q.day, q.auto_send, q.pass_score, q.active, q.program_id,
                    p.code AS program_code, p.title AS program_title,
                    (SELECT COUNT(*) FROM quiz_question qq WHERE qq.quiz_id = q.id) AS n_questions
             FROM quiz q LEFT JOIN training_program p ON p.id = q.program_id
             WHERE q.organization_id = ? ORDER BY q.created_at DESC`,
            [req.user.organization_id]
        );
        /* SES FORMATIONS, chacune avec son jour : l'écran les affiche, et c'est sur elles que se
           calcule l'envoi. `program_id` / `program_code` restent (formation principale) pour les
           écrans qui ne lisent qu'une formation. */
        const formations = await formationsDesFiches(conn, req.user.organization_id, rows);
        // Calcule, pour chaque QCM, s'il est envoyable aujourd'hui (session du bon jour).
        for (const q of rows) {
            q.formations = formations.get(q.id) || [];
            let eligible_count = 0, send_reason = null;
            if (!q.formations.length) send_reason = 'Rattachez ce QCM à une formation.';
            else if (!q.formations.some((f) => f.jour != null)) send_reason = 'Définissez le jour de la formation.';
            else {
                const sessions = await eligibleSessionsFor(conn, req.user.organization_id,
                    q.formations.map((f) => ({ program_id: f.program_id, day: f.jour })));
                if (!sessions.length) send_reason = `Aucune session de ${q.formations.map((f) => f.code).join(', ')} au jour prévu en cours aujourd'hui.`;
                else {
                    const [[c]] = await conn.query('SELECT COUNT(*) AS n FROM enrollment WHERE session_id IN (?)', [sessions.map((s) => s.id)]);
                    eligible_count = c.n;
                    if (!eligible_count) send_reason = 'Aucun stagiaire inscrit sur la session concernée.';
                }
            }
            q.eligible_count = eligible_count;
            q.sendable = eligible_count > 0;
            q.send_reason = send_reason;
        }
        res.json({ data: rows });
    } catch (err) {
        console.error('Erreur liste QCM :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

/** GET /api/quizzes/:id — QCM complet (questions + options avec réponses). */
/* ÉVALUATION À FROID (migration 219) — lue depuis le corps du QCM, bornée, puis écrite À PART. Le
   déclencheur est TOUJOURS « fin de session, après » : une éval à froid ne se conçoit pas autrement.
   On ne garde donc que le décalage, l'unité, et l'e-mail de notification. */
const UNITES_FROID = new Set(['jour', 'mois', 'annee']);
const MAX_FROID = { jour: 730, mois: 60, annee: 5 };

function lireFroid(b = {}) {
    if (!b.froid_actif) return { valeurs: { actif: false } };
    const unite = UNITES_FROID.has(b.froid_unite) ? b.froid_unite : 'mois';
    const decalage = Math.max(1, Math.round(Number(b.froid_decalage) || 0));
    if (decalage > MAX_FROID[unite]) {
        const mot = unite === 'jour' ? 'jours' : unite === 'mois' ? 'mois' : 'ans';
        return { erreur: `Le délai de l’évaluation à froid ne peut pas dépasser ${MAX_FROID[unite]} ${mot}.` };
    }
    const objet = String(b.froid_objet == null ? '' : b.froid_objet).replace(/\s+/g, ' ').trim().slice(0, 200);
    const corps = String(b.froid_corps == null ? '' : b.froid_corps).replace(/\r\n?/g, '\n').trim().slice(0, 4000);
    if (!objet) return { erreur: 'L’objet de l’e-mail d’évaluation à froid est obligatoire.' };
    if (!corps) return { erreur: 'Écrivez le message d’évaluation à froid qui partira.' };
    const connus = new Set(JETONS_FROID);
    const inconnu = [...(objet.match(/\{[^{}]+\}/g) || []), ...(corps.match(/\{[^{}]+\}/g) || [])]
        .map((j) => j.slice(1, -1).trim()).find((j) => !connus.has(j));
    if (inconnu) return { erreur: `Le jeton {${inconnu}} n’existe pas. Disponibles : ${JETONS_FROID.map((j) => `{${j}}`).join(', ')}.` };
    return { valeurs: { actif: true, decalage, unite, objet, corps } };
}

/* Écrit les colonnes d'éval à froid À PART (migration 219), tolérant : sans la colonne, rend false
   (le reste du QCM est enregistré quand même). `froid_depuis` est posé au PREMIER passage à l'actif
   et conservé ensuite (COALESCE) — c'est le garde-fou qui empêche d'arroser le passé ; désactiver
   l'efface, pour qu'une réactivation reparte d'aujourd'hui. */
async function ecrireFroid(conn, quizId, froid) {
    if (!(await colonneExiste(conn, 'quiz', 'froid_decalage'))) return false;
    if (!froid.actif) {
        await conn.query(
            'UPDATE quiz SET froid_decalage = NULL, froid_unite = NULL, froid_objet = NULL, froid_corps = NULL, froid_depuis = NULL WHERE id = ?',
            [quizId]);
        return true;
    }
    await conn.query(
        `UPDATE quiz SET froid_decalage = ?, froid_unite = ?, froid_objet = ?, froid_corps = ?,
                froid_depuis = COALESCE(froid_depuis, CURDATE()) WHERE id = ?`,
        [froid.decalage, froid.unite, froid.objet, froid.corps, quizId]);
    return true;
}

const getQuiz = async (req, res) => {
    try {
        const conn = db.promise();
        const [[quiz]] = await conn.query('SELECT * FROM quiz WHERE id = ? AND organization_id = ?', [req.params.id, req.user.organization_id]);
        if (!quiz) return res.status(404).json({ message: 'QCM introuvable' });
        const froidDispo = await colonneExiste(conn, 'quiz', 'froid_decalage'); // migration 219
        let questions;
        const motsMaxCol = await colonneOuNull(conn, 'quiz_question', 'max_words'); // migration 164
        try {
            [questions] = await conn.query(`SELECT id, position, text, type, scale_max, points, partial_scoring, image, ${motsMaxCol} FROM quiz_question WHERE quiz_id = ? ORDER BY position`, [quiz.id]);
        } catch (e) {
            if (e && e.code === 'ER_BAD_FIELD_ERROR') { // colonne image absente (migration 062)
                [questions] = await conn.query(`SELECT id, position, text, type, scale_max, points, partial_scoring, ${motsMaxCol} FROM quiz_question WHERE quiz_id = ? ORDER BY position`, [quiz.id]);
            } else { throw e; }
        }
        const qids = questions.map((q) => q.id);
        let options = [];
        if (qids.length) {
            [options] = await conn.query('SELECT id, question_id, position, text, is_correct FROM quiz_option WHERE question_id IN (?) ORDER BY position', [qids]);
        }
        const byQ = {};
        for (const o of options) (byQ[o.question_id] = byQ[o.question_id] || []).push({ id: o.id, text: o.text, is_correct: !!o.is_correct });
        const gridQids = questions.filter((q) => GRID_TYPES.has(q.type)).map((q) => q.id);
        const rowsByQ = await loadGridRows(conn, gridQids, true);
        // Les formations cochées dans l'éditeur, avec le jour propre à chacune (null = jour du QCM).
        const formations = ((await formationsDesQcm(conn, req.user.organization_id, [quiz.id])).get(quiz.id) || [])
            .map((l) => ({ program_id: l.program_id, day: l.day }));
        res.json({ data: { ...quiz, formations, froid_dispo: froidDispo, questions: questions.map((q) => ({ ...q, options: byQ[q.id] || [], rows: rowsByQ[q.id] || [] })) } });
    } catch (err) {
        console.error('Erreur lecture QCM :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

/** POST /api/quizzes — crée un QCM (métadonnées). */
const createQuiz = async (req, res) => {
    const b = req.body || {};
    if (!b.title || !String(b.title).trim()) return res.status(422).json({ error: 'Titre requis.' });
    try {
        const id = crypto.randomUUID();
        const formations = await formationsDemandees(db.promise(), req.user.organization_id, b);
        /* UN QCM NEUF N'ENTRE DANS AUCUN PARCOURS (migration 156). Le rattachement à une
           formation dit qui PEUT l'utiliser ; ce réglage dit s'il y entre tout seul, et la
           réponse est non — on l'active dans la formation voulue, d'un clic. Colonne
           facultative : sans elle, on réinsère sans, et le comportement d'avant revient. */
        const vals = [id, req.user.organization_id, formations.length ? formations[0].program_id : null,
            b.day != null && b.day !== '' ? Number(b.day) : null, b.auto_send ? 1 : 0,
            String(b.title).slice(0, 255),
            b.kind === 'SURVEY' ? 'SURVEY' : 'GRADED', b.pass_score != null && b.pass_score !== '' ? Number(b.pass_score) : null];
        const insere = (avecDefaut) => db.promise().query(
            `INSERT INTO quiz (id, organization_id, program_id, day, auto_send, title, kind, pass_score, active${avecDefaut ? ', parcours_defaut' : ''})
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1${avecDefaut ? ', 0' : ''})`, vals);
        try { await insere(true); }
        catch (e) {
            if (!e || e.code !== 'ER_BAD_FIELD_ERROR') throw e;
            await insere(false);
        }
        const { avertissement } = await enregistrerFormations(db.promise(), id, formations, true);
        logAudit(req, 'quiz.create', 'Quiz', id);
        res.status(201).json({ id, message: 'QCM créé', ...(avertissement ? { avertissement } : {}) });
    } catch (err) {
        console.error('Erreur création QCM :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

/** PUT /api/quizzes/:id — enregistre le QCM complet (métadonnées + questions + options). */
const saveQuiz = async (req, res) => {
    const b = req.body || {};
    try {
        const conn = db.promise();
        const [[quiz]] = await conn.query('SELECT id FROM quiz WHERE id = ? AND organization_id = ?', [req.params.id, req.user.organization_id]);
        if (!quiz) return res.status(404).json({ message: 'QCM introuvable' });

        /* ÉVALUATION À FROID (migration 219), validée AVANT toute écriture : un jeton inconnu ou un
           délai hors bornes ne doit rien laisser à moitié enregistré. Et si l'école l'ACTIVE sans la
           migration, on le dit (503) plutôt que de l'enregistrer en silence et sans effet. */
        const froid = lireFroid(b);
        if (froid.erreur) return res.status(422).json({ error: froid.erreur });
        if (froid.valeurs.actif && !(await colonneExiste(conn, 'quiz', 'froid_decalage'))) {
            return res.status(503).json({ error: 'L’évaluation à froid demande la migration 219 : jouez-la, puis enregistrez de nouveau. Rien n’a été modifié.' });
        }

        /* RÉPONSE LIBRE : REFUSÉE TANT QUE LA MIGRATION 164 N'EST PAS JOUÉE, et AVANT toute écriture.
           Un ENUM qui ne connaît pas `TEXT` ne le refuse pas forcément : hors mode strict, MariaDB range
           une chaîne vide — la question deviendrait une question sans type ni options, impossible à
           remplir. Mieux vaut un refus qui dit quoi faire qu'un QCM abîmé en silence. */
        const texteDispo = await reponseLibreDisponible(conn);
        if (!texteDispo && (Array.isArray(b.questions) ? b.questions : []).some((q) => q && q.type === 'TEXT' && String(q.text || '').trim())) {
            return res.status(422).json({ error: 'La question « Réponse libre » demande la migration 164 : jouez-la, puis enregistrez de nouveau. Rien n\'a été modifié.' });
        }

        /* LES FORMATIONS COCHÉES (migration 163). La première devient la formation principale
           (`program_id`), que le code d'avant la migration sait encore lire. `formations` absent
           = un écran d'avant, encore ouvert dans un onglet : il ne connaît que `program_id`, et
           ne doit pas effacer les autres formations en l'enregistrant (cf. enregistrerFormations). */
        const formations = await formationsDemandees(conn, req.user.organization_id, b);
        await conn.query(
            `UPDATE quiz SET title = ?, kind = ?, program_id = ?, day = ?, auto_send = ?, pass_score = ?, active = ? WHERE id = ?`,
            [String(b.title || '').slice(0, 255), b.kind === 'SURVEY' ? 'SURVEY' : 'GRADED',
             formations.length ? formations[0].program_id : null, b.day != null && b.day !== '' ? Number(b.day) : null, b.auto_send ? 1 : 0,
             b.pass_score != null && b.pass_score !== '' ? Number(b.pass_score) : null,
             b.active === false ? 0 : 1, req.params.id]
        );
        const { avertissement } = await enregistrerFormations(conn, req.params.id, formations, Array.isArray(b.formations));
        /* RÉCONCILIER, PAS REMPLACER — et c'est tout le correctif.
           Avant, enregistrer un QCM faisait `DELETE FROM quiz_question` puis réinsérait TOUT sous de
           nouveaux identifiants, même quand on n'avait changé que le titre. Or `quiz_answer.question_id`
           ne porte aucune clé étrangère : les réponses déjà données n'étaient ni supprimées ni recalées,
           elles désignaient des lignes disparues. La vue d'ensemble annonçait « 12 réponses, moyenne
           74 % » pendant que chaque question affichait « 0 réponse ».

           Désormais : une question déjà présente est MISE À JOUR sous son identifiant, une nouvelle est
           insérée, une disparue est supprimée. Les réponses restent donc raccordées.

           MÊME TRAITEMENT POUR LES OPTIONS, et ce n'est pas un détail : `quiz_answer.value` contient des
           identifiants d'OPTIONS. Garder l'id de la question sans garder ceux des options laisserait les
           compteurs par réponse à zéro — le défaut réparé à moitié se voit autant qu'entier.

           L'identifiant n'est réutilisé QUE s'il appartient déjà à ce QCM (`idsQ`) : un id inventé ou
           venu d'un autre questionnaire créerait une ligne neuve, jamais un écrasement. Et une option
           sans id (ajoutée à l'écran) reçoit toujours un identifiant neuf — on ne devine JAMAIS par
           position, car insérer une option en tête décalerait tout et réattribuerait les réponses à la
           mauvaise, ce qui est pire que de les perdre. */
        // La colonne image existe-t-elle ? (migration 062) — sinon on écrit sans.
        let hasImage = true;
        try { await conn.query('SELECT image FROM quiz_question LIMIT 1'); }
        catch (e) { if (e && e.code === 'ER_BAD_FIELD_ERROR') hasImage = false; else throw e; }
        // Colonne points de ligne présente ? (migration 064)
        let hasRowPoints = true;
        try { await conn.query('SELECT points FROM quiz_row LIMIT 1'); }
        catch (e) { if (e && (e.code === 'ER_BAD_FIELD_ERROR' || e.code === 'ER_NO_SUCH_TABLE')) hasRowPoints = false; else throw e; }

        const [dejaQ] = await conn.query('SELECT id FROM quiz_question WHERE quiz_id = ?', [req.params.id]);
        const idsQ = new Set(dejaQ.map((r) => r.id));
        const gardees = [];

        const questions = Array.isArray(b.questions) ? b.questions : [];
        for (let i = 0; i < questions.length; i++) {
            const q = questions[i];
            if (!q.text || !String(q.text).trim()) continue;
            const reutilise = !!q.id && idsQ.has(q.id);
            const qid = reutilise ? q.id : crypto.randomUUID();
            gardees.push(qid);
            const qType = ['SINGLE', 'MULTI', 'SCALE', 'GRID_SINGLE', 'GRID_MULTI', 'TEXT'].includes(q.type) ? q.type : 'SINGLE';
            // Points : on autorise 0 (question sans note / informative).
            const pts = Number(q.points);
            /* Une réponse libre ne se corrige pas automatiquement : 0 point, pour que rien — score,
               maximum, preuve — ne lui en prête un qu'elle ne peut pas rapporter. */
            const points = qType === 'TEXT' ? 0 : Number.isFinite(pts) && pts >= 0 ? Math.floor(pts) : 1;
            const motsMax = qType === 'TEXT' ? motsMaxDe(q) : null; // limite en MOTS, 128 par défaut
            // « Points par bonne réponse » : pertinent seulement pour les QCM (MULTI).
            const partial = qType === 'MULTI' && q.partial_scoring ? 1 : 0;
            const img = q.image && /^data:image\//.test(q.image) ? q.image : null;
            const texte = String(q.text).slice(0, 2000);
            const echelle = Number(q.scale_max) || 5;
            // `max_words` n'existe qu'après la migration 164 — et `texteDispo` dit précisément cela.
            const motsSql = texteDispo ? ', max_words = ?' : '';
            const motsVal = texteDispo ? [motsMax] : [];
            if (reutilise) {
                await conn.query(
                    `UPDATE quiz_question SET position = ?, text = ?, type = ?, scale_max = ?, points = ?, partial_scoring = ?${hasImage ? ', image = ?' : ''}${motsSql} WHERE id = ? AND quiz_id = ?`,
                    [i, texte, qType, echelle, points, partial].concat(hasImage ? [img] : []).concat(motsVal).concat([qid, req.params.id]));
            } else if (hasImage) {
                await conn.query(
                    `INSERT INTO quiz_question (id, quiz_id, position, text, type, scale_max, points, partial_scoring, image${texteDispo ? ', max_words' : ''}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?${texteDispo ? ', ?' : ''})`,
                    [qid, req.params.id, i, texte, qType, echelle, points, partial, img].concat(motsVal));
            } else {
                await conn.query(
                    `INSERT INTO quiz_question (id, quiz_id, position, text, type, scale_max, points, partial_scoring${texteDispo ? ', max_words' : ''}) VALUES (?, ?, ?, ?, ?, ?, ?, ?${texteDispo ? ', ?' : ''})`,
                    [qid, req.params.id, i, texte, qType, echelle, points, partial].concat(motsVal));
            }

            // Colonnes (grilles) OU options (SINGLE/MULTI) : même table quiz_option.
            // Une échelle et une réponse libre n'en ont pas : ce qui traînait d'un ancien type part.
            if (qType === 'SCALE' || qType === 'TEXT') {
                await conn.query('DELETE FROM quiz_option WHERE question_id = ?', [qid]);
            } else {
                const [dejaO] = await conn.query('SELECT id FROM quiz_option WHERE question_id = ?', [qid]);
                const idsO = new Set(dejaO.map((r) => r.id));
                const gardesO = [];
                const opts = Array.isArray(q.options) ? q.options : [];
                for (let j = 0; j < opts.length; j++) {
                    const o = opts[j];
                    if (!o.text || !String(o.text).trim()) continue;
                    // Pour une grille, la justesse est PAR LIGNE (quiz_row.correct), pas sur la colonne.
                    const correctOpt = GRID_TYPES.has(qType) ? 0 : (o.is_correct ? 1 : 0);
                    const oid = o.id && idsO.has(o.id) ? o.id : crypto.randomUUID();
                    gardesO.push(oid);
                    if (o.id && idsO.has(o.id)) {
                        await conn.query('UPDATE quiz_option SET position = ?, text = ?, is_correct = ? WHERE id = ? AND question_id = ?',
                            [j, String(o.text).slice(0, 500), correctOpt, oid, qid]);
                    } else {
                        await conn.query('INSERT INTO quiz_option (id, question_id, position, text, is_correct) VALUES (?, ?, ?, ?, ?)',
                            [oid, qid, j, String(o.text).slice(0, 500), correctOpt]);
                    }
                }
                if (gardesO.length) await conn.query('DELETE FROM quiz_option WHERE question_id = ? AND id NOT IN (?)', [qid, gardesO]);
                else await conn.query('DELETE FROM quiz_option WHERE question_id = ?', [qid]);
            }

            // Lignes de grille (avec, pour un QCM noté, les positions de colonnes correctes).
            try {
                if (!GRID_TYPES.has(qType)) {
                    await conn.query('DELETE FROM quiz_row WHERE question_id = ?', [qid]);
                } else {
                    const [dejaR] = await conn.query('SELECT id FROM quiz_row WHERE question_id = ?', [qid]);
                    const idsR = new Set(dejaR.map((r) => r.id));
                    const gardesR = [];
                    const rows = Array.isArray(q.rows) ? q.rows : [];
                    for (let j = 0; j < rows.length; j++) {
                        const rw = rows[j];
                        if (!rw.text || !String(rw.text).trim()) continue;
                        const correct = Array.isArray(rw.correct) ? rw.correct.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n >= 0) : [];
                        const rp = Number(rw.points);
                        const rowPoints = Number.isFinite(rp) && rp >= 0 ? Math.floor(rp) : 1;
                        const cj = correct.length ? JSON.stringify(correct) : null;
                        const rid = rw.id && idsR.has(rw.id) ? rw.id : crypto.randomUUID();
                        gardesR.push(rid);
                        const texteL = String(rw.text).slice(0, 500);
                        if (rw.id && idsR.has(rw.id)) {
                            await conn.query(`UPDATE quiz_row SET position = ?, text = ?, correct = ?${hasRowPoints ? ', points = ?' : ''} WHERE id = ? AND question_id = ?`,
                                [j, texteL, cj].concat(hasRowPoints ? [rowPoints] : []).concat([rid, qid]));
                        } else if (hasRowPoints) {
                            await conn.query(`INSERT INTO quiz_row (id, question_id, position, text, correct, points) VALUES (?, ?, ?, ?, ?, ?)`,
                                [rid, qid, j, texteL, cj, rowPoints]);
                        } else {
                            await conn.query(`INSERT INTO quiz_row (id, question_id, position, text, correct) VALUES (?, ?, ?, ?, ?)`,
                                [rid, qid, j, texteL, cj]);
                        }
                    }
                    if (gardesR.length) await conn.query('DELETE FROM quiz_row WHERE question_id = ? AND id NOT IN (?)', [qid, gardesR]);
                    else await conn.query('DELETE FROM quiz_row WHERE question_id = ?', [qid]);
                }
            } catch (e) { if (!(e && e.code === 'ER_NO_SUCH_TABLE')) throw e; }
        }

        // Les questions RETIRÉES de l'écran disparaissent — celles-là seulement.
        if (gardees.length) await conn.query('DELETE FROM quiz_question WHERE quiz_id = ? AND id NOT IN (?)', [req.params.id, gardees]);
        else await conn.query('DELETE FROM quiz_question WHERE quiz_id = ?', [req.params.id]);

        // Éval à froid (migration 219) : écrite À PART, tolérante (sans la colonne, le reste tient).
        await ecrireFroid(conn, req.params.id, froid.valeurs);

        logAudit(req, 'quiz.save', 'Quiz', req.params.id);
        res.json({ success: true, message: 'QCM enregistré', ...(avertissement ? { avertissement } : {}) });
    } catch (err) {
        console.error('Erreur enregistrement QCM :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

/** POST /api/quizzes/:id/duplicate — copie complète d'un QCM (questions, options, grilles). */
const duplicateQuiz = async (req, res) => {
    try {
        const conn = db.promise();
        const orgId = req.user.organization_id;
        const [[src]] = await conn.query('SELECT * FROM quiz WHERE id = ? AND organization_id = ?', [req.params.id, orgId]);
        if (!src) return res.status(404).json({ message: 'QCM introuvable' });

        // Colonnes optionnelles (migrations 062 / 064).
        let hasImage = true;
        try { await conn.query('SELECT image FROM quiz_question LIMIT 1'); }
        catch (e) { if (e && e.code === 'ER_BAD_FIELD_ERROR') hasImage = false; else throw e; }
        let hasRowPoints = true;
        try { await conn.query('SELECT points FROM quiz_row LIMIT 1'); }
        catch (e) { if (e && (e.code === 'ER_BAD_FIELD_ERROR' || e.code === 'ER_NO_SUCH_TABLE')) hasRowPoints = false; else throw e; }

        // Questions source.
        let questions;
        const avecMots = await colonneExiste(conn, 'quiz_question', 'max_words'); // migration 164
        const qCols = (hasImage
            ? 'id, position, text, type, scale_max, points, partial_scoring, image'
            : 'id, position, text, type, scale_max, points, partial_scoring') + (avecMots ? ', max_words' : '');
        [questions] = await conn.query(`SELECT ${qCols} FROM quiz_question WHERE quiz_id = ? ORDER BY position`, [src.id]);
        const qids = questions.map((q) => q.id);
        let options = [];
        if (qids.length) [options] = await conn.query('SELECT question_id, position, text, is_correct FROM quiz_option WHERE question_id IN (?) ORDER BY position', [qids]);
        const optsByQ = {};
        for (const o of options) (optsByQ[o.question_id] = optsByQ[o.question_id] || []).push(o);
        const gridQids = questions.filter((q) => GRID_TYPES.has(q.type)).map((q) => q.id);
        const rowsByQ = await loadGridRows(conn, gridQids, true);

        /* Nouveau QCM : titre « … (copie) », non rattaché (program_id NULL) pour POUVOIR l'ajouter
           partout — ce qui n'a jamais voulu dire l'ajouter partout d'office. C'était pourtant
           l'effet : non rattaché = candidat dans toutes les formations, et actif par défaut.
           Dupliquer un QCM peuplait donc chaque parcours d'un coup. `parcours_defaut = 0`
           rétablit le sens de la phrase (migration 156). */
        const newId = crypto.randomUUID();
        const dupliquer = (avecDefaut) => conn.query(
            `INSERT INTO quiz (id, organization_id, program_id, day, auto_send, title, kind, pass_score, active${avecDefaut ? ', parcours_defaut' : ''}) VALUES (?, ?, NULL, NULL, 0, ?, ?, ?, 1${avecDefaut ? ', 0' : ''})`,
            [newId, orgId, `${src.title || 'QCM'} (copie)`.slice(0, 255), src.kind === 'SURVEY' ? 'SURVEY' : 'GRADED', src.pass_score]
        );
        try { await dupliquer(true); }
        catch (e) {
            if (!e || e.code !== 'ER_BAD_FIELD_ERROR') throw e;
            await dupliquer(false);
        }

        for (let i = 0; i < questions.length; i++) {
            const q = questions[i];
            const qid = crypto.randomUUID();
            if (hasImage) {
                await conn.query(
                    `INSERT INTO quiz_question (id, quiz_id, position, text, type, scale_max, points, partial_scoring, image${avecMots ? ', max_words' : ''}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?${avecMots ? ', ?' : ''})`,
                    [qid, newId, q.position, q.text, q.type, q.scale_max, q.points, q.partial_scoring, q.image || null].concat(avecMots ? [q.max_words] : [])
                );
            } else {
                await conn.query(
                    `INSERT INTO quiz_question (id, quiz_id, position, text, type, scale_max, points, partial_scoring${avecMots ? ', max_words' : ''}) VALUES (?, ?, ?, ?, ?, ?, ?, ?${avecMots ? ', ?' : ''})`,
                    [qid, newId, q.position, q.text, q.type, q.scale_max, q.points, q.partial_scoring].concat(avecMots ? [q.max_words] : [])
                );
            }
            for (const o of (optsByQ[q.id] || [])) {
                await conn.query('INSERT INTO quiz_option (id, question_id, position, text, is_correct) VALUES (?, ?, ?, ?, ?)',
                    [crypto.randomUUID(), qid, o.position, o.text, o.is_correct ? 1 : 0]);
            }
            if (GRID_TYPES.has(q.type)) {
                const rows = rowsByQ[q.id] || [];
                for (let j = 0; j < rows.length; j++) {
                    const rw = rows[j];
                    const cj = Array.isArray(rw.correct) && rw.correct.length ? JSON.stringify(rw.correct) : null;
                    try {
                        if (hasRowPoints) {
                            await conn.query('INSERT INTO quiz_row (id, question_id, position, text, correct, points) VALUES (?, ?, ?, ?, ?, ?)',
                                [crypto.randomUUID(), qid, j, rw.text, cj, rw.points != null ? rw.points : 1]);
                        } else {
                            await conn.query('INSERT INTO quiz_row (id, question_id, position, text, correct) VALUES (?, ?, ?, ?, ?)',
                                [crypto.randomUUID(), qid, j, rw.text, cj]);
                        }
                    } catch (e) { if (!(e && e.code === 'ER_NO_SUCH_TABLE')) throw e; }
                }
            }
        }
        logAudit(req, 'quiz.duplicate', 'Quiz', newId);
        res.status(201).json({ id: newId, message: 'QCM dupliqué' });
    } catch (err) {
        console.error('Erreur duplication QCM :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

/** DELETE /api/quizzes/:id */
const deleteQuiz = async (req, res) => {
    try {
        await db.promise().query('DELETE FROM quiz WHERE id = ? AND organization_id = ?', [req.params.id, req.user.organization_id]);
        res.json({ success: true, message: 'QCM supprimé' });
    } catch (err) {
        console.error('Erreur suppression QCM :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

/* ------------------------------ Passage (stagiaire) ------------------------------ */

// Résout le QCM rattaché à un document (via quiz_id), avec vérif d'accès.
async function quizForDocument(conn, documentId, user, { estPublic = false } = {}) {
    const [[doc]] = await conn.query(
        `SELECT d.id, d.organization_id, d.quiz_id, d.status, l.user_id
         FROM generated_document d LEFT JOIN learner l ON l.id = d.learner_id
         WHERE d.id = ? AND d.organization_id = ?`,
        [documentId, user.organization_id]
    );
    if (!doc) return { error: 404, message: 'Document introuvable' };
    /* La route PUBLIQUE (lien direct d'évaluation à froid, migration 219) est autorisée par son JETON
       SIGNÉ, pas par une session : le jeton vise CE document, et il peut n'y avoir AUCUN compte
       derrière (un stagiaire qui ne se connecte pas six mois après). On saute donc le contrôle de
       PROPRIÉTÉ — jamais le cloisonnement par ORGANISME, qui reste dans le WHERE ci-dessus. */
    if (!estPublic) {
        const isOwner = doc.user_id && doc.user_id === user.id;
        if (!isOwner && !STAFF.includes(user.role)) return { error: 403, message: 'Accès refusé' };
    }
    if (!doc.quiz_id) return { error: 404, message: 'Aucun QCM pour ce document' };

    const [[quiz]] = await conn.query('SELECT * FROM quiz WHERE id = ? AND organization_id = ?', [doc.quiz_id, user.organization_id]);
    if (!quiz) return { error: 404, message: 'QCM introuvable' };
    const [[row]] = await conn.query('SELECT enrollment_id FROM document_formation WHERE document_id = ? LIMIT 1', [documentId]);
    return { doc, enrollment_id: row ? row.enrollment_id : null, quiz };
}

/**
 * Construit la « correction » d'un QCM : pour chaque question, les options avec
 * l'indication bonne réponse + la réponse donnée par le stagiaire.
 * questions: [{id,text,type,scale_max}] ; optsByQ: {qid:[{id,text,is_correct}]} ;
 * selByQ: {qid: Set(optionIds) | valeur d'échelle}.
 */
/**
 * La CORRECTION montrée au stagiaire après un QCM noté.
 *
 * `rowsByQ` : les lignes des grilles, AVEC leurs bonnes réponses. `selByQ[q]` : pour une grille, la
 * forme compacte `{ ligne: [colonnes] }` ; sinon un ensemble d'identifiants d'options.
 *
 * LA GRILLE ÉTAIT TRAITÉE COMME UNE QUESTION À CHOIX, et la correction ne montrait RIEN. Mesuré le
 * 2026-09-17 sur la vraie réponse de Miguel MARQUEZ à « Évaluation Formative du Jeudi » (RS7404) —
 * quatorze allergènes, tous justes : sa correction affichait deux puces, « Non » et « Oui », ni
 * cochées ni bonnes, et aucun ✓ sur la question. Les « options » d'une grille sont ses COLONNES :
 * les lignes, donc les allergènes eux-mêmes, n'apparaissaient nulle part. Et la valeur stockée,
 * `{"0":[1],"1":[1],…}`, était découpée sur les virgules — `{"0":[1]` pris pour un identifiant.
 */
function buildReview(questions, optsByQ, selByQ, rowsByQ = {}) {
    return questions.map((q) => {
        if (GRID_TYPES.has(q.type)) {
            const choix = lireGrille(selByQ[q.id]);
            const lignes = ((rowsByQ || {})[q.id] || []).map((row, ri) => ({
                texte: row.text,
                choisies: (choix[ri] || []).map(Number),
                bonnes: (row.correct || []).map(Number),
                juste: ligneJuste(row.correct, choix[ri]),
            }));
            const notees = lignes.filter((l) => l.juste !== null);
            return {
                id: q.id, text: q.text, type: q.type,
                colonnes: (optsByQ[q.id] || []).map((o) => o.text),
                lignes,
                correct: notees.length ? notees.every((l) => l.juste) : null,
            };
        }
        if (q.type === 'SCALE') {
            const v = selByQ[q.id];
            return { id: q.id, text: q.text, type: q.type, scale_max: q.scale_max, scaleValue: (v == null || v === '') ? null : Number(v) };
        }
        /* RÉPONSE LIBRE : on la RELIT au stagiaire, sans verdict — rien ne dit ici si elle est juste,
           et un « ✗ » par défaut sanctionnerait ce qu'aucune correction n'a jugé. */
        if (q.type === 'TEXT') {
            return { id: q.id, text: q.text, type: q.type, reponse: String(selByQ[q.id] ?? ''), correct: null };
        }
        const opts = optsByQ[q.id] || [];
        const sel = selByQ[q.id] instanceof Set ? selByQ[q.id] : new Set();
        const correctSet = new Set(opts.filter((o) => o.is_correct).map((o) => o.id));
        const options = opts.map((o) => ({ id: o.id, text: o.text, correct: !!o.is_correct, selected: sel.has(o.id) }));
        const allRight = correctSet.size > 0 && correctSet.size === sel.size && [...correctSet].every((id) => sel.has(id));
        return { id: q.id, text: q.text, type: q.type, options, correct: correctSet.size > 0 ? allRight : null };
    });
}

/** GET /api/quizzes/take/:documentId — questions du QCM (sans les bonnes réponses). */
const takeQuiz = async (req, res) => {
    try {
        const conn = db.promise();
        const r = await quizForDocument(conn, req.params.documentId, req.user, { estPublic: !!req.qcmPublic });
        if (r.error) return res.status(r.error).json({ message: r.message });
        let questions;
        const motsMaxCol = await colonneOuNull(conn, 'quiz_question', 'max_words'); // migration 164
        try { [questions] = await conn.query(`SELECT id, text, type, scale_max, image, ${motsMaxCol} FROM quiz_question WHERE quiz_id = ? ORDER BY position`, [r.quiz.id]); }
        catch (e) { if (e && e.code === 'ER_BAD_FIELD_ERROR') { [questions] = await conn.query(`SELECT id, text, type, scale_max, ${motsMaxCol} FROM quiz_question WHERE quiz_id = ? ORDER BY position`, [r.quiz.id]); } else { throw e; } }
        const qids = questions.map((q) => q.id);
        let options = [];
        if (qids.length) [options] = await conn.query('SELECT id, question_id, text FROM quiz_option WHERE question_id IN (?) ORDER BY position', [qids]);
        const byQ = {};
        for (const o of options) (byQ[o.question_id] = byQ[o.question_id] || []).push({ id: o.id, text: o.text });
        const gridQids = questions.filter((q) => GRID_TYPES.has(q.type)).map((q) => q.id);
        const rowsByQ = await loadGridRows(conn, gridQids, false); // sans les bonnes réponses
        const [[prev]] = await conn.query('SELECT id, score, max_score, DATE_FORMAT(completed_at, "%Y-%m-%d %H:%i") AS completed_at FROM quiz_response WHERE quiz_id = ? AND document_id = ? ORDER BY completed_at DESC LIMIT 1', [r.quiz.id, req.params.documentId]);

        // Déjà répondu + QCM noté : on renvoie la correction (bonnes réponses + réponses données).
        let review = null;
        if (prev && r.quiz.kind === 'GRADED') {
            const [opts2] = qids.length
                ? await conn.query('SELECT id, question_id, text, is_correct FROM quiz_option WHERE question_id IN (?) ORDER BY position', [qids])
                : [[]];
            const optsByQ = {};
            for (const o of opts2) (optsByQ[o.question_id] = optsByQ[o.question_id] || []).push(o);
            const [ans] = await conn.query('SELECT question_id, value FROM quiz_answer WHERE response_id = ?', [prev.id]);
            const selByQ = {};
            const qtype = Object.fromEntries(questions.map((q) => [q.id, q.type]));
            for (const a of ans) {
                if (qtype[a.question_id] === 'SCALE' || qtype[a.question_id] === 'TEXT') selByQ[a.question_id] = a.value;
                /* Une grille est stockée en JSON : la DÉCOUPER sur les virgules donnait des morceaux
                   comme `{"0":[1]`, pris pour des identifiants d'options. */
                else if (GRID_TYPES.has(qtype[a.question_id])) selByQ[a.question_id] = lireGrille(a.value);
                else selByQ[a.question_id] = new Set(String(a.value || '').split(',').map((s) => s.trim()).filter(Boolean));
            }
            // Les lignes chargées plus haut le sont SANS les bonnes réponses (passage du QCM) :
            // la correction, elle, en a besoin.
            review = buildReview(questions, optsByQ, selByQ, await loadGridRows(conn, gridQids, true));
        }

        res.json({ data: {
            quiz: { id: r.quiz.id, title: r.quiz.title, kind: r.quiz.kind },
            questions: questions.map((q) => ({ id: q.id, text: q.text, type: q.type, scale_max: q.scale_max, image: q.image || null, options: byQ[q.id] || [], rows: rowsByQ[q.id] || [],
                ...(q.type === 'TEXT' ? { max_words: motsMaxDe(q) } : {}) })),
            done: !!prev, previous: prev || null, review,
        } });
    } catch (err) {
        console.error('Erreur passage QCM :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

/** POST /api/quizzes/take/:documentId/submit — enregistre les réponses + note. */
const submitQuiz = async (req, res) => {
    const answers = (req.body && req.body.answers) || {};
    try {
        const conn = db.promise();
        const r = await quizForDocument(conn, req.params.documentId, req.user, { estPublic: !!req.qcmPublic });
        if (r.error) return res.status(r.error).json({ message: r.message });
        const graded = r.quiz.kind === 'GRADED';

        /* TENTATIVE UNIQUE POUR UN QCM NOTÉ (audit du 2026-10-07, décidé avec l'école). submitQuiz
           renvoie le corrigé (bonnes/mauvaises réponses) ; sans garde, un stagiaire soumettait une
           fois, APPRENAIT la clé, puis renvoyait un sans-faute — un QCM d'évaluation devenait jouable
           à 100 %. On refuse donc la RE-soumission d'un QCM noté dès qu'une réponse existe déjà pour ce
           document. L'écriture étant transactionnelle (ci-dessous), une réponse présente = une
           soumission COMPLÈTE : une tentative à moitié écrite est annulée, donc toujours re-jouable.
           Un QCM NON noté (satisfaction, formatif) reste ré-ouvrable — la garde ne le concerne pas. */
        if (graded) {
            const [[dejaPasse]] = await conn.query(
                'SELECT 1 AS x FROM quiz_response WHERE document_id = ? LIMIT 1', [req.params.documentId]);
            if (dejaPasse) return res.status(409).json({ message: 'QCM noté déjà passé : une seule tentative.' });
        }

        let questions;
        const motsMaxCol = await colonneOuNull(conn, 'quiz_question', 'max_words'); // migration 164
        try { [questions] = await conn.query(`SELECT id, text, type, scale_max, points, partial_scoring, image, ${motsMaxCol} FROM quiz_question WHERE quiz_id = ? ORDER BY position`, [r.quiz.id]); }
        catch (e) { if (e && e.code === 'ER_BAD_FIELD_ERROR') { [questions] = await conn.query(`SELECT id, text, type, scale_max, points, partial_scoring, ${motsMaxCol} FROM quiz_question WHERE quiz_id = ? ORDER BY position`, [r.quiz.id]); } else { throw e; } }
        const qids = questions.map((q) => q.id);
        let options = [];
        if (qids.length) [options] = await conn.query('SELECT id, question_id, text, is_correct FROM quiz_option WHERE question_id IN (?) ORDER BY position', [qids]);
        const correctByQ = {};
        const optsByQ = {};
        for (const o of options) {
            (optsByQ[o.question_id] = optsByQ[o.question_id] || []).push(o);
            correctByQ[o.question_id] = correctByQ[o.question_id] || new Set();
            if (o.is_correct) correctByQ[o.question_id].add(o.id);
        }
        // Grilles : lignes (avec bonnes réponses) + index de position des colonnes.
        const gridQids = questions.filter((q) => GRID_TYPES.has(q.type)).map((q) => q.id);
        const rowsByQ = await loadGridRows(conn, gridQids, true);
        const optPosByQ = {};
        for (const [qid, opts] of Object.entries(optsByQ)) { const m = {}; opts.forEach((o, idx) => { m[o.id] = idx; }); optPosByQ[qid] = m; }

        let score = 0, maxScore = 0;
        const answerRows = [];
        const grillesEnvoyees = {};
        for (const [rang, q] of questions.entries()) {
            const raw = answers[q.id];
            let value = '';
            if (q.type === 'SCALE') {
                value = raw != null ? String(Number(raw) || '') : '';
            } else if (q.type === 'TEXT') {
                /* RÉPONSE LIBRE : recomptée ICI, quoi que dise l'écran — un compteur se contourne en
                   collant du texte après coup, ou en appelant la route directement. Le refus tombe
                   AVANT la transaction : rien n'est écrit, et le stagiaire peut raccourcir puis
                   renvoyer. Non notée : elle n'ajoute rien au score ni au maximum. */
                const texte = typeof raw === 'string' ? raw.trim() : '';
                const mots = compterMots(texte);
                const max = motsMaxDe(q);
                if (mots > max) {
                    return res.status(422).json({ error: `Question ${rang + 1} : ${mots} mots, pour ${max} au plus. Raccourcissez votre réponse.` });
                }
                if (texte.length > CARACTERES_MAX) {
                    return res.status(422).json({ error: `Question ${rang + 1} : réponse trop longue (${CARACTERES_MAX} caractères au plus).` });
                }
                value = texte;
            } else if (GRID_TYPES.has(q.type)) {
                // raw = { <rowId>: [<colId>,...] } -> stocké compact { <rowIndex>: [<colIndex>,...] }.
                const gridAns = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
                const rows = rowsByQ[q.id] || [];
                const optPos = optPosByQ[q.id] || {};
                const compact = {};
                rows.forEach((row, ri) => {
                    const selCols = Array.isArray(gridAns[row.id]) ? gridAns[row.id] : (gridAns[row.id] ? [gridAns[row.id]] : []);
                    const selPos = [...new Set(selCols.map((cid) => optPos[cid]).filter((x) => x != null))].sort((a, b) => a - b);
                    if (selPos.length) compact[ri] = selPos;
                });
                /* PLUS DE TRONQUEMENT À 255 : il coupait EN SILENCE les grilles à partir d'une
                   dizaine de lignes cochées — sans erreur, sans trace, avec une réponse qui
                   avait l'air enregistrée. Un défaut plus vicieux que le dépassement de colonne
                   qu'il côtoyait, puisque celui-là, au moins, se voyait. La colonne est un TEXT
                   depuis la migration 151. */
                value = JSON.stringify(compact);
                grillesEnvoyees[q.id] = compact; // la MÊME valeur que celle qui est notée et stockée
                if (graded && rows.length) {
                    rows.forEach((row, ri) => {
                        const rp = Number(row.points);
                        const per = Number.isFinite(rp) ? rp : 1; // points de la ligne
                        maxScore += per;
                        if (ligneJuste(row.correct, compact[ri]) === true) score += per;
                    });
                }
            } else {
                const sel = Array.isArray(raw) ? raw : (raw ? [raw] : []);
                value = sel.join(',');
                if (graded) {
                    const correct = correctByQ[q.id] || new Set();
                    if (q.type === 'MULTI' && q.partial_scoring) {
                        // Points par bonne réponse : +points par bonne cochée,
                        // -points par mauvaise cochée ; contribution bornée à 0.
                        maxScore += q.points * correct.size;
                        let qScore = 0;
                        for (const id of new Set(sel)) qScore += correct.has(id) ? q.points : -q.points;
                        score += Math.max(0, qScore);
                    } else {
                        // Tout ou rien : la sélection doit être exactement l'ensemble correct.
                        maxScore += q.points;
                        const selSet = new Set(sel);
                        const ok = correct.size === selSet.size && [...correct].every((id) => selSet.has(id));
                        if (ok && correct.size > 0) score += q.points;
                    }
                }
            }
            answerRows.push({ question_id: q.id, value });
        }

        const responseId = crypto.randomUUID();
        /* LA PREUVE EST ÉCRITE AVEC LA RÉPONSE, pas après : une seconde requête pourrait échouer
           seule et laisser une réponse sans preuve, sans que personne ne l'apprenne.
           La colonne est SONDÉE — tant que la migration 144 n'est pas jouée, on enregistre la
           réponse sans preuve plutôt que de refuser au stagiaire de valider son QCM. Refuser une
           soumission parce qu'une migration manque serait le pire des échanges : on perdrait la
           réponse ELLE-MÊME pour protéger sa preuve. */
        const avecPreuve = await colonneExiste(conn, 'quiz_response', 'snapshot');
        const preuve = avecPreuve
            ? JSON.stringify(construirePreuve({ quiz: r.quiz, questions, optsByQ, rowsByQ, answerRows,
                score: graded ? Math.round(score) : null, maxScore: graded ? Math.round(maxScore) : null }))
            : null;
        const colonnes = ['id', 'organization_id', 'quiz_id', 'learner_id', 'enrollment_id', 'document_id', 'score', 'max_score']
            .concat(avecPreuve ? ['snapshot'] : []);
        /* TOUT OU RIEN. Sans transaction, l'envoi du 2026-09-15 a laissé en base des réponses
           À MOITIÉ ÉCRITES : la ligne de réponse existait, une partie des réponses aussi, et le
           document n'était jamais passé à SIGNÉ. Le stagiaire apparaissait « En cours » alors
           qu'il avait répondu, et l'écran — voyant une réponse existante — lui refusait de
           recommencer. Il était bloqué, et rien dans l'application ne le disait.
           Une transaction ne laisse que les deux seuls états acceptables : la réponse est
           enregistrée en entier, ou elle ne l'est pas du tout et l'on peut repasser le test.

           La connexion est prise JUSTE ICI : au-dessus vivent un sondage de colonne et la
           construction de la preuve, qui peuvent lever — la connexion aurait alors fuité, dix
           fois de suite jusqu'à épuiser le pool. */
        const cx = await conn.getConnection();
        try {
            await cx.beginTransaction();
            await cx.query(
                `INSERT INTO quiz_response (${colonnes.join(', ')})
                 VALUES (?, ?, ?, (SELECT learner_id FROM generated_document WHERE id = ?), ?, ?, ?, ?${avecPreuve ? ', ?' : ''})`,
                [responseId, req.user.organization_id, r.quiz.id, req.params.documentId, r.enrollment_id, req.params.documentId,
                 graded ? Math.round(score) : null, graded ? Math.round(maxScore) : null]
                    .concat(avecPreuve ? [preuve] : [])
            );
            for (const a of answerRows) {
                await cx.query('INSERT INTO quiz_answer (id, response_id, question_id, value) VALUES (?, ?, ?, ?)', [crypto.randomUUID(), responseId, a.question_id, a.value]);
            }
            // Le document est considéré fait (signé) une fois le QCM rempli.
            await cx.query("UPDATE generated_document SET status = 'SIGNE', signed_at = NOW() WHERE id = ?", [req.params.documentId]);
            await cx.commit();
            /* APRÈS le commit seulement : un e-mail ne doit pas partir pour un QCM dont la transaction
               aurait été annulée. Crochet à part, jamais bloquant (migration 196). */
            declencherPuisOublier(db, { orgId: req.user.organization_id, documentId: req.params.documentId, evenement: 'document_signe' });
        } catch (e) {
            await cx.rollback().catch(() => {});
            throw e;
        } finally {
            cx.release();
        }
        logAudit(req, 'quiz.submit', 'Quiz', r.quiz.id);

        const percent = graded && maxScore > 0 ? Math.round((score / maxScore) * 100) : null;
        const pass = graded && r.quiz.pass_score != null && percent != null ? percent >= r.quiz.pass_score : null;

        // Correction (bonnes réponses + réponses données) pour les QCM notés.
        let review = null;
        if (graded) {
            const selByQ = {};
            for (const q of questions) {
                const raw = answers[q.id];
                if (q.type === 'SCALE') selByQ[q.id] = raw;
                else if (q.type === 'TEXT') selByQ[q.id] = typeof raw === 'string' ? raw.trim() : '';
                /* La grille brute arrive en `{ idLigne: [idColonne] }` : la glisser dans un ensemble
                   faisait un ensemble d'UN objet. On prend la forme compacte calculée pour la note —
                   la correction porte ainsi exactement sur ce qui a été compté. */
                else if (GRID_TYPES.has(q.type)) selByQ[q.id] = grillesEnvoyees[q.id] || {};
                else selByQ[q.id] = new Set(Array.isArray(raw) ? raw : (raw ? [raw] : []));
            }
            review = buildReview(questions, optsByQ, selByQ, rowsByQ);
        }

        res.json({ data: { kind: r.quiz.kind, score: graded ? score : null, max_score: graded ? maxScore : null, percent, pass, review } });
    } catch (err) {
        console.error('Erreur soumission QCM :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

/** POST /api/quizzes/:id/send — envoie le QCM aux stagiaires (d'une session, ou de toute la formation). */
const sendQuiz = async (req, res) => {
    try {
        const conn = db.promise();
        const [[quiz]] = await conn.query('SELECT id, program_id, day, title FROM quiz WHERE id = ? AND organization_id = ?', [req.params.id, req.user.organization_id]);
        if (!quiz) return res.status(404).json({ message: 'QCM introuvable' });
        // TOUTES ses formations, chacune à son jour (migration 163).
        const liens = ((await formationsDesQcm(conn, req.user.organization_id, [quiz.id])).get(quiz.id) || [])
            .map((l) => ({ program_id: l.program_id, day: jourPour(quiz, l) }));
        if (!liens.length) return res.status(422).json({ error: 'Rattachez d\'abord ce QCM à une formation.' });
        if (!liens.some((l) => l.day != null)) return res.status(422).json({ error: 'Définissez d\'abord le jour de la formation.' });

        // Seules les sessions dont le jour J est arrivé (et non terminées) sont éligibles.
        let sessions = await eligibleSessionsFor(conn, req.user.organization_id, liens);
        const sessionId = req.body && req.body.session_id;
        if (sessionId) sessions = sessions.filter((s) => s.id === sessionId);
        if (!sessions.length) {
            return res.status(422).json({ error: 'Aucune session de ses formations n\'est au jour prévu aujourd\'hui.' });
        }
        const [enr] = await conn.query(
            `SELECT e.id AS enrollment_id, e.learner_id FROM enrollment e WHERE e.session_id IN (?)`,
            [sessions.map((s) => s.id)]
        );

        let sent = 0;
        for (const e of enr) {
            const [[ex]] = await conn.query(
                `SELECT gd.id FROM generated_document gd JOIN document_formation df ON df.document_id = gd.id
                 WHERE gd.quiz_id = ? AND df.enrollment_id = ? LIMIT 1`,
                [quiz.id, e.enrollment_id]
            );
            if (ex) continue;
            const docId = crypto.randomUUID();
            await conn.query(
                `INSERT INTO generated_document (id, organization_id, learner_id, type, quiz_id, title, status, sent_at)
                 VALUES (?, ?, ?, 'QCM', ?, ?, 'ENVOYE', NOW())`,
                [docId, req.user.organization_id, e.learner_id, quiz.id, quiz.title]
            );
            await conn.query('INSERT INTO document_formation (document_id, enrollment_id) VALUES (?, ?)', [docId, e.enrollment_id]);
            sent++;
        }
        logAudit(req, 'quiz.send', 'Quiz', quiz.id);
        res.json({ data: { sent, total: enr.length } });
    } catch (err) {
        console.error('Erreur envoi QCM :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

/**
 * POST /api/quizzes/:id/send/:enrollmentId — envoie CE QCM à CE dossier précis
 * (action manuelle depuis le parcours du stagiaire). Idempotent : si le QCM a déjà
 * été envoyé à ce dossier, renvoie le document existant.
 */
const sendQuizToEnrollment = async (req, res) => {
    try {
        const conn = db.promise();
        const orgId = req.user.organization_id;
        const [[quiz]] = await conn.query('SELECT id, title FROM quiz WHERE id = ? AND organization_id = ?', [req.params.id, orgId]);
        if (!quiz) return res.status(404).json({ message: 'QCM introuvable' });
        const [[enr]] = await conn.query('SELECT id, learner_id FROM enrollment WHERE id = ? AND organization_id = ?', [req.params.enrollmentId, orgId]);
        if (!enr) return res.status(404).json({ message: 'Dossier introuvable' });

        // Déjà envoyé à ce dossier ? On ne recrée pas.
        const [[ex]] = await conn.query(
            `SELECT gd.id FROM generated_document gd JOIN document_formation df ON df.document_id = gd.id
             WHERE gd.quiz_id = ? AND df.enrollment_id = ? LIMIT 1`,
            [quiz.id, enr.id]
        );
        if (ex) return res.json({ data: { document_id: ex.id, already: true } });

        const docId = crypto.randomUUID();
        await conn.query(
            `INSERT INTO generated_document (id, organization_id, learner_id, type, quiz_id, title, status, sent_at)
             VALUES (?, ?, ?, 'QCM', ?, ?, 'ENVOYE', NOW())`,
            [docId, orgId, enr.learner_id, quiz.id, quiz.title]
        );
        await conn.query('INSERT INTO document_formation (document_id, enrollment_id) VALUES (?, ?)', [docId, enr.id]);
        logAudit(req, 'quiz.send', 'Quiz', quiz.id);
        res.status(201).json({ data: { document_id: docId } });
    } catch (err) {
        console.error('Erreur envoi QCM (dossier) :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

/**
 * CONSTRUIT LA PREUVE D'UNE RÉPONSE — autonome, lisible sans aucune jointure.
 *
 * POURQUOI EN TOUTES LETTRES. Un QCM enregistré voit ses questions supprimées puis recréées avec
 * de nouveaux identifiants ; une option retirée disparaît ; un énoncé corrigé ne dit plus la même
 * chose. Recopier des ids ne prouverait donc rien — dans six mois ils ne désigneront plus rien,
 * ou pire, autre chose. On recopie l'ÉNONCÉ, les options et le choix du stagiaire tels qu'ils
 * étaient à la seconde où il a validé.
 *
 * Un contrôle ne demande pas « quelle est la question 3 aujourd'hui » mais « qu'a-t-on demandé à
 * cette personne, et qu'a-t-elle répondu ». C'est à cette question-là que cet objet répond, seul.
 *
 * `version` : un jour la forme changera, et une preuve relue dans trois ans doit pouvoir dire de
 * quel format elle est. Sans elle, on devine — et on devine mal.
 */
function construirePreuve({ quiz, questions, optsByQ, rowsByQ, answerRows, score, maxScore }) {
    const parQuestion = new Map(answerRows.map((a) => [a.question_id, a.value]));
    return {
        /* VERSION 2 (2026-09-17) : les lignes de GRILLE portent leur correction — `bonnes` et `juste`.
           En version 1 elles n'avaient que le choix du stagiaire : la preuve disait « Gluten : Oui »
           sans pouvoir dire si c'était juste. Les preuves de version 1 NE SONT PAS complétées après
           coup : il faudrait relire la grille d'AUJOURD'HUI, et une grille corrigée depuis ferait
           mentir une preuve — exactement ce que cet objet existe pour empêcher. */
        version: 2,
        quiz: { titre: quiz.title, genre: quiz.kind, seuil: quiz.pass_score ?? null },
        score: score ?? null,
        score_max: maxScore ?? null,
        questions: questions.map((q, i) => {
            const brut = parQuestion.get(q.id) ?? null;
            const opts = optsByQ[q.id] || [];
            const base = { rang: i + 1, enonce: q.text, type: q.type, points: q.points ?? null, reponse_brute: brut };
            if (q.type === 'SCALE') return { ...base, echelle_max: q.scale_max || 5, valeur: brut };
            /* RÉPONSE LIBRE : le texte tel qu'envoyé, son compte de mots et la limite d'ALORS — une limite
               relevée depuis ne doit pas faire paraître conforme une réponse qui ne l'était pas. Aucun
               point : elle n'en rapporte pas. */
            if (q.type === 'TEXT') return { ...base, points: null, texte: brut || '', mots: compterMots(brut), mots_max: motsMaxDe(q) };
            if (GRID_TYPES.has(q.type)) {
                /* Grille : la valeur est un objet compact { ligne: [colonnes] } indexé par POSITION.
                   On le traduit en libellés, sinon la preuve se relit avec la grille d'aujourd'hui
                   — c'est-à-dire avec le risque exact qu'on cherche à écarter. */
                let choix = {};
                try { choix = JSON.parse(brut || '{}'); } catch { choix = {}; }
                const lignes = rowsByQ[q.id] || [];
                const libelleColonne = (ci) => (opts[ci] ? opts[ci].text : `colonne ${ci + 1}`);
                return { ...base,
                    lignes: lignes.map((ligne, li) => ({
                        libelle: ligne.text,
                        choisi: (choix[li] || []).map(libelleColonne),
                        /* LA CORRECTION TELLE QU'ELLE ÉTAIT À LA SECONDE DE L'ENVOI, en LIBELLÉS comme le
                           reste : la bonne réponse d'aujourd'hui n'est pas forcément celle d'alors. La
                           même règle que la note (`ligneJuste`) — la preuve ne peut pas dire « juste »
                           sur une ligne qui n'a rapporté aucun point. */
                        bonnes: (ligne.correct || []).map(Number).map(libelleColonne),
                        juste: ligneJuste(ligne.correct, choix[li]),
                    })),
                    colonnes: opts.map((o) => o.text) };
            }
            const ids = String(brut || '').split(',').filter(Boolean);
            return { ...base,
                options: opts.map((o) => ({ texte: o.text, correcte: !!o.is_correct, choisie: ids.includes(o.id) })),
                choisi: opts.filter((o) => ids.includes(o.id)).map((o) => o.text) };
        }),
    };
}

/**
 * Le RÉCAPITULATIF par question de l'écran Résultats QCM — fonction PURE (sans base, donc testable
 * seule). À partir des questions, des options et des réponses brutes (quiz_answer.value : ids
 * d'options en CSV, valeur d'échelle, ou JSON de grille), produit la répartition affichée :
 *   · QCU/QCM : effectif + % par option, l'option correcte marquée, et le % de stagiaires ayant
 *     ENTIÈREMENT bien répondu (l'ensemble choisi = l'ensemble correct) ;
 *   · Échelle : répartition 1..max + moyenne ;
 *   · Grille : par LIGNE, l'effectif de chaque colonne et la part de justes.
 *
 * `rowsByQ` : les lignes des grilles, avec leurs bonnes réponses. Facultatif — sans elles, une grille
 * n'a pas de lignes à détailler.
 *
 * (Ce commentaire vivait, orphelin, au-dessus de `construirePreuve`, et annonçait encore « Grille :
 * nombre de réponses seul (détail par cellule en v2) » alors que la v2 existe. Une documentation
 * séparée de sa fonction se périme sans que personne ne la relise.)
 */
function aggregerQuestions(questions, options, answers, rowsByQ = {}) {
    const optsByQ = {}; for (const o of options) (optsByQ[o.question_id] = optsByQ[o.question_id] || []).push(o);
    const ansByQ = {}; for (const a of answers) (ansByQ[a.question_id] = ansByQ[a.question_id] || []).push(a.value);
    return questions.map((q) => {
        const vals = ansByQ[q.id] || [];
        const n = vals.length;
        /* RÉPONSE LIBRE : pas de répartition possible, on LIT les réponses — avec leur auteur et leur
           date quand la requête les fournit. Les réponses vides ne sont pas listées. */
        if (q.type === 'TEXT') {
            const textes = answers.filter((a) => a.question_id === q.id && String(a.value || '').trim())
                .map((a) => ({ texte: String(a.value).trim(), nom: a.nom || null, le: a.le || null }));
            return { id: q.id, position: q.position, text: q.text, type: q.type, responses: n, textes };
        }
        if (q.type === 'SCALE') {
            const dist = {}; for (let i = 1; i <= (q.scale_max || 5); i++) dist[i] = 0;
            let sum = 0, cnt = 0;
            for (const v of vals) { const x = Number(v); if (Number.isFinite(x) && dist[x] != null) { dist[x]++; sum += x; cnt++; } }
            return { id: q.id, position: q.position, text: q.text, type: q.type, responses: n,
                scale: { max: q.scale_max || 5, dist, avg: cnt ? Math.round((sum / cnt) * 10) / 10 : null } };
        }
        if (GRID_TYPES.has(q.type)) {
            /* « DÉTAIL PAR CELLULE À VENIR » : c'est tout ce que l'école lisait sur une grille, depuis
               sa création. Sur quatorze allergènes répondus par quatre stagiaires, rien ne disait
               lesquels posaient problème — alors que c'est la seule question que ce récapitulatif
               existe pour trancher.

               PAR LIGNE : combien ont coché chaque colonne, et la part de réponses JUSTES — selon la
               même règle que la note (`ligneJuste`), sans quoi le récapitulatif contredirait les
               scores affichés juste à côté. */
            const rows = (rowsByQ || {})[q.id] || [];
            const cols = (optsByQ[q.id] || []);
            const lignes = rows.map((row) => ({ texte: row.text, bonnes: (row.correct || []).map(Number),
                comptes: cols.map(() => 0), justes: 0 }));
            let lues = 0;
            for (const v of vals) {
                const choix = lireGrille(v);
                lues++;
                lignes.forEach((l, ri) => {
                    const ch = (choix[ri] || []).map(Number);
                    for (const ci of ch) if (l.comptes[ci] != null) l.comptes[ci]++;
                    if (ligneJuste(l.bonnes, ch) === true) l.justes++;
                });
            }
            return {
                id: q.id, position: q.position, text: q.text, type: q.type, responses: n,
                grille: {
                    colonnes: cols.map((o) => o.text),
                    lignes: lignes.map((l) => ({
                        texte: l.texte, bonnes: l.bonnes, comptes: l.comptes,
                        // Une ligne sans bonne réponse déclarée n'est pas notée : pas de pourcentage.
                        juste_pct: l.bonnes.length && lues ? Math.round((l.justes / lues) * 100) : null,
                    })),
                },
            };
        }
        // QCU / QCM : les réponses sont des ids d'options en CSV.
        const opts = optsByQ[q.id] || [];
        const counts = {}; opts.forEach((o) => { counts[o.id] = 0; });
        const correct = new Set(opts.filter((o) => o.is_correct).map((o) => o.id));
        let bien = 0;
        for (const v of vals) {
            const chosen = String(v || '').split(',').filter(Boolean);
            chosen.forEach((id) => { if (counts[id] != null) counts[id]++; });
            if (correct.size) {
                const cs = new Set(chosen);
                if (cs.size === correct.size && [...correct].every((id) => cs.has(id))) bien++;
            }
        }
        return {
            id: q.id, position: q.position, text: q.text, type: q.type, responses: n,
            options: opts.map((o) => ({ text: o.text, is_correct: !!o.is_correct, count: counts[o.id] || 0,
                pct: n ? Math.round(((counts[o.id] || 0) / n) * 100) : 0 })),
            correct_pct: correct.size && n ? Math.round((bien / n) * 100) : null,
        };
    });
}

/**
 * Filtre optionnel des réponses par SESSION, ANNÉE et/ou SEMAINE, sur l'alias `r` (= quiz_response).
 * Renvoie { sql, params } à concaténer dans une clause WHERE. Vide (NULL) = pas de filtre.
 * La session passe par une sous-requête sur enrollment (pas de jointure à ajouter aux requêtes).
 *
 * LA SEMAINE (ajoutée le 2026-09-17) — pourquoi elle existe. Deux sessions tournent souvent la
 * même semaine : en production ce jour-là, NIV1H et RS7404 avaient toutes deux des réponses, et
 * toutes deux en S38. Filtrer par SESSION obligeait à choisir l'une, lire, puis choisir l'autre —
 * pour une question que la semaine tranche déjà : « qu'ont-ils répondu cette semaine ? ».
 *
 * POURQUOI CÔTÉ SERVEUR, et pas en chargeant chaque session puis en fusionnant à l'écran. Les
 * écrans lisent des AGRÉGATS — score moyen, taux de réussite — calculés en SQL. Deux moyennes ne
 * se combinent pas en les moyennant : 80 % sur 2 réponses et 40 % sur 18 ne font pas 60 %, mais
 * 44 %. Seul le calcul sur l'union des réponses est juste, et seule la base la voit.
 *
 * C'EST LA SEMAINE DE LA SESSION, PAS CELLE DE LA RÉPONSE. Un QCM rempli le lundi suivant appartient
 * toujours à la session de la semaine d'avant ; filtrer sur `completed_at` l'aurait fait basculer.
 *
 * L'ORDRE DES PARAMÈTRES EST UN CONTRAT : chaque valeur revient deux fois (test NULL, égalité), et
 * la semaine est AJOUTÉE À LA FIN. Insérée au milieu, elle aurait décalé l'année vers le test de
 * session — un bug qui ne lève aucune erreur, il rend juste de mauvais chiffres.
 */
function clauseFiltre(sessionId, year, semaine = null) {
    const sem = lireSemaine(semaine);
    return {
        sql: ' AND (? IS NULL OR r.enrollment_id IN (SELECT id FROM enrollment WHERE session_id = ?))'
            + ' AND (? IS NULL OR YEAR(r.completed_at) = ?)'
            + ' AND (? IS NULL OR r.enrollment_id IN (SELECT e.id FROM enrollment e'
            + ' JOIN training_session s ON s.id = e.session_id WHERE s.year = ? AND s.week = ?))',
        params: [sessionId, sessionId, year, year, sem.annee, sem.annee, sem.semaine],
    };
}

/**
 * « 2026-38 » → { annee: 2026, semaine: 38 } — le format de clé de `lib/sessions.js`
 * (`${annee}-${semaine sur deux chiffres}`), que l'écran renvoie tel quel.
 *
 * TOUT CE QUI NE RESSEMBLE PAS À UNE SEMAINE EST IGNORÉ, pas refusé : un paramètre malformé
 * retombe sur « pas de filtre » plutôt que de rendre une page vide qu'on prendrait pour « aucune
 * réponse cette semaine ». Les valeurs sont liées en paramètres, jamais concaténées.
 */
function lireSemaine(v) {
    const m = /^(\d{4})-(\d{1,2})$/.exec(String(v || '').trim());
    if (!m) return { annee: null, semaine: null };
    const semaine = Number(m[2]);
    return semaine >= 1 && semaine <= 53 ? { annee: Number(m[1]), semaine } : { annee: null, semaine: null };
}

/**
 * GET /api/quiz/resultats — VUE D'ENSEMBLE des résultats (Qualité & conformité).
 * Par QCM : nombre de réponses de stagiaires, score moyen % et taux de réussite (GRADED).
 * Une enquête (SURVEY) n'a ni score ni réussite — seul son nombre de réponses la concerne.
 * Filtres optionnels ?session= & ?year= ; `filtres` renvoie les sessions/années DISPONIBLES
 * (indépendantes du filtre courant, pour ne jamais se retrouver avec un menu vide).
 */
const resultatsOverview = async (req, res) => {
    try {
        const conn = db.promise();
        const orgId = req.user.organization_id;
        const sessionId = req.query.session || null;
        const year = req.query.year || null;
        const f = clauseFiltre(sessionId, year, req.query.semaine);
        const [rows] = await conn.query(
            `SELECT q.id, q.title, q.kind, q.pass_score, q.active, q.program_id,
                    /* LE JOUR DU QCM : l'écran range chaque formation dans l'ordre des jours, et c'est
                       aussi le repli du jour propre à une formation (jourPour). Sans lui, un QCM
                       rattaché sans jour à sa formation arrivait « sans jour » et passait en fin de
                       liste. */
                    q.day,
                    p.code AS program_code, p.title AS program_title,
                    /* La COULEUR choisie sur la formation voyage avec la ligne : l'écran des
                       résultats affiche la même pastille que partout ailleurs, sans avoir à
                       recharger tout le référentiel des formations juste pour une teinte. */
                    p.color AS program_color,
                    COUNT(fr.id) AS responses,
                    ROUND(AVG(CASE WHEN fr.max_score > 0 THEN fr.score / fr.max_score * 100 END)) AS avg_pct,
                    ROUND(AVG(CASE WHEN fr.max_score > 0 AND q.pass_score IS NOT NULL
                                   THEN fr.score / fr.max_score * 100 >= q.pass_score END) * 100) AS pass_rate
               FROM quiz q
               LEFT JOIN training_program p ON p.id = q.program_id
               LEFT JOIN (SELECT r.id, r.quiz_id, r.score, r.max_score
                            FROM quiz_response r
                           WHERE r.organization_id = ?${f.sql}) fr ON fr.quiz_id = q.id
              WHERE q.organization_id = ?
              GROUP BY q.id, q.title, q.kind, q.pass_score, q.active, q.day, q.program_id, p.code, p.title
              ORDER BY (q.program_id IS NULL), p.code, q.active DESC, responses DESC, q.title`,
            [orgId, ...f.params, orgId]);
        /* RÉSULTATS IMPORTÉS (hors application) — reprise des anciens stagiaires (2026-10-05). Un QCM
           passé sur Google Form est rattaché en PDF à son document (quiz_id), SIGNE, SANS réponse : il
           ne compte donc pas dans `responses` (qui lit quiz_response). On le compte À PART, pour que
           l'écran montre « N répondus · M importés » et ne laisse pas un QCM fait hors de l'app paraître
           jamais fait. Le filtre SESSION s'applique (par l'inscription liée) ; l'année/semaine non — un
           import n'a pas de date de réponse. Table absente (migration 145) → 0, sans casser la page. */
        try {
            const [imp] = await conn.query(
                `SELECT gd.quiz_id, COUNT(DISTINCT gd.id) AS n
                   FROM generated_document gd
                   JOIN document_fichier dfi ON dfi.document_id = gd.id
                   ${sessionId ? 'JOIN document_formation dfo ON dfo.document_id = gd.id JOIN enrollment e ON e.id = dfo.enrollment_id' : ''}
                  WHERE gd.organization_id = ? AND gd.quiz_id IS NOT NULL AND gd.status = 'SIGNE'
                    ${sessionId ? 'AND e.session_id = ?' : ''}
                  GROUP BY gd.quiz_id`,
                sessionId ? [orgId, sessionId] : [orgId]);
            const impMap = new Map(imp.map((x) => [x.quiz_id, x.n]));
            for (const r of rows) r.importes = impMap.get(r.id) || 0;
        } catch (e) {
            if (!(e && e.code === 'ER_NO_SUCH_TABLE')) throw e;
            for (const r of rows) r.importes = 0;
        }
        /* Sessions et années qui ONT des réponses (pour les menus de filtre).

           ANNÉE, SEMAINE ET INTITULÉ VOYAGENT MAINTENANT AVEC LA SESSION : l'écran les range par
           semaine avec le sélecteur de Notation (`lib/sessions.js`), qui ne sait rien faire d'une
           session sans `year` ni `week`. Il les regroupe dans l'ORDRE REÇU — d'où le tri par date
           décroissante, qui est un contrat, pas une préférence.

           `inscrits` et non le nombre de réponses : c'est ce que le sélecteur affiche sous
           l'étiquette « inscrit(s) », et le nombre de réponses se lit déjà QCM par QCM juste en
           dessous. Un compte différent sous le même mot, d'un écran à l'autre, serait faux. */
        const [sessions] = await conn.query(
            `SELECT s.id, p.code AS code, p.title AS title, s.year, s.week,
                    DATE_FORMAT(s.start_date, '%Y-%m-%d') AS start_date,
                    (SELECT COUNT(*) FROM enrollment e2 WHERE e2.session_id = s.id) AS inscrits
               FROM training_session s
               LEFT JOIN training_program p ON p.id = s.program_id
              WHERE s.organization_id = ?
                AND EXISTS (SELECT 1 FROM quiz_response r JOIN enrollment e ON e.id = r.enrollment_id
                             WHERE e.session_id = s.id AND r.organization_id = ?)
              ORDER BY s.start_date DESC`, [orgId, orgId]);
        const [years] = await conn.query(
            `SELECT DISTINCT YEAR(completed_at) AS year FROM quiz_response
              WHERE organization_id = ? AND completed_at IS NOT NULL ORDER BY year DESC`, [orgId]);
        /* Un QCM partagé (migration 163) se range sous « Plusieurs formations » : le laisser sous sa
           seule formation principale ferait croire que ses réponses ne viennent que de celle-là. */
        const formations = await formationsDesFiches(conn, orgId, rows);
        for (const r of rows) r.formations = formations.get(r.id) || [];
        res.json({ data: rows, filtres: { sessions, years: years.map((y) => y.year) } });
    } catch (err) {
        console.error('Erreur résultats QCM (vue d\'ensemble) :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

/**
 * GET /api/quiz/resultats/:id — DÉTAIL d'un QCM : agrégat + répartition PAR QUESTION.
 *   · QCU/QCM : répartition des réponses par option (%, effectif), l'option correcte marquée, et
 *     le % de stagiaires ayant ENTIÈREMENT bien répondu (GRADED). C'est la répartition, pas un
 *     simple bon/faux : voir que 60 % ont choisi le MÊME mauvais distracteur en dit plus long.
 *   · Échelle : répartition 1..max + moyenne (ex. satisfaction).
 *   · Grille : seul le nombre de réponses (le détail par cellule attendra une v2).
 */
/* LE SCORE MOYEN ET LA RÉUSSITE d'un lot de réponses (alias `r`), écrits UNE fois : le total du détail
   et chacune de ses lignes « par semaine » les calculent ainsi tous deux — une semaine ouverte depuis la
   vue globale redonne donc exactement ses chiffres. Paramètres : pass_score, pass_score. */
const SCORE_ET_REUSSITE = `ROUND(AVG(CASE WHEN r.max_score > 0 THEN r.score / r.max_score * 100 END)) AS avg_pct,
                    ROUND(AVG(CASE WHEN r.max_score > 0 AND ? IS NOT NULL THEN r.score / r.max_score * 100 >= ? END) * 100) AS pass_rate`;

const resultatsDetail = async (req, res) => {
    try {
        const conn = db.promise();
        const sessionId = req.query.session || null;
        const year = req.query.year || null;
        const f = clauseFiltre(sessionId, year, req.query.semaine); // même filtre que la vue d'ensemble
        const [[quiz]] = await conn.query(
            'SELECT id, title, kind, pass_score FROM quiz WHERE id = ? AND organization_id = ?',
            [req.params.id, req.user.organization_id]);
        if (!quiz) return res.status(404).json({ message: 'QCM introuvable.' });

        const [[agg]] = await conn.query(
            `SELECT COUNT(*) AS responses,
                    ${SCORE_ET_REUSSITE}
               FROM quiz_response r WHERE r.quiz_id = ?${f.sql}`,
            [quiz.pass_score, quiz.pass_score, quiz.id, ...f.params]);

        const [questions] = await conn.query(
            'SELECT id, position, text, type, scale_max FROM quiz_question WHERE quiz_id = ? ORDER BY position', [quiz.id]);
        const qids = questions.map((q) => q.id);
        let options = [], answers = [];
        if (qids.length) {
            [options] = await conn.query('SELECT id, question_id, text, is_correct FROM quiz_option WHERE question_id IN (?) ORDER BY position', [qids]);
            /* `nom` et `le` : une réponse libre se lit avec son auteur — « 40 % ont choisi B » n'a pas
               besoin de noms, « voici ce qu'ils ont écrit » si. Le reste des types les ignore. */
            [answers] = await conn.query(
                `SELECT qa.question_id, qa.value,
                        COALESCE(NULLIF(TRIM(CONCAT(COALESCE(l.first_name,''), ' ', COALESCE(l.last_name,''))), ''), 'Stagiaire') AS nom,
                        DATE_FORMAT(r.completed_at, '%Y-%m-%d %H:%i') AS le
                   FROM quiz_answer qa JOIN quiz_response r ON r.id = qa.response_id
                   LEFT JOIN learner l ON l.id = r.learner_id
                  WHERE r.quiz_id = ?` + f.sql, [quiz.id, ...f.params]);
        }
        const gridQids = questions.filter((q) => GRID_TYPES.has(q.type)).map((q) => q.id);
        const out = aggregerQuestions(questions, options, answers, await loadGridRows(conn, gridQids, true));

        // PAR STAGIAIRE : une ligne par réponse (les reprises apparaissent, avec leur date).
        // pct calculé côté base (NULL pour une enquête sans note) ; le front en tire réussi/échoué.
        const [learners] = await conn.query(
            `SELECT r.id AS id,
                    COALESCE(NULLIF(TRIM(CONCAT(COALESCE(l.first_name,''), ' ', COALESCE(l.last_name,''))), ''), 'Stagiaire') AS name,
                    CASE WHEN r.max_score > 0 THEN ROUND(r.score / r.max_score * 100) END AS pct,
                    DATE_FORMAT(r.completed_at, '%Y-%m-%d %H:%i') AS completed_at,
                    /* On ne rapatrie PAS la preuve ici — quelques kilo-octets par ligne, pour
                       une liste qu'on ouvre pour lire des pourcentages. On dit seulement s'il y
                       en a une : une réponse antérieure à la migration 144 n'en a pas, et
                       l'écran doit pouvoir le dire plutôt que d'ouvrir sur du vide. */
                    ${await colonneExiste(conn, 'quiz_response', 'snapshot')
                        ? '(r.snapshot IS NOT NULL) AS a_preuve' : '0 AS a_preuve'}
               FROM quiz_response r
               LEFT JOIN learner l ON l.id = r.learner_id
              WHERE r.quiz_id = ? AND r.organization_id = ?${f.sql}
              ORDER BY r.completed_at DESC`,
            [quiz.id, req.user.organization_id, ...f.params]);

        /* PAR SEMAINE — en vue globale seulement (aucune semaine choisie) : l'historique du QCM, promotion
           par promotion, côte à côte. Rangé COMME LE FILTRE (clauseFiltre) : la semaine de la SESSION du
           dossier, pas la date de réponse — cliquer une semaine y retrouve ce nombre exact. Une réponse
           sans session retrouvable (dossier retiré) tombe dans une ligne sans semaine, pour que les
           lignes redonnent le total. */
        let par_semaine = null;
        if (lireSemaine(req.query.semaine).semaine == null) {
            [par_semaine] = await conn.query(
                `SELECT s.year AS annee, s.week AS semaine,
                        GROUP_CONCAT(DISTINCT p.code ORDER BY p.code SEPARATOR ', ') AS formations,
                        COUNT(*) AS responses,
                        ${SCORE_ET_REUSSITE}
                   FROM quiz_response r
                   LEFT JOIN enrollment e ON e.id = r.enrollment_id
                   LEFT JOIN training_session s ON s.id = e.session_id
                   LEFT JOIN training_program p ON p.id = s.program_id
                  WHERE r.quiz_id = ?${f.sql}
                  GROUP BY s.year, s.week
                  ORDER BY s.year IS NULL, s.year DESC, s.week DESC`,
                [quiz.pass_score, quiz.pass_score, quiz.id, ...f.params]);
        }

        res.json({ data: { quiz, ...agg, questions: out, learners, par_semaine } });
    } catch (err) {
        console.error('Erreur résultats QCM (détail) :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

/**
 * DELETE /api/quizzes/reponse/:id — supprime UNE réponse de stagiaire à un QCM.
 * Les réponses détaillées (quiz_answer) suivent par cascade (fk_qa_resp ON DELETE CASCADE).
 * Réservé au bureau (l'auditeur est en lecture seule) : effacer une réponse change une
 * statistique — c'est une correction, pas une consultation.
 */
/**
 * GET /api/quizzes/resultats/reponse/:id — la PREUVE figée d'une réponse.
 *
 * À l'unité, et pas dans la liste : la preuve pèse quelques kilo-octets et ne sert qu'au moment
 * où on la consulte vraiment. La liste dit seulement qu'elle existe.
 *
 * `snapshot` peut manquer de deux façons, qu'il ne faut pas confondre : la colonne n'existe pas
 * encore (migration 144 non jouée), ou la réponse est ANTÉRIEURE à cette migration. Dans les deux
 * cas la preuve détaillée est irrécupérable — elle n'a jamais été écrite — et on le DIT, au lieu
 * d'afficher un questionnaire vide qui laisserait croire que le stagiaire n'a rien répondu.
 */
const getPreuveReponse = async (req, res) => {
    try {
        const conn = db.promise();
        if (!await colonneExiste(conn, 'quiz_response', 'snapshot')) {
            return res.json({ data: { preuve: null, raison: 'migration' } });
        }
        const [[row]] = await conn.query(
            `SELECT r.snapshot, DATE_FORMAT(r.completed_at, '%Y-%m-%d %H:%i') AS completed_at,
                    COALESCE(NULLIF(TRIM(CONCAT(COALESCE(l.first_name,''), ' ', COALESCE(l.last_name,''))), ''), 'Stagiaire') AS name
               FROM quiz_response r
               LEFT JOIN learner l ON l.id = r.learner_id
              WHERE r.id = ? AND r.organization_id = ?`,
            [req.params.id, req.user.organization_id]);
        if (!row) return res.status(404).json({ message: 'Réponse introuvable.' });
        if (!row.snapshot) return res.json({ data: { preuve: null, raison: 'anterieure', name: row.name, completed_at: row.completed_at } });
        let preuve = null;
        try { preuve = JSON.parse(row.snapshot); }
        catch { return res.json({ data: { preuve: null, raison: 'illisible', name: row.name, completed_at: row.completed_at } }); }
        res.json({ data: { preuve, name: row.name, completed_at: row.completed_at } });
    } catch (e) {
        console.error('Erreur preuve de réponse :', e);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

const deleteResponse = async (req, res) => {
    try {
        const conn = db.promise();
        /* LE QUESTIONNAIRE ET SON STAGIAIRE, lus AVANT l'effacement : après, la cloche dirait « Réponse
           QCM supprimée » sans dire laquelle ni de qui (migration 186). */
        const [[lue]] = await conn.query(
            `SELECT q.title, COALESCE(r.learner_id, e.learner_id) AS learner_id
               FROM quiz_response r JOIN quiz q ON q.id = r.quiz_id
               LEFT JOIN enrollment e ON e.id = r.enrollment_id
              WHERE r.id = ? AND r.organization_id = ?`,
            [req.params.id, req.user.organization_id]);
        const [r] = await conn.query(
            'DELETE FROM quiz_response WHERE id = ? AND organization_id = ?',
            [req.params.id, req.user.organization_id]);
        if (!r.affectedRows) return res.status(404).json({ message: 'Réponse introuvable.' });
        logAudit(req, 'quiz.response_delete', 'QuizResponse', req.params.id,
            lue ? { libelle: lue.title, stagiaire: lue.learner_id } : null);
        res.json({ success: true });
    } catch (err) {
        console.error('Erreur suppression réponse QCM :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

module.exports = { listQuizzes, getQuiz, createQuiz, saveQuiz, duplicateQuiz, deleteQuiz, takeQuiz, submitQuiz, sendQuiz, sendQuizToEnrollment, resultatsOverview, resultatsDetail, aggregerQuestions, buildReview, ligneJuste, lireGrille, deleteResponse, clauseFiltre, lireSemaine, getPreuveReponse, construirePreuve };
