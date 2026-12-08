/* Gemeinsame Kartenfunktionen für Alarmmonitor (/waip) und Dashboard (/dbrd):
   Zielmarker (Einsatzort) und OSRM-Routen der alarmierten Wachen. */

/* ########################### */
/* ####### Zielmarker ######## */
/* ########################### */

// Größe des Zielmarkers in CSS-Pixeln (auf 4K-Monitoren doppelt so groß)
function ziel_icon_groesse(gross) {
  return gross ? [68, 92] : [34, 46];
}

// Zielmarker: rote Stecknadel mit weißem Rand, schwarzer Kontur und weißem Punkt. Die doppelte
// Kontur (schwarz außen, weiß innen) hebt sich von jedem Untergrund ab, auch von roten/orangen Routen
// und Straßen. Bewusst ohne Schatten-Filter und Animation (schwache Hardware).
function ziel_icon(gross) {
  const g = ziel_icon_groesse(gross);
  const nadel = "M17 43C17 43 4 28 4 16.5a13 13 0 0 1 26 0C30 28 17 43 17 43z";
  return L.divIcon({
    className: "ziel-marker" + (gross ? " ziel-marker-gross" : ""),
    html:
      '<svg viewBox="0 0 34 46" width="' + g[0] + '" height="' + g[1] + '" aria-hidden="true">' +
      '<path d="' + nadel + '" fill="#111" stroke="#111" stroke-width="5" stroke-linejoin="round"/>' +
      '<path d="' + nadel + '" fill="#dc3545" stroke="#fff" stroke-width="2.5" stroke-linejoin="round"/>' +
      "</svg>" +
      '<i class="bi bi-circle-fill"></i>',
    iconSize: g,
    iconAnchor: [g[0] / 2, g[1]],
    popupAnchor: [0, -g[1]],
  });
}

/* ########################### */
/* ######## OSRM Routen ###### */
/* ########################### */

// Abstand (px) benachbarter Routen auf gemeinsam befahrenen Abschnitten. Bei vielen Routen auf
// derselben Straße wird der Abstand kleiner, damit das Bündel höchstens ROUTEN_BUENDEL_MAX breit wird.
const ROUTEN_ABSTAND = 5;
const ROUTEN_BUENDEL_MAX = 20;

// Maßstab für Linienbreiten, Wachen-Punkte und Abstände in CSS-Pixeln. Der Alarmmonitor setzt auf 4K
// ohne Skalierung (Kiosk, 3840×2160 CSS-Pixel) 2, damit Routen und Punkte wie in Full-HD wirken
// (der Zielmarker wird dort ebenfalls verdoppelt, siehe ziel_icon_groesse). Dashboard: immer 1.
let karteSkala = 1;
function karte_skala_setzen(faktor) {
  karteSkala = faktor > 0 ? faktor : 1;
}

// Versatzfaktoren je Route (Cache, wird nur bei neuen Routendaten berechnet)
const _routenVersatz = new WeakMap();

// Ermittelt für jede Route den seitlichen Versatz (px) je Stützpunkt. Versetzt wird NUR dort, wo
// mehrere Routen dieselbe Straße befahren (OSRM liefert dort identische Knoten). Fährt eine Route
// allein, bleibt sie genau auf der Straße. Reihenfolge im Bündel nach Wachennummer, damit sie
// zwischen Neuzeichnungen stabil bleibt.
function routen_versatz_berechnen(routes) {
  const mitGeo = routes
    .filter(function (r) { return r.geometry && r.geometry.coordinates && r.geometry.coordinates.length >= 2; })
    .slice()
    .sort(function (a, b) { return String(a.nr_wache).localeCompare(String(b.nr_wache)); });
  const key = function (c) { return c[0].toFixed(5) + "," + c[1].toFixed(5); };

  // Abschnitt (richtungsunabhängig) -> Indizes der Routen, die ihn befahren
  const abschnitte = new Map();
  const segmente = mitGeo.map(function (route, ri) {
    const co = route.geometry.coordinates;
    const seg = [];
    for (let i = 0; i < co.length - 1; i++) {
      const a = key(co[i]), b = key(co[i + 1]);
      if (a === b) { seg.push(null); continue; }
      const vorwaerts = a < b;
      const k = vorwaerts ? a + "|" + b : b + "|" + a;
      let liste = abschnitte.get(k);
      if (!liste) abschnitte.set(k, (liste = []));
      if (liste.indexOf(ri) < 0) liste.push(ri);
      seg.push({ k: k, vorwaerts: vorwaerts });
    }
    return seg;
  });

  mitGeo.forEach(function (route, ri) {
    // Versatz je Abschnitt: Rang im Bündel, zur Straßenmitte zentriert. Bei Gegenrichtung
    // Vorzeichen tauschen, damit die Route auf derselben Seite des Bündels bleibt.
    const segPx = segmente[ri].map(function (s) {
      if (!s) return 0;
      const liste = abschnitte.get(s.k);
      const n = liste.length;
      if (n < 2) return 0;
      const schritt = Math.min(ROUTEN_ABSTAND, ROUTEN_BUENDEL_MAX / (n - 1));
      const px = (liste.indexOf(ri) - (n - 1) / 2) * schritt;
      return s.vorwaerts ? px : -px;
    });
    // Leere Abschnitte (doppelte Punkte) übernehmen den Versatz des Vorgängers
    for (let i = 1; i < segPx.length; i++) if (segmente[ri][i] === null) segPx[i] = segPx[i - 1];
    // Je Stützpunkt den betragsmäßig größeren Versatz der angrenzenden Abschnitte nehmen: So bleibt
    // ein gemeinsamer Abschnitt auf ganzer Länge parallel, der Übergang liegt im Einzelabschnitt.
    const n = segPx.length + 1;
    const punktPx = new Array(n);
    for (let i = 0; i < n; i++) {
      const vor = i > 0 ? segPx[i - 1] : segPx[0];
      const nach = i < n - 1 ? segPx[i] : segPx[n - 2];
      punktPx[i] = Math.abs(vor) >= Math.abs(nach) ? vor : nach;
    }
    _routenVersatz.set(route, punktPx);
  });
}

function routen_versatz(route, routes) {
  if (!_routenVersatz.has(route)) routen_versatz_berechnen(routes);
  return _routenVersatz.get(route) || null;
}

// Größter Versatz (px) aller Routen, z.B. als Rand beim Einpassen der Karte
function routen_versatz_max(routes) {
  let max = 0;
  (routes || []).forEach(function (r) {
    if (!r.geometry) return;
    const v = routen_versatz(r, routes);
    if (v) v.forEach(function (px) { if (Math.abs(px) > max) max = Math.abs(px); });
  });
  return max * karteSkala;
}

// Versetzt eine Latlng-Liste je Stützpunkt um versatzPx[i] Pixel senkrecht zur Linie. Wird bei jedem
// Redraw mit dem aktuellen Zoom neu berechnet, damit der Versatz auf jeder Zoomstufe gleich breit wirkt
// (Prinzip von Leaflet.PolylineOffset, hier ohne Zusatz-Abhängigkeit selbst umgesetzt).
function versatz_anwenden(targetMap, latlngs, versatzPx) {
  if (!versatzPx || latlngs.length < 2 || !versatzPx.some(function (v) { return v; })) return latlngs;
  const zoom = targetMap.getZoom();
  const pts = latlngs.map(function (ll) { return targetMap.project(ll, zoom); });
  const n = pts.length;
  const segPerp = [];
  for (let i = 0; i < n - 1; i++) {
    const dx = pts[i + 1].x - pts[i].x, dy = pts[i + 1].y - pts[i].y;
    const len = Math.sqrt(dx * dx + dy * dy) || 1;
    segPerp.push({ x: -dy / len, y: dx / len });
  }
  const out = [];
  for (let i = 0; i < n; i++) {
    let perp;
    if (i === 0) perp = segPerp[0];
    else if (i === n - 1) perp = segPerp[n - 2];
    else {
      const sx = segPerp[i - 1].x + segPerp[i].x, sy = segPerp[i - 1].y + segPerp[i].y;
      const slen = Math.sqrt(sx * sx + sy * sy) || 1;
      perp = { x: sx / slen, y: sy / slen };
    }
    const v = versatzPx[i] * karteSkala;
    out.push(L.point(pts[i].x + perp.x * v, pts[i].y + perp.y * v));
  }
  return out.map(function (p) { return targetMap.unproject(p, zoom); });
}

/* ######## Fahrstrecke und Fahrzeit ###### */

// Erklärung zur Fahrzeit (Tooltip im Dashboard, gleicher Wortlaut wie im Handbuch)
const ROUTE_FAHRZEIT_HINWEIS =
  "Geschätzte Fahrstrecke und Fahrzeit von der Wache zum Einsatzort (Routenberechnung, Pkw-Profil). " +
  "Ohne Ausrückzeit, Sondersignal und aktuellen Verkehr – keine Eintreffzeit.";

// "6,7 km, ca. 11 min" oder null. Der Server schickt distanz (m) und dauer (s) nur an Nutzer mit
// Berechtigung für den Einsatz, sonst fehlen beide Felder.
function route_fahrzeit_text(route) {
  if (!route || typeof route.distanz !== "number" || typeof route.dauer !== "number") return null;
  const km = (route.distanz / 1000).toFixed(1).replace(".", ",");
  const min = Math.max(1, Math.round(route.dauer / 60));
  return km + " km, ca. " + min + " min";
}

// Symbol vor Fahrstrecke/Fahrzeit: Auto von vorn mit Uhr dahinter (Uhr dort ausgespart, wo das Auto
// steht). Farbe über currentColor, Größe per CSS (.fahrzeit-symbol)
const FAHRZEIT_SYMBOL_SVG =
  '<svg class="fahrzeit-symbol" viewBox="0 0 18 16" aria-hidden="true" focusable="false">' +
  '<path d="M6.52 11.47A5 5 0 1 1 10.95 5.8" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round"/>' +
  '<path d="M6 3.5v3H3.8" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/>' +
  '<path transform="translate(2 0)" fill="currentColor" fill-rule="evenodd" d="' +
  "M8.9 7.2h4.2c.5 0 .9.3 1.1.8l.8 2.2h.1c.5 0 .9.4.9.9v2.3c0 .4-.3.7-.7.7H6.7c-.4 0-.7-.3-.7-.7v-2.3c0-.5.4-.9.9-.9H7" +
  "l.8-2.2c.2-.5.6-.8 1.1-.8Zm.2 1-.6 1.8h5l-.6-1.8Z" +
  "M7.9 11.1a.7.7 0 1 0 0 1.4.7.7 0 0 0 0-1.4Zm6.2 0a.7.7 0 1 0 0 1.4.7.7 0 0 0 0-1.4ZM9.7 11.4h2.6v.8H9.7Z" +
  "M6.6 14.1h2v1.1c0 .3-.2.5-.5.5h-1c-.3 0-.5-.2-.5-.5Zm6.8 0h2v1.1c0 .3-.2.5-.5.5h-1c-.3 0-.5-.2-.5-.5Z" +
  '"/></svg>';

function html_text(s) {
  const d = document.createElement("div");
  d.textContent = s == null ? "" : String(s);
  return d.innerHTML;
}

/* ######## Wachen-Schilder anordnen ###### */

// Richtung und Versatz eines Wachen-Schilds; bei Gleichstand gilt die Reihenfolge dieser Liste
const SCHILD_RICHTUNGEN = ["top", "bottom", "right", "left"];
function schild_versatz(richtung, k) {
  if (richtung === "bottom") return [0, 10 * k];
  if (richtung === "right") return [10 * k, 0];
  if (richtung === "left") return [-10 * k, 0];
  return [0, -10 * k];
}

// Legt jedes Wachen-Schild auf die Seite seines Punkts (oben, unten, rechts, links), auf der es am
// wenigsten andere Schilder, Wachen-Punkte und den Zielmarker verdeckt und nicht über den Kartenrand
// ragt. Gemessen wird in echten Pixeln, daher passt es in jeder Auflösung und Zoomstufe; es läuft bei
// jedem Neuzeichnen (auch nach zoomend) erneut. Nur Richtung/Versatz ändern sich, kein neues Element.
function wachen_schilder_anordnen(targetMap, punkte, k) {
  if (punkte.length < 2 && !targetMap.getContainer().querySelector(".ziel-marker")) return;
  const karte = targetMap.getContainer().getBoundingClientRect();
  if (!karte.width || !karte.height) return; // Karte (noch) nicht sichtbar, z.B. Modal geschlossen

  const flaeche = function (a, b) {
    const w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
    const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
    return w > 0 && h > 0 ? w * h : 0;
  };
  // Wachen-Punkte und Zielmarker als feste Hindernisse
  const hindernisse = punkte.map(function (p) {
    const c = targetMap.latLngToContainerPoint(p.getLatLng());
    const r = (p.options.radius || 8) + (p.options.weight || 0);
    return { punkt: p, box: { left: karte.left + c.x - r, right: karte.left + c.x + r, top: karte.top + c.y - r, bottom: karte.top + c.y + r } };
  });
  targetMap.getContainer().querySelectorAll(".ziel-marker").forEach(function (el) {
    hindernisse.push({ punkt: null, box: el.getBoundingClientRect() });
  });

  const setzen = function (tt, richtung) {
    tt.options.direction = richtung;
    tt.options.offset = schild_versatz(richtung, k);
    tt.update();
  };
  const box = function (p) {
    const el = p.getTooltip() && p.getTooltip().getElement();
    return el ? el.getBoundingClientRect() : null;
  };

  // zwei Durchläufe: im zweiten kennt jedes Schild die endgültige Lage der anderen
  for (let lauf = 0; lauf < 2; lauf++) {
    punkte.forEach(function (p) {
      const tt = p.getTooltip();
      if (!tt || !tt.getElement()) return;
      let beste = null;
      SCHILD_RICHTUNGEN.forEach(function (richtung, i) {
        setzen(tt, richtung);
        const b = box(p);
        if (!b) return;
        let kosten = i; // Vorrang oben > unten > rechts > links
        punkte.forEach(function (q) {
          if (q !== p) { const bq = box(q); if (bq) kosten += flaeche(b, bq); }
        });
        hindernisse.forEach(function (h) { if (h.punkt !== p) kosten += flaeche(b, h.box); });
        // Teile außerhalb der Karte sind abgeschnitten
        kosten += b.width * b.height - flaeche(b, karte);
        if (!beste || kosten < beste.kosten) beste = { kosten: kosten, richtung: richtung };
      });
      if (beste) setzen(tt, beste.richtung);
    });
  }
}

// Zeichnet alle Routen und Wachen-Punkte auf targetMap. Vorhandene Layer in layerArr werden vorher
// entfernt, neue dort abgelegt. Rückgabe: die Wachen-Punkte (mit Namensschild), z.B. zum Einpassen.
// optionen.fahrzeit: Fahrstrecke/Fahrzeit als zweite Zeile ins Schild (nur wenn der Server sie liefert).
function routen_zeichnen(targetMap, routes, layerArr, optionen) {
  const mitFahrzeit = !!(optionen && optionen.fahrzeit);
  layerArr.forEach(function (l) { targetMap.removeLayer(l); });
  layerArr.length = 0;
  const wachen = [];
  if (!routes || !routes.length) return wachen;

  const linien = [];
  const starts = [];
  routes.forEach(function (route) {
    const co = route.geometry && route.geometry.coordinates;
    if (co && co.length) {
      const latlngs = co.map(function (c) { return [c[1], c[0]]; });
      linien.push({ route: route, ll: versatz_anwenden(targetMap, latlngs, routen_versatz(route, routes)) });
      starts.push({ route: route, pos: latlngs[0] });
    } else if (route.coords) {
      // Keine Route vorhanden (z.B. Wache liegt im Einsatzbereich) -> nur Punkt mit Namen
      starts.push({ route: route, pos: [route.coords[0], route.coords[1]] });
    }
  });

  // Ebenenweise zeichnen (erst alle Schatten, dann alle Halos, dann alle Linien), damit Schatten und
  // Halo einer Route nicht die benachbarte Route im Bündel überdecken
  const ebene = function (opts) {
    linien.forEach(function (l) {
      const o = Object.assign({ lineCap: "round", lineJoin: "round", interactive: false }, opts);
      if (!o.color) o.color = l.route.color;
      layerArr.push(L.polyline(l.ll, o).addTo(targetMap));
    });
  };
  const k = karteSkala;
  ebene({ color: "#000000", weight: 10 * k, opacity: 0.18 });
  ebene({ color: "#ffffff", weight: 6 * k, opacity: 0.65 });
  ebene({ weight: 4 * k, opacity: 1.0 });

  // Wachen-Punkt auf der echten Wachenposition (nicht versetzt)
  starts.forEach(function (s) {
    const punkt = L.circleMarker(s.pos, {
      radius: 8 * k, color: "#ffffff", weight: 2 * k, fillColor: s.route.color, fillOpacity: 1.0,
    }).addTo(targetMap);
    if (s.route.name_wache) {
      const fahrzeit = mitFahrzeit ? route_fahrzeit_text(s.route) : null;
      const inhalt = "<div>" + html_text(s.route.name_wache) + "</div>" +
        (fahrzeit ? '<div class="route-label-fahrzeit">' + FAHRZEIT_SYMBOL_SVG + html_text(fahrzeit) + "</div>" : "");
      punkt.bindTooltip(inhalt, { permanent: true, direction: "top", offset: schild_versatz("top", k), className: "route-label" + (k > 1 ? " route-label-gross" : "") });
    }
    layerArr.push(punkt);
    wachen.push(punkt);
  });
  wachen_schilder_anordnen(targetMap, wachen.filter(function (w) { return w.getTooltip(); }), k);
  return wachen;
}
