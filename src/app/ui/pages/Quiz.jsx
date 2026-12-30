import { useEffect, useRef, useState } from "react";
import { Icon } from "../components/Icon.jsx";
import {
  getQuizzes, getQuiz, createQuiz, saveQuiz, deleteQuiz, duplicateQuiz, sendQuiz,
  getFormations,
} from "../api/apiClient.js";
import PageHead from "../components/PageHead.jsx";
import Card from "../components/Card.jsx";
import Badge from "../components/Badge.jsx";
import DataTable from "../components/DataTable.jsx";
import StatusMessage from "../components/StatusMessage.jsx";
import EmptyState from "../components/EmptyState.jsx";
import { Squelette } from "../components/Squelette.jsx";
import { colorForLevel, setBadgeColors } from "../lib/levels.js";
import { MOTS_MAX_DEFAUT } from "../lib/mots.js";
import { jourAffiche, parJour } from "../lib/qcmJours.js";
import { reduireEnDataUrl, PROFILS } from "../lib/image.js";

const KINDS = [
  { v: "GRADED", label: "Noté (correction + score)" },
  { v: "SURVEY", label: "Enquête (sans note)" },
];
const QTYPES = [
  { v: "SINGLE", label: "Choix unique (QCU)" },
  { v: "MULTI", label: "Choix multiple (QCM)" },
  { v: "SCALE", label: "Échelle / note" },
  { v: "GRID_SINGLE", label: "Grille, 1 réponse par ligne" },
  { v: "GRID_MULTI", label: "Grille, plusieurs réponses par ligne" },
  /* RÉPONSE LIBRE (migration 164) : le stagiaire rédige, dans une limite de MOTS. Non notée
     automatiquement — aucun calcul ne peut dire si une explication est juste. */
  { v: "TEXT", label: "Réponse libre (texte)" },
];
const isGrid = (t) => t === "GRID_SINGLE" || t === "GRID_MULTI";
const blankQuestion = () => ({ text: "", type: "SINGLE", points: 1, partial_scoring: 0, scale_max: 5, options: [{ text: "", is_correct: false }, { text: "", is_correct: false }], rows: [{ text: "", correct: [], points: 1 }, { text: "", correct: [], points: 1 }] });

// Étiquette courte du jour : J2, ou J-3 (avant le début).
function dayTag(day) {
  if (day == null || day === "") return "-";
  const d = Number(day);
  if (!Number.isFinite(d)) return "-";
  return d < 0 ? `J${d}` : `J${d < 1 ? 1 : d}`;
}
// Phrase pour le jour d'envoi.
function dayPhrase(day) {
  if (day == null || day === "") return "le jour J";
  const d = Number(day);
  if (!Number.isFinite(d)) return "le jour J";
  if (d < 0) return `${Math.abs(d)} jour(s) avant le début`;
  return `le matin du jour ${d < 1 ? 1 : d}`;
}


/* Regroupe les QCM par formation ; chaque groupe trié par jour.
   UN QCM PARTAGÉ (plusieurs formations, migration 163) a SON groupe, « Plusieurs formations ».
   Rangé sous l'une d'elles, les autres ne le verraient pas ; répété sous chacune, on croirait
   cinq QCM là où il n'y en a qu'un — et modifier « l'un » les modifierait tous. Ordre : les
   formations, puis les partagés, puis les non rattachés. */
function groupByFormation(quizzes) {
  const map = new Map();
  for (const q of quizzes) {
    const fs = q.formations || [];
    const key = fs.length > 1 ? "__plusieurs__" : fs.length === 1 ? fs[0].program_id : "__none__";
    if (!map.has(key)) {
      map.set(key, { key, plusieurs: fs.length > 1, program_code: fs.length === 1 ? fs[0].code : "",
        program_title: fs.length === 1 ? fs[0].title : "", items: [] });
    }
    map.get(key).items.push(q);
  }
  const groups = [...map.values()];
  groups.forEach((g) => g.items.sort(parJour));
  const rang = (g) => (g.program_code ? 0 : g.plusieurs ? 1 : 2);
  return groups.sort((a, b) => rang(a) - rang(b) || a.program_code.localeCompare(b.program_code));
}

function Quiz() {
  const [quizzes, setQuizzes] = useState(null); // `null` = on charge, `[]` = aucun QCM
  const [status, setStatus] = useState(null);
  const [editing, setEditing] = useState(null); // objet quiz en édition
  const [formations, setFormations] = useState([]);

  async function load() {
    try { const { data } = await getQuizzes(); setQuizzes(data); }
    catch (e) { setStatus({ type: "error", message: e.message }); }
  }
  useEffect(() => {
    load();
    /* Les couleurs CHOISIES sur une formation priment sur la palette par défaut : sans ce
       relais, la pastille d'un QCM afficherait une autre couleur que la même formation
       ailleurs dans l'application — deux vérités pour un seul code. */
    getFormations().then((r) => {
      setFormations(r.data);
      const m = {};
      for (const f of r.data || []) if (f.color) { if (f.code) m[f.code] = f.color; if (f.level) m[f.level] = f.color; }
      setBadgeColors(m);
    }).catch(() => {});
  }, []);

  async function onNew() {
    try {
      const { id } = await createQuiz({ title: "Nouveau QCM", kind: "GRADED" });
      const { data } = await getQuiz(id);
      setEditing({ ...data, questions: data.questions || [] });
    } catch (e) { setStatus({ type: "error", message: e.message }); }
  }
  async function onEdit(q) {
    try { const { data } = await getQuiz(q.id); setEditing({ ...data, questions: data.questions || [] }); }
    catch (e) { setStatus({ type: "error", message: e.message }); }
  }
  async function onDelete(q) {
    if (!window.confirm(`Supprimer le QCM « ${q.title} » ?`)) return;
    try { await deleteQuiz(q.id); setStatus({ type: "success", message: "QCM supprimé." }); load(); }
    catch (e) { setStatus({ type: "error", message: e.message }); }
  }
  async function onDuplicate(q) {
    try { await duplicateQuiz(q.id); setStatus({ type: "success", message: `« ${q.title} » dupliqué.` }); load(); }
    catch (e) { setStatus({ type: "error", message: e.message }); }
  }
  async function onSend(q) {
    if (!q.sendable) {
      // La page porte déjà StatusMessage : une alerte native était le seul endroit de cet
      // écran à sortir de la charte, et elle oblige à un clic pour être congédiée alors que
      // le message doit rester lisible pendant qu'on corrige la cause.
      setStatus({ type: "error", message: `Envoi impossible : ${q.send_reason || "les conditions d'envoi ne sont pas réunies."}` });
      return;
    }
    if (!window.confirm(`Envoyer « ${q.title} » à ${q.eligible_count} stagiaire(s) de la session en cours ?`)) return;
    try { const { data } = await sendQuiz(q.id); setStatus({ type: "success", message: `Envoyé à ${data.sent} stagiaire(s).` }); load(); }
    catch (e) { setStatus({ type: "error", message: e.message }); }
  }

  if (editing) {
    return <QuizEditor quiz={editing} formations={formations}
      onClose={() => setEditing(null)}
      onSaved={(avertissement) => { setEditing(null); setStatus(avertissement ? { type: "error", message: `QCM enregistré. ${avertissement}` } : { type: "success", message: "QCM enregistré." }); load(); }}
      onError={(m) => setStatus({ type: "error", message: m })} />;
  }

  return (
    <>
      <PageHead eyebrow="Modèles" title="Modèles de QCM"
        lead="Créez des questionnaires (test de positionnement, évaluation…) rattachés à une ou plusieurs formations et à un jour. Envoi manuel ou automatique le matin du jour J ; le stagiaire y répond dans son espace."
        actions={<button className="btn primary" onClick={onNew}>＋ Nouveau QCM</button>} />
      <StatusMessage status={status} />

      {quizzes == null ? (
        <Card title="QCM"><Squelette lignes={3} h={64} /></Card>
      ) : quizzes.length === 0 ? (
        <Card title="QCM (0)"><EmptyState icon="help" title="Aucun QCM"
          text="Crée un QCM : il pourra ensuite être envoyé aux stagiaires d'une session, à la main ou automatiquement." /></Card>
      ) : (
        groupByFormation(quizzes).map((g) => (
          /* PASTILLE DE FORMATION plutôt que le code en texte : c'est la même que sur les
             stagiaires, les sessions et la carte (`.lvl-chip` + `colorForLevel`), donc « NIV1H » a
             partout la même couleur. Un code en gris parmi d'autres titres ne se repère pas ; la
             couleur, si — et c'est elle qui relie l'écran des QCM au reste de l'application. */
          <Card key={g.key} title={g.program_code ? (
            <span className="card-ttl">
              <span className="lvl-chip" style={{ background: colorForLevel(g.program_code) }}>{g.program_code}</span>
              {g.program_title}
            </span>
          ) : g.plusieurs ? "Plusieurs formations" : "Non rattachés à une formation"}
            more={<Badge tone="n">{g.items.length}</Badge>}>
            <DataTable
              rows={g.items}
              rowKey={(q) => q.id}
              cols={[
                { k: "title", t: "Titre", principal: true, cell: (q) => <b>{q.title}</b> },
                /* Partagé : CHAQUE formation avec son jour (« HYG J3 · NIV1H J4 ») — un jour unique
                   dans une colonne mentirait pour celles qui ont le leur. */
                ...(g.plusieurs ? [{ k: "formations", t: "Formations", cell: (q) => (
                  <span className="qcm-formations-liste">
                    {q.formations.map((f) => (
                      <span key={f.program_id} className="qcm-formation-pastille" title={f.title}>
                        <span className="lvl-chip" style={{ background: colorForLevel(f.code) }}>{f.code}</span>
                        <span className="chiffres">{dayTag(f.jour)}</span>
                      </span>
                    ))}
                  </span>
                ) }] : [{ k: "day", t: "Jour", cell: (q) => <span className="chiffres">{dayTag(jourAffiche(q))}</span> }]),
                { k: "envoi", t: "Envoi", cell: (q) => (q.auto_send ? <Badge tone="g">Auto</Badge> : <span className="hint">Manuel</span>) },
                { k: "kind", t: "Type", cell: (q) => (q.kind === "SURVEY" ? <Badge tone="n">Enquête</Badge> : <Badge tone="b">Noté</Badge>) },
                { k: "n", t: "Questions", cell: (q) => <span className="chiffres">{q.n_questions}</span> },
                { k: "actions", t: "", actions: true, td: { textAlign: "right", whiteSpace: "nowrap" },
                  cell: (q) => (
                    <>
                      {/* `disabled` plutôt qu'une simple opacité : un bouton qui a l'air actif et
                          refuse au clic ment. Le `title` porte la raison — c'est lui qu'on lit
                          quand on cherche pourquoi l'envoi n'est pas possible. */}
                      <button className="btn sm ghost" disabled={!q.sendable}
                        title={q.sendable ? `Envoyer aux stagiaires (${q.eligible_count})` : (q.send_reason || "Envoi indisponible")}
                        onClick={() => onSend(q)}>Envoyer</button>{" "}
                      <button className="btn sm ghost" onClick={() => onEdit(q)}>Éditer</button>{" "}
                      <button className="btn sm ghost" title="Dupliquer ce QCM" onClick={() => onDuplicate(q)}>Dupliquer</button>{" "}
                      <button className="btn sm ghost danger" title="Supprimer" aria-label={`Supprimer ${q.title}`} onClick={() => onDelete(q)}><Icon name="trash" size={15} /></button>
                    </>
                  ) },
              ]}
            />
          </Card>
        ))
      )}
    </>
  );
}

function QuizEditor({ quiz, formations, onClose, onSaved, onError }) {
  const [form, setForm] = useState({
    title: quiz.title || "", kind: quiz.kind || "GRADED",
    // Les formations cochées, chacune avec son jour propre ("" = jour du QCM). Migration 163.
    formations: (quiz.formations || (quiz.program_id ? [{ program_id: quiz.program_id, day: null }] : []))
      .map((f) => ({ program_id: f.program_id, day: f.day ?? "" })),
    day: quiz.day ?? "", auto_send: !!quiz.auto_send, pass_score: quiz.pass_score ?? "",
    // Évaluation à froid (migration 219) : active dès qu'un délai est enregistré.
    froid_actif: quiz.froid_decalage != null, froid_decalage: quiz.froid_decalage ?? "",
    froid_unite: quiz.froid_unite || "mois", froid_objet: quiz.froid_objet || "",
    froid_corps: quiz.froid_corps || "",
    questions: quiz.questions && quiz.questions.length ? quiz.questions : [blankQuestion()],
  });
  const [saving, setSaving] = useState(false);
  const set = (k) => (e) => setForm((p) => ({ ...p, [k]: e.target.value }));

  /* LES FORMATIONS PROPOSÉES : les actives, plus toute formation inactive DÉJÀ cochée — la masquer
     la décocherait en silence au prochain enregistrement. « Toutes » ne coche que les actives :
     rattacher un QCM à une formation qu'on ne donne plus n'a pas de sens. */
  const coche = (id) => form.formations.find((f) => f.program_id === id);
  const estActive = (f) => f.active !== 0 && f.active !== false;
  const proposees = formations.filter((f) => estActive(f) || coche(f.id));
  const actives = formations.filter(estActive);
  const toutes = actives.length > 0 && actives.every((f) => coche(f.id));
  const certaines = !toutes && form.formations.length > 0;
  const toutesRef = useRef(null);
  useEffect(() => { if (toutesRef.current) toutesRef.current.indeterminate = certaines; }, [certaines]);
  // L'ordre des cases est celui de la liste des formations : la première cochée devient la principale.
  const ordonner = (liste) => [...liste].sort((a, b) =>
    formations.findIndex((f) => f.id === a.program_id) - formations.findIndex((f) => f.id === b.program_id));
  const basculerFormation = (id) => setForm((p) => ({
    ...p,
    formations: p.formations.some((f) => f.program_id === id)
      ? p.formations.filter((f) => f.program_id !== id)
      : ordonner([...p.formations, { program_id: id, day: "" }]),
  }));
  const basculerToutes = () => setForm((p) => ({
    ...p,
    // Tout cocher GARDE les jours propres déjà saisis ; tout décocher retire tout.
    formations: toutes ? [] : ordonner([...p.formations,
      ...actives.filter((f) => !p.formations.some((x) => x.program_id === f.id)).map((f) => ({ program_id: f.id, day: "" }))]),
  }));
  const setJourFormation = (id, v) => setForm((p) => ({
    ...p, formations: p.formations.map((f) => (f.program_id === id ? { ...f, day: v } : f)),
  }));
  const joursPropres = form.formations.filter((f) => f.day !== "" && f.day != null);

  const setQ = (i, patch) => setForm((p) => ({ ...p, questions: p.questions.map((q, j) => (j === i ? { ...q, ...patch } : q)) }));
  const setOpt = (qi, oi, patch) => setForm((p) => ({ ...p, questions: p.questions.map((q, j) => j !== qi ? q : { ...q, options: q.options.map((o, k) => (k === oi ? { ...o, ...patch } : o)) }) }));
  const addQ = () => setForm((p) => ({ ...p, questions: [...p.questions, blankQuestion()] }));
  const delQ = (i) => setForm((p) => ({ ...p, questions: p.questions.filter((_, j) => j !== i) }));
  const addOpt = (qi) => setForm((p) => ({ ...p, questions: p.questions.map((q, j) => j !== qi ? q : { ...q, options: [...q.options, { text: "", is_correct: false }] }) }));
  const delOpt = (qi, oi) => setForm((p) => ({ ...p, questions: p.questions.map((q, j) => j !== qi ? q : { ...q, options: q.options.filter((_, k) => k !== oi) }) }));
  // QCU : une seule bonne réponse -> cocher exclut les autres.
  const setCorrect = (qi, oi, type) => setForm((p) => ({ ...p, questions: p.questions.map((q, j) => j !== qi ? q : { ...q, options: q.options.map((o, k) => ({ ...o, is_correct: k === oi ? !o.is_correct : (type === "SINGLE" ? false : o.is_correct) })) }) }));
  // Grille — lignes.
  const setRow = (qi, ri, patch) => setForm((p) => ({ ...p, questions: p.questions.map((q, j) => j !== qi ? q : { ...q, rows: (q.rows || []).map((rw, k) => (k === ri ? { ...rw, ...patch } : rw)) }) }));
  const addRow = (qi) => setForm((p) => ({ ...p, questions: p.questions.map((q, j) => j !== qi ? q : { ...q, rows: [...(q.rows || []), { text: "", correct: [], points: 1 }] }) }));
  const delRow = (qi, ri) => setForm((p) => ({ ...p, questions: p.questions.map((q, j) => j !== qi ? q : { ...q, rows: (q.rows || []).filter((_, k) => k !== ri) }) }));
  // Coche la colonne correcte d'une ligne (par position). single -> remplace ; multi -> ajoute/retire.
  const toggleRowCorrect = (qi, ri, colPos, single) => setForm((p) => ({ ...p, questions: p.questions.map((q, j) => {
    if (j !== qi) return q;
    const rows = (q.rows || []).map((rw, k) => {
      if (k !== ri) return rw;
      const cur = new Set(rw.correct || []);
      if (single) return { ...rw, correct: cur.has(colPos) ? [] : [colPos] };
      if (cur.has(colPos)) cur.delete(colPos); else cur.add(colPos);
      return { ...rw, correct: [...cur].sort((a, b) => a - b) };
    });
    return { ...q, rows };
  }) }));

  async function save() {
    if (!form.title.trim()) { onError("Titre requis."); return; }
    setSaving(true);
    try {
      const r = await saveQuiz(quiz.id, {
        ...form,
        formations: form.formations.map((f) => ({ program_id: f.program_id, day: f.day === "" || f.day == null ? null : Number(f.day) })),
        pass_score: form.pass_score === "" ? null : Number(form.pass_score),
      });
      onSaved(r?.avertissement || null);
    }
    catch (e) { onError(e.message); }
    finally { setSaving(false); }
  }

  return (
    <>
      <PageHead eyebrow="Pédagogie · QCM"
        title={<span>Éditer le QCM</span>}
        actions={<div style={{ display: "flex", gap: 8 }}>
          <button className="btn ghost" onClick={onClose}>← Retour</button>
          <button className="btn primary" onClick={save} disabled={saving}>{saving ? "Enregistrement…" : "Enregistrer"}</button>
        </div>} />

      <Card title="Réglages">
        <div className="row2">
          <div className="field"><label>Titre</label>
            <input className="inp" value={form.title} onChange={set("title")} placeholder="Test de positionnement, Napolitaine" /></div>
          <div className="field"><label>Type</label>
            <select value={form.kind} onChange={set("kind")}>{KINDS.map((k) => <option key={k.v} value={k.v}>{k.label}</option>)}</select></div>
        </div>
        {/* PLUSIEURS FORMATIONS (migration 163). Un menu à choix unique obligeait à dupliquer le QCM
            pour chaque formation : 22 des 23 QCM de l'école étaient des copies. Chaque formation
            cochée peut avoir SON jour (« Hygiène » : J3 en HYG, J4 en NIV1H) ; vide, elle prend le
            jour du QCM, juste en dessous. */}
        <div className="field">
          <label>Formations</label>
          <div className="qcm-formations">
            <label className="qcm-formation qcm-formation-toutes">
              <input type="checkbox" ref={toutesRef} checked={toutes} onChange={basculerToutes} />
              <b>Toutes les formations</b>
            </label>
            {proposees.map((f) => {
              const c = coche(f.id);
              return (
                <div key={f.id} className={"qcm-formation" + (c ? " on" : "")}>
                  <label className="qcm-formation-nom">
                    <input type="checkbox" checked={!!c} onChange={() => basculerFormation(f.id)} />
                    <span className="lvl-chip" style={{ background: colorForLevel(f.code) }}>{f.code}</span>
                    <span className="qcm-formation-titre" title={f.title}>{f.title}{!estActive(f) && <span className="hint"> · inactive</span>}</span>
                  </label>
                  {c && (
                    <input className="inp qcm-formation-jour" type="number" value={c.day}
                      onChange={(e) => setJourFormation(f.id, e.target.value)}
                      placeholder={form.day === "" ? "Jour" : dayTag(form.day)}
                      aria-label={`Jour propre à ${f.code} (vide = jour du QCM)`}
                      title="Jour propre à cette formation. Vide : le jour du QCM." />
                  )}
                </div>
              );
            })}
          </div>
          {form.formations.length === 0 && <span className="hint">Aucune formation cochée : le QCM n'est proposé dans aucun parcours et ne peut pas être envoyé.</span>}
        </div>
        <div className="row3">
          <div className="field"><label>Jour de la formation{form.formations.length > 1 ? " (par défaut)" : ""}</label>
            <input className="inp" type="number" value={form.day} onChange={set("day")} placeholder="ex. 2, ou -3 (avant)" /></div>
          {form.kind === "GRADED" && (
            <div className="field"><label>Seuil de réussite (%)</label>
              <input className="inp" type="number" min="0" max="100" value={form.pass_score} onChange={set("pass_score")} placeholder="ex. 60" /></div>
          )}
        </div>
        <label style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 14, marginBottom: 6 }}>
          <input type="checkbox" checked={form.auto_send} onChange={(e) => setForm((p) => ({ ...p, auto_send: e.target.checked }))} />
          Envoi automatique {dayPhrase(form.day)} (sinon envoi manuel avec « Envoyer »)
        </label>
        <p className="hint" style={{ margin: 0 }}>
          {(form.day === "" || form.day == null) && !joursPropres.length
            ? "Indiquez le jour où ce QCM doit être rempli : un nombre positif = jour de stage (J1 = 1er jour), un nombre négatif = jours avant le début (ex. -3 pour un test de positionnement 3 jours avant)."
            : `Le QCM sera proposé aux stagiaires ${form.auto_send ? "automatiquement" : "après envoi manuel"} ${form.day === "" || form.day == null ? "le jour prévu dans chaque formation" : dayPhrase(form.day)}${joursPropres.length ? ` (${joursPropres.map((f) => `${formations.find((x) => x.id === f.program_id)?.code || "?"} : ${dayTag(f.day)}`).join(", ")})` : ""}.`}
        </p>
      </Card>

      {/* ÉVALUATION À FROID (migration 219) — un QCM poussé et notifié quelques mois APRÈS la fin,
          hors parcours. Déclencheur TOUJOURS « fin de session, après » : on ne règle que le délai
          et l'e-mail. Le lien de réponse est direct (sans connexion). */}
      <Card title="Évaluation à froid">
        {quiz.froid_dispo === false && (
          <p className="hint" style={{ color: "var(--danger, #c0392b)", marginTop: 0 }}>
            La migration 219 n'est pas encore jouée : vous pouvez préparer ce bloc, mais
            l'enregistrement sera refusé tant qu'elle ne l'est pas.
          </p>
        )}
        <label style={{ display: "flex", gap: 8, alignItems: "flex-start", fontSize: 14, marginBottom: 8 }}>
          <input type="checkbox" checked={form.froid_actif} style={{ marginTop: 3 }}
            onChange={(e) => setForm((p) => ({ ...p, froid_actif: e.target.checked }))} />
          <span>Envoyer ce QCM automatiquement un certain temps <b>après la fin</b> de la formation
            (évaluation à froid). Il arrive dans l'espace du stagiaire comme les autres QCM, mais
            n'entre dans aucun parcours.</span>
        </label>
        {form.froid_actif && (
          <>
            <div className="row3">
              <div className="field"><label>Délai après la fin</label>
                <input className="inp" type="number" min="1" value={form.froid_decalage}
                  onChange={set("froid_decalage")} placeholder="ex. 6" /></div>
              <div className="field"><label>Unité</label>
                <select value={form.froid_unite} onChange={set("froid_unite")}>
                  <option value="jour">jours</option>
                  <option value="mois">mois</option>
                  <option value="annee">ans</option>
                </select></div>
            </div>
            <div className="field"><label>Objet de l'e-mail de notification</label>
              <input className="inp" value={form.froid_objet} onChange={set("froid_objet")}
                placeholder="Votre avis, {Prénom} ?" /></div>
            <div className="field"><label>Message de l'e-mail</label>
              <textarea className="inp" rows={5} value={form.froid_corps} onChange={set("froid_corps")}
                placeholder="Bonjour {Prénom}, quelques mois après votre formation {Formation}, nous aimerions votre retour…" /></div>
            <p className="hint" style={{ margin: 0 }}>
              Un bouton « Répondre au questionnaire » (lien direct, sans connexion) est ajouté au bas
              de l'e-mail. Jetons : {"{Civilité} {Prénom} {Nom} {Organisme} {Formation} {Session} {Date de fin} {Date de début}"} — et {"{Lien QCM}"} pour poser le lien dans le texte.
            </p>
          </>
        )}
      </Card>

      {form.questions.map((q, i) => (
        <Card key={i} title={`Question ${i + 1}`} more={<button className="btn sm ghost danger" onClick={() => delQ(i)}>Supprimer</button>}>
          <div className="field"><label>Énoncé</label>
            <textarea className="inp" rows={2} value={q.text} onChange={(e) => setQ(i, { text: e.target.value })} /></div>
          <div className="field"><label>Image (optionnel)</label>
            <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
              {q.image ? <img src={q.image} alt="" style={{ height: 56, maxWidth: 120, objectFit: "contain", border: "1px solid var(--border-soft)", borderRadius: 6, padding: 2 }} /> : <span className="sub" style={{ fontSize: 12 }}>Aucune image</span>}
              <label className="btn sm ghost" style={{ cursor: "pointer" }}>
                {q.image ? "Remplacer" : "Ajouter"}
                <input type="file" accept="image/*" style={{ display: "none" }} onChange={async (e) => {
                  const f = e.target.files?.[0];
                  e.target.value = "";
                  if (!f) return;
                  /* PROFIL SERRÉ, et pas par avarice : l'image voyage dans le JSON du QCM ENTIER,
                     plafonné à 2 Mo. Dix questions illustrées se partagent ce budget — trop
                     grosses, elles ne font pas échouer « l'image », elles font échouer
                     l'ENREGISTREMENT du QCM, ce qui est bien plus difficile à comprendre. */
                  try { setQ(i, { image: await reduireEnDataUrl(f, PROFILS.quiz) }); }
                  catch (err) { onError && onError(err.message); }
                }} />
              </label>
              {q.image ? <button type="button" className="btn sm ghost" onClick={() => setQ(i, { image: null })}>Retirer</button> : null}
            </div></div>
          <div className="row3">
            <div className="field"><label>Type</label>
              <select value={q.type} onChange={(e) => setQ(i, { type: e.target.value })}>{QTYPES.map((t) => <option key={t.v} value={t.v}>{t.label}</option>)}</select></div>
            {q.type === "SCALE" ? (
              <div className="field"><label>Note max</label>
                <input className="inp" type="number" min="2" max="10" value={q.scale_max ?? ""} onChange={(e) => setQ(i, { scale_max: e.target.value })} /></div>
            ) : q.type === "TEXT" ? (
              /* La limite se règle ICI, question par question : un « pourquoi ? » tient en trente mots,
                 une description de geste en demande plus. Vide : 128 mots. */
              <div className="field"><label>Mots maximum</label>
                <input className="inp" type="number" min="1" max="1000" value={q.max_words ?? ""}
                  placeholder={String(MOTS_MAX_DEFAUT)} onChange={(e) => setQ(i, { max_words: e.target.value })} /></div>
            ) : form.kind === "GRADED" && isGrid(q.type) ? (
              <div className="field"><label>Points</label><span className="hint" style={{ paddingTop: 8 }}>Définis par ligne (colonne « Pts »).</span></div>
            ) : form.kind === "GRADED" ? (
              <div className="field"><label>Points {q.type === "MULTI" && q.partial_scoring ? "(par bonne réponse)" : ""}</label>
                <input className="inp" type="number" min="0" value={q.points ?? ""}
                  onChange={(e) => setQ(i, { points: e.target.value })} />
                {(q.points === "" || q.points == null || Number(q.points) === 0) && <span className="hint">Vide ou 0 : question non notée.</span>}
              </div>
            ) : <div />}
            <div />
          </div>

          {form.kind === "GRADED" && q.type === "MULTI" && (
            <label style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 14, margin: "2px 0 10px" }}>
              <input type="checkbox" checked={!!q.partial_scoring}
                onChange={(e) => setQ(i, { partial_scoring: e.target.checked ? 1 : 0 })} />
              Points par bonne réponse
              <span className="hint">
                {q.partial_scoring
                  ? "Chaque bonne réponse cochée rapporte les points ; une mauvaise en retire autant (min. 0)."
                  : "Tout ou rien : il faut cocher exactement les bonnes réponses."}
              </span>
            </label>
          )}

          {isGrid(q.type) && (
            <>
              <div className="field">
                <label>Colonnes (choix proposés)</label>
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  {q.options.map((o, oi) => (
                    <div key={oi} style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <input className="inp" style={{ flex: 1 }} value={o.text} onChange={(e) => setOpt(i, oi, { text: e.target.value })} placeholder={`Colonne ${oi + 1}`} />
                      <button className="btn sm ghost" onClick={() => delOpt(i, oi)} disabled={q.options.length <= 1}><Icon name="x" size={13} /></button>
                    </div>
                  ))}
                </div>
                <button className="btn sm ghost" style={{ marginTop: 6 }} onClick={() => addOpt(i)}>＋ Colonne</button>
              </div>
              <div className="field">
                <label>Lignes {form.kind === "GRADED" && <span className="hint">(cochez la/les bonne(s) colonne(s) par ligne)</span>}</label>
                {form.kind === "GRADED" ? (
                  <div style={{ overflowX: "auto" }}>
                    <table>
                      <thead><tr><th></th>{q.options.map((o, oi) => <th key={oi} style={{ fontSize: 12, padding: "2px 6px", whiteSpace: "nowrap" }}>{o.text || `Col ${oi + 1}`}</th>)}<th style={{ fontSize: 12 }}>Pts</th><th></th></tr></thead>
                      <tbody>
                        {(q.rows || []).map((rw, ri) => (
                          <tr key={ri}>
                            <td><input className="inp" style={{ minWidth: 150 }} value={rw.text} onChange={(e) => setRow(i, ri, { text: e.target.value })} placeholder={`Ligne ${ri + 1}`} /></td>
                            {q.options.map((o, oi) => (
                              <td key={oi} style={{ textAlign: "center" }}>
                                <input type={q.type === "GRID_SINGLE" ? "radio" : "checkbox"} name={`q${i}r${ri}`} checked={(rw.correct || []).includes(oi)} onChange={() => toggleRowCorrect(i, ri, oi, q.type === "GRID_SINGLE")} />
                              </td>
                            ))}
                            <td><input className="inp" type="number" min="0" style={{ width: 56 }} value={rw.points ?? ""} onChange={(e) => setRow(i, ri, { points: e.target.value })} title="Points de cette ligne" /></td>
                            <td><button className="btn sm ghost" onClick={() => delRow(i, ri)} disabled={(q.rows || []).length <= 1}><Icon name="x" size={13} /></button></td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                    {(q.rows || []).map((rw, ri) => (
                      <div key={ri} style={{ display: "flex", gap: 8 }}>
                        <input className="inp" style={{ flex: 1 }} value={rw.text} onChange={(e) => setRow(i, ri, { text: e.target.value })} placeholder={`Ligne ${ri + 1}`} />
                        <button className="btn sm ghost" onClick={() => delRow(i, ri)} disabled={(q.rows || []).length <= 1}><Icon name="x" size={13} /></button>
                      </div>
                    ))}
                  </div>
                )}
                <button className="btn sm ghost" style={{ marginTop: 6 }} onClick={() => addRow(i)}>＋ Ligne</button>
              </div>
            </>
          )}

          {!isGrid(q.type) && q.type !== "SCALE" && q.type !== "TEXT" && (
            <div className="field">
              <label>Réponses {form.kind === "GRADED" && <span className="hint">(cochez la/les bonne(s))</span>}</label>
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                {q.options.map((o, oi) => (
                  <div key={oi} style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    {form.kind === "GRADED" && (
                      <input type={q.type === "SINGLE" ? "radio" : "checkbox"} checked={!!o.is_correct}
                        name={`q${i}`} onChange={() => setCorrect(i, oi, q.type)} title="Bonne réponse" />
                    )}
                    <input className="inp" style={{ flex: 1 }} value={o.text} onChange={(e) => setOpt(i, oi, { text: e.target.value })} placeholder={`Réponse ${oi + 1}`} />
                    <button className="btn sm ghost" onClick={() => delOpt(i, oi)} disabled={q.options.length <= 1}><Icon name="x" size={13} /></button>
                  </div>
                ))}
              </div>
              <button className="btn sm ghost" style={{ marginTop: 6 }} onClick={() => addOpt(i)}>＋ Réponse</button>
            </div>
          )}
          {q.type === "SCALE" && <p className="hint" style={{ margin: 0 }}>Le stagiaire choisira une note de 1 à {q.scale_max}.</p>}
          {q.type === "TEXT" && (
            <p className="hint" style={{ margin: 0 }}>
              Le stagiaire rédige sa réponse, en {Number(q.max_words) > 0 ? Number(q.max_words) : MOTS_MAX_DEFAUT} mots au plus.
              {form.kind === "GRADED" ? " Elle n'est pas notée automatiquement : elle ne compte ni dans le score ni dans le maximum." : ""}
              {" "}Les réponses se lisent dans Résultats QCM.
            </p>
          )}
        </Card>
      ))}

      <button className="btn" onClick={addQ}>＋ Ajouter une question</button>

      <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", margin: "18px 0 8px" }}>
        <button className="btn ghost" onClick={onClose}>← Retour</button>
        <button className="btn primary" onClick={save} disabled={saving}>{saving ? "Enregistrement…" : "Enregistrer le QCM"}</button>
      </div>
    </>
  );
}

export default Quiz;
