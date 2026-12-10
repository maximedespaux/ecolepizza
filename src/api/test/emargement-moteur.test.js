/**
 * LE MOTEUR DE LA FEUILLE D'ÉMARGEMENT — refactor du 2026-12-10 (« éditer la feuille comme un
 * document, la grille devenant un bloc »).
 *
 * POURQUOI CE GEL. La feuille est une pièce de preuve Qualiopi / financeur : sa mise en page par
 * défaut ne doit pas bouger d'un octet quand on extrait la grille pour pouvoir l'insérer dans un
 * document éditable. `renderEmargementHtml` rend une CHAÎNE HTML (LibreOffice n'entre en jeu
 * qu'ensuite, dans `htmlToPdf`) : on peut donc la figer exactement, sans rendu PDF, pour trois
 * mises en page (paysage par défaut, portrait, et une « riche » : colonnes perso + ligne organisme
 * + pied personnalisé). Les fixtures ont été produites par le code AVANT le refactor.
 *
 * LE CONTRAT QUI COMPTE LE PLUS : `renderGrilleEmargement` (la grille seule, pour le futur bloc
 * {#Émargement}) doit être EXACTEMENT la grille incluse dans la sortie complète — un seul calcul,
 * jamais deux. CLAUDE.md § 3 l'a payé cher une fois (la requête des intervenants « vivait en
 * double », et l'aperçu ne ressemblait plus au PDF). Si la grille se dédoublait, cet assert rougit.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { renderEmargementHtml, renderGrilleEmargement, contexteEmargement, feuilleExemple } = require('../lib/emargement.js');

// Entrées FIGÉES, identiques à celles qui ont produit les fixtures (test/fixtures/emargement-*.html).
const ORG = { legal_name: 'École Pizza', nda: '76650098965', address: '101 rue Alsace Lorraine', zip_code: '65300', town: 'LANNEMEZAN', signature_image: null, logo_image: null };
const JOUR = '2026-03-12';
const CAS = {
    defaut: {},
    portrait: { orientation: 'portrait' },
    riche: { orientation: 'landscape', show_organization: true, density: 'compact',
        extra_columns: [{ label: 'Entreprise', text: '', side: 'before', width_mm: 28 }],
        footer_left: 'Fait à Lannemezan', footer_caption: 'Cachet', footer_mentions: 'Ligne A\nLigne B' },
};
const rendre = (config) => renderEmargementHtml(feuilleExemple({ org: ORG, config, aujourdHui: JOUR }));
const fixture = (nom) => fs.readFileSync(path.join(__dirname, 'fixtures', `emargement-${nom}.html`), 'utf8');

for (const [nom, config] of Object.entries(CAS)) {
    test(`gel : la feuille « ${nom} » rend exactement la mise en page de référence`, () => {
        assert.equal(rendre(config), fixture(nom), `La sortie de renderEmargementHtml (${nom}) a changé : si c'est voulu, régénérer test/fixtures/emargement-${nom}.html.`);
    });
}

test("la grille seule est EXACTEMENT celle de la feuille complète (un seul calcul, pas deux)", () => {
    for (const [nom, config] of Object.entries(CAS)) {
        const args = feuilleExemple({ org: ORG, config, aujourdHui: JOUR });
        const grille = renderGrilleEmargement(args);
        // La grille est un <table> ... </table> (thead + tbody) ; elle doit se retrouver TELLE QUELLE
        // dans la feuille complète — preuve que le bloc {#Émargement} et la feuille partagent le calcul.
        assert.ok(grille.startsWith('<table') && /<\/table>\s*$/.test(grille), `grille mal formée (${nom})`);
        assert.ok(rendre(config).includes(grille), `la grille (${nom}) n'est pas incluse telle quelle dans la feuille`);
    }
});

test("contexteEmargement expose la grille et les jetons scalaires", () => {
    const c = contexteEmargement(feuilleExemple({ org: ORG, config: {}, aujourdHui: JOUR }));
    assert.ok(typeof c.grilleHtml === 'string' && c.grilleHtml.includes('<table'), 'grilleHtml manquante');
    assert.ok(c.jetons && typeof c.jetons === 'object', 'jetons manquants');
    // Quelques jetons que le futur éditeur proposera, résolus depuis l'exemple.
    assert.equal(c.jetons.Formation, "Formation d'exemple");
    assert.equal(c.jetons.Code, 'EXEMPLE');
    assert.match(c.jetons.Durée || '', /5 jours/);
    assert.match(c.jetons.Dates || '', /du .* au /);
});

test("l'orientation pilote la taille de page @page", () => {
    assert.match(rendre({}), /@page\{size:297mm 210mm/, 'paysage par défaut');
    assert.match(rendre({ orientation: 'portrait' }), /@page\{size:210mm 297mm/, 'portrait');
});
