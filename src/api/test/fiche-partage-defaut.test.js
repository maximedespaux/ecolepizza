/**
 * PARTAGE OPT-IN DES FICHES TECHNIQUES — rétabli le 2026-12-09 (ENREGISTRER ≠ PUBLIER).
 *
 * Avant (migration 206), toute fiche naissait SHARED et il n'y avait plus de choix d'auteur. On
 * en revient au modèle « l'auteur décide », et on gèle ici ce qui, s'il cédait, republierait tout
 * à l'enregistrement ou laisserait un tiers (dé)publier la fiche d'autrui :
 *   · `createRecipe` crée la fiche PRIVÉE — même si le client envoie 'SHARED' ;
 *   · `updateRecipe` NE TOUCHE PLUS à `visibility` (il la préserve) — un enregistrement ne
 *     publie ni ne dépublie rien ;
 *   · `setRecipeShared` est le SEUL chemin de publication : l'AUTEUR met SA fiche sur la
 *     Communauté (SHARED) ou l'en retire (PRIVATE) ; un tiers est refusé (403) ;
 *   · l'écran : bouton « Partager » dans l'éditeur (shareRecipe), et plus de copie « Enregistrer »
 *     dans la Communauté (on consulte et on met de côté — la wishlist).
 *
 * La MODÉRATION, elle, ne dépublie pas : elle SUPPRIME la fiche (`deleteRecipe`) — c'est l'objet
 * de retrait-fiche-dates.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

/* ── Fausse base : capture les écritures ─────────────────────────────────────────────────────── */
let ecritures = [];
let fauxAuteur = 'u1'; // l'auteur que la base rend pour la fiche visée (pour tester le refus d'un tiers)
const plat = (s) => String(s).replace(/\s+/g, ' ').trim();
const faux = {
    promise: () => ({
        query: async (sql, p = []) => {
            const q = plat(sql);
            if (/^(INSERT|UPDATE|DELETE)/.test(q)) ecritures.push({ q, p });
            if (/^SELECT author_user_id, organization_id(, name)? FROM recipe/.test(q)) {
                return [[{ author_user_id: fauxAuteur, organization_id: 'org-1', name: 'Margherita' }]];
            }
            if (/^(INSERT|UPDATE|DELETE)/.test(q)) return [{ affectedRows: 1 }];
            return [[]];
        },
    }),
};
const cheminDb = require.resolve('../config/database.js');
require.cache[cheminDb] = { id: cheminDb, filename: cheminDb, loaded: true, exports: faux };

const { createRecipe, updateRecipe, setRecipeShared } = require('../controllers/recipe.controller.js');

async function appeler(fn, { body = {}, params = {}, auteur = 'u1' } = {}) {
    const r = { code: 200, corps: null };
    const res = { status(c) { r.code = c; return this; }, json(x) { r.corps = x; return this; } };
    ecritures = [];
    fauxAuteur = auteur;
    const avant = console.error; console.error = () => {};
    try { await fn({ user: { organization_id: 'org-1', id: 'u1', role: 'SUPER_ADMIN' }, params, body, query: {}, headers: {} }, res); }
    finally { console.error = avant; }
    return r;
}
const recipeInsert = () => ecritures.find((e) => /^INSERT INTO recipe \(/.test(e.q));
const recipeUpdate = () => ecritures.find((e) => /^UPDATE recipe SET/.test(e.q));
const visibilityUpdate = () => ecritures.find((e) => /^UPDATE recipe SET visibility/.test(e.q));

test('CRÉER une fiche la rend PRIVÉE — même si le client dit « partagée »', async () => {
    const r = await appeler(createRecipe, { body: { name: 'Margherita', kind: 'RECETTE', visibility: 'SHARED' } });
    assert.strictEqual(r.code, 201, JSON.stringify(r.corps));
    const ins = recipeInsert();
    assert.ok(ins, 'une fiche doit être insérée');
    assert.match(ins.q, /'PRIVATE'\)$/, "la visibilité insérée est 'PRIVATE' en dur, pas la valeur du client");
    assert.ok(!ins.p.includes('SHARED'), "le 'SHARED' du client ne doit pas atteindre la base");
});

test('MODIFIER une fiche ne touche PAS à sa visibilité (préservée)', async () => {
    const r = await appeler(updateRecipe, { params: { id: 'rec-1' }, body: { name: 'Margherita', kind: 'RECETTE', visibility: 'SHARED' } });
    assert.strictEqual(r.code, 200, JSON.stringify(r.corps));
    const up = recipeUpdate();
    assert.ok(up, 'la fiche doit être mise à jour');
    assert.doesNotMatch(up.q, /visibility/, "l'UPDATE ne doit PAS écrire visibility — enregistrer ne publie ni ne dépublie");
});

test('PARTAGER (setRecipeShared) : l\'auteur met SA fiche sur la communauté', async () => {
    const r = await appeler(setRecipeShared, { params: { id: 'rec-1' }, body: { partagee: true }, auteur: 'u1' });
    assert.strictEqual(r.code, 200, JSON.stringify(r.corps));
    assert.strictEqual(r.corps.visibility, 'SHARED');
    const up = visibilityUpdate();
    assert.ok(up, 'la visibilité doit être écrite');
    assert.strictEqual(up.p[0], 'SHARED', "partagee:true → visibility='SHARED'");
});

test('RETIRER (setRecipeShared) : l\'auteur la repasse en privée', async () => {
    const r = await appeler(setRecipeShared, { params: { id: 'rec-1' }, body: { partagee: false }, auteur: 'u1' });
    assert.strictEqual(r.code, 200, JSON.stringify(r.corps));
    assert.strictEqual(r.corps.visibility, 'PRIVATE');
    assert.strictEqual(visibilityUpdate().p[0], 'PRIVATE', "partagee:false → visibility='PRIVATE'");
});

test('setRecipeShared REFUSE un tiers (seul l\'auteur publie/retire sa fiche)', async () => {
    const r = await appeler(setRecipeShared, { params: { id: 'rec-1' }, body: { partagee: true }, auteur: 'quelqu-un-dautre' });
    assert.strictEqual(r.code, 403, JSON.stringify(r.corps));
    assert.ok(!visibilityUpdate(), 'aucune visibilité ne doit être écrite pour un non-auteur');
});

/* ── Source : la création crée PRIVÉE, l'auteur publie à part, la modération supprime ─────────── */
test('le contrôleur crée PRIVÉE, n\'écrit pas la visibilité à la mise à jour, et expose setRecipeShared', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'controllers/recipe.controller.js'), 'utf8');
    // `normRecipe` ne lit pas de visibilité du client.
    const norm = src.slice(src.indexOf('function normRecipe'));
    assert.doesNotMatch(norm.slice(0, norm.indexOf('\n}')), /visibility:/, 'normRecipe ne doit pas porter de visibility');
    // La création insère 'PRIVATE'.
    const create = src.slice(src.indexOf('const createRecipe'));
    assert.match(create.slice(0, create.indexOf('\n};')), /VALUES \([^)]*'PRIVATE'\)/, "createRecipe insère 'PRIVATE'");
    // La mise à jour ne liste plus la colonne visibility.
    const update = src.slice(src.indexOf('const updateRecipe'));
    assert.doesNotMatch(update.slice(0, update.indexOf('\n};')), /UPDATE recipe SET[^`]*visibility/, 'updateRecipe ne touche pas visibility');
    // Le partage opt-in existe, réservé à l'auteur, et écrit la visibilité.
    assert.match(src, /const setRecipeShared = async/, 'setRecipeShared doit exister');
    const share = src.slice(src.indexOf('const setRecipeShared'));
    const corps = share.slice(0, share.indexOf('\n};'));
    assert.match(corps, /UPDATE recipe SET visibility/, 'setRecipeShared écrit la visibilité');
    assert.match(corps, /author_user_id !== req\.user\.id/, 'setRecipeShared réserve le geste à l\'auteur');
});

test('l\'éditeur offre « Partager », une nouvelle fiche naît privée, et la Communauté ne copie plus', () => {
    const APP = path.join(__dirname, '..', '..', 'app', 'ui');
    const editeur = fs.readFileSync(path.join(APP, 'pages/FicheRecette.jsx'), 'utf8');
    assert.match(editeur, /shareRecipe\(/, 'l\'éditeur appelle shareRecipe (bouton « Partager »)');
    assert.match(editeur, /function partager\(/, 'l\'éditeur a un geste de partage');
    assert.match(editeur, /visibility: "PRIVATE"/, 'une nouvelle fiche naît PRIVÉE');
    assert.doesNotMatch(editeur, /visibility: "SHARED"/, 'plus de défaut « partagée » à la création');
    const comm = fs.readFileSync(path.join(APP, 'pages/Communaute.jsx'), 'utf8');
    assert.doesNotMatch(comm, /copyToMine/, 'plus de copie « Enregistrer » dans la Communauté');
    assert.doesNotMatch(comm, /createRecipe/, 'la Communauté n\'importe ni n\'appelle plus createRecipe');
    assert.match(comm, /toggleWish\(/, 'le signet (mettre de côté) reste');
    // La modération, elle, peut SUPPRIMER une fiche depuis la Communauté (décidé le 2026-10-14).
    assert.match(comm, /deleteRecipe\(d\.id\)/, 'la modération supprime la fiche');
});
