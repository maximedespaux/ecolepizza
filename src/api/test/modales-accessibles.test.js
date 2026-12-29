/**
 * LES FENÊTRES VOLANTES DES ESPACES STAGIAIRE / ENTREPRISE, UTILISABLES AU CLAVIER.
 *
 * LE DÉFAUT, relevé lors de l'audit d'accessibilité (2026-12-29) : aucune des fenêtres modales
 * que peut ouvrir un stagiaire ou une entreprise n'était un vrai « dialogue » pour le clavier ni
 * pour le lecteur d'écran. Concrètement :
 *   · pas de `role="dialog"` ni d'`aria-modal` → le lecteur d'écran ne sait pas qu'une fenêtre
 *     s'est ouverte, ni que le reste de la page est devenu inerte ;
 *   · le focus RESTAIT sur le bouton qui avait ouvert la fenêtre, DERRIÈRE le voile → l'utilisateur
 *     au clavier ne « tombait » jamais dans la fenêtre ;
 *   · Tab / Maj+Tab s'échappaient SOUS le voile, sur des commandes invisibles mais focusables ;
 *   · à la fermeture, le focus repartait en haut de la page.
 * Un non-voyant ne pouvait donc ni signer un document, ni répondre à un QCM, ni changer son mot de
 * passe en autonomie — alors que SignatureModal, par exemple, n'exige PAS le tracé manuscrit
 * (nom + case suffisent), donc la signature électronique leur était en principe accessible.
 *
 * LE CORRECTIF : un seul hook partagé, `useModaleA11y(onClose)`, posé sur le conteneur `.modal` de
 * chaque fenêtre, qui déplace le focus DANS la fenêtre à l'ouverture, PIÈGE la tabulation, délègue
 * Échap à `useEchap` (dont la mécanique d'empilement est éprouvée) et REND le focus au déclencheur
 * à la fermeture. Le conteneur porte en plus `role="dialog"`, `aria-modal="true"`, un nom
 * (`aria-label`) et `tabIndex={-1}` (pour être focusable au code).
 *
 * CE TEST LIT LE SOURCE (comme popup-signature-centree, champs-partenaires…) et GÈLE ce contrat :
 * retirer le hook d'une de ces fenêtres, ou son `role="dialog"`, le fait rougir. Il ne couvre PAS
 * le comportement au clavier lui-même (DOM/navigateur) — celui-là se vérifie à la main avec un
 * lecteur d'écran — mais il garantit que le câblage est en place partout où il doit l'être.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const racine = path.join(__dirname, '..', '..', 'app/ui');
const lire = (rel) => fs.readFileSync(path.join(racine, rel), 'utf8');

/* Les fenêtres qu'un compte STAGIAIRE ou ENTREPRISE peut ouvrir (priorité fixée par l'école :
   l'accès externe d'abord, pas le back-office). Chacune doit être câblée au hook partagé. */
const FENETRES = [
  'components/SignatureModal.jsx',
  'components/DocumentViewModal.jsx',
  'components/QuizModal.jsx',
  'components/ConsentModal.jsx',
  'components/ProfileModal.jsx',
  'components/ChangePasswordModal.jsx',
  'components/PriseDePhoto.jsx',
];

for (const rel of FENETRES) {
  test(`${rel} est câblée au hook d'accessibilité des modales`, () => {
    const src = lire(rel);
    assert.match(src, /import \{ useModaleA11y \} from "\.\.\/lib\/useModaleA11y\.js";/,
      `${rel} doit importer useModaleA11y`);
    assert.match(src, /useModaleA11y\(/,
      `${rel} doit appeler useModaleA11y (focus piégé, Échap, retour du focus)`);
  });

  test(`${rel} : le conteneur .modal est un vrai dialogue (role, aria-modal, nom, focusable)`, () => {
    const src = lire(rel);
    assert.match(src, /role="dialog"/, `${rel} : le conteneur .modal doit porter role="dialog"`);
    assert.match(src, /aria-modal="true"/,
      `${rel} : aria-modal="true" dit au lecteur d'écran que le reste de la page est inerte`);
    assert.match(src, /aria-label[=\s]|aria-labelledby=/,
      `${rel} : le dialogue doit avoir un nom accessible (aria-label ou aria-labelledby)`);
    assert.match(src, /tabIndex=\{-1\}/,
      `${rel} : le conteneur doit être focusable au code (tabIndex={-1}) pour recevoir le focus à l'ouverture`);
  });
}

test('le hook partagé fait bien les quatre choses attendues', () => {
  const hook = lire('lib/useModaleA11y.js');
  // Échap délégué à useEchap (capture window + empilement déjà éprouvés), pas réimplémenté.
  assert.match(hook, /import \{ useEchap \} from "\.\/useEchap\.js";/,
    'le hook doit déléguer Échap à useEchap');
  assert.match(hook, /useEchap\(/, 'le hook doit appeler useEchap');
  // Le focus ENTRE dans la fenêtre à l'ouverture.
  assert.match(hook, /\.focus\(\)/, 'le hook doit déplacer le focus dans la fenêtre');
  // La tabulation est PIÉGÉE.
  assert.match(hook, /"Tab"/, 'le hook doit intercepter Tab pour piéger le focus');
  assert.match(hook, /preventDefault\(\)/, 'le piège de tabulation doit empêcher la sortie par défaut');
  // Le focus REVIENT au déclencheur : on mémorise l'élément actif avant d'ouvrir.
  assert.match(hook, /document\.activeElement/,
    'le hook doit mémoriser le déclencheur pour lui rendre le focus à la fermeture');
});

/* GARDE-FOU ANTI-DOUBLON : ProfileModal et PriseDePhoto appelaient `useEchap` directement avant
   le correctif. Comme le hook l'inclut déjà, un `useEchap(` resté en plus brancherait Échap DEUX
   fois (fermeture appelée deux fois). On vérifie qu'elles ne passent plus QUE par le hook. */
test('ProfileModal et PriseDePhoto ne branchent plus Échap en double', () => {
  for (const rel of ['components/ProfileModal.jsx', 'components/PriseDePhoto.jsx']) {
    const src = lire(rel);
    assert.doesNotMatch(src, /useEchap\(/,
      `${rel} ne doit plus appeler useEchap directement : le hook useModaleA11y s'en charge`);
    assert.doesNotMatch(src, /from "\.\.\/lib\/useEchap\.js"/,
      `${rel} ne doit plus importer useEchap directement`);
  }
});
