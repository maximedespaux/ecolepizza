/*
  Revert de la 218 : retire l'objectif de coût matière par fiche.

  Les objectifs saisis fiche par fiche sont perdus. `margin_pct` n'ayant jamais été touché par la
  218, le prix conseillé peut repartir sur l'ancien calcul « marge sur coût » si l'on redéploie
  l'ancien code. Sans risque à rejouer (DROP COLUMN IF EXISTS).
*/

ALTER TABLE recipe DROP COLUMN IF EXISTS target_pct;
