import { useEffect, useRef, useState } from "react";
import { Icon } from "../components/Icon.jsx";
import { getFormations, createFormation, updateFormation, deleteFormation, reorderFormations, getFormationSteps, saveFormationSteps, getFormation, getEquivalences, getConditions, getArborescenceCommune } from "../api/apiClient.js";
import PageHead from "../components/PageHead.jsx";
import { ArchiveTreePreview } from "../components/ArchiveTreeEditor.jsx";
import ArborescenceCommune from "../components/ArborescenceCommune.jsx";
import { groupesDepuis, paletteDeLArbre, formationDansLArbre } from "../lib/arborescence.js";
import Badge from "../components/Badge.jsx";
import DataTable from "../components/DataTable.jsx";
import EmptyState from "../components/EmptyState.jsx";
import StatusMessage from "../components/StatusMessage.jsx";
import HelpDot from "../components/HelpDot.jsx";
import GrilleEvaluation from "../components/GrilleEvaluation.jsx";
import { euro, colorOf } from "../lib/format.js";
import { setBadgeColors } from "../lib/levels.js";
import { useReordonner, deplacerDans } from "../lib/useReordonner.js";
import { montantEnSaisie } from "../lib/montantSaisi.js";

function Formations() {
  const [programs, setPrograms] = useState([]);
  const [status, setStatus] = useState(null);
  const [editing, setEditing] = useState(null); // formation en cours d'édition
  const [arborescence, setArborescence] = useState(false); // l'éditeur de l'arborescence COMMUNE

  async function load() {
    try {
      const response = await getFormations();
      setPrograms(response.data);
      // Enregistre les couleurs personnalisées (badges cohérents partout).
      const map = {};
      for (const f of response.data || []) if (f.color) { if (f.code) map[f.code] = f.color; if (f.level) map[f.level] = f.color; }
      setBadgeColors(map);
    } catch (err) {
      setStatus({ type: "error", message: err.message });
    }
  }
  useEffect(() => { load(); }, []);

  // Glisser (souris ou doigt, cf. lib/useReordonner.js) : réordonne localement puis persiste.
  const glisser = useReordonner((de, vers) => {
    const next = deplacerDans(programs, de, vers);
    setPrograms(next);
    reorderFormations(next.map((p) => p.id)).catch((e) => { setStatus({ type: "error", message: e.message }); load(); });
  });

  function onSaved(msg) {
    setEditing(null);
    setStatus({ type: "success", message: msg || "Formation enregistrée." });
    load();
  }

  async function onDelete(p) {
    if (!window.confirm(`Supprimer définitivement la formation « ${p.code}, ${p.title} » ?\nCette action est irréversible.`)) return;
    try {
      await deleteFormation(p.id);
      setStatus({ type: "success", message: "Formation supprimée." });
      load();
    } catch (e) {
      setStatus({ type: "error", message: e.message });
    }
  }

  return (
    <>
      <PageHead eyebrow="Catalogue" title="Formations"
        lead="Les programmes proposés par l'École Pizza. Glissez une ligne (poignée ⠿) pour réorganiser l'ordre ; cliquez « Modifier » pour éditer le contenu pédagogique et le niveau."
        actions={
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            {/* UNE ARBORESCENCE POUR TOUTES LES FORMATIONS (2026-09-24) : elle se règle ici, une fois,
                et non plus dans chaque formation, où il fallait la recomposer dix fois. */}
            <button className="btn ghost" onClick={() => setArborescence(true)}>Arborescence d'archivage</button>
            <button className="btn primary" onClick={() => setEditing({ _new: true })}>＋ Nouvelle formation</button>
          </div>
        }
      />
      <StatusMessage status={status} />

      <DataTable
        rows={programs}
        rowKey={(p) => p.id}
        /* Le glissé est porté par la LIGNE : `rowProps` le rend au `<tr>` tel quel. En mode carte
           la ligne devient une carte — et reste déplaçable, au doigt par sa poignée. */
        rowProps={(p, i) => ({
          ...glisser.proprietes(i),
          className: "drag-row" + (glisser.saisi === i ? " dragging" : "")
            + (glisser.saisi !== null && glisser.vise === i && glisser.saisi !== i ? " drop-cible" : ""),
        })}
        vide={<EmptyState icon="graduation" title="Aucune formation"
          text="Crée tes formations : elles servent de base aux sessions, aux dossiers et aux mondes de Pizza Quest." />}
        cols={[
          /* `poignee` et plus `sansCarte` : sur téléphone la liste passe en cartes, et la poignée
             y disparaissait — or c'est la SEULE prise du doigt, la carte entière servant à faire
             défiler la page. Elle se pose en haut à droite de la carte (cf. `.dt-poignee`). */
          { k: "poignee", t: "", poignee: true, th: { width: 30 },
            cell: (p, i) => <span className="drag-handle" {...glisser.poignee(i)} title="Glisser pour réorganiser" aria-hidden="true">⠿</span> },
          { k: "code", t: "Code",
            cell: (p) => <span className="badge n mono" style={{ color: "#fff", background: p.color || colorOf(p.code), borderColor: "transparent" }}>{p.code}</span> },
          { k: "title", t: "Intitulé", principal: true,
            cell: (p) => (
              <span style={{ display: "inline-flex", alignItems: "center", gap: 7, flexWrap: "wrap" }}>
                <b>{p.title}</b>
                {/* Un choix « OU » mal conditionné ne se voyait qu'en tentant d'y toucher. Il
                    produit pourtant le mauvais document, ou aucun, en silence — le genre de
                    défaut qu'on découvre le jour où un stagiaire reçoit le devis d'un autre.
                    La pastille dit QU'IL Y EN A ; le détail est dans le parcours, là où on le
                    corrige. */}
                {p.alertes_conditions > 0 && (
                  <span className="pastille-alerte"
                    title={`${p.alertes_conditions} choix « OU » mal conditionné${p.alertes_conditions > 1 ? "s" : ""}, ouvrez « Parcours documentaire »`}>
                    ! {p.alertes_conditions > 1 ? p.alertes_conditions : ""}
                  </span>
                )}
              </span>
            ) },
          { k: "days", t: "Jours", cell: (p) => p.days },
          { k: "hours", t: "Heures", cell: (p) => p.hours },
          { k: "price", t: "Prix", cell: (p) => <span className="mono">{euro(p.price)}</span> },
          { k: "nature", t: "Nature",
            cell: (p) => (p.rs_code ? <Badge tone="b">Certifiante</Badge> : p.hygiene ? <Badge tone="a">Hygiène</Badge> : null) },
          { k: "actions", t: "", actions: true, td: { textAlign: "right", whiteSpace: "nowrap" },
            cell: (p) => (
              <>
                <button className="btn sm ghost" onClick={() => setEditing(p)}>Modifier</button>{" "}
                <button className="btn sm ghost danger" title="Supprimer la formation" aria-label={`Supprimer ${p.title}`} onClick={() => onDelete(p)}><Icon name="trash" size={15} /></button>
              </>
            ) },
        ]}
      />

      {editing && (
        <FormationModal
          program={editing}
          onClose={() => setEditing(null)}
          onSaved={onSaved}
          onError={(m) => setStatus({ type: "error", message: m })}
          onOuvrirArborescence={() => { setEditing(null); setArborescence(true); }}
        />
      )}
      {arborescence && (
        <ArborescenceCommune onClose={() => setArborescence(false)}
          onSaved={() => setStatus({ type: "success", message: "Arborescence d'archivage enregistrée pour toutes les formations." })} />
      )}
    </>
  );
}

// Champs éditables (miroir des colonnes du tableau fourni).
const FIELDS = [
  "code", "title", "level", "color", "days", "hours", "price",
  "audience", "prerequisites", "objective_general", "objectives", "duration_detail", "program_detail",
  "horaires", "rs_code", "hygiene", "needs_emargement", "active",
];

/* L'onglet « Arborescence d'archivage » d'une formation : l'arborescence COMMUNE, lue pour elle.
   Chargée à l'ouverture de l'onglet seulement — elle parcourt le parcours de toutes les formations. */
function ApercuArborescence({ program, form, eqMap, kind, setKind, onModifier }) {
  const [etat, setEtat] = useState(null);
  const [erreur, setErreur] = useState(null);
  useEffect(() => {
    getArborescenceCommune().then((r) => setEtat(r.data || {})).catch((e) => setErreur(e.message));
  }, []);
  const groupes = groupesDepuis(eqMap);
  if (erreur) return <p className="hint">{erreur}</p>;
  if (!etat) return <p className="hint">Chargement…</p>;
  const isEnt = kind === "entreprise";
  const documents = etat.documents || [];
  const f = (etat.formations || []).find((x) => x.id === program.id);
  // La règle de l'éditeur commun (lib/arborescence.js) : ce qu'on lit ici est ce que l'archive fera.
  const formation = f && formationDansLArbre({ ...f, code: form.code || f.code, title: form.title || f.title }, kind, documents);
  return (
    <>
      <div className="arbo-avis">
        L'arborescence d'archivage est <b>commune à toutes les formations</b> : un document que {form.code || "cette formation"} n'a
        pas y est simplement sauté pour elle, et ce qu'elle ne range nulle part n'est pas archivé.{etat.propose ? " Elle n'est pas encore enregistrée : ce qui suit est la proposition, faite des arborescences déjà réglées." : ""}
        {etat.ajustements?.length > 0 ? " Des choix « OU » supprimés y sont dépliés en leurs documents : ouvrez-la et enregistrez pour le garder." : ""}
        {etat.evaluations_retirees?.length > 0 ? " Les évaluations (QCM) n'y sont plus rangées — elles vivent dans Résultats QCM : ouvrez-la et enregistrez pour le garder." : ""}
        <div style={{ marginTop: 8 }}>
          <button type="button" className="btn sm" onClick={onModifier}>Modifier l'arborescence commune</button>
        </div>
      </div>
      <div className="arbo-barre">
        <div className="seg">
          <button type="button" className={"seg-btn" + (!isEnt ? " on" : "")} onClick={() => setKind("stagiaire")}>Archivage stagiaire</button>
          <button type="button" className={"seg-btn" + (isEnt ? " on" : "")} onClick={() => setKind("entreprise")}>Archivage entreprise</button>
        </div>
      </div>
      {/* LE MÊME DESSIN que l'éditeur commun, en lecture : ce qu'on lit ici est ce qu'on y modifie. */}
      <ArchiveTreePreview tree={isEnt ? etat.company_tree : etat.tree} formation={formation} arbre={kind}
        docs={paletteDeLArbre(documents, kind)} eqMap={eqMap}
        nbFormations={(etat.formations || []).length}
        palette={new Map(documents.map((d) => [d.cle, d.label]))} groupes={groupes} />
    </>
  );
}

function FormationModal({ program, onClose, onSaved, onError, onOuvrirArborescence }) {
  const isNew = !program.id;
  const [form, setForm] = useState(() => {
    const f = {};
    for (const k of FIELDS) f[k] = program[k] ?? (k === "active" || k === "needs_emargement" ? 1 : k === "hygiene" ? 0 : "");
    f.price = montantEnSaisie(program.price); // « 1250.00 » de la base s'affiche « 1250,00 »
    return f;
  });
  const [saving, setSaving] = useState(false);
  const [steps, setSteps] = useState([]);
  const [breakSlug, setBreakSlug] = useState(null); // point d'accès émargement (slug avant la flèche)
  const [companySteps, setCompanySteps] = useState([]); // sous-parcours « arrivée via entreprise » (slugs ordonnés)
  const [companyBreakSlug, setCompanyBreakSlug] = useState(null); // point d'accès émargement du volet entreprise
  const [eqMap, setEqMap] = useState(new Map()); // slug -> { group } (équivalences « OU », pour l'AFFICHAGE groupé)
  const [equivs, setEquivs] = useState([]); // la liste des équivalences (pour connaître les AUTRES membres d'un groupe)
  const [conditions, setConditions] = useState([]); // conditions perso (pour conditionner une pièce en « OU »)
  const [tab, setTab] = useState("infos"); // "infos" | "parcours" | "archives" | "evaluation"
  const [archKind, setArchKind] = useState("stagiaire"); // arborescence : "stagiaire" | "entreprise"
  const [parcoursKind, setParcoursKind] = useState("stagiaire"); // parcours : "stagiaire" | "entreprise"
  const [evalRole, setEvalRole] = useState("FORMATEUR"); // grille affichée : formateur ou jury
  /* PLUSIEURS GRILLES CÔTÉ FORMATEUR (2026-09-23) : « Évaluation pratique — pâte », « — four ».
     La liste vient de l'enfant, qui la reçoit avec la grille qu'il charge ; `grilleId` vaut
     `null` (la première), un identifiant, ou « nouvelle » tant qu'elle n'est pas enregistrée. */
  const [grilles, setGrilles] = useState([]);
  const [grilleId, setGrilleId] = useState(null);
  const set = (k) => (e) => setForm((p) => ({ ...p, [k]: e.target.value }));
  const setChk = (k) => (e) => setForm((p) => ({ ...p, [k]: e.target.checked ? 1 : 0 }));
  // Couleur effective du badge + valeur hexadécimale pour le sélecteur natif.
  const effColor = form.color || colorOf(form.code || "");
  const pickerHex = /^#[0-9a-fA-F]{6}$/.test(effColor) ? effColor : "#5b6079";

  useEffect(() => { if (program.id) getFormationSteps(program.id).then((r) => setSteps(r.data || [])).catch(() => {}); }, [program.id]);
  // Réglages lus sur la fiche complète (la liste ne les renvoie pas).
  useEffect(() => {
    if (!program.id) return;
    getFormation(program.id).then((r) => {
      if (r.data && r.data.needs_emargement != null) setForm((p) => ({ ...p, needs_emargement: r.data.needs_emargement ? 1 : 0 }));
      // horaires n'est pas renvoyé par la liste (getFormations) : on le charge ici.
      if (r.data && "horaires" in r.data) setForm((p) => ({ ...p, horaires: r.data.horaires || "" }));
      setBreakSlug(r.data?.emargement_break_slug || null);
      // Sous-parcours entreprise (JSON tableau de slugs, ou déjà tableau).
      let cs = r.data?.company_steps;
      if (typeof cs === "string") { try { cs = JSON.parse(cs); } catch { cs = []; } }
      setCompanySteps(Array.isArray(cs) ? cs : []);
      setCompanyBreakSlug(r.data?.company_break_slug || null);
    }).catch(() => {});
  }, [program.id]);
  // Équivalences « OU » (org) : map slug -> groupe + liste des équivalences.
  const reloadEq = () => getEquivalences().then((r) => {
    const list = r.data?.equivalences || [];
    const m = new Map();
    for (const e of list) for (const s of e.members) m.set(s, { group: e.key });
    setEqMap(m); setEquivs(list);
  }).catch(() => {});
  useEffect(() => { reloadEq(); }, []);
  /* LES MEMBRES DE L'ÉQUIVALENCE d'un document, pour le « + OU » : on ne propose en variante QUE
     des documents déjà déclarés interchangeables dans Modèles → Équivalences — jamais un document
     quelconque (c'était le reproche fait à l'ancien « + OU », qui créait la règle org-wide d'un
     clic). Ici, le « + OU » ne fait qu'AJOUTER au parcours un membre existant du groupe ; il
     n'écrit aucune équivalence. */
  const membresDuGroupe = (slug) => {
    const g = eqMap.get(slug);
    if (!g) return [];
    const eq = equivs.find((e) => e.key === g.group);
    return eq ? (eq.members || []) : [];
  };
  useEffect(() => { getConditions().then((r) => setConditions(r.data || [])).catch(() => {}); }, []);

  /* L'ÉCRITURE DES ÉQUIVALENCES « OU » A QUITTÉ CE PARCOURS (2026-10-08). Une équivalence est
     org-wide ; la créer ou l'étendre depuis le parcours d'UNE formation surprenait par sa portée.
     Elle se gère désormais dans Modèles → Équivalences (EquivalencesPanel). Ici, on ne fait plus que
     LIRE `eqMap` pour afficher les jalons groupés (ParcoursFlow) : ni ajout, ni retrait de variante,
     ni appel d'écriture d'équivalence. */

  /* LE « OU » DES PIÈCES A ÉTÉ RETIRÉ (2026-09-09) : `grouperPiece` / `degrouperPiece`
     vivaient ici. Une pièce est désormais une étape exigée, point. La condition par pièce
     (`applies_when`) reste : c'est elle qui dit « seulement si… », sans rendre les autres
     pièces facultatives par effet de bord. Cf. api/lib/groupesPieces.js. */
  const setPieceCondition = (slug, aw) => setSteps((ss) => ss.map((s) => (s.slug === slug ? { ...s, applies_when: aw } : s)));

  // Activer / retirer une étape (le « OU » est déterminé par les équivalences).
  const toggleStep = (slug) => setSteps((ss) => ss.map((s) => (s.slug === slug ? { ...s, active: !s.active } : s)));
  /* FACULTATIVE DANS CETTE FORMATION (migration 188) : l'étape reste visible et faisable, mais ne
     compte pas dans l'avancement du dossier et ne bloque aucun point d'accès. Portée par l'ÉTAPE :
     la même, cochée dans le parcours du dossier ou dans la section entreprise, l'est dans les deux.
     Un jalon « OU » se coche d'un geste pour toutes ses variantes — d'où une LISTE de slugs. */
  const toggleFacultatif = (slugs, valeur) => setSteps((ss) => ss.map((s) => (slugs.includes(s.slug) ? { ...s, facultatif: valeur } : s)));

  /* COMPTEURS DES SEGMENTS. « Dossier particulier » : étapes actives / total. « Dossier
     professionnel » : les slugs qui résolvent ENCORE vers une étape (CompanySection n'affiche que
     ceux-là) — un slug périmé, resté dans `company_steps`, gonflait le compteur d'un cran sans
     carte en face. Le compteur colle désormais aux cartes. */
  const nbActives = steps.filter((s) => s.active).length;
  const companyStepsResolus = companySteps.filter((sl) => steps.some((s) => s.slug === sl));

  async function save() {
    if (!String(form.code).trim()) { onError("Le code est requis."); return; }
    if (!String(form.title).trim()) { onError("L'intitulé est requis."); return; }
    setSaving(true);
    try {
      if (isNew) {
        /* `avertissement` : le serveur signale ici les champs qu'un repli a dû écarter faute de
           migration jouée. Sans ce relais, l'écran annoncerait « créée » alors qu'une partie de la
           saisie a été jetée en route — c'est exactement ce qui a fait croire que les prérequis
           ne s'enregistraient pas. */
        const rc = await createFormation(form);
        onSaved(rc?.avertissement ? `Formation créée. ${rc.avertissement}` : "Formation créée.");
      } else {
        const ru = await updateFormation(program.id, form);
        // Les pièces emportent leur seule condition (applies_when) : elles n'ont plus de « OU ».
        // Les documents, eux, gèrent le leur par les équivalences d'organisme, pas ici.
        const rs = await saveFormationSteps(program.id, steps.map((s) => (s.doc_type === "PIECE"
          // Plus de `or_group` : une pièce n'a plus de « OU ». Le serveur l'ignore de toute façon
            // (lib/groupesPieces.js) ; ne pas l'envoyer évite d'entretenir une valeur morte.
            ? { slug: s.slug, active: s.active, applies_when: s.applies_when || null, facultatif: !!s.facultatif }
          : { slug: s.slug, active: s.active, facultatif: !!s.facultatif })), breakSlug || null, companySteps, companyBreakSlug || null);
        /* LES DEUX AVERTISSEMENTS : la fiche, et le parcours (une étape « facultative » que la base
           ne sait pas encore garder, migration 188 non jouée). */
        const avert = [ru?.avertissement, rs?.avertissement].filter(Boolean).join(" ");
        onSaved(avert ? `Formation mise à jour. ${avert}` : "Formation mise à jour.");
      }
    } catch (e) {
      onError(e.message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="overlay">
      <div className="modal wide">
        <div className="mhead">
          <h3>{isNew ? "Nouvelle formation" : <>Modifier, <span className="mono" style={{ color: effColor }}>{program.code}</span></>}</h3>
          <button className="x" onClick={onClose} aria-label="Fermer">×</button>
        </div>
        {/* `tabs-defilantes` : sur téléphone, les quatre onglets restent sur une ligne et défilent
            au lieu de se replier sur trois lignes et de sortir de la fenêtre (cf. app.css). */}
        <div className="tabs tabs-defilantes" role="tablist">
          <button type="button" role="tab" className={"tab" + (tab === "infos" ? " on" : "")} onClick={() => setTab("infos")}>Informations</button>
          {!isNew && (
            <button type="button" role="tab" className={"tab" + (tab === "parcours" ? " on" : "")} onClick={() => setTab("parcours")}>
              Parcours documentaire
            </button>
          )}
          {!isNew && (
            <button type="button" role="tab" className={"tab" + (tab === "archives" ? " on" : "")} onClick={() => setTab("archives")}>
              Arborescence d'archivage
            </button>
          )}
          {/* LA GRILLE EST PROPRE À LA FORMATION, et c'est tout l'objet : on ne note pas un
              CAP hygiène comme un perfectionnement au four à bois. C'est aussi pourquoi elle
              vit ici, à côté du parcours documentaire, et non dans un réglage d'organisme. */}
          {!isNew && (
            <button type="button" role="tab" className={"tab" + (tab === "evaluation" ? " on" : "")} onClick={() => setTab("evaluation")}>
              Évaluation pratique
            </button>
          )}
        </div>
        <div className="mbody">
          <div style={{ display: tab === "infos" ? "block" : "none" }}>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 2fr", gap: 12 }}>
            <div className="field"><label>Code</label>
              <input className="inp mono" value={form.code} onChange={set("code")} placeholder="NIV1, RS7404…" /></div>
            <div className="field"><label>Titre</label>
              <input className="inp" value={form.title} onChange={set("title")} /></div>
          </div>

          <div className="field">
            <label>Couleur du badge</label>
            <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
              <input type="color" value={pickerHex} onChange={set("color")}
                style={{ width: 46, height: 34, padding: 2, border: "1px solid var(--border-soft)", borderRadius: 8, cursor: "pointer" }} />
              <span className="badge n mono" style={{ background: effColor, color: "#fff", borderColor: "transparent" }}>{form.code || "CODE"}</span>
              {form.color
                ? <button type="button" className="btn sm ghost" onClick={() => setForm((p) => ({ ...p, color: "" }))}>Auto</button>
                : <span className="sub" style={{ fontSize: 12 }}>Auto (déduite du code / niveau)</span>}
            </div>
          </div>

          {/* `alignItems: end` : sur téléphone, « Nombre d'heures » et « Montant net (€) » passent
              sur deux lignes et « Durée (jours) » non — les trois champs se décalaient en escalier. */}
          <div style={{ display: "grid", gridTemplateColumns: "repeat(3,1fr)", gap: 12, alignItems: "end" }}>
            <div className="field"><label>Durée (jours)</label>
              <input className="inp" type="number" min="0" value={form.days} onChange={set("days")} /></div>
            <div className="field"><label>Nombre d'heures</label>
              <input className="inp" type="number" min="0" value={form.hours} onChange={set("hours")} /></div>
            {/* TEXTE en `inputMode="decimal"` : le champ numérique rendait « 1250,50 » VIDE là où la
                virgule n'est pas le séparateur de l'appareil. Le serveur lit la virgule. */}
            <div className="field"><label>Montant net (€)</label>
              <input className="inp" inputMode="decimal" autoComplete="off" value={form.price} onChange={set("price")} /></div>
          </div>

          <div className="field"><label>Horaires (affiché sur la feuille d'émargement)<HelpDot text={"Une ligne par horaire, utile si les journées n'ont pas les mêmes horaires.\n\nEx. :\n9h00 - 12h30 / 13h30 - 17h00\nJour 5 : 9h00 - 12h00"} /></label>
            <textarea className="inp" rows={3} value={form.horaires} onChange={set("horaires")} placeholder={"9h00 - 12h30 / 13h30 - 17h00\nJour 5 : 9h00 - 12h00"} /></div>

          <div className="field"><label>Public</label>
            <textarea className="inp" rows={2} value={form.audience} onChange={set("audience")} /></div>

          {/* PRÉREQUIS, distinct de « Public » : celui-ci dit à QUI la formation s'adresse,
              celui-là ce qu'il faut DÉJÀ savoir ou posséder pour y entrer. Qualiopi les contrôle
              séparément, et le jeton {Prérequis} les reprend tels quels sur le programme. */}
          <div className="field"><label>Prérequis (jeton {"{Prérequis}"})</label>
            <textarea className="inp" rows={3} value={form.prerequisites} onChange={set("prerequisites")}
              placeholder={"Savoir lire et écrire le français.\nAucun diplôme exigé."} /></div>

          <div className="field"><label>Objectif général (ObjectifG)</label>
            <textarea className="inp" rows={3} value={form.objective_general} onChange={set("objective_general")} /></div>

          <div className="field"><label>Objectifs pédagogiques</label>
            <textarea className="inp" rows={8} value={form.objectives} onChange={set("objectives")} /></div>

          <div className="field"><label>Détail des horaires (DuréeDétail)</label>
            <textarea className="inp" rows={4} value={form.duration_detail} onChange={set("duration_detail")} /></div>

          <div className="field"><label>Déroulé (programme jour par jour)</label>
            <textarea className="inp" rows={12} value={form.program_detail} onChange={set("program_detail")} /></div>

          <div className="row2" style={{ alignItems: "center" }}>
            <div className="field"><label>Code RS (certifiante)</label>
              <input className="inp" value={form.rs_code} onChange={set("rs_code")} placeholder="RS7404 (laisser vide sinon)" /></div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: "8px 18px", alignItems: "center", paddingTop: 18 }}>
              <label style={{ display: "flex", gap: 7, alignItems: "center", fontSize: 14 }}>
                <input type="checkbox" checked={!!form.hygiene} onChange={setChk("hygiene")} /> Hygiène
              </label>
              <label style={{ display: "flex", gap: 7, alignItems: "center", fontSize: 14 }}>
                <input type="checkbox" checked={!!form.needs_emargement} onChange={setChk("needs_emargement")} /> Feuille d'émargement
              </label>
              <label style={{ display: "flex", gap: 7, alignItems: "center", fontSize: 14 }}>
                <input type="checkbox" checked={!!form.active} onChange={setChk("active")} /> Active
              </label>
            </div>
          </div>

          </div>

          <div style={{ display: tab === "parcours" ? "block" : "none" }}>
          <div className="seg" style={{ marginBottom: 12 }}>
            <button type="button" className={"seg-btn" + (parcoursKind === "stagiaire" ? " on" : "")} onClick={() => setParcoursKind("stagiaire")}>Dossier particulier{steps.length ? ` (${nbActives}/${steps.length})` : ""}</button>
            <button type="button" className={"seg-btn" + (parcoursKind === "entreprise" ? " on" : "")} onClick={() => setParcoursKind("entreprise")}>Dossier professionnel{companyStepsResolus.length ? ` (${companyStepsResolus.length})` : ""}</button>
          </div>

          {parcoursKind === "stagiaire" ? (
            <>
              <p className="hint" style={{ marginTop: 0 }}>
                Enchaînement des documents du dossier · variantes empilées = choix « OU » · <b style={{ color: "var(--ember1)" }}>🚧</b> = accès émargement · 🏢 se gèrent dans l'autre onglet.
              </p>
              {steps.length === 0 ? (
                <p className="hint">Aucun document candidat.</p>
              ) : (
                <ParcoursFlow steps={steps} eqMap={eqMap} groupeMembres={membresDuGroupe} onToggle={toggleStep} onReorder={setSteps}
                  breakSlug={breakSlug} onSetBreak={setBreakSlug}
                  onSetPieceCondition={setPieceCondition} conditions={conditions}
                  onToggleFacultatif={toggleFacultatif} />
              )}
            </>
          ) : (
            <CompanySection steps={steps} value={companySteps} onChange={setCompanySteps} onToggleActive={toggleStep}
              eqMap={eqMap} groupeMembres={membresDuGroupe}
              breakSlug={companyBreakSlug} onSetBreak={setCompanyBreakSlug} onToggleFacultatif={toggleFacultatif} />
          )}
          </div>

          <div style={{ display: tab === "archives" ? "block" : "none" }}>
            {/* L'ARBORESCENCE EST COMMUNE (migration 182) : ici, on la LIT pour cette formation —
                ce qu'elle saute, grisé ; ce qu'elle ne nomme pas, listé. Elle se modifie une fois,
                pour toutes, depuis la liste des formations. */}
            {tab === "archives" && !isNew && (
              <ApercuArborescence program={program} form={form} eqMap={eqMap} kind={archKind} setKind={setArchKind}
                onModifier={onOuvrirArborescence} />
            )}
          </div>

          {/* MONTÉ SEULEMENT QUAND ON L'OUVRE, à la différence des autres onglets qu'un
              `display:none` garde en vie. La grille s'enregistre par son PROPRE bouton, sans
              passer par « Enregistrer » ci-dessous : la garder montée en permanence
              chargerait la grille de chaque formation qu'on ouvre, pour rien. */}
          {tab === "evaluation" && !isNew && (
            <>
              {/* DEUX GRILLES, DEUX ACTES. Le formateur note en continu pendant le stage ; le
                  jury évalue le jour de l'examen, sur d'autres critères et avec d'autres
                  règles. Une formation a besoin des deux en même temps. */}
              <div className="seg" style={{ marginBottom: 12 }}>
                <button type="button" className={"seg-btn" + (evalRole === "FORMATEUR" ? " on" : "")} onClick={() => { setEvalRole("FORMATEUR"); setGrilleId(null); }}>Notation du formateur</button>
                <button type="button" className={"seg-btn" + (evalRole === "JURY" ? " on" : "")} onClick={() => setEvalRole("JURY")}>Grille du jury</button>
              </div>
              {/* UNE FORMATION PEUT AVOIR PLUSIEURS GRILLES DE FORMATEUR, et c'est ce qu'on
                  choisit ici. On ne note pas le travail de la pâte comme la conduite du four :
                  deux grilles, deux séries d'exercices, deux seuils, deux résultats.
                  LE JURY N'EN A QU'UNE : il délibère une fois, sur un procès-verbal. */}
              {/* SUR SA PROPRE LIGNE : `.seg` est en `inline-flex`, si bien que les deux sélecteurs
                  se suivaient sur une seule ligne et se lisaient comme UN choix de quatre —
                  « Notation du formateur | Grille du jury | — pâte | — four ». Ce sont deux
                  questions différentes : de QUI est la grille, puis LAQUELLE. */}
              {evalRole === "FORMATEUR" && (grilles.length > 1 || grilleId === "nouvelle") && (
                <div className="seg" style={{ display: "flex", width: "fit-content", maxWidth: "100%", marginBottom: 12, flexWrap: "wrap" }}>
                  {grilles.map((g) => (
                    <button type="button" key={g.id}
                      className={"seg-btn" + ((grilleId ? g.id === grilleId : g.id === grilles[0]?.id) ? " on" : "")}
                      onClick={() => setGrilleId(g.id)}>{g.label || "Sans titre"}</button>
                  ))}
                  {grilleId === "nouvelle" && <button type="button" className="seg-btn on">Nouvelle grille</button>}
                </div>
              )}
              {evalRole === "FORMATEUR" && grilleId !== "nouvelle" && (
                <p className="hint" style={{ margin: "-4px 0 12px" }}>
                  <button type="button" className="btn ghost sm" onClick={() => setGrilleId("nouvelle")}>
                    <Icon name="plus" size={14} /> Ajouter une grille
                  </button>
                  {grilles.length > 1 && <> · Cette formation en a <b>{grilles.length}</b>, chacune avec son intitulé et son seuil.</>}
                </p>
              )}
              {/* `key` : changer de rôle doit REMONTER le composant, sinon l'état de la grille
                  précédente (compétences, exercices) resterait affiché le temps du chargement —
                  et un « Enregistrer » à ce moment-là écrirait la mauvaise grille. */}
              <GrilleEvaluation key={`${evalRole}-${grilleId || "premiere"}`} programId={program.id}
                programTitle={form.title} role={evalRole} grilleId={evalRole === "FORMATEUR" ? grilleId : null}
                onGrilles={(liste, id) => {
                  setGrilles(liste);
                  /* La grille tout juste créée cesse d'être « nouvelle » : on la désigne par son
                     identifiant, sinon « Enregistrer » une seconde fois en créerait une autre. */
                  setGrilleId((v) => (v === "nouvelle" && id ? id : (v && liste.some((g) => g.id === v) ? v : null)));
                }} />
            </>
          )}
        </div>
        <div className="mfoot">
          <button className="btn ghost" onClick={onClose}>Annuler</button>
          <button className="btn primary" onClick={save} disabled={saving}>
            {saving ? "Enregistrement…" : isNew ? "Créer la formation" : "Enregistrer"}
          </button>
        </div>
      </div>
    </div>
  );
}

// Regroupe les étapes en jalons « OU » d'après les ÉQUIVALENCES (org) : TOUTES les
// étapes d'une même équivalence forment UN SEUL jalon (nombre de variantes illimité),
// même si elles ne se suivent pas — le jalon apparaît à la position de la 1re variante.
// `eqMap` = slug -> { group }.
// Valeur du <select> de condition d'une pièce, depuis/vers son applies_when. Une seule condition
// par pièce (financement OU une condition perso) : suffit à « identité si Pro, justificatif sinon ».
function condValue(aw) {
  const a = aw || {};
  if (a.financing) return `fin:${a.financing}`;
  if (Array.isArray(a.conditions) && a.conditions.length) return `cond:${a.conditions[0]}`;
  return "";
}
function condFromValue(v) {
  if (!v) return {};
  if (v.startsWith("fin:")) return { financing: v.slice(4) };
  if (v.startsWith("cond:")) return { conditions: [v.slice(5)] };
  return {};
}

function groupMilestones(steps, eqMap) {
  // Clé d'un pas dans la carte d'équivalences : une FEUILLE D'ÉMARGEMENT vit sous `emarg:<slug>`
  // (comme côté serveur, `cleEquivalence`) — jamais fusionnée avec un document de même slug. Sans
  // ce préfixe, un « OU » de feuilles (membres `emarg:…`) ne se stackait pas : deux cartes séparées.
  const cleEq = (s) => (s.doc_type === "EMARGEMENT" ? `emarg:${s.slug}` : s.slug);
  const groupOf = (s) => {
    if (eqMap && eqMap.get(cleEq(s))) return eqMap.get(cleEq(s)).group; // documents ET feuilles d'émargement
    // Les pièces ne se groupent plus : une pièce = une étape, exigée. Cf. lib/groupesPieces.js.
    return null;
  };
  const groups = [];
  const byGroup = new Map();
  for (const st of steps) {
    const g = groupOf(st);
    if (g && byGroup.has(g)) { byGroup.get(g).steps.push(st); continue; }
    const obj = { steps: [st] };
    if (g) byGroup.set(g, obj);
    groups.push(obj);
  }
  return groups;
}
// Étiquette de jour d'un QCM : J2, ou J-3 (avant le début).
function dayTag(day) {
  const d = Number(day);
  if (!Number.isFinite(d)) return "QCM";
  return d < 0 ? `J${d}` : `J${d < 1 ? 1 : d}`;
}
// Petit badge de condition affiché sur une variante.
function stepBadge(s) {
  if (s.doc_type === "QCM" || s.quiz_id) return s.day != null && s.day !== "" ? dayTag(s.day) : "QCM";
  /* Une pièce à fournir ne se SIGNE pas, elle se dépose : les badges de signature n'auraient
     aucun sens ici. Le badge dit combien de fichiers sont attendus — c'est l'information qui
     manque le plus au stagiaire (« recto ET verso » se lit dans « 2 fichiers »). */
  if (s.doc_type === "PIECE") return s.fichiers_attendus > 1 ? `${s.fichiers_attendus} fichiers` : "à fournir";
  /* Une remise ne se signe pas davantage : elle se dépose puis s'ACCUSE. Le badge dit le geste
     attendu du stagiaire, qui n'est ni signer ni fournir. */
  if (s.doc_type === "REMISE") return "à remettre";
  const a = s.applies_when || {};
  if (a.financing) return a.financing === "PROFESSIONNEL" ? "Pro" : "Particulier";
  if (a.rs === true) return "Certifiante";
  if (a.hygiene === true) return "Hygiène";
  if (a.jours != null) return `${a.jours} j`;
  // « à signer » dès qu'une PARTIE doit signer (stagiaire, entreprise ou externe).
  const sg = Array.isArray(s.signers) ? s.signers : [];
  if (s.stagiaire_sign || s.company_sign || sg.includes("STAGIAIRE") || sg.includes("ENTREPRISE") || sg.includes("EXTERNAL")) return "à signer";
  return null;
}

/* « FACULTATIF » SUR UNE ÉTAPE (migration 188) : visible et faisable, mais hors de l'avancement du
   dossier et de tout point d'accès. Une case plutôt qu'un badge cliquable : on doit voir, sans
   survoler, qu'elle se coche — et dans quel état elle est. */
function CaseFacultatif({ etapes, onToggle }) {
  if (typeof onToggle !== "function" || !etapes.length) return null;
  const coche = etapes.every((e) => e.facultatif);
  /* MIXTE : une variante d'un jalon « OU » facultative, l'autre non — possible quand une seule a été
     cochée depuis la section entreprise. La case le montre (ni cochée ni vide) au lieu de mentir. */
  const mixte = !coche && etapes.some((e) => e.facultatif);
  return (
    <label className={"pf-fac" + (coche ? " on" : "")}
      title={mixte
        ? "Facultative pour une partie des variantes seulement : cochez pour l'appliquer à tout le jalon"
        : "Visible et faisable, mais ne compte pas dans l'avancement du dossier et ne bloque aucun point d'accès"}>
      <input type="checkbox" checked={coche} ref={(el) => { if (el) el.indeterminate = mixte; }}
        onChange={() => onToggle(etapes.map((e) => e.slug), !coche)} /> Facultatif
    </label>
  );
}

// Vue « parcours » : jalons enchaînés par des flèches, variantes empilées en « OU ».
// Les étapes incluses forment le flux (bouton ✕ pour retirer) ; un bouton
// « ＋ Ajouter une étape » propose les étapes disponibles (retirées).
/* LES VARIANTES « OU » SE DISPLAYENT ICI mais NE S'ÉDITENT PLUS ICI (2026-10-08) : une équivalence
   est org-wide, et la créer depuis le parcours d'UNE formation surprenait par sa portée. Son
   écriture (ajout/retrait de membres, création) vit désormais dans Modèles → Équivalences ; le
   parcours se contente d'AFFICHER les jalons groupés (groupMilestones + eqMap). */
function ParcoursFlow({ steps, eqMap, groupeMembres, onToggle, onReorder, breakSlug, onSetBreak, onSetPieceCondition, conditions, onToggleFacultatif }) {
  // Les documents de GROUPE (🏢 company_level) ne font PAS partie du parcours du
  // dossier : ils se gèrent uniquement dans « À l'arrivée via une entreprise ».
  const included = steps.filter((s) => s.active && !s.company_level);
  const available = steps.filter((s) => !s.active && !s.company_level);
  // Tout ce qui n'est pas affiché ici (docs de groupe + étapes inactives) est
  // préservé tel quel lors d'un réordonnancement.
  const rest = steps.filter((s) => !(s.active && !s.company_level));
  const groups = groupMilestones(included, eqMap);
  // Ordre inclus + reste (groupe / inactifs) conservé tel quel.
  const glisser = useReordonner((de, vers) => {
    onReorder([...deplacerDans(groups, de, vers).flatMap((g) => g.steps), ...rest]);
  });
  const [adding, setAdding] = useState(false);
  const [ouFor, setOuFor] = useState(null); // slug de tête du jalon dont on ajoute une variante « OU »
  const [chercheDoc, setChercheDoc] = useState("");
  const addRef = useRef(null);

  useEffect(() => {
    if (!adding && !ouFor) return;
    const close = (e) => { if (addRef.current && !addRef.current.contains(e.target)) { setAdding(false); setOuFor(null); } };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [adding, ouFor]);

  /* Les alertes de conditions, RÉUNIES EN TÊTE du parcours. Elles pourraient tenir dans une
     info-bulle sur chaque jalon, mais une info-bulle ne se lit que si on la cherche — et
     personne ne survole un jalon qu'il croit correct. Le texte est donc posé là où on ouvre le
     parcours, avec le repère « ! » sur le jalon concerné pour faire le lien. */
  const alertes = [];
  const vus = new Set();
  for (const g of groups) {
    for (const st of g.steps) {
      if (st.alerte && !vus.has(st.alerte.groupe)) { vus.add(st.alerte.groupe); alertes.push({ ...st.alerte, jalon: g.steps[0].label }); }
    }
  }

  return (
    <div className="parcours compact" ref={addRef}>
      {alertes.length > 0 && (
        <div className="alerte-conditions">
          <div className="alerte-conditions-t">
            <Icon name="alert-triangle" size={15} />
            {alertes.length === 1 ? "Un choix « OU » mal conditionné" : `${alertes.length} choix « OU » mal conditionnés`}
          </div>
          {alertes.map((a, i) => (
            <p key={i}><b>{a.jalon}</b>, {a.texte}</p>
          ))}
        </div>
      )}
      <div className="parcours-flow">
        {groups.map((g, i) => {
          // Slug de rupture porté par ce jalon = dernière étape du groupe.
          const gBreakSlug = g.steps[g.steps.length - 1].slug;
          const brkHere = !!breakSlug && breakSlug === gBreakSlug;
          const canBreak = typeof onSetBreak === "function";
          return (
          <div className="pf-wrap" key={g.steps[0].slug}>
            <div className={"pf-node" + (glisser.saisi === i ? " drag" : "")
              + (glisser.saisi !== null && glisser.vise === i && glisser.saisi !== i ? " cible" : "")}
              {...glisser.proprietes(i)}>
              <span className="pf-grip" {...glisser.poignee(i)} title="Glisser pour réordonner le jalon">⠿</span>
              {g.steps.some((st) => st.alerte) && (
                <span className="pastille-alerte pf-alerte" title={g.steps.find((st) => st.alerte).alerte.texte}>!</span>
              )}
              {g.steps.map((s, j) => (
                <div key={s.slug}>
                  {j > 0 && <div className="pf-or">OU</div>}
                  <div className="pf-variante">
                    <span className="pf-label">{s.label}</span>
                    {stepBadge(s) && <span className="pf-badge">{stepBadge(s)}</span>}
                    <button type="button" className="pf-x" title="Retirer cette étape" onClick={() => onToggle(s.slug)}><Icon name="x" size={13} /></button>
                  </div>
                  {/* Pièce en « OU » : quel dossier fournit CELLE-CI. « Par défaut » = la variante
                      demandée quand aucune autre du groupe ne s'applique (au moins une doit le rester). */}
                  {s.doc_type === "PIECE" && g.steps.length > 1 && typeof onSetPieceCondition === "function" && (
                    <select className="inp pf-cond" style={{ marginTop: 4, fontSize: 11, padding: "2px 4px", width: "100%" }}
                      title="Ce dossier ne se voit demander cette pièce que si la condition est remplie."
                      value={condValue(s.applies_when)}
                      onChange={(e) => onSetPieceCondition(s.slug, condFromValue(e.target.value))}>
                      <option value="">Par défaut (sinon)</option>
                      <option value="fin:PROFESSIONNEL">Si financeur : professionnel</option>
                      <option value="fin:PARTICULIER">Si financeur : particulier</option>
                      {(conditions || []).map((c) => (
                        <option key={c.slug} value={`cond:${c.slug}`}>Si : {c.label}</option>
                      ))}
                    </select>
                  )}
                </div>
              ))}
              {/* Une case par JALON, pas par variante : le dossier n'en suivra qu'une. */}
              <CaseFacultatif etapes={g.steps} onToggle={onToggleFacultatif} />
              {/* « + OU » LIMITÉ AUX ÉQUIVALENCES (2026-10-08). Il n'apparaît QUE si le document du
                  jalon est déclaré interchangeable (Modèles → Équivalences) avec d'autres membres
                  pas encore dans ce parcours ; le menu ne propose QUE ces membres, et le clic se
                  borne à les ACTIVER ici — il n'écrit aucune équivalence (c'était le reproche fait
                  à l'ancien « + OU »). Ni sur un QCM, un émargement ou une pièce : pas d'équivalence. */}
              {typeof groupeMembres === "function" && !g.steps[0].quiz_id
                && g.steps[0].doc_type !== "EMARGEMENT" && g.steps[0].doc_type !== "PIECE"
                && g.steps[0].doc_type !== "REMISE"
                && (() => {
                  const candidats = groupeMembres(g.steps[0].slug)
                    .map((sl) => steps.find((x) => x.slug === sl))
                    .filter((x) => x && !x.active && !x.company_level);
                  if (!candidats.length) return null;
                  return (
                    <button type="button" className={"pf-or-add" + (ouFor === g.steps[0].slug ? " on" : "")}
                      onClick={() => { setAdding(false); setChercheDoc(""); setOuFor(ouFor === g.steps[0].slug ? null : g.steps[0].slug); }}
                      title="Ajouter une variante « OU » (un document déjà déclaré équivalent)">＋ OU</button>
                  );
                })()}
            </div>
            {canBreak ? (
              <button type="button" className={"pf-brk" + (brkHere ? " on" : "")}
                title={brkHere ? "Retirer le point d'accès émargement" : "Placer ici le point d'accès à l'émargement (documents à gauche requis)"}
                onClick={() => onSetBreak(brkHere ? null : gBreakSlug)}>
                <span className="pf-brk-arrow" aria-hidden="true">→</span>
                <span className="pf-brk-flag">🚧</span>
              </button>
            ) : (
              <span className="pf-arrow" aria-hidden="true">→</span>
            )}
          </div>
          );
        })}
        <button type="button" className={"pf-add" + (adding ? " on" : "")}
          onClick={() => { setOuFor(null); setChercheDoc(""); setAdding((a) => !a); }}>
          ＋ Ajouter une étape
        </button>
      </div>

      {/* UN SEUL PANNEAU pour les deux gestes — ajouter une étape, ou une variante « OU ». Même
          liste, même endroit où regarder ; le titre dit lequel est en cours. En mode « OU », le
          vivier se limite aux AUTRES membres de l'équivalence du jalon (jamais un document libre). */}
      {(adding || ouFor) && (() => {
        const jalon = ouFor ? groups.find((g) => g.steps[0].slug === ouFor) : null;
        // « Ajouter une étape » : le référentiel des étapes pas encore dans le parcours.
        // « + OU » : uniquement les membres de l'équivalence du jalon, pas encore actifs.
        const pool = jalon
          ? (typeof groupeMembres === "function" ? groupeMembres(jalon.steps[0].slug) : [])
              .map((sl) => steps.find((x) => x.slug === sl))
              .filter((x) => x && !x.active && !x.company_level)
          : available;
        const t = chercheDoc.trim().toLowerCase();
        const filtre = (l) => (!t ? l : l.filter((s) =>
          [s.label, s.doc_type, s.slug].some((v) => String(v || "").toLowerCase().includes(t))));
        const isQuiz = (s) => s.doc_type === "QCM" || !!s.quiz_id;
        /* QUATRE natures d'étape, donc quatre groupes. Ranger une pièce à fournir parmi les
           « Documents » tromperait : ceux-là, l'école les PRODUIT ; celle-ci, le stagiaire
           l'envoie. Une REMISE (migration 160) n'y a pas sa place non plus, et pour une raison
           voisine : l'école la transmet sans l'avoir produite, et c'est le stagiaire qui en
           accuse réception. Elle s'y est retrouvée le temps d'un déploiement — « OPCO » apparut
           entre « Diplôme » et « Facture Boutique Stagiaire », trois natures confondues sous une
           seule étiquette. C'est le SENS qui change, pas seulement le mot. */
        const isPiece = (s) => s.doc_type === "PIECE";
        const isRemise = (s) => s.doc_type === "REMISE";
        const docs = filtre(pool.filter((s) => !isQuiz(s) && !isPiece(s) && !isRemise(s)));
        const quizzes = filtre(pool.filter(isQuiz));
        const pieces = filtre(pool.filter(isPiece));
        const remises = filtre(pool.filter(isRemise));
        /* Le panneau ne se referme QUE si l'ajout a abouti. Il se fermait d'office, si bien
           qu'un refus faisait disparaître la surface où le motif devait s'afficher : on voyait
           le panneau se fermer et rien d'autre — d'où « je ne peux pas, sans savoir pourquoi ».
           Une activation d'étape, elle, ne peut pas échouer : on ferme aussitôt. */
        // Activer l'étape suffit : en « OU », le membre rejoint le jalon via l'équivalence
        // (groupMilestones les regroupe) ; en « Ajouter », il entre comme étape à part entière.
        const choisir = (s) => { onToggle(s.slug); setAdding(false); setOuFor(null); setChercheDoc(""); };
        const item = (s) => (
          <button type="button" key={s.slug} className="pf-add-item" onClick={() => choisir(s)}>
            <span className="pf-label">{s.label}</span>
            {stepBadge(s) && <span className="pf-badge">{stepBadge(s)}</span>}
          </button>
        );
        return (
          <div className="pf-add-panel">
            <div className="pf-add-head">
              <div className="pf-add-title" style={{ margin: 0 }}>
                {jalon ? <>Variante « OU » de <b style={{ textTransform: "none" }}>{jalon.steps[0].label}</b></> : "Ajouter une étape"}
              </div>
              <button type="button" className="iconbtn" aria-label="Fermer"
                onClick={() => { setAdding(false); setOuFor(null); setChercheDoc(""); }}><Icon name="x" size={14} /></button>
            </div>
            {/* La recherche n'a de sens que sur le long référentiel d'« Ajouter » ; en « OU », le
                vivier tient en quelques documents équivalents, inutile d'y chercher. */}
            {!jalon && pool.length > 6 && (
              <span className="gs-search" style={{ margin: "0 0 10px" }}>
                <Icon name="search" size={14} />
                <input value={chercheDoc} onChange={(e) => setChercheDoc(e.target.value)} autoFocus
                  aria-label="Rechercher un document" placeholder="Rechercher un document…" />
                {chercheDoc && <button className="gs-clear" aria-label="Effacer" onClick={() => setChercheDoc("")}><Icon name="x" size={13} /></button>}
              </span>
            )}
            {jalon ? (
              /* En « OU », on ne propose QUE les autres membres de l'équivalence — un seul groupe,
                 sans découpage par nature : ce sont toujours des documents. */
              pool.length === 0
                ? <div className="pf-add-empty">Aucun autre document équivalent à proposer. Les équivalences se définissent dans Modèles → Équivalences.</div>
                : <div className="pf-add-grid">{pool.map(item)}</div>
            ) : pool.length === 0 ? (
              <div className="pf-add-empty">Toutes les étapes disponibles sont déjà dans le parcours.</div>
            ) : (docs.length === 0 && quizzes.length === 0 && pieces.length === 0 && remises.length === 0) ? (
              // Pas une impasse : on dit ce qui a été cherché, et comment en sortir.
              <div className="pf-add-empty">Aucun document ne correspond à « {chercheDoc.trim()} ».{" "}
                <button type="button" className="lien-nu" onClick={() => setChercheDoc("")}>Tout afficher</button></div>
            ) : (
              <>
                <div className="pf-add-title">Documents{docs.length ? ` (${docs.length})` : ""}</div>
                {docs.length === 0
                  ? <div className="pf-add-empty">Aucun document.</div>
                  : <div className="pf-add-grid">{docs.map(item)}</div>}
                <div className="pf-add-title" style={{ marginTop: 12 }}>
                  Pièces à fournir par le stagiaire{pieces.length ? ` (${pieces.length})` : ""}
                </div>
                {pieces.length === 0
                  ? <div className="pf-add-empty">Aucune pièce au référentiel. Elles se créent dans Paramètres → Pièces justificatives.</div>
                  : <div className="pf-add-grid">{pieces.map(item)}</div>}
                <div className="pf-add-title" style={{ marginTop: 12 }}>
                  Documents remis au stagiaire{remises.length ? ` (${remises.length})` : ""}
                </div>
                {remises.length === 0
                  ? <div className="pf-add-empty">Aucune remise au référentiel. Elles se créent dans Modèles de documents.</div>
                  : <div className="pf-add-grid">{remises.map(item)}</div>}
                <div className="pf-add-title" style={{ marginTop: 12 }}>QCM{quizzes.length ? ` (${quizzes.length})` : ""}</div>
                {quizzes.length === 0
                  ? <div className="pf-add-empty">Aucun QCM disponible.</div>
                  : <div className="pf-add-grid">{quizzes.map(item)}</div>}
              </>
            )}
          </div>
        );
      })()}
    </div>
  );
}

// Section « À l'arrivée via une entreprise » : sous-parcours d'intake entreprise.
// Liste ORDONNÉE (glisser pour réordonner) de documents de GROUPE (🏢) et/ou
// STAGIAIRE choisis parmi les étapes actives du parcours. Repère visuel côté fiche
// entreprise ; n'altère pas le parcours principal.
function CompanySection({ steps, value, onChange, onToggleActive, eqMap, groupeMembres, breakSlug, onSetBreak, onToggleFacultatif }) {
  const [adding, setAdding] = useState(false);
  const [ouFor, setOuFor] = useState(null); // slug de tête du jalon dont on ajoute une variante « OU »
  const ref = useRef(null);
  const bySlug = new Map(steps.map((s) => [s.slug, s]));
  /* AUCUN FILTRE SUR `active`, NI ICI NI DANS LES ÉLIGIBLES — et ce n'est pas un relâchement.
     Cette section N'EST PAS un réordonnancement du parcours du dossier : pour une arrivée par
     entreprise, elle le REMPLACE (`companyParcours` → `if (ent.steps) steps = ent.steps`). Le
     serveur mappe donc ses slugs sur TOUTES les étapes candidates, sans regarder `active` —
     il le fait depuis toujours. Seul cet écran l'interdisait.

     CE QUE LE VERROU COÛTAIT. Pour qu'un document n'existe QUE sur le chemin entreprise — une
     convention de formation professionnelle, un accord de prise en charge — il fallait
     l'activer dans le parcours du dossier, ce qui l'ajoutait du même coup aux arrivées
     individuelles. L'exact contraire du besoin. Un document choisi ici SANS être actif est
     désormais « entreprise seulement », et c'est le seul moyen de l'exprimer. */
  const chosen = value.map((sl) => bySlug.get(sl)).filter(Boolean);
  /* JALONS « OU » DANS LA SECTION ENTREPRISE (2026-10-08). Deux documents déclarés
     interchangeables (devis professionnel / devis AGEFICE, Modèles → Équivalences) forment UN
     seul jalon, leurs variantes empilées — exactement comme le parcours du dossier. Le serveur
     n'en exige qu'une, celle qui s'applique au financeur (resoudreVariantesEntreprise). */
  const groups = groupMilestones(chosen, eqMap);
  const eligible = steps.filter((s) => !value.includes(s.slug));
  const isGroup = (s) => !!s.company_level;
  const isQuiz = (s) => !!s.quiz_id || s.doc_type === "QCM";
  const isEmargement = (s) => s.doc_type === "EMARGEMENT";
  // Candidats « + OU » d'un jalon : les AUTRES membres de son équivalence pas encore dans la
  // section entreprise (jamais un document libre — c'est tout l'objet de la limite).
  const candidatsOu = (lead) => (typeof groupeMembres === "function" ? groupeMembres(lead.slug) : [])
    .filter((sl) => !value.includes(sl))
    .map((sl) => bySlug.get(sl))
    .filter(Boolean);

  useEffect(() => {
    if (!adding && !ouFor) return;
    const close = (e) => { if (ref.current && !ref.current.contains(e.target)) { setAdding(false); setOuFor(null); } };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [adding, ouFor]);

  const add = (slug) => {
    /* ON N'ACTIVE PLUS RIEN À L'AJOUT. Activer un document de groupe était sans effet utile —
       `companyParcours` ne regarde pas `active` — et activer un document stagiaire l'aurait
       ajouté aux arrivées individuelles, ce qu'on cherche justement à éviter. La section
       entreprise décide pour elle-même. */
    onChange([...value.filter((x) => x !== slug), slug]);
    setAdding(false);
  };
  // « + OU » : ajoute un membre de l'équivalence à la section entreprise (jamais un doc libre),
  // et n'écrit aucune équivalence — elle se définit dans Modèles → Équivalences.
  const addOu = (slug) => { onChange([...value.filter((x) => x !== slug), slug]); setOuFor(null); };
  const remove = (slug) => {
    const s = bySlug.get(slug);
    onChange(value.filter((x) => x !== slug));
    if (slug === breakSlug) onSetBreak?.(null); // l'étape portait le point d'accès → on le retire
    if (s && s.company_level && s.active) onToggleActive?.(slug); // doc de groupe : n'existe qu'ici → désactiver
  };
  // Réordonnancement PAR JALON (comme le parcours du dossier) : un jalon « OU » se déplace d'un
  // bloc, ses variantes restant ensemble. On aplatit ensuite en slugs pour `company_steps`.
  const glisser = useReordonner((de, vers) => {
    const flat = deplacerDans(groups, de, vers).flatMap((g) => g.steps.map((s) => s.slug));
    const extra = value.filter((sl) => !flat.includes(sl)); // slugs non résolus conservés
    onChange([...flat, ...extra]);
  });
  const badge = (s, short) => {
    const grp = isGroup(s), quiz = isQuiz(s);
    const text = isEmargement(s) ? (short ? "✍️" : "✍️ Émargement")
      : quiz ? (short ? "❓" : "❓ QCM")
        : grp ? (short ? "🏢" : "🏢 Groupe") : (short ? "S" : "Stagiaire");
    return (
      <span className="pf-badge" style={{ background: grp ? "var(--ember1,#c0392b)" : "var(--surface2)", color: grp ? "#fff" : "var(--text)" }}>
        {text}
      </span>
    );
  };

  return (
    <div className="parcours compact" ref={ref}>
      <p className="hint" style={{ marginTop: 0 }}>
        Parcours quand une <b>entreprise</b> inscrit ses stagiaires : il <b>remplace</b> celui du dossier. Un document
        absent du parcours du dossier n'existera donc que par ce chemin — c'est ainsi qu'on réserve une convention
        professionnelle aux arrivées par entreprise. Glissez pour réordonner · variantes empilées = choix « OU » ·{" "}
        <b style={{ color: "var(--ember1)" }}>🚧</b> = accès émargement (les documents à gauche doivent être signés).
      </p>
      <div className="parcours-flow">
        {groups.map((g, i) => {
          // Le point de rupture est porté par la DERNIÈRE variante du jalon (comme le dossier).
          const gBreakSlug = g.steps[g.steps.length - 1].slug;
          const cands = candidatsOu(g.steps[0]);
          const peutOu = !g.steps[0].quiz_id && g.steps[0].doc_type !== "EMARGEMENT"
            && g.steps[0].doc_type !== "PIECE" && g.steps[0].doc_type !== "REMISE" && cands.length > 0;
          return (
          <div className="pf-wrap" key={g.steps[0].slug}>
            <div className={"pf-node" + (glisser.saisi === i ? " drag" : "")
              + (glisser.saisi !== null && glisser.vise === i && glisser.saisi !== i ? " cible" : "")}
              {...glisser.proprietes(i)}>
              <span className="pf-grip" {...glisser.poignee(i)} title="Glisser pour réordonner">⠿</span>
              {g.steps.map((s, j) => (
                <div key={s.slug}>
                  {j > 0 && <div className="pf-or">OU</div>}
                  <div className="pf-variante">
                    <span className="pf-label">{s.label}</span>
                    {/* « 🏢 Groupe » : signé collectivement, pas par stagiaire ; un document stagiaire
                        se reconnaît à son absence. stepBadge donne le reste (à signer, J-7…). */}
                    {s.company_level && (
                      <span className="pf-badge" style={{ background: "var(--ember1,#c0392b)", color: "#fff" }}>🏢 Groupe</span>
                    )}
                    {stepBadge(s) && <span className="pf-badge">{stepBadge(s)}</span>}
                    {/* Document choisi ici et inactif dans le parcours du dossier : il n'existe QUE
                        pour une arrivée par entreprise — une propriété qu'il faut lire, pas déduire. */}
                    {!s.active && !s.company_level && (
                      <span className="pf-badge" title="Absent du parcours du dossier : ce document n'existe que pour une arrivée par entreprise"
                        style={{ background: "var(--surface2)", color: "var(--muted)", fontStyle: "italic" }}>
                        entreprise seulement
                      </span>
                    )}
                    <button type="button" className="pf-x" title="Retirer de la section entreprise" onClick={() => remove(s.slug)}><Icon name="x" size={13} /></button>
                  </div>
                </div>
              ))}
              {/* Une case par JALON, pas par variante : le dossier n'en suivra qu'une. */}
              <CaseFacultatif etapes={g.steps} onToggle={onToggleFacultatif} />
              {/* « + OU » LIMITÉ AUX ÉQUIVALENCES : n'apparaît que si le document du jalon a d'autres
                  membres (Modèles → Équivalences) pas encore dans la section ; le menu ne propose
                  qu'eux, et le clic se borne à les AJOUTER ici — il n'écrit aucune équivalence. */}
              {peutOu && (
                <button type="button" className={"pf-or-add" + (ouFor === g.steps[0].slug ? " on" : "")}
                  onClick={() => { setAdding(false); setOuFor(ouFor === g.steps[0].slug ? null : g.steps[0].slug); }}
                  title="Ajouter une variante « OU » (un document déjà déclaré équivalent)">＋ OU</button>
              )}
            </div>
            {typeof onSetBreak === "function" ? (
              <button type="button" className={"pf-brk" + (breakSlug === gBreakSlug ? " on" : "")}
                title={breakSlug === gBreakSlug
                  ? "Retirer le point d'accès émargement (entreprise)"
                  : "Placer ici le point d'accès à l'émargement : les documents à gauche devront être signés"}
                onClick={() => onSetBreak(breakSlug === gBreakSlug ? null : gBreakSlug)}>
                <span className="pf-brk-arrow" aria-hidden="true">→</span>
                <span className="pf-brk-flag">🚧</span>
              </button>
            ) : (
              <span className="pf-arrow" aria-hidden="true">→</span>
            )}
          </div>
          );
        })}
        {/* « Ajouter une étape » ferme un éventuel « + OU » en cours (un seul panneau à la fois). */}
        <button type="button" className={"pf-add" + (adding ? " on" : "")}
          onClick={() => { setOuFor(null); setAdding((a) => !a); }}>
          ＋ Ajouter une étape
        </button>
      </div>

      {chosen.length === 0 && <p className="hint" style={{ marginTop: -6 }}>Aucun document dans la section entreprise.</p>}

      {/* PANNEAU « + OU » : uniquement les autres membres de l'équivalence du jalon. Jamais un
          document libre — c'est la limite demandée. L'ajout n'écrit aucune équivalence. */}
      {ouFor && (() => {
        const jalon = groups.find((g) => g.steps[0].slug === ouFor);
        const cands = jalon ? candidatsOu(jalon.steps[0]) : [];
        return (
          <div className="pf-add-panel">
            <div className="pf-add-head">
              <div className="pf-add-title" style={{ margin: 0 }}>
                {jalon ? <>Variante « OU » de <b style={{ textTransform: "none" }}>{jalon.steps[0].label}</b></> : "Variante « OU »"}
              </div>
              <button type="button" className="iconbtn" aria-label="Fermer" onClick={() => setOuFor(null)}><Icon name="x" size={14} /></button>
            </div>
            {cands.length === 0
              ? <div className="pf-add-empty">Aucun autre document équivalent à proposer. Les équivalences se définissent dans Modèles → Équivalences.</div>
              : <div className="pf-add-grid">{cands.map((s) => (
                  <button key={s.slug} type="button" className="pf-add-item" onClick={() => addOu(s.slug)}>
                    {badge(s, true)}<span>{s.label}</span>
                  </button>
                ))}</div>}
          </div>
        );
      })()}

      {adding && (
        <div className="pf-add-panel">
          {eligible.length === 0 ? (
            <>
              <div className="pf-add-title">Étapes disponibles</div>
              <div className="pf-add-empty">Aucun document disponible, activez-le d'abord dans « Dossier particulier ».</div>
            </>
          ) : (
            (() => {
              // Même découpage que « Parcours du dossier » : documents, QCM, puis émargement.
              const docs = eligible.filter((s) => !isQuiz(s) && !isEmargement(s));
              const quizzes = eligible.filter(isQuiz);
              const emargements = eligible.filter(isEmargement);
              const renderItem = (s) => (
                <button key={s.slug} type="button" className="pf-add-item" onClick={() => add(s.slug)}>
                  {badge(s, true)}<span>{s.label}</span>
                </button>
              );
              return (
                <>
                  <div className="pf-add-title">Documents{docs.length ? ` (${docs.length})` : ""}</div>
                  {docs.length === 0
                    ? <div className="pf-add-empty">Aucun document disponible.</div>
                    : <div className="pf-add-grid">{docs.map(renderItem)}</div>}
                  <div className="pf-add-title" style={{ marginTop: 12 }}>QCM{quizzes.length ? ` (${quizzes.length})` : ""}</div>
                  {quizzes.length === 0
                    ? <div className="pf-add-empty">Aucun QCM disponible.</div>
                    : <div className="pf-add-grid">{quizzes.map(renderItem)}</div>}
                  <div className="pf-add-title" style={{ marginTop: 12 }}>Émargement{emargements.length ? ` (${emargements.length})` : ""}</div>
                  {emargements.length === 0
                    ? <div className="pf-add-empty">Aucune feuille d'émargement disponible.</div>
                    : <div className="pf-add-grid">{emargements.map(renderItem)}</div>}
                </>
              );
            })()
          )}
        </div>
      )}
    </div>
  );
}

export default Formations;
