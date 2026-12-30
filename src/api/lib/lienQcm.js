/**
 * LE LIEN DIRECT D'UN QCM — ouvrir un QCM sans connexion, depuis l'e-mail d'un envoi programmé
 * (migration 220 ; typiquement une évaluation à froid « six mois après la fin », mais n'importe quelle
 * règle peut joindre un QCM).
 *
 * POURQUOI. Un QCM poussé des mois après la formation trouve un stagiaire qui, à cette distance, a
 * souvent oublié ses identifiants. Lui demander de se connecter, c'est perdre la réponse. Le lien
 * de l'e-mail porte donc un JETON SIGNÉ (JWT, rien à stocker — même modèle que la désinscription
 * newsletter et la signature à distance du PV de jury) qui vise UNE instance précise : le
 * `generated_document` de type QCM matérialisé pour CE stagiaire. L'identité voyage ainsi avec le
 * lien — la réponse est rattachée au bon dossier (donc au bon stagiaire et à la bonne formation),
 * sans qu'il ait à s'authentifier.
 *
 * CE QUE LE JETON AUTORISE, ET RIEN DE PLUS. Le `but` gravé (`p`) empêche un jeton de session ou de
 * désinscription de servir ici, et l'inverse. Il ne permet QUE de passer ce QCM précis.
 *
 * IL EXPIRE, lui — à la différence du lien de désinscription (qui doit toujours marcher). Le jeton
 * EST le sésame : on ne le laisse pas valable à vie. Six mois de fenêtre de réponse (`VALIDITE`)
 * couvrent largement une relance.
 */

const jwt = require('jsonwebtoken');
const { appUrl } = require('./mailer.js');

/* Le « but » gravé dans le jeton : voir l'en-tête. Refusé si le `p` d'un jeton n'est pas celui-ci. */
const BUT_QCM = 'qcm-mail';
/* La fenêtre de réponse. Assez large pour une relance, pas éternelle (le jeton est le sésame). */
const VALIDITE = '180d';

function secret() {
    const s = process.env.JWT_SECRET;
    if (!s) throw new Error('JWT_SECRET manquant : lien de QCM non signable.');
    return s;
}

/** Le jeton d'accès direct à l'instance de QCM `documentId` du stagiaire (HS256, 180 jours). */
function signerLienQcm(documentId, orgId) {
    return jwt.sign({ p: BUT_QCM, d: documentId, o: orgId }, secret(), { algorithm: 'HS256', expiresIn: VALIDITE });
}

/** Rend `{ documentId, orgId }` si le jeton est valide et destiné à un QCM, sinon `null`. */
function verifierLienQcm(token) {
    try {
        const v = jwt.verify(String(token || ''), secret(), { algorithms: ['HS256'] });
        if (!v || v.p !== BUT_QCM || !v.d || !v.o) return null;
        return { documentId: v.d, orgId: v.o };
    } catch {
        return null;
    }
}

/** L'URL complète du lien direct, telle qu'elle part dans l'e-mail (page front `/qcm/:token`). */
function lienQcmUrl(token) {
    return `${appUrl()}/qcm/${token}`;
}

/* LE JETON {Lien QCM} REND UN LIEN SOUS UN LIBELLÉ, pas l'URL brute : l'adresse porte un JWT de ~200
   caractères, illisible et moche collé dans un message. On le rend donc en lien Markdown
   `[libellé](url)`, que `texteEnHtml` (mailsPersonnalises.js) transforme en `<a>` cliquable, au rendu
   réel comme à l'aperçu — même libellé des deux côtés. */
const LIBELLE_LIEN_QCM = 'Répondre au questionnaire';
function lienQcmMarkdown(url) {
    return `[${LIBELLE_LIEN_QCM}](${url})`;
}

module.exports = { signerLienQcm, verifierLienQcm, lienQcmUrl, lienQcmMarkdown, LIBELLE_LIEN_QCM, BUT_QCM, VALIDITE };
