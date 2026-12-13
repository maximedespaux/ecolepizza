import { useEffect, useRef, useState } from "react";
import { Icon } from "../components/Icon.jsx";
import { useParams, useNavigate } from "react-router-dom";
import { useEditor, EditorContent } from "@tiptap/react";
import { buildExtensions } from "../lib/editorConfig.js";
import RichToolbar from "../components/RichToolbar.jsx";
import { getEmargementTemplates, updateEmargementTemplate, getOrganisation, updateOrganisation, emargementPreviewPdfUrl } from "../api/apiClient.js";
import PageHead from "../components/PageHead.jsx";
import Card from "../components/Card.jsx";
import StatusMessage from "../components/StatusMessage.jsx";
import { reduireEnDataUrl, PROFILS } from "../lib/image.js";

// Pied de page légal par défaut — reflète le repli serveur (MENTIONS_ECOLE, lib/emargement.js) : ne
// sert qu'à l'état initial et au bouton « Réinitialiser », le serveur renvoyant toujours la valeur
// effective (défaut ou personnalisée) d'un modèle chargé. Modifiable dans l'éditeur, une ligne par ligne.
export const MENTIONS_DEFAUT = [
  "101 rue Alsace Lorraine 65300 LANNEMEZAN SIRET 87995513600012 - NAF 8559A - NDA 76650098965 auprès du préfet de la région Occitanie",
  "www.ecole-pizza.com Tél 05 62 50 18 64 - Port. 06 84 54 24 96",
  "contact@ecole-pizza.com",
].join("\n");

export const EMARG_DEFAULTS = {
  orientation: "landscape", title: "Feuille d'émargement", accent: "#c0392b", show_logo: false,
  show_duration: true, show_horaires: true, show_lieu: true, header_note: "",
  slots: ["MATIN", "APRES_MIDI", "EXAMEN", "DISTANCIEL"],
  show_formateurs: true, show_intervenants: true, show_organization: false, show_hours: true, density: "normal", margin_mm: 10,
  footer_left: "", footer_caption: "Signature et cachet de l'organisme de formation", footer_mentions: MENTIONS_DEFAUT, show_stamp: true,
  extra_columns: [],
};
const SLOT_ORDER = ["MATIN", "APRES_MIDI", "EXAMEN", "DISTANCIEL"];
const SLOT_LABEL = { MATIN: "Matin", APRES_MIDI: "Après-midi", EXAMEN: "Examen", DISTANCIEL: "Distanciel" };

// Le marqueur du bloc grille, à l'identique du serveur (lib/emargement.js). Inséré en TEXTE dans un
// paragraphe isolé : le moteur le remplace par la grille de signatures (CLAUDE.md § 3).
const MARQUEUR_GRILLE = "{#Emargement}";
const aLaGrille = (html) => /\{#\s*Emargement\s*\}/i.test(html || "");

// Puce de jeton telle que l'éditeur la sérialise (cf. TokenNode) : le moteur la résout au rendu.
const pill = (key, label) => `<span data-token="${key}" data-label="${label || key}">${label || key}</span>`;

/* Jetons offerts dans l'éditeur de feuille : EXACTEMENT les clés scalaires calculées par
   contexteEmargement (lib/emargement.js) — plus {Logo}, injecté en image par le moteur. Un jeton
   qui ne serait pas dans cette liste serait rendu vide. */
const JETONS_EMARG = [
  { group: "Formation", tokens: [["Titre", "Titre"], ["Formation", "Formation"], ["Code", "Code"], ["Dates", "Dates"], ["Semaine", "Semaine"], ["Durée", "Durée"], ["Horaires", "Horaires"], ["Lieu", "Lieu"]] },
  { group: "Organisme", tokens: [["Logo", "Logo"], ["Cachet", "Cachet / signature"], ["Organisme", "Organisme"], ["NDA", "N° déclaration"], ["Adresse organisme", "Adresse organisme"], ["Ville", "Ville"]] },
  { group: "Divers", tokens: [["Date", "Date du jour"], ["Entreprise", "Entreprise"], ["Stagiaire", "Stagiaire"], ["Légende émargement", "Légende du cachet"], ["Mentions", "Mentions légales"]] },
];

const esc = (s) => String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/* Gabarit de départ pour « Éditer comme un document » : reconstitue une feuille proche de la mise en
   page automatique à partir de la config en cours (titre, pied, mentions), avec les jetons dynamiques
   en puces et le bloc grille. Point de DÉPART modifiable, pas une copie à l'octet de la feuille par défaut. */
function gabaritDepuisConfig(cfg, org) {
  const mentions = String(cfg.footer_mentions ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map(esc).join("<br>");
  const faitLe = cfg.footer_left ? esc(cfg.footer_left) : `Fait à ${pill("Ville")}, le ${pill("Date")}`;
  return [
    cfg.show_logo && org && org.logo_image ? `<p>${pill("Logo")}</p>` : "",
    `<h1>${esc(cfg.title || "Feuille d'émargement")}</h1>`,
    `<p><strong>${pill("Formation")}</strong> ${pill("Code")}</p>`,
    `<p>${pill("Dates")} · ${pill("Durée")} · ${pill("Lieu")}</p>`,
    cfg.show_horaires ? `<p>Horaires : ${pill("Horaires")}</p>` : "",
    cfg.header_note ? `<p>${esc(cfg.header_note)}</p>` : "",
    `<p>${MARQUEUR_GRILLE}</p>`,
    `<p>${faitLe}</p>`,
    cfg.show_stamp && org && org.signature_image ? `<p>${pill("Cachet")}</p>` : "",
    cfg.footer_caption ? `<p>${esc(cfg.footer_caption)}</p>` : "",
    mentions ? `<p>${mentions}</p>` : "",
  ].filter(Boolean).join("");
}

// Éditeur d'un modèle de feuille d'émargement (route /modeles/emargement/:id).
export default function EmargementEditor() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [cfg, setCfg] = useState(EMARG_DEFAULTS);
  const [name, setName] = useState("");
  const [org, setOrg] = useState({ legal_name: "Organisme de formation", town: "Ville", address: "", zip_code: "", logo_image: null, signature_image: null });
  const [status, setStatus] = useState(null);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [corpsActif, setCorpsActif] = useState(false); // la feuille est-elle « éditée comme un document » ?
  const [, force] = useState(0);                       // re-rend à chaque frappe (aperçu + bouton grille)
  const pret = useRef(false);                           // ignore l'onUpdate du setContent initial

  const corps = useEditor({
    extensions: buildExtensions(),
    content: "",
    editorProps: { attributes: { class: "doc-canvas" } },
    onUpdate: () => { force((n) => n + 1); if (pret.current) setDirty(true); },
  });

  useEffect(() => {
    // `alive` neutralise le run PÉRIMÉ : le double montage de StrictMode (et une navigation qui
    // change d'id) laisse une requête en vol dont le then() reviendrait APRÈS le démontage, pour
    // écrire dans un éditeur qui n'est plus là — même garde que TemplateEditor. Sans elle, le then()
    // périmé appelait `corps.commands.setContent(...)` sur un éditeur détruit : son commandManager est
    // nul, donc `.commands` levait « Cannot read properties of null (reading 'commands') », capté en
    // bandeau rouge, et `setCorpsActif(true)` n'étant jamais atteint, le corps édité (logo, en-tête)
    // ne s'affichait pas.
    let alive = true;
    getOrganisation().then((r) => {
      if (!alive) return;
      const d = r.data || {};
      setOrg({ legal_name: d.legal_name || "Organisme de formation", town: d.town || "Ville", address: d.address || "", zip_code: d.zip_code || "", logo_image: d.logo_image || null, signature_image: d.signature_image || null });
    }).catch(() => {});
    getEmargementTemplates().then((r) => {
      if (!alive) return;
      const t = (r.data || []).find((x) => x.id === id);
      if (t) {
        setName(t.name);
        const c = { ...EMARG_DEFAULTS, ...(t.config || {}) };
        setCfg(c);
        // Jamais d'écriture dans un éditeur détruit (cf. ci-dessus) : on exige un éditeur VIVANT.
        if (c.body_html && corps && !corps.isDestroyed) { corps.commands.setContent(c.body_html); setCorpsActif(true); }
      } else setStatus({ type: "error", message: "Modèle introuvable." });
      pret.current = true;
      setLoaded(true);
    }).catch((e) => { if (alive) { setStatus({ type: "error", message: e.message }); setLoaded(true); } });
    return () => { alive = false; };
  }, [id, corps]);

  const set = (k) => (e) => { setCfg((p) => ({ ...p, [k]: e.target.value })); setDirty(true); };
  const setChk = (k) => (e) => { setCfg((p) => ({ ...p, [k]: e.target.checked })); setDirty(true); };
  const toggleSlot = (s) => { setCfg((p) => ({ ...p, slots: SLOT_ORDER.filter((x) => x === s ? !p.slots.includes(s) : p.slots.includes(x)) })); setDirty(true); };
  const addCol = () => { setCfg((p) => ({ ...p, extra_columns: [...(p.extra_columns || []), { label: "Colonne", text: "", side: "before", width_mm: 24 }] })); setDirty(true); };
  const setCol = (i, k, v) => { setCfg((p) => { const ec = [...(p.extra_columns || [])]; ec[i] = { ...ec[i], [k]: v }; return { ...p, extra_columns: ec }; }); setDirty(true); };
  const delCol = (i) => { setCfg((p) => ({ ...p, extra_columns: (p.extra_columns || []).filter((_, j) => j !== i) })); setDirty(true); };

  const insererJeton = (key, label) => corps?.chain().focus().insertToken({ token: key, label }).run();
  const insererGrille = () => corps?.chain().focus().insertContent(`<p>${MARQUEUR_GRILLE}</p>`).run();
  const passerEnEdite = () => { if (corps && !corps.isDestroyed) corps.commands.setContent(gabaritDepuisConfig(cfg, org)); setCorpsActif(true); setDirty(true); };
  const revenirAutomatique = () => { setCorpsActif(false); setDirty(true); };

  async function save() {
    setSaving(true);
    try {
      // Le corps n'est joint QUE si la feuille est éditée comme un document ; sinon on l'ôte pour
      // revenir au repli strict (mise en page automatique). Le serveur borne sa taille (422).
      const config = { ...cfg };
      if (corpsActif) config.body_html = corps?.getHTML() || "";
      else delete config.body_html;
      await updateEmargementTemplate(id, { name, config });
      setCfg(config);
      setDirty(false);
      setStatus({ type: "success", message: "Modèle enregistré. Régénérez l'émargement d'une session pour l'appliquer." });
    } catch (e) { setStatus({ type: "error", message: e.message }); }
    finally { setSaving(false); }
  }
  async function onLogo(e) {
    const f = e.target.files?.[0];
    e.target.value = "";
    if (!f) return;
    /* RÉDUIT, PLUS REFUSÉ. Profil `marque` : la TRANSPARENCE est gardée — un logo aplati sur du
       blanc traîne un rectangle visible sur le papier à en-tête comme sur le thème sombre. */
    try {
      const logo = await reduireEnDataUrl(f, PROFILS.marque);
      await updateOrganisation({ logo_image: logo });
      setOrg((p) => ({ ...p, logo_image: logo }));
      setStatus({ type: "success", message: "Logo enregistré." });
    } catch (err) { setStatus({ type: "error", message: err.message }); }
  }
  async function removeLogo() {
    try { await updateOrganisation({ logo_image: "" }); setOrg((p) => ({ ...p, logo_image: null })); }
    catch (err) { setStatus({ type: "error", message: err.message }); }
  }

  const Toggle = ({ k, label }) => (
    <label style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 14 }}>
      <input type="checkbox" checked={!!cfg[k]} onChange={setChk(k)} /> {label}
    </label>
  );

  // Config envoyée à l'aperçu : le corps vivant de l'éditeur quand la feuille est éditée, sinon aucun
  // corps (le serveur rend alors la mise en page automatique).
  const corpsHTML = corps?.getHTML() || "";
  const cfgApercu = corpsActif ? { ...cfg, body_html: corpsHTML } : (() => { const c = { ...cfg }; delete c.body_html; return c; })();

  return (
    <>
      <PageHead eyebrow="Modèles" title={`Feuille d'émargement, ${name || "…"}`}
        lead="Réglez la feuille, ou éditez-la comme un document (texte libre, jetons, logo où vous voulez) — la grille de signatures devient un bloc. L'aperçu est la feuille elle-même, rendue sur un exemple."
        actions={<button className="btn ghost" onClick={() => navigate("/modeles")}><Icon name="chevron-left" size={14} aria-hidden="true" /> Retour aux documents</button>} />
      <StatusMessage status={status} />

      <div style={{ display: "grid", gridTemplateColumns: "minmax(300px, 420px) 1fr", gap: 16, alignItems: "start" }}>
        <Card title="Modèle">
          <div className="field"><label>Nom du modèle</label>
            <input className="inp" value={name} onChange={(e) => { setName(e.target.value); setDirty(true); }} /></div>

          <div className="field"><label>Orientation</label>
            <div className="seg" role="group" aria-label="Orientation">
              {[["landscape", "Paysage"], ["portrait", "Portrait"]].map(([v, lbl]) => (
                <button key={v} type="button" className={"seg-btn" + (cfg.orientation === v ? " on" : "")}
                  onClick={() => { setCfg((p) => ({ ...p, orientation: v })); setDirty(true); }}>{lbl}</button>
              ))}
            </div></div>

          {corpsActif ? (
            <div className="field">
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                <label style={{ margin: 0 }}>Contenu de la feuille</label>
                <button className="btn sm ghost" onClick={revenirAutomatique} title="Abandonner le contenu libre et revenir à la mise en page automatique">Mise en page automatique</button>
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6, margin: "6px 0 8px" }}>
                <button className="btn sm" onClick={insererGrille} disabled={aLaGrille(corpsHTML)} title="Insère le bloc remplacé par la grille de signatures à la génération">
                  <Icon name="table" size={14} aria-hidden="true" /> {aLaGrille(corpsHTML) ? "Grille insérée" : "Insérer la grille"}
                </button>
              </div>
              <div style={{ border: "1px solid var(--border-soft)", borderRadius: 8, overflow: "hidden" }}>
                <RichToolbar editor={corps} />
                <EditorContent editor={corps} />
              </div>
              <span className="hint">Écrivez librement l'en-tête, les textes et le pied. Posez les jetons ci-dessous ; {MARQUEUR_GRILLE} est l'emplacement de la grille (ne le dupliquez pas).</span>

              <div style={{ marginTop: 10 }}>
                <label style={{ fontSize: 13, color: "var(--dim)" }}>Jetons</label>
                {JETONS_EMARG.map((g) => (
                  <div key={g.group} style={{ margin: "4px 0" }}>
                    <div style={{ fontSize: 11, color: "var(--dim)", marginBottom: 2 }}>{g.group}</div>
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                      {g.tokens.map(([key, label]) => (
                        <button key={key} type="button" className="btn sm ghost" title={`Insérer {${key}}`}
                          onClick={() => insererJeton(key, label)}>{label}</button>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <>
              <div className="field">
                <button className="btn primary" onClick={passerEnEdite} disabled={!loaded}>
                  <Icon name="edit" size={14} aria-hidden="true" /> Éditer comme un document
                </button>
                <span className="hint">Reprend la mise en page actuelle comme point de départ, puis vous la modifiez librement (textes, jetons, logo). La grille de signatures reste automatique.</span>
              </div>

              <div className="field"><label>Titre</label>
                <input className="inp" value={cfg.title} onChange={set("title")} placeholder="Feuille d'émargement" /></div>

              <div className="field"><label>Couleur d'accent (titre + filet)</label>
                <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
                  <input type="color" value={/^#[0-9a-fA-F]{6}$/.test(cfg.accent) ? cfg.accent : "#c0392b"} onChange={set("accent")}
                    style={{ width: 46, height: 34, padding: 2, border: "1px solid var(--border-soft)", borderRadius: 8, cursor: "pointer" }} />
                  <span className="mono" style={{ fontSize: 12 }}>{cfg.accent}</span>
                </div></div>

              <div className="field"><label>En-tête</label>
                <div style={{ display: "grid", gap: 8 }}>
                  <Toggle k="show_logo" label="Afficher le logo dans l'en-tête" />
                  <Toggle k="show_duration" label="Afficher la durée (jours · heures)" />
                  <Toggle k="show_horaires" label="Horaires en toutes lettres, quand les colonnes ne les portent pas" />
                  <Toggle k="show_lieu" label="Afficher le lieu de la session" />
                </div></div>

              <div className="field"><label>Note d'en-tête (optionnel)</label>
                <textarea className="inp" rows={2} value={cfg.header_note} onChange={set("header_note")}
                  placeholder="Ligne libre ajoutée sous les infos (ex. mention de financement)…" /></div>

              <div className="field"><label>Pied de page, mention gauche (optionnel)</label>
                <input className="inp" value={cfg.footer_left} onChange={set("footer_left")}
                  placeholder="Par défaut : « Fait à {ville}, le {date} »" /></div>

              <div className="field"><label>Pied de page, légende du cachet</label>
                <input className="inp" value={cfg.footer_caption} onChange={set("footer_caption")}
                  placeholder="Signature et cachet de l'organisme de formation" /></div>

              <div className="field"><label>Pied de page, mentions légales</label>
                <textarea className="inp" rows={4} value={cfg.footer_mentions ?? ""} onChange={set("footer_mentions")}
                  placeholder="Une ligne par ligne. Videz le champ pour n'afficher aucune mention." />
                <span className="hint">Lignes centrées tout en bas de la feuille (coordonnées, SIRET, NAF, NDA…), une ligne de texte par ligne. Laissez le champ vide pour masquer ce pied.</span></div>
            </>
          )}

          <div className="field"><label>Logo de l'organisme</label>
            <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
              {org.logo_image ? <img src={org.logo_image} alt="logo" style={{ height: 34, maxWidth: 120, objectFit: "contain", border: "1px solid var(--border-soft)", borderRadius: 6, padding: 2 }} /> : <span className="sub" style={{ fontSize: 12 }}>Aucun logo</span>}
              <label className="btn sm ghost" style={{ cursor: "pointer" }}>
                {org.logo_image ? "Remplacer" : "Ajouter"} <input type="file" accept="image/*" onChange={onLogo} style={{ display: "none" }} />
              </label>
              {org.logo_image ? <button className="btn sm ghost" onClick={removeLogo}>Retirer</button> : null}
            </div>
            <span className="hint">{corpsActif ? "Posez-le où vous voulez avec le jeton Logo." : "Affiché dans l'en-tête si « Afficher le logo » est coché."}</span></div>

          <hr style={{ border: 0, borderTop: "1px solid var(--border-soft)", margin: "14px 0" }} />
          <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 6 }}>Options de la grille</div>

          <div className="field"><label>Colonnes (demi-journées)</label>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 12 }}>
              {SLOT_ORDER.map((s) => (
                <label key={s} style={{ display: "flex", gap: 6, alignItems: "center", fontSize: 14 }}>
                  <input type="checkbox" checked={cfg.slots.includes(s)} onChange={() => toggleSlot(s)} /> {SLOT_LABEL[s]}
                </label>
              ))}
            </div></div>

          <div className="field"><label>Colonnes personnalisées</label>
            <div style={{ display: "grid", gap: 8 }}>
              {(cfg.extra_columns || []).map((c, i) => (
                <div key={i} style={{ display: "grid", gridTemplateColumns: "1fr 1fr auto auto", gap: 6, alignItems: "center" }}>
                  <input className="inp" value={c.label} onChange={(e) => setCol(i, "label", e.target.value)} placeholder="Titre (ex. Entreprise)" />
                  <input className="inp" value={c.text} onChange={(e) => setCol(i, "text", e.target.value)} placeholder="Texte fixe (vide = à remplir)" />
                  <select value={c.side} onChange={(e) => setCol(i, "side", e.target.value)} title="Position">
                    <option value="before">Avant</option>
                    <option value="after">Après</option>
                  </select>
                  <button className="btn sm ghost danger" title="Supprimer" onClick={() => delCol(i)}><Icon name="trash" size={15} /></button>
                </div>
              ))}
              <div><button className="btn sm ghost" onClick={addCol} disabled={(cfg.extra_columns || []).length >= 6}>＋ Ajouter une colonne</button></div>
            </div>
            <span className="hint">Colonnes libres ajoutées au tableau, avant ou après la grille de signatures. Laissez le texte vide pour une colonne à remplir à la main.</span></div>

          <div className="field"><label>Lignes de signature</label>
            <div style={{ display: "grid", gap: 8 }}>
              <Toggle k="show_formateurs" label="Ligne(s) formateur(s)" />
              <Toggle k="show_intervenants" label="Ligne(s) intervenant(s) externe(s)" />
              <Toggle k="show_organization" label="Ligne organisme (signature de l'organisme)" />
              <Toggle k="show_hours" label="Horaires et durées en tête des colonnes" />
            </div></div>

          <div className="row2">
            <div className="field"><label>Densité</label>
              <select value={cfg.density} onChange={set("density")}>
                <option value="compact">Compacte</option>
                <option value="normal">Normale</option>
                <option value="large">Aérée</option>
              </select></div>
            <div className="field"><label>Marge de page : {cfg.margin_mm} mm</label>
              <input type="range" min="4" max="25" value={cfg.margin_mm}
                onChange={(e) => { setCfg((p) => ({ ...p, margin_mm: parseInt(e.target.value, 10) })); setDirty(true); }} style={{ width: "100%" }} /></div>
          </div>

          <div className="field">
            <Toggle k="show_stamp" label="Intégrer la signature/cachet enregistré(e) de l'organisme" />
          </div>

          <div style={{ display: "flex", gap: 8, marginTop: 6 }}>
            <button className="btn primary" onClick={save} disabled={saving || !dirty || !loaded}>{saving ? "…" : "Enregistrer"}</button>
            <button className="btn ghost" onClick={() => { setCfg((p) => ({ ...EMARG_DEFAULTS, slots: [...EMARG_DEFAULTS.slots], title: p.title })); setDirty(true); }} disabled={saving}>Réinitialiser les options</button>
          </div>
        </Card>

        {/* L'aperçu reste collé en haut pendant qu'on fait défiler la longue colonne de gauche
            (mêmes repères que le panier de la boutique : top 63 sous la barre, défilement propre). */}
        <div style={{ position: "sticky", top: 63, maxHeight: "calc(100vh - 79px)", overflowY: "auto" }}>
          <Card title="Aperçu">
            <ApercuPdf cfg={cfgApercu} signature={org.signature_image} />
          </Card>
        </div>
      </div>
    </>
  );
}

/**
 * L'APERÇU EST LA FEUILLE ELLE-MÊME : le PDF d'une feuille d'exemple, rendu par le moteur des vraies
 * feuilles (LibreOffice compris) avec la mise en page en cours de réglage. Il remplace une imitation
 * en React qui suivait sa propre mise en page : ce qu'on réglait n'était pas ce qu'on imprimait.
 * Rechargé une fraction de seconde après la dernière modification — un rendu PDF prend un instant,
 * pas un par touche frappée.
 */
function ApercuPdf({ cfg, signature }) {
  const [url, setUrl] = useState(null);
  const [erreur, setErreur] = useState(null);
  const [charge, setCharge] = useState(false);
  const cle = JSON.stringify(cfg);
  useEffect(() => {
    let vivant = true;
    let cree = null;
    const minuteur = setTimeout(() => {
      setCharge(true);
      setErreur(null);
      emargementPreviewPdfUrl(JSON.parse(cle))
        .then((u) => { if (!vivant) { URL.revokeObjectURL(u); return; } cree = u; setUrl(u); })
        .catch((e) => { if (vivant) setErreur(e.message); })
        .finally(() => { if (vivant) setCharge(false); });
    }, 600);
    return () => { vivant = false; clearTimeout(minuteur); if (cree) URL.revokeObjectURL(cree); };
  }, [cle]);
  const portrait = cfg.orientation === "portrait";
  /* Le cachet de l'organisme, surfacé : réduit dans un coin du pied du PDF, il est illisible — on le
     montre ici en clair et on dit OÙ (et SI) il sera apposé. En mise en page automatique, la case
     « Intégrer la signature/cachet » l'appose dans le pied ; éditée comme un document, le cachet se
     pose avec le jeton {Cachet} (comme le logo) — d'où la détection de sa présence dans le corps, et
     l'alerte quand il est activé mais pas posé. La ligne « Organisme » l'ajoute dans la grille (2 cas). */
  const doc = !!cfg.body_html;                       // feuille éditée comme un document
  const integre = !!cfg.show_stamp;                  // case « Intégrer la signature/cachet »
  const surLigne = !!cfg.show_organization;          // ligne « Organisme » dans la grille
  const jetonPose = doc && /data-token=["']Cachet["']|\{\s*Cachet\s*\}/.test(cfg.body_html || "");
  const lieux = [
    integre && !doc && "en pied de feuille",
    integre && doc && jetonPose && "là où vous avez posé le jeton « Cachet »",
    surLigne && "sur la ligne « Organisme »",
  ].filter(Boolean);
  const manqueJeton = integre && doc && !jetonPose; // cachet activé mais jeton pas posé → n'apparaît pas
  const apposeVide = (integre && !doc) || surLigne;  // un cadre attend une image (pied par défaut / grille)
  let etat;
  if (!signature) etat = { texte: `Aucune image enregistrée — à ajouter dans Réglages → Organisme${apposeVide ? " ; le cadre s'imprime vide" : ""}.`, estompe: true };
  else if (manqueJeton) etat = { texte: `Activé, mais le jeton « Cachet » n'est pas dans la feuille — insérez-le (groupe Organisme) pour l'afficher.${surLigne ? " Il figure déjà sur la ligne « Organisme »." : ""}`, estompe: true };
  else if (lieux.length) etat = { texte: `Apposé ${lieux.join(" et ")}.`, estompe: false };
  else etat = { texte: "Enregistré, mais non apposé — activez « Intégrer la signature/cachet » ou « Ligne organisme ».", estompe: true };
  return (
    <div>
      {erreur ? <p className="hint" style={{ color: "var(--danger, #c0392b)" }}>{erreur}</p> : null}
      {url ? (
        <iframe title="Aperçu de la feuille d'émargement" src={`${url}#toolbar=0&navpanes=0&view=FitH`}
          style={{ width: "100%", aspectRatio: portrait ? "210 / 297" : "297 / 210", border: "1px solid var(--border-soft)", borderRadius: 8, background: "#fff" }} />
      ) : !erreur ? <p className="hint">Préparation de l'aperçu…</p> : null}

      {/* Le cachet de l'organisme, surfacé : on ne va pas le chercher à la loupe dans le pied du PDF. */}
      <div style={{ marginTop: 10, display: "flex", gap: 10, alignItems: "center", padding: 8, border: "1px solid var(--border-soft)", borderRadius: 8 }}>
        {signature ? (
          <img src={signature} alt="Signature et cachet de l'organisme"
            style={{ height: 44, maxWidth: 120, objectFit: "contain", opacity: etat.estompe ? 0.4 : 1, background: "#fff", border: "1px solid var(--border-soft)", borderRadius: 6, padding: 2 }} />
        ) : null}
        <div style={{ fontSize: 12, lineHeight: 1.4 }}>
          <div style={{ fontWeight: 600 }}>Signature et cachet de l'organisme</div>
          <span style={{ color: "var(--dim)" }}>{etat.texte}</span>
        </div>
      </div>

      <div style={{ marginTop: 8, fontSize: 11, color: "var(--dim)" }}>
        {charge ? "Mise à jour de l'aperçu… · " : ""}Exemple fictif · {portrait ? "portrait" : "paysage"} · marge {cfg.margin_mm} mm
      </div>
    </div>
  );
}
