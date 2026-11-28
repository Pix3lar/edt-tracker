# 🛰️ Sentinelle (temps réel)

Le suivi classique ne passe que toutes les 2 h. La sentinelle, elle, regarde ton emploi du temps **toutes les 2 minutes** (de 5h à 22h, heure de Martinique) et lance le suivi **dès qu'il change**. En général, tu reçois le DM **1 à 3 min** après la modification sur Hyperplanning.

- Elle tourne gratuitement sur **Cloudflare Workers** (cron). À chaque passage, elle télécharge l'ICS et calcule une empreinte qui ignore ce qui bouge à chaque téléchargement : horodatages, « généré le … », ordre des cours.
- Si l'empreinte change, elle lance **Actions → Suivi EDT** en mode `run`. C'est toujours le programme Python qui compare, classe A/B/C/D et envoie DM, PDF et logs, comme avant.
- Le suivi toutes les 2 h continue en parallèle : c'est le filet de sécurité.

## Mise en place (≈ 10 min, une seule fois, faisable depuis le téléphone)

1. **Compte Cloudflare** : crée un compte gratuit sur <https://dash.cloudflare.com/sign-up>, ouvre une fois **Workers & Pages** (Cloudflare te fait choisir ton sous-domaine), puis copie l'**Account ID** affiché sur cette page.
2. **Jeton Cloudflare** : **Mon profil → Jetons d'API → Créer un jeton** → modèle **« Modifier les Workers Cloudflare »** (*Edit Cloudflare Workers*) → choisis ton compte → **Créer** → copie le jeton.
3. **Jeton GitHub** (il permet à la sentinelle de lancer le suivi) : sur github.com, **photo de profil → Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token** :
   - *Token name* : `edt-sentinelle`
   - *Expiration* : la durée la plus longue proposée (note la date quelque part)
   - *Repository access* : **Only select repositories** → `edt-tracker`
   - *Permissions* → **Repository permissions → Actions : Read and write** (*Metadata : Read-only* s'ajoute tout seul)
   - **Generate token** → copie le jeton (`github_pat_…`).
4. Dans le dépôt : **Settings → Secrets and variables → Actions → New repository secret** :

   | Nom | Valeur |
   |---|---|
   | `CLOUDFLARE_API_TOKEN` | le jeton de l'étape 2 |
   | `CLOUDFLARE_ACCOUNT_ID` | l'ID de l'étape 1 |
   | `GH_DISPATCH_TOKEN` | le jeton de l'étape 3 |

   Les secrets `ICS_URL`, `DISCORD_BOT_TOKEN` et `DISCORD_USER_ID` du suivi sont réutilisés.
5. Onglet **Actions → Sentinelle (temps réel) → Run workflow**. Tout doit finir en vert ✅. Le workflow teste ton jeton en lançant une fois **Suivi EDT** : tu dois voir cette exécution apparaître, puis une ligne dans ton salon de logs.

C'est tout. Au premier passage, la sentinelle enregistre l'EDT actuel comme référence. Ensuite, chaque modification du dossier `sentinelle/` poussée sur `main` est redéployée automatiquement.

## Au quotidien

- **Un cours change** → DM 1 à 3 min plus tard (au plus 2 min avant que la sentinelle le voie, puis environ 1 min pour GitHub). Si le secrétariat fait plusieurs modifs à quelques minutes d'écart, tu peux recevoir plusieurs DM.
- **La nuit (22h → 5h)**, la sentinelle dort. Un changement fait la nuit est vu au premier passage de 5h.
- **Jeton GitHub expiré** → après 3 lancements ratés de suite (≈ 6 min), tu reçois un DM « ⚠️ La sentinelle… ». Recrée un jeton (étape 3), remplace le secret `GH_DISPATCH_TOKEN`, puis relance **Sentinelle (temps réel)**. Un DM ✅ confirme que c'est réparé. En attendant, le suivi toutes les 2 h continue.
- **Site de l'université en panne** → la sentinelle attend sans rien dire et réessaie 2 min plus tard. Les alertes de panne restent gérées par le suivi classique.
- **Nouveau lien ICS** (nouvelle année…) → change le secret `ICS_URL`, puis relance aussi **Sentinelle (temps réel)** : la sentinelle garde sa propre copie du lien chez Cloudflare.
- **Voir ce qu'elle fait** → Cloudflare : **Workers & Pages → edt-sentinelle → Logs**. Il y a une ligne par passage (« Pas de changement (N cours) », « EDT modifié → suivi lancé sur GitHub »…).
- **Changer les horaires** → ligne `crons` de `sentinelle/wrangler.toml` (en heure UTC). Pour 24h/24 : `"*/2 * * * *"`. Pour la mettre en pause : `crons = []`.

Tout reste dans le plan gratuit de Cloudflare. Ça fait au plus ≈ 500 passages par jour, et la mémoire n'est réécrite que quand l'EDT change. Chaque passage consomme ≈ 2 ms de calcul pour une année complète de cours, sur les 10 ms autorisées.

| Fichier | Rôle |
|---|---|
| `sentinelle/src/index.js` | la sentinelle : téléchargement, empreinte, lancement du suivi, alerte |
| `sentinelle/wrangler.toml` | configuration Cloudflare (horaires du cron) |
| `sentinelle/test/` | tests : `cd sentinelle && npm install && npm test` (Node 22) |
| `.github/workflows/sentinelle.yml` | tests + déploiement automatique |
