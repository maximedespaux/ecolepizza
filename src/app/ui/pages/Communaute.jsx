import { useContext, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router-dom";
import PageHead from "../components/PageHead.jsx";
import EmptyState from "../components/EmptyState.jsx";
import { Icon } from "../components/Icon.jsx";
import DoughBar from "../components/DoughBar.jsx";
import AvatarCadre from "../components/AvatarCadre.jsx";
import Distinctions from "../components/Distinctions.jsx";
import { euro, colorOf, initials, dateHeure } from "../lib/format.js";
import { coutFiche } from "../lib/coutFiche.js";
import { allergenesAffichees, nomAllergene } from "../lib/allergenes.js";
import { procedeDe } from "../lib/procede.js";
import { computeBuild, gfmt } from "../lib/dough.js";
import { useCountUp } from "../lib/useCountUp.js";
import { useEchap } from "../lib/useEchap.js";
import { QuestionCard, QuestionModal, QuestionForm, AnnonceCard } from "../components/QuestionPost.jsx";
import { garnitureCost, realisationAxes, svcLabel, fourLabel } from "../lib/garnitures.js";
import { cadrePorteDe, cadreClass, cadreStyle, cadreValeur, useCadreChoisi } from "../lib/cadres.js";
import { UserContext } from "../context/UserContext.jsx";
import { peutEcrire } from "../lib/nav.js";
import { parseAvatar, pingCommunaute } from "../lib/gamification.js";
import { photoFicheUrl, getSharedRecipes, getRecipe, createRecipe, getAuthorProfile, likeRecipe, addRecipeComment, updateRecipeComment, deleteRecipeComment, markCommunitySeen, markRecipeRead, getPosts, updatePost, deleteRecipe } from "../api/apiClient.js";
import FicheRecette from "./FicheRecette.jsx";
import { KIND_MODE } from "../lib/rayonsFiches.js";

/**
 * Temps de présence à l'écran avant qu'un halo « j'aime » s'éteigne.
 *
 * Cale sur la durée d'UNE pulsation dorée (voir .comm-card2.halo-aime dans app.css) : le halo
 * joue son cycle en entier, puis s'efface. À 1,2 s il s'interrompait au milieu d'une
 * respiration — on voyait quelque chose bouger sans avoir le temps de lire quoi.
 *
 * Si l'un des deux change, changer l'autre : c'est leur égalité qui produit l'effet.
 */
const VU_DELAI_MS = 2000;

/**
 * Une carte de la galerie, et ses deux halos.
 *
 * LES DEUX SIGNAUX NE S'ÉTEIGNENT PAS AU MÊME MOMENT, et c'est tout l'objet de ce composant :
 *
 *   · COMMENTAIRE — il appelle une réponse. Son halo bat jusqu'à ce qu'on OUVRE la fiche.
 *     Traverser la galerie ne suffit pas : on ne les a pas lus. L'extinction est portée par
 *     le serveur (recipe_read), donc elle survit à un rechargement et à dix visites.
 *
 *   · J'AIME — il n'appelle rien. Le VOIR suffit. Son halo s'éteint dès que la carte a
 *     réellement passé un moment à l'écran, ici même, sans rien demander au serveur : la
 *     visite l'a déjà éteint côté base (community_seen_at).
 *
 * D'où l'IntersectionObserver : « vu » veut dire vu, pas « présent dans une page qu'on a
 * ouverte ». Une carte tout en bas d'une galerie de 200, jamais atteinte par le défilement,
 * n'a pas été vue — son halo l'attendra.
 */
function CommCard({ recipe: s, children }) {
  const ref = useRef(null);
  const [aimeVu, setAimeVu] = useState(false);
  /**
   * `new_likes` est FIGÉ à la première vue, et c'est indispensable.
   *
   * La page marque la visite dès la galerie reçue — c'est ce qui fait retomber la pastille du
   * menu. Mais du coup, toute relecture ultérieure de la galerie renvoie `new_likes: 0` : la
   * visite a eu lieu, le serveur a raison de le dire. Sans ce gel, cette seconde réponse
   * éteignait le halo à la milliseconde où elle arrivait — mesuré à 1 ms en développement, où
   * React monte les composants deux fois.
   *
   * Autrement dit, la page invalidait elle-même la donnée dont son propre affichage dépendait.
   * Le halo appartient à la visite en cours ; seul l'IntersectionObserver l'éteint.
   *
   * Les commentaires, eux, RESTENT réactifs : ouvrir une fiche remet son `new_comments` à zéro
   * dans la liste, et c'est ainsi que leur halo doit s'éteindre.
   */
  const [aimeInitial] = useState(() => s.new_likes > 0);
  const haloAime = aimeInitial && !aimeVu;
  const haloCom = s.new_comments > 0;

  useEffect(() => {
    if (!haloAime || !ref.current) return;
    // Sans IntersectionObserver (navigateur ancien), on n'insiste pas : le halo restera le
    // temps de la visite, ce qui est un défaut bien plus discret qu'un halo jamais éteint.
    if (typeof IntersectionObserver === "undefined") return;
    let minuteur = null;
    const obs = new IntersectionObserver(([e]) => {
      if (e.isIntersecting) {
        // Repartir avant la fin ne compte pas : le minuteur est annulé plus bas.
        minuteur = setTimeout(() => setAimeVu(true), VU_DELAI_MS);
      } else if (minuteur) {
        clearTimeout(minuteur); minuteur = null;
      }
    }, { threshold: 0.6 });
    obs.observe(ref.current);
    return () => { if (minuteur) clearTimeout(minuteur); obs.disconnect(); };
  }, [haloAime]);

  const cls = ["comm-card2", haloCom ? "halo-com" : "", haloAime ? "halo-aime" : ""].filter(Boolean).join(" ");
  return <div ref={ref} className={cls}>{children}</div>;
}

/**
 * Communauté — les fiches techniques partagées par les stagiaires de l'organisme,
 * en galerie de cartes. Chaque carte porte son type (pâte / préparation / recette),
 * son auteur, ses « j'aime » et ses commentaires. Un clic ouvre le détail en modale
 * (ingrédients, coût, prix conseillé, fil de commentaires). On peut aimer, commenter,
 * ou enregistrer une fiche dans ses propres fiches pour l'adapter.
 */
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
// Wishlist (« mettre de côté ») — distincte de « Enregistrer » (qui copie la fiche). Stockée en
// localStorage en attendant un endpoint serveur (comme les likes) → à synchroniser plus tard.
const WISH_KEY = "impasto.wishlist";
const readWish = () => { try { return new Set(JSON.parse(localStorage.getItem(WISH_KEY)) || []); } catch { return new Set(); } };
const writeWish = (s) => { try { localStorage.setItem(WISH_KEY, JSON.stringify([...s])); } catch { /* ignore */ } };
/* Le filtre porte sur la NATURE de la publication, fiches et questions confondues : c'est ce
   qui permet au fil de rester unique tout en laissant chacun aller droit à ce qu'il cherche.
   « Entraide » d'abord après « Toutes » — c'est la nature qu'on vient consulter, les fiches se
   parcourent, les questions s'attendent. */
const KIND_TABS = [
  { k: "ALL", label: "Tout" },
  { k: "ECHANGE", label: "Entraide" },
  { k: "PATE", label: "Empâtements" },
  { k: "PREPARATION", label: "Préparations" },
  { k: "RECETTE", label: "Réalisations" },
];
// Type de fiche → libellé, couleur d'accent et icône (badges).
const kindMeta = (k) => (
  k === "PATE" ? { label: "Empâtement", color: "var(--gold)", icon: "wheat" }
    : k === "PREPARATION" ? { label: "Préparation", color: "var(--green)", icon: "list-checks" }
      : { label: "Réalisation", color: "var(--ember1)", icon: "pizza" }
);
// Hashtags (#tag) de la description → badges.
const TAG_RE = /#[\p{L}\p{N}_-]+/gu;
const parseTags = (s) => Array.from(new Set((String(s || "").match(TAG_RE) || []).map((t) => t.slice(1))));
function Tags({ text }) {
  const tags = parseTags(text);
  if (!tags.length) return null;
  return <div className="tag-row">{tags.map((t) => <span key={t} className="badge-tag">#{t}</span>)}</div>;
}

/**
 * En-tête de publication : QUI parle, avant ce qui est dit.
 *
 * La carte annonçait d'abord son titre, l'auteur venait en petit dessous. Or une réponse de
 * Maestro ne se lit pas comme celle d'un Bronze : l'identité doit arriver en premier, et le
 * cadre à une taille où il se voit — à 18 px l'anneau dégradé n'était qu'un liseré, invisible
 * pour la récompense qu'il est censé être.
 *
 * `AvatarCadre` est le composant prévu pour ça (il fait suivre l'épaisseur de l'anneau au
 * diamètre) ; il était écrit et appelé nulle part.
 */
function PostHead({ id, name, avatar, cadre, date, onOpen, children }) {
  const av = avatar ? parseAvatar(avatar) : null;
  const [prenom = "", nom = ""] = String(name || "Stagiaire").split(" ");
  const ouvrir = (e) => { e.stopPropagation(); if (id) onOpen(id); };
  return (
    <div className="post-head">
      <AvatarCadre
        avatar={av}
        initiales={initials(prenom, nom)}
        cadre={cadreValeur(cadre)}
        size={38}
        title={`Voir le profil${cadre && cadre.id !== "aucun" ? ` · cadre ${cadre.nom}` : ""}`}
        onClick={ouvrir}
      />
      <span className="post-who">
        <button className="post-name" onClick={ouvrir}>{name || "Stagiaire"}</button>
        <span className="post-date">{dateHeure(date)}</span>
      </span>
      {children}
    </div>
  );
}

/**
 * Les visages de ceux qui ont commenté, en rang serré sur la carte.
 *
 * Un compteur dit COMBIEN, il ne dit pas QUI — et « 4 commentaires » n'a pas le même poids
 * selon qu'ils viennent d'inconnus ou du formateur. Reconnaître un visage évite d'ouvrir la
 * fiche pour le découvrir.
 *
 * Le chevauchement est volontaire : il tient dans la place d'un seul avatar et demi, et se
 * lit comme un groupe plutôt que comme une liste. Le plus récent devant — c'est celui dont
 * la réponse attend.
 *
 * Chaque pastille est cliquable et ouvre le profil, comme l'auteur juste au-dessus : une
 * pastille qui ressemble à l'AuthorChip et ne réagirait pas serait une fausse promesse.
 */
function Commenters({ gens, total, cadreDe, onOpen }) {
  if (!gens || !gens.length) return null;
  const reste = Math.max(0, (total || gens.length) - gens.length);
  return (
    <span className="comm-faces" title={gens.map((g) => g.name || "Stagiaire").join(", ") + (reste ? ` et ${reste} autre${reste > 1 ? "s" : ""}` : "")}>
      {gens.map((g, i) => {
        const av = g.avatar ? parseAvatar(g.avatar) : null;
        // Le cadre vaut ici aussi : c'est la seule chose qui distingue, dans la rangée, la
        // réponse d'un Maestro de celle d'un débutant. Anneau aminci (`sm`) — à 21 px,
        // l'épaisseur de 3 px des grands avatars mangeait le visage.
        const c = cadreDe(g.user_id, g.done, g.cadre, g.cadres_ex);
        return (
          <button key={g.user_id || i} className={`comm-face${c.id !== "aucun" ? ` ${cadreClass(c.valeur || c.id)} sm` : ""}`}
            aria-label={`${g.name || "Stagiaire"}${c.id !== "aucun" ? ` · cadre ${c.nom}` : ""}`}
            style={{ zIndex: gens.length - i, ...cadreStyle(c.valeur), ...(av ? { background: av.color, color: "#fff" } : null) }}
            onClick={(e) => { e.stopPropagation(); if (g.user_id) onOpen(g.user_id); }}>
            {av ? av.emoji : <Icon name="user" size={10} />}
          </button>
        );
      })}
      {reste > 0 && <span className="comm-face reste">+{reste}</span>}
    </span>
  );
}

// Fenêtre profil de l'auteur : avatar, nom, nombre de fiches partagées, cœurs reçus.
function ProfileModal({ profile, loading, cadre: cadreProfil, onClose }) {
  useEchap(onClose);
  const av = profile && profile.avatar ? parseAvatar(profile.avatar) : null;
  // Les deux compteurs montent de 0 à leur valeur — c'est le seul endroit de la Communauté
  // où l'on regarde le bilan de quelqu'un, et un nombre qui s'installe se retient mieux qu'un
  // nombre déjà posé. Le hook respecte prefers-reduced-motion et rend la valeur finale d'emblée.
  const fiches = useCountUp(profile?.shared_count || 0, { duration: 700 });
  const coeurs = useCountUp(profile?.likes_received || 0, { duration: 700 });
  return createPortal(
    /* Conteneur `stu-app` : un portail sort de StudentLayout et reviendrait au registre
       « administration » (Mulish, coins 12 px) au milieu de l'espace stagiaire. `stu-app-nu`
       coupe le halo, sinon peint une seconde fois par-dessus le voile. */
    <div className="stu-app stu-app-nu">
    <div className="overlay">
      <div className="modal" style={{ maxWidth: 360 }}>
        <div className="mhead">
          <h3 style={{ fontSize: 16 }}>Profil</h3>
          <button className="x" onClick={onClose} aria-label="Fermer"><Icon name="x" size={16} /></button>
        </div>
        <div className="mbody" style={{ textAlign: "center", padding: "22px 20px" }}>
          {loading || !profile ? <p className="hint">Chargement…</p> : (
            <>
              {/* Le cadre de parcours entoure le grand avatar : c'est le seul endroit de la
                  Communauté où on regarde quelqu'un en face, il mérite l'effet complet —
                  entrée ressort, et un halo tiré de la couleur de l'avatar. */}
              <span className={`prof-ava-wrap ${cadreProfil.id !== "aucun" ? "a-cadre" : ""}`}
                style={{ "--halo": av ? av.color : "var(--ember1)" }}>
                {/* UN SEUL `style`, FUSIONNÉ. Il y en avait DEUX sur cet élément : en JSX c'est le
                    dernier qui gagne, donc `cadreStyle` était purement jeté — et avec lui la
                    variable `--cadre-c`, c'est-à-dire la couleur de la formation. Le cadre de
                    quête s'affichait ici dans sa teinte de repli, pas dans la sienne : très
                    exactement ce que le commit qui a introduit la ligne était censé apporter.
                    Rien ne le signalait à l'écran — un anneau coloré autrement reste un anneau. */}
                <span className={`prof-ava ${cadreClass(cadreProfil.valeur || cadreProfil.id)}`}
                  style={{ ...cadreStyle(cadreProfil.valeur), background: av ? av.color : "var(--surface2)" }}>{av ? av.emoji : <Icon name="user" size={26} />}</span>
              </span>
              {cadreProfil.id !== "aucun" && (
                <div style={{ fontSize: 11.5, fontWeight: 700, color: "var(--muted)", marginTop: 8 }}>Cadre {cadreProfil.nom}</div>
              )}
              <div style={{ fontWeight: 800, fontSize: 18, marginTop: 10 }}>{profile.name}</div>
              {profile.company && <div style={{ fontSize: 13, color: "var(--muted)", marginTop: 2, display: "flex", alignItems: "center", justifyContent: "center", gap: 5 }}><Icon name="building" size={13} /> {profile.company}</div>}
              {profile.badges && profile.badges.length > 0 && (
                <div style={{ display: "flex", flexWrap: "wrap", gap: 5, justifyContent: "center", marginTop: 10 }}>
                  {/* Même repli que partout ailleurs (profil personnel, carte Pizza Quest,
                      fiches formation) : à défaut de couleur choisie par l'organisme, on
                      DÉRIVE une couleur stable du code. Le repli « navy » qui traînait ici
                      peignait en bleu marine toutes les formations sans couleur — le même
                      niveau n'avait donc pas la même teinte selon le profil consulté. */}
                  {profile.badges.map((b) => (
                    <span key={b.code} className="badge n mono" title={b.title || b.code}
                      style={{ background: b.color || colorOf(b.code), color: "#fff", borderColor: "transparent", fontSize: 10, padding: "2px 8px" }}>
                      {b.code}
                    </span>
                  ))}
                </div>
              )}
              <div className="prof-stats">
                <span><b className="chiffres">{fiches}</b><span className="hint">fiche{profile.shared_count > 1 ? "s" : ""} partagée{profile.shared_count > 1 ? "s" : ""}</span></span>
                <span><b className="chiffres"><Icon name="heart" size={15} fill="currentColor" /> {coeurs}</b><span className="hint">cœur{profile.likes_received > 1 ? "s" : ""} reçu{profile.likes_received > 1 ? "s" : ""}</span></span>
              </div>
              {(profile.phone || profile.email) && (
                <div style={{ marginTop: 16, textAlign: "left", display: "flex", flexDirection: "column", gap: 6 }}>
                  {profile.phone && <span style={{ fontSize: 13, display: "flex", alignItems: "center", gap: 7 }}><Icon name="phone" size={13} /> {profile.phone}</span>}
                  {profile.email && <span style={{ fontSize: 13, display: "flex", alignItems: "center", gap: 7 }}><Icon name="mail" size={13} /> {profile.email}</span>}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
    </div>,
    document.body
  );
}

// Coûts d'une fiche (pour le détail) : coût matière par pizza + prix conseillé — LE calcul de
// l'éditeur (lib/coutFiche.js). Celui d'ici ajoutait une pâte estimée à toute fiche, y compris à
// une réalisation qui importe déjà son empâtement : la pâte y était comptée deux fois, et la
// Communauté annonçait un autre prix que la fiche de son auteur.
function costs(d) {
  const c = coutFiche(d);
  return { per: c.total, price: c.prix ?? c.total, nb: Math.max(1, num(d.servings)), lignes: c.lignes, ingSum: c.total };
}

/**
 * LE PROCÉDÉ D'UNE FICHE PARTAGÉE, replié : « Procédé · 4 étapes › ». Le procédé d'une préparation
 * ou d'une réalisation ne se voyait nulle part dans la Communauté (relevé sur un « saumon gravlax »,
 * 2026-09-29) — seul le déroulé d'une pâte, et seulement dans le détail. Un `<details>` natif :
 * clavier et lecteur d'écran sans rien ajouter. Rien à montrer, rien d'affiché.
 */
function ProcedeRepli({ fiche, dansDetail = false }) {
  const { etapes, cuisson } = procedeDe(fiche);
  if (!etapes.length && !cuisson) return null;
  const compte = etapes.length ? `${etapes.length} étape${etapes.length > 1 ? "s" : ""}` : "cuisson";
  return (
    <details className={"comm-procede" + (dansDetail ? " dans-detail" : "")}>
      <summary>
        <Icon name="list-ordered" size={15} />
        <span>Procédé</span>
        <span className="comm-procede-n">{compte}</span>
        <Icon name="chevron-right" size={16} />
      </summary>
      {etapes.length > 0 && (
        <ol>
          {etapes.map((e, i) => <li key={i}>{e.titre && <b>{e.titre}. </b>}{e.texte}</li>)}
        </ol>
      )}
      {cuisson && <p className="comm-procede-cuisson"><Icon name="flame" size={13} /> Cuisson : {cuisson}</p>}
    </details>
  );
}

// Fil de commentaires — défini AU NIVEAU MODULE (hors de Communaute). S'il était défini dans
// le composant, il serait recréé à chaque frappe et le <textarea> perdrait le focus (une lettre
// puis sortie du champ). Les états/handlers sont passés en props.
function CommentThread({ id, comments, editing, setEditing, draft, setDraft, onSubmit, onSaveEdit, onDelete, cadreDe, onProfil, peutModerer }) {
  const cs = comments[id];
  return (
    <div className="comm-thread">
      {!cs ? <p className="hint" style={{ margin: 0 }}>Chargement…</p> : cs.length === 0 ? (
        <p className="hint" style={{ margin: 0 }}>Sois le premier à commenter cette fiche.</p>
      ) : cs.map((c) => (
        <div key={c.id} className="comm-c">
          {/* Le VISAGE du commentateur. Ce fil était la dernière liste de la Communauté à
              n'afficher que des noms, alors que la fiche au-dessus porte un avatar et son
              cadre — et que les pastilles « qui a commenté » en montrent déjà, juste à côté. */}
          <AvatarCadre avatar={c.author_avatar ? parseAvatar(c.author_avatar) : null}
            initiales={initials(...String(c.author_name || "Stagiaire").split(" ").slice(0, 2))}
            cadre={cadreValeur(cadreDe(c.user_id, c.author_done, c.author_cadre, c.author_cadres_ex))}
            size={30} title={c.author_name}
            onClick={c.user_id ? () => onProfil(c.user_id) : undefined} />
          <div style={{ flex: 1, minWidth: 0 }}>
            <span style={{ fontSize: 12 }}><b>{c.author_name || "Stagiaire"}</b> <span className="hint">· {c.created_at ? dateHeure(c.created_at) : "à l'instant"}</span></span>
            {editing[c.id] != null ? (
              <div style={{ marginTop: 4 }}>
                <textarea className="inp" rows={2} value={editing[c.id]} onChange={(e) => setEditing((m) => ({ ...m, [c.id]: e.target.value }))} style={{ width: "100%" }} />
                <div style={{ display: "flex", gap: 6, marginTop: 4 }}>
                  <button className="btn sm primary" disabled={!editing[c.id].trim()} onClick={() => onSaveEdit(id, c.id)}><Icon name="check" size={12} /> Enregistrer</button>
                  <button className="btn sm ghost" onClick={() => setEditing((m) => { const n = { ...m }; delete n[c.id]; return n; })}>Annuler</button>
                </div>
              </div>
            ) : (
              <span style={{ display: "block", fontSize: 13.5, whiteSpace: "pre-wrap", wordBreak: "break-word" }}>{c.body}</span>
            )}
          </div>
          {(c.mine || peutModerer) && editing[c.id] == null && (
            <span style={{ display: "flex", gap: 2 }}>
              {/* MODIFIER reste à l'auteur : corriger les mots de quelqu'un d'autre, c'est les
                  lui faire dire. La modération RETIRE, elle ne réécrit pas. */}
              {c.mine && (
                <button className="iconbtn" title="Modifier" onClick={() => setEditing((m) => ({ ...m, [c.id]: c.body }))}><Icon name="pencil" size={13} /></button>
              )}
              <button className="iconbtn del" title={c.mine ? "Supprimer" : "Supprimer (modération)"}
                onClick={() => onDelete(id, c.id)}><Icon name="trash" size={13} /></button>
            </span>
          )}
        </div>
      ))}
      <textarea className="inp" rows={2} value={draft[id] || ""} onChange={(e) => setDraft((m) => ({ ...m, [id]: e.target.value }))} placeholder="Ajoute un commentaire…" style={{ marginTop: 10, width: "100%" }} />
      <button className="btn sm primary" disabled={!(draft[id] || "").trim()} onClick={() => onSubmit(id)} style={{ marginTop: 6 }}><Icon name="send" size={13} /> Commenter</button>
    </div>
  );
}

export default function Communaute() {
  const [list, setList] = useState([]);
  const [openId, setOpenId] = useState(null);       // fiche dont le détail est ouvert (modale)
  const [detail, setDetail] = useState(null);
  const [busy, setBusy] = useState(false);
  const [likeState, setLikeState] = useState({});   // id -> { liked, count }
  const [comments, setComments] = useState({});     // id -> [commentaire] (chargé à la demande)
  const [draft, setDraft] = useState({});           // id -> texte du nouveau commentaire
  const [editing, setEditing] = useState({});       // cid -> texte en cours d'édition
  const [sort, setSort] = useState("recent");       // "recent" | "liked"
  const [query, setQuery] = useState("");           // recherche plein texte
  const [kindFilter, setKindFilter] = useState("ALL"); // ALL | PATE | PREPARATION | RECETTE
  const [wish, setWish] = useState(readWish);           // fiches mises de côté (localStorage)
  const [onlyWish, setOnlyWish] = useState(false);      // filtre « ma wishlist »
  const [profileOpen, setProfileOpen] = useState(false);
  const [profile, setProfile] = useState(null);
  const [profileId, setProfileId] = useState(null);  // à qui appartient le profil ouvert
  const [posts, setPosts] = useState([]);           // questions et annonces (espace d'échange)
  const [openPost, setOpenPost] = useState(null);   // publication ouverte en détail
  // `composer` ne dit plus seulement « ouvert » mais QUOI ouvrir : « Créer une annonce »
  // doit tomber directement du bon côté du formulaire (null | "QUESTION" | "ANNONCE").
  const [composer, setComposer] = useState(null);
  const [editFiche, setEditFiche] = useState(null); // { id, kind } — modération : corriger la fiche d'un autre dans l'éditeur
  const [deplie, setDeplie] = useState(false);      // bandeau : voir les annonces précédentes
  const toggleWish = (id) => setWish((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); writeWish(n); return n; });
  const navigate = useNavigate();

  // Échap referme le détail. La modale de profil a le sien : ouverte par-dessus, elle capte
  // l'évènement en premier et l'arrête — Échap ne referme donc jamais les deux d'un coup.
  useEchap(() => setOpenId(null), !!openId);
  const { user } = useContext(UserContext);
  const moi = user?.id;
  // Qui arrive par le menu de l'école — même liste que `STAFF` dans nav.js. STAGIAIRE et
  // INTERVENANT entrent par l'espace stagiaire : même page, autre lecteur (cf. l'accroche).
  const duBureau = ["SUPER_ADMIN", "ADMIN_ORGANISME", "SECRETARIAT", "FORMATEUR"].includes(user?.role);
  // Qui parle AU NOM DE L'ÉCOLE — même liste que `STAFF` dans community.controller. Le
  // formateur en est exclu : il est en salle avec eux, il n'engage pas l'organisme.
  const peutAnnoncer = ["SUPER_ADMIN", "ADMIN_ORGANISME", "SECRETARIAT"].includes(user?.role);
  /* Qui DÉCERNE les cadres exclusifs — ce que le serveur accepte sur PATCH /stagiaires/:id, par où
     passe l'écriture : la rubrique /stagiaires en modification (cf. peutEcrire). Ce n'est PAS la
     règle de l'annonce ci-dessus, qui reste au seul rôle côté serveur : parler au nom de l'école
     ne se délègue pas par le menu, modifier une fiche stagiaire si. */
  const peutDecerner = peutEcrire(user, "/stagiaires");
  // Le choix de cadre vit dans le navigateur de chacun : on ne le connaît donc QUE pour
  // l'utilisateur courant. Pour les autres, on retombe sur leur cadre de parcours, seule
  // information dont le serveur dispose aujourd'hui (cf. CHANTIERS.md §4.2 point 6).
  const monChoix = useCadreChoisi(moi);
  /**
   * Le cadre d'une personne, dans l'ordre des sources qui font foi.
   *
   * POUR SOI : le choix LOCAL d'abord. Il est déjà écrit en base, mais le lire depuis la
   * réponse serveur ferait attendre un aller-retour pour voir son propre changement — le
   * local donne l'effet immédiat, le serveur assure la diffusion.
   *
   * POUR LES AUTRES : leur choix tel que le serveur le connaît (`author_cadre`, migration
   * 113). À défaut — migration non jouée, ou aucun choix exprimé — on retombe sur leur cadre
   * de PARCOURS, déduit du nombre de formations terminées.
   *
   * Dans les deux cas la POSSESSION est revérifiée ici, à la lecture : un cadre choisi puis
   * perdu (donnée corrigée par l'école) cesse d'être affiché sans qu'il faille repasser sur
   * la base.
   */
  const cadreDe = (id, done = 0, choixServeur = null, exclusifs = []) => {
    /* LE CADRE « ÉCOLE » TIENT AU RÔLE, pas à une formation ni à une attribution. La possession
       étant revérifiée ici, il était REJETÉ : la liste des cadres possédés vient du serveur, et
       le serveur ne la connaît qu'une fois la migration 126 jouée. On voyait donc son avatar
       changer tout de suite (localStorage) mais son cadre disparaître dans le fil — pour soi,
       alors que la page sait parfaitement qu'on est du bureau. Pour les AUTRES, c'est bien le
       serveur qui tranche : `enrichirAuteurs` pose « ecole » dans les cadres possédés. */
    const aMoi = id && id === moi;
    const possedes = aMoi && duBureau ? [...exclusifs, "ecole"] : exclusifs;
    return cadrePorteDe(aMoi ? monChoix : choixServeur, done, possedes);
  };

  function openProfile(userId) {
    setProfile(null); setProfileId(userId); setProfileOpen(true);
    getAuthorProfile(userId).then((r) => setProfile(r.data)).catch(() => setProfileOpen(false));
  }

  useEffect(() => {
    getSharedRecipes().then((r) => {
      const data = r.data || [];
      setList(data);
      const ls = {}; data.forEach((s) => { ls[s.id] = { liked: !!s.liked, count: s.like_count || 0 }; });
      setLikeState(ls);
      // « Vu » seulement UNE FOIS LA GALERIE REÇUE, et jamais avant : le serveur calcule les
      // repères de nouveauté à partir de cette même date. La poser à l'entrée dans la page
      // les effacerait avant qu'on ait pu les voir. Les repères de CETTE visite restent
      // affichés — ils vivent dans `data`, déjà en main — et auront disparu à la suivante.
      // Les j'aime s'eteignent a la VISITE : on le dit au serveur tout de suite, la pastille
      // du menu retombe d'autant. Les halos de CETTE visite restent affiches — ils vivent
      // dans `data`, deja en main — et auront disparu a la suivante.
      markCommunitySeen().then(pingCommunaute).catch(() => {});
    }).catch(() => {});
    chargerPosts();
  }, []);
  // Chargement SÉPARÉ des questions : deux sources, un seul fil. Un échec de l'une ne doit pas
  // vider l'autre — c'est aussi ce qui fait que la page reste utile si la migration 114 n'est
  // pas jouée (l'API répond alors une liste vide).
  const chargerPosts = () => getPosts().then((r) => setPosts(r.data || [])).catch(() => {});

  /* Épingler / dépingler une annonce. On recharge au lieu de retoucher l'état local : c'est le
     SERVEUR qui décide de l'ordre (pinned DESC, puis date), et le reproduire ici serait un
     second classement à tenir d'accord avec le premier. Le PATCH est déjà réservé au bureau. */
  async function basculerEpingle(a) {
    try { await updatePost(a.id, { pinned: !a.pinned }); await chargerPosts(); }
    catch { /* le serveur a le dernier mot : en cas de refus, l'affichage reste tel quel */ }
  }
  useEffect(() => {
    if (!openId) { setDetail(null); return; }
    setDetail(null);
    // Ouvrir la fiche, c'est LIRE ses commentaires : le halo s'eteint ici et nulle part
    // ailleurs. On le retire aussi de la liste en memoire, sans recharger la galerie —
    // sinon la carte resterait cerclee derriere la modale qu'on vient d'ouvrir.
    markRecipeRead(openId).then(pingCommunaute).catch(() => {});
    setList((l) => l.map((x) => (x.id === openId ? { ...x, new_comments: 0 } : x)));
    getRecipe(openId).then((r) => { setDetail(r.data); ingest(r.data); }).catch(() => setDetail(null));
  }, [openId]);

  // Mémorise les infos sociales (likes + commentaires) renvoyées par getRecipe.
  const ingest = (d) => {
    setLikeState((m) => ({ ...m, [d.id]: { liked: !!d.liked, count: d.like_count || 0 } }));
    setComments((m) => ({ ...m, [d.id]: d.comments || [] }));
  };
  const bumpList = (id, patch) => setList((ls) => ls.map((x) => (x.id === id ? { ...x, ...patch(x) } : x)));
  const commentCount = (s) => (comments[s.id] ? comments[s.id].length : (s.comment_count || 0));

  async function toggleLike(id) {
    try {
      const r = await likeRecipe(id);
      setLikeState((m) => ({ ...m, [id]: { liked: r.data.liked, count: r.data.like_count } }));
      bumpList(id, () => ({ like_count: r.data.like_count, liked: r.data.liked }));
    } catch { /* ignore */ }
  }
  async function submitComment(id) {
    const body = (draft[id] || "").trim();
    if (!body) return;
    try {
      const r = await addRecipeComment(id, body);
      setComments((m) => ({ ...m, [id]: [...(m[id] || []), r.data] }));
      bumpList(id, (x) => ({ comment_count: (x.comment_count || 0) + 1 }));
      setDraft((m) => ({ ...m, [id]: "" }));
    } catch { /* ignore */ }
  }
  async function saveEdit(id, cid) {
    const body = (editing[cid] || "").trim();
    if (!body) return;
    try {
      const r = await updateRecipeComment(id, cid, body);
      setComments((m) => ({ ...m, [id]: (m[id] || []).map((c) => (c.id === cid ? { ...c, body: r.data.body } : c)) }));
      setEditing((m) => { const n = { ...m }; delete n[cid]; return n; });
    } catch { /* ignore */ }
  }
  async function delComment(id, cid) {
    try {
      await deleteRecipeComment(id, cid);
      setComments((m) => ({ ...m, [id]: (m[id] || []).filter((c) => c.id !== cid) }));
      bumpList(id, (x) => ({ comment_count: Math.max(0, (x.comment_count || 0) - 1) }));
    } catch { /* ignore */ }
  }

  /* Supprimer une fiche — modération (décidé le 2026-10-14). Elle part de la communauté ET des
     fiches de son auteur : c'est une SUPPRESSION, pas un simple retrait du fil. La confirmation le
     dit en toutes lettres (« définitivement », l'auteur nommé) pour qu'on mesure le geste. */
  async function supprimerFiche(d) {
    if (!window.confirm(`Supprimer « ${d.name} » ?\n\nLa fiche est retirée de la communauté ET supprimée des fiches de ${d.author_name || "son auteur"}. Cette action est définitive.`)) return;
    setBusy(true);
    try {
      await deleteRecipe(d.id);
      setOpenId(null);
      setList((p) => p.filter((x) => x.id !== d.id));
    } catch (e) { window.alert(e.message || "Suppression impossible."); }
    finally { setBusy(false); }
  }

  async function copyToMine(d) {
    setBusy(true);
    try {
      // La copie devient MA fiche. Toute fiche étant partagée (plus de visibilité au choix), le
      // serveur la crée « SHARED » — inutile de passer `visibility`.
      await createRecipe({ ...d, id: null, name: `${d.name} (copie)` });
      navigate("/fiches-techniques");
    } catch { /* ignore */ }
    finally { setBusy(false); }
  }

  /* LE FIL UNIQUE.
     Deux sources — les fiches partagées et les publications d'entraide — fusionnées en un seul
     flux. Chaque élément est étiqueté `_post` pour que le rendu sache quoi dessiner ; le tri
     et la recherche, eux, travaillent sur des champs communs normalisés (`_date`, `_texte`). */
  const q = query.trim().toLowerCase();
  /* LES ANNONCES SORTENT DU FIL. Elles viennent de l'école, s'adressent à tout le monde et
     périment vite ; laissées dans le flux, elles se classaient comme le reste — une question
     très commentée pouvait pousser « la session de mardi est décalée » hors du premier écran.
     Elles ont donc leur bandeau, en tête, avant les filtres (qui ne les concernent pas). Le
     serveur les rend déjà `pinned` d'abord, puis de la plus récente à la plus ancienne. */
  const annonces = posts.filter((p) => p.kind === "ANNONCE");
  const fiches = list.map((x) => ({ ...x, _post: false, _date: x.updated_at, _texte: [x.name, x.description, x.type, x.author_name] }));
  const echanges = posts.filter((p) => p.kind !== "ANNONCE")
    .map((x) => ({ ...x, _post: true, _date: x.created_at, _texte: [x.title, x.body, x.author_name] }));

  const shown = [...fiches, ...echanges].filter((s) => {
    // La wishlist ne concerne que les fiches : on ne met pas une question « de côté », on y répond.
    if (onlyWish && (s._post || !wish.has(s.id))) return false;
    if (kindFilter === "ECHANGE" && !s._post) return false;
    if (kindFilter !== "ALL" && kindFilter !== "ECHANGE" && (s._post || s.kind !== kindFilter)) return false;
    if (!q) return true;
    return s._texte.some((f) => String(f || "").toLowerCase().includes(q));
  }).sort((a, b) => {
    // Plus de tri par `pinned` ici : seule une ANNONCE s'épingle (cf. createPost côté serveur),
    // et les annonces ont quitté le fil pour leur bandeau.
    if (sort === "liked") {
      // « Populaires » n'a pas de sens pour une question : elle se classe à ses RÉPONSES, qui
      // sont son équivalent d'engagement. Sans ça les questions tomberaient toutes en fin de fil.
      const pa = a._post ? (a.answers || 0) : (likeState[a.id]?.count ?? a.like_count ?? 0);
      const pb = b._post ? (b.answers || 0) : (likeState[b.id]?.count ?? b.like_count ?? 0);
      if (pb !== pa) return pb - pa;
    }
    return String(b._date || "").localeCompare(String(a._date || ""));
  });

  // MODÉRATION — corriger la fiche d'un stagiaire dans le vrai éditeur (FicheRecette), ouvert
  // plein écran à la place du fil, comme « Mes fiches techniques » l'ouvre. En sortir recharge la
  // galerie (le nom, la photo… ont pu changer). Le serveur autorise l'écriture (droitEcritureFiche).
  if (editFiche) {
    return (
      <FicheRecette key={editFiche.id} openId={editFiche.id} mode={KIND_MODE[editFiche.kind] || "realisation"} retourLabel="Communauté"
        onExit={() => { setEditFiche(null); getSharedRecipes().then((r) => setList(r.data || [])).catch(() => {}); }}
        onOpen={(k, id) => setEditFiche({ id, kind: k })} />
    );
  }

  return (
    <>
      {/* MÊME page des deux côtés, mais pas le même lecteur. Le texte d'origine tutoie et dit
          « les AUTRES stagiaires » : lu depuis le bureau, il prend l'école pour une stagiaire.
          Seule l'accroche change — le fil, lui, reste le même (cadré sur l'organisme). */}
      <PageHead eyebrow={duBureau ? "Formation · communauté" : "Outils · communauté"} title="Communauté"
        lead={duBureau
          ? "Le fil des stagiaires : questions d'entraide, empâtements, préparations et réalisations. Vous pouvez y répondre, épingler ce qui compte, et publier une annonce de l'école."
          : "Les fiches partagées par les autres stagiaires : empâtements, préparations et réalisations. Aime, commente, mets de côté (wishlist), ou enregistre-en une dans tes fiches pour l'adapter."} />

      {/* LE BANDEAU DE L'ÉCOLE. Avant la barre d'outils, donc avant tout filtre : une annonce
          ne se cherche pas, elle s'impose. Il ne s'affiche que s'il a quelque chose à dire —
          sauf pour le bureau, à qui il faut bien un endroit d'où en publier une. */}
      {(annonces.length > 0 || peutAnnoncer) && (
        <section className="comm-annonces">
          <div className="comm-annonces-t">
            <Icon name="bell" size={15} />
            <b>Annonces de l'école</b>
            {annonces.length > 0 && <span className="hint">· {annonces.length}</span>}
            {peutAnnoncer && (
              <button className="btn sm primary" style={{ marginLeft: "auto" }}
                onClick={() => setComposer("ANNONCE")}>
                <Icon name="bell" size={13} /> Créer une annonce
              </button>
            )}
          </div>
          {annonces.length === 0 ? (
            <p className="hint" style={{ margin: 0 }}>
              Aucune annonce en ce moment. Ce qui est publié ici est vu par tous les stagiaires,
              en tête de leur communauté.
            </p>
          ) : (
            <>
              {(deplie ? annonces : annonces.slice(0, 2)).map((a) => (
                <AnnonceCard key={a.id} post={a} peutEpingler={peutAnnoncer}
                  onOpen={setOpenPost} onEpingler={basculerEpingle} />
              ))}
              {/* Au-delà de deux, les anciennes se replient : le bandeau doit rester un
                  bandeau, pas devenir un second fil au-dessus du fil. */}
              {annonces.length > 2 && (
                <button className="btn sm ghost" onClick={() => setDeplie((d) => !d)} style={{ alignSelf: "flex-start" }}>
                  <Icon name={deplie ? "chevron-up" : "chevron-down"} size={13} />
                  {/* « Voir les 1 annonce précédente » : au singulier, c'est l'article qui change,
                      pas seulement le pluriel des mots. */}
                  {deplie ? "Replier"
                    : annonces.length - 2 === 1 ? "Voir l'annonce précédente"
                      : `Voir les ${annonces.length - 2} annonces précédentes`}
                </button>
              )}
            </>
          )}
        </section>
      )}

      {/* Les cadres exclusifs se décernent ICI depuis le 2026-09-17 — ils vivaient sur la fiche
          stagiaire, au milieu du dossier administratif (cf. Distinctions.jsx). */}
      {peutDecerner && <Distinctions />}

      {list.length === 0 && echanges.length === 0 ? (
        <EmptyState icon="users" title="La communauté est encore vide"
          text="Sois le premier : partage une fiche depuis le calculateur de pâte, ou pose une question : c'est souvent par là que ça commence.">
          <button className="btn primary" onClick={() => setComposer("QUESTION")} style={{ marginTop: 14 }}>
            <Icon name="help" size={14} /> Poser une question
          </button>
        </EmptyState>
      ) : (
        <>
          {/* Barre d'outils : recherche + type + tri */}
          <div className="comm-toolbar">
            <span className="gs-search" style={{ flex: 1, minWidth: 200 }}>
              <Icon name="search" size={14} />
              <input placeholder="Rechercher (nom, description, #tag, auteur)…" value={query} onChange={(e) => setQuery(e.target.value)} />
              {query && <button className="gs-clear" title="Effacer" onClick={() => setQuery("")}><Icon name="x" size={13} /></button>}
            </span>
            <span className="seg" style={{ flexWrap: "wrap" }}>
              {KIND_TABS.map((t) => (
                <button key={t.k} className={"seg-btn" + (kindFilter === t.k ? " on" : "")} onClick={() => setKindFilter(t.k)}>{t.label}</button>
              ))}
            </span>
            <span className="seg">
              <button className={"seg-btn" + (sort === "recent" ? " on" : "")} onClick={() => setSort("recent")}>Récentes</button>
              <button className={"seg-btn" + (sort === "liked" ? " on" : "")} onClick={() => setSort("liked")}><Icon name="heart" size={12} /> Populaires</button>
            </span>
            <button className={"btn sm " + (onlyWish ? "primary" : "ghost")} onClick={() => setOnlyWish((w) => !w)} title="N'afficher que ma wishlist">
              <Icon name="bookmark" size={13} fill={onlyWish ? "currentColor" : "none"} /> Ma wishlist{wish.size ? ` (${wish.size})` : ""}
            </button>
            {/* Poser une question est une ACTION, pas un filtre : elle est en primaire et à
                part, sinon elle se perdrait au milieu des segments de tri. */}
            <button className="btn sm primary" onClick={() => setComposer("QUESTION")}>
              <Icon name="help" size={13} /> Poser une question
            </button>
          </div>

          {shown.length === 0 ? (
            <EmptyState icon={onlyWish ? "bookmark" : "search"}>{onlyWish ? "Ta wishlist est vide, mets des fiches de côté avec le marque-page." : "Aucune fiche ne correspond à ta recherche."}</EmptyState>
          ) : (
            <div className="comm-grid">
              {shown.map((s) => {
                const km = kindMeta(s.kind);
                const lk = likeState[s.id] || { liked: false, count: s.like_count || 0 };
                if (s._post) {
                  return (
                    <QuestionCard key={s.id} post={s}
                      cadre={cadreDe(s.author_user_id, s.author_done, s.author_cadre, s.author_cadres_ex)}
                      onOpen={setOpenPost} onProfil={openProfile} />
                  );
                }
                return (
                  <CommCard key={s.id} recipe={s}>
                    <div className="comm-card2-body" onClick={() => setOpenId(s.id)} role="button" tabIndex={0}
                      onKeyDown={(e) => { if (e.key === "Enter") setOpenId(s.id); }}>
                      <PostHead id={s.author_user_id} name={s.author_name} avatar={s.author_avatar}
                        cadre={cadreDe(s.author_user_id, s.author_done, s.author_cadre, s.author_cadres_ex)} date={s.updated_at} onOpen={openProfile} />
                      <span className="comm-kind" style={{ background: `color-mix(in srgb, ${km.color} 15%, var(--surface))`, color: km.color }}>
                        <Icon name={km.icon} size={12} /> {km.label}{s.kind === "RECETTE" && s.type ? ` · ${s.type}` : ""}
                      </span>
                      <div className="comm-title">
                        {s.name}
                        {/* La pastille du menu dit qu'il y a du nouveau ; ces reperes disent OU.
                            Deux etiquettes distinctes parce que les deux signaux ne s'eteignent
                            pas au meme moment — voir CommCard. */}
                        {s.new_comments > 0 && (
                          <span className="comm-neuf" title={`${s.new_comments} nouveau${s.new_comments > 1 ? "x" : ""} commentaire${s.new_comments > 1 ? "s" : ""}, ouvrez la fiche pour les lire`}>
                            <Icon name="message-circle" size={11} /> {s.new_comments}
                          </span>
                        )}
                        {s.new_likes > 0 && (
                          <span className="comm-neuf aime" title={`${s.new_likes} nouveau${s.new_likes > 1 ? "x" : ""} j'aime sur votre fiche`}>
                            <Icon name="heart" size={11} fill="currentColor" /> {s.new_likes}
                          </span>
                        )}
                      </div>
                      <Tags text={s.description} />
                      {/* La photo de la fiche (migration 191), en vignette comme celle d'une question. */}
                      {s.photo_v && <img className="q-vignette" src={photoFicheUrl(s.id, s.photo_v)} alt="" loading="lazy" />}
                    </div>
                    {/* Le procédé, replié HORS du corps cliquable : l'ouvrir ne doit pas ouvrir la fiche. */}
                    <ProcedeRepli fiche={s} />
                    <div className="comm-foot">
                      <button className={"btn sm " + (lk.liked ? "primary" : "ghost")} onClick={() => toggleLike(s.id)} title={lk.liked ? "Je n'aime plus" : "J'aime"}>
                        <Icon name="heart" size={13} fill={lk.liked ? "currentColor" : "none"} /> {lk.count}
                      </button>
                      <button className="btn sm ghost" onClick={() => setOpenId(s.id)} title="Voir &amp; commenter">
                        <Icon name="message-circle" size={13} /> {commentCount(s)}
                      </button>
                      <Commenters gens={s.commenters} total={s.commenters_total} cadreDe={cadreDe} onOpen={openProfile} />
                      <button className={"btn sm " + (wish.has(s.id) ? "primary" : "ghost") + " comm-save"} onClick={() => toggleWish(s.id)}
                        title={wish.has(s.id) ? "Retirer de ma wishlist" : "Mettre de côté (wishlist)"}>
                        <Icon name="bookmark" size={13} fill={wish.has(s.id) ? "currentColor" : "none"} />
                      </button>
                      {/* « Enregistrer dans mes fiches » n'a de sens que pour un STAGIAIRE : il
                          copie la fiche dans SES empâtements puis y navigue — des routes de
                          l'espace stagiaire, que le bureau ne peut pas ouvrir. Le bouton menait
                          donc à une redirection sèche, après avoir tout de même créé la copie. */}
                      {!duBureau && (
                        <button className="btn sm ghost" disabled={busy} onClick={() => copyToMine(s)} title="Enregistrer dans mes fiches"><Icon name="folder-check" size={14} /></button>
                      )}
                    </div>
                  </CommCard>
                );
              })}
            </div>
          )}
        </>
      )}

      {/* Modale détail : ingrédients, coût, prix, commentaires */}
      {openId && createPortal(
        <div className="stu-app stu-app-nu">
        <div className="overlay">
          <div className="modal" style={{ maxWidth: 560 }}>
            {!detail ? (
              <div className="mbody" style={{ padding: 28 }}><p className="hint" style={{ margin: 0 }}>Chargement…</p></div>
            ) : (() => {
              const km = kindMeta(detail.kind);
              const c = costs(detail);
              const lk = likeState[detail.id] || { liked: false, count: 0 };
              return (
                <>
                  <div className="mhead">
                    <h3 style={{ fontSize: 16, display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                      <span className="comm-kind" style={{ background: `color-mix(in srgb, ${km.color} 15%, var(--surface))`, color: km.color, flex: "none" }}>
                        <Icon name={km.icon} size={12} /> {km.label}
                      </span>
                      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{detail.name}</span>
                    </h3>
                    <button className="x" onClick={() => setOpenId(null)} aria-label="Fermer"><Icon name="x" size={16} /></button>
                  </div>
                  <div className="mbody">
                    {/* Même en-tête que la carte : ouvrir une fiche ne doit pas faire rétrécir
                        son auteur en note de bas de page. C'est aussi d'ici qu'on ouvre son
                        profil, geste attendu quand on lit ce qu'il a publié. */}
                    <PostHead id={detail.author_user_id} name={detail.author_name} avatar={detail.author_avatar}
                      cadre={cadreDe(detail.author_user_id, detail.author_done, detail.author_cadre, detail.author_cadres_ex)} date={detail.updated_at} onOpen={openProfile} />
                    {detail.photo_v && <img className="q-photo" src={photoFicheUrl(detail.id, detail.photo_v)} alt={`Photo de ${detail.name}`} />}
                    {detail.description && <p style={{ fontSize: 13.5, margin: "10px 0 6px" }}>{detail.description}</p>}
                    <Tags text={detail.description} />

                    {detail.kind === "PATE" && (() => {
                      const dpv = typeof detail.dough_params === "string" ? (() => { try { return JSON.parse(detail.dough_params); } catch { return {}; } })() : (detail.dough_params || {});
                      const B = computeBuild({ ...detail, dough_params: dpv });
                      return (
                        <div style={{ margin: "14px 0 0" }}>
                          <div className="hint" style={{ marginBottom: 8 }}>{B.preset.nom}{B.napoSpec ? ` · ${B.napoSpec.label}` : ""} · {String(B.dp.method || "direct").toLowerCase()}{B.dp.autolyse ? " · autolyse" : ""} · W {B.w} · {B.hydraTotal} % hydratation · {B.effNb} pâtons de {B.patonG} g</div>
                          <DoughBar items={B.dough} total={B.totalDough} />
                          {B.dough.map((i) => (
                            <div key={i.k} style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, borderBottom: "1px solid var(--border-soft)", padding: "5px 0" }}>
                              <span style={{ color: i.color, display: "inline-flex" }}><Icon name={i.ic} size={15} /></span>
                              <b style={{ flex: 1 }}>{i.k}</b><span className="hint">{i.pct}</span><span className="mono">{gfmt(i.v)}</span>
                            </div>
                          ))}
                          {B.dp.shareCost !== false && <p className="hint" style={{ marginTop: 10 }}>Coût matière : <b>{euro(B.costPerPaton)}</b> / pâton · <b>{euro(B.costPerKg)}</b> / kg</p>}
                        </div>
                      );
                    })()}

                    {detail.kind === "PREPARATION" && (() => {
                      const dpv = typeof detail.dough_params === "string" ? (() => { try { return JSON.parse(detail.dough_params); } catch { return {}; } })() : (detail.dough_params || {});
                      if (!dpv.garn) return null;
                      const gc = garnitureCost(dpv.garn);
                      return (
                        <div style={{ margin: "14px 0 0" }}>
                          {gc.items.map((i) => (
                            <div key={i.key} style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, borderBottom: "1px solid var(--border-soft)", padding: "5px 0" }}>
                              <span>{i.emoji}</span><b style={{ flex: 1 }}>{i.label}{i.fragile ? " ❄️" : ""}</b><span className="hint">{num(i.qty)} g</span><span className="mono">{euro((num(i.qty) / 1000) * num(i.price))}</span>
                            </div>
                          ))}
                          {dpv.shareCost !== false && <p className="hint" style={{ marginTop: 10 }}>Coût matière : <b>{euro(gc.total)}</b> / pizza</p>}
                        </div>
                      );
                    })()}

                    {detail.kind === "RECETTE" && (() => {
                      const dpv = typeof detail.dough_params === "string" ? (() => { try { return JSON.parse(detail.dough_params); } catch { return {}; } })() : (detail.dough_params || {});
                      const rl = dpv.real; if (!rl) return null;
                      const cm = (rl.emp ? computeBuild(rl.emp).costPerPaton : 0) + garnitureCost((rl.garn?.dough_params || {}).garn).total;
                      // Prix conseillé HT = coût ÷ objectif de coût matière (cf. lib/coutFiche.js), et non coût × (1 + marge).
                      // Objectif absent → 30 % ; une valeur saisie est respectée, 0 compris (borné à 1 %, pas ramené à 30).
                      const objectif = Math.min(100, Math.max(1, detail.target_pct == null ? 30 : num(detail.target_pct))) / 100;
                      const price = cm / objectif;
                      const axes = realisationAxes({ service: rl.service, doughType: rl.emp?.type, garn: (rl.garn?.dough_params || {}).garn });
                      const tone = { ok: "#7bb661", warn: "var(--orange)", bad: "var(--ember1)" };
                      return (
                        <div style={{ margin: "14px 0 0" }}>
                          <div className="hint" style={{ marginBottom: 8 }}>{[svcLabel(rl.service), fourLabel(rl.four)].filter(Boolean).join(" · ")}</div>
                          {rl.emp && <div style={{ display: "flex", gap: 8, fontSize: 13, padding: "4px 0" }}><Icon name="wheat" size={15} /><b style={{ flex: 1 }}>{rl.emp.name}</b></div>}
                          {rl.garn && <div style={{ display: "flex", gap: 8, fontSize: 13, padding: "4px 0" }}><Icon name="pizza" size={15} /><b style={{ flex: 1 }}>{rl.garn.name}</b></div>}
                          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", marginTop: 8 }}>
                            <span className="hint">Coût {euro(cm)} · objectif {Math.round(objectif * 100)} %</span>
                            <b style={{ fontSize: 19, color: "var(--ember1)" }}>{euro(price)} <span style={{ fontSize: 12, fontWeight: 600, color: "var(--muted)" }}>/ pizza</span></b>
                          </div>
                          <div style={{ marginTop: 10 }}>
                            {axes.map((a, i) => (
                              <div key={i} style={{ display: "flex", gap: 8, marginBottom: 6 }}>
                                <span style={{ width: 8, height: 8, borderRadius: "50%", background: tone[a.tone], marginTop: 5, flexShrink: 0 }} />
                                <div><b style={{ fontSize: 12.5 }}>{a.t}</b><div style={{ fontSize: 11.5, color: "var(--muted)", lineHeight: 1.4 }}>{a.d}</div></div>
                              </div>
                            ))}
                          </div>
                        </div>
                      );
                    })()}

                    {(detail.ingredients || []).length > 0 && (
                      <div style={{ display: "flex", flexDirection: "column", gap: 6, margin: "14px 0 0" }}>
                        {/* Les lignes CHIFFRÉES, pâte estimée comprise : sans elle, la liste ne
                            tombait pas sur le coût annoncé juste en dessous. */}
                        {c.lignes.map((t, i) => (
                          <div key={i} style={{ display: "flex", justifyContent: "space-between", fontSize: 13, borderBottom: "1px solid var(--border-soft)", paddingBottom: 4 }}>
                            <span>{t.label} <span className="hint">· {num(t.qty)} {t.unit === "piece" ? "pc" : "g"}</span></span>
                            <span className="mono">{euro(t.cout)}</span>
                          </div>
                        ))}
                      </div>
                    )}

                    {detail.kind === "RECETTE" && (detail.ingredients || []).length > 0 ? (
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", marginTop: 12 }}>
                        <span className="hint">Coût {euro(c.per)} / pizza · objectif {detail.target_pct == null ? 30 : num(detail.target_pct)} %</span>
                        <b style={{ fontSize: 20, color: "var(--ember1)" }}>{euro(c.price)} <span style={{ fontSize: 12, fontWeight: 600, color: "var(--muted)" }}>/ pizza</span></b>
                      </div>
                    ) : (detail.ingredients || []).length > 0 ? (
                      <p className="hint" style={{ marginTop: 12 }}>Coût des ingrédients : <b>{euro(c.ingSum)}</b></p>
                    ) : null}

                    {/* Le procédé — celui de TOUTES les fiches, déroulé généré compris pour une pâte. */}
                    <ProcedeRepli fiche={detail} dansDetail />

                    {/* Allergènes : les siens + ceux hérités des empâtements/préparations utilisés. */}
                    {(() => {
                      const al = allergenesAffichees(detail);
                      if (!al.toutes.length) return null;
                      const hs = new Set(al.herites);
                      return (
                        <div style={{ margin: "14px 0 0" }}>
                          <span className="hint" style={{ display: "inline-flex", alignItems: "center", gap: 5 }}><Icon name="alert-triangle" size={13} /> Allergènes</span>
                          <div className="alg-liste">
                            {al.toutes.map((code) => (
                              <span key={code} className={"alg-chip" + (hs.has(code) ? " herite" : "")}
                                title={hs.has(code) ? "Hérité d'un empâtement / préparation utilisé" : "Déclaré sur cette fiche"}>
                                {nomAllergene(code)}{hs.has(code) && <Icon name="link" size={11} />}
                              </span>
                            ))}
                          </div>
                        </div>
                      );
                    })()}

                    {/* Actions */}
                    <div style={{ display: "flex", gap: 8, marginTop: 16, flexWrap: "wrap" }}>
                      <button className={"btn sm " + (lk.liked ? "primary" : "ghost")} onClick={() => toggleLike(detail.id)} title={lk.liked ? "Je n'aime plus" : "J'aime"}>
                        <Icon name="heart" size={14} fill={lk.liked ? "currentColor" : "none"} /> {lk.count} j'aime
                      </button>
                      <button className={"btn sm " + (wish.has(detail.id) ? "primary" : "ghost")} onClick={() => toggleWish(detail.id)} title={wish.has(detail.id) ? "Retirer de ma wishlist" : "Mettre de côté"}>
                        <Icon name="bookmark" size={14} fill={wish.has(detail.id) ? "currentColor" : "none"} /> {wish.has(detail.id) ? "Mise de côté" : "Wishlist"}
                      </button>
                      {!duBureau && (
                        <button className="btn sm primary comm-save" disabled={busy} onClick={() => copyToMine(detail)} title="Enregistrer dans mes fiches"><Icon name="folder-check" size={14} /> Enregistrer</button>
                      )}
                      {/* MODÉRATION : supprimer la fiche d'un autre. Elle part de la communauté ET
                          des fiches de son auteur — c'est une suppression définitive (décidé le
                          2026-10-14). Jamais sur sa PROPRE fiche (on la supprime depuis « Mes fiches »). */}
                      {detail.can_moderate && !detail.mine && (
                        <>
                          {/* MODÉRATION — corriger la fiche d'un autre dans le vrai éditeur. */}
                          <button className="btn sm ghost" disabled={busy} style={{ marginLeft: "auto" }}
                            onClick={() => { setEditFiche({ id: detail.id, kind: detail.kind }); setOpenId(null); }}
                            title="Corriger cette fiche (modération)">
                            <Icon name="pencil" size={14} /> Modifier
                          </button>
                          <button className="btn sm ghost danger" disabled={busy}
                            onClick={() => supprimerFiche(detail)} title="Supprimer cette fiche (retirée de la communauté et des fiches de son auteur)">
                            <Icon name="trash" size={14} /> Supprimer
                          </button>
                        </>
                      )}
                    </div>

                    {/* Commentaires */}
                    <div style={{ marginTop: 18, borderTop: "1px solid var(--border-soft)", paddingTop: 14 }}>
                      <div className="card-ttl" style={{ fontSize: 14, marginBottom: 10, display: "flex", alignItems: "center", gap: 7 }}><Icon name="message-circle" size={15} /> Commentaires ({(comments[detail.id] || []).length})</div>
                      <CommentThread id={detail.id} comments={comments} cadreDe={cadreDe} onProfil={openProfile} peutModerer={!!detail.can_moderate} editing={editing} setEditing={setEditing}
                        draft={draft} setDraft={setDraft} onSubmit={submitComment} onSaveEdit={saveEdit} onDelete={delComment} />
                    </div>
                  </div>
                </>
              );
            })()}
          </div>
        </div>
        </div>,
        document.body
      )}

      {profileOpen && <ProfileModal profile={profile} loading={!profile} cadre={cadreDe(profileId, profile?.done, profile?.cadre, profile?.cadres_ex)} onClose={() => setProfileOpen(false)} />}

      {openPost && (
        <QuestionModal id={openPost} moi={moi} cadreDe={cadreDe} onProfil={openProfile}
          onClose={() => setOpenPost(null)} onChange={chargerPosts} />
      )}
      {composer && (
        // `peutAnnoncer` : une ANNONCE engage l'école, seul le bureau peut en publier. Le
        // serveur refuse de toute façon, mais proposer un choix qui sera rejeté est une
        // mauvaise manière de le dire. La liste doit rester la MÊME que `STAFF` dans
        // community.controller : 'ADMIN' n'existe pas (le rôle réel est ADMIN_ORGANISME), et
        // INTERVENANT est du côté des stagiaires — il ne parle pas au nom de l'école.
        <QuestionForm onClose={() => setComposer(null)} onCreated={chargerPosts} kindInitial={composer}
          peutAnnoncer={peutAnnoncer} />
      )}
    </>
  );
}
