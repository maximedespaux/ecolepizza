/**
 * LE PASSAGE DES ÉVALUATIONS À FROID — pousser un QCM, et le notifier, quelques mois après la fin
 * de la formation (migration 219).
 *
 * ─────────────────────────────────────────────────────────────────────────────────────────────
 * CE QU'IL FAIT. Pour chaque QCM qui porte un réglage d'éval à froid (`froid_decalage`/`froid_unite`
 * non nuls), et pour chacune de ses formations : les dossiers dont la date cible — la FIN de la
 * session décalée (ex. + 6 mois) — est échue reçoivent le QCM dans leur espace (le MÊME
 * `generated_document` de type QCM que `releaseAutoQuizzes` crée pendant le stage) ET un e-mail de
 * notification portant un LIEN DIRECT, signé, qui ouvre le questionnaire sans connexion (lib/lienQcm.js).
 *
 * TOUT EST RÉUTILISÉ. Le calcul de date (`dateCible`, éprouvé sans base, mois civils et années
 * bissextiles compris), les jetons de l'e-mail (`valeursRegle`) et l'envoyeur de marque
 * (`construireEnvoyeur`, injecté) viennent des envois programmés (179). Rien de neuf côté timing.
 *
 * ON N'ENVOIE JAMAIS DEUX FOIS, SANS TABLE DE TRACE. L'anti-doublon est l'EXISTENCE du QCM dans
 * l'espace du stagiaire : une fois le `generated_document` créé, le passage suivant le voit et
 * passe. Conséquence assumée : si l'e-mail échoue, le QCM reste accessible dans l'espace mais la
 * notif n'est pas relancée (on la journalise). Mieux vaut un QCM disponible sans notif qu'une notif
 * répétée toutes les demi-heures.
 *
 * LE GARDE-FOU `froid_depuis`. Posé le jour où l'école active l'éval à froid, il borne le passage
 * aux dossiers dont la date cible lui est POSTÉRIEURE — sinon activer « 6 mois après la fin »
 * arroserait d'un coup tous les anciens stagiaires finis depuis plus de six mois. Même rôle que le
 * `depuis` des envois programmés.
 *
 * SANS LA 219, LE PASSAGE NE FAIT RIEN et ne se plaint pas : la colonne manque, on s'arrête. Même
 * tolérance que partout — le code marche avant comme après la migration.
 */
const crypto = require('crypto');
const { FUSEAU } = require('./fuseau.js');
const { dateCible, valeursRegle, MAX_PAR_PASSAGE } = require('./mailsProgrammes.js');
const { aujourdhuiA } = require('./passageMailsProgrammes.js');
const { rendre } = require('./mailsPersonnalises.js');
const { formationsDesQcm } = require('./qcmFormations.js');
const { colonneExiste } = require('./colonnes.js');
const { signerLienQcm, lienQcmUrl } = require('./lienQcm.js');

/* LES JETONS d'un e-mail d'éval à froid = ceux des envois programmés (sauf {Document}, propre aux
   règles d'événement), PLUS {Lien QCM} — le lien direct vers le questionnaire. L'éditeur propose
   cette liste, le passage la remplit, et le contrôleur refuse un jeton hors de là. */
const JETONS_FROID = [...Object.keys(valeursRegle()).filter((j) => j !== 'Document'), 'Lien QCM'];

/* Le corps complet de l'e-mail : la prose de l'école (jetons substitués), puis un bouton « Répondre
   au questionnaire ». Le bouton est AJOUTÉ APRÈS la substitution (comme le pied de la newsletter) :
   le Markdown `[texte](url)` ne doit pas être réécrit par `rendre`, il est rendu par `texteEnHtml`.
   Ainsi le lien est toujours présent même si l'école a oublié le jeton {Lien QCM} dans son texte. */
function corpsFroid(corps, valeurs, url) {
    const base = rendre(String(corps || '').trim(), valeurs);
    const cta = `[Répondre au questionnaire](${url})`;
    return (base ? `${base}\n\n` : '') + cta;
}

/**
 * Un passage. `envoyer` est injecté — en production `construireEnvoyeur()`, en test un double, pour
 * que l'épreuve n'ouvre ni SMTP. Renvoie `{ envoyes, echecs, qcm }` : e-mails partis / ratés, et QCM
 * matérialisés (un QCM peut être poussé sans notif quand le stagiaire n'a pas d'adresse).
 */
async function passerLesQcmFroids({ conn, envoyer, orgName, zone = FUSEAU, instant = new Date() }) {
    const aujourdhui = aujourdhuiA(zone, instant);
    /* Tolérance : sans la colonne (219 non jouée), on ne lit rien et on sort — pas d'éval à froid. */
    if (!(await colonneExiste(conn, 'quiz', 'froid_decalage'))) return { envoyes: 0, echecs: 0, qcm: 0 };
    const [quizzes] = await conn.query(
        `SELECT id, organization_id, title, froid_decalage, froid_unite, froid_objet, froid_corps,
                DATE_FORMAT(froid_depuis, '%Y-%m-%d') AS froid_depuis
           FROM quiz
          WHERE active = 1 AND froid_decalage IS NOT NULL AND froid_decalage > 0`);
    if (!quizzes.length) return { envoyes: 0, echecs: 0, qcm: 0 };

    let envoyes = 0;
    let echecs = 0;
    let qcm = 0;
    /* Groupé par organisme : `formationsDesQcm` lit le rattachement d'un organisme à la fois, et le
       filtre cloisonne (on ne pousse jamais le QCM d'un organisme aux stagiaires d'un autre). */
    const orgs = [...new Set(quizzes.map((q) => q.organization_id))];
    for (const orgId of orgs) {
        const qsOrg = quizzes.filter((q) => q.organization_id === orgId);
        const liensDe = await formationsDesQcm(conn, orgId, qsOrg.map((q) => q.id));
        for (const q of qsOrg) {
            const liens = liensDe.get(q.id) || [];
            if (!liens.length) continue; // QCM rattaché à aucune formation : rien à viser
            const programIds = [...new Set(liens.map((l) => l.program_id))];
            const [lignes] = await conn.query(
                `SELECT e.id AS enrollment_id, l.id AS learner_id, l.first_name, l.last_name, l.email, l.civility,
                        p.title AS formation, p.code AS code,
                        DATE_FORMAT(s.start_date, '%Y-%m-%d') AS debut,
                        DATE_FORMAT(s.end_date, '%Y-%m-%d') AS fin
                   FROM enrollment e
                   JOIN learner l ON l.id = e.learner_id
                   JOIN training_session s ON s.id = e.session_id
                   LEFT JOIN training_program p ON p.id = s.program_id
                  WHERE e.organization_id = ? AND s.program_id IN (?) AND s.end_date IS NOT NULL`,
                [orgId, programIds]);
            for (const ligne of lignes) {
                if (envoyes + echecs >= MAX_PAR_PASSAGE) break;
                const cible = dateCible({ depart: ligne.fin, sens: 'apres', decalage: q.froid_decalage, unite: q.froid_unite || 'mois' });
                /* La double borne, comme pour les mails : échue (cible ≤ aujourd'hui) ET postérieure à
                   l'activation (cible ≥ froid_depuis) — on n'arrose pas le passé. */
                if (!cible || cible > aujourdhui) continue;
                if (q.froid_depuis && cible < q.froid_depuis) continue;
                /* ANTI-DOUBLON = l'existence du QCM dans l'espace de ce dossier. Même garde que
                   `releaseAutoQuizzes` : un QCM déjà matérialisé ne l'est pas deux fois. */
                const [[ex]] = await conn.query(
                    `SELECT gd.id FROM generated_document gd JOIN document_formation df ON df.document_id = gd.id
                      WHERE gd.quiz_id = ? AND df.enrollment_id = ? LIMIT 1`,
                    [q.id, ligne.enrollment_id]);
                if (ex) continue;
                /* Matérialiser : le MÊME document que pendant le stage (type QCM, statut ENVOYE). */
                const docId = crypto.randomUUID();
                await conn.query(
                    `INSERT INTO generated_document (id, organization_id, learner_id, type, quiz_id, title, status, sent_at)
                     VALUES (?, ?, ?, 'QCM', ?, ?, 'ENVOYE', NOW())`,
                    [docId, orgId, ligne.learner_id, q.id, q.title]);
                await conn.query('INSERT INTO document_formation (document_id, enrollment_id) VALUES (?, ?)', [docId, ligne.enrollment_id]);
                qcm += 1;
                /* PAS D'ADRESSE, PAS DE NOTIF — mais le QCM est déjà dans l'espace : on ne le recrée
                   pas, et il n'y a rien à rattraper (la notif n'est pas un envoi programmé de date). */
                if (!ligne.email) continue;
                const url = lienQcmUrl(signerLienQcm(docId, orgId));
                const valeurs = { ...valeursRegle(ligne, orgName), 'Lien QCM': url };
                const objet = rendre(q.froid_objet || 'Votre avis sur la formation suivie', valeurs);
                const r = await envoyer({ to: ligne.email, objet, corps: corpsFroid(q.froid_corps, valeurs, url), orgId });
                if (r && r.sent === false) echecs += 1; else envoyes += 1;
            }
        }
    }
    return { envoyes, echecs, qcm };
}

module.exports = { passerLesQcmFroids, corpsFroid, JETONS_FROID };
