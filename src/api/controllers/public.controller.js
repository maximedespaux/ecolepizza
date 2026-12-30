// Endpoints PUBLICS (sans authentification) : signature d'un document via un lien
// partageable (le représentant d'une entreprise signe sans compte), et — même idée — la
// signature à distance du procès-verbal de jury par ses membres et ses candidats.
const crypto = require('crypto');
const db = require('../config/database.js');
const { renderDocumentHtml, applySlotSignature, applyLearnerSignature, clientIp, consentementsManquants, questionsEnClair, zonesManquantesDuDocument } = require('./document.controller.js');
const { notify } = require('./notification.controller.js');
const { publish } = require('../lib/events.js');
const { libellesEnClair } = require('../lib/zonesARemplir.js');
const { estSignatureValide } = require('../lib/signatures.js');
const { verifierLienDesinscription } = require('../lib/newsletter.js');
const { verifierLienQcm } = require('../lib/lienQcm.js');
const { enregistrerNewsletter, estInscritNewsletter } = require('../lib/consentements.js');
const { verifierLienPv } = require('../lib/signaturePv.js');
const { tableExiste } = require('../lib/colonnes.js');
const { commissionDeLaSession, contextePv, nomDuSignataire, dejaSignePv, recordSignaturePv } = require('./examen.controller.js');
const { getTemplateContent } = require('./template.controller.js');
const { avecPapierEnTete, renderTemplateHtml } = require('../lib/htmlfill.js');

/* Le document attend une réponse que seul le stagiaire peut donner, depuis son espace. */
const messageAttente = (manquants) => (manquants.length > 1
    ? `Ce document imprime les réponses du stagiaire à ${questionsEnClair(manquants)}, qu'il n'a pas encore données. `
    : `Ce document imprime la réponse du stagiaire à ${questionsEnClair(manquants)}, qu'il n'a pas encore donnée. `)
    + 'Il répond depuis son espace\u00a0: le document pourra ensuite être signé.';
/* Le document porte des zones que le stagiaire n'a pas encore remplies (lib/zonesARemplir.js). */
const messageZones = (zones) => `Ce document attend encore ${zones.length > 1 ? 'les informations' : 'l\'information'} du stagiaire\u00a0: ${libellesEnClair(zones)}. `
    + 'Il les remplit depuis son espace (ou l\'école pour lui)\u00a0: le document pourra ensuite être signé.';

async function loadLink(conn, token) {
    /* L'EXPIRATION EST TRANCHÉE PAR LA BASE, pas par une Date reconstruite en JS. Le pilote
       construit un objet Date dans le fuseau du PROCESSUS, alors que MariaDB a rendu la valeur
       dans celui de la SESSION : sur le VPS (processus en UTC, session en Europe/Paris) un lien
       survivait DEUX HEURES à son échéance. Le même écart avait rendu « Session expirée » tout
       jeton fraîchement émis, côté authentification. Comparer deux instants dans la base
       supprime l'interprétation — et le changement d'heure avec. */
    const [[link]] = await conn.query(
        `SELECT *, (expires_at IS NOT NULL AND expires_at < NOW()) AS expire
           FROM document_sign_link WHERE token = ?`, [token]);
    return link || null;
}

/**
 * LE CACHET ENREGISTRÉ DE L'ENTREPRISE DU DOCUMENT (nom + image), pour signer en un clic.
 *
 * Deux origines, exactement comme `companySignsDoc` / `docSignedByCompany` : un document de GROUPE
 * porte `company_id` ; une CONVENTION de stagiaire tient son entreprise du DOSSIER
 * (`enrollment.company_id` via `document_formation`), jamais de la fiche du stagiaire — celle-ci
 * garde à vie le premier employeur, or une personne peut s'inscrire seule ensuite. `company.stamp`
 * est l'image rangée en texte (migration 085) ; absente, on rend `null` sans casser.
 */
async function cachetDuDocument(conn, doc) {
    try {
        let rows = [];
        if (doc.company_id) {
            [rows] = await conn.query('SELECT name, stamp FROM company WHERE id = ?', [doc.company_id]);
        } else if (doc.learner_id) {
            [rows] = await conn.query(
                `SELECT c.name, c.stamp FROM document_formation df
                 JOIN enrollment e ON e.id = df.enrollment_id
                 JOIN company c ON c.id = e.company_id
                 WHERE df.document_id = ? LIMIT 1`, [doc.id]);
        }
        return rows[0] || null;
    } catch (e) {
        if (e && (e.code === 'ER_BAD_FIELD_ERROR' || e.code === 'ER_NO_SUCH_TABLE')) return null; // colonne stamp / table absente
        throw e;
    }
}

/** GET /api/public/sign/:token — infos + aperçu du document à signer. */
const getSignPage = async (req, res) => {
    try {
        const conn = db.promise();
        const link = await loadLink(conn, req.params.token);
        if (!link) return res.status(404).json({ message: 'Lien invalide.' });
        if (link.expire) return res.status(410).json({ message: 'Ce lien a expiré.' });
        const [[doc]] = await conn.query('SELECT * FROM generated_document WHERE id = ?', [link.document_id]);
        if (!doc) return res.status(404).json({ message: 'Document introuvable.' });
        let company = null;
        if (doc.company_id) { const [[c]] = await conn.query('SELECT name FROM company WHERE id = ?', [doc.company_id]); company = c ? c.name : null; }
        /* SIGNER AVEC LE CACHET ENREGISTRÉ, EN UN CLIC. Réservé au cadre du représentant. On ne
           renvoie PAS l'image — seulement sa disponibilité : le serveur la relit lui-même à la
           signature (rien de la donnée de l'entreprise ne transite par cette page publique). Au
           passage, pour une convention (sans `company_id`), le nom d'entreprise du DOSSIER renseigne
           l'en-tête, que `doc.company_id` seul laissait vide. */
        let cachetDisponible = false;
        if (link.slot === 'representant') {
            const cachet = await cachetDuDocument(conn, doc);
            if (cachet) {
                if (!company) company = cachet.name || null;
                cachetDisponible = !!(cachet.stamp && estSignatureValide(cachet.stamp));
            }
        }
        let html = null;
        try { html = await renderDocumentHtml(conn, doc.organization_id, doc); } catch (e) { console.error('Aperçu lien signature :', e.message); }
        const already = doc.status === 'SIGNE' || !!link.used_at;
        /* LE REPRÉSENTANT NE RÉPOND PAS À LA PLACE DU STAGIAIRE. Une autorisation de photos ou de
           transmission est personnelle : si le document imprime une réponse que le stagiaire n'a
           pas encore donnée, on le dit AVANT que quelqu'un trace sa signature pour rien. */
        let bloque = null;
        if (!already && link.slot === 'stagiaire' && doc.learner_id) {
            const manquants = await consentementsManquants(conn, doc.organization_id, doc);
            if (manquants.length) bloque = messageAttente(manquants);
            else {
                const zones = await zonesManquantesDuDocument(conn, doc.organization_id, doc);
                if (zones.length) bloque = messageZones(zones);
            }
        }
        res.json({ data: { title: doc.title, company, label: link.label || 'Signature', signed: already, signer_name: doc.signer_name || null, bloque, cachet_disponible: cachetDisponible, html: html || '<p>Aperçu indisponible.</p>' } });
    } catch (err) {
        console.error('Erreur lien de signature :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

/** POST /api/public/sign/:token — enregistre la signature du signataire externe. */
const submitSign = async (req, res) => {
    try {
        const conn = db.promise();
        const link = await loadLink(conn, req.params.token);
        if (!link) return res.status(404).json({ message: 'Lien invalide.' });
        if (link.expire) return res.status(410).json({ message: 'Ce lien a expiré.' });
        if (link.used_at) return res.status(409).json({ message: 'Ce document a déjà été signé.' });
        const [[doc]] = await conn.query('SELECT * FROM generated_document WHERE id = ?', [link.document_id]);
        if (!doc) return res.status(404).json({ message: 'Document introuvable.' });
        if (doc.status === 'SIGNE') return res.status(409).json({ message: 'Ce document a déjà été signé.' });
        let signer_name = String((req.body || {}).signer_name || '').trim();
        let signature_data = (req.body || {}).signature_data;
        /* SIGNER AVEC LE CACHET ENREGISTRÉ (un clic) — le même geste que « signer avec mon cachet »
           de l'espace représentant, mais par le lien : la convention envoyée à l'employeur reçoit
           son cachet sans qu'il redessine. RÉSERVÉ au cadre du REPRÉSENTANT ; le cachet est celui de
           l'entreprise DU DOCUMENT (sa fiche, ou celle du dossier pour une convention). À défaut de
           nom saisi, celui de l'entreprise. */
        if ((req.body || {}).use_saved) {
            if (link.slot !== 'representant') return res.status(422).json({ message: "Le cachet ne s'applique qu'à la signature de l'entreprise." });
            const cachet = await cachetDuDocument(conn, doc);
            if (!cachet || !cachet.stamp) return res.status(422).json({ message: 'Aucun cachet enregistré pour cette entreprise.' });
            signature_data = cachet.stamp;
            if (!signer_name) signer_name = cachet.name || 'Représentant';
        }
        if (!signer_name || !signature_data) return res.status(422).json({ message: 'Nom et signature requis.' });
        // Hygiène d'entrée STRICTE (motif ANCRÉ) : image data-URL base64 uniquement. Sans ancrage,
        // `…,AA"><img src=x onerror=…>` passait ce filtre → XSS stocké (cf. lib/signatures.js #2). Vaut
        // aussi pour le cachet relu en base (défense en profondeur — il fut validé à l'écriture).
        if (!estSignatureValide(signature_data)) {
            return res.status(422).json({ message: 'Signature invalide.' });
        }
        // Lien « stagiaire » sur un document de stagiaire : le représentant de l'entreprise
        // signe À LA PLACE du stagiaire → la signature remplit la case {Signature stagiaire}
        // et le document devient le document signé du stagiaire (visible dans son espace).
        if (link.slot === 'stagiaire' && doc.learner_id) {
            // Même règle que la signature du stagiaire lui-même : pas de réponse imprimée en blanc.
            const manquants = await consentementsManquants(conn, doc.organization_id, doc);
            if (manquants.length) return res.status(422).json({ message: messageAttente(manquants) });
            // Ni une zone à remplir laissée en blanc (décidé par l'école le 2026-09-28).
            const zones = await zonesManquantesDuDocument(conn, doc.organization_id, doc);
            if (zones.length) return res.status(422).json({ message: messageZones(zones) });
            await applyLearnerSignature(conn, doc.organization_id, doc, {
                signerName: signer_name, signatureData: signature_data,
                ip: clientIp(req), userAgent: req.headers['user-agent'] || '',
            });
        } else {
            await applySlotSignature(conn, doc.organization_id, doc, {
                slot: link.slot, label: link.label, signerName: signer_name, signatureData: signature_data,
                ip: clientIp(req), userAgent: req.headers['user-agent'] || '',
            });
        }
        await conn.query('UPDATE document_sign_link SET used_at = NOW() WHERE token = ?', [req.params.token]);
        /* LE BUREAU EST PRÉVENU (2026-10-06). Une signature par LIEN PUBLIC ne passe pas par le flux
           authentifié : ni la cloche ni l'« activité » ne bougeaient — on créait la preuve sur le
           document sans que personne ne le sache (le stagiaire ou le représentant signe par e-mail).
           On pose donc la notification d'organisme, comme la signature DANS l'app (cf. signDocument),
           et on diffuse un « refresh » à la main — le middleware realtime ne le fait que pour une
           requête authentifiée (`req.user`). Best-effort : une alerte manquée ne casse pas la signature. */
        await notify(doc.organization_id, {
            type: 'SIGNATURE', title: 'Document signé',
            body: `Signé par ${signer_name}${link.slot === 'representant' ? ' (entreprise)' : ''}`,
            link: doc.learner_id ? `/stagiaires/${doc.learner_id}` : '/suivi',
        });
        try { publish(doc.organization_id, 'refresh', {}); } catch { /* diffusion best-effort */ }
        res.json({ success: true, message: 'Document signé. Merci !' });
    } catch (err) {
        console.error('Erreur signature publique :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

/* ═════════════════════════════════════════════════════════════════════════════════════════════
   PROCÈS-VERBAL DE JURY — signature À DISTANCE par un membre de la commission ou un candidat.

   Chacun ouvre SON lien (jeton signé, lib/signaturePv), consulte le PV et le signe. Le PV n'est pas
   un document du dossier : la signature se range dans `exam_signature` (migration 216), pas via le
   circuit des documents. On ne signe qu'un PV CLÔTURÉ (figé), et une seule fois par signataire (la
   clé UNIQUE de la table le garantit, même si deux onglets envoient en même temps). */

/** Rend le PV en HTML (même contexte figé que l'aperçu du personnel), ou null. */
async function rendrePvHtml(conn, orgId, trainingSessionId) {
    try {
        const ctx = await contextePv(conn, orgId, trainingSessionId);
        const content = await getTemplateContent(orgId, 'pv-jury');
        if (!ctx || !content || content.kind !== 'builder') return null;
        return renderTemplateHtml(content.html, ctx, {
            title: 'Procès-verbal de jury',
            headerHtml: content.header, footerHtml: content.footer,
            letterhead: avecPapierEnTete(content.layout),
        });
    } catch (e) { console.error('Aperçu PV (signature) :', e.message); return null; }
}

/* Charge la commission d'un jeton et vérifie qu'elle est signable (table présente, PV existant et
   CLÔTURÉ, signataire légitime). Rend `{ ex, commission, nom }` ou envoie l'erreur et rend null. */
async function contexteSignaturePv(conn, v, res) {
    if (!(await tableExiste(conn, 'exam_signature'))) {
        res.status(503).json({ message: 'La signature du procès-verbal n’est pas encore disponible (migration 216).' });
        return null;
    }
    const [[ex]] = await conn.query(
        'SELECT id, training_session_id, organization_id, status, pv_ref FROM exam_session WHERE id = ? AND organization_id = ?',
        [v.examSessionId, v.orgId]);
    if (!ex) { res.status(404).json({ message: 'Procès-verbal introuvable.' }); return null; }
    if (ex.status !== 'CLOTUREE') {
        res.status(409).json({ message: 'Le procès-verbal n’est pas encore finalisé : il pourra être signé une fois la commission clôturée.' });
        return null;
    }
    const commission = await commissionDeLaSession(conn, v.orgId, ex.training_session_id);
    const nom = commission ? await nomDuSignataire(conn, v.orgId, ex.training_session_id, commission, v.signerKind, v.signerRef) : null;
    if (!nom) { res.status(404).json({ message: 'Signataire inconnu pour ce procès-verbal.' }); return null; }
    return { ex, commission, nom };
}

/** GET /api/public/pv-sign/:token — infos + aperçu du PV à signer. */
const getPvSignPage = async (req, res) => {
    try {
        const conn = db.promise();
        const v = verifierLienPv(req.params.token);
        if (!v) return res.status(404).json({ message: 'Lien invalide.' });
        const c = await contexteSignaturePv(conn, v, res);
        if (!c) return undefined;
        const deja = await dejaSignePv(conn, c.ex.id, v.signerKind, v.signerRef);
        const html = await rendrePvHtml(conn, v.orgId, c.ex.training_session_id);
        return res.json({ data: {
            title: `Procès-verbal ${c.ex.pv_ref || ''}`.trim(),
            role: v.signerKind === 'MEMBRE' ? 'Membre de la commission' : 'Candidat',
            signer_name: c.nom,
            signed: !!deja, signed_at: (deja && deja.signed_at) || null,
            html: html || '<p>Aperçu indisponible.</p>',
        } });
    } catch (err) {
        console.error('Erreur page signature PV :', err);
        return res.status(500).json({ error: 'Internal Server Error' });
    }
};

/** POST /api/public/pv-sign/:token — enregistre la signature d'un membre ou d'un candidat. */
const submitPvSign = async (req, res) => {
    try {
        const conn = db.promise();
        const v = verifierLienPv(req.params.token);
        if (!v) return res.status(404).json({ message: 'Lien invalide.' });
        const c = await contexteSignaturePv(conn, v, res);
        if (!c) return undefined;
        if (await dejaSignePv(conn, c.ex.id, v.signerKind, v.signerRef)) {
            return res.status(409).json({ message: 'Vous avez déjà signé ce procès-verbal.' });
        }
        const signer_name = String((req.body || {}).signer_name || '').trim() || c.nom;
        const signature_data = (req.body || {}).signature_data;
        // Hygiène STRICTE de la signature (image data-URL ancrée) : même garde que les documents.
        if (!signature_data || !estSignatureValide(signature_data)) {
            return res.status(422).json({ message: 'Signature invalide.' });
        }
        // Empreinte du PV signé (preuve de ce qui a été signé), best-effort.
        const html = await rendrePvHtml(conn, v.orgId, c.ex.training_session_id);
        const hash = html ? crypto.createHash('sha256').update(html).digest('hex') : null;
        try {
            await recordSignaturePv(conn, {
                orgId: v.orgId, examSessionId: c.ex.id, signerKind: v.signerKind, signerRef: v.signerRef,
                signerName: signer_name, signatureData: signature_data,
                ip: clientIp(req), userAgent: req.headers['user-agent'] || '', hash,
            });
        } catch (e) {
            // Course entre deux onglets : la clé UNIQUE tranche, on répond « déjà signé ».
            if (e && e.code === 'ER_DUP_ENTRY') return res.status(409).json({ message: 'Vous avez déjà signé ce procès-verbal.' });
            throw e;
        }
        /* Le bureau est prévenu, comme pour une signature de document par lien (le flux public ne
           passe pas par la cloche authentifiée). Best-effort : une alerte manquée ne défait rien. */
        try {
            await notify(v.orgId, {
                type: 'SIGNATURE', title: 'Procès-verbal signé',
                body: `Signé par ${signer_name}${v.signerKind === 'MEMBRE' ? ' (commission)' : ' (candidat)'}`,
                link: c.ex.training_session_id ? `/sessions/${c.ex.training_session_id}` : '/suivi',
            });
            publish(v.orgId, 'refresh', {});
        } catch { /* diffusion best-effort */ }
        return res.json({ success: true, message: 'Procès-verbal signé. Merci !' });
    } catch (err) {
        console.error('Erreur signature PV :', err);
        return res.status(500).json({ error: 'Internal Server Error' });
    }
};

/* ═════════════════════════════════════════════════════════════════════════════════════════════
   NEWSLETTER — la désinscription publique (le lien au bas de chaque e-mail, sans login).

   DEUX TEMPS, exprès. Le GET ne CHANGE RIEN : il valide le jeton et dit l'état. Le POST, lui,
   désinscrit — et c'est le seul qui écrit. Pourquoi : des clients mail et des antivirus
   PRÉ-CHARGENT les liens d'un message (un GET), ce qui désinscrirait des gens qui n'ont jamais
   cliqué. La désinscription exige donc un geste délibéré (le bouton → POST).

   Le jeton (JWT signé) porte l'identifiant du stagiaire et de l'organisme : aucune table, et il ne
   permet QUE la désinscription. On ne révèle que le prénom (le lien est déjà dans l'e-mail de la
   personne). */
async function chargerStagiaireDuJeton(conn, token) {
    const v = verifierLienDesinscription(token);
    if (!v) return null;
    const [[l]] = await conn.query(
        'SELECT id, first_name, organization_id FROM learner WHERE id = ? AND organization_id = ?',
        [v.learnerId, v.orgId]);
    return l ? { learnerId: l.id, orgId: l.organization_id, prenom: l.first_name || '' } : null;
}

/** GET /api/public/newsletter/:token — valide le lien SANS rien changer, et dit l'état courant. */
const getNewsletterUnsub = async (req, res) => {
    try {
        const conn = db.promise();
        const s = await chargerStagiaireDuJeton(conn, req.params.token);
        if (!s) return res.status(404).json({ message: 'Lien de désinscription invalide.' });
        const inscrit = await estInscritNewsletter(conn, s.orgId, s.learnerId);
        res.json({ data: { prenom: s.prenom, deja_desinscrit: !inscrit } });
    } catch (err) {
        console.error('Erreur page désinscription :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

/** POST /api/public/newsletter/:token — enregistre la désinscription (geste délibéré du stagiaire). */
const postNewsletterUnsub = async (req, res) => {
    try {
        const conn = db.promise();
        const s = await chargerStagiaireDuJeton(conn, req.params.token);
        if (!s) return res.status(404).json({ message: 'Lien de désinscription invalide.' });
        const r = await enregistrerNewsletter(conn, {
            orgId: s.orgId, learnerId: s.learnerId, accorde: false, source: 'lien_email',
        });
        if (!r.ok) return res.status(503).json({ message: r.message });
        res.json({ success: true, message: 'C’est fait : vous ne recevrez plus les actualités de l’école.' });
    } catch (err) {
        console.error('Erreur désinscription :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

/* QCM PAR E-MAIL (migration 220) — le lien DIRECT d'un envoi programmé : passer le QCM sans connexion.
   Le jeton signé (lib/lienQcm.js) vise UNE instance (le generated_document du stagiaire). On RÉUTILISE
   `takeQuiz` / `submitQuiz` en leur donnant un `req` synthétique : l'organisme et le document viennent
   du jeton, et `qcmPublic` fait sauter le seul contrôle de PROPRIÉTÉ (le jeton EST l'autorisation). La
   notation, la preuve, la transaction et l'unicité de tentative restent celles — éprouvées — du
   passage authentifié. Lazy-require pour ne pas lier public.controller ↔ quiz.controller au chargement. */
const prepublierQcm = (req) => {
    const t = verifierLienQcm(req.params.token);
    if (!t) return null;
    req.params.documentId = t.documentId;
    req.user = { organization_id: t.orgId, id: null, role: null };
    req.qcmPublic = true;
    return t;
};

const getQcmPublic = async (req, res) => {
    if (!prepublierQcm(req)) return res.status(404).json({ message: 'Lien invalide ou expiré.' });
    const { takeQuiz } = require('./quiz.controller.js');
    return takeQuiz(req, res);
};

const submitQcmPublic = async (req, res) => {
    if (!prepublierQcm(req)) return res.status(404).json({ message: 'Lien invalide ou expiré.' });
    const { submitQuiz } = require('./quiz.controller.js');
    return submitQuiz(req, res);
};

module.exports = { getSignPage, submitSign, getPvSignPage, submitPvSign, getNewsletterUnsub, postNewsletterUnsub, getQcmPublic, submitQcmPublic };
