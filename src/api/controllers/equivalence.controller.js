const crypto = require('crypto');
const db = require('../config/database.js');
const { logAudit } = require('../lib/audit.js');
const { loadEquivalences, validateMembers } = require('../lib/equivalence.js');
const { loadOrgSteps } = require('./template.controller.js');

// Index slug -> étape fusionnée (pour lire les conditions / libellés). Les FEUILLES D'ÉMARGEMENT
// (table à part, `emargement_template`) y entrent aussi, sous leur PROPRE espace de noms
// `emarg:<slug>` — jamais mélangées avec un document qui aurait le même slug (cf. le préfixe
// `piece:`) —, pour qu'un « OU » puisse les proposer et que `validateMembers` lise leurs conditions.
async function stepIndex(orgId) {
    const steps = await loadOrgSteps(orgId);
    const map = new Map(steps.map((s) => [s.slug, s]));
    try {
        const conn = db.promise();
        let rows;
        try {
            [rows] = await conn.query(
                'SELECT slug, name, applies_when, active FROM emargement_template WHERE organization_id = ? AND active = 1 ORDER BY sort_order, name',
                [orgId]);
        } catch (e) {
            // `applies_when` peut manquer (migration non jouée) : on réessaie sans elle.
            if (e && e.code === 'ER_BAD_FIELD_ERROR') {
                [rows] = await conn.query(
                    'SELECT slug, name, active FROM emargement_template WHERE organization_id = ? AND active = 1 ORDER BY sort_order, name',
                    [orgId]);
            } else { throw e; }
        }
        for (const r of rows || []) {
            let aw = {};
            try { aw = r.applies_when ? (typeof r.applies_when === 'string' ? JSON.parse(r.applies_when) : r.applies_when) : {}; } catch { aw = {}; }
            map.set(`emarg:${r.slug}`, {
                slug: `emarg:${r.slug}`, label: r.name, doc_type: 'EMARGEMENT',
                applies_when: aw, active: !!r.active, kind: 'emargement',
            });
        }
    } catch (e) {
        if (!(e && e.code === 'ER_NO_SUCH_TABLE')) throw e; // table absente : pas de feuilles, pas d'erreur
    }
    return map;
}

/** GET /api/equivalences — équivalences (défauts + personnalisées) + documents disponibles. */
const listEquivalences = async (req, res) => {
    try {
        const conn = db.promise();
        const [equivalences, bySlug] = await Promise.all([
            loadEquivalences(conn, req.user.organization_id),
            stepIndex(req.user.organization_id),
        ]);
        // Documents attribuables (modèles actifs) pour la création.
        const docs = [...bySlug.values()]
            .filter((s) => s.active)
            .map((s) => ({ slug: s.slug, label: s.label, doc_type: s.doc_type, kind: s.kind || 'document' }));
        // Enrichit chaque membre d'un libellé lisible.
        const enriched = equivalences.map((e) => ({
            ...e, memberLabels: e.members.map((m) => (bySlug.get(m)?.label || m)),
        }));
        res.json({ data: { equivalences: enriched, docs } });
    } catch (err) {
        console.error('Erreur liste équivalences :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

/** POST /api/equivalences — crée une équivalence. Corps : { label?, members:[slugs] }. */
const createEquivalence = async (req, res) => {
    try {
        const conn = db.promise();
        const bySlug = await stepIndex(req.user.organization_id);
        const check = validateMembers(req.body?.members, bySlug, req.body?.ajoute || null);
        if (!check.ok) return res.status(422).json({ error: check.error });
        const label = (req.body?.label && String(req.body.label).trim())
            || check.value.map((m) => bySlug.get(m)?.label || m).join(' / ');
        const id = crypto.randomUUID();
        try {
            await conn.query(
                'INSERT INTO document_equivalence (id, organization_id, label, members) VALUES (?, ?, ?, ?)',
                [id, req.user.organization_id, label.slice(0, 160), JSON.stringify(check.value)]);
        } catch (e) {
            if (e && e.code === 'ER_NO_SUCH_TABLE') {
                return res.status(422).json({ error: 'Migration requise (054_document_equivalence).' });
            }
            throw e;
        }
        logAudit(req, 'equivalence.create', 'DocumentEquivalence', id);
        res.status(201).json({ data: { id, label, members: check.value } });
    } catch (err) {
        console.error('Erreur création équivalence :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

/** PUT /api/equivalences/:id — modifie une équivalence (membres + intitulé). */
const updateEquivalence = async (req, res) => {
    try {
        const conn = db.promise();
        const bySlug = await stepIndex(req.user.organization_id);
        const check = validateMembers(req.body?.members, bySlug, req.body?.ajoute || null);
        if (!check.ok) return res.status(422).json({ error: check.error });
        const label = (req.body?.label && String(req.body.label).trim())
            || check.value.map((m) => bySlug.get(m)?.label || m).join(' / ');
        const [r] = await conn.query(
            'UPDATE document_equivalence SET label = ?, members = ? WHERE id = ? AND organization_id = ?',
            [label.slice(0, 160), JSON.stringify(check.value), req.params.id, req.user.organization_id]);
        if (!r.affectedRows) return res.status(404).json({ message: 'Équivalence introuvable.' });
        logAudit(req, 'equivalence.update', 'DocumentEquivalence', req.params.id);
        res.json({ data: { id: req.params.id, label, members: check.value } });
    } catch (err) {
        console.error('Erreur mise à jour équivalence :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

/** DELETE /api/equivalences/:id — supprime une équivalence personnalisée. */
const deleteEquivalence = (req, res) => {
    db.query(
        'DELETE FROM document_equivalence WHERE id = ? AND organization_id = ?',
        [req.params.id, req.user.organization_id],
        (err, result) => {
            if (err) {
                console.error('Erreur suppression équivalence :', err);
                return res.status(400).json({ message: 'Erreur suppression' });
            }
            if (!result.affectedRows) return res.status(404).json({ message: 'Équivalence introuvable' });
            logAudit(req, 'equivalence.delete', 'DocumentEquivalence', req.params.id);
            res.json({ success: true, message: 'Équivalence supprimée' });
        }
    );
};

module.exports = { listEquivalences, createEquivalence, updateEquivalence, deleteEquivalence };
