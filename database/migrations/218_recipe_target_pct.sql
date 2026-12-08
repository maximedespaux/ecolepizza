/*
  LE PRIX CONSEILLÉ D'UNE FICHE TECHNIQUE — d'une « marge sur coût » à un OBJECTIF DE COÛT MATIÈRE.

  POURQUOI. La fiche affichait un prix conseillé = coût × (1 + marge%), la marge valant 70 % par
  défaut. Une pizza à 1,00 € de matière sortait donc à 1,70 € — soit un coût matière de 59 % du
  prix, une aberration pour une carte : la cible d'une pizzeria est 25 à 30 %. Le bon raisonnement
  n'est pas « j'ajoute X % au coût » mais « le coût matière doit peser une PART donnée du prix » :
  prix = coût ÷ objectif. À 30 %, une pizza à 1,00 € de matière se vend 3,33 € HT. C'est le calcul
  déjà tenu ailleurs dans l'app (src/app/ui/lib/coutMatiere.js : ratio = coût ÷ prix HT, cible
  25-30 %) et enseigné dans Notions & lexique.

  CE QUE FAIT LA COLONNE. `target_pct` porte, PAR FICHE, l'objectif de coût matière visé (en % du
  prix HT). 30 par défaut : le haut de la fourchette, donc le prix conseillé le PLUS PRUDENT — les
  fiches déjà en base reçoivent ainsi un objectif réaliste sans saut de prix brutal. L'ancienne
  colonne `margin_pct` n'est PAS touchée (elle reste, inerte) : le code ne la lit plus pour le prix,
  mais la garder évite de perdre une donnée et permet un revert sans reprise.

  AVANT / APRÈS. Le code marche dans les deux états : sans la colonne, `coutFiche` retombe sur
  l'objectif par défaut (30 %) — côté serveur `colonneOuNull` rend `NULL AS target_pct`, côté écran
  un repli ; avec la colonne, il lit la valeur par fiche. Rejouable sans risque (ADD COLUMN IF NOT
  EXISTS).
*/

ALTER TABLE recipe ADD COLUMN IF NOT EXISTS target_pct SMALLINT NOT NULL DEFAULT 30;
