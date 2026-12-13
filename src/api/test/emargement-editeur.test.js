/**
 * LA FEUILLE D'ÉMARGEMENT ÉDITÉE COMME UN DOCUMENT — chemin `body_html` (2026-12-10).
 *
 * Quand un modèle de feuille porte un `body_html`, le moteur rend CE corps (texte libre + jetons +
 * le bloc {#Emargement} où se pose la grille) dans la MÊME coquille CSS que la feuille par défaut —
 * donc la grille, pièce de preuve Qualiopi, s'y rend à l'identique. Sans `body_html`, repli strict
 * sur la mise en page historique (gelée par emargement-moteur.test.js).
 *
 * CE QUI SE JOUE ICI (CLAUDE.md § 3) : la grille est injectée APRÈS le remplissage des jetons, via
 * une sentinelle, pour qu'aucune passe générique ne réécrive ses tableaux calibrés pour LibreOffice.
 * Les tests vérifient donc que la grille ressort EXACTEMENT comme `renderGrilleEmargement` la produit,
 * qu'aucune sentinelle ne fuit, et que la grille atterrit au niveau bloc (jamais dans un <p>).
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { renderEmargementHtml, renderGrilleEmargement, contexteEmargement, feuilleExemple, injecterSentinelleEmargement, interligneParDefaut, MARQUEUR_GRILLE } = require('../lib/emargement.js');

const ORG = { legal_name: 'École Pizza', nda: '76650098965', address: '101 rue Alsace Lorraine', zip_code: '65300', town: 'LANNEMEZAN', signature_image: null, logo_image: null };
const JOUR = '2026-03-12';
const args = (config) => feuilleExemple({ org: ORG, config, aujourdHui: JOUR });
const rendre = (config) => renderEmargementHtml(args(config));

// Un corps « comme un document » : titre, intro avec jetons, le bloc grille, un pied daté.
const CORPS = `<h1>Feuille {Code}</h1><p>Formation : {Formation}. {Dates}.</p><p>${MARQUEUR_GRILLE}</p><p>Fait le {Date}.</p>`;

test('sans body_html : repli STRICT sur la mise en page par défaut', () => {
    const a = args({ density: 'compact' });
    assert.equal(renderEmargementHtml(a), contexteEmargement(a).defautHtml);
});

test('avec body_html : la grille est injectée, INTACTE, exactement celle de renderGrilleEmargement', () => {
    const a = args({ body_html: CORPS });
    const out = renderEmargementHtml(a);
    const grille = renderGrilleEmargement(a);
    assert.ok(out.includes(grille), 'la grille doit figurer telle quelle (styles en ligne non réécrits)');
    assert.ok(!out.includes('\u0000'), 'aucune sentinelle ne doit subsister dans la sortie');
});

test('avec body_html : les jetons se résolvent (texte brut et bloc entourant)', () => {
    const a = args({ body_html: CORPS });
    const out = renderEmargementHtml(a);
    const jetons = contexteEmargement(a).jetons;
    assert.ok(!out.includes('{Code}') && !out.includes('{Formation}') && !out.includes('{Date}'), 'aucun jeton ne doit rester en accolades');
    assert.ok(out.includes('EXEMPLE'), '{Code} doit devenir le code de la formation');
    assert.ok(out.includes(jetons.Date), '{Date} doit devenir la date figée de la feuille');
    assert.ok(out.includes('Feuille EXEMPLE'), 'le titre libre doit être conservé et rempli');
});

test('avec body_html : la grille est au niveau BLOC, jamais enfermée dans un <p>', () => {
    const out = rendre({ body_html: CORPS });
    assert.ok(!out.includes(`<p>${MARQUEUR_GRILLE}</p>`), 'le paragraphe du marqueur doit être remplacé en entier');
    assert.ok(!/<p[^>]*>\s*<table/i.test(out), 'aucun <table> ne doit ouvrir à l’intérieur d’un <p>');
});

test('garde-fou : un body_html SANS bloc grille reçoit quand même la grille (pièce de preuve)', () => {
    const a = args({ body_html: '<h1>Oubli du bloc</h1><p>Rien ici.</p>' });
    const out = renderEmargementHtml(a);
    assert.ok(out.includes(renderGrilleEmargement(a)), 'la grille doit être ajoutée même si le modèle a perdu son bloc');
});

test('la coquille CSS de la feuille est réutilisée (classes de la grille présentes) et pilote l’orientation', () => {
    const paysage = rendre({ body_html: CORPS, orientation: 'landscape' });
    const portrait = rendre({ body_html: CORPS, orientation: 'portrait' });
    assert.ok(paysage.includes('@page{size:297mm 210mm'), 'paysage => A4 paysage');
    assert.ok(portrait.includes('@page{size:210mm 297mm'), 'portrait => A4 portrait');
    assert.ok(paysage.includes('td.tete{') && paysage.includes('td .hr{'), 'les classes de la grille doivent être définies dans la coquille');
    assert.ok(paysage.includes('.doc-emarg'), 'la prose de l’éditeur doit être habillée (mais hors grille)');
});

test('{Logo} : rend le logo de l’organisme en <img> (puce ou texte), vide s’il n’y en a pas', () => {
    const corps = `<p><span data-token="Logo" data-label="Logo">Logo</span> et {Logo}</p><p>${MARQUEUR_GRILLE}</p>`;
    const avec = renderEmargementHtml(feuilleExemple({ org: { ...ORG, logo_image: 'data:image/png;base64,ABCD' }, config: { body_html: corps }, aujourdHui: JOUR }));
    assert.ok((avec.match(/<img src="data:image\/png;base64,ABCD"/g) || []).length === 2, 'puce ET texte {Logo} deviennent une <img>');
    assert.ok(!avec.includes('{Logo}') && !avec.includes('data-token="Logo"'), 'ni le marqueur ni la puce ne restent');
    const sans = rendre({ body_html: corps }); // ORG n’a pas de logo (les data: restantes sont les signatures de la grille)
    assert.ok(!sans.includes('{Logo}') && !sans.includes('data-token="Logo"') && !sans.includes('base64,ABCD'), 'sans logo : marqueur et puce consommés, aucune image de logo');
});

test('{Cachet} : rend la signature/cachet de l’organisme en <img> (puce ou texte), coupé par show_stamp', () => {
    // 'Q0FDSEVU' ("CACHET") n’est pas un vrai PNG : decrypt le rend tel quel, rognerSignature aussi,
    // ajuster retombe sur la boîte entière — on vérifie l’INJECTION, pas le dimensionnement pixel.
    const corps = `<p><span data-token="Cachet" data-label="Cachet / signature">Cachet</span> et {Cachet}</p><p>${MARQUEUR_GRILLE}</p>`;
    const orgSig = { ...ORG, signature_image: 'data:image/png;base64,Q0FDSEVU' };
    const avec = renderEmargementHtml(feuilleExemple({ org: orgSig, config: { body_html: corps, show_stamp: true }, aujourdHui: JOUR }));
    assert.ok((avec.match(/<img src="data:image\/png;base64,Q0FDSEVU"/g) || []).length === 2, 'puce ET texte {Cachet} deviennent une <img> du cachet');
    assert.ok(!avec.includes('{Cachet}') && !avec.includes('data-token="Cachet"'), 'ni le marqueur ni la puce ne restent');
    // La case « Intégrer la signature/cachet » décochée coupe le cachet, MÊME en document (le jeton se vide).
    const coupe = renderEmargementHtml(feuilleExemple({ org: orgSig, config: { body_html: corps, show_stamp: false }, aujourdHui: JOUR }));
    assert.ok(!coupe.includes('base64,Q0FDSEVU'), 'show_stamp décoché : aucun cachet, même si le jeton est posé');
    assert.ok(!coupe.includes('{Cachet}') && !coupe.includes('data-token="Cachet"'), 'le marqueur et la puce sont consommés quand même');
    // Aucune signature enregistrée : le jeton ne rend rien (et ne laisse pas d’accolades).
    const sans = renderEmargementHtml(feuilleExemple({ org: ORG, config: { body_html: corps, show_stamp: true }, aujourdHui: JOUR }));
    assert.ok(!sans.includes('{Cachet}') && !sans.includes('data-token="Cachet"'), 'sans signature : marqueur et puce consommés, rien d’imprimé');
});

test('interligne : le réglage de l’éditeur est HONORÉ au rendu (pas écrasé par le CSS de prose)', () => {
    // Sous LibreOffice une règle de CLASSE (.doc-emarg p) l’emporte sur le style EN LIGNE du <p> (§ 3) :
    // l’interligne choisi dans l’éditeur restait sans effet. Aucune règle .doc-emarg p ne doit donc fixer
    // l’interligne, et chaque paragraphe porte le sien EN LIGNE — celui de l’éditeur, ou la valeur par défaut.
    const out = rendre({ body_html: `<p style="line-height: 2">Serré ? non, 2.</p><p>Défaut.</p><p>${MARQUEUR_GRILLE}</p>` });
    assert.ok(!/\.doc-emarg p\s*\{[^}]*line-height/.test(out), 'aucune règle .doc-emarg p ne doit fixer l’interligne');
    assert.ok(out.includes('<p style="line-height: 2">Serré ? non, 2.</p>'), 'l’interligne 2 choisi dans l’éditeur est conservé');
    assert.ok(/<p style="line-height:1\.35">\s*Défaut\.<\/p>/.test(out), 'un paragraphe sans interligne reçoit la valeur par défaut EN LIGNE');
});

test('interligneParDefaut : pose 1.35 EN LIGNE, sans toucher un <p> qui a déjà son interligne', () => {
    assert.equal(interligneParDefaut('<p>Rien.</p>'), '<p style="line-height:1.35">Rien.</p>');
    assert.equal(interligneParDefaut('<p style="line-height: 1.8">Déjà.</p>'), '<p style="line-height: 1.8">Déjà.</p>', 'un interligne déjà posé est intact');
    assert.equal(interligneParDefaut('<p style="text-align:center">Centré.</p>'), '<p style="line-height:1.35;text-align:center">Centré.</p>', 'fusionné en tête d’un style existant');
    assert.ok(!/line-height/.test(interligneParDefaut('<h1>Titre</h1>')), 'les titres ne sont pas touchés (leur interligne passe déjà)');
});

test('injecterSentinelleEmargement : un paragraphe-marqueur isolé est remplacé EN ENTIER', () => {
    const r = injecterSentinelleEmargement('<p>Intro</p><p>{#Emargement}</p><p>Fin</p>');
    assert.ok(r.includes('<p>Intro</p>') && r.includes('<p>Fin</p>'), 'les paragraphes voisins sont préservés');
    assert.ok(!r.includes('{#Emargement}') && !r.includes('<p>\u0000'), 'le <p> du marqueur disparaît, pas seulement son texte');
    assert.ok(r.includes('\u0000'), 'une sentinelle prend sa place');
});

test('injecterSentinelleEmargement : un marqueur au fil du texte est remplacé sur place', () => {
    const r = injecterSentinelleEmargement('avant {#Emargement} après');
    assert.ok(!r.includes('{#Emargement}') && r.includes('\u0000'), 'le marqueur nu est remplacé');
    assert.ok(r.includes('avant ') && r.includes(' après'), 'le texte autour reste');
});

test('injecterSentinelleEmargement : un span enrobant le marqueur est pris en compte', () => {
    const r = injecterSentinelleEmargement(`<p><span data-token="bloc-emarg">${MARQUEUR_GRILLE}</span></p>`);
    assert.ok(!r.includes('{#Emargement}') && !r.includes('<p>'), 'le paragraphe est remplacé en entier');
    assert.ok(r.includes('\u0000'), 'une sentinelle prend sa place');
});

test('le contrôleur refuse À L’ENREGISTREMENT un corps démesuré (422), à la création ET à la mise à jour', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'controllers', 'emargementTemplate.controller.js'), 'utf8');
    assert.ok(/MAX_BODY_HTML\s*=\s*\d+/.test(src), 'un plafond de taille est défini');
    assert.ok((src.match(/corpsTropGros\(req\.body\?\.config\)/g) || []).length >= 2, 'le garde-fou est appelé des deux côtés (création + mise à jour)');
});
