/* 220_revert_mail_regle_quiz.sql — retire le QCM joint des règles d'envoi programmé.

   Les règles et leur mémoire d'envois (`mail_regle_envoi`) ne sont PAS touchées ; seul le
   rattachement d'une règle à un QCM est perdu (les règles repartent sans QCM joint, comme avant la
   220). Les QCM DÉJÀ matérialisés dans les espaces des stagiaires (`generated_document`) RESTENT —
   ils vivent dans leur propre table, indépendamment de la règle qui les a poussés. */

ALTER TABLE mail_regle DROP FOREIGN KEY IF EXISTS fk_mail_regle_quiz;
ALTER TABLE mail_regle DROP COLUMN IF EXISTS quiz_id;
