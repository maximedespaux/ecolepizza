/**
 * RELIRE UN ENVOI DÉJÀ PARTI (demandé le 2026-11-30).
 *
 * Le journal « Déjà envoyés » (migration 178) ne montrait que l'objet et le compte : l'école ne
 * pouvait plus revoir CE QU'ELLE AVAIT ÉCRIT à ses stagiaires. Le corps est pourtant en base
 * (`mail_envoi.corps`, écrit par l'envoi de groupe ET par la newsletter) : on le REND à la
 * demande, par les mêmes gabarits que l'envoi réel.
 *
 * CE QUE CES TESTS GÈLENT :
 *   · la lecture est BORNÉE À L'ORGANISME — l'envoi comme les noms des destinataires ; sans ça,
 *     un identifiant deviné rendrait le courrier d'une AUTRE école, et sa liste d'adresses ;
 *   · le message est rendu par les VRAIS gabarits (`messageGroupeEmail`, `pourApercu`), pas
 *     reconstruit à côté — sinon on montrerait un e-mail que personne n'a reçu ;
 *   · l'écran ouvre le contenu d'un clic, dans une iframe en BAC À SABLE (c'est du HTML stocké) ;
 *   · un identifiant introuvable répond 404, pas le premier venu.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const API = path.join(__dirname, '..');
const UI = path.join(API, '..', 'app', 'ui');
const lire = (p) => fs.readFileSync(p, 'utf8');
/* Le corps de getEnvoi seul, pour que les assertions portent sur CETTE route et pas sur l'aperçu
   (qui partage `messageGroupeEmail`/`pourApercu`). */
function corpsFonction(src, nom) {
    const i = src.indexOf(`const ${nom} =`);
    assert.ok(i >= 0, `fonction ${nom} introuvable`);
    const j = src.indexOf('\nconst ', i + 1);
    return src.slice(i, j === -1 ? undefined : j);
}

const CTRL = lire(path.join(API, 'controllers', 'mailing.controller.js'));
const ROUTES = lire(path.join(API, 'routes', 'mailing.routes.js'));
const CLIENT = lire(path.join(UI, 'api', 'apiClient.js'));
const MAILING = lire(path.join(UI, 'pages', 'Mailing.jsx'));

test("la lecture d'un envoi est bornée à l'organisme — l'envoi ET les destinataires", () => {
    const f = corpsFonction(CTRL, 'getEnvoi');
    // L'envoi lui-même : jamais par le seul identifiant.
    assert.match(f, /WHERE e\.id = \? AND e\.organization_id = \?/,
        "l'envoi se lit par (id, organisation), jamais par l'id seul");
    // Les noms des destinataires : la même borne, sinon on listerait les stagiaires d'une autre école.
    assert.match(f, /FROM learner WHERE id IN \(\$\{places\}\) AND organization_id = \?/,
        'les destinataires nommés restent dans leur organisme');
    assert.match(f, /status\(404\)[\s\S]*Envoi introuvable/, 'un id inconnu répond 404');
});

test('le message est rendu par les VRAIS gabarits, pas reconstruit', () => {
    const f = corpsFonction(CTRL, 'getEnvoi');
    assert.match(f, /rendre\(e\.corps/, 'on part du corps STOCKÉ');
    assert.match(f, /chargerImages\(/, 'les images de la bibliothèque sont rechargées');
    assert.match(f, /modeles\.messageGroupeEmail\(/, 'le même gabarit que l\'envoi');
    assert.match(f, /pourApercu: true/, 'images en data: pour une iframe en bac à sable');
});

test('la route GET /envois/:id existe et reste réservée à l\'administration', () => {
    assert.match(ROUTES, /router\.get\('\/envois\/:id', authorizeRoles\(\.\.\.ADMIN_ROLES\), getEnvoi\)/);
    assert.match(ROUTES, /getEnvois, getEnvoi\b/, 'getEnvoi est bien importé');
});

test('le client appelle /mailing/envois/:id', () => {
    assert.match(CLIENT, /export function getEnvoiMail\(id\)\s*\{\s*return request\(`\/mailing\/envois\/\$\{id\}`\)/);
});

test("l'écran ouvre le contenu d'un clic, dans une iframe en bac à sable", () => {
    assert.match(MAILING, /className="mail-journal-ligne"[\s\S]*onClick=\{\(\) => ouvrirEnvoi\(e\.id\)\}/,
        'chaque ligne du journal est un bouton qui ouvre son envoi');
    assert.match(MAILING, /async function ouvrirEnvoi\([\s\S]*getEnvoiMail\(id\)/,
        'ouvrirEnvoi charge le contenu depuis le serveur');
    assert.match(MAILING, /<iframe title="Message envoyé" sandbox="" srcDoc=\{vu\.html\} \/>/,
        'le HTML stocké est rendu en bac à sable, sans origine ni cookie');
});
