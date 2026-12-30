/*
  L'ÉVALUATION À FROID D'UN QCM — l'envoyer AUTOMATIQUEMENT quelques mois APRÈS la fin de la
  formation, avec un e-mail de notification (demandé le 2026-12-30).

  POURQUOI. Qualiopi demande une « évaluation à froid » : mesurer l'impact d'une formation plusieurs
  mois après, quand le stagiaire a eu le temps de mettre en pratique. Jusqu'ici le `jour` d'un QCM se
  comptait depuis le DÉBUT du stage (jour ouvré, ou N jours avant pour un test de positionnement) — rien
  « après la fin » — et un QCM n'était matérialisé que lorsque le stagiaire OUVRAIT son espace (envoi
  paresseux, `releaseAutoQuizzes`). Six mois après, il ne s'y connecte pas spontanément : il faut le
  POUSSER, et le PRÉVENIR par e-mail.

  CE QU'ON AJOUTE, sur `quiz` :
   · `froid_decalage` (smallint) + `froid_unite` ('jour' | 'mois' | 'annee') : « 6 mois après la fin ».
     NULL = pas d'éval à froid, le comportement d'avant. Le déclencheur est TOUJOURS « fin de session,
     après » — une éval à froid ne se conçoit pas autrement — d'où l'absence de colonne déclencheur/sens.
   · `froid_objet` / `froid_corps` : l'e-mail de notification (jetons comme les envois programmés, plus
     {Lien QCM} = le lien direct, signé, sans connexion).
   · `froid_depuis` (date) : le GARDE-FOU, à l'image de `mail_regle.depuis`. Posé le jour où l'école
     active l'éval à froid ; le passage n'envoie que pour les dossiers dont la date cible lui est
     POSTÉRIEURE. Sans lui, activer « 6 mois après la fin » arroserait d'un coup tous les anciens
     stagiaires finis depuis plus de six mois.

  TOLÉRANT. Le code marche AVANT comme APRÈS : sans ces colonnes, l'éditeur masque la section « Éval à
  froid » et le dit, l'enregistrement répond 503, et le passage (lib/passageQcmFroid.js) sort sans rien
  faire (sonde `froid_decalage`). L'anti-doublon est GRATUIT : le passage ne recrée pas un QCM déjà
  matérialisé dans l'espace du stagiaire. Rejouable sans risque (ADD COLUMN IF NOT EXISTS).
*/
ALTER TABLE quiz ADD COLUMN IF NOT EXISTS froid_decalage SMALLINT DEFAULT NULL;
ALTER TABLE quiz ADD COLUMN IF NOT EXISTS froid_unite VARCHAR(8) DEFAULT NULL;
ALTER TABLE quiz ADD COLUMN IF NOT EXISTS froid_objet VARCHAR(200) DEFAULT NULL;
ALTER TABLE quiz ADD COLUMN IF NOT EXISTS froid_corps TEXT DEFAULT NULL;
ALTER TABLE quiz ADD COLUMN IF NOT EXISTS froid_depuis DATE DEFAULT NULL;
