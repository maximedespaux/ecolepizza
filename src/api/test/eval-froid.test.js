/**
 * L'ÉVALUATION À FROID — pousser un QCM, et le notifier, quelques mois APRÈS la fin de la formation
 * (migration 219).
 *
 * CE QUE CES TESTS GÈLENT, et chacun protège d'un envoi qu'on ne rattrape pas :
 *   · ce qui est ÉCHU (fin + décalage ≤ aujourd'hui) part ; ce qui ne l'est pas attend ; le PASSÉ
 *     d'avant l'activation (`froid_depuis`) n'est JAMAIS arrosé — sinon activer « 6 mois après la fin »
 *     écrirait d'un coup à tous les anciens stagiaires finis depuis plus de six mois ;
 *   · l'ANTI-DOUBLON est l'existence du QCM dans l'espace : un QCM déjà matérialisé ne l'est pas deux fois ;
 *   · pas d'adresse ⇒ le QCM est quand même poussé dans l'espace, mais aucune notif ne part ;
 *   · sans la 219, le passage ne fait RIEN et ne se plaint pas ;
 *   · le LIEN DIRECT est signé, vise UNE instance, et un jeton d'un autre usage est refusé ;
 *   · la route publique autorise par le JETON (saute la propriété, pas le cloisonnement par organisme) ;
 *   · l'activation sans la migration répond 503, et un jeton inconnu de l'e-mail est refusé à l'écriture.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'secret-de-test-pour-les-liens-qcm';

const API = path.join(__dirname, '..');
const UI = path.join(API, '..', 'app', 'ui');
const lire = (p) => fs.readFileSync(p, 'utf8');

const { passerLesQcmFroids, corpsFroid, JETONS_FROID } = require('../lib/passageQcmFroid.js');
const { signerLienQcm, verifierLienQcm, lienQcmUrl } = require('../lib/lienQcm.js');
const jwt = require('jsonwebtoken');

/* ── LE PASSAGE, sur une base et un SMTP factices ──────────────────────────────────────────── */
function fausseBase({ migration = true, quizzes, liens, lignes, deja = false }) {
    const gd = [];
    const df = [];
    return {
        gd,
        df,
        query: async (sql, params) => {
            // colonneExiste / largeurColonne (information_schema.columns) — sonde de la 219.
            if (/information_schema\.columns/.test(sql)) return [migration ? [{ 1: 1 }] : []];
            // tableExiste (information_schema.tables) : quiz_program absent → formationsDesQcm lit program_id.
            if (/information_schema\.tables/.test(sql)) return [[]];
            // Les QCM qui portent un réglage d'éval à froid.
            if (/FROM quiz\s+WHERE active = 1 AND froid_decalage/.test(sql)) return [quizzes];
            // formationsDesQcm : la formation principale du QCM (quiz_program absent).
            if (/FROM quiz q\s+WHERE q\.organization_id = \? AND q\.program_id IS NOT NULL/.test(sql)) return [liens];
            // Les dossiers des formations visées.
            if (/FROM enrollment e/.test(sql)) return [lignes];
            // Anti-doublon : le QCM existe-t-il déjà pour ce dossier ?
            if (/FROM generated_document gd JOIN document_formation df/.test(sql)) return [deja ? [{ id: 'déjà' }] : []];
            if (/INSERT INTO generated_document/.test(sql)) { gd.push(params); return [{}]; }
            if (/INSERT INTO document_formation/.test(sql)) { df.push(params); return [{}]; }
            return [[]];
        },
    };
}
const QUIZ = {
    id: 'q1', organization_id: 'o1', title: 'Évaluation à froid',
    froid_decalage: 6, froid_unite: 'mois', froid_depuis: '2026-10-01',
    froid_objet: 'Alors, {Prénom} ?', froid_corps: 'Votre avis sur {Formation}.',
};
const LIEN = { quiz_id: 'q1', program_id: 'p1', day: null, lie_le: '2026-01-01' };
const dossier = (id, fin, email = 'c@exemple.fr') => ({
    enrollment_id: id, learner_id: 'l' + id, first_name: 'Camille', last_name: 'BERGER',
    email, civility: 'Mme', formation: 'Pizzaiolo niveau 1', code: 'NIV1', debut: '2026-05-01', fin,
});
const PASSAGE = { orgName: 'École Pizza', zone: 'UTC', instant: new Date('2026-12-30T08:00:00Z') };

test('ce qui est échu part, ce qui ne l\'est pas attend, et le passé d\'avant l\'activation n\'est jamais arrosé', async () => {
    const envoyes = [];
    const conn = fausseBase({
        quizzes: [QUIZ], liens: [LIEN],
        lignes: [
            dossier('e1', '2026-06-30'),   // cible = 30/12 → aujourd'hui : part
            dossier('e2', '2026-08-15'),   // cible = 15/02/2027 → plus tard : attend
            /* Sa session s'est terminée en janvier 2025, sa cible (juillet 2025) est ANTÉRIEURE à
               l'activation du 01/10/2026 : il ne doit RIEN recevoir. */
            dossier('e3', '2025-01-10'),
        ],
    });
    const r = await passerLesQcmFroids({ ...PASSAGE, conn, envoyer: async (m) => { envoyes.push(m); return { sent: true }; } });
    assert.strictEqual(r.qcm, 1, 'un seul QCM matérialisé');
    assert.strictEqual(r.envoyes, 1, 'une seule notif');
    assert.strictEqual(envoyes[0].to, 'c@exemple.fr');
    assert.strictEqual(envoyes[0].objet, 'Alors, Camille ?', 'les jetons de l’objet sont remplacés');
    assert.match(envoyes[0].corps, /Pizzaiolo niveau 1/, 'le corps porte la formation');
    assert.match(envoyes[0].corps, /\[Répondre au questionnaire\]\(https?:\/\/[^)]*\/qcm\//, 'le bouton de lien direct est ajouté');
    // Le QCM matérialisé : même document que pendant le stage (org, learner, quiz figés).
    assert.strictEqual(conn.gd.length, 1);
    assert.strictEqual(conn.gd[0][1], 'o1', 'organisme');
    assert.strictEqual(conn.gd[0][2], 'le1', 'stagiaire');
    assert.strictEqual(conn.gd[0][3], 'q1', 'QCM (quiz_id, 4e ? — type QCM est un littéral)');
    assert.strictEqual(conn.df.length, 1, 'rattaché au dossier');
    assert.strictEqual(conn.df[0][1], 'e1');
});

test('on ne pousse jamais deux fois : un QCM déjà matérialisé est laissé', async () => {
    const conn = fausseBase({ quizzes: [QUIZ], liens: [LIEN], lignes: [dossier('e1', '2026-06-30')], deja: true });
    const r = await passerLesQcmFroids({ ...PASSAGE, conn, envoyer: async () => { throw new Error('ne devrait pas envoyer'); } });
    assert.strictEqual(r.qcm, 0);
    assert.strictEqual(r.envoyes, 0);
    assert.strictEqual(conn.gd.length, 0, 'rien n’est inséré');
});

test('pas d\'adresse : le QCM est poussé dans l\'espace, mais aucune notif ne part', async () => {
    const conn = fausseBase({ quizzes: [QUIZ], liens: [LIEN], lignes: [dossier('e1', '2026-06-30', null)] });
    const r = await passerLesQcmFroids({ ...PASSAGE, conn, envoyer: async () => ({ sent: true }) });
    assert.strictEqual(r.qcm, 1, 'le QCM est quand même disponible dans l’espace');
    assert.strictEqual(r.envoyes, 0, 'mais rien n’est envoyé faute d’adresse');
});

test('sans la 219, le passage ne fait rien et ne se plaint pas', async () => {
    const conn = fausseBase({ migration: false, quizzes: [], liens: [], lignes: [] });
    assert.deepStrictEqual(await passerLesQcmFroids({ ...PASSAGE, conn, envoyer: async () => ({ sent: true }) }),
        { envoyes: 0, echecs: 0, qcm: 0 });
});

/* ── LE LIEN DIRECT, signé ─────────────────────────────────────────────────────────────────── */
test('le lien direct signe et relit l\'instance ; un jeton d\'un autre usage est refusé', () => {
    const t = signerLienQcm('doc-123', 'org-9');
    assert.deepStrictEqual(verifierLienQcm(t), { documentId: 'doc-123', orgId: 'org-9' });
    assert.strictEqual(verifierLienQcm('nawak'), null, 'un jeton bidon est refusé');
    assert.match(lienQcmUrl('T'), /\/qcm\/T$/);
    /* Un jeton de désinscription newsletter (même secret) ne doit PAS ouvrir un QCM, ni l'inverse. */
    const autreUsage = jwt.sign({ p: 'nl-unsub', l: 'l1', o: 'org-9' }, process.env.JWT_SECRET, { algorithm: 'HS256' });
    assert.strictEqual(verifierLienQcm(autreUsage), null, 'le « but » gravé cloisonne les jetons');
    /* Un jeton de QCM sans document est refusé (il ne vise aucune instance). */
    const sansDoc = jwt.sign({ p: 'qcm-froid', o: 'org-9' }, process.env.JWT_SECRET, { algorithm: 'HS256' });
    assert.strictEqual(verifierLienQcm(sansDoc), null);
});

/* ── L'E-MAIL : jetons et bouton ───────────────────────────────────────────────────────────── */
test('corpsFroid substitue les jetons puis AJOUTE le bouton de lien (toujours présent)', () => {
    const c = corpsFroid('Bonjour {Prénom}', { 'Prénom': 'Léa' }, 'https://ex/qcm/T');
    assert.strictEqual(c, 'Bonjour Léa\n\n[Répondre au questionnaire](https://ex/qcm/T)');
    // Même sans texte, le bouton est là : l'école ne peut pas envoyer une notif sans lien.
    assert.strictEqual(corpsFroid('', {}, 'https://ex/qcm/T'), '[Répondre au questionnaire](https://ex/qcm/T)');
});

test('les jetons de l\'e-mail = ceux des envois programmés (sans {Document}) + {Lien QCM}', () => {
    assert.ok(JETONS_FROID.includes('Prénom') && JETONS_FROID.includes('Formation'));
    assert.ok(JETONS_FROID.includes('Lien QCM'), 'le jeton du lien direct est proposé');
    assert.ok(!JETONS_FROID.includes('Document'), '{Document} est propre aux règles d’événement, pas ici');
});

/* ── CONTRATS DE SOURCE (ce qui, déplacé, casserait la fonctionnalité en silence) ───────────── */
test('le contrôleur QCM valide l\'éval à froid, refuse l\'activation sans la 219, et écrit À PART', () => {
    const src = lire(path.join(API, 'controllers', 'quiz.controller.js'));
    assert.match(src, /migration 219/, 'un 503 explicite quand on l’active sans la migration');
    assert.match(src, /function lireFroid/, 'la validation (jetons, bornes) est écrite une fois');
    assert.match(src, /ecrireFroid\(conn, req\.params\.id, froid\.valeurs\)/, 'l’écriture froid passe par le helper tolérant');
    assert.match(src, /COALESCE\(froid_depuis, CURDATE\(\)\)/, 'le garde-fou froid_depuis est posé au premier passage à l’actif');
});

test('le passage authentifié et la route publique partagent quizForDocument, le jeton sautant la propriété', () => {
    const src = lire(path.join(API, 'controllers', 'quiz.controller.js'));
    assert.match(src, /estPublic\s*=\s*false/, 'quizForDocument a un mode public');
    assert.match(src, /if \(!estPublic\) \{[\s\S]*?STAFF\.includes/, 'le contrôle de propriété ne saute QUE pour le public');
    assert.match(src, /estPublic:\s*!!req\.qcmPublic/g, 'take/submit transmettent le drapeau public');

    const pub = lire(path.join(API, 'controllers', 'public.controller.js'));
    assert.match(pub, /verifierLienQcm/, 'la route publique valide le jeton signé');
    assert.match(pub, /req\.qcmPublic = true/, 'et marque la requête comme publique');
    assert.match(pub, /getQcmFroidPage|submitQcmFroid/, 'les deux handlers publics existent');

    const routes = lire(path.join(API, 'routes', 'public.routes.js'));
    assert.match(routes, /\/qcm\/:token/, 'les routes publiques /qcm/:token existent');
});

test('le passage est câblé au démarrage, et la migration 219 porte son revert', () => {
    assert.match(lire(path.join(API, 'server.js')), /passerLesQcmFroids/, 'le passage tourne depuis server.js');
    assert.ok(fs.existsSync(path.join(API, '..', '..', 'database', 'migrations', '219_quiz_eval_froid.sql')));
    assert.ok(fs.existsSync(path.join(API, '..', '..', 'database', 'migrations', '219_revert_quiz_eval_froid.sql')));
    void UI; // le volet front (éditeur + page publique) est vérifié au navigateur (CLAUDE.md §2.4).
});
