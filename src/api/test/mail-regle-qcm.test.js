/**
 * JOINDRE UN QCM À UN ENVOI PROGRAMMÉ (migration 220) — la fonction « évaluation à froid », repliée
 * dans les règles d'envoi programmé plutôt que posée sur le QCM lui-même. Ces tests GÈLENT :
 *
 *   · le LIEN signé ouvre CE QCM et rien d'autre (un jeton d'un autre usage est refusé) ;
 *   · {Lien QCM} est un jeton de règle, et il est EXIGÉ dès qu'un QCM est joint — sinon l'e-mail
 *     partirait sans moyen de répondre ;
 *   · `materialiserQcm` est IDÉMPOTENT : la présence du QCM dans l'espace du dossier est l'anti-
 *     doublon, un second passage retombe sur le même document (donc le même lien) ;
 *   · le PASSAGE matérialise le QCM et pose son lien dans le mail — et reste TOLÉRANT : sans la 220,
 *     la règle part comme avant, sans QCM ni lien ;
 *   · un dossier DÉJÀ traité (mail_regle_envoi) ne reçoit ni mail ni QCM ;
 *   · les CONTRATS DE SOURCE : la route publique /qcm/:token, la bascule `estPublic` (le jeton tient
 *     lieu d'autorisation), le 503 « migration 220 » du contrôleur, et le sélecteur de l'écran.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'secret-de-test-mail-regle-qcm';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const API = path.join(__dirname, '..');
const UI = path.join(API, '..', 'app', 'ui');
const MIG = path.join(API, '..', '..', 'database', 'migrations');
const lire = (p) => fs.readFileSync(p, 'utf8');
const sansCommentaires = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, '');

const jwt = require('jsonwebtoken');
const { signerLienQcm, verifierLienQcm, lienQcmUrl, lienQcmMarkdown } = require('../lib/lienQcm.js');
const { materialiserQcm } = require('../lib/materialiserQcm.js');
const { lireRegle } = require('../lib/mailsProgrammes.js');
const { passerLesReglesMail, JETONS_REGLE } = require('../lib/passageMailsProgrammes.js');

/* ── LE LIEN SIGNÉ ─────────────────────────────────────────────────────────────────────────── */
test('le lien signé ouvre CE QCM — et un jeton d\'un autre usage est refusé', () => {
    const token = signerLienQcm('doc-42', 'org-1');
    assert.deepStrictEqual(verifierLienQcm(token), { documentId: 'doc-42', orgId: 'org-1' });
    assert.strictEqual(lienQcmUrl(token), `https://impastio.com/qcm/${token}`);
    /* {Lien QCM} rend un lien SOUS UN LIBELLÉ (Markdown), pas l'URL brute (un JWT de ~200 car.). */
    assert.strictEqual(lienQcmMarkdown('https://x/qcm/t'), '[Répondre au questionnaire](https://x/qcm/t)');

    /* Un jeton valide MAIS d'un autre « but » (session, désinscription…) ne doit PAS ouvrir le QCM :
       c'est le `p` gravé qui l'empêche. */
    const autre = jwt.sign({ p: 'session', d: 'doc-42', o: 'org-1' }, process.env.JWT_SECRET, { algorithm: 'HS256' });
    assert.strictEqual(verifierLienQcm(autre), null, 'un jeton d’un autre usage est refusé');
    assert.strictEqual(verifierLienQcm('nawak'), null);
    assert.strictEqual(verifierLienQcm(`${token}x`), null, 'un jeton trafiqué est refusé');
});

/* ── {Lien QCM} : jeton de règle, exigé quand un QCM est joint ──────────────────────────────── */
test('{Lien QCM} est un jeton de règle, et il est EXIGÉ dès qu\'un QCM est joint', () => {
    assert.ok(JETONS_REGLE.includes('Lien QCM'), '{Lien QCM} est proposé dans la palette des règles');

    const base = { nom: 'Froide', declencheur: 'fin_session', decalage: 6, unite: 'mois', objet: 'Avis ?', corps: 'Bonjour' };
    /* Sans QCM : rien n'oblige à poser {Lien QCM}. */
    assert.ok(lireRegle(base, { jetons: JETONS_REGLE }).valeurs);
    /* Avec un QCM mais SANS {Lien QCM} : refusé — l'e-mail partirait sans moyen de répondre. */
    assert.match(lireRegle({ ...base, quiz_id: 'q1' }, { jetons: JETONS_REGLE }).erreur || '', /\{Lien QCM\}/);
    /* Avec un QCM ET {Lien QCM} (dans le corps OU l'objet) : accepté, et quiz_id porté. */
    const v = lireRegle({ ...base, quiz_id: 'q1', corps: 'Répondez : {Lien QCM}' }, { jetons: JETONS_REGLE }).valeurs;
    assert.strictEqual(v.quiz_id, 'q1');
    assert.ok(lireRegle({ ...base, quiz_id: 'q1', objet: 'Avis ? {Lien QCM}' }, { jetons: JETONS_REGLE }).valeurs);
    /* Pas de QCM : quiz_id reste null. */
    assert.strictEqual(lireRegle(base, { jetons: JETONS_REGLE }).valeurs.quiz_id, null);
});

/* ── materialiserQcm (idempotence, QCM inconnu) ────────────────────────────────────────────── */
function connMat({ existe = null, quiz = { id: 'q1', title: 'Satisfaction' } }) {
    const generated = []; const docForm = [];
    return {
        generated, docForm,
        query: async (sql, params) => {
            if (/FROM generated_document gd JOIN document_formation df/.test(sql)) return [existe ? [existe] : []];
            if (/FROM quiz WHERE id/.test(sql)) return [quiz ? [quiz] : []];
            if (/INSERT INTO generated_document/.test(sql)) { generated.push(params); return [{}]; }
            if (/INSERT INTO document_formation/.test(sql)) { docForm.push(params); return [{}]; }
            return [[]];
        },
    };
}

test('materialiserQcm crée le document une fois, avec le bon dossier et le bon QCM', async () => {
    const conn = connMat({});
    const docId = await materialiserQcm(conn, { quizId: 'q1', enrollmentId: 'e1', learnerId: 'l1', orgId: 'o1' });
    assert.ok(docId, 'un document est créé');
    assert.strictEqual(conn.generated.length, 1);
    assert.strictEqual(conn.generated[0][1], 'o1', 'organisme');
    assert.strictEqual(conn.generated[0][2], 'l1', 'stagiaire');
    assert.strictEqual(conn.generated[0][3], 'q1', 'QCM');
    assert.strictEqual(conn.generated[0][4], 'Satisfaction', 'titre repris du QCM');
    assert.deepStrictEqual(conn.docForm[0], [docId, 'e1'], 'rattaché au dossier');
});

test('materialiserQcm est idempotent : déjà là → le même document, sans rien recréer', async () => {
    const conn = connMat({ existe: { id: 'doc-existant' } });
    const docId = await materialiserQcm(conn, { quizId: 'q1', enrollmentId: 'e1', learnerId: 'l1', orgId: 'o1' });
    assert.strictEqual(docId, 'doc-existant');
    assert.strictEqual(conn.generated.length, 0, 'aucun doublon');
});

test('materialiserQcm : QCM inconnu / d\'un autre organisme → rien', async () => {
    const conn = connMat({ quiz: null });
    assert.strictEqual(await materialiserQcm(conn, { quizId: 'q1', enrollmentId: 'e1', learnerId: 'l1', orgId: 'o1' }), null);
    assert.strictEqual(conn.generated.length, 0);
    /* Sans quiz_id ou sans dossier : rien non plus. */
    assert.strictEqual(await materialiserQcm(conn, { quizId: null, enrollmentId: 'e1', orgId: 'o1' }), null);
});

/* ── LE PASSAGE, sur une base et un SMTP factices ──────────────────────────────────────────── */
function fausseBaseQcm({ regles, lignes, deja = [], quizCol = true, quiz = { id: 'q1', title: 'Satisfaction' }, dejaMaterialise = false }) {
    const generated = []; const docForm = []; const traces = [];
    return {
        generated, docForm, traces,
        query: async (sql, params = []) => {
            if (/information_schema\.columns/.test(sql)) {
                // colonneExiste(table, colonne) : params = [table, colonne]. Seul quiz_id nous intéresse ;
                // learner_id (ciblage 196) reste absent pour garder la requête des règles simple.
                return params[1] === 'quiz_id' ? [quizCol ? [{ ok: 1 }] : []] : [[]];
            }
            if (/information_schema\.tables/.test(sql)) return [[]]; // pas de mail_regle_formation
            if (/FROM mail_regle WHERE actif = 1/.test(sql)) return [regles];
            if (/FROM enrollment e/.test(sql)) return [lignes];
            if (/FROM mail_regle_envoi WHERE regle_id/.test(sql)) return [deja.map((id) => ({ enrollment_id: id }))];
            if (/FROM generated_document gd JOIN document_formation df/.test(sql)) return [dejaMaterialise ? [{ id: 'doc-deja' }] : []];
            if (/FROM quiz WHERE id/.test(sql)) return [quiz ? [quiz] : []];
            if (/INSERT INTO generated_document/.test(sql)) { generated.push(params); return [{}]; }
            if (/INSERT INTO document_formation/.test(sql)) { docForm.push(params); return [{}]; }
            if (/^\s*INSERT IGNORE INTO mail_regle_envoi/.test(sql)) { traces.push(params); return [{}]; }
            return [[]];
        },
    };
}
const REGLE_QCM = {
    id: 'r1', organization_id: 'o1', nom: 'Éval à froid', declencheur: 'fin_session',
    sens: 'apres', decalage: 6, unite: 'mois', program_id: null, quiz_id: 'q1',
    objet: 'Votre avis, {Prénom} ?', corps: 'Bonjour {Prénom}, répondez ici : {Lien QCM}', depuis: '2026-01-01',
};
const dossier = (id, fin, email = 'c@exemple.fr') => ({
    enrollment_id: id, learner_id: 'l' + id, first_name: 'Camille', last_name: 'BERGER',
    email, formation: 'Pizzaiolo niveau 1', code: 'NIV1', debut: '2026-05-01', fin, inscrit_le: '2026-04-01',
});
const QUAND = new Date('2026-12-30T08:00:00Z'); // fin + 6 mois pour une session finie le 23/06/2026

test('une règle qui joint un QCM le matérialise et pose {Lien QCM} dans le mail', async () => {
    const envoyes = [];
    const conn = fausseBaseQcm({ regles: [REGLE_QCM], lignes: [dossier('e1', '2026-06-23')] });
    const r = await passerLesReglesMail({
        conn, orgName: 'École Pizza', zone: 'UTC', instant: QUAND,
        envoyer: async (m) => { envoyes.push(m); return { sent: true }; },
    });
    assert.strictEqual(r.envoyes, 1);
    // Le QCM est matérialisé dans l'espace du dossier, une fois.
    assert.strictEqual(conn.generated.length, 1);
    assert.strictEqual(conn.generated[0][3], 'q1', 'le bon QCM');
    assert.strictEqual(conn.generated[0][2], 'le1', 'le bon stagiaire');
    assert.deepStrictEqual(conn.docForm[0], [conn.generated[0][0], 'e1'], 'rattaché au dossier');
    // Le mail porte le lien signé, résolu depuis {Lien QCM} — sous un libellé, pas l'URL brute.
    assert.match(envoyes[0].corps, /\[Répondre au questionnaire\]\(https:\/\/impastio\.com\/qcm\//,
        'le lien est libellé « Répondre au questionnaire », pas une URL brute de ~200 caractères');
    const m = /(https:\/\/impastio\.com\/qcm\/[\w.-]+)/.exec(envoyes[0].corps);
    assert.ok(m, 'le corps contient le lien direct du QCM');
    // Et ce lien vise bien le document matérialisé.
    assert.deepStrictEqual(verifierLienQcm(m[1].split('/qcm/')[1]), { documentId: conn.generated[0][0], orgId: 'o1' });
});

test('déjà matérialisé → le mail pointe sur le MÊME document, sans doublon', async () => {
    const envoyes = [];
    const conn = fausseBaseQcm({ regles: [REGLE_QCM], lignes: [dossier('e1', '2026-06-23')], dejaMaterialise: true });
    const r = await passerLesReglesMail({
        conn, zone: 'UTC', instant: QUAND, envoyer: async (m) => { envoyes.push(m); return { sent: true }; },
    });
    assert.strictEqual(r.envoyes, 1);
    assert.strictEqual(conn.generated.length, 0, 'aucun second QCM');
    const token = /\/qcm\/([\w.-]+)/.exec(envoyes[0].corps)[1];
    assert.strictEqual(verifierLienQcm(token).documentId, 'doc-deja');
});

test('sans la 220, la règle part comme avant — sans QCM ni lien', async () => {
    const envoyes = [];
    const conn = fausseBaseQcm({ regles: [REGLE_QCM], lignes: [dossier('e1', '2026-06-23')], quizCol: false });
    const r = await passerLesReglesMail({
        conn, zone: 'UTC', instant: QUAND, envoyer: async (m) => { envoyes.push(m); return { sent: true }; },
    });
    assert.strictEqual(r.envoyes, 1, 'le mail part quand même');
    assert.strictEqual(conn.generated.length, 0, 'aucun QCM matérialisé sans la colonne');
    assert.ok(!/\/qcm\//.test(envoyes[0].corps), '{Lien QCM} sort vide');
    assert.match(envoyes[0].corps, /répondez ici : $/, 'le reste du message est intact');
});

test('un dossier déjà traité ne reçoit ni mail ni QCM', async () => {
    const conn = fausseBaseQcm({ regles: [REGLE_QCM], lignes: [dossier('e1', '2026-06-23')], deja: ['e1'] });
    const r = await passerLesReglesMail({
        conn, zone: 'UTC', instant: QUAND, envoyer: async () => { throw new Error('ne devrait pas envoyer'); },
    });
    assert.strictEqual(r.envoyes, 0);
    assert.strictEqual(conn.generated.length, 0, 'un dossier déjà traité n’est pas re-matérialisé');
});

/* ── CONTRATS DE SOURCE ─────────────────────────────────────────────────────────────────────── */
test('la 220 ajoute quiz_id à mail_regle, FK vers quiz, ON DELETE SET NULL', () => {
    const aller = lire(path.join(MIG, '220_mail_regle_quiz.sql'));
    assert.match(aller, /ADD COLUMN IF NOT EXISTS quiz_id/, 'colonne optionnelle, rejouable');
    assert.match(aller, /REFERENCES quiz \(id\) ON DELETE SET NULL/, 'supprimer un QCM n’efface pas la règle');
    assert.match(aller, /DROP FOREIGN KEY IF EXISTS fk_mail_regle_quiz/, 'idempotent (ADD CONSTRAINT ne l’est pas)');
    assert.ok(!/--/.test(aller), 'commentaires en blocs');
    assert.ok(!/\\/.test(aller), 'aucune barre oblique inverse');
    const revert = lire(path.join(MIG, '220_revert_mail_regle_quiz.sql'));
    assert.match(revert, /DROP COLUMN IF EXISTS quiz_id/);
});

test('la route publique /qcm/:token réutilise takeQuiz/submitQuiz, par un jeton (pas une session)', () => {
    const routes = sansCommentaires(lire(path.join(API, 'routes', 'public.routes.js')));
    assert.match(routes, /router\.get\('\/qcm\/:token', qcmLimiter, getQcmPublic\)/);
    assert.match(routes, /router\.post\('\/qcm\/:token', qcmLimiter, submitQcmPublic\)/);

    const ctrl = sansCommentaires(lire(path.join(API, 'controllers', 'public.controller.js')));
    assert.match(ctrl, /req\.qcmPublic = true/, 'le jeton tient lieu d’autorisation');
    assert.match(ctrl, /verifierLienQcm\(req\.params\.token\)/);
    assert.match(ctrl, /require\('\.\/quiz\.controller\.js'\)/, 'lazy-require : pas de cycle au chargement');

    const quiz = sansCommentaires(lire(path.join(API, 'controllers', 'quiz.controller.js')));
    assert.match(quiz, /estPublic: !!req\.qcmPublic/, 'la bascule publique passe par req.qcmPublic');
    assert.match(quiz, /if \(!estPublic\)/, 'public saute la PROPRIÉTÉ, jamais le cloisonnement par organisme');
});

test('le contrôleur écrit quiz_id À PART et répond 503 sans la 220', () => {
    const ctrl = sansCommentaires(lire(path.join(API, 'controllers', 'mailing.controller.js')));
    assert.match(ctrl, /MIGRATION_220/, 'un message dédié');
    assert.match(ctrl, /ecrireQuizRegle/, 'écriture à part (comme ecrireFormations)');
    assert.match(ctrl, /colonneExiste\(conn, 'mail_regle', 'quiz_id'\)/, 'tolérance : sonde la colonne');
    assert.match(ctrl, /quiz_dispo: aQuiz/, 'l’écran sait si la 220 est jouée');
});

test('l\'aperçu d\'une règle rend {Lien QCM} (un lien d\'exemple libellé), pas un blanc', () => {
    const ctrl = sansCommentaires(lire(path.join(API, 'controllers', 'mailing.controller.js')));
    /* Sans valeur d'exemple, {Lien QCM} sortait VIDE à l'aperçu (relevé le 2026-12-30) : l'école
       croyait le lien absent. L'aperçu lui donne donc un lien d'exemple libellé (constante partagée
       avec l'aperçu d'un envoi de groupe et la relecture d'un envoi). */
    assert.match(ctrl, /LIEN_QCM_EXEMPLE = lienQcmMarkdown\(lienQcmUrl\('apercu'\)\)/, 'un lien d’exemple libellé');
    assert.match(ctrl, /'Lien QCM': LIEN_QCM_EXEMPLE/, 'posé dans les valeurs de l’aperçu');
});

test('l\'écran propose de joindre un QCM, avec le jeton {Lien QCM}', () => {
    const page = sansCommentaires(lire(path.join(UI, 'pages', 'Mailing.jsx')));
    assert.match(page, /Joindre un QCM/, 'un sélecteur de QCM dans l’éditeur de règle');
    assert.match(page, /quiz_id: e\.target\.value \|\| null/, 'le choix est porté par quiz_id');
    assert.match(page, /\{Lien QCM\}/, 'et le jeton est nommé à l’école');
});

test('le passage dédié à froid a disparu : la fonction vit dans les mails programmés', () => {
    assert.ok(!fs.existsSync(path.join(API, 'lib', 'passageQcmFroid.js')), 'plus de passage dédié');
    const srv = sansCommentaires(lire(path.join(API, 'server.js')));
    assert.ok(!/passerLesQcmFroids/.test(srv), 'plus de câblage « à froid » dans server.js');
});
