/* 220_mail_regle_quiz.sql
   JOINDRE UN QCM À UN ENVOI PROGRAMMÉ — demandé le 2026-12-30.

   POURQUOI. L'évaluation à froid Qualiopi (envoyer un QCM quelques mois après la fin de la
   formation) a d'abord été posée SUR le QCM (migration 219 : cinq colonnes + un passage dédié).
   Or le moteur des ENVOIS PROGRAMMÉS (`mail_regle`, migr. 178/179/196/198) fait DÉJÀ tout le
   travail : la date (déclencheur « fin de session » + décalage « 6 mois, après »), l'anti-doublon
   (`mail_regle_envoi`), le garde-fou « ne pas arroser le passé » (`depuis`), le ciblage ET la
   composition du mail. On replie donc la fonction là où elle vit déjà : une règle d'envoi
   programmé peut JOINDRE un QCM. (La 219 est abandonnée ; si elle avait été jouée, ses colonnes
   `quiz.froid_*` deviennent inutilisées — son revert les retire.)

   CE QUE FAIT CETTE MIGRATION. Une colonne `quiz_id` (NULLABLE) sur `mail_regle`, FK vers
   `quiz(id)`. Quand une règle qui porte un `quiz_id` se déclenche pour un dossier, le passage
   MATÉRIALISE ce QCM dans l'espace du stagiaire (le même `generated_document` que pendant le
   stage) et le mail porte le jeton {Lien QCM} — un lien signé, sans connexion, qui ouvre le
   questionnaire. Ça vaut pour N'IMPORTE QUELLE règle, pas seulement « à froid » (ex. un QCM de
   positionnement « 3 jours avant le début »). NULL = la règle n'envoie pas de QCM, comme toutes
   les règles d'avant.

   FK ON DELETE SET NULL : supprimer un QCM ne doit pas effacer la règle qui le citait — elle
   survit, sans QCM joint. `DROP FOREIGN KEY IF EXISTS` AVANT l'`ADD` pour que la migration soit
   rejouable (un `ADD CONSTRAINT` n'est pas idempotent).

   LE CODE MARCHE AVANT ET APRÈS : sans la colonne, choisir un QCM dans une règle répond 503
   (sonde `colonneExiste`), et le passage ignore le QCM — les règles partent comme avant. */

ALTER TABLE mail_regle DROP FOREIGN KEY IF EXISTS fk_mail_regle_quiz;
ALTER TABLE mail_regle ADD COLUMN IF NOT EXISTS quiz_id uuid DEFAULT NULL;
ALTER TABLE mail_regle ADD CONSTRAINT fk_mail_regle_quiz
    FOREIGN KEY (quiz_id) REFERENCES quiz (id) ON DELETE SET NULL;
