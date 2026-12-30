import { useEffect, useRef } from "react";
import { useEchap } from "./useEchap.js";

/* Les éléments qui peuvent recevoir le focus au clavier, pour le piège de tabulation. */
const FOCUSABLES = [
  "a[href]", "area[href]", "button:not([disabled])", "input:not([disabled])",
  "select:not([disabled])", "textarea:not([disabled])", '[tabindex]:not([tabindex="-1"])',
].join(",");

/**
 * Rend une fenêtre modale utilisable AU CLAVIER et au lecteur d'écran — dans l'esprit de
 * `useEchap` (il n'existe pas de composant Modal partagé, chaque écran recopie `.overlay`/`.modal`).
 *
 * À poser sur le conteneur `.modal`, QUI DOIT porter `role="dialog"`, `aria-modal="true"`, un nom
 * (`aria-label` ou `aria-labelledby`) et `tabIndex={-1}` :
 *
 *   const refModale = useModaleA11y(onClose);
 *   <div ref={refModale} className="modal" role="dialog" aria-modal="true" aria-label="…" tabIndex={-1}>
 *
 * Ce qu'il ajoute, et POURQUOI :
 *  • le focus ENTRE dans la fenêtre à l'ouverture — sur le conteneur, pour que le lecteur d'écran
 *    annonce le rôle et le nom —, au lieu de rester sur le bouton qui l'a ouverte, derrière le voile ;
 *  • Tab / Maj+Tab BOUCLENT à l'intérieur : sans ça la tabulation sort sous le voile, sur des
 *    commandes qu'on ne voit plus mais qui restent focusables ;
 *  • le focus REVIENT au déclencheur à la fermeture — on n'est pas renvoyé en haut de la page.
 *
 * `aria-modal="true"` dit DÉJÀ au lecteur d'écran que le reste de la page est inerte : on ne touche
 * donc pas à l'arbre autour, ce qui évite tout faux pas quand deux fenêtres se superposent.
 *
 * Échap est délégué à `useEchap` (capture sur `window`), dont la mécanique d'empilement — la
 * fenêtre du dessus reçoit la touche en premier et l'arrête — est déjà éprouvée.
 *
 * `actif` (défaut `true`) : pour une fenêtre qui se MONTE masquée puis s'affiche sans se remonter
 * (ConsentModal attend la réponse du serveur avant de se montrer). Le passer à `false` tant qu'elle
 * est cachée, à `true` quand elle paraît — sinon l'effet (deps `[actif]`) se serait exécuté pendant
 * la phase masquée, où il n'y a encore aucun conteneur à focaliser.
 */
export function useModaleA11y(onClose, actif = true) {
  const ref = useRef(null);
  useEchap(onClose, actif);
  useEffect(() => {
    if (!actif) return undefined;
    const el = ref.current;
    if (!el) return undefined;
    // À qui rendre le focus en partant : l'élément actif AVANT que la fenêtre ne s'ouvre.
    const ouvreur = document.activeElement;
    // Le conteneur porte tabIndex=-1 : focusable au code, hors de l'ordre de tabulation.
    el.focus();
    const piegeTab = (e) => {
      if (e.key !== "Tab") return;
      // `offsetParent` est nul pour un élément masqué (onglet caché, `display:none`) : on l'écarte.
      const f = Array.from(el.querySelectorAll(FOCUSABLES)).filter((n) => n.offsetParent !== null);
      if (!f.length) { e.preventDefault(); el.focus(); return; }
      const premier = f[0];
      const dernier = f[f.length - 1];
      // Depuis le conteneur, Maj+Tab doit boucler sur le dernier (sinon on sortirait derrière le voile).
      if (e.shiftKey && (document.activeElement === premier || document.activeElement === el)) {
        e.preventDefault(); dernier.focus();
      } else if (!e.shiftKey && document.activeElement === dernier) {
        e.preventDefault(); premier.focus();
      }
    };
    el.addEventListener("keydown", piegeTab);
    return () => {
      el.removeEventListener("keydown", piegeTab);
      // Rendre le focus, sauf si le déclencheur a disparu (fiche fermée en même temps que la fenêtre).
      if (ouvreur && typeof ouvreur.focus === "function" && document.contains(ouvreur)) ouvreur.focus();
    };
  }, [actif]);
  return ref;
}

export default useModaleA11y;
