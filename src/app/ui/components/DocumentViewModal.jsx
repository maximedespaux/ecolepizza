import { useEffect, useState } from "react";
import { Icon } from "./Icon.jsx";
import InfosManquantes from "./InfosManquantes.jsx";
import { getDocument, signDocument, downloadDocumentPdf, downloadDocumentPreuve, documentPdfUrl, documentPreviewHtml, createSignLink, API_BASE_URL } from "../api/apiClient.js";
import { dateHeure, dateFr } from "../lib/format.js";
import StatusMessage from "./StatusMessage.jsx";
import SignatureModal from "./SignatureModal.jsx";
import QuestionsConsentement from "./QuestionsConsentement.jsx";
import ZonesARemplir from "./ZonesARemplir.jsx";
import { pingAcces } from "../lib/gamification.js";
import { useModaleA11y } from "../lib/useModaleA11y.js";

/**
 * Aperçu FIDÈLE du document : rendu HTML identique au PDF, affiché en ligne
 * (iframe srcdoc, indépendant du lecteur PDF du navigateur). Boutons PDF / Ouvrir
 * pour obtenir le PDF réel.
 */
function DocumentViewModal({ id, canSign = false, defaultName = "", onClose, onChanged }) {
  const refModale = useModaleA11y(onClose);
  const [doc, setDoc] = useState(null);
  const [previewHtml, setPreviewHtml] = useState(null);
  const [pdfError, setPdfError] = useState(null); // message si aperçu indisponible
  const [missing, setMissing] = useState(null);   // infos manquantes (jetons vides)
  const [status, setStatus] = useState(null);
  const [signing, setSigning] = useState(false);
  // Même origine que l'API : le cookie de session part avec la requête du cadre.
  const fichierUrl = `${API_BASE_URL}/documents/${id}/fichier`;
  /* Les deux provenances d'un corps-fichier partagent la même route et le même affichage —
     l'écran pose la même question dans les deux cas : « montre-moi le fichier ». Seule la
     phrase qui l'introduit change, parce que l'une engage le dossier du stagiaire et l'autre
     non. */
  const fichier = doc?.importe || doc?.modele_fichier || null;
  const titreFichier = doc?.importe ? "Document reçu" : "Document du modèle";

  /* RELIRE LE DOCUMENT après une réponse : la question répondue sort de la liste, et le nouvel
     objet relance l'aperçu (cf. l'effet suivant), qui montre alors la case cochée. */
  /* OUVRIR LE DOCUMENT LE MARQUE « VU » CÔTÉ SERVEUR (getDocument). On prévient alors la coquille
     du stagiaire (StudentLayout, via ACCES_EVENT) pour que la pastille « reçus mais jamais vus »
     retombe AUSSITÔT, sans attendre une navigation — comme après une signature. */
  const recharger = () => getDocument(id).then((r) => { setDoc(r.data); pingAcces(); }).catch((e) => setStatus({ type: "error", message: e.message }));
  useEffect(() => {
    recharger();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  // Aperçu = rendu HTML du modèle rempli (affiché en ligne, sans lecteur PDF).
  /* UN DOCUMENT DONT LE CORPS EST UN FICHIER NE PASSE PAS PAR LE RENDU DU MODÈLE. Deux cas
     le produisent : le document REÇU par e-mail, et le modèle FIGÉ (un PDF servi tel quel,
     livret d'accueil ou règlement intérieur). Demander l'aperçu afficherait une convention
     VIERGE là où le signé existe — l'écran montrerait autre chose que ce qui fait foi. On
     attend donc de savoir (`doc` chargé) avant de décider, d'où la dépendance sur `doc`. */
  useEffect(() => {
    if (!doc) return;                              // on ne sait pas encore ce qu'il est
    if (doc.importe || doc.modele_fichier) return; // son corps EST un fichier : il parle seul
    documentPreviewHtml(id)
      .then((html) => setPreviewHtml(html))
      .catch((e) => { setPdfError(e.message); setMissing(e.missing || null); });
  }, [id, doc]);

  // Ouvre le PDF réel dans un nouvel onglet (à la demande).
  async function openPdf() {
    setStatus(null);
    const w = window.open("", "_blank");
    try {
      const url = await documentPdfUrl(id);
      if (w) w.location.href = url; else window.open(url, "_blank");
    } catch (e) {
      if (w) w.close();
      setStatus({ type: "error", message: e.message });
      if (e.missing) setMissing(e.missing);
    }
  }

  async function handleSign({ signer_name, signature_data }) {
    try {
      await signDocument(id, { signer_name, signature_data });
      setSigning(false);
      // Ce document vient d'être signé : il pouvait être le DERNIER avant le point d'accès.
      // On prévient la coquille du stagiaire (StudentLayout) de relire l'accès — sans quoi
      // Pizza Quest, Outils et Communauté resteraient grisés jusqu'à une navigation.
      pingAcces();
      onChanged && onChanged();
      onClose();
    } catch (err) {
      setStatus({ type: "error", message: err.message });
    }
  }

  /* LES QUESTIONS QUE CE DOCUMENT IMPRIME, sans réponse encore (photos, partenaires). Tant qu'il en
     reste, pas de bouton « Signer » : le serveur refuserait, et le document signé ne dirait rien. */
  const questions = doc?.questions_consentement || [];
  /* LES ZONES À REMPLIR, toutes obligatoires (décidé par l'école le 2026-09-28) : même règle que les
     questions, le bouton « Signer » attend qu'elles soient remplies. */
  const zones = doc?.zones_a_remplir || [];
  const zonesVides = zones.filter((z) => !z.valeur);
  const showSign = canSign && doc && doc.signable && doc.status !== "SIGNE" && !questions.length && !zonesVides.length;

  // Lien de signature pour un signataire EXTERNE (tuteur, financeur…) — action du personnel.
  async function externalLink() {
    setStatus(null);
    try {
      const r = await createSignLink(id, { slot: "external", label: "Signature externe" });
      const url = `${window.location.origin}/signer/${r.data.token}`;
      try { await navigator.clipboard.writeText(url); } catch { /* ignore */ }
      setStatus({ type: "success", message: `Lien de signature externe copié : ${url}` });
    } catch (e) { setStatus({ type: "error", message: e.message }); }
  }
  const dl = (fn) => fn.catch((e) => { setStatus({ type: "error", message: e.message }); if (e.missing) setMissing(e.missing); });

  // Panneau partagé avec l'écran Facturation (même forme `missing` renvoyée par le serveur).
  function MissingPanel() {
    if (!missing || !missing.length) return null;
    return <div style={{ padding: "16px 18px" }}><InfosManquantes missing={missing} /></div>;
  }

  return (
    <div className="overlay">
      <div ref={refModale} className="modal wide" role="dialog" aria-modal="true" aria-label={doc ? doc.title : "Document"} tabIndex={-1}>
        <div className="mhead">
          <h3 style={{ fontSize: 17 }}>{doc ? doc.title : "Document"}</h3>
          <button className="x" onClick={onClose} aria-label="Fermer">×</button>
        </div>
        <div className="mbody" style={{ padding: 0, background: "var(--surface3)" }}>
          <StatusMessage status={status} />
          {/* LE STAGIAIRE RÉPOND ICI ; TOUTE AUTRE PERSONNE EST PRÉVENUE. Seul le stagiaire peut
              répondre (`peut_repondre`, dit par le serveur) : une réponse donnée à sa place ne
              vaudrait rien. Le personnel saisit une réponse papier sur la page de la session. */}
          {questions.length > 0 && (doc.peut_repondre ? (
            <QuestionsConsentement questions={questions} onRepondu={recharger} />
          ) : (
            <p className="doc-attente">
              <Icon name="clock" size={14} aria-hidden="true" />
              <span>
                {questions.length > 1 ? "En attente des réponses du stagiaire à " : "En attente de la réponse du stagiaire à "}
                {questions.map((q) => `«\u00a0${q.titre}\u00a0»`).join(" et ")}.
                {questions.length > 1
                  ? " Ce document les imprime\u00a0: il ne se signe qu'une fois les réponses données."
                  : " Ce document l'imprime\u00a0: il ne se signe qu'une fois la réponse donnée."}
              </span>
            </p>
          ))}
          {/* LES ZONES À REMPLIR : le stagiaire, ou le bureau pour lui (`peut_remplir`, dit par le serveur).
              Tout autre lecteur est prévenu de ce qui manque ; signé, le document les montre figées. */}
          {zones.length > 0 && doc.status !== "SIGNE" && (doc.peut_remplir ? (
            <ZonesARemplir documentId={id} zones={zones} pourLeStagiaire={!!doc.remplit_pour_le_stagiaire} onEnregistre={recharger} />
          ) : doc.zones_indisponibles ? (
            <p className="doc-attente">
              <Icon name="clock" size={14} aria-hidden="true" />
              <span>Ce document porte des zones à remplir, pas encore disponibles en ligne (migration 185 non jouée) : elles s'impriment en pointillés.</span>
            </p>
          ) : zonesVides.length > 0 ? (
            <p className="doc-attente">
              <Icon name="clock" size={14} aria-hidden="true" />
              <span>
                En attente {zonesVides.length > 1 ? "des informations" : "de l'information"} du stagiaire : {zonesVides.map((z) => `«\u00a0${z.libelle}\u00a0»`).join(", ")}.
                {" "}Ce document ne se signe qu'une fois {zonesVides.length > 1 ? "remplies" : "remplie"}.
              </span>
            </p>
          ) : null)}
          {doc && doc.org_signable && (
            <div style={{ padding: "6px 14px", fontSize: 12, background: doc.org_signed ? "rgba(22,163,74,.08)" : "rgba(184,134,11,.10)", borderBottom: "1px solid var(--border-soft)" }}>
              {doc.org_signed
                ? <><b style={{ color: "#16a34a" }}><Icon name="check" size={13} style={{ verticalAlign: "text-bottom" }} /> Signé par l'organisme</b>{doc.org_signer_name ? ` (${doc.org_signer_name})` : ""}{doc.org_signed_at ? ` le ${dateFr(doc.org_signed_at)}` : ""}</>
                : <span style={{ color: "var(--amber, #b8860b)" }}><Icon name="pencil" size={13} style={{ verticalAlign: "text-bottom" }} /> L'organisme contresigne automatiquement <b>en dernier</b>, après les autres signataires (signature enregistrée requise).</span>}
            </div>
          )}
          {doc && doc.status === "SIGNE" && (
            <div style={{ padding: "8px 14px", fontSize: 12, background: "rgba(22,163,74,.10)", borderBottom: "1px solid rgba(22,163,74,.30)" }}>
              <b style={{ color: "#16a34a" }}><Icon name="check" size={13} style={{ verticalAlign: "text-bottom" }} /> Signé électroniquement</b> par <b>{doc.signer_name || "-"}</b>
              {doc.signed_at ? ` le ${new Date(doc.signed_at).toLocaleString("fr-FR")}` : ""}
              {doc.signer_ip ? ` · IP ${doc.signer_ip}` : ""}
              {doc.signed_hash && (
                <span style={{ display: "block", color: "var(--muted)", fontSize: 11, marginTop: 2 }}>
                  Empreinte SHA-256 : <span className="mono">{doc.signed_hash.slice(0, 40)}…</span> · PDF scellé (cachet de l'organisme, intégrité vérifiable)
                </span>
              )}
              {/* DOSSIER DE PREUVE : qui a signé, quand, depuis quelle IP et quel appareil, sur quelle
                  empreinte — la pièce à présenter lors d'un contrôle (Qualiopi, OPCO) ou d'une contestation. */}
              <button type="button" className="btn ghost" style={{ marginTop: 8, fontSize: 12.5 }}
                onClick={() => downloadDocumentPreuve(id, `Attestation de signature - ${(doc.title || "document").replace(/[\\/:*?"<>|]/g, "")}.pdf`)}>
                <Icon name="download" size={13} style={{ verticalAlign: "text-bottom" }} /> Attestation de signature (preuve)
              </button>
            </div>
          )}
          {/* LE FICHIER REÇU D'ABORD. Un PDF s'affiche en ligne ; une image aussi. Tout autre
              format (un .docx scanné, par exemple) ne se rend pas dans un navigateur : on propose
              alors de l'ouvrir, plutôt qu'un cadre vide qui ferait croire à un document blanc. */}
          {fichier ? (
            <div style={{ padding: "12px 14px" }}>
              <div className="hint" style={{ marginBottom: 10 }}>
                {doc.importe
                  ? <>Document reçu et importé{fichier.importe_le ? ` le ${dateHeure(fichier.importe_le)}` : ""}
                      {fichier.nom ? ` — ${fichier.nom}` : ""}. Il n'a pas été signé dans l'application.</>
                  : <>Document remis tel quel, depuis le fichier du modèle{fichier.nom ? ` — ${fichier.nom}` : ""}.
                      Son contenu ne dépend pas du dossier : il est identique pour tous.</>}
              </div>
              {/pdf/i.test(fichier.mime || "") ? (
                <iframe src={fichierUrl} title={titreFichier} className="doc-pdf-frame" />
              ) : /^image\//.test(fichier.mime || "") ? (
                <img src={fichierUrl} alt={`${titreFichier} : ${doc.title}`} style={{ maxWidth: "100%" }} />
              ) : (
                <a className="btn" href={fichierUrl} target="_blank" rel="noreferrer">Ouvrir le document</a>
              )}
            </div>
          ) : previewHtml ? (
            <iframe srcDoc={previewHtml} title="Aperçu du document" className="doc-pdf-frame" sandbox="allow-same-origin" />
          ) : missing ? (
            <MissingPanel />
          ) : pdfError ? (
            <div style={{ padding: "16px 18px" }}>
              <div className="status err" style={{ marginBottom: 12 }}>Aperçu indisponible : {pdfError}</div>
              {/* Sans modèle, il n'y a rien à montrer — et surtout rien à inventer. Ce repli
                  affichait auparavant un document reconstitué par le code : on a pu voir une
                  convention de formation complète, déjà signée, sous un bandeau « Aucun
                  modèle ». Le contenu signé n'était alors fixé nulle part. */}
              {doc?.no_template ? (
                <div className="doc-sheet" style={{ padding: 24, textAlign: "center", color: "var(--muted)" }}>
                  <Icon name="file-text" size={28} />
                  <p style={{ margin: "10px 0 4px", fontWeight: 700, color: "var(--text)" }}>
                    Ce document n'a pas encore de modèle.
                  </p>
                  <p className="hint" style={{ margin: 0 }}>
                    Son contenu doit être défini dans <b>Modèles de documents</b> avant de pouvoir être
                    affiché ou envoyé.
                  </p>
                </div>
              ) : doc ? (
                <div className="doc-sheet" dangerouslySetInnerHTML={{ __html: doc.html }} />
              ) : null}
            </div>
          ) : (
            <p className="hint" style={{ padding: 18 }}>Génération de l'aperçu…</p>
          )}
        </div>
        <div className="mfoot">
          <button className="btn ghost" onClick={onClose}>Fermer</button>
          {!missing && (
            <button className="btn ghost sm" onClick={openPdf}><Icon name="link" size={14} /> Ouvrir le PDF</button>
          )}
          {doc && !missing && (
            <button className="btn" onClick={() => dl(downloadDocumentPdf(id, `${doc.title || "document"}.pdf`))}>PDF</button>
          )}
          {canSign && doc && doc.external_sign && doc.status !== "SIGNE" && !missing && (
            <button className="btn ghost sm" title="Copier un lien pour qu'un signataire externe signe" onClick={externalLink}>🔗 Lien externe</button>
          )}
          {showSign && !missing && <button className="btn primary" onClick={() => setSigning(true)}>Signer</button>}
        </div>
      </div>

      {signing && (
        <SignatureModal
          doc={{ label: doc.title }}
          defaultName={defaultName}
          onConfirm={handleSign}
          onClose={() => setSigning(false)}
        />
      )}
    </div>
  );
}

export default DocumentViewModal;
