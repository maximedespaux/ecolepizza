/**
 * LES FEUILLES D'ÉMARGEMENT ENTRENT DANS LES ÉQUIVALENCES « OU » (demandé le 2026-12-10).
 *
 * L'école a plusieurs modèles de feuille (standard, hygiène NIV1H, pro…). Comme pour les documents,
 * on veut qu'un même jalon « émargement » choisisse LA BONNE feuille selon la condition du dossier.
 * Deux pièces à geler :
 *
 *   1. ESPACE DE NOMS. Une feuille vit sous `emarg:<slug>`, jamais fusionnée avec un document qui
 *      aurait le même slug (comme les pièces le sont via `piece:`). `groupOf` lisait `eq.get(s.slug)`
 *      avec le slug NU — une feuille n'était donc jamais trouvée (ses membres sont `emarg:…`), et un
 *      document homonyme aurait été groupé avec elle par erreur. `cleEquivalence` corrige les deux.
 *
 *   2. GROUPE HOMOGÈNE. Le point d'accès EXEMPTE l'émargement (lib/pointDeRupture.js) ; un « OU »
 *      mixte (document + feuille) ferait disparaître du parcours l'un des deux, puisqu'une seule
 *      variante est retenue par dossier. `validateMembers` refuse donc le mélange.
 *
 * Réintroduire `eq.get(s.slug)` (slug nu) dans un `groupOf`, ou retirer le garde-fou homogène, fait
 * rougir ce fichier.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { resoudreVariantes, resoudreVariantesEntreprise } = require('../controllers/formationProgram.controller.js');
const { equivalenceMap, validateMembers } = require('../lib/equivalence.js');

const VIDE = new Map(); // aucune condition perso
const slugs = (out) => out.map((s) => s.slug);

// Deux feuilles d'émargement interchangeables (un « OU » d'organisme), membres `emarg:<slug>`.
const EQ = equivalenceMap([{ key: 'g-feuille', label: 'Feuille', members: ['emarg:feuille-standard', 'emarg:feuille-pro'] }]);
const standard = { slug: 'feuille-standard', doc_type: 'EMARGEMENT', emargement: true, applies_when: {}, active: true };
const feuillePro = { slug: 'feuille-pro', doc_type: 'EMARGEMENT', emargement: true, applies_when: { financing: 'PROFESSIONNEL' }, active: true };

/* ─── Résolution du parcours (dossier) ──────────────────────────────────────────────────────── */

test('un « OU » de feuilles : le dossier professionnel reçoit la feuille pro, et elle seule', () => {
    const out = resoudreVariantes([standard, feuillePro], { financing: 'PROFESSIONNEL' }, VIDE, EQ);
    assert.deepStrictEqual(slugs(out), ['feuille-pro']);
});

test('un « OU » de feuilles : un dossier particulier retombe sur la feuille standard', () => {
    const out = resoudreVariantes([standard, feuillePro], { financing: 'PARTICULIER' }, VIDE, EQ);
    assert.deepStrictEqual(slugs(out), ['feuille-standard']);
});

test('espace de noms : un DOCUMENT de même slug qu’une feuille n’est PAS aspiré dans le groupe', () => {
    // Un document « feuille-standard » (slug nu) coexiste avec la feuille « emarg:feuille-standard ».
    const docHomonyme = { slug: 'feuille-standard', doc_type: 'ATTESTATION', applies_when: {}, active: true };
    const out = resoudreVariantes([docHomonyme, standard, feuillePro], { financing: 'PROFESSIONNEL' }, VIDE, EQ);
    // Le document isolé reste (jamais groupé avec la feuille), et le groupe de feuilles retient la
    // variante pro : si l'homonyme avait été aspiré, on n'aurait pas les deux.
    assert.strictEqual(out.length, 2);
    assert.strictEqual(out[0], docHomonyme, 'le document homonyme reste, non groupé avec la feuille');
    assert.strictEqual(out[1], feuillePro, 'le « OU » des feuilles retient la variante pro');
});

test('parcours ENTREPRISE : même espace de noms — le « OU » de feuilles se collapse aussi', () => {
    const out = resoudreVariantesEntreprise([standard, feuillePro], { financing: 'PROFESSIONNEL' }, VIDE, EQ);
    assert.deepStrictEqual(slugs(out), ['feuille-pro']);
});

/* ─── Validation d'une équivalence (catalogue) ──────────────────────────────────────────────── */

const bySlug = new Map([
    ['emarg:feuille-standard', { slug: 'emarg:feuille-standard', label: 'Standard', applies_when: {}, active: true, kind: 'emargement' }],
    ['emarg:feuille-pro', { slug: 'emarg:feuille-pro', label: 'Pro', applies_when: { financing: 'PROFESSIONNEL' }, active: true, kind: 'emargement' }],
    ['convention', { slug: 'convention', label: 'Convention', applies_when: { financing: 'PROFESSIONNEL' }, active: true }],
]);

test('validateMembers : deux feuilles aux conditions distinctes forment un « OU » valide', () => {
    const r = validateMembers(['emarg:feuille-standard', 'emarg:feuille-pro'], bySlug);
    assert.strictEqual(r.ok, true);
    assert.deepStrictEqual(r.value, ['emarg:feuille-standard', 'emarg:feuille-pro']);
});

test('validateMembers : mélanger un document et une feuille est refusé (groupe homogène)', () => {
    const r = validateMembers(['emarg:feuille-standard', 'convention'], bySlug);
    assert.strictEqual(r.ok, false);
    assert.match(r.error, /ne mélange pas un document et une feuille/);
});

/* ─── Contrats de source (regex sur le code) ────────────────────────────────────────────────── */

test('contrat de source : la clé d’équivalence d’une feuille est préfixée « emarg: »', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'controllers', 'formationProgram.controller.js'), 'utf8');
    assert.match(src, /cleEquivalence\s*=\s*\(s\)\s*=>\s*\(s\.emargement\s*\?/,
        'cleEquivalence doit brancher sur s.emargement');
    assert.match(src, /emarg:\$\{s\.slug\}/, 'une feuille est namespacée emarg:<slug>');
    // Les DEUX résolveurs cherchent via cleEquivalence, jamais le slug nu.
    assert.strictEqual((src.match(/eq\.get\(cleEquivalence\(s\)\)/g) || []).length, 2,
        'resoudreVariantes ET resoudreVariantesEntreprise doivent passer par cleEquivalence');
});

test('contrat de source : le catalogue des équivalences propose les feuilles d’émargement', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'controllers', 'equivalence.controller.js'), 'utf8');
    assert.match(src, /emargement_template/, 'stepIndex doit charger les feuilles d’émargement');
    assert.match(src, /emarg:\$\{r\.slug\}/, 'les feuilles entrent dans l’index sous emarg:<slug>');
});

test('contrat de source (écran) : le parcours stacke un « OU » de feuilles (groupMilestones)', () => {
    // groupMilestones vit dans un fichier JSX (non importable par node) : on gèle le préfixe par regex.
    // Sans lui, deux feuilles d'une même équivalence (membres `emarg:…`) restaient deux cartes séparées.
    const src = fs.readFileSync(path.join(__dirname, '..', '..', 'app', 'ui', 'pages', 'Formations.jsx'), 'utf8');
    assert.match(src, /doc_type === "EMARGEMENT"\s*\?\s*`emarg:\$\{s\.slug\}`/,
        'groupMilestones doit namespacer une feuille sous emarg:<slug>, comme cleEquivalence côté serveur');
    assert.match(src, /eqMap\.get\(cleEq\(s\)\)/, 'le groupe se lit via cleEq(s), pas le slug nu');
});
