import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, test } from "node:test";

import { empreinte, normaliser, verifier } from "../src/index.js";

// Vrai format Hyperplanning, partagé avec les tests Python.
const ICS = readFileSync(new URL("../../tests/fixtures/hyperplanning_sample.ics", import.meta.url), "utf8");

/** Même EDT, mais tel qu'Hyperplanning pourrait le renvoyer à un autre moment. */
function retelecharge(ics) {
  const blocs = ics.split(/(?=BEGIN:VEVENT)/);
  const entete = blocs.shift();
  const cours = blocs.map((b) => b.replace(/END:VCALENDAR\s*$/, "")).reverse(); // autre ordre
  return (
    entete.replace("le 04 oct. 2026", "le 28 nov. 2026") +
    cours.join("") +
    "END:VCALENDAR\n"
  )
    .replace(/DTSTAMP:\d{8}T\d{6}Z/g, "DTSTAMP:20261128T190200Z")
    .replace(/LAST-MODIFIED:\d{8}T\d{6}Z/g, "LAST-MODIFIED:20261128T190000Z")
    .replace(/\r?\n/g, "\r\n"); // fins de ligne Windows
}

describe("empreinte de l'EDT", () => {
  test("ignore horodatages, en-tête, ordre des cours et fins de ligne", async () => {
    const a = await empreinte(ICS);
    const b = await empreinte(retelecharge(ICS));
    assert.equal(a.nbCours, 4);
    assert.equal(a.hash, b.hash);
  });

  test("ignore la façon dont les lignes longues sont repliées", async () => {
    const deplie = ICS.replace(/\r?\n[ \t]/g, "");
    const replie = deplie.replace(/^(SUMMARY[^\n]{30})/gm, "$1\n ");
    assert.equal((await empreinte(replie)).hash, (await empreinte(ICS)).hash);
  });

  test("détecte un changement de salle", async () => {
    const modifie = ICS.replace("LOCATION;LANGUAGE=fr:Salle i4", "LOCATION;LANGUAGE=fr:Salle i5");
    assert.notEqual((await empreinte(modifie)).hash, (await empreinte(ICS)).hash);
  });

  test("détecte un cours déplacé", async () => {
    const modifie = ICS.replace("DTSTART:20261005T120000Z", "DTSTART:20261006T120000Z");
    assert.notEqual((await empreinte(modifie)).hash, (await empreinte(ICS)).hash);
  });

  test("détecte un cours supprimé", async () => {
    const blocs = ICS.split(/(?=BEGIN:VEVENT)/);
    blocs.splice(2, 1);
    const { nbCours, hash } = await empreinte(blocs.join(""));
    assert.equal(nbCours, 3);
    assert.notEqual(hash, (await empreinte(ICS)).hash);
  });

  test("calendrier sans cours = erreur (pas une vraie référence)", async () => {
    await assert.rejects(empreinte("BEGIN:VCALENDAR\nEND:VCALENDAR\n"), /calendrier vide/);
    assert.equal(normaliser("rien").nbCours, 0);
  });
});

// ---------------------------------------------------------------------------

class FauxKV {
  constructor() {
    this.data = new Map();
    this.ecritures = 0;
  }
  async get(cle, type) {
    const v = this.data.get(cle);
    return v === undefined ? null : type === "json" ? JSON.parse(v) : v;
  }
  async put(cle, valeur) {
    this.ecritures++;
    this.data.set(cle, valeur);
  }
}

describe("un passage de la sentinelle", () => {
  let env, appels, edt, reponseGithub, fetchOriginal;

  beforeEach(() => {
    edt = ICS;
    reponseGithub = 204;
    appels = [];
    env = {
      SENTINELLE: new FauxKV(),
      ICS_URL: "https://edt.example/ical.ics",
      GH_DISPATCH_TOKEN: "github_pat_test",
      REPO: "Pix3lar/edt-tracker",
      WORKFLOW: "edt.yml",
      BRANCH: "main",
      DISCORD_BOT_TOKEN: "bot",
      DISCORD_USER_ID: "42",
    };
    fetchOriginal = globalThis.fetch;
    globalThis.fetch = async (url, init = {}) => {
      appels.push({ url: String(url), init });
      const u = String(url);
      if (u === env.ICS_URL) return new Response(edt, { status: typeof edt === "string" ? 200 : edt });
      if (u.startsWith("https://api.github.com/")) return new Response(null, { status: reponseGithub });
      if (u.endsWith("/users/@me/channels")) return Response.json({ id: "dm1" });
      if (u.endsWith("/channels/dm1/messages")) return Response.json({ id: "m1" });
      throw new Error(`URL inattendue : ${u}`);
    };
  });
  afterEach(() => {
    globalThis.fetch = fetchOriginal;
  });

  const lancements = () => appels.filter((a) => a.url.includes("/dispatches"));
  const dms = () => appels.filter((a) => a.url.endsWith("/messages")).map((a) => JSON.parse(a.init.body).content);

  test("premier passage : référence enregistrée, rien de lancé", async () => {
    assert.equal(await verifier(env), "reference");
    assert.equal(lancements().length, 0);
    assert.equal(env.SENTINELLE.ecritures, 1);
  });

  test("EDT identique (re-téléchargé) : ni lancement ni écriture", async () => {
    await verifier(env);
    edt = retelecharge(ICS);
    assert.equal(await verifier(env), "inchange");
    assert.equal(lancements().length, 0);
    assert.equal(env.SENTINELLE.ecritures, 1);
  });

  test("EDT modifié : lance edt.yml en mode run, puis se calme", async () => {
    await verifier(env);
    edt = ICS.replace("Salle i4", "Salle i5");
    assert.equal(await verifier(env), "suivi-lance");

    const [l] = lancements();
    assert.equal(l.url, "https://api.github.com/repos/Pix3lar/edt-tracker/actions/workflows/edt.yml/dispatches");
    assert.equal(l.init.method, "POST");
    assert.equal(l.init.headers.Authorization, "Bearer github_pat_test");
    assert.ok(l.init.headers["User-Agent"]);
    assert.deepEqual(JSON.parse(l.init.body), { ref: "main", inputs: { mode: "run" } });

    assert.equal(await verifier(env), "inchange");
    assert.equal(lancements().length, 1);
    assert.equal(dms().length, 0);
  });

  test("GitHub refuse : on réessaie à chaque passage, un seul DM, puis plus d'écritures", async () => {
    await verifier(env);
    edt = ICS.replace("Salle i4", "Salle i5");
    reponseGithub = 401;

    for (let i = 0; i < 2; i++) assert.equal(await verifier(env), "echec-lancement");
    assert.equal(dms().length, 0);

    assert.equal(await verifier(env), "echec-lancement"); // 3e échec → alerte
    assert.equal(dms().length, 1);
    assert.match(dms()[0], /jeton GitHub invalide ou expiré/);
    assert.match(dms()[0], /GH_DISPATCH_TOKEN/);

    const ecritures = env.SENTINELLE.ecritures;
    for (let i = 0; i < 5; i++) await verifier(env);
    assert.equal(dms().length, 1, "pas de spam");
    assert.equal(env.SENTINELLE.ecritures, ecritures, "plus d'écriture KV après l'alerte");
    assert.equal(lancements().length, 8, "toujours réessayé");

    reponseGithub = 204; // jeton réparé
    assert.equal(await verifier(env), "suivi-lance");
    assert.equal(dms().length, 2);
    assert.match(dms()[1], /refonctionne/);
    assert.deepEqual(
      { echecs: 0, alerte: undefined },
      (({ echecs, alerte }) => ({ echecs, alerte }))(await env.SENTINELLE.get("etat", "json")),
    );
  });

  test("sans secrets Discord : l'alerte est sautée sans planter", async () => {
    delete env.DISCORD_BOT_TOKEN;
    await verifier(env);
    edt = ICS.replace("Salle i4", "Salle i5");
    reponseGithub = 403;
    for (let i = 0; i < 6; i++) assert.equal(await verifier(env), "echec-lancement");
    assert.equal(dms().length, 0);
    assert.equal(env.SENTINELLE.ecritures, 4); // référence + 3 échecs, puis plus rien
  });

  test("site de la fac en panne : aucune écriture, aucun lancement", async () => {
    await verifier(env);
    const coupe = ICS.slice(0, ICS.length / 2); // téléchargement interrompu
    for (const panne of [503, "<html>Maintenance</html>", "BEGIN:VCALENDAR\nEND:VCALENDAR\n", coupe]) {
      edt = panne;
      assert.equal(await verifier(env), "edt-injoignable");
    }
    assert.equal(lancements().length, 0);
    assert.equal(env.SENTINELLE.ecritures, 1);
  });

  test("secrets manquants : ne fait rien", async () => {
    delete env.GH_DISPATCH_TOKEN;
    assert.equal(await verifier(env), "configuration");
    assert.equal(appels.length, 0);
  });
});
