import React, { useContext, useState, useEffect } from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter, Routes, Route, Navigate, Outlet } from "react-router-dom";
import { ThemeProvider } from "./context/ThemeContext.jsx";
import { UserProvider, UserContext } from "./context/UserContext.jsx";
import { EspaceContext } from "./context/EspaceContext.jsx";
import { landingPath, navAllowed, OWNER_ROLES } from "./lib/nav.js";
import { verrouillerZoom } from "./lib/nozoom.js";
import "./styles/app.css";

// Echelle figee : voir lib/nozoom.js pour ce que cela bloque, et ce que cela ne peut pas bloquer.
verrouillerZoom();

import AppLayout from "./layouts/AppLayout.jsx";
import StudentLayout from "./layouts/StudentLayout.jsx";
import IntervenantLayout from "./layouts/IntervenantLayout.jsx";
import IntervenantEspace from "./pages/IntervenantEspace.jsx";
import IntervenantDocuments from "./pages/IntervenantDocuments.jsx";
import RepresentantLayout from "./layouts/RepresentantLayout.jsx";
import RepresentantEspace from "./pages/RepresentantEspace.jsx";
import LoadingBar from "./components/LoadingBar.jsx";
import Login from "./pages/Login.jsx";
import Dashboard from "./pages/Dashboard.jsx";
import Stagiaires from "./pages/Stagiaires.jsx";
import StagiaireDetail from "./pages/StagiaireDetail.jsx";
import Entreprises from "./pages/Entreprises.jsx";
import EntrepriseDetail from "./pages/EntrepriseDetail.jsx";
import SignerPublic from "./pages/SignerPublic.jsx";
import SignerPvPublic from "./pages/SignerPvPublic.jsx";
import DesinscriptionNewsletter from "./pages/DesinscriptionNewsletter.jsx";
import QcmPublic from "./pages/QcmPublic.jsx";
import Formations from "./pages/Formations.jsx";
import Quiz from "./pages/Quiz.jsx";
import QuestManager from "./pages/QuestManager.jsx";
import Sessions from "./pages/Sessions.jsx";
import Pipeline from "./pages/Pipeline.jsx";
import EcrireGroupe from "./pages/EcrireGroupe.jsx";
import SessionDetail from "./pages/SessionDetail.jsx";
import Suivi from "./pages/Suivi.jsx";
import ResultatsQCM from "./pages/ResultatsQCM.jsx";
import Notation from "./pages/Notation.jsx";
import Partenaires from "./pages/Partenaires.jsx";
import Ventes from "./pages/Ventes.jsx";
import Inventaire from "./pages/Inventaire.jsx";
import Factures from "./pages/Factures.jsx";
import Comptabilite from "./pages/Comptabilite.jsx";
import Carte from "./pages/Carte.jsx";
import Reglages from "./pages/Reglages.jsx";
import Mailing from "./pages/Mailing.jsx";
import FacturationReglages from "./pages/FacturationReglages.jsx";
import ReglagesPartenaires from "./pages/ReglagesPartenaires.jsx";
import Parametres from "./pages/Parametres.jsx";
import Modeles from "./pages/Modeles.jsx";
import Opcos from "./pages/Opcos.jsx";
import TemplateEditor from "./pages/TemplateEditor.jsx";
import EmargementEditor from "./pages/EmargementEditor.jsx";
import Equipe from "./pages/Equipe.jsx";
import AccessRoles from "./pages/AccessRoles.jsx";
import Audit from "./pages/Audit.jsx";
import Statistiques from "./pages/Statistiques.jsx";
import Notifications from "./pages/Notifications.jsx";
import Platform from "./pages/Platform.jsx";
import MonEspace from "./pages/MonEspace.jsx";
import EmargementStagiaire from "./pages/EmargementStagiaire.jsx";
import Confidentialite from "./pages/Confidentialite.jsx";
import BandeauConfidentialite from "./components/BandeauConfidentialite.jsx";
import StudentFormationDetail from "./pages/StudentFormationDetail.jsx";
import PizzaQuest from "./pages/PizzaQuest.jsx";
import Boutique from "./pages/Boutique.jsx";
import DemandesBoutique from "./pages/DemandesBoutique.jsx";
import FichesTechniques from "./pages/FichesTechniques.jsx";
import MercurialePage from "./pages/MercurialePage.jsx";
import Communaute from "./pages/Communaute.jsx";
import Notions from "./pages/Notions.jsx";
import NotFound from "./pages/NotFound.jsx";
import MotDePasseOublie from "./pages/MotDePasseOublie.jsx";
import Reinitialiser from "./pages/Reinitialiser.jsx";
import AnnulerModification from "./pages/AnnulerModification.jsx";
import ServerDown from "./pages/ServerDown.jsx";

const LOGO = `${import.meta.env.BASE_URL}brand/logo.png`;

/**
 * Garde de route. Deux dimensions :
 *  · rôle (sécurité de base, inchangée) pour les propriétaires ;
 *  · accès menu par utilisateur (configuré par le super admin) pour les autres.
 * `nav` = chemin du menu correspondant (pour les sous-pages, le chemin parent).
 */
function Guard({ nav, roles, children }) {
  const { user } = useContext(UserContext);
  if (!user) return null;
  if (OWNER_ROLES.includes(user.role)) {
    if (roles && !roles.includes(user.role)) return <Navigate to={landingPath(user)} replace />;
    return children;
  }
  // Utilisateur non-propriétaire : accès défini par le super administrateur.
  if (!navAllowed(user, nav)) return <Navigate to={landingPath(user)} replace />;
  return children;
}

/** Garde minimale pour l'espace plateforme (sans barre latérale organisme). */
function PlatformGate() {
  const { isConnected, isLoading } = useContext(UserContext);
  if (isLoading) return null;
  if (!isConnected) return <Navigate to="/login" replace />;
  return <Outlet />;
}

/** Redirige la racine vers la page d'atterrissage de l'utilisateur. */
function IndexRedirect() {
  const { user } = useContext(UserContext);
  return <Navigate to={landingPath(user)} replace />;
}

/** Écran affiché quand aucun accès n'a encore été accordé à l'utilisateur. */
function NoAccess() {
  return (
    <div style={{ padding: 40, textAlign: "center", color: "var(--muted)" }}>
      <h2 style={{ marginBottom: 8 }}>Aucun accès accordé</h2>
      <p>Votre compte n'a pas encore d'accès au menu. Contactez un administrateur.</p>
    </div>
  );
}

const STAFF = ["SUPER_ADMIN", "ADMIN_ORGANISME", "SECRETARIAT", "FORMATEUR"];
const SUIVI = ["SUPER_ADMIN", "ADMIN_ORGANISME", "SECRETARIAT", "AUDITEUR"];
const ADMIN = ["SUPER_ADMIN", "ADMIN_ORGANISME", "SECRETARIAT"];
const OWNER = ["SUPER_ADMIN", "ADMIN_ORGANISME"];

/** Choisit l'application selon le rôle : espace stagiaire vs application admin. */
function AppRoutes() {
  const { user, isLoading, serverDown } = useContext(UserContext);

  /* Compte À DEUX CASQUETTES : un rôle du bureau + une fiche stagiaire (has_learner). Il peut
     basculer entre le backoffice et « Mon espace stagiaire » — même connexion, aucun changement de
     rôle ni de mot de passe (l'espace stagiaire est servi PAR DONNÉE, cf. espace.routes ; les droits
     admin restent gardés PAR RÔLE côté serveur). Basculer change l'écran, pas l'autorité. Défaut :
     backoffice ; le dernier choix est mémorisé par utilisateur. Hooks au SOMMET (jamais après un
     `return` conditionnel). */
  const ROLES_DOUBLE = ["SUPER_ADMIN", "ADMIN_ORGANISME", "FORMATEUR"];
  const canBeStudent = !!user?.has_learner && ROLES_DOUBLE.includes(user?.role);
  const [viewAs, setViewAsState] = useState("backoffice");
  useEffect(() => {
    if (!canBeStudent) { setViewAsState("backoffice"); return; }
    try { if (localStorage.getItem(`impasto.viewAs.${user.id}`) === "stagiaire") setViewAsState("stagiaire"); } catch { /* stockage indisponible */ }
  }, [canBeStudent, user?.id]);
  const setViewAs = (v) => { setViewAsState(v); try { localStorage.setItem(`impasto.viewAs.${user.id}`, v); } catch { /* ignore */ } };

  if (isLoading) {
    return (
      <div className="app-loading">
        <div className="brand-splash"><img src={LOGO} alt="" /><span>Impastio</span></div>
      </div>
    );
  }

  // Le serveur ne répond pas : ni routes ni connexion possibles, on montre la page dédiée.
  if (serverDown) return <ServerDown />;

  const isStudent = user?.role === "STAGIAIRE";
  const isIntervenant = user?.role === "INTERVENANT";
  const isPlatform = user?.role === "PLATFORM_OWNER";
  const isRepresentant = user?.role === "ENTREPRISE";
  // Un membre du bureau qui a choisi de voir SON espace stagiaire : on l'envoie vers la coquille
  // stagiaire (données servies par son user id), sans toucher à son rôle.
  const studentView = canBeStudent && viewAs === "stagiaire";

  return (
    <EspaceContext.Provider value={{ viewAs, setViewAs, canBeStudent }}>
    {/* APRÈS LA CONNEXION, et une seule fois pour les quatre rôles. Sur l'écran de connexion il
        se lirait au moment où l'on cherche à entrer : personne ne le lit, tout le monde le
        chasse. Le lien de l'écran de login reste là pour qui veut savoir AVANT d'entrer. */}
    {user && <BandeauConfidentialite />}
    <Routes>
      <Route path="/login" element={<Login />} />
      {/* Publiques : le flux « mot de passe oublié » doit fonctionner AVANT toute connexion. */}
      <Route path="/mot-de-passe-oublie" element={<MotDePasseOublie />} />
      <Route path="/reinitialiser" element={<Reinitialiser />} />
      <Route path="/annuler" element={<AnnulerModification />} />
      {/* PUBLIQUE, et volontairement : l'information sur ce qu'on dépose doit pouvoir être lue
          AVANT de créer un compte, sinon elle arrive après la décision qu'elle éclaire. */}
      <Route path="/confidentialite" element={<Confidentialite />} />
      <Route path="/signer/:token" element={<SignerPublic />} />
      {/* PUBLIQUE : la signature à distance du procès-verbal de jury (membre de la commission ou candidat). */}
      <Route path="/pv-signer/:token" element={<SignerPvPublic />} />
      {/* PUBLIQUE : la désinscription de la newsletter (lien au bas de chaque e-mail, sans compte). */}
      <Route path="/desinscription/:token" element={<DesinscriptionNewsletter />} />
      {/* Évaluation à froid (migration 219) : le QCM par lien signé, sans compte. */}
      <Route path="/qcm/:token" element={<QcmPublic />} />

      {isPlatform ? (
        // --- Console plateforme (revente : gestion des organismes) ---
        <Route path="/" element={<PlatformGate />}>
          <Route index element={<Navigate to="/organisations" replace />} />
          <Route path="organisations" element={<Platform />} />
          <Route path="*" element={<Navigate to="/organisations" replace />} />
        </Route>
      ) : isRepresentant ? (
        // --- Espace représentant d'entreprise (signature des documents entreprise) ---
        <Route path="/" element={<RepresentantLayout />}>
          <Route index element={<Navigate to="/entreprise-documents" replace />} />
          <Route path="entreprise-documents" element={<RepresentantEspace />} />
          <Route path="*" element={<Navigate to="/entreprise-documents" replace />} />
        </Route>
      ) : (isIntervenant && !user?.has_learner) ? (
        // --- Espace intervenant externe seul (signature d'émargement) ---
        <Route path="/" element={<IntervenantLayout />}>
          <Route index element={<Navigate to="/emargement" replace />} />
          <Route path="emargement" element={<IntervenantEspace showDocuments={false} />} />
          <Route path="documents" element={<IntervenantDocuments />} />
          <Route path="*" element={<Navigate to="/emargement" replace />} />
        </Route>
      ) : (isStudent || isIntervenant || studentView) ? (
        // --- Espace stagiaire (+ onglet « Intervention » ; ou membre du bureau en vue stagiaire) ---
        <Route path="/" element={<StudentLayout />}>
          <Route index element={<Navigate to="/mon-espace" replace />} />
          {/* « Mon espace » et « Mes documents » ne font plus qu'une page (documents reçus
              + grille des formations). /formations redirige donc, pour ne pas casser les
              liens existants ; le détail d'un dossier garde son URL. */}
          <Route path="mon-espace" element={<MonEspace />} />
          <Route path="emargement" element={<EmargementStagiaire />} />
          <Route path="formations" element={<Navigate to="/mon-espace" replace />} />
          <Route path="formations/:id" element={<StudentFormationDetail />} />
          <Route path="fiches-techniques" element={<FichesTechniques />} />
          {/* Les trois anciens assistants sont fondus dans « Mes fiches techniques » : leurs URL redirigent. */}
          <Route path="empatements" element={<Navigate to="/fiches-techniques" replace />} />
          <Route path="garnitures" element={<Navigate to="/fiches-techniques" replace />} />
          <Route path="realisations" element={<Navigate to="/fiches-techniques" replace />} />
          <Route path="mercuriale" element={<MercurialePage />} />
          <Route path="communaute" element={<Communaute />} />
          <Route path="notions" element={<Notions />} />
          <Route path="pizza-quest" element={<PizzaQuest />} />
          <Route path="boutique" element={<Boutique />} />
          {isIntervenant && <Route path="intervention" element={<IntervenantEspace />} />}
          {user?.has_company && <Route path="entreprise-documents" element={<RepresentantEspace />} />}
          <Route path="*" element={<Navigate to="/mon-espace" replace />} />
        </Route>
      ) : (
        // --- Application (secrétariat / administration) ---
        <Route path="/" element={<AppLayout />}>
          <Route index element={<IndexRedirect />} />
          <Route path="aucun-acces" element={<NoAccess />} />
          <Route path="dashboard" element={<Guard nav="/dashboard" roles={STAFF}><Dashboard /></Guard>} />
          <Route path="stagiaires" element={<Guard nav="/stagiaires" roles={STAFF}><Stagiaires /></Guard>} />
          <Route path="stagiaires/:id" element={<Guard nav="/stagiaires" roles={STAFF}><StagiaireDetail /></Guard>} />
          <Route path="entreprises" element={<Guard nav="/entreprises" roles={ADMIN}><Entreprises /></Guard>} />
          <Route path="entreprises/:id" element={<Guard nav="/entreprises" roles={ADMIN}><EntrepriseDetail /></Guard>} />
          <Route path="pipeline" element={<Guard nav="/pipeline" roles={ADMIN}><Pipeline /></Guard>} />
          <Route path="ecrire-groupe" element={<Guard nav="/ecrire-groupe" roles={ADMIN}><EcrireGroupe /></Guard>} />
          <Route path="sessions" element={<Guard nav="/sessions" roles={STAFF}><Sessions /></Guard>} />
          <Route path="sessions/:id" element={<Guard nav="/sessions" roles={STAFF}><SessionDetail /></Guard>} />
          <Route path="formations" element={<Guard nav="/formations" roles={STAFF}><Formations /></Guard>} />
          <Route path="qcm" element={<Guard nav="/qcm" roles={ADMIN}><Quiz /></Guard>} />
          <Route path="pizza-quest-admin" element={<Guard nav="/pizza-quest-admin" roles={ADMIN}><QuestManager /></Guard>} />
          <Route path="opcos" element={<Guard nav="/opcos" roles={ADMIN}><Opcos /></Guard>} />
          <Route path="partenaires" element={<Guard nav="/partenaires" roles={STAFF}><Partenaires /></Guard>} />
          {/* Le MÊME fil que côté stagiaire — l'API cadre sur l'organisme. Le composant est
              partagé : il sait déjà distinguer le personnel (qui peut publier une annonce) du
              stagiaire. Deux chemins, une seule page. */}
          <Route path="communaute" element={<Guard nav="/communaute" roles={STAFF}><Communaute /></Guard>} />
          {/* LES OUTILS D'ATELIER, mêmes composants que côté stagiaire. Leurs API sont cadrées
              sur le COMPTE et non sur une fiche stagiaire : un administrateur possède déjà des
              recettes, `/api/recipes/mine` lui répond. Seule la coquille d'écran les réservait
              à l'espace stagiaire — et la bascule vers cet espace exige `has_learner`, qu'un
              formateur n'a pas. Celui qui ENSEIGNE l'empâtement ne pouvait pas préparer ses
              exemples dans l'outil qu'il fait utiliser. Deux chemins, une seule page. */}
          <Route path="fiches-techniques" element={<Guard nav="/fiches-techniques" roles={STAFF}><FichesTechniques /></Guard>} />
          <Route path="empatements" element={<Navigate to="/fiches-techniques" replace />} />
          <Route path="garnitures" element={<Navigate to="/fiches-techniques" replace />} />
          <Route path="realisations" element={<Navigate to="/fiches-techniques" replace />} />
          <Route path="mercuriale" element={<Guard nav="/mercuriale" roles={STAFF}><MercurialePage /></Guard>} />
          <Route path="notions" element={<Guard nav="/notions" roles={STAFF}><Notions /></Guard>} />
          <Route path="ventes" element={<Guard nav="/ventes" roles={ADMIN}><Ventes /></Guard>} />
          <Route path="inventaire" element={<Guard nav="/ventes" roles={ADMIN}><Inventaire /></Guard>} />
          <Route path="demandes-boutique" element={<Guard nav="/demandes-boutique" roles={ADMIN}><DemandesBoutique /></Guard>} />
          <Route path="factures" element={<Guard nav="/factures" roles={ADMIN}><Factures /></Guard>} />
          <Route path="comptabilite" element={<Guard nav="/comptabilite" roles={ADMIN}><Comptabilite /></Guard>} />
          <Route path="carte" element={<Guard nav="/carte" roles={ADMIN}><Carte /></Guard>} />
          <Route path="reglages" element={<Guard nav="/reglages" roles={ADMIN}><Reglages /></Guard>} />
          <Route path="reglages-mailing" element={<Guard nav="/reglages-mailing" roles={ADMIN}><Mailing /></Guard>} />
          <Route path="reglages-facturation" element={<Guard nav="/reglages-facturation" roles={ADMIN}><FacturationReglages /></Guard>} />
          <Route path="reglages-partenaires" element={<Guard nav="/reglages-partenaires" roles={ADMIN}><ReglagesPartenaires /></Guard>} />
          <Route path="modeles" element={<Guard nav="/modeles" roles={ADMIN}><Modeles /></Guard>} />
          <Route path="modeles/:slug/editeur" element={<Guard nav="/modeles" roles={ADMIN}><TemplateEditor /></Guard>} />
          <Route path="modeles/emargement/:id" element={<Guard nav="/modeles" roles={ADMIN}><EmargementEditor /></Guard>} />
          <Route path="equipe" element={<Guard nav="/equipe" roles={OWNER}><Equipe /></Guard>} />
          <Route path="roles" element={<Guard nav="/roles" roles={OWNER}><AccessRoles /></Guard>} />
          <Route path="audit" element={<Guard nav="/audit" roles={SUIVI}><Audit /></Guard>} />
          <Route path="statistiques" element={<Guard nav="/statistiques" roles={SUIVI}><Statistiques /></Guard>} />
          <Route path="qcm-resultats" element={<Guard nav="/qcm-resultats" roles={SUIVI}><ResultatsQCM /></Guard>} />
          {/* STAFF et non SUIVI : la notation est un acte pédagogique, et le FORMATEUR en est
              le premier lecteur — c'est lui qui a noté. Un auditeur, lui, lit le Suivi. */}
          <Route path="notation" element={<Guard nav="/notation" roles={STAFF}><Notation /></Guard>} />
          <Route path="parametres" element={<Parametres />} />
          <Route path="notifications" element={<Notifications />} />
          <Route path="suivi" element={<Guard nav="/suivi" roles={SUIVI}><Suivi /></Guard>} />
          <Route path="*" element={<NotFound />} />
        </Route>
      )}
    </Routes>
    </EspaceContext.Provider>
  );
}

ReactDOM.createRoot(document.getElementById("root")).render(
  <React.StrictMode>
    <ThemeProvider>
      <UserProvider>
        <LoadingBar />
        <BrowserRouter>
          <AppRoutes />
        </BrowserRouter>
      </UserProvider>
    </ThemeProvider>
  </React.StrictMode>
);
