/**
 * MATÉRIALISER UN QCM DANS L'ESPACE D'UN DOSSIER — le geste partagé (migration 220).
 *
 * Quand une règle d'envoi programmé joint un QCM, le passage doit faire apparaître ce QCM dans
 * l'espace du stagiaire, EXACTEMENT comme `releaseAutoQuizzes` le fait pendant le stage : un
 * `generated_document` de type QCM (statut ENVOYE) relié au dossier par `document_formation`. On
 * extrait ce geste ici pour qu'il soit écrit une seule fois.
 *
 * IDEMPOTENT, ET C'EST L'ANTI-DOUBLON. Un QCM déjà matérialisé pour ce dossier n'est pas recréé :
 * la présence du document fait foi (comme `releaseAutoQuizzes`). Un second passage, ou l'ajout d'un
 * e-mail après coup, retombe sur le MÊME document — donc sur le même lien de réponse.
 *
 * Rend l'`id` du document (existant ou neuf), ou `null` si le QCM n'existe pas / n'est pas de cet
 * organisme / est inactif : on ne pousse alors rien, et l'appelant laisse le jeton {Lien QCM} vide.
 */
const crypto = require('crypto');

async function materialiserQcm(conn, { quizId, enrollmentId, learnerId, orgId }) {
    if (!quizId || !enrollmentId) return null;
    /* Déjà là ? La présence du QCM pour ce dossier est l'anti-doublon — pas de table de trace. */
    const [[ex]] = await conn.query(
        `SELECT gd.id FROM generated_document gd JOIN document_formation df ON df.document_id = gd.id
          WHERE gd.quiz_id = ? AND df.enrollment_id = ? LIMIT 1`,
        [quizId, enrollmentId]);
    if (ex) return ex.id;
    /* Le QCM doit exister, appartenir à l'organisme et être actif : sinon on ne pousse rien (une
       règle peut citer un QCM supprimé — la FK le met à NULL, mais la prudence ne coûte rien). */
    const [[q]] = await conn.query(
        'SELECT id, title FROM quiz WHERE id = ? AND organization_id = ? AND active = 1',
        [quizId, orgId]);
    if (!q) return null;
    const docId = crypto.randomUUID();
    await conn.query(
        `INSERT INTO generated_document (id, organization_id, learner_id, type, quiz_id, title, status, sent_at)
         VALUES (?, ?, ?, 'QCM', ?, ?, 'ENVOYE', NOW())`,
        [docId, orgId, learnerId, quizId, q.title]);
    await conn.query('INSERT INTO document_formation (document_id, enrollment_id) VALUES (?, ?)',
        [docId, enrollmentId]);
    return docId;
}

module.exports = { materialiserQcm };
