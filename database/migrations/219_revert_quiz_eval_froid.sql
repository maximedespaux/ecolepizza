/*
  Revert de la 219 : retire les cinq colonnes d'évaluation à froid de `quiz`. Les réglages saisis
  (décalage, unité, objet et corps de l'e-mail, date d'activation) sont perdus et l'éval à froid cesse
  de partir. Les QCM DÉJÀ matérialisés dans l'espace des stagiaires et leurs réponses ne sont PAS
  touchés (ce sont des `generated_document` / `quiz_response` ordinaires). Sans autre effet. Rejouable
  (IF EXISTS).
*/
ALTER TABLE quiz DROP COLUMN IF EXISTS froid_decalage;
ALTER TABLE quiz DROP COLUMN IF EXISTS froid_unite;
ALTER TABLE quiz DROP COLUMN IF EXISTS froid_objet;
ALTER TABLE quiz DROP COLUMN IF EXISTS froid_corps;
ALTER TABLE quiz DROP COLUMN IF EXISTS froid_depuis;
