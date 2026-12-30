import { useParams } from "react-router-dom";
import QuizModal from "../components/QuizModal.jsx";
import { takeQcmPublic, submitQcmPublic } from "../api/apiClient.js";

/**
 * Page PUBLIQUE (sans compte) d'une ÉVALUATION À FROID (migration 219).
 *
 * Le stagiaire ouvre le lien signé reçu par e-mail quelques mois après la fin de sa formation,
 * répond au QCM, et c'est tout — hors de l'application authentifiée. On réutilise TEL QUEL le
 * composant de passage du stagiaire (QuizModal), en lui injectant les appels PUBLICS autorisés par
 * le jeton du lien : aucune UI de QCM n'est dupliquée, et un lien invalide ou expiré s'affiche dans
 * la carte (message du serveur). Le QCM lui-même est le même document matérialisé que dans l'espace
 * (migration 163) : la réponse est donc rattachée au bon stagiaire et à la bonne formation.
 */
export default function QcmPublic() {
  const { token } = useParams();
  return (
    <QuizModal
      documentId={token}
      charger={takeQcmPublic}
      soumettre={submitQcmPublic}
      sansFermeture
      onClose={() => {}}
    />
  );
}
