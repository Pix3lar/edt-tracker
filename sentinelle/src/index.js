/**
 * Sentinelle de l'emploi du temps — Cloudflare Worker lancé par un cron (toutes les 2 min).
 *
 * À chaque passage : télécharge l'ICS Hyperplanning, calcule une empreinte de son contenu
 * utile et, si elle a changé depuis le passage précédent, lance le workflow « Suivi EDT »
 * (edt.yml) sur GitHub. C'est toujours le programme Python qui analyse les changements et
 * envoie les notifications : la sentinelle ne fait que le réveiller au bon moment.
 *
 * Mémoire (KV, une seule clé) : { hash, depuis, echecs, alerte }.
 * Elle n'est réécrite que lorsqu'il se passe quelque chose, pour rester très loin de la
 * limite gratuite de 1 000 écritures par jour.
 */

const CLE_ETAT = "etat";
const ALERTE_APRES = 3; // DM après 3 déclenchements GitHub ratés de suite (≈ 6 min)
const USER_AGENT_ICS = "edt-bot/1.0 (sentinelle)";

// Lignes qui changent à chaque téléchargement sans que l'EDT change.
const LIGNES_VOLATILES = /^(?:DTSTAMP|LAST-MODIFIED)[:;].*\n/gim;

// ---------------------------------------------------------------------------
// Empreinte de l'EDT
//
// Le plan gratuit de Cloudflare n'accorde que 10 ms de CPU par passage : tout est fait en
// quelques opérations sur le texte entier (≈ 2 ms pour une année complète de cours).

/**
 * Forme canonique du calendrier : seulement les cours (VEVENT), sans les horodatages,
 * triés. L'en-tête (« généré par HP le … ») est ignoré.
 */
export function normaliser(ics) {
  const texte = ics
    .replace(/\r?\n[ \t]|\r/g, "") // dé-pliage des lignes longues (RFC 5545) + fins de ligne Windows
    .replace(LIGNES_VOLATILES, "");
  const cours = [];
  for (const bloc of texte.split("\nBEGIN:VEVENT\n").slice(1)) {
    const fin = bloc.indexOf("\nEND:VEVENT");
    if (fin >= 0) cours.push(bloc.slice(0, fin));
  }
  cours.sort();
  return { texte: cours.join("\n\n"), nbCours: cours.length };
}

export async function empreinte(ics) {
  const { texte, nbCours } = normaliser(ics);
  if (nbCours === 0) throw new Error("calendrier vide");
  const octets = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(texte));
  const hash = [...new Uint8Array(octets)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return { hash, nbCours };
}

// ---------------------------------------------------------------------------
// Appels réseau

async function telechargerIcs(url) {
  const r = await fetch(url, {
    headers: { "User-Agent": USER_AGENT_ICS },
    cache: "no-store",
    signal: AbortSignal.timeout(25_000),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const texte = await r.text();
  if (!texte.includes("BEGIN:VCALENDAR")) throw new Error("réponse qui n'est pas un calendrier ICS");
  if (!texte.includes("END:VCALENDAR")) throw new Error("calendrier incomplet");
  return texte;
}

const RAISONS_GITHUB = {
  401: "jeton GitHub invalide ou expiré",
  403: "jeton GitHub sans la permission « Actions : Read and write »",
  404: "dépôt ou workflow introuvable avec ce jeton (accès au dépôt edt-tracker ?)",
  422: "GitHub refuse de lancer le workflow (désactivé ? mauvaise branche ?)",
};

/** Lance edt.yml en mode run. Renvoie null si c'est bon, sinon la raison de l'échec. */
async function lancerSuivi(env) {
  const api = env.GITHUB_API || "https://api.github.com";
  const workflow = env.WORKFLOW || "edt.yml";
  let r;
  try {
    r = await fetch(`${api}/repos/${env.REPO}/actions/workflows/${workflow}/dispatches`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.GH_DISPATCH_TOKEN}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "Content-Type": "application/json",
        "User-Agent": "edt-sentinelle",
      },
      body: JSON.stringify({ ref: env.BRANCH || "main", inputs: { mode: "run" } }),
      signal: AbortSignal.timeout(20_000),
    });
  } catch (e) {
    return `GitHub injoignable (${e.name})`;
  }
  if (r.ok) return null;
  return RAISONS_GITHUB[r.status] || `GitHub a répondu HTTP ${r.status}`;
}

/** DM Discord (facultatif : seulement si les secrets Discord sont configurés). */
async function envoyerDm(env, texte) {
  if (!env.DISCORD_BOT_TOKEN || !env.DISCORD_USER_ID) return false;
  const api = env.DISCORD_API || "https://discord.com/api/v10";
  const headers = {
    Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
    "Content-Type": "application/json",
    "User-Agent": "DiscordBot (https://github.com, 1.0) edt-sentinelle",
  };
  try {
    const canal = await fetch(`${api}/users/@me/channels`, {
      method: "POST",
      headers,
      body: JSON.stringify({ recipient_id: String(env.DISCORD_USER_ID) }),
    });
    if (!canal.ok) throw new Error(`HTTP ${canal.status}`);
    const { id } = await canal.json();
    const r = await fetch(`${api}/channels/${id}/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ content: texte }),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return true;
  } catch (e) {
    console.log(`DM Discord impossible (${e.message})`);
    return false;
  }
}

// ---------------------------------------------------------------------------
// Un passage

/** Renvoie ce qui s'est passé (utile pour les tests et les logs Cloudflare). */
export async function verifier(env, maintenant = new Date()) {
  const manquants = ["ICS_URL", "GH_DISPATCH_TOKEN", "REPO"].filter((k) => !env[k]);
  if (manquants.length) {
    console.log(`Configuration incomplète : ${manquants.join(", ")} manquant(s)`);
    return "configuration";
  }

  const etat = (await env.SENTINELLE.get(CLE_ETAT, "json")) || {};
  const sauver = (nouvel) => env.SENTINELLE.put(CLE_ETAT, JSON.stringify(nouvel));

  // 1. Télécharger l'EDT. En cas de souci, on ne touche à rien : nouvel essai dans 2 min
  //    (et le suivi Python, qui tourne toutes les 2 h, gère lui-même les pannes de la fac).
  let fp;
  try {
    fp = await empreinte(await telechargerIcs(env.ICS_URL));
  } catch (e) {
    console.log(`EDT injoignable (${e.message}) — nouvel essai au prochain passage`);
    return "edt-injoignable";
  }

  // 2. Tout premier passage : on retient l'empreinte, sans rien lancer.
  if (!etat.hash) {
    await sauver({ hash: fp.hash, depuis: maintenant.toISOString(), echecs: 0 });
    console.log(`Première empreinte enregistrée (${fp.nbCours} cours)`);
    return "reference";
  }

  if (etat.hash === fp.hash) {
    console.log(`Pas de changement (${fp.nbCours} cours)`);
    return "inchange";
  }

  // 3. L'EDT a changé → on réveille le suivi sur GitHub.
  const erreur = await lancerSuivi(env);
  if (!erreur) {
    if (etat.alerte) {
      await envoyerDm(env, "✅ La sentinelle temps réel de l'emploi du temps refonctionne.");
    }
    await sauver({ hash: fp.hash, depuis: maintenant.toISOString(), echecs: 0 });
    console.log(`EDT modifié (${fp.nbCours} cours) → suivi lancé sur GitHub`);
    return "suivi-lance";
  }

  // 4. Échec : l'empreinte n'est PAS mise à jour, donc on réessaie au prochain passage.
  const echecs = (etat.echecs || 0) + 1;
  console.log(
    `EDT modifié mais lancement impossible : ${erreur} ` +
      (etat.alerte ? "(DM d'alerte déjà envoyé)" : `(échec n°${echecs})`),
  );
  if (!etat.alerte) {
    // On n'écrit dans KV que jusqu'à l'alerte, pour ne pas gaspiller d'écritures.
    let alerte = false;
    if (echecs >= ALERTE_APRES) {
      await envoyerDm(
        env,
        `⚠️ La sentinelle temps réel n'arrive plus à lancer le suivi de l'emploi du temps : ${erreur}.\n` +
          "Le suivi classique (toutes les 2 h) continue, mais sans temps réel.\n" +
          "Pour réparer : crée un nouveau jeton GitHub, mets-le dans le secret `GH_DISPATCH_TOKEN`, " +
          "puis relance **Actions → Sentinelle (temps réel) → Run workflow**.",
      );
      alerte = true;
    }
    await sauver({ ...etat, echecs, alerte });
  }
  return "echec-lancement";
}

export default {
  async scheduled(_controller, env, _ctx) {
    try {
      await verifier(env);
    } catch (e) {
      console.log(`Erreur inattendue : ${e.name}: ${e.message}`);
      throw e; // visible comme « exception » dans les logs Cloudflare
    }
  },
};
