/**
 * « ÉCRIRE À UN GROUPE » : JOINDRE UN QCM, ET SUPPRIMER UN ENVOI DÉJÀ PARTI (demandé le 2026-12-30).
 *
 * Deux ajouts à l'envoi de groupe (migration 178) :
 *   · ON PEUT JOINDRE UN QCM, comme à une règle programmée (220) : il se matérialise dans l'espace
 *     de CHAQUE stagiaire (réutilise `generated_document`/`document_formation`, SANS migration) et
 *     {Lien QCM} porte son lien de réponse. Un envoi reste PAR PERSONNE, mais un QCM se pose dans un
 *     DOSSIER — d'où `dossiersParStagiaire`, qui choisit le dossier de la session/formation visée,
 *     sinon le plus récent. Représentant et stagiaire sans dossier : pas de lien.
 *   · ON PEUT SUPPRIMER une ligne de l'historique : l'e-mail est parti, on n'efface que la trace
 *     (aucun anti-doublon derrière `mail_envoi` ; les règles ont `mail_regle_envoi`).
 *
 * `dossiersParStagiaire` se teste à l'exécution (conn simulé, comme `resoudreCibles`) ; le reste par
 * CONTRAT DE SOURCE — `envoyerGroupe`/`getEnvois`/`supprimerEnvoi` passent par `db` directement.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const API = path.join(__dirname, '..');
const UI = path.join(API, '..', 'app', 'ui');
const lire = (p) => fs.readFileSync(p, 'utf8');
const sansCommentaires = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

const ctrl = require('../controllers/mailing.controller.js');
const CTRL = sansCommentaires(lire(path.join(API, 'controllers', 'mailing.controller.js')));
const ROUTES = lire(path.join(API, 'routes', 'mailing.routes.js'));
const CLIENT = lire(path.join(UI, 'api', 'apiClient.js'));
const MAILING = sansCommentaires(lire(path.join(UI, 'pages', 'Mailing.jsx')));

/* Le corps d'une fonction du contrôleur, pour viser l'assertion sur ELLE et pas sur une voisine. */
function corpsFonction(src, nom) {
    const i = src.indexOf(`const ${nom} =`);
    assert.ok(i >= 0, `fonction ${nom} introuvable`);
    const j = src.indexOf('\nconst ', i + 1);
    return src.slice(i, j === -1 ? undefined : j);
}
function connAvec(rows) {
    const calls = [];
    return { calls, query: async (sql, params) => { calls.push({ sql, params }); return [rows]; } };
}

/* ── dossiersParStagiaire : le choix du dossier où poser le QCM ─────────────────────────────── */

test('dossiersParStagiaire : le dossier le PLUS RÉCENT par stagiaire, borné à l\'organisme', async () => {
    /* Rows déjà triés (start_date DESC dans la requête) : le 1er vu par stagiaire gagne. */
    const rows = [
        { learner_id: 'l1', enrollment_id: 'e1-recent' },
        { learner_id: 'l1', enrollment_id: 'e1-ancien' },
        { learner_id: 'l2', enrollment_id: 'e2' },
    ];
    const conn = connAvec(rows);
    const m = await ctrl.dossiersParStagiaire(conn, 'org1', ['l1', 'l2'], {});
    assert.strictEqual(m.get('l1'), 'e1-recent', 'le plus récent l\'emporte');
    assert.strictEqual(m.get('l2'), 'e2');
    assert.match(conn.calls[0].sql, /e\.organization_id = \?/, 'borné à l\'organisme');
    assert.ok(!/session_id = \?/.test(conn.calls[0].sql), 'aucun filtre de session en mode générique');
    assert.deepStrictEqual(conn.calls[0].params, ['org1', ['l1', 'l2']]);
});

test('dossiersParStagiaire : un envoi ciblé SESSION vise le dossier de CETTE session', async () => {
    const conn = connAvec([{ learner_id: 'l1', enrollment_id: 'e1' }]);
    await ctrl.dossiersParStagiaire(conn, 'o', ['l1'], { sessionId: 's9' });
    assert.match(conn.calls[0].sql, /e\.session_id = \?/);
    assert.deepStrictEqual(conn.calls[0].params, ['o', ['l1'], 's9']);
});

test('dossiersParStagiaire : un envoi ciblé FORMATION vise un dossier de CETTE formation', async () => {
    const conn = connAvec([{ learner_id: 'l1', enrollment_id: 'e1' }]);
    await ctrl.dossiersParStagiaire(conn, 'o', ['l1'], { programId: 'p3' });
    assert.match(conn.calls[0].sql, /s\.program_id = \?/);
    assert.deepStrictEqual(conn.calls[0].params, ['o', ['l1'], 'p3']);
});

test('dossiersParStagiaire : aucune personne → aucune requête', async () => {
    const conn = connAvec([]);
    const m = await ctrl.dossiersParStagiaire(conn, 'o', [], {});
    assert.strictEqual(m.size, 0);
    assert.strictEqual(conn.calls.length, 0, 'on n\'interroge pas la base pour une liste vide');
});

/* ── {Lien QCM} fait partie des jetons d'un envoi de groupe ──────────────────────────────────── */

test('{Lien QCM} est un jeton connu de l\'envoi de groupe (sinon il serait refusé)', () => {
    assert.ok(ctrl.JETONS_ENVOI.includes('Lien QCM'), 'JETONS_ENVOI porte {Lien QCM}');
    assert.ok(!ctrl.JETONS_GROUPE.includes('Lien QCM'), 'mais pas JETONS_GROUPE (les 4 d\'identité restent purs)');
});

/* ── envoyerGroupe : joindre un QCM ──────────────────────────────────────────────────────────── */

test('un QCM joint EXIGE {Lien QCM} — sinon personne ne peut répondre', () => {
    const f = corpsFonction(CTRL, 'envoyerGroupe');
    assert.match(f, /const quizId = b\.quiz_id \? String\(b\.quiz_id\) : null/, 'on lit le QCM joint');
    assert.match(f, /if \(quizId && !\/\\\{\\s\*Lien QCM\\s\*\\\}\/\.test[\s\S]*?status\(422\)/,
        '{Lien QCM} est exigé dès qu\'un QCM est joint');
});

test('le QCM joint est VÉRIFIÉ (organisme, actif) avant l\'envoi', () => {
    const f = corpsFonction(CTRL, 'envoyerGroupe');
    assert.match(f, /SELECT id FROM quiz WHERE id = \? AND organization_id = \? AND active = 1/,
        'le QCM doit être de l\'organisme et actif');
    assert.match(f, /QCM introuvable/, 'sinon 422, pas un lien vide chez tout le monde');
});

test('le QCM se matérialise PAR STAGIAIRE, et son lien entre dans {Lien QCM}', () => {
    const f = corpsFonction(CTRL, 'envoyerGroupe');
    // Un dossier par stagiaire, selon la cible (session/formation) sinon le plus récent.
    assert.match(f, /dossiersParStagiaire\(conn, orgId, idsStag, scope\)/);
    assert.match(f, /b\.type === 'session' \? \{ sessionId: b\.id \}/);
    assert.match(f, /b\.type === 'formation' \? \{ programId: b\.id \}/);
    // Matérialisation réservée aux stagiaires (un représentant n'a pas d'espace de formation).
    assert.match(f, /if \(quizId && \(l\.kind \|\| 'stagiaire'\) === 'stagiaire'\)/,
        'un représentant ne reçoit pas de QCM');
    assert.match(f, /materialiserQcm\(conn, \{ quizId, enrollmentId: enrId, learnerId: l\.id, orgId \}\)/);
    assert.match(f, /lienQcm = lienQcmMarkdown\(lienQcmUrl\(signerLienQcm\(docId, orgId\)\)\)/,
        'le lien est libellé (comme une règle), pas une URL brute');
    assert.match(f, /'Lien QCM': lienQcm/, 'injecté dans les valeurs du message de CHAQUE stagiaire');
});

test('la réponse dit combien de QCM posés, et combien de destinataires sans dossier', () => {
    const f = corpsFonction(CTRL, 'envoyerGroupe');
    assert.match(f, /qcm_poses: qcmPoses, qcm_sans_dossier: qcmSansDossier/);
});

test('getEnvois sert AUSSI la liste des QCM à joindre (sans migration en jeu)', () => {
    const f = corpsFonction(CTRL, 'getEnvois');
    assert.match(f, /SELECT id, title FROM quiz WHERE organization_id = \? AND active = 1/);
    assert.match(f, /res\.json\(\{ data: rows, quizzes \}\)/);
});

/* ── supprimer un envoi déjà parti ───────────────────────────────────────────────────────────── */

test('supprimerEnvoi : efface la seule TRACE, bornée à l\'organisme, journalisée', () => {
    const f = corpsFonction(CTRL, 'supprimerEnvoi');
    assert.match(f, /DELETE FROM mail_envoi WHERE id = \? AND organization_id = \?/,
        'jamais par le seul identifiant');
    assert.match(f, /status\(404\)[\s\S]*Envoi introuvable/, 'un id inconnu (ou d\'une autre école) → 404');
    assert.match(f, /logAudit\(req, 'mail\.envoi\.suppression', 'MailEnvoi', req\.params\.id\)/,
        'la suppression laisse une trace au journal');
});

test('la route DELETE /envois/:id existe et reste réservée à l\'administration', () => {
    assert.match(ROUTES, /router\.delete\('\/envois\/:id', authorizeRoles\(\.\.\.ADMIN_ROLES\), supprimerEnvoi\)/);
    assert.match(ROUTES, /getEnvois, getEnvoi, supprimerEnvoi\b/, 'supprimerEnvoi est importé');
});

test('le client appelle DELETE /mailing/envois/:id', () => {
    assert.match(CLIENT, /export function supprimerEnvoiMail\(id\)\s*\{\s*return request\(`\/mailing\/envois\/\$\{id\}`, \{ method: "DELETE" \}\)/);
});

/* ── l'écran « Écrire à un groupe » ──────────────────────────────────────────────────────────── */

test('l\'écran propose de joindre un QCM, et exige {Lien QCM}', () => {
    assert.match(MAILING, /Joindre un QCM/, 'un sélecteur de QCM dans le composeur de groupe');
    assert.match(MAILING, /quizzes\.map\(\(q\) => <option key=\{q\.id\} value=\{q\.id\}>\{q\.title\}<\/option>\)/);
    // {Lien QCM} rejoint la barre d'insertion quand un QCM est joint.
    assert.match(MAILING, /jetons=\{quizId \? \["Civilité", "Prénom", "Nom", "Organisme", "Lien QCM"\]/);
    // L'envoi est bloqué tant que {Lien QCM} manque.
    assert.match(MAILING, /const lienQcmManque = !!quizId && !\/\\\{Lien QCM\\\}\/\.test\(corps\)/);
    assert.match(MAILING, /quiz_id: quizId \|\| null/, 'le QCM part dans la charge utile de l\'envoi');
});

test('l\'écran montre un bouton pour retirer un envoi de l\'historique, avec confirmation', () => {
    assert.match(MAILING, /className="mail-journal-suppr"[\s\S]*onClick=\{\(\) => retirerEnvoi\(e\)\}/,
        'chaque ligne a un bouton de suppression');
    assert.match(MAILING, /async function retirerEnvoi\(e\)[\s\S]*window\.confirm/,
        'la suppression demande confirmation');
    assert.match(MAILING, /supprimerEnvoiMail\(e\.id\)/, 'et appelle le serveur');
});
