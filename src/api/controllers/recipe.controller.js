// Espace « fiches techniques » (recettes) des stagiaires + catalogue d'ingrédients.
// PARTAGE OPT-IN (rétabli le 2026-12-09) : ENREGISTRER ≠ PUBLIER. `createRecipe` crée une fiche
// PRIVÉE ; l'auteur la met sur la Communauté par un geste explicite (`setRecipeShared`, bouton
// « Partager » de l'éditeur) et peut l'en retirer. `updateRecipe` NE TOUCHE PLUS à la visibilité
// (il la préserve) — un enregistrement ne republie ni ne dépublie rien. La MODÉRATION, elle, ne
// dépublie pas : elle SUPPRIME la fiche (`deleteRecipe`, décidé le 2026-10-14). Les fiches DÉJÀ
// partagées sous l'ancien régime (migration 206, « tout partagé ») restent partagées — leur auteur
// peut les retirer une à une. Aucune migration : la colonne `visibility` existe depuis toujours.
const crypto = require('crypto');
const db = require('../config/database.js');
const { enrichirAuteurs, CADRE_PERSONNEL } = require('../lib/auteurs.js');
const { peutModerer, droitEcritureFiche } = require('../lib/moderation.js');
const { logAudit } = require('../lib/audit.js');
const { coutLigne, poidsIngredients, prixUnitairePreparation, coutPate } = require('../lib/coutFiche.js');
const { accessibleRecipe } = require('../lib/ficheAccessible.js');
const { ajouterPhotos } = require('../lib/photoFiche.js');
const { lireMontant } = require('../lib/montantSaisi.js');
const { colonneOuNull } = require('../lib/colonnes.js');
// Les 14 allergènes réglementaires (migration 208) : liste cochée sur la fiche, héritée des composants.
const { normaliserAllergenes } = require('../lib/allergenes.js');

const noTable = (e) => e && (e.code === 'ER_NO_SUCH_TABLE' || e.code === 'ER_BAD_FIELD_ERROR');
const authorName = (u) => [u.first_name, u.last_name].filter(Boolean).join(' ').trim() || u.email || 'Stagiaire';
// Liste séparée par des virgules → tableau. Même idiome que learner.levels / completed_levels.
const listeCadres = (v) => String(v || '').split(',').map((x) => x.trim()).filter(Boolean);


/** GET /api/recipes/catalog?q=&brand=&family=&sort=&limit= — recherche filtrée d'ingrédients. */
const searchCatalog = async (req, res) => {
    try {
        const conn = db.promise();
        const q = String(req.query.q || '').trim();
        const brand = String(req.query.brand || '').trim();
        const family = String(req.query.family || '').trim();
        const cat = String(req.query.cat || '').trim(); // préfixe de taxonomie (rayon), ex. "Frais / Crèmerie / Fromage"
        const sort = String(req.query.sort || '');
        const limit = Math.min(30, Math.max(1, parseInt(req.query.limit, 10) || 12));
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const offset = (page - 1) * limit;
        const pmin = req.query.price_min !== undefined && req.query.price_min !== '' ? Number(req.query.price_min) : null;
        const pmax = req.query.price_max !== undefined && req.query.price_max !== '' ? Number(req.query.price_max) : null;
        const where = ['organization_id = ?']; const params = [req.user.organization_id];
        if (q) { where.push('(name LIKE ? OR brand LIKE ?)'); params.push(`%${q}%`, `%${q}%`); }
        if (brand) { where.push('brand LIKE ?'); params.push(`%${brand}%`); }
        if (family) { where.push('family = ?'); params.push(family); }
        if (cat) { where.push('category LIKE ?'); params.push(`%${cat}%`); }
        if (Number.isFinite(pmin)) { where.push('unit_ht >= ?'); params.push(pmin); }
        if (Number.isFinite(pmax)) { where.push('unit_ht <= ?'); params.push(pmax); }
        const order = sort === 'price_asc' ? '(unit_ht IS NULL), unit_ht ASC'
            : sort === 'price_desc' ? 'unit_ht DESC'
            : sort === 'name_desc' ? 'name DESC' : 'name ASC';
        const whereSql = where.join(' AND ');
        const [[cnt]] = await conn.query(`SELECT COUNT(*) AS n FROM catalog_product WHERE ${whereSql}`, params);
        const [rows] = await conn.query(
            `SELECT id, name, brand, family, type_unity, unit_ht, unit_ttc, price_ht, image_url
             FROM catalog_product WHERE ${whereSql} ORDER BY ${order} LIMIT ${limit} OFFSET ${offset}`,
            params
        );
        res.json({ data: rows, total: cnt.n, page, limit });
    } catch (err) {
        if (noTable(err)) return res.json({ data: [] }); // migration 071 non jouée
        console.error('Erreur recherche catalogue :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

/** GET /api/recipes/catalog/families — catégories (rayons) disponibles pour le filtre. */
const catalogFamilies = async (req, res) => {
    try {
        const conn = db.promise();
        const [rows] = await conn.query(
            `SELECT DISTINCT family FROM catalog_product WHERE organization_id = ? AND family IS NOT NULL AND family <> '' ORDER BY family`,
            [req.user.organization_id]
        );
        res.json({ data: rows.map((r) => r.family) });
    } catch (err) {
        if (noTable(err)) return res.json({ data: [] });
        console.error('Erreur familles catalogue :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

/** GET /api/recipes/catalog/brands — marques disponibles (triées) pour le filtre. */
const catalogBrands = async (req, res) => {
    try {
        const conn = db.promise();
        const [rows] = await conn.query(
            `SELECT DISTINCT brand FROM catalog_product WHERE organization_id = ? AND brand IS NOT NULL AND brand <> '' ORDER BY brand`,
            [req.user.organization_id]
        );
        res.json({ data: rows.map((r) => r.brand) });
    } catch (err) {
        if (noTable(err)) return res.json({ data: [] });
        console.error('Erreur marques catalogue :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

// Résumé d'une fiche (sans ingrédients).
/* Les colonnes d'une fiche. `allergens` est TOLÉRÉ (migration 208) : sans la colonne, `colonneOuNull`
   rend `NULL AS allergens` et toute lecture marche quand même. D'où une FONCTION (une sonde par
   lecture, pas de cache — même choix que colonnes.js), et non plus une constante. */
async function colsRecette(conn) {
    return `id, kind, author_user_id, author_name, name, type, description, servings, paton_g,
        flour_price, margin_pct, yield_qty, yield_unit, dough_params, visibility,
        ${await colonneOuNull(conn, 'recipe', 'allergens')},
        ${await colonneOuNull(conn, 'recipe', 'target_pct')},
        DATE_FORMAT(updated_at, '%Y-%m-%d %H:%i') AS updated_at`;
}

// Coût unitaire d'une fiche (pour l'importer dans une recette) : { unit:'g'|'piece', unitPrice, total }.
// PÂTE = coût par pâton : farine, sel, huile, levure (et substitutions, adjonctions) — le calcul
// du calculateur, `coutPate` ; PRÉPARATION = coût total ÷ rendement déclaré, ou ÷ poids des
// ingrédients s'il n'y en a pas. Les deux règles vivent dans lib/coutFiche.js, les mêmes qu'à
// l'écran et à l'impression.
async function ficheUnitCost(conn, r) {
    const [ings] = await conn.query('SELECT qty, unit, unit_price FROM recipe_ingredient WHERE recipe_id = ?', [r.id]);
    const ingCost = ings.reduce((s, t) => s + coutLigne(t), 0);
    if (r.kind === 'PATE') {
        const pate = coutPate(r);
        const perPaton = pate.parPaton + ingCost;
        return { unit: 'piece', unitPrice: perPaton, total: perPaton * pate.patons };
    }
    const p = prixUnitairePreparation(ingCost, poidsIngredients(ings), r.yield_qty, r.yield_unit);
    return { unit: p.unit, unitPrice: p.unitPrice, total: ingCost };
}

// Poids d'une pièce d'une fiche importée : le pâton d'une fiche Pâte. Sans lui, « 1 pâton »
// n'a pas de poids, et le coût au kg d'une pizza se calculait sans sa pâte.
const poidsPiece = (r) => (r.kind === 'PATE' ? Number(r.paton_g) || null : null);

/** GET /api/recipes/mine?kind= — mes fiches techniques (filtrées par type si fourni). */
const listMine = async (req, res) => {
    try {
        const conn = db.promise();
        const kind = String(req.query.kind || '').toUpperCase();
        const kf = ['PATE', 'PREPARATION', 'RECETTE'].includes(kind);
        const [rows] = await conn.query(
            `SELECT ${await colsRecette(conn)} FROM recipe WHERE author_user_id = ? ${kf ? 'AND kind = ?' : ''} ORDER BY updated_at DESC, name`,
            kf ? [req.user.id, kind] : [req.user.id]
        );
        await ajouterPhotos(conn, rows);
        res.json({ data: rows });
    } catch (err) {
        if (noTable(err)) return res.json({ data: [] });
        console.error('Erreur liste recettes :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

/** GET /api/recipes/components?q= — pâtes/préparations importables (avec coût unitaire). */
const listComponents = async (req, res) => {
    try {
        const conn = db.promise();
        const q = String(req.query.q || '').trim();
        const [rows] = await conn.query(
            `SELECT ${await colsRecette(conn)} FROM recipe
             WHERE organization_id = ? AND kind IN ('PATE','PREPARATION')
               AND (author_user_id = ? OR visibility = 'SHARED') ${q ? 'AND name LIKE ?' : ''}
             ORDER BY kind, name LIMIT 80`,
            q ? [req.user.organization_id, req.user.id, `%${q}%`] : [req.user.organization_id, req.user.id]
        );
        const out = [];
        for (const r of rows) {
            const c = await ficheUnitCost(conn, r);
            out.push({ id: r.id, name: r.name, kind: r.kind, unit: c.unit, unit_price: Number(c.unitPrice.toFixed(4)), piece_g: poidsPiece(r), yield_qty: r.yield_qty, yield_unit: r.yield_unit });
        }
        res.json({ data: out });
    } catch (err) {
        if (noTable(err)) return res.json({ data: [] });
        console.error('Erreur composants recettes :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

/** GET /api/recipes/shared — recettes partagées par les stagiaires de l'organisme. */
const listShared = async (req, res) => {
    try {
        const conn = db.promise();
        const [rows] = await conn.query(
            `SELECT ${await colsRecette(conn)} FROM recipe
             WHERE organization_id = ? AND visibility = 'SHARED'
             ORDER BY updated_at DESC LIMIT 200`,
            [req.user.organization_id]
        );
        // Compteurs cœurs / commentaires (dégradent si migration 074 non lancée).
        const ids = rows.map((r) => r.id);
        if (ids.length) {
            // Nom réel de l'auteur (Nom Prénom) plutôt que le libellé stocké (parfois l'e-mail).
            try {
                const [anames] = await conn.query(
                    'SELECT r.id AS rid, u.first_name AS f, u.last_name AS l FROM recipe r JOIN user u ON u.id = r.author_user_id WHERE r.id IN (?)', [ids]);
                const nm = Object.fromEntries(anames.map((x) => [x.rid, [x.f, x.l].filter(Boolean).join(' ').trim()]));
                rows.forEach((r) => { if (nm[r.id]) r.author_name = nm[r.id]; });
            } catch (e) { /* users toujours présent, mais on ne bloque pas la liste */ }
            // Avatar de l'auteur ET son nombre de formations terminées (séparé : la colonne
            // learner.avatar peut manquer si la migration 070 n'est pas jouée).
            //
            // `completed_levels` est une liste de niveaux séparés par des virgules : on la
            // compte ici plutôt que de l'envoyer brute — le front n'a besoin que du nombre,
            // et transmettre les niveaux d'un tiers exposerait son parcours détaillé.
            /* Avatar, cadre et parcours de l'auteur — MÊME résolution que partout ailleurs.
             *
             * Deux requêtes vivaient ici, chacune en `JOIN learner` : un auteur SANS fiche
             * stagiaire — le personnel de l'organisme — en était donc exclu par la jointure
             * elle-même. Sa fiche partagée sortait sans avatar ni cadre, alors que sa
             * publication d'entraide, juste à côté dans le MÊME fil, en avait un. C'est
             * exactement la divergence que `lib/auteurs.js` existe pour empêcher.
             *
             * L'isolement des deux requêtes (migrations 070 / 113 séparées) est conservé : il
             * vit désormais dans le fichier commun, pour toutes les listes à la fois. */
            await enrichirAuteurs(conn, rows);
            try {
                const [likes] = await conn.query('SELECT recipe_id, COUNT(*) AS n FROM recipe_like WHERE recipe_id IN (?) GROUP BY recipe_id', [ids]);
                const [coms] = await conn.query('SELECT recipe_id, COUNT(*) AS n FROM recipe_comment WHERE recipe_id IN (?) GROUP BY recipe_id', [ids]);
                const [mineLikes] = await conn.query('SELECT recipe_id FROM recipe_like WHERE user_id = ? AND recipe_id IN (?)', [req.user.id, ids]);
                const lm = Object.fromEntries(likes.map((x) => [x.recipe_id, x.n]));
                const cm = Object.fromEntries(coms.map((x) => [x.recipe_id, x.n]));
                const liked = new Set(mineLikes.map((x) => x.recipe_id));
                rows.forEach((r) => { r.like_count = lm[r.id] || 0; r.comment_count = cm[r.id] || 0; r.liked = liked.has(r.id); });
            } catch (e) { if (!noTable(e)) throw e; }
            // Les deux signaux du menu, reportés carte par carte : la pastille dit qu'il y a du
            // nouveau, ces repères disent OÙ. Mêmes règles que communityNewsCount — sans quoi
            // la pastille annoncerait un total que la galerie ne saurait pas montrer.
            //
            // Ils sont RENDUS DIFFÉREMMENT parce qu'ils ne s'éteignent pas au même moment :
            //   · new_comments s'éteint à l'OUVERTURE de la fiche (recipe_read) ;
            //   · new_likes s'éteint à la VISITE (community_seen_at), voir les avoir suffit.
            // Bloc séparé et tolérant : sans les migrations 106/107, la galerie s'affiche
            // simplement sans repères plutôt que de tomber en erreur.
            try {
                const [[me]] = await conn.query('SELECT community_seen_at FROM user WHERE id = ?', [req.user.id]);
                const seen = me?.community_seen_at ?? null;
                const [news] = await conn.query(
                    `SELECT c.recipe_id, COUNT(*) AS n
                       FROM recipe_comment c
                       JOIN recipe r ON r.id = c.recipe_id
                       LEFT JOIN recipe_read rr ON rr.recipe_id = c.recipe_id AND rr.user_id = ?
                      WHERE c.recipe_id IN (?)
                        AND c.user_id <> ?
                        AND c.created_at > COALESCE(rr.read_at, ?, '1970-01-01')
                        AND (r.author_user_id = ?
                             OR EXISTS (SELECT 1 FROM recipe_comment m
                                         WHERE m.recipe_id = c.recipe_id AND m.user_id = ?))
                      GROUP BY c.recipe_id`,
                    [req.user.id, ids, req.user.id, seen, req.user.id, req.user.id]
                );
                const nm2 = Object.fromEntries(news.map((x) => [x.recipe_id, x.n]));
                rows.forEach((r) => { r.new_comments = nm2[r.id] || 0; });
            } catch (e) {
                if (!noTable(e) && e?.code !== 'ER_BAD_FIELD_ERROR') throw e;
                // Migration 107 non jouée : le champ doit exister quand même, à zéro. Le laisser
                // absent obligerait chaque lecteur de cette API à distinguer « aucun nouveau
                // commentaire » de « la question n'a pas pu être posée » — deux cas qui appellent
                // pourtant le même affichage.
                rows.forEach((r) => { r.new_comments = 0; });
            }
            // Qui a commenté, pour montrer les visages sur la carte. Un compteur dit combien,
            // il ne dit pas qui — et « 4 commentaires » n'a pas le même poids selon qu'ils
            // viennent d'inconnus ou du formateur.
            //
            // DISTINCT PAR PERSONNE, pas par commentaire : quelqu'un qui répond trois fois
            // remplirait sinon la rangée à lui seul. On garde les plus récents d'abord,
            // l'ordre du fil, et on s'arrête à quatre — au-delà les pastilles deviennent
            // illisibles, le compte chiffré prend le relais.
            try {
                const [qui] = await conn.query(
                    `SELECT c.recipe_id, c.user_id, MAX(c.created_at) AS last_at,
                            COALESCE(NULLIF(TRIM(CONCAT(COALESCE(u.first_name,''), ' ', COALESCE(u.last_name,''))), ''),
                                     MAX(c.author_name)) AS name
                       FROM recipe_comment c
                       LEFT JOIN user u ON u.id = c.user_id
                      WHERE c.recipe_id IN (?)
                      GROUP BY c.recipe_id, c.user_id, u.first_name, u.last_name
                      ORDER BY last_at DESC`,
                    [ids]
                );
                const par = {};
                for (const x of qui) (par[x.recipe_id] ||= []).push({ user_id: x.user_id, name: x.name });
                rows.forEach((r) => {
                    const tous = par[r.id] || [];
                    r.commenters = tous.slice(0, 4);
                    r.commenters_total = tous.length; // distinctes, pour le « +N »
                });
                /* Visage des commentateurs — MÊME résolution que les auteurs, sans préfixe.
                 * La jointure `LEFT JOIN learner` qui vivait ici laissait le personnel de
                 * l'organisme sans avatar ni cadre : sa pastille sortait en rond gris à côté de
                 * celles des stagiaires. `done` reste un COMPTE, jamais la liste des niveaux —
                 * le parcours détaillé d'un tiers ne regarde personne. */
                await enrichirAuteurs(conn, rows.flatMap((r) => r.commenters || []), 'user_id', '');
            } catch (e) {
                if (!noTable(e) && e?.code !== 'ER_BAD_FIELD_ERROR') throw e;
                rows.forEach((r) => { r.commenters = []; r.commenters_total = 0; });
            }
            try {
                const [[me]] = await conn.query('SELECT community_seen_at FROM user WHERE id = ?', [req.user.id]);
                const seen = me?.community_seen_at ?? null;
                // Uniquement sur MES fiches : savoir qu'on a aimé la fiche d'un autre n'apprend rien.
                const [nl] = await conn.query(
                    `SELECT lk.recipe_id, COUNT(*) AS n
                       FROM recipe_like lk
                       JOIN recipe r ON r.id = lk.recipe_id
                      WHERE lk.recipe_id IN (?)
                        AND lk.user_id <> ?
                        AND r.author_user_id = ?
                        AND lk.created_at > COALESCE(?, '1970-01-01')
                      GROUP BY lk.recipe_id`,
                    [ids, req.user.id, req.user.id, seen]
                );
                const lmap = Object.fromEntries(nl.map((x) => [x.recipe_id, x.n]));
                rows.forEach((r) => { r.new_likes = lmap[r.id] || 0; });
            } catch (e) {
                if (!noTable(e) && e?.code !== 'ER_BAD_FIELD_ERROR') throw e;
                rows.forEach((r) => { r.new_likes = 0; }); // migration 106 non jouée
            }
        }
        await ajouterPhotos(conn, rows);
        res.json({ data: rows });
    } catch (err) {
        if (noTable(err)) return res.json({ data: [] });
        console.error('Erreur communauté recettes :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

/**
 * Les fiches importées dans une recette, décrites telles qu'elles sont AUJOURD'HUI.
 *
 * Une ligne importée garde le prix du jour de l'import : corriger la sauce ne changeait rien aux
 * pizzas qui l'utilisent, et la réalisation annonçait un coût que plus rien ne justifiait. On rend
 * donc, à côté du prix enregistré, le prix actuel de la fiche (`component_unit_price`) : l'éditeur
 * l'applique, et le dit.
 *
 * Le TYPE (`component_kind`) est rendu pour toute fiche qui existe encore : c'est lui qui dit
 * qu'une pâte est déjà comptée, et sans lui la Communauté recompterait la pâte d'une réalisation
 * dont la fiche Pâte est restée privée. Le PRIX actuel, seulement pour une fiche que le lecteur
 * peut ouvrir (la sienne, ou une fiche partagée de son organisme).
 */
async function decrireFichesImportees(conn, ings, user) {
    const ids = [...new Set(ings.map((i) => i.component_recipe_id).filter(Boolean))];
    if (!ids.length) return;
    const [fiches] = await conn.query(
        `SELECT ${await colsRecette(conn)}, organization_id FROM recipe WHERE id IN (?) AND organization_id = ?`,
        [ids, user.organization_id]);
    const parId = new Map();
    for (const f of fiches) {
        const lisible = f.author_user_id === user.id || f.visibility === 'SHARED';
        /* `allergens` du composant : rendu TOUJOURS (comme `kind`), même si la fiche est privée d'un
           autre — un allergène est une info de sécurité qui doit remonter à la réalisation qui
           l'importe. L'écran l'ajoute aux allergènes HÉRITÉS (allergenesAffichees). */
        const d = { kind: f.kind, piece_g: poidsPiece(f), allergens: f.allergens || null };
        if (lisible) { const c = await ficheUnitCost(conn, f); d.unit = c.unit; d.unit_price = Number(c.unitPrice.toFixed(4)); }
        parId.set(f.id, d);
    }
    for (const i of ings) {
        const d = parId.get(i.component_recipe_id);
        if (!d) continue;
        i.component_kind = d.kind;
        i.component_piece_g = d.piece_g;
        i.component_allergens = d.allergens;
        if (d.unit_price != null) { i.component_unit = d.unit; i.component_unit_price = d.unit_price; }
    }
}

/** GET /api/recipes/:id — une recette + ses ingrédients (auteur, ou partagée du même org). */
const getRecipe = async (req, res) => {
    try {
        const conn = db.promise();
        const [[r]] = await conn.query(
            `SELECT ${await colsRecette(conn)}, organization_id FROM recipe WHERE id = ?`, [req.params.id]);
        if (!r) return res.status(404).json({ message: 'Recette introuvable.' });
        const mine = r.author_user_id === req.user.id;
        const sharedSameOrg = r.visibility === 'SHARED' && r.organization_id === req.user.organization_id;
        if (!mine && !sharedSameOrg) return res.status(403).json({ message: 'Accès refusé.' });
        try { const [[au]] = await conn.query('SELECT first_name AS f, last_name AS l FROM user WHERE id = ?', [r.author_user_id]); const nm = au ? [au.f, au.l].filter(Boolean).join(' ').trim() : ''; if (nm) r.author_name = nm; } catch { /* garde le libellé stocké */ }
        r.author_avatar = null;
        try { const [[la]] = await conn.query('SELECT avatar FROM learner WHERE user_id = ? LIMIT 1', [r.author_user_id]); if (la) r.author_avatar = la.avatar || null; } catch { /* migration 070 non jouée */ }
        const [ings] = await conn.query(
            `SELECT id, product_id, component_recipe_id, label, qty, unit, unit_price FROM recipe_ingredient WHERE recipe_id = ? ORDER BY sort_order, id`,
            [req.params.id]);
        await decrireFichesImportees(conn, ings, req.user);
        // Où sert cette fiche : les réalisations DE SON AUTEUR qui l'importent. Celles des autres
        // stagiaires (une fiche partagée peut être importée par tous) restent les leurs : leur
        // nom n'a pas à s'afficher ici.
        let usedIn = [];
        if (mine && (r.kind === 'PATE' || r.kind === 'PREPARATION')) {
            const [us] = await conn.query(
                `SELECT p.id, p.name, p.kind, i.qty, i.unit FROM recipe_ingredient i JOIN recipe p ON p.id = i.recipe_id
                  WHERE i.component_recipe_id = ? AND p.author_user_id = ? ORDER BY p.name LIMIT 50`,
                [req.params.id, req.user.id]);
            usedIn = us;
        }
        delete r.organization_id;
        // Interactions communauté (cœur + commentaires) — dégradent en douceur si migration 074 non lancée.
        let likeCount = 0, liked = false, comments = [];
        try {
            const [[lc]] = await conn.query('SELECT COUNT(*) AS n FROM recipe_like WHERE recipe_id = ?', [req.params.id]);
            likeCount = lc.n;
            const [[lm]] = await conn.query('SELECT 1 AS l FROM recipe_like WHERE recipe_id = ? AND user_id = ?', [req.params.id, req.user.id]);
            liked = !!lm;
            const [cs] = await conn.query(
                `SELECT c.id, c.user_id,
                        COALESCE(NULLIF(TRIM(CONCAT(COALESCE(u.first_name, ''), ' ', COALESCE(u.last_name, ''))), ''), c.author_name) AS author_name,
                        c.body, DATE_FORMAT(c.created_at, '%Y-%m-%d %H:%i') AS created_at
                 FROM recipe_comment c LEFT JOIN user u ON u.id = c.user_id
                 WHERE c.recipe_id = ? ORDER BY c.created_at`, [req.params.id]);
            comments = cs.map((c) => ({ ...c, mine: c.user_id === req.user.id }));
            // Même visage que partout ailleurs — cf. lib/auteurs.js. Le fil de commentaires
            // était la dernière liste de la Communauté à n'afficher que des noms.
            await enrichirAuteurs(conn, comments, 'user_id');
            // Et l'auteur de la fiche : même oubli, même symptôme que sur une publication.
            await enrichirAuteurs(conn, [r]);
        } catch (e) { if (!noTable(e)) throw e; }
        /* `can_moderate` : sans lui, le bouton de suppression ne s'affichait que sur `mine` et
         * l'école n'avait aucun moyen de retirer le commentaire d'un tiers — sinon supprimer la
         * fiche entière, ce qui punit son auteur pour le message d'un autre. */
        // `photo_disponible` : l'éditeur sait s'il peut proposer une photo (migration 191).
        const photoDisponible = await ajouterPhotos(conn, [r]);
        res.json({ data: { ...r, mine, ingredients: ings, used_in: usedIn, photo_disponible: photoDisponible, like_count: likeCount, liked, comments,
            can_moderate: await peutModerer(req.user) } });
    } catch (err) {
        if (noTable(err)) return res.status(404).json({ message: 'Espace recettes non initialisé (migration 071).' });
        console.error('Erreur lecture recette :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

/* Taille maximale de `dough_params` (JSON) : réglages de pâte, procédure, cuisson.
 *
 * Elle était COUPÉE à 2 000 caractères (`.slice(0, 2000)`) — or un JSON coupé n'est plus du
 * JSON : la colonne (type JSON, donc `JSON_VALID`) refuse l'écriture et la fiche entière ne
 * s'enregistrait plus, ou, sans cette contrainte, la procédure se perdait au rechargement. Il
 * suffisait d'une procédure de huit étapes détaillées. Au-delà de la borne, on REFUSE (422) en
 * le disant, on ne tronque jamais. */
const DP_MAX = 20000;
const PARAMS_TROP_LONGS = 'Fiche trop longue : raccourcis la procédure pour pouvoir l\'enregistrer.';

/* LES PRIX D'UNE FICHE se TAPENT en français : « 1,20 » la farine, « 12,50 » la mozzarella, « 0,50 »
 * le sel. `Number(v) || 0` en faisait 0 € EN SILENCE — une fiche au coût faux, un prix de vente
 * conseillé faux. Vides, ils valent 0 comme avant ; illisibles, la fiche est REFUSÉE, avant toute
 * écriture (cf. refusPrixFiche). */
const prixLu = (v) => { const n = lireMontant(v); return Number.isFinite(n) ? n : 0; };
const prixIllisible = (v) => !(v === '' || v == null) && !Number.isFinite(lireMontant(v));
function refusPrixFiche(b) {
    if (prixIllisible(b.flour_price)) return 'Prix de la farine illisible : écrivez-le par exemple 1,20.';
    for (const g of Array.isArray(b.ingredients) ? b.ingredients : []) {
        const label = String((g && g.label) || '').trim();
        if (label && prixIllisible(g.unit_price)) return `Prix illisible pour « ${label} » : écrivez-le par exemple 12,50.`;
    }
    const prix = b.dough_params && typeof b.dough_params === 'object' ? b.dough_params.prices : null;
    if (prix && typeof prix === 'object' && Object.values(prix).some(prixIllisible)) {
        return 'Prix de la pâte illisible : écrivez-le par exemple 0,50.';
    }
    return null;
}
/** Les prix de la pâte (sel, huile, levure…) LUS avant d'entrer dans le JSON : « 0,50 » y restait une
 *  chaîne, que coutFiche.js lit par `Number()` — un coût de pâte à 0. Vides, laissés tels quels. */
const prixPateLus = (dp) => (dp.prices && typeof dp.prices === 'object'
    ? { ...dp, prices: Object.fromEntries(Object.entries(dp.prices).map(([k, v]) => [k, v === '' || v == null ? v : prixLu(v)])) }
    : dp);

/** Le nom d'une fiche est OBLIGATOIRE (demandé le 2026-11-26) : on ne fabrique plus de nom par
 *  défaut (« Préparation maison » côté écran, « Nouvelle fiche » ici). L'écran le signale aussi,
 *  mais le serveur refuse — pour qu'un client périmé ne crée pas de fiche anonyme. */
const NOM_FICHE_OBLIGATOIRE = 'Le nom de la fiche est obligatoire.';
const refusNomFiche = (b) => (String((b || {}).name || '').trim() ? null : NOM_FICHE_OBLIGATOIRE);

function normRecipe(b) {
    return {
        kind: ['PATE', 'PREPARATION', 'RECETTE'].includes(b.kind) ? b.kind : 'RECETTE',
        name: String(b.name || '').trim().slice(0, 160),
        type: b.type ? String(b.type).slice(0, 40) : null,
        description: b.description ? String(b.description).slice(0, 5000) : null,
        servings: Math.max(1, parseInt(b.servings, 10) || 6),
        paton_g: Math.max(1, parseInt(b.paton_g, 10) || 250),
        flour_price: Math.max(0, prixLu(b.flour_price)),
        margin_pct: Math.max(0, Math.min(1000, parseInt(b.margin_pct, 10) || 0)),
        yield_qty: (b.yield_qty != null && b.yield_qty !== '') ? Math.max(0, Number(b.yield_qty) || 0) : null,
        yield_unit: b.yield_unit ? String(b.yield_unit).slice(0, 20) : null,
        dough_params: (b.dough_params && typeof b.dough_params === 'object') ? JSON.stringify(prixPateLus(b.dough_params)) : null,
        // Pas de `visibility` ici : la création crée PRIVÉE, et la modification ne la touche pas (le
        // partage passe par `setRecipeShared`). Un `visibility` envoyé par le client est donc ignoré,
        // à la création comme à la mise à jour — publier/retirer est un geste à part.
    };
}
async function saveIngredients(conn, recipeId, ingredients) {
    await conn.query('DELETE FROM recipe_ingredient WHERE recipe_id = ?', [recipeId]);
    const list = Array.isArray(ingredients) ? ingredients : [];
    for (let i = 0; i < list.length; i++) {
        const g = list[i];
        const label = String(g.label || '').trim();
        if (!label) continue;
        await conn.query(
            `INSERT INTO recipe_ingredient (id, recipe_id, product_id, component_recipe_id, label, qty, unit, unit_price, sort_order)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [crypto.randomUUID(), recipeId, g.product_id || null, g.component_recipe_id || null, label.slice(0, 255),
             Number(g.qty) || 0, g.unit === 'piece' ? 'piece' : 'g', prixLu(g.unit_price), i]
        );
    }
}

/* Les allergènes PROPRES de la fiche (migration 208), écrits À PART et TOLÉRÉS : sans la colonne,
   l'écriture échoue seule et la fiche s'enregistre quand même. On ne stocke que des codes connus ;
   vide → NULL. Les allergènes HÉRITÉS des composants ne sont PAS stockés (recalculés à l'affichage).
   `'allergens' in body` : un ancien client qui n'en envoie pas ne les efface pas. */
async function ecrireAllergenes(conn, id, body) {
    if (!(body && 'allergens' in body)) return;
    const codes = normaliserAllergenes(body.allergens);
    const val = codes.length ? JSON.stringify(codes) : null;
    try { await conn.query('UPDATE recipe SET allergens = ? WHERE id = ?', [val, id]); }
    catch (e) { if (!(e && e.code === 'ER_BAD_FIELD_ERROR')) throw e; }
}

/* L'objectif de coût matière de la fiche (migration 218), écrit À PART et TOLÉRÉ : sans la colonne,
   l'écriture échoue seule et la fiche s'enregistre quand même (le prix conseillé retombe alors sur
   30 % par défaut, cf. src/app/ui/lib/coutFiche.js). `'target_pct' in body` : un ancien client qui
   n'en envoie pas ne l'écrase pas — à la création la colonne garde son défaut (30), à la
   modification sa valeur. Borné à 1-100 % (un objectif de 0 % donnerait un prix infini). */
async function ecrireObjectif(conn, id, body) {
    if (!(body && 'target_pct' in body)) return;
    const pct = Math.min(100, Math.max(1, parseInt(body.target_pct, 10) || 30));
    try { await conn.query('UPDATE recipe SET target_pct = ? WHERE id = ?', [pct, id]); }
    catch (e) { if (!(e && e.code === 'ER_BAD_FIELD_ERROR')) throw e; }
}

/** POST /api/recipes — crée une recette. */
const createRecipe = async (req, res) => {
    try {
        const conn = db.promise();
        const refusNom = refusNomFiche(req.body);
        if (refusNom) return res.status(422).json({ message: refusNom });
        const refus = refusPrixFiche(req.body || {});
        if (refus) return res.status(422).json({ message: refus });
        const r = normRecipe(req.body || {});
        if (r.dough_params && r.dough_params.length > DP_MAX) return res.status(422).json({ message: PARAMS_TROP_LONGS });
        const id = crypto.randomUUID();
        // Enregistrer ≠ publier (décidé le 2026-12-09) : une fiche NAÎT PRIVÉE. C'est l'auteur qui la
        // met ensuite sur la Communauté par un geste EXPLICITE (`setRecipeShared`, bouton « Partager »
        // de l'éditeur). On n'honore pas un `visibility` client ici — le partage n'est pas une valeur
        // du formulaire. (Revient au modèle d'avant la 206 ; la colonne existe déjà, aucune migration.)
        await conn.query(
            `INSERT INTO recipe (id, organization_id, author_user_id, author_name, kind, name, type, description, servings, paton_g, flour_price, margin_pct, yield_qty, yield_unit, dough_params, visibility)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PRIVATE')`,
            [id, req.user.organization_id, req.user.id, authorName(req.user), r.kind, r.name, r.type, r.description, r.servings, r.paton_g, r.flour_price, r.margin_pct, r.yield_qty, r.yield_unit, r.dough_params]
        );
        await saveIngredients(conn, id, (req.body || {}).ingredients);
        await ecrireAllergenes(conn, id, req.body || {});
        await ecrireObjectif(conn, id, req.body || {});
        res.status(201).json({ data: { id } });
    } catch (err) {
        if (noTable(err)) return res.status(422).json({ message: 'Espace recettes non initialisé (migration 071).' });
        console.error('Erreur création recette :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

/**
 * PUT /api/recipes/:id — met à jour. L'AUTEUR modifie la sienne ; un MEMBRE qui MODÈRE
 * (droitEcritureFiche) modifie celle d'un autre pour la corriger — même règle que la suppression
 * (demandé le 2026-10-15). Bornée à l'organisme.
 */
const updateRecipe = async (req, res) => {
    try {
        const conn = db.promise();
        const { trouvee, moderation, autorise } = await droitEcritureFiche(conn, req.params.id, req.user);
        if (!trouvee) return res.status(404).json({ message: 'Recette introuvable.' });
        if (!autorise) return res.status(403).json({ message: 'Seul l\'auteur, ou la modération, peut modifier cette fiche.' });
        const refusNom = refusNomFiche(req.body);
        if (refusNom) return res.status(422).json({ message: refusNom });
        const refus = refusPrixFiche(req.body || {});
        if (refus) return res.status(422).json({ message: refus });
        const r = normRecipe(req.body || {});
        if (r.dough_params && r.dough_params.length > DP_MAX) return res.status(422).json({ message: PARAMS_TROP_LONGS });
        // On NE touche PAS à `visibility` : une fiche reste partagée, et une fiche RETIRÉE par la
        // modération (repassée en privée) ne se republie pas d'elle-même au prochain enregistrement.
        // Bornée à l'organisme (défense en profondeur, comme la suppression).
        await conn.query(
            `UPDATE recipe SET kind=?, name=?, type=?, description=?, servings=?, paton_g=?, flour_price=?, margin_pct=?, yield_qty=?, yield_unit=?, dough_params=? WHERE id=? AND organization_id=?`,
            [r.kind, r.name, r.type, r.description, r.servings, r.paton_g, r.flour_price, r.margin_pct, r.yield_qty, r.yield_unit, r.dough_params, req.params.id, req.user.organization_id]
        );
        await saveIngredients(conn, req.params.id, (req.body || {}).ingredients);
        await ecrireAllergenes(conn, req.params.id, req.body || {});
        await ecrireObjectif(conn, req.params.id, req.body || {});
        // Corriger la fiche d'un AUTRE laisse une trace, comme tout geste de modération.
        if (moderation) logAudit(req, 'recipe.update', 'Recipe', req.params.id, { libelle: r.name });
        res.json({ data: { id: req.params.id } });
    } catch (err) {
        console.error('Erreur mise à jour recette :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

/** DELETE /api/recipes/:id — supprime (auteur uniquement). */
/**
 * DELETE /api/recipes/:id — supprime une fiche. L'AUTEUR supprime la sienne ; un MEMBRE qui MODÈRE
 * (peutModerer) supprime celle d'un autre pour la retirer de la Communauté — et elle part ALORS de
 * partout, y compris des fiches de son auteur (décidé le 2026-10-14 : la modération supprime, elle
 * ne se contente plus de dépublier). Bornée à l'organisme : jamais la fiche d'une autre école.
 */
const deleteRecipe = async (req, res) => {
    try {
        const conn = db.promise();
        const orgId = req.user.organization_id;
        // Auteur, organisme ET nom lus AVANT : une fiche effacée ne se nomme plus au journal (migration 186).
        const [[cur]] = await conn.query('SELECT author_user_id, organization_id, name FROM recipe WHERE id = ?', [req.params.id]);
        if (!cur) return res.status(404).json({ message: 'Recette introuvable.' });
        const estAuteur = cur.author_user_id === req.user.id;
        // La modération ne vaut que DANS son organisme — un garde-fou, même si la fiche vient d'ailleurs.
        const moderation = !estAuteur && cur.organization_id === orgId && await peutModerer(req.user);
        if (!estAuteur && !moderation) {
            return res.status(403).json({ message: 'Seul l\'auteur, ou la modération, peut supprimer cette fiche.' });
        }
        await conn.query('DELETE FROM recipe WHERE id = ? AND organization_id = ?', [req.params.id, orgId]);
        // Supprimer la fiche d'un AUTRE (modération) laisse une trace, comme tout geste de modération.
        if (moderation) logAudit(req, 'recipe.delete', 'Recipe', req.params.id, { libelle: cur.name });
        res.json({ success: true });
    } catch (err) {
        console.error('Erreur suppression recette :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

/* PARTAGE OPT-IN — rétabli le 2026-12-09 (enregistrer ≠ publier). Une fiche naît PRIVÉE
   (createRecipe) ; par ce geste, l'AUTEUR la met sur la Communauté ou l'en retire. Réservé à
   l'auteur de SA fiche — la MODÉRATION, elle, ne dépublie pas, elle SUPPRIME (deleteRecipe,
   ci-dessus, décidé le 2026-10-14). Aucune migration : la colonne `visibility` existe déjà.
   PATCH /api/recipes/:id/partage { partagee: bool } */
const setRecipeShared = async (req, res) => {
    try {
        const conn = db.promise();
        const orgId = req.user.organization_id;
        const [[cur]] = await conn.query('SELECT author_user_id, organization_id, name FROM recipe WHERE id = ?', [req.params.id]);
        if (!cur) return res.status(404).json({ message: 'Recette introuvable.' });
        // SEUL l'auteur publie/retire SA fiche (dans son organisme). Un tiers — modération comprise —
        // n'a pas à basculer la visibilité : la modération retire en SUPPRIMANT (deleteRecipe).
        if (cur.author_user_id !== req.user.id || cur.organization_id !== orgId) {
            return res.status(403).json({ message: 'Seul l\'auteur peut partager ou retirer sa fiche.' });
        }
        const partagee = !!(req.body && req.body.partagee);
        const visibility = partagee ? 'SHARED' : 'PRIVATE';
        await conn.query('UPDATE recipe SET visibility = ? WHERE id = ? AND organization_id = ?', [visibility, req.params.id, orgId]);
        logAudit(req, partagee ? 'recipe.share' : 'recipe.unshare', 'Recipe', req.params.id, { libelle: cur.name });
        res.json({ success: true, visibility });
    } catch (err) {
        console.error('Erreur partage recette :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

/** GET /api/recipes/author/:userId — profil public d'un auteur (même organisme, ayant partagé). */
const authorProfile = async (req, res) => {
    try {
        const conn = db.promise();
        const uid = req.params.userId;
        /* BORNÉ À L'ORGANISME (audit du 2026-10-07) : sans ce filtre, le nom d'un compte de N'IMPORTE
           QUEL organisme fuyait sur simple identifiant. Un auteur de fiche partagée est forcément du
           même organisme (la requête des fiches ci-dessous l'exige), donc le filtre ne ferme rien de
           légitime et rend 404 un identifiant d'ailleurs. */
        const [[u]] = await conn.query(
            'SELECT first_name, last_name, email, phone FROM user WHERE id = ? AND organization_id = ?',
            [uid, req.user.organization_id]);
        if (!u) return res.status(404).json({ message: 'Auteur introuvable.' });
        const [[sc]] = await conn.query(
            "SELECT COUNT(*) AS n FROM recipe WHERE author_user_id = ? AND visibility = 'SHARED' AND organization_id = ?",
            [uid, req.user.organization_id]);
        let avatar = null, likes = 0, company = null, phone = null, email = null, badges = [], done = 0;
        let cadre = null, cadres_ex = [];
        try {
            const [[lr]] = await conn.query('SELECT avatar, levels, completed_levels FROM learner WHERE user_id = ? LIMIT 1', [uid]);
            if (lr) {
                avatar = lr.avatar;
                // Nombre de formations terminées → CADRE de parcours affiché dans la Communauté.
                // On envoie le COMPTE, jamais la liste : le parcours détaillé d'un tiers ne
                // regarde personne.
                done = String(lr.completed_levels || '').split(',').map((t) => t.trim()).filter(Boolean).length;
                // Badges (niveaux de formation) — TOUJOURS visibles (non désactivables).
                const set = new Set(String(lr.levels || '').split(',').map((s) => s.trim()).filter(Boolean));
                if (set.size) {
                    const [progs] = await conn.query('SELECT code, level, title, color FROM training_program WHERE organization_id = ? AND active = 1', [req.user.organization_id]);
                    const byBadge = new Map();
                    for (const p of progs) { const b = (p.level && String(p.level).trim()) || p.code; if (b) byBadge.set(b, p); if (p.code) byBadge.set(p.code, p); }
                    badges = [...set].map((code) => { const p = byBadge.get(code); return { code: p ? p.code : code, color: p ? p.color : null, title: p ? p.title : null }; });
                }
            }
        } catch (e) { if (!noTable(e)) throw e; }
        try {
            const [[lk]] = await conn.query(
                'SELECT COUNT(*) AS n FROM recipe_like rl JOIN recipe r ON r.id = rl.recipe_id WHERE r.author_user_id = ? AND r.organization_id = ?',
                [uid, req.user.organization_id]);
            likes = lk.n;
        } catch (e) { if (!noTable(e)) throw e; }
        // Champs optionnels selon la visibilité choisie par l'auteur (entreprise / téléphone / e-mail).
        try {
            const [[lv]] = await conn.query('SELECT id, company_id, phone, email, profile_visibility FROM learner WHERE user_id = ? LIMIT 1', [uid]);
            if (lv) {
                let v = lv.profile_visibility; if (typeof v === 'string') { try { v = JSON.parse(v); } catch { v = null; } }
                v = v || {};
                if (v.company !== false && lv.company_id) { const [[c]] = await conn.query('SELECT name FROM company WHERE id = ?', [lv.company_id]); company = (c && c.name) || null; }
                // Mêmes sources que l'onglet « Mes infos » : e-mail = compte utilisateur, téléphone = stagiaire (repli utilisateur).
                if (v.phone === true) phone = lv.phone || u.phone || null;
                if (v.email === true) email = u.email || lv.email || null;
            }
        } catch (e) { if (!noTable(e)) throw e; }
        // Cadres — requête à part, la migration 113 peut ne pas être jouée (cf. listShared).
        try {
            const [[lc]] = await conn.query('SELECT cadre, cadres_exclusifs FROM learner WHERE user_id = ? LIMIT 1', [uid]);
            if (lc) { cadre = lc.cadre || null; cadres_ex = listeCadres(lc.cadres_exclusifs); }
        } catch (e) { if (!noTable(e)) throw e; }
        /* Le PERSONNEL de l'organisme n'a pas de fiche `learner` : sa fenêtre de profil sortait
         * donc sans avatar ni cadre, alors qu'il en porte partout ailleurs depuis la migration
         * 126. Le cadre « École » est en outre déclaré POSSÉDÉ — il tient au rôle, pas à une
         * formation, et sans cela l'écran le rejette à la lecture (`cadrePorteDe`). */
        try {
            const [[uc]] = await conn.query('SELECT avatar, cadre FROM user WHERE id = ? LIMIT 1', [uid]);
            if (uc) {
                if (!avatar) avatar = uc.avatar || null;
                if (!cadre) cadre = uc.cadre || null;
                if (uc.cadre === CADRE_PERSONNEL) cadres_ex = [...cadres_ex, CADRE_PERSONNEL];
            }
        } catch (e) { if (!noTable(e)) throw e; } // migration 126 non jouée
        const name = [u.first_name, u.last_name].filter(Boolean).join(' ').trim() || 'Stagiaire';
        res.json({ data: { id: uid, name, avatar, done, cadre, cadres_ex, shared_count: sc.n, likes_received: likes, company, phone, email, badges } });
    } catch (err) {
        console.error('Erreur profil auteur :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

/** POST /api/recipes/:id/like — bascule le « j'aime » de l'utilisateur ; renvoie l'état + compteur. */
const toggleLike = async (req, res) => {
    try {
        const conn = db.promise();
        const r = await accessibleRecipe(conn, req.params.id, req.user);
        if (r === null) return res.status(404).json({ message: 'Recette introuvable.' });
        if (r === false) return res.status(403).json({ message: 'Accès refusé.' });
        const [[had]] = await conn.query('SELECT 1 AS l FROM recipe_like WHERE recipe_id = ? AND user_id = ?', [req.params.id, req.user.id]);
        if (had) await conn.query('DELETE FROM recipe_like WHERE recipe_id = ? AND user_id = ?', [req.params.id, req.user.id]);
        else await conn.query('INSERT IGNORE INTO recipe_like (recipe_id, user_id) VALUES (?, ?)', [req.params.id, req.user.id]);
        const [[lc]] = await conn.query('SELECT COUNT(*) AS n FROM recipe_like WHERE recipe_id = ?', [req.params.id]);
        res.json({ data: { liked: !had, like_count: lc.n } });
    } catch (err) {
        if (noTable(err)) return res.status(422).json({ message: 'Interactions non initialisées (migration 074).' });
        console.error('Erreur like recette :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

/** POST /api/recipes/:id/comments — ajoute un commentaire ; renvoie le commentaire créé. */
const addComment = async (req, res) => {
    try {
        const conn = db.promise();
        const body = String((req.body || {}).body || '').trim().slice(0, 2000);
        if (!body) return res.status(422).json({ message: 'Commentaire vide.' });
        const r = await accessibleRecipe(conn, req.params.id, req.user);
        if (r === null) return res.status(404).json({ message: 'Recette introuvable.' });
        if (r === false) return res.status(403).json({ message: 'Accès refusé.' });
        const id = crypto.randomUUID();
        // Nom réel (Nom Prénom) depuis le compte, plutôt que le repli e-mail de req.user.
        const [[au]] = await conn.query('SELECT first_name AS f, last_name AS l FROM user WHERE id = ?', [req.user.id]);
        const name = (au ? [au.f, au.l].filter(Boolean).join(' ').trim() : '') || authorName(req.user);
        await conn.query('INSERT INTO recipe_comment (id, recipe_id, user_id, author_name, body) VALUES (?, ?, ?, ?, ?)',
            [id, req.params.id, req.user.id, name, body]);
        res.status(201).json({ data: { id, user_id: req.user.id, author_name: name, body, mine: true } });
    } catch (err) {
        if (noTable(err)) return res.status(422).json({ message: 'Interactions non initialisées (migration 074).' });
        console.error('Erreur commentaire recette :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

/** PUT /api/recipes/:id/comments/:cid — modifie son propre commentaire. */
const updateComment = async (req, res) => {
    try {
        const conn = db.promise();
        const body = String((req.body || {}).body || '').trim().slice(0, 2000);
        if (!body) return res.status(422).json({ message: 'Commentaire vide.' });
        const [[c]] = await conn.query('SELECT user_id, author_name FROM recipe_comment WHERE id = ? AND recipe_id = ?', [req.params.cid, req.params.id]);
        if (!c) return res.status(404).json({ message: 'Commentaire introuvable.' });
        if (c.user_id !== req.user.id) return res.status(403).json({ message: 'Seul l\'auteur peut modifier.' });
        await conn.query('UPDATE recipe_comment SET body = ? WHERE id = ?', [body, req.params.cid]);
        res.json({ data: { id: req.params.cid, user_id: req.user.id, author_name: c.author_name, body, mine: true } });
    } catch (err) {
        console.error('Erreur modification commentaire :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

/**
 * DELETE /api/recipes/:id/comments/:cid — son propre commentaire, ou celui d'un autre en
 * MODÉRATION.
 *
 * La modération s'arrêtait aux publications d'entraide : le fil de commentaires d'une fiche,
 * lui, n'était retirable que par son auteur. Or c'est exactement le même fil public, avec les
 * mêmes dérapages possibles, et l'école n'avait aucun moyen d'y retirer quoi que ce soit —
 * sinon supprimer la fiche entière, ce qui punit son auteur pour le commentaire d'un tiers.
 */
const deleteComment = async (req, res) => {
    try {
        const conn = db.promise();
        const [[c]] = await conn.query('SELECT user_id FROM recipe_comment WHERE id = ? AND recipe_id = ?', [req.params.cid, req.params.id]);
        if (!c) return res.status(404).json({ message: 'Commentaire introuvable.' });
        if (c.user_id !== req.user.id && !await peutModerer(req.user)) {
            return res.status(403).json({ message: 'Seul l\'auteur, ou la modération, peut supprimer.' });
        }
        await conn.query('DELETE FROM recipe_comment WHERE id = ?', [req.params.cid]);
        res.json({ success: true });
    } catch (err) {
        console.error('Erreur suppression commentaire :', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

/**
 * POST /api/recipes/:id/read — « j'ai ouvert cette fiche ».
 *
 * Éteint le halo « nouveaux commentaires » de CETTE fiche, et fait retomber d'autant la
 * pastille du menu. Posé à l'ouverture de la modale détail, là où les commentaires
 * s'affichent vraiment : c'est le seul moment où « lu » n'est pas un mensonge.
 *
 * ON DUPLICATE KEY UPDATE plutôt qu'un INSERT IGNORE : rouvrir une fiche doit remonter la
 * date, sinon seule la toute première ouverture compterait et les commentaires suivants
 * resteraient signalés à vie.
 *
 * Répond 200 même en échec : rater ce marquage laisse un halo de trop, ce qui ne justifie
 * pas d'interrompre la lecture. Sans la migration 107, la table manque et on dégrade.
 */
const markRecipeRead = async (req, res) => {
    try {
        await db.promise().query(
            `INSERT INTO recipe_read (recipe_id, user_id) VALUES (?, ?)
             ON DUPLICATE KEY UPDATE read_at = NOW()`,
            [req.params.id, req.user.id]
        );
        res.json({ data: { ok: true } });
    } catch (err) {
        if (!noTable(err)) console.error('Erreur marquage fiche lue :', err);
        res.json({ data: { ok: false } }); // migration 107 non jouée
    }
};

module.exports = { markRecipeRead, searchCatalog, catalogFamilies, catalogBrands, listMine, listShared, listComponents, getRecipe, createRecipe, updateRecipe, deleteRecipe, setRecipeShared, authorProfile, toggleLike, addComment, updateComment, deleteComment };
