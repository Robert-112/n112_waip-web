// Admin-Seite "Verknüpfte Wachen": virtuelle Wachen echten Wachen zuordnen (waip_replace, station_alias)
(function () {
  "use strict";

  const daten = JSON.parse(document.getElementById("alias_daten").textContent);
  const gruppen = daten.gruppen || [];
  const wachen = daten.wachen || [];
  const aktive = wachen.filter((w) => w.aktiv);

  const $ = (id) => document.getElementById(id);
  const el = {
    titel: $("aliasTitel"),
    form: $("aliasForm"),
    alterName: $("alias_alter_name"),
    name: $("alias_name"),
    nameHilfe: $("alias_name_hilfe"),
    ziel: $("alias_ziel"),
    zielAdd: $("alias_ziel_add"),
    zielHilfe: $("alias_ziel_hilfe"),
    ziele: $("alias_ziele"),
    loeschenText: $("loeschen_text"),
    loeschenName: $("loeschen_name"),
  };
  const modal = bootstrap.Modal.getOrCreateInstance($("aliasModal"));
  const loeschenModal = bootstrap.Modal.getOrCreateInstance($("loeschenModal"));

  const NAME_HILFE = el.nameHilfe.textContent;
  const ZIEL_HILFE = el.zielHilfe.textContent;

  // Hinweistext unter einem Feld setzen (klasse: null = neutral, sonst z.B. "text-warning")
  const hinweis = (feld, text, klasse) => {
    feld.className = "form-text" + (klasse ? " " + klasse : "");
    feld.textContent = text;
  };

  // Wache der Stammdaten mit genau diesem Namen (bevorzugt aktiv)
  const stammWache = (name) => wachen.filter((w) => w.name === name).sort((a, b) => b.aktiv - a.aktiv)[0] || null;

  // Prüfhinweis zum Namen der virtuellen Wache
  const namePruefen = () => {
    const name = el.name.value.trim();
    if (!name) return hinweis(el.nameHilfe, NAME_HILFE, null);
    const w = stammWache(name);
    if (w) {
      return hinweis(
        el.nameHilfe,
        `In den Wachen-Stammdaten vorhanden (Nr. ${w.nr}${w.aktiv ? "" : ", deaktiviert"}). Für Einsatzdetails muss diese Nummer in den Berechtigungen der Benutzer stehen.`,
        w.aktiv ? "text-success" : "text-warning"
      );
    }
    const aehnlich = wachen.find((x) => x.name.toLowerCase() === name.toLowerCase());
    if (aehnlich) {
      return hinweis(el.nameHilfe, `In den Stammdaten steht „${aehnlich.name}“. Die Schreibweise muss genau übereinstimmen.`, "text-danger");
    }
    hinweis(
      el.nameHilfe,
      "Nicht in den Wachen-Stammdaten. Die Anzeige funktioniert trotzdem, wenn der Name genau dem Namen in den Einsatzdaten entspricht; Einsatzdetails sehen dann nur Administratoren.",
      "text-warning"
    );
  };

  const gewaehlteNummern = () => [...el.ziele.querySelectorAll("input[name=nr]")].map((i) => i.value);

  // Wache als Auswahl-Plakette mit verstecktem Formularfeld hinzufügen
  const zielHinzufuegen = (nr, name) => {
    if (gewaehlteNummern().includes(nr)) return;
    const badge = document.createElement("span");
    badge.className = "badge text-bg-secondary fw-normal d-inline-flex align-items-center gap-1 py-2";
    const nummer = document.createElement("span");
    nummer.className = "font-monospace";
    nummer.textContent = nr;
    const text = document.createElement("span");
    text.textContent = name || "unbekannt";
    const feld = document.createElement("input");
    feld.type = "hidden";
    feld.name = "nr";
    feld.value = nr;
    const entfernen = document.createElement("button");
    entfernen.type = "button";
    entfernen.className = "btn-close btn-close-white ms-1";
    entfernen.style.fontSize = "0.6rem";
    entfernen.setAttribute("aria-label", `Wache ${nr} entfernen`);
    entfernen.addEventListener("click", () => badge.remove());
    badge.append(nummer, text, feld, entfernen);
    el.ziele.append(badge);
  };

  // Eingabe im Suchfeld einer aktiven Wache zuordnen: "619001 LDS RW Lübben", "619001" oder genauer Name
  const zielAusEingabe = () => {
    const eingabe = el.ziel.value.trim();
    if (!eingabe) return;
    const nr = (eingabe.match(/^(\d+)/) || [])[1];
    const w = nr ? aktive.find((x) => x.nr === nr) : aktive.find((x) => x.name.toLowerCase() === eingabe.toLowerCase());
    if (!w) {
      hinweis(el.zielHilfe, `Keine aktive Wache zu „${eingabe}“ gefunden. Bitte aus der Liste wählen.`, "text-danger");
      return;
    }
    const eigene = stammWache(el.name.value.trim());
    if (eigene && eigene.nr === w.nr) {
      hinweis(el.zielHilfe, "Das ist die virtuelle Wache selbst, ihre Einsätze erscheinen dort ohnehin.", "text-danger");
      return;
    }
    zielHinzufuegen(w.nr, w.name);
    el.ziel.value = "";
    hinweis(el.zielHilfe, ZIEL_HILFE, null);
    el.ziel.focus();
  };

  const oeffnen = (gruppe) => {
    el.titel.textContent = gruppe ? "Verknüpfung bearbeiten" : "Verknüpfung anlegen";
    el.alterName.value = gruppe ? gruppe.name : "";
    el.name.value = gruppe ? gruppe.name : "";
    el.ziel.value = "";
    el.ziele.replaceChildren();
    if (gruppe) gruppe.ziele.forEach((z) => zielHinzufuegen(z.nr, z.name));
    hinweis(el.zielHilfe, ZIEL_HILFE, null);
    namePruefen();
    modal.show();
  };

  document.querySelectorAll("[data-alias-neu]").forEach((b) => b.addEventListener("click", () => oeffnen(null)));
  document.querySelectorAll("[data-alias-bearbeiten]").forEach((b) =>
    b.addEventListener("click", () => oeffnen(gruppen.find((g) => g.name === b.dataset.aliasBearbeiten)))
  );
  document.querySelectorAll("[data-alias-loeschen]").forEach((b) =>
    b.addEventListener("click", () => {
      const g = gruppen.find((x) => x.name === b.dataset.aliasLoeschen);
      el.loeschenName.value = g.name;
      el.loeschenText.textContent = `Die Einsätze von „${g.name}“ erscheinen danach nicht mehr auf ${
        g.ziele.length === 1 ? "der Wache " + g.ziele[0].nr : "den Wachen " + g.ziele.map((z) => z.nr).join(", ")
      }.`;
      loeschenModal.show();
    })
  );

  el.name.addEventListener("input", namePruefen);
  el.zielAdd.addEventListener("click", zielAusEingabe);
  // Enter im Suchfeld übernimmt die Wache, statt das Formular abzuschicken; Auswahl aus der Liste direkt übernehmen
  el.ziel.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      zielAusEingabe();
    }
  });
  el.ziel.addEventListener("change", () => {
    if (/^\d+ /.test(el.ziel.value.trim())) zielAusEingabe();
  });
  el.form.addEventListener("submit", (e) => {
    // eine noch im Suchfeld stehende Wache mitnehmen
    if (el.ziel.value.trim()) zielAusEingabe();
    if (el.ziel.value.trim()) {
      // Eingabe passte zu keiner Wache: Hinweis steht schon unter dem Feld
      e.preventDefault();
      el.ziel.focus();
    } else if (gewaehlteNummern().length === 0) {
      e.preventDefault();
      hinweis(el.zielHilfe, "Bitte mindestens eine Wache hinzufügen.", "text-danger");
      el.ziel.focus();
    }
  });
})();
