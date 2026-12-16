module.exports = (db, app_cfg) => {
  // Module laden
  const crypto = require("crypto");
  const uuidv5 = (name, namespace) => {
    const nsBytes = Buffer.from(namespace.replace(/-/g, ""), "hex");
    const hash = crypto.createHash("sha1").update(nsBytes).update(Buffer.from(name, "utf8")).digest();
    hash[6] = (hash[6] & 0x0f) | 0x50;
    hash[8] = (hash[8] & 0x3f) | 0x80;
    const h = hash.slice(0, 16).toString("hex");
    return `${h.slice(0,8)}-${h.slice(8,12)}-${h.slice(12,16)}-${h.slice(16,20)}-${h.slice(20,32)}`;
  };

  // Hilfsfunktion um Datum&Zeit (29.12.23&20:06) in SQLite-Zeit umzuwandeln
  const Datetime_to_SQLiteDate = (s) => {
    if (s) {
      let d = new Date();
      let simpletime = new RegExp(/^\d{2}:\d{2}$/);
      let simpledate = new RegExp(/^\d{2}\.\d{2}\.\d{2}&\d{2}:\d{2}$/);
      if (!simpletime.test(s) && !simpledate.test(s)) {
        return null;
      }
      if (simpletime.test(s)) {
        let hour = parseInt(s.substring(0, 2), 10);
        let min = parseInt(s.substring(3, 5), 10);
        d.setHours(hour);
        d.setMinutes(min);
        let iso_date = d.toISOString();
        let sql_date = iso_date.replace(/T|Z/g, " ");
        sql_date = sql_date.trim();
        sql_date = sql_date.substring(0, 19);
        return sql_date;
      }
      if (simpledate.test(s)) {
        let day = parseInt(s.substring(0, 2), 10);
        let month = parseInt(s.substring(3, 5), 10) - 1; // Monate sind nullbasiert
        let year = parseInt(d.getFullYear().toString().substring(0, 2) + s.substring(6, 8), 10);
        let hour = parseInt(s.substring(9, 11), 10);
        let min = parseInt(s.substring(12, 14), 10);
        d.setDate(day);
        d.setMonth(month);
        d.setFullYear(year);
        d.setHours(hour);
        d.setMinutes(min);
        let iso_date = d.toISOString();
        let sql_date = iso_date.replace(/T|Z/g, " ");
        sql_date = sql_date.trim();
        sql_date = sql_date.substring(0, 19);
        return sql_date;
      } else {
        return null;
      }
    } else {
      return null;
    }
  };

  // SQL-Abfragen

  // Alarmdaten auf aktive Wachen filtern — gibt nur Eintraege zurueck, bei denen die Wache aktiv ist
  const db_alarmdaten_filter_aktiv = (alarmdaten) => {
    return new Promise((resolve, reject) => {
      try {
        const stmt = db.prepare(`
          SELECT name_wache FROM waip_wachen WHERE name_wache LIKE ? AND aktiv = 1;
        `);
        const aktiv = alarmdaten.filter((item) => stmt.get(item.wachenname) !== undefined);
        resolve(aktiv);
      } catch (error) {
        reject(new Error("Fehler beim Filtern der Alarmdaten nach aktiven Wachen. " + error));
      }
    });
  };

  // Einsatz inkl. Einsatzmitteln in Datenbank speichern
  const db_einsatz_speichern = (content) => {
    return new Promise(async (resolve, reject) => {
      try {
        // Abbrechen wenn keine UUID vorhanden ist
        if (!content.einsatzdaten.uuid) {
          throw new Error("Keine UUID überbermittelt, Einsatz wird nicht gespeichert.");
        }

        // Hilfsfunktionen: fehlende/leere Werte explizit als NULL übergeben,
        // damit COALESCE beim Update bestehende DB-Werte erhalten kann.
        const nullIfEmpty = (v) => (v === null || v === undefined || v === "" ? null : v);
        const nullIfNaN   = (v) => (Number.isNaN(v) ? null : v);
        const geometryStr = (g) => (g != null ? JSON.stringify(g) : null);

        const einsatzart    = nullIfEmpty(content.einsatzdaten.art);
        const stichwort     = nullIfEmpty(content.einsatzdaten.stichwort);
        const sondersignal  = nullIfNaN(parseInt(content.einsatzdaten.sondersignal, 10));
        const besonderheiten = nullIfEmpty(content.einsatzdaten.besonderheiten);
        const einsatzdetails = nullIfEmpty(content.einsatzdaten.einsatzdetails);
        const ort           = nullIfEmpty(content.ortsdaten.ort);
        const ortsteil      = nullIfEmpty(content.ortsdaten.ortsteil);
        const ortslage      = nullIfEmpty(content.ortsdaten.ortslage);
        const strasse       = nullIfEmpty(content.ortsdaten.strasse);
        const hausnummer    = nullIfEmpty(content.ortsdaten.hausnummer);
        const ort_sonstiges = nullIfEmpty(content.ortsdaten.ort_sonstiges);
        const objekt        = nullIfEmpty(content.ortsdaten.objekt);
        const objektteil    = nullIfEmpty(content.ortsdaten.objektteil);
        const objektnr      = nullIfEmpty(content.ortsdaten.objektnr);
        const objektart     = nullIfEmpty(content.ortsdaten.objektart);
        const wachfolge     = nullIfEmpty(content.ortsdaten.wachfolge);
        const wgs84_x       = nullIfNaN(parseFloat(content.ortsdaten.wgs84_x));
        const wgs84_y       = nullIfNaN(parseFloat(content.ortsdaten.wgs84_y));
        const geometry      = geometryStr(content.ortsdaten.geometry);
        const alarmzeit     = Datetime_to_SQLiteDate(content.einsatzdaten.alarmzeit);

        // Prüfen ob der Einsatz bereits in der DB vorhanden ist
        const existingRow = db.prepare("SELECT id FROM waip_einsaetze WHERE uuid = ?").get(content.einsatzdaten.uuid);

        let id;

        if (!existingRow) {
          // Neuer Einsatz: vollständiger INSERT
          const stmt = db.prepare(`
            INSERT INTO waip_einsaetze (
              uuid, els_einsatznummer, alarmzeit, ablaufzeit, einsatzart, stichwort, sondersignal, besonderheiten, einsatzdetails,
              ort, ortsteil, ortslage, strasse, hausnummer, ort_sonstiges, objekt, objektteil, objektnummer, objektart,
              wachenfolge, wgs84_x, wgs84_y, geometry
            ) VALUES (
              ?, ?, DATETIME(?, 'localtime'),
              DATETIME('now', '+${app_cfg.global.time_to_delete_waip} minutes', 'localtime'),
              ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
            );
          `);
          const info = stmt.run(
            content.einsatzdaten.uuid, content.einsatzdaten.einsatznummer, alarmzeit,
            einsatzart, stichwort, sondersignal, besonderheiten, einsatzdetails,
            ort, ortsteil, ortslage, strasse, hausnummer, ort_sonstiges,
            objekt, objektteil, objektnr, objektart, wachfolge,
            wgs84_x, wgs84_y, geometry
          );
          id = info.lastInsertRowid;
        } else {
          // Bestehender Einsatz: UPDATE mit COALESCE, damit reduzierte Folge-Datensätze
          // keine vollständigen Daten in der DB überschreiben können. Felder werden nur
          // aktualisiert, wenn der neue Wert nicht NULL ist; ablaufzeit wird immer neu gesetzt.
          const stmt = db.prepare(`
            UPDATE waip_einsaetze SET
              alarmzeit    = COALESCE(DATETIME(?, 'localtime'), alarmzeit),
              ablaufzeit   = DATETIME('now', '+${app_cfg.global.time_to_delete_waip} minutes', 'localtime'),
              einsatzart   = COALESCE(?, einsatzart),
              stichwort    = COALESCE(?, stichwort),
              sondersignal = COALESCE(?, sondersignal),
              besonderheiten = COALESCE(?, besonderheiten),
              einsatzdetails = COALESCE(?, einsatzdetails),
              ort          = COALESCE(?, ort),
              ortsteil     = COALESCE(?, ortsteil),
              ortslage     = COALESCE(?, ortslage),
              strasse      = COALESCE(?, strasse),
              hausnummer   = COALESCE(?, hausnummer),
              ort_sonstiges = COALESCE(?, ort_sonstiges),
              objekt       = COALESCE(?, objekt),
              objektteil   = COALESCE(?, objektteil),
              objektnummer = COALESCE(?, objektnummer),
              objektart    = COALESCE(?, objektart),
              wachenfolge  = COALESCE(?, wachenfolge),
              wgs84_x      = COALESCE(?, wgs84_x),
              wgs84_y      = COALESCE(?, wgs84_y),
              geometry     = COALESCE(?, geometry)
            WHERE uuid = ?;
          `);
          stmt.run(
            alarmzeit,
            einsatzart, stichwort, sondersignal, besonderheiten, einsatzdetails,
            ort, ortsteil, ortslage, strasse, hausnummer, ort_sonstiges,
            objekt, objektteil, objektnr, objektart, wachfolge,
            wgs84_x, wgs84_y, geometry,
            content.einsatzdaten.uuid
          );
          id = existingRow.id;
        }

        // anschließend die zugehörigen Einsatzmittel per Schliefe in DB speichern
        let itemsProcessed = 0;

        // Abschluss der Schleife definieren
        const loop_done = (waip_id) => {
          resolve(waip_id);
        };

        if (content.alarmdaten === undefined) {
          //wenn keine Alarmdaten hinterlegt sind, loop_done direkt aufrufen
          loop_done(id);
        } else {
          // jedes einzelne Einsatzmittel und jede Alarmierung zum Einsatz speichern
          content.alarmdaten.forEach((item, index, array) => {
            const stmt = db.prepare(`
              INSERT OR REPLACE INTO waip_einsatzmittel (
                id,
                em_waip_einsaetze_id,
                em_station_id,
                em_station_name,
                em_funkrufname,
                em_zeitstempel_alarmierung,
                em_zeitstempel_ausgerueckt,
                em_zeitstempel_alarmierung_iso,
                em_zeitstempel_ausgerueckt_iso
              ) VALUES (
                (SELECT ID FROM waip_einsatzmittel WHERE em_funkrufname LIKE ?),
                ?,
                (SELECT ID FROM waip_wachen WHERE name_wache LIKE ? AND aktiv = 1),
                ?,
                ?,
                DATETIME(?),
                DATETIME(?),
                ?,
                ?
              );
            `);

            stmt.run(
              item.einsatzmittel,
              id,
              item.wachenname,
              item.wachenname,
              item.einsatzmittel,
              Datetime_to_SQLiteDate(item.zeit_alarmierung),
              Datetime_to_SQLiteDate(item.zeit_ausgerueckt),
              item.zeit_alarmierung_iso || null,
              item.zeit_ausgerueckt_iso || null
            );

            // Schleife erhoehen
            itemsProcessed++;

            // Schleife beenden
            if (itemsProcessed === array.length) {
              loop_done(id);
            }
          });
        }
      } catch (error) {
        reject(new Error("Fehler beim Speichern der Einsatzgrunddaten. " + error));
      }
    });
  };

  // letzten vorhanden Einsatz zu einer Wache für einen Client/User abfragen
  const db_einsatz_for_client_ermitteln = (socket, wachen_nr) => {
    return new Promise((resolve, reject) => {
      try {
        // Einsatzmittel der Wache selbst und verknüpfter (virtueller) Wachen, die genau dieser Wache
        // zugeordnet sind (waip_replace, rp_typ 'station_alias'), wie in db_einsatz_get_for_wache
        let sql_filter = `((SELECT wa.nr_wache FROM waip_wachen wa WHERE wa.id = em.em_station_id) LIKE ${wachen_nr} || '%'
          OR em.em_station_name IN (SELECT rp_input FROM waip_replace WHERE rp_typ = 'station_alias' AND rp_output = ?)) `;
        let params = [wachen_nr.toString()];

        // wenn Wachen-ID 0 ist, dann % für SQL-Abfrage setzen
        if (parseInt(wachen_nr) == 0) {
          sql_filter = `(SELECT wa.nr_wache FROM waip_wachen wa WHERE wa.id = em.em_station_id) LIKE '%' `;
          params = [];
        }
        // wenn die Wachen-ID 1 bis 5 ist, handelt es sich um eine Leitstelle
        if (wachen_nr.toString().length === 1 && parseInt(wachen_nr) >= 1 && parseInt(wachen_nr) <= 5) {
          sql_filter = `(SELECT wa.nr_leitstelle FROM waip_wachen wa WHERE wa.id = em.em_station_id) LIKE ${wachen_nr} `;
          params = [];
        }

        // neuesten Einsatz für die gewählte Wachen-ID abfragen, in dem mindestens ein Einsatzmittel
        // dieser Wache tatsächlich alarmiert wurde (Einsatzmittel ohne Alarmierungszeit sind nur zur Info)
        const stmt1 = db.prepare(`
          SELECT
          em.em_waip_einsaetze_id AS waip_id
          FROM waip_einsatzmittel em
          WHERE
          ${sql_filter}
          AND em.em_zeitstempel_alarmierung IS NOT NULL
          AND em.em_zeitstempel_alarmierung != ''
          ORDER BY (SELECT zeitstempel FROM waip_einsaetze WHERE id = em.em_waip_einsaetze_id) DESC LIMIT 1
        `);
        const row1 = stmt1.get(...params);

        // Ob der Einsatz noch angezeigt werden darf, prüft der Aufrufer (waip.einsatz_anzeige_pruefen) mit
        // derselben Regel wie bei der Alarmierung (inkl. Alarmierungszeitpunkt der Wache bei Nachalarmierung)
        if (row1 === undefined) {
          resolve(null);
        } else {
          resolve({ id: row1.waip_id });
        }
      } catch (error) {
        reject(new Error("Fehler beim Abfragen der Einsätze für Wachen-ID " + wachen_nr + "). " + error));
      }
    });
  };

  // Überprüfung ob ein Einsatz mit dieser UUID vorhanden ist
  const db_einsatz_check_uuid = (uuid) => {
    return new Promise((resolve, reject) => {
      try {
        const stmt = db.prepare(`
          SELECT id, uuid FROM waip_einsaetze WHERE uuid LIKE ? ;
        `);
        const row = stmt.get(uuid);
        if (row === undefined) {
          resolve(null);
        } else {
          resolve(row);
        }
      } catch (error) {
        reject(new Error("Fehler beim Prüfen der UUID " + uuid + " für einen Einsatz. " + error));
      }
    });
  };

  // Prüfen ob Wachalarm bereits in dieser Form an diesen Socket gesendet wurde (Doppelalarmierung vermeiden)
  const db_einsatz_check_history = (einsatzdaten, socket) => {
    return new Promise((resolve, reject) => {
      try {
        const uuidNamespace = app_cfg.global.uuidNamespace;

        // Nur die relevanten Felder für den Vergleich behalten
        const relevantFields = {
          id: einsatzdaten.id,
          einsatzart: einsatzdaten.einsatzart,
          stichwort: einsatzdaten.stichwort,
          sondersignal: einsatzdaten.sondersignal,
          objekt: einsatzdaten.objekt,
          ort: einsatzdaten.ort,
          ortsteil: einsatzdaten.ortsteil,
          strasse: einsatzdaten.strasse,
          besonderheiten: einsatzdaten.besonderheiten,
        };

        // Einsatzmittel-Namen extrahieren (Zeiten ignorieren) und sortieren für bessere Vergleichbarkeit
        const emAlarmiertNames = (einsatzdaten.em_alarmiert || [])
          .map((e) => (e && e.name ? e.name : ""))
          .filter(Boolean)
          .sort();
        const emWeitereNames = (einsatzdaten.em_weitere || [])
          .map((e) => (e && e.name ? e.name : ""))
          .filter(Boolean)
          .sort();

        // Einsatzdaten in kurze UUID-Strings umwandeln, diese UUIDs werden dann verglichen
        let uuid_einsatzdaten = uuidv5(JSON.stringify(relevantFields), uuidNamespace);
        let uuid_em_alarmiert = uuidv5(JSON.stringify(emAlarmiertNames), uuidNamespace);
        let uuid_em_weitere = uuidv5(JSON.stringify(emWeitereNames), uuidNamespace);

        // Abfrage ob zu Socket und Waip-ID bereits History-Daten hinterlegt sind
        const stmt = db.prepare(`
          SELECT * FROM waip_history 
          WHERE waip_uuid LIKE (
            SELECT uuid FROM waip_einsaetze WHERE id = ?
          ) AND socket_id LIKE ? ;
        `);

        const row = stmt.get(einsatzdaten.id, socket.id);

        // neu speichern oder aktualisieren
        if (row === undefined) {
          // wenn keine History-Daten hinterlegt sind, diese speichern
          const stmt = db.prepare(`
            INSERT INTO waip_history (
              waip_uuid, socket_id, uuid_einsatz_grunddaten, uuid_em_alarmiert, uuid_em_weitere
            ) VALUES (
              (SELECT uuid FROM waip_einsaetze WHERE id = ?),
              ?, ?, ?, ?
            );  
          `);

          stmt.run(einsatzdaten.id, socket.id, uuid_einsatzdaten, uuid_em_alarmiert, uuid_em_weitere);

          // Check-History = false
          resolve(false);
        } else {
          // wenn History-Daten hinterlegt sind, dann prüfen ob sich etwas verändert hat
          const isDoppelalarm = uuid_einsatzdaten === row.uuid_einsatz_grunddaten && uuid_em_alarmiert === row.uuid_em_alarmiert;

          // Nur aktualisieren wenn sich etwas geändert hat
          if (!isDoppelalarm) {
            const stmt = db.prepare(`
              UPDATE waip_history SET 
                uuid_einsatz_grunddaten = ?,
                uuid_em_alarmiert = ?,
                uuid_em_weitere = ?
              WHERE 
                waip_uuid LIKE (
                  SELECT uuid FROM waip_einsaetze WHERE id = ?
                ) AND 
                socket_id LIKE ? ;
            `);
            stmt.run(uuid_einsatzdaten, uuid_em_alarmiert, uuid_em_weitere, einsatzdaten.id, socket.id);
          }

          resolve(isDoppelalarm);
        }
      } catch (error) {
        reject(new Error("Fehler beim Prüfen der Einsatz-Historie. " + error));
      }
    });
  };

  // Einsatzdaten entsprechend der WAIP-ID zusammentragen
  const db_einsatz_get_for_wache = (waip_id, wachen_nr) => {
    return new Promise((resolve, reject) => {
      try {
        // falls waip_id oder wachen_nur keine zahlen sind, Abbruch
        if (isNaN(waip_id) || isNaN(wachen_nr)) {
          throw `WAIP-ID ${waip_id} oder Wachennummer ${wachen_nr} sind keine validen Zahlen!`;
        } else {
          // TODO hier auch andere Wachennummern berücksichtigen (z.B. 521201b), siehe auch Rückmeldungen
          // wachen_nr muss 2, 4 oder 6 Zeichen lang sein
          let len = wachen_nr.toString().length;
          if (len != 1 && len != 2 && len != 4 && len != 6 && len == null) {
            throw `Wachennummer ${wachen_nr} hat keine valide Länge (1, 2, 4 oder 6)!`;
          }

          // FIXME: zentrale Abfrage zur Ausgabe der Alarmdaten wurde erneuert, asynchrone Rückgabe, Verweise und Verwendung prüfen!
          const stmt = db.prepare(`
              SELECT
                e.id,
                e.uuid,
                e.els_einsatznummer einsatznummer,
                DATETIME(e.zeitstempel) zeitstempel,
                e.einsatzart, 
                e.stichwort, 
                e.sondersignal, 
                e.objekt, 
                e.objektteil,
                e.ort, 
                e.ortsteil, 
                e.strasse, 
                e.hausnummer,
                e.einsatzdetails,
                e.besonderheiten, 
                e.wgs84_x, 
                e.wgs84_y,
                e.geometry
              FROM waip_einsaetze e
              WHERE e.id LIKE ?
              ORDER BY e.id DESC LIMIT 1;
            `);

          const einsatzdaten = stmt.get(waip_id.toString());

          if (einsatzdaten === undefined) {
            resolve(null);
          } else {
            // Einsatzmittel verknüpfter (virtueller) Wachen, die genau dieser Wache zugeordnet sind (waip_replace,
            // rp_typ 'station_alias': rp_input = Name der virtuellen Wache, rp_output = Nummer der echten Wache).
            // Sie gehören für den Monitor dieser Wache zu den eigenen Einsatzmitteln. Nur für einzelne Wachen,
            // nicht für Übersichten von Leitstelle, Kreis oder Träger.
            const alias_sql = `em_station_name IN (SELECT rp_input FROM waip_replace WHERE rp_typ = 'station_alias' AND rp_output = ?)`;
            const alias_nr = wachen_nr.toString();

            // Filter für Einsatzmittel vorbereiten
            let em_sql_filter = `AND (em_station_id IN (SELECT id FROM waip_wachen WHERE nr_wache LIKE ${wachen_nr} || '%' AND aktiv = 1) OR ${alias_sql}) `;
            let emnot_sql_filter = `AND em_station_id IN (SELECT id FROM waip_wachen WHERE nr_wache NOT LIKE ${wachen_nr} || '%' AND aktiv = 1) AND NOT ${alias_sql} `;
            let alias_params = [alias_nr];

            // wenn wachen_nr 0, dann % fuer Abfrage festlegen
            if (parseInt(wachen_nr) == 0) {
              wachen_nr = "%";
              em_sql_filter = `AND em_station_id IN (SELECT id FROM waip_wachen WHERE nr_wache LIKE '%' AND aktiv = 1) `;
              emnot_sql_filter = `AND em_station_id IN (SELECT id FROM waip_wachen WHERE nr_wache NOT LIKE '%' AND aktiv = 1) `;
              alias_params = [];
            }

            // wenn die Wachen-ID 1 bis 5 ist, handelt es sich um eine Leitstelle
            if (wachen_nr.toString().length === 1 && parseInt(wachen_nr) >= 1 && parseInt(wachen_nr) <= 5) {
              em_sql_filter = `AND em_station_id IN (SELECT id FROM waip_wachen WHERE nr_leitstelle LIKE ${wachen_nr} AND aktiv = 1) `;
              emnot_sql_filter = `AND em_station_id IN (SELECT id FROM waip_wachen WHERE nr_leitstelle NOT LIKE ${wachen_nr} AND aktiv = 1) `;
              alias_params = [];
            }

            // Abfrage der alarmierten Einsatzmittel der Wache
            const stmt1 = db.prepare(`
                SELECT
                  em_funkrufname AS 'name',
                  em_zeitstempel_alarmierung AS 'zeit',
                  em_station_name AS 'wache',
                  em_zeitstempel_alarmierung_iso AS 'zeit_alarmierung_iso',
                  em_zeitstempel_ausgerueckt_iso AS 'zeit_ausgerueckt_iso'
                FROM waip_einsatzmittel
                WHERE
                  em_waip_einsaetze_id = ?
                  ${em_sql_filter}
                ;
              `);
            // Alle Einsatzmittel der Wache abfragen
            const em_alarmiert_all = stmt1.all(waip_id.toString(), ...alias_params);
            // nur Einsatzmittel als alarmiert zuordnen, wenn eine Alarmierungszeit gesetzt ist, das es sich sonst nicht um eine Alarmierung handelt
            einsatzdaten.em_alarmiert = em_alarmiert_all.filter((e) => e.zeit !== null && e.zeit !== undefined && e.zeit !== "");

            // Abfrage der weiteren Einsatzmittel zum Einsatz
            const stmt2 = db.prepare(`
                SELECT
                  em_funkrufname AS 'name',
                  em_zeitstempel_alarmierung AS 'zeit',
                  em_station_name AS 'wache',
                  em_zeitstempel_alarmierung_iso AS 'zeit_alarmierung_iso',
                  em_zeitstempel_ausgerueckt_iso AS 'zeit_ausgerueckt_iso'
                FROM waip_einsatzmittel
                WHERE
                  em_waip_einsaetze_id = ?
                  ${emnot_sql_filter}
                ;
              `);
            // weitere Einsatzmittel den Einsatzdaten zuordnen
            const em_weitere = stmt2.all(waip_id.toString(), ...alias_params);
            // weitere Einsatzmittel inkl. der alarmierten Einsatzmittel ohne Alarmierungszeit hinzufügen
            einsatzdaten.em_weitere = em_weitere.concat(em_alarmiert_all.filter((e) => e.zeit === null || e.zeit === undefined || e.zeit === ""));

            // Einsatzdaten zurückgeben
            resolve(einsatzdaten);
          }
        }
      } catch (error) {
        reject(new Error("Fehler beim Zusammenstellen der Einsatzdaten für WAIP-ID: " + waip_id + ". " + error));
      }
    });
  };

  // Einsatzdaten über die UUID zusammentragen
  const db_einsatz_get_by_uuid = (waip_uuid) => {
    return new Promise((resolve, reject) => {
      try {
        const stmt = db.prepare(`
          SELECT 
            e.id, 
            e.uuid, 
            e.els_einsatznummer einsatznummer,
            e.zeitstempel, 
            e.einsatzart, 
            e.stichwort, 
            e.sondersignal, 
            e.objekt, 
            e.objektteil,
            e.ort, 
            e.ortsteil, 
            e.strasse, 
            e.hausnummer,
            e.einsatzdetails, 
            e.besonderheiten,
            e.wgs84_x, 
            e.wgs84_y, 
            e.geometry
          FROM waip_einsaetze e 
          WHERE e.uuid LIKE ?;
        `);
        let einsatzdaten = stmt.get(waip_uuid);

        if (einsatzdaten === undefined) {
          throw `Abfrage der Einsatzdaten für UUID ${waip_uuid} lieferte kein Ergebnis!`;
        } else {
          // Einsatzmittel zum Einsatz finden
          const stmt1 = db.prepare(`
            SELECT
              e.em_station_id, e.em_funkrufname, e.em_zeitstempel_alarmierung, e.em_station_name,
              e.em_zeitstempel_alarmierung_iso, e.em_zeitstempel_ausgerueckt_iso
            FROM waip_einsatzmittel e
            JOIN waip_wachen w ON w.id = e.em_station_id AND w.aktiv = 1
            WHERE e.em_waip_einsaetze_id = ?;
          `);
          // Einsatzmittel den Einsatzdaten hinzufügen
          einsatzdaten.einsatzmittel = stmt1.all(einsatzdaten.id);

          // Wachen zum Einsatz finden und hinzufuegen
          const stmt2 = db.prepare(`
            SELECT DISTINCT
              e.em_station_id, e.em_station_name
            FROM waip_einsatzmittel e
            JOIN waip_wachen w ON w.id = e.em_station_id AND w.aktiv = 1
            WHERE e.em_waip_einsaetze_id = ?;
          `);
          einsatzdaten.wachen = stmt2.all(einsatzdaten.id);

          // Einsatzdaten zurückgeben
          resolve(einsatzdaten);
        }
      } catch (error) {
        reject(new Error("Fehler beim ermitteln eines Einsatzes über die UUID. " + error));
      }
    });
  };

  // mit Einsatznummer die UUID eines Einsatzes finden
  const db_einsatz_get_uuid_by_enr = (einsatz_nr) => {
    return new Promise((resolve, reject) => {
      try {
        const stmt = db.prepare(`
          SELECT uuid
          FROM waip_einsaetze 
          WHERE els_einsatznummer LIKE ?;
        `);
        const row = stmt.get(einsatz_nr);
        if (row === undefined) {
          resolve(null);
        } else {
          resolve(row.uuid);
        }
      } catch (error) {
        reject(new Error("Fehler beim Abfragen der UUID eines Einsatzes mit der Einsatznummer " + einsatz_nr + error));
      }
    });
  };

  // mit ID die UUID eines Einsatzes finden
  const db_einsatz_get_uuid_by_id = (waip_id) => {
    const stmt = db.prepare(`SELECT uuid FROM waip_einsaetze WHERE id = ?;`);
    const row = stmt.get(String(waip_id));
    return row ? row.uuid : null;
  };

  // mit UUID die ID eines Einsatzes finden
  const db_einsatz_get_waipid_by_uuid = (waip_uuid) => {
    return new Promise((resolve, reject) => {
      try {
        const stmt = db.prepare(`
          SELECT id 
          FROM waip_einsaetze 
          WHERE uuid LIKE ?;
        `);
        const row = stmt.get(waip_uuid);
        if (row === undefined) {
          throw `Keinen Einsatz mit der UUID ${waip_uuid} gefunden!`;
        } else {
          resolve(row.id);
        }
      } catch (error) {
        reject(new Error("Fehler beim Abfragen der ID eines Einsatzes mit der UUID " + waip_uuid + error));
      }
    });
  };

  // alle aktivieren Einsaetze finden
  const db_einsatz_get_active = () => {
    return new Promise((resolve, reject) => {
      try {
        const stmt = db.prepare(`
          SELECT 
            we.uuid, we.einsatzart, we.stichwort, we.ort, we.ortsteil, we.geometry, we.zeitstempel,
            GROUP_CONCAT(DISTINCT wa.nr_leitstelle) l,
            GROUP_CONCAT(DISTINCT SUBSTR( wa.nr_wache, 0, 3 )) a,
            GROUP_CONCAT(DISTINCT SUBSTR( wa.nr_wache, 0, 5 )) b,
            GROUP_CONCAT(DISTINCT wa.nr_wache) c,
            -- Kennzahlen für die Kacheln der Dashboard-Übersicht, gezählt wie im Kurz-Archiv (db_einsatz_archivieren):
            -- alarmierte Einsatzmittel und Zusagen, die einer Wache zugeordnet sind
            (SELECT COUNT(DISTINCT e2.em_funkrufname || '|' || IFNULL(e2.em_station_name, ''))
              FROM waip_einsatzmittel e2
              WHERE e2.em_waip_einsaetze_id = we.id
                AND e2.em_zeitstempel_alarmierung IS NOT NULL AND e2.em_zeitstempel_alarmierung != ''
                AND e2.em_funkrufname IS NOT NULL AND e2.em_funkrufname != '') AS anzahl_einsatzmittel,
            (SELECT COUNT(*)
              FROM waip_rueckmeldungen r
              WHERE r.waip_uuid = we.uuid
                AND r.type_decision = 'accept'
                AND r.wache_id IN (SELECT id FROM waip_wachen)) AS anzahl_rueckmeldungen
          FROM waip_einsaetze we
          JOIN waip_einsatzmittel em ON em.em_waip_einsaetze_id = we.id
          JOIN waip_wachen wa ON wa.id = em.em_station_id AND wa.aktiv = 1
          GROUP BY we.id
          ORDER BY we.zeitstempel DESC, we.einsatzart, we.stichwort;
        `);
        const rows = stmt.all();
        if (rows.length === 0) {
          resolve(null);
        } else {
          resolve(rows);
        }
      } catch (error) {
        reject(new Error("Fehler beim Abfragen aller aktiven Einsätze. " + error));
      }
    });
  };

  // alle potenziellen Socket-Rooms für einen Einsatz finden
  const db_einsatz_get_waip_rooms = (waip_id) => {
    return new Promise((resolve, reject) => {
      try {
        const stmt = db.prepare(`
          -- Global
          SELECT CAST(w.nr_wache AS decimal) room FROM waip_wachen w
          WHERE w.nr_wache = 0
          UNION ALL
          -- Leitstellen
          SELECT CAST(w.nr_leitstelle AS decimal) room FROM waip_wachen w
          LEFT JOIN waip_einsatzmittel em ON em.em_station_name = w.name_wache
          WHERE em.em_waip_einsaetze_id = ? GROUP BY w.nr_leitstelle
          UNION ALL
          -- Kreise
          SELECT CAST(w.nr_kreis AS decimal) room FROM waip_wachen w
          LEFT JOIN waip_einsatzmittel em ON em.em_station_name = w.name_wache
          WHERE em.em_waip_einsaetze_id = ? GROUP BY w.nr_kreis
          UNION ALL
          -- Traeger
          SELECT CAST(w.nr_kreis || w.nr_traeger AS decimal) room FROM waip_wachen w
          LEFT JOIN waip_einsatzmittel em ON em.em_station_name = w.name_wache
          WHERE em.em_waip_einsaetze_id = ? GROUP BY w.nr_kreis || w.nr_traeger
          UNION ALL
          -- Wachen
          SELECT CAST(w.nr_wache AS decimal) room FROM waip_wachen w
          LEFT JOIN waip_einsatzmittel em ON em.em_station_name = w.name_wache
          WHERE em.em_waip_einsaetze_id = ? GROUP BY w.nr_wache
          UNION ALL
          -- Wachen-Alias-Nummern
          SELECT CAST(rp_output AS decimal) room FROM waip_replace
          LEFT JOIN waip_einsatzmittel em ON em.em_station_name = rp_input
          WHERE em.em_waip_einsaetze_id = ? AND rp_typ = 'station_alias' GROUP BY rp_output;
        `);
        const rows = stmt.all(waip_id, waip_id, waip_id, waip_id, waip_id);
        if (rows.length === 0) {
          throw `Kein Socket-Room für Einsatz ${waip_id} gefunden!`;
        } else {
          resolve(rows);
        }
      } catch (error) {
        reject(new Error("Fehler beim Abfragen der Socket-IO-Räume für Einsatz " + waip_id + ". " + error));
      }
    });
  };

  // veraltete Einsätze finden
  const db_einsaetze_get_old = () => {
    // BUG '-?' in Abfrage könnte falsch sein, ggf. durch '+ ablauf_minuten +' ersetzen
    return new Promise((resolve, reject) => {
      try {
        const stmt = db.prepare(`
          SELECT id, uuid, els_einsatznummer 
          FROM waip_einsaetze 
          WHERE DATETIME('now','localtime') >= ablaufzeit;
        `);
        const rows = stmt.all();
        if (rows.length === 0) {
          resolve();
        } else {
          resolve(rows);
        }
      } catch (error) {
        reject(new Error("Fehler beim Abfragen der zu löschender Einsätze. " + error));
      }
    });
  };

  // Status eines Einsatzes aktualisieren
  const db_einsatz_statusupdate = (einsatzstatus_data) => {
    // wenn keine Einsatznummer WAIP-Uuid gesetzt ist, einen Fehler ausgeben
    if (!einsatzstatus_data.einsatznummer && !einsatzstatus_data.waip_uuid) {
      throw "Einsatznummer oder WAIP-Uuid muss gesetzt sein!";
    }

    return new Promise((resolve, reject) => {
      try {
        // WAIP-Uuid hat Vorrang, sonst den Einsatz über die Einsatznummer ermitteln
        const stmt = db.prepare(`
          UPDATE waip_einsaetze SET
            ablaufzeit = DATETIME('now', 'localtime', ?)
          WHERE
            uuid = COALESCE(?, (SELECT uuid FROM waip_einsaetze WHERE els_einsatznummer = ?)) COLLATE NOCASE;
        `);
        const info = stmt.run(
          `+${app_cfg.global.time_to_delete_waip} minutes`,
          einsatzstatus_data.waip_uuid || null,
          einsatzstatus_data.einsatznummer || null
        );
        // Anzahl der aktualisierten Einsätze zurückgeben
        resolve(info.changes);
      } catch (error) {
        reject(new Error("Fehler beim Aktualisieren des Status eines Einsatzes. " + error));
      }
    });
  };

  // Alarmierte Wachen mit Koordinaten für OSRM-Routenberechnung
  const db_routen_stationen_get = (waip_id) => {
    const stmt = db.prepare(`
      SELECT DISTINCT
        w.id        AS station_id,
        w.nr_wache,
        w.name_wache,
        w.wgs84_x,
        w.wgs84_y
      FROM waip_einsatzmittel em
      JOIN waip_wachen w ON w.id = em.em_station_id
      WHERE em.em_waip_einsaetze_id = ?
        AND em.em_zeitstempel_alarmierung IS NOT NULL
        AND em.em_zeitstempel_alarmierung != ''
        AND w.wgs84_x IS NOT NULL AND w.wgs84_x != 0
        AND w.wgs84_y IS NOT NULL AND w.wgs84_y != 0
    `);
    return stmt.all(String(waip_id));
  };

  // Route für alle Einsatzmittel einer Wache in einem Einsatz speichern
  // distanz in Metern, dauer in Sekunden (beide von der genauen Route, sonst null)
  const db_route_speichern = (waip_id, station_id, route_full, route_half, distanz = null, dauer = null) => {
    const stmt = db.prepare(`
      UPDATE waip_einsatzmittel
      SET em_wgs84_route_full = ?, em_wgs84_route_half = ?, em_route_distanz = ?, em_route_dauer = ?
      WHERE em_waip_einsaetze_id = ? AND em_station_id = ?
    `);
    stmt.run(
      route_full ? JSON.stringify(route_full) : null,
      route_half ? JSON.stringify(route_half) : null,
      Number.isFinite(distanz) ? distanz : null,
      Number.isFinite(dauer) ? dauer : null,
      String(waip_id),
      String(station_id)
    );
  };

  // Gespeicherte Routen (und Stationskoordinaten fürs Label) für einen Einsatz abrufen.
  // Liefert alle alarmierten Wachen mit Koordinaten, auch wenn keine Route vorhanden ist
  // (z.B. weil die Wache im Einsatzbereich liegt) – Client zeigt dann nur das Label an.
  const db_routen_get = (waip_id) => {
    const stmt = db.prepare(`
      SELECT DISTINCT
        w.id AS station_id,
        w.nr_wache,
        w.name_wache,
        w.wgs84_x,
        w.wgs84_y,
        em.em_wgs84_route_full,
        em.em_wgs84_route_half,
        em.em_route_distanz,
        em.em_route_dauer
      FROM waip_einsatzmittel em
      JOIN waip_wachen w ON w.id = em.em_station_id
      WHERE em.em_waip_einsaetze_id = ?
        AND em.em_zeitstempel_alarmierung IS NOT NULL
        AND em.em_zeitstempel_alarmierung != ''
        AND w.wgs84_x IS NOT NULL AND w.wgs84_x != 0
        AND w.wgs84_y IS NOT NULL AND w.wgs84_y != 0
    `);
    return stmt.all(String(waip_id));
  };

  // Einsatzdaten vollständig löschen
  const db_einsatz_loeschen = (einsatz_id) => {
    return new Promise((resolve, reject) => {
      try {
        // History löschen
        const stmt1 = db.prepare(`
          DELETE FROM waip_history 
          WHERE waip_uuid = (SELECT uuid FROM waip_einsaetze WHERE id = ?);
        `);
        stmt1.run(einsatz_id);
        // Rückmeldungen löschen
        const stmt2 = db.prepare(`
          DELETE FROM waip_rueckmeldungen 
          WHERE waip_uuid = (SELECT uuid FROM waip_einsaetze WHERE id = ?);
        `);
        stmt2.run(einsatz_id);
        // Einsatzmittel löschen
        const stmt3 = db.prepare(`
          DELETE FROM waip_einsatzmittel 
          WHERE em_waip_einsaetze_id = ?;
        `);
        stmt3.run(einsatz_id);
        // Einsatz löschen
        const stmt4 = db.prepare(`
          DELETE FROM waip_einsaetze 
          WHERE id = ?;
        `);
        const info = stmt4.run(einsatz_id);
        // Anzahl der gelöschten Einsätze zurückgeben
        resolve(info.changes);
      } catch (error) {
        reject(new Error("Fehler beim Löschen der Daten zum Einsatz mit der ID " + einsatz_id + ". " + error));
      }
    });
  };

  // Kurz-Archiv: öffentliche, datenschutzreduzierte Zusammenfassung eines Brand-/Hilfeleistungseinsatzes
  // speichern, bevor der Einsatz gelöscht wird. Nur alarmierte Einsatzmittel zählen (Info-Einsatzmittel nicht).
  // Liefert true, wenn ein Archiv-Eintrag geschrieben wurde.
  const db_einsatz_archivieren = (einsatz_id) => {
    if (!app_cfg.global.archive_days) return false;
    const einsatz = db
      .prepare(`
        SELECT uuid, COALESCE(alarmzeit, zeitstempel, DATETIME('now', 'localtime')) AS alarmzeit, einsatzart, stichwort, ort, ortsteil
        FROM waip_einsaetze
        WHERE id = ? AND einsatzart IN ('Brandeinsatz', 'Hilfeleistungseinsatz');
      `)
      .get(einsatz_id);
    if (!einsatz || !einsatz.uuid) return false;

    const em = db
      .prepare(`
        SELECT DISTINCT em_funkrufname AS f, em_station_name AS w
        FROM waip_einsatzmittel
        WHERE em_waip_einsaetze_id = ?
          AND em_zeitstempel_alarmierung IS NOT NULL AND em_zeitstempel_alarmierung != ''
          AND em_funkrufname IS NOT NULL AND em_funkrufname != ''
        ORDER BY em_station_name, em_funkrufname;
      `)
      .all(einsatz_id);
    if (em.length === 0) return false;

    // nur Zusagen zählen, wie im Dashboard (db_rmlds_get_for_wache): type_decision 'accept' und einer Wache zugeordnet
    const { anzahl } = db
      .prepare(`
        SELECT COUNT(*) AS anzahl
        FROM waip_rueckmeldungen
        WHERE waip_uuid = ?
          AND type_decision = 'accept'
          AND wache_id IN (SELECT id FROM waip_wachen);
      `)
      .get(einsatz.uuid);

    db.prepare(`
      INSERT INTO waip_archiv (
        waip_uuid, alarmzeit, einsatzart, stichwort, ort, ortsteil, einsatzmittel, anzahl_einsatzmittel, anzahl_rueckmeldungen
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (waip_uuid) DO UPDATE SET
        alarmzeit = excluded.alarmzeit, einsatzart = excluded.einsatzart, stichwort = excluded.stichwort,
        ort = excluded.ort, ortsteil = excluded.ortsteil, einsatzmittel = excluded.einsatzmittel,
        anzahl_einsatzmittel = excluded.anzahl_einsatzmittel, anzahl_rueckmeldungen = excluded.anzahl_rueckmeldungen,
        archiviert_am = DATETIME(CURRENT_TIMESTAMP, 'LOCALTIME');
    `).run(
      einsatz.uuid,
      einsatz.alarmzeit,
      einsatz.einsatzart,
      einsatz.stichwort,
      einsatz.ort,
      einsatz.ortsteil,
      JSON.stringify(em),
      em.length,
      anzahl
    );
    return true;
  };

  // Kurz-Archiv: Einträge älter als ARCHIVE_DAYS löschen (bei 0 = Archiv aus alles löschen).
  // Liefert die Anzahl der gelöschten Einträge.
  const db_archiv_aufraeumen = () => {
    if (!app_cfg.global.archive_days) return db.prepare(`DELETE FROM waip_archiv;`).run().changes;
    // nur die Index-Bedingung, damit SQLite den Index auf alarmzeit nutzt (läuft bei jedem Cleanup-Durchlauf)
    const info = db
      .prepare(`DELETE FROM waip_archiv WHERE alarmzeit < DATETIME('now', 'localtime', ?);`)
      .run(`-${app_cfg.global.archive_days} days`);
    return info.changes;
  };

  // Kurz-Archiv: alle Einträge für die Dashboard-Übersicht (ohne waip_uuid, neueste zuerst).
  // markiert = Eintrag zur übergebenen waip_uuid (Weiterleitung von einem alten Dashboard-Link).
  const db_archiv_get_all = (markiert_uuid) => {
    if (!app_cfg.global.archive_days) return [];
    const rows = db
      .prepare(`
        SELECT id, alarmzeit, einsatzart, stichwort, ort, ortsteil, einsatzmittel,
          anzahl_einsatzmittel, anzahl_rueckmeldungen, (waip_uuid = ?) AS markiert
        FROM waip_archiv
        WHERE alarmzeit >= DATETIME('now', 'localtime', ?)
        ORDER BY alarmzeit DESC;
      `)
      .all(markiert_uuid || "", `-${app_cfg.global.archive_days} days`);
    return rows.map((r) => ({ ...r, einsatzmittel: JSON.parse(r.einsatzmittel || "[]"), markiert: !!r.markiert }));
  };

  // Kurz-Archiv: prüfen, ob zu einer (gelöschten) Einsatz-UUID ein Archiv-Eintrag existiert
  const db_archiv_check_uuid = (waip_uuid) => {
    if (!app_cfg.global.archive_days || !waip_uuid) return false;
    const row = db
      .prepare(`SELECT 1 FROM waip_archiv WHERE waip_uuid = ? AND alarmzeit >= DATETIME('now', 'localtime', ?);`)
      .get(String(waip_uuid), `-${app_cfg.global.archive_days} days`);
    return !!row;
  };

  // alle im System verfügbaren Wachen/Alarmmonitore abfragen
  const db_wache_get_all = () => {
    return new Promise((resolve, reject) => {
      try {
        const stmt = db.prepare(`
          -- Global
          SELECT DISTINCT
            'global' AS typ,
            CAST(nr_wache AS TEXT) AS nr,
            name_wache AS name
          FROM waip_wachen
          WHERE nr_wache IS '0' AND aktiv = 1
          UNION ALL
          -- Leitstellen
          SELECT
            'leitstelle' AS typ,
            CAST(nr_leitstelle AS TEXT) AS nr,
            name_leitstelle AS name
          FROM waip_wachen
          WHERE nr_wache IS NOT '0' AND aktiv = 1
          GROUP BY name_leitstelle
          UNION ALL
          -- Landkreise
          SELECT
            'kreis' AS typ,
            CAST(nr_kreis AS TEXT) AS nr,
            name_kreis AS name
          FROM waip_wachen
          WHERE nr_wache IS NOT '0' AND aktiv = 1
          GROUP BY name_kreis
          UNION ALL
          -- Träger
          SELECT DISTINCT
            'traeger' typ,
            nr_kreis || nr_traeger AS nr,
            CASE
              WHEN name_erweiterung = '' THEN name_traeger
              ELSE CONCAT(name_traeger, ' [', name_erweiterung , ']'  )
            END AS name
          FROM waip_wachen
          WHERE nr_wache IS NOT '0' AND aktiv = 1
          UNION ALL
          -- Wachen
          SELECT
            'wache' AS typ,
            CAST(nr_wache AS TEXT) AS nr,
            name_wache AS name
          FROM waip_wachen
          WHERE nr_wache IS NOT '0' AND aktiv = 1
          ORDER BY typ, name;
        `);
        const rows = stmt.all();
        if (rows.length === 0) {
          throw `Keine Wachen / Alarmmonitore hinterlegt! Mindestens eine Standard-Wache muss vorhanden sein!`;
        } else {
          resolve(rows);
        }
      } catch (error) {
        reject(new Error("Fehler beim Abfragen der verfügbaren Wachen / Alarmmonitore. " + error));
      }
    });
  };

  // Prüffunktion um zu erkennen ob wachen_nr valide ist
  const db_wache_vorhanden = (wachen_nr) => {
    return new Promise((resolve, reject) => {
      try {
        // wachen_nr muss eine Zahl sein, sonst nicht valide
        if (isNaN(wachen_nr)) {
          throw `Wachennummer ${wachen_nr} ist keine Zahl!`;
        } else {
          // wenn wachen_nr eine Zahl ist, dann prüfen ob die Länge valide ist
          let len = wachen_nr.toString().length;
          // wachen_nr muss 2, 4 oder 6 Zeichen lang sein
          if (len != 1 && len != 2 && len != 4 && len != 6) {
            // Fehler: Wachennummer nicht plausibel.
            throw `Wachennummer ${wachen_nr} ist nicht plausibel! Länge: 1, 2, 4 oder 6`;
          } else {
            // "Type" der wachen_nr in String umwandeln, damit SQL-Anweisungen wirklich funktionieren
            wachen_nr = wachen_nr + "";
            // wachen_nr plausibel, jetzt je nach Länge passende SQL-Anweisung ausführen
            if (len == 1) {
              const stmt = db.prepare(`
                SELECT DISTINCT '1' length, nr_leitstelle nr, name_leitstelle name
                FROM waip_wachen
                WHERE nr_leitstelle LIKE ? AND aktiv = 1;
              `);
              const row = stmt.get(wachen_nr);
              if (row === undefined) {
                throw `keine Wachennummer ${wachen_nr} (0) gefunden!`;
              } else {
                resolve(row);
              }
            }
            if (len == 2) {
              const stmt = db.prepare(`
                SELECT '2' length, nr_kreis nr, name_kreis name
                FROM waip_wachen
                WHERE nr_kreis LIKE ? AND aktiv = 1
                GROUP BY name_kreis LIMIT 1
              `);
              const row = stmt.get(wachen_nr);
              if (row === undefined) {
                throw `keine Wachennummer ${wachen_nr} (2) gefunden!`;
              } else {
                resolve(row);
              }
            }
            if (len == 4) {
              const stmt = db.prepare(`
                SELECT '4' length, nr_kreis || nr_traeger nr,
                  CASE
                    WHEN name_erweiterung = '' THEN name_traeger
                    ELSE CONCAT(name_traeger, ' [', name_erweiterung , ']'  )
                  END AS name
                FROM waip_wachen
                WHERE nr_kreis LIKE SUBSTR(?,-4, 2)
                  AND nr_traeger LIKE SUBSTR(?,-2, 2)
                  AND aktiv = 1
                GROUP BY name_traeger LIMIT 1;
              `);
              const row = stmt.get(wachen_nr, wachen_nr);
              if (row === undefined) {
                throw `keine Wachennummer ${wachen_nr} (4) gefunden!`;
              } else {
                resolve(row);
              }
            }
            if (len == 6) {
              const stmt = db.prepare(`
                SELECT '6' length, nr_wache nr, name_wache name
                FROM waip_wachen
                WHERE nr_wache LIKE ? AND aktiv = 1;
              `);
              const row = stmt.get(wachen_nr);
              if (row === undefined) {
                throw `keine Wachennummer ${wachen_nr} (6) gefunden!`;
              } else {
                resolve(row);
              }
            }
          }
        }
      } catch (error) {
        reject(new Error("Fehler beim Überprüfen der Wachennummer " + wachen_nr + ". " + error));
      }
    });
  };

  // Einsatzmittel-Daten speichern
  const db_einsatzmittel_update = (einsatzmittel_data) => {
    return new Promise((resolve, reject) => {
      try {
        // Variablen vorbereiten
        const itemsProcessed = 0;
        const arr_funkkenner = [];

        // alle Einsatzmittel per Schliefe in DB in Tabelle waip_einsatzmittel speichern
        einsatzmittel_data.einsatzmittel.forEach((item, index, array) => {
          // Bei Status 3 die Zeit für Ausrücken setzen
          if (item.fms_status == 3) {
            item.em_zeitstempel_ausgerueckt = item.fms_zeitstempel;
          } else {
            item.em_zeitstempel_ausgerueckt = null;
          }

          // Abfrage vorbereiten
          const stmt = db.prepare(`
            INSERT OR REPLACE INTO waip_einsatzmittel (
              id, 
              zeitstempel,
              em_waip_einsaetze_id, 
              els_einsatznummer,
              em_funkrufname,
              em_kennzeichen,
              em_typ,
              em_bezeichnung,
              em_fmsstatus,
              em_wgs84_x,
              em_wgs84_y,
              em_issi,
              em_opta,
              em_radiochannel,
              em_station_id,
              em_station_nr,
              em_station_name,
              em_zeitstempel_ausgerueckt,
              em_zeitstempel_fms,
              em_staerke_els
            ) VALUES (
              (SELECT ID FROM waip_einsatzmittel WHERE em_funkrufname LIKE ?),
              DATETIME('now', 'localtime'), 
              (SELECT ID FROM waip_einsaetze WHERE els_einsatznummer LIKE ?),
              ?, 
              ?,
              ?,
              ?,
              ?,
              ?,
              ?,
              ?,
              ?,
              (SELECT id FROM waip_wachen WHERE name_wache LIKE ? AND aktiv = 1),
              (SELECT nr_wache FROM waip_wachen WHERE name_wache LIKE ? AND aktiv = 1),
              ?,
              ?,
              ?
            );
          `);

          //Abfrage ausführen
          const info = stmt.run(
            item.funkrufname,
            item.einsatznummer,
            item.funkrufname,
            item.kennzeichen,
            item.typ,
            item.bezeichnung,
            item.fms_status,
            item.wgs84_x,
            item.wgs84_y,
            item.issi,
            item.opta,
            item.radiochannel,
            item.wachenname,
            item.wachenname,
            item.wachenname,
            Datetime_to_SQLiteDate(item.em_zeitstempel_ausgerueckt),
            Datetime_to_SQLiteDate(item.fms_zeitstempel),
            item.staerke
          );

          // item.funkrufname an arr_rmld_uuid anhängen
          arr_funkkenner.push(item.funkrufname);

          // Schleife erhoehen
          itemsProcessed++;

          // Schleife beenden
          if (itemsProcessed === array.length) {
            resolve(arr_funkkenner);
          }
        });
      } catch (error) {
        reject(new Error("Fehler beim Speichern der Einsatzmittel-Daten. " + error));
      }
    });
  };

  // Einsatzmittel in gesprochenen Rufnamen umwandeln
  const db_tts_einsatzmittel = (einsatzmittel_obj) => {
    return new Promise((resolve, reject) => {
      try {
        // normierte Schreibweise "xx xx 00/00-00" festlegen
        let schreibweise = /[\/]\d{2}[-]\d{2}/g;
        let funkrufnummern = einsatzmittel_obj.name.match(schreibweise);

        // Schreibweise überprüfen und ggf. Übersetzung ermitteln
        if (funkrufnummern) {
          // Einsatzmitteltyp ermitteln
          let typ = funkrufnummern.toString().substring(1, 3);
          // Einsatzmittel-Nr ermitteln
          let nr = funkrufnummern.toString().substring(4, 6);
          nr = nr.toString().replace(/^0+/, "");

          // hinterlegte Ersetzungen finden
          const stmt = db.prepare(`
            SELECT rp_output name 
            FROM waip_replace 
            WHERE rp_typ = 'em_tts' AND rp_input = ?;
          `);

          const row = stmt.get(typ);

          if (row === undefined) {
            einsatzmittel_obj.tts_text = einsatzmittel_obj.name;
            resolve(einsatzmittel_obj);
          } else {
            einsatzmittel_obj.tts_text = row.name + " " + nr;
            resolve(row.name + " " + nr);
          }
          // Funkkenner des Einsatzmittels in gesprochen Text umwandeln
        } else {
          einsatzmittel_obj.tts_text = einsatzmittel_obj.name;
          resolve(einsatzmittel_obj);
        }
      } catch (error) {
        reject(new Error(`Fehler beim Übersetzen des Funkrufnamens ${funkrufname} für Text-to-Speech.` + error));
      }
    });
  };

  // Ortsdaten-Ersetzungen auf einen Text anwenden und die Treffer mitliefern. Wird von der
  // Sprachansage und von der Aussprache-Testseite gemeinsam genutzt, damit beide identisch ersetzen.
  // kandidat (optional): {id?, rp_input, rp_output} – noch nicht gespeicherte Ersetzung. Mit id ersetzt
  // er den gespeicherten Eintrag an dessen Position, ohne id wird er wie ein neuer Eintrag hinten angehängt.
  const tts_ersetzungen_anwenden = (text, kandidat) => {
    const rows = db
      .prepare(
        `
        SELECT id, rp_input, rp_output
        FROM waip_replace
        WHERE rp_typ = 'orte_tts';
      `
      )
      .all();

    let liste = rows;
    if (kandidat && kandidat.rp_input) {
      const k = { id: kandidat.id ? Number(kandidat.id) : null, rp_input: kandidat.rp_input, rp_output: kandidat.rp_output || "", kandidat: true };
      const pos = k.id ? rows.findIndex((r) => r.id === k.id) : -1;
      liste = pos >= 0 ? rows.map((r, i) => (i === pos ? k : r)) : [...rows, k];
    }

    const treffer = [];
    const fehlerhaft = [];
    // Einträge der Reihe nach anwenden: rp_input ist ein regulärer Ausdruck (Groß-/Kleinschreibung egal)
    for (const replacement of liste) {
      let regex;
      try {
        regex = new RegExp(`${replacement.rp_input}`, "gi");
      } catch (error) {
        // Ein fehlerhafter Ausdruck darf nicht die ganze Ansage verhindern, er wird übersprungen
        fehlerhaft.push({ id: replacement.id, rp_input: replacement.rp_input, fehler: error.message });
        continue;
      }
      const anzahl = (text.match(regex) || []).length;
      if (anzahl > 0) {
        text = text.replace(regex, replacement.rp_output);
        treffer.push({ id: replacement.id, rp_input: replacement.rp_input, rp_output: replacement.rp_output, anzahl, kandidat: !!replacement.kandidat });
      }
    }
    return { text, treffer, fehlerhaft };
  };

  // Textersetzsungen für Ortsdaten
  const db_tts_ortsdaten = (text) => {
    return new Promise((resolve, reject) => {
      try {
        resolve(tts_ersetzungen_anwenden(text).text);
      } catch (error) {
        reject(new Error(`Fehler beim Laden der Textersetzungen für Ortsdaten: ${error.message}`));
      }
    });
  };

  // Client-Status aktualisieren / speichern (ablaufzeit: optional die an den Monitor gesendete Ablaufzeit)
  const db_client_update_status = (socket, client_status, ablaufzeit = null) => {
    return new Promise(async (resolve, reject) => {
      try {
        // Socket ID
        let socket_id = socket.id;

        // Client-IP-Adressen aus Socket ermitteln und als Array speichern
        let client_ips = [];

        // IP-Adresse aus verschiedenen Headern ermitteln
        if (socket.handshake.headers["x-forwarded-for"]) {
          // X-Forwarded-For Header enthält die ursprüngliche Client-IP
          client_ips.push(socket.handshake.headers["x-forwarded-for"].split(",")[0].trim());
        }

        if (socket.handshake.headers["forwarded"]) {
          // Forwarded Header nach RFC 7239
          const forwarded = socket.handshake.headers["forwarded"];
          const forMatch = forwarded.match(/for=([^;]+)/);
          if (forMatch) {
            client_ips.push(forMatch[1].trim());
          }
        }

        // Direkte Socket-Verbindung als Fallback
        if (socket.handshake.address) {
          client_ips.push(socket.handshake.address);
        }

        // Duplikate entfernen und als String zusammenführen
        client_ips = [...new Set(client_ips)].join(", ");

        // Namespace ermitteln, im dem sich der Socket aktuelle befindet
        let client_nsp = socket.nsp.name;

        // Raum ermitteln, in dem sich der Socket aktuell befindet
        let client_room = null;
        let roomKeys = Array.from(socket.rooms);
        if (roomKeys.length > 1) {
          client_room = roomKeys[1];
        }

        // Standby wenn Client-Status keine Nummer oder Null
        if (isNaN(client_status) || client_status == null) {
          client_status = "Standby";
        }

        // Nutzername und Berechtigungen aus socket.data.user lesen (wird beim WAIP-Event
        // frisch aus der DB geladen und ist zuverlaessiger als socket.request.user).
        const client_user = socket.data && socket.data.user ? socket.data.user : null;
        const user_name = client_user && client_user.user ? client_user.user : "Gast";
        const user_permissions = client_user && client_user.permissions ? client_user.permissions : "keine";
        const client_user_id = client_user && client_user.id ? client_user.id : null;

        // User-Agent
        let user_agent = socket.request.headers["user-agent"];
        if (user_agent === undefined) {
          user_agent = "unbekannt";
        }

        // Reset-Zeitstempel in Abhängigkeit der Einstellungen ermitteln
        let reset_timestamp = null;

        if (client_status !== "Standby" && ablaufzeit) {
          // Ablaufzeit, die der Alarmmonitor mit dem Einsatz bekommen hat, unverändert übernehmen. Sie
          // berücksichtigt bei Nachalarmierung den Alarmierungszeitpunkt der Wache. Würde hier neu (nur ab
          // Erstalarmierung) gerechnet, wäre der Wert bei später nachalarmierten Wachen schon abgelaufen
          // (NULL) und der Monitor ginge erst beim Löschen des Einsatzes wieder in den Standby.
          reset_timestamp = ablaufzeit;
        } else if (client_status !== "Standby") {
          // User-ID aus socket.data.user lesen
          const user_id = socket.data && socket.data.user && socket.data.user.id ? socket.data.user.id : null;

          // Reset-Counter des Users ermitteln
          const stmt1 = db.prepare(`
            SELECT config_value FROM waip_user_config
            WHERE user_id = ? AND config_type = 'resetcounter';
          `);
          const row1 = stmt1.get(user_id);

          // Standard-Reset-Zeit aus app_cfg als Fallback
          let time_for_standby = app_cfg.global.default_time_for_standby;

          // Wenn ein benutzerdefinierter Reset-Counter vorhanden ist, diesen verwenden
          if (row1 !== undefined && row1.config_value) {
            time_for_standby = row1.config_value;
          }

          // prüfen ob der Zeitstempel des Einsatzes + Reset-Counter nicht über der aktuellen Uhrzeit liegt
          const stmt2 = db.prepare(`
            SELECT we.id, DATETIME(we.zeitstempel, ? || ' minutes') reset_time
            FROM waip_einsaetze we
            WHERE we.id = ? 
            AND DATETIME(we.zeitstempel, ? || ' minutes') > DATETIME('now', 'localtime');
          `);
          const row2 = stmt2.get(time_for_standby, client_status, time_for_standby);

          if (row2 === undefined) {
            reset_timestamp = null;
          } else {
            reset_timestamp = row2.reset_time;
          }
        }

        // Client-Status in DB speichern. Bewusst kein INSERT OR REPLACE: das loescht die bestehende
        // Zeile und setzt alle hier nicht aufgefuehrten Spalten zurueck (connect_time, Netzkopplung).
        const stmt_update = db.prepare(`
          UPDATE waip_clients SET
            client_ips = ?,
            client_nsp = ?,
            client_room = ?,
            client_status = ?,
            user_name = ?,
            user_permissions = ?,
            user_agent = ?,
            reset_timestamp = ?,
            user_id = ?
          WHERE socket_id = ?;
        `);
        let info = stmt_update.run(
          client_ips,
          client_nsp,
          client_room,
          client_status,
          user_name,
          user_permissions,
          user_agent,
          reset_timestamp,
          client_user_id,
          socket_id
        );

        // Client noch nicht in DB vorhanden, neu anlegen
        if (info.changes === 0) {
          const stmt_insert = db.prepare(`
            INSERT INTO waip_clients (
              socket_id,
              client_ips,
              client_nsp,
              client_room,
              client_status,
              user_name,
              user_permissions,
              user_agent,
              reset_timestamp,
              user_id
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
          `);
          info = stmt_insert.run(
            socket_id,
            client_ips,
            client_nsp,
            client_room,
            client_status,
            user_name,
            user_permissions,
            user_agent,
            reset_timestamp,
            client_user_id
          );

          // Ergebnis der Netzkopplungspruefung nachtragen, falls es schon vor dem Anlegen eintraf
          // (z.B. direkt nach einem Reconnect, noch bevor das WAIP-Event verarbeitet wurde)
          if (socket.data && socket.data.netzkopplung) {
            await db_client_update_netzkopplung(socket);
          }
        }
        resolve(info.changes);
      } catch (error) {
        reject(new Error("Fehler bei Aktualisierung des Clientstatus. Status:" + client_status + error));
      }
    });
  };

  // Verbundene Clients ermitteln
  const db_client_get_connected = () => {
    return new Promise((resolve, reject) => {
      try {
        const stmt = db.prepare(`
          SELECT * FROM waip_clients;
        `);
        const rows = stmt.all();
        if (rows.length === 0) {
          resolve(null);
        } else {
          resolve(rows);
        }
      } catch (error) {
        reject(new Error("Fehler beim abfragen der verbundenen Clients:" + error));
      }
    });
  };

  // Ergebnis der Netzkopplungspruefung eines Clients (aus socket.data.netzkopplung) speichern
  const db_client_update_netzkopplung = (socket) => {
    return new Promise((resolve, reject) => {
      try {
        const netzkopplung = socket.data.netzkopplung;
        const stmt = db.prepare(`
          UPDATE waip_clients
          SET netzkopplung = ?, netzkopplung_erreichbar = ?, netzkopplung_checked_at = DATETIME(CURRENT_TIMESTAMP, 'LOCALTIME')
          WHERE socket_id = ?;
        `);
        const info = stmt.run(netzkopplung.status, netzkopplung.erreichbar, socket.id);
        resolve(info.changes);
      } catch (error) {
        reject(new Error("Fehler beim Speichern der Netzkopplungspruefung: " + error));
      }
    });
  };

  // Monitoring-Kennzahlen für Check_MK bereitstellen
  const db_monitoring_get_stats = () => {
    return new Promise((resolve, reject) => {
      try {
        const einsatz = db.prepare(`
          SELECT
            COUNT(*) AS total,
            CAST((JULIANDAY('now', 'localtime') - JULIANDAY(MAX(zeitstempel))) * 24 * 60 AS INTEGER) AS last_min
          FROM waip_einsaetze;
        `).get();

        const wachen = db.prepare(`
          SELECT COUNT(*) AS total, SUM(aktiv) AS active FROM waip_wachen;
        `).get();

        resolve({ einsatz, wachen });
      } catch (error) {
        reject(new Error("Fehler beim Abfragen der Monitoring-Statistiken: " + error));
      }
    });
  };

  // Client aus Datenbank entfernen
  const db_client_delete = (socket) => {
    return new Promise((resolve, reject) => {
      try {
        const stmt = db.prepare(`
          DELETE FROM waip_clients WHERE socket_id = ?
        `);
        const info = stmt.run(socket.id);
        resolve(info.changes);
      } catch (error) {
        reject(new Error("Fehler beim löschen eines Clients. " + socket + error));
      }
    });
  };

  // Pruefen ob für einen Client ein Einsatz vorhanden ist
  const db_client_check_waip_id = (socket_id, waip_id) => {
    return new Promise((resolve, reject) => {
      try {
        const stmt = db.prepare(`
          SELECT client_status id FROM waip_clients WHERE socket_id LIKE ?;
        `);
        const row = stmt.get(socket_id);
        if (row === undefined) {
          resolve(null);
        } else {
          if (row.id == waip_id) {
            resolve(row);
          } else {
            resolve(null);
          }
        }
      } catch (error) {
        reject(new Error("Fehler bei Einsatzprüfung für einen Client. " + socket_id + waip_id + error));
      }
    });
  };

  // Daten in Protokollieren und Log begrenzen
  const db_log = (typ, text) => {
    return new Promise((resolve, reject) => {
      try {
        let do_log = true;
        // Debug Eintraege nur bei Development speichern
        let debug_regex = new RegExp("debug", "gi");
        if (typ.match(debug_regex)) {
          do_log = app_cfg.development.dev_log;
        }
        if (do_log) {
          // Log-Eintrag schreiben
          const stmt1 = db.prepare(`
            INSERT INTO waip_log (
              log_typ, 
              log_text
            ) VALUES (
              ?,
              ?
            );
          `);
          stmt1.run(typ, text);

          // Log begrenzen um Speicherplatz in der DB zu begrenzen
          const stmt2 = db.prepare(`
            DELETE FROM waip_log WHERE id IN
            (
              SELECT id FROM waip_log ORDER BY id DESC LIMIT ?, 100
            );
          `);
          const info = stmt2.run(app_cfg.global.db_limit_log);

          resolve(info.changes);
        }
      } catch (error) {
        reject(new Error("Fehler beim Schreiben eines Log-Eintrags. " + typ + text + error));
      }
    });
  };

  // letzten 10000 Log-Einträge abfragen
  const db_log_get_10000 = () => {
    return new Promise((resolve, reject) => {
      try {
        const stmt = db.prepare(`
          SELECT * FROM waip_log ORDER BY id DESC LIMIT 10000;
        `);
        const rows = stmt.all();
        if (rows.length === 0) {
          resolve(null);
        } else {
          resolve(rows);
        }
      } catch (error) {
        reject(new Error("Fehler beim Abfragen der letzten Log-Einträge. " + error));
      }
    });
  };

  // Client-Eintrag per Socket-ID finden
  // TODO Abfrage wird derzeit nicht gebraucht, ggf. loeschen
  const db_socket_get_by_id = (socket_id) => {
    return new Promise((resolve, reject) => {
      try {
        const stmt = db.prepare(`
          SELECT * FROM waip_clients WHERE socket_id = ?;
        `);
        const row = stmt.get(socket_id);
        if (row === undefined) {
          resolve(null);
        } else {
          resolve(row);
        }
      } catch (error) {
        reject(new Error("Fehler beim Abfragen eines Client-Eintrags über die Socket-ID. " + socket_id + error));
      }
    });
  };

  // Sockets (Clients) finden, die in den Standby gehen sollen
  const db_socket_get_all_to_standby = () => {
    return new Promise((resolve, reject) => {
      try {
        const stmt = db.prepare(`
          SELECT socket_id FROM waip_clients
          WHERE reset_timestamp < DATETIME('now', 'localtime');
        `);
        const rows = stmt.all();
        if (rows.length === 0) {
          resolve(null);
        } else {
          resolve(rows);
        }
      } catch (error) {
        reject(new Error("Fehler beim Abfragen Socket-IDs für Clients in Standby gehen sollen. " + error));
      }
    });
  };

  // Konfiguration der Anzeigezeit eines Users speichern. Erlaubt sind ganze Minuten von 1 bis TIME_TO_DELETE_WAIP
  // (danach wird der Einsatz ohnehin gelöscht); "Standard" bzw. ein leerer Wert entfernt die eigene Einstellung,
  // dann gilt DEFAULT_TIME_FOR_STANDBY. Liefert die gespeicherten Minuten bzw. null für „Standard“.
  const db_user_set_config_time = (user_id, reset_counter) => {
    return new Promise((resolve, reject) => {
      try {
        const n = Number(reset_counter);
        if (reset_counter === undefined || reset_counter === null || reset_counter === "" || reset_counter === "Standard") {
          db.prepare(`DELETE FROM waip_user_config WHERE user_id = ? AND config_type = 'resetcounter';`).run(user_id);
          return resolve(null);
        }
        if (!Number.isInteger(n) || n < 1 || n > app_cfg.global.time_to_delete_waip) {
          throw new Error(`Die Anzeigezeit muss zwischen 1 und ${app_cfg.global.time_to_delete_waip} Minuten liegen.`);
        }
        const stmt = db.prepare(`
          INSERT OR REPLACE INTO waip_user_config
          (id, user_id, config_type, config_value)
          VALUES (
            (SELECT id FROM waip_user_config WHERE user_id = ? AND config_type = 'resetcounter'),
            ?,
            ?,
            ?
          );
        `);
        stmt.run(user_id, user_id, "resetcounter", n);
        resolve(n);
      } catch (error) {
        reject(new Error("Fehler beim Speichern der Anzeigezeit. " + error.message));
      }
    });
  };

  // Einstellungen eines Benutzers laden: resetcounter = wirksame Anzeigezeit in Minuten,
  // resetcounter_eigen = eigene Einstellung oder null (dann gilt der Standard)
  const db_user_get_config = (user_id) => {
    return new Promise((resolve, reject) => {
      try {
        const row = db
          .prepare(`SELECT config_value FROM waip_user_config WHERE user_id = ? AND config_type = 'resetcounter';`)
          .get(user_id);
        const eigen = row && Number(row.config_value) > 0 ? Number(row.config_value) : null;
        resolve({ resetcounter: eigen || app_cfg.global.default_time_for_standby, resetcounter_eigen: eigen });
      } catch (error) {
        reject(new Error("Fehler beim laden von Benutzer-Einstellungen. " + error));
      }
    });
  };

  // Prüfen ob die Anzeigezeit für einen Benutzer abgelaufen ist
  const db_client_get_alarm_anzeigbar = (socket, waip_id, wachen_alarmzeit_iso = null) => {
    return new Promise((resolve, reject) => {
      try {
        // Namespace ermitteln, im dem sich der Socket aktuelle befindet
        const client_nsp = socket.nsp.name;

        // Anzeigezeit für einen Alarmmonitor ermitteln
        if (client_nsp === "/waip") {
          // User-ID aus socket.data.user lesen
          const user_id = socket.data && socket.data.user && socket.data.user.id ? socket.data.user.id : null;

          // Reset-Counter des Users ermitteln
          const stmt1 = db.prepare(`
            SELECT config_value FROM waip_user_config
            WHERE user_id = ? AND config_type = 'resetcounter';
          `);
          let row1 = stmt1.get(user_id);

          // sollte kein Reset-Counter vorhanden sein, dann die Standard-Reset-Zeit aus app_cfg verwenden
          if (row1 == null) {
            // wenn row1 keine werte hat, das objekt config_value auf den default setzen
            row1 = {};
            row1.config_value = app_cfg.global.default_time_for_standby;
          }

          // prüfen ob der Zeitstempel des Einsatzes + Reset-Counter nicht über der aktuellen Uhrzeit liegt.
          // Bei Nachalarmierung neuer Wachen bleibt we.zeitstempel auf dem Zeitpunkt der Erstalarmierung
          // stehen (wird beim UPDATE nicht veraendert) - deshalb zusaetzlich den wachenspezifischen
          // Alarmierungszeitpunkt (wachen_alarmzeit_iso, jüngste em_zeitstempel_alarmierung_iso dieser
          // Wache) beruecksichtigen und den spaeteren der beiden Zeitpunkte als Basis nehmen, damit neu
          // hinzugekommene Wachen ihr eigenes Anzeigefenster bekommen.
          const stmt2 = db.prepare(`
            SELECT DATETIME(MAX(we.zeitstempel, COALESCE(DATETIME(?, 'localtime'), we.zeitstempel)), ? || ' minutes') reset_time
            FROM waip_einsaetze we
            WHERE we.id = ?
            AND DATETIME(MAX(we.zeitstempel, COALESCE(DATETIME(?, 'localtime'), we.zeitstempel)), ? || ' minutes') > DATETIME('now', 'localtime');
          `);
          const row2 = stmt2.get(wachen_alarmzeit_iso, row1.config_value, waip_id, wachen_alarmzeit_iso, row1.config_value);

          // null zurückgeben, wenn der Einsatz nicht mehr angezeigt werden kann, ansonsten die Uhrzeit der Reset-Time
          if (row2 == null) {
            resolve(null);
          } else {
            resolve(row2.reset_time);
          }
        }

        // null zurückgeben, wenn kein Namespace ermittelt werden konnte
        resolve(null);
      } catch (error) {
        reject(new Error("Fehler beim Prüfen ob der Alarm für einen Nutzer angezeigt werden kann. " + waip_id + error));
      }
    });
  };

  // alle Benutzer laden
  const db_user_get_all = () => {
    return new Promise((resolve, reject) => {
      try {
        // inkl. Keycloak-Verknüpfung (provider leer = Anmeldung am Wachalarm per Passwort oder Zertifikat)
        const stmt = db.prepare(`
          SELECT
            u.id, u.user, u.description, u.permissions, COALESCE(u.rollen, '') AS rollen, u.ip_address,
            COALESCE(u.permissions_lokal, u.permissions) AS permissions_lokal,
            COALESCE(u.permissions_extern, '') AS permissions_extern,
            COALESCE(u.rechte_modus, 'ergaenzen') AS rechte_modus,
            u.extern_aktualisiert,
            c.provider AS oidc_provider, c.external_id AS oidc_sub
          FROM waip_user u
          LEFT JOIN waip_user_credentials c ON c.user_id = u.id AND c.provider IS NOT NULL;
        `);
        const rows = stmt.all();
        if (rows.length === 0) {
          resolve(null);
        } else {
          resolve(rows);
        }
      } catch (error) {
        reject(new Error("Fehler beim laden aller Benutzerdaten. " + error));
      }
    });
  };

  // Berechtigungen als Liste von Wachen-, Kreis- oder Leitstellennummern. Nur rein numerische Einträge
  // zählen, leere oder sonstige Einträge (z.B. durch ein Komma am Ende) dürfen nie greifen.
  const permissions_to_list = (permissions) => {
    return String(permissions)
      .split(",")
      .filter((p) => /^\d+$/.test(p));
  };

  // wirksame Rechte aus lokalen Rechten (Benutzerverwaltung) und Rechten aus Keycloak berechnen:
  // lokal "admin"/"api" gelten immer allein, "ersetzen" nimmt nur die lokalen Wachen, "ergaenzen" beide
  const rechte_wirksam = (lokal, extern, modus) => {
    const l = String(lokal ?? "").trim();
    if (l === "admin" || l === "api") return l;
    const liste = modus === "ersetzen" ? permissions_to_list(l) : [...permissions_to_list(extern ?? ""), ...permissions_to_list(l)];
    const eindeutig = [...new Set(liste)];
    return eindeutig.length > 0 ? eindeutig.join(",") : "keine";
  };

  // Berechtigung eines Nutzers für einen Einsatz überpruefen
  const db_user_check_permission_for_waip = (socket, waip_id) => {
    return new Promise((resolve, reject) => {
      try {
        // User-Daten aus socket.data.user lesen.
        // socket.data.user wird beim WAIP-Event in socket.js frisch aus der DB geladen
        // und ist damit unabhaengig vom Passport-Snapshot des WebSocket-Handshakes.
        // So werden Race Conditions vermieden, bei denen socket.request.user noch
        // nicht oder inkonsistent gesetzt war (z.B. kurz nach Verbindungsaufbau).
        const user = socket.data && socket.data.user ? socket.data.user : null;
        const user_id = user && user.id ? user.id : null;
        const permissions = user && user.permissions ? user.permissions : null;

        // wenn keine user_id oder permissions vorhanden, kein Recht
        if (!user_id || !permissions) {
          resolve(false);
          return;
        }

        // wenn admin, dann true, ansonsten Berechtigung abfragen
        if (permissions == "admin") {
          resolve(true);
        } else {
          // Berechtigungen aus DB abfragen -> 4,52,62,6690,....
          const stmt = db.prepare(`
            SELECT GROUP_CONCAT(DISTINCT wa.nr_wache) || ',' || GROUP_CONCAT(DISTINCT wa.nr_leitstelle) wache FROM waip_einsatzmittel em
            LEFT JOIN waip_wachen wa ON wa.id = em.em_station_id
            WHERE em_waip_einsaetze_id = ?;
          `);
          const row = stmt.get(waip_id);
          // keine Wache für Benutzer hinterlegt oder alle Stationen unbekannt, dann false
          if (row === undefined || row.wache === null || row.wache === undefined) {
            resolve(false);
          } else {
            // Berechtigungen mit Wachen vergleichen (Präfix: "52" gilt für alle Wachen 52...), wenn gefunden, dann true, sonst false
            const wachen = row.wache.split(",");
            const found = permissions_to_list(permissions).some((p) => wachen.some((w) => w.startsWith(p)));
            if (found) {
              resolve(true);
            } else {
              resolve(false);
            }
          }
        }
      } catch (error) {
        reject(new Error("Fehler beim Überprüfen der Berechtigungen eines Benutzers für einen Einsatz. " + (socket.data.user || "kein User") + " " + waip_id + " " + error));
      }
    });
  };

  // Berechtigung eines Nutzer für eine Rückmeldung überpruefen
  const db_user_check_permission_for_rmld = (socket, wache_nr) => {
    return new Promise((resolve, reject) => {
      try {
        // User-ID und Berechtigung aus Socket ermitteln
        const user_id = socket.data && socket.data.user && socket.data.user.id ? socket.data.user.id : null;
        let permissions = socket.data && socket.data.user && socket.data.user.permissions ? socket.data.user.permissions : null;

        // wenn keine user_id oder permissions übergeben wurden, dann false
        if (!user_id || !permissions) {
          resolve(false);
          return;
        }

        // wenn admin, dann true, ansonsten Berechtigung abfragen
        if (permissions == "admin") {
          resolve(true);
        } else {
          // keine Wache für Benutzer hinterlegt, dann false
          if (wache_nr === undefined) {
            resolve(false);
          } else {
            // wenn in den Berechtigungen eine Leitstellen-nummer vorhanden ist (1-5) dann muss user.permission um die Nummern der Landkreise ergänzt werden
            if (permissions.match(/^[1-5]$/)) {
              // permission.match in variable speichern
              const matched_permission = permissions.match(/^[1-5]$/)[0];

              // Nummern der Kreise für Leitstelle aus DB laden, entsprechend der matched_permission
              const stmt = db.prepare(`
                SELECT GROUP_CONCAT(DISTINCT ww.nr_kreis) AS permission FROM waip_wachen ww
                WHERE ww.nr_leitstelle = ?;
              `);
              const row = stmt.get(matched_permission);
              if (row) {
                permissions += "," + row.permission;
              }
            }

            // Berechtigungen mit Wache vergleichen (Präfix), wenn gefunden, dann true, sonst false
            const found = permissions_to_list(permissions).some((p) => wache_nr.toString().startsWith(p));
            if (found) {
              resolve(true);
            } else {
              resolve(false);
            }
          }
        }
      } catch (error) {
        reject(
          new Error("Fehler beim Überprüfen der Berechtigungen eines Benutzers für eine Rückmeldung. " + socket.id + " " + wache_nr + " " + error)
        );
      }
    });
  };

  const db_rmld_check_einsatz = (rmld_obj) => {
    return new Promise((resolve, reject) => {
      try {
        // UUID mittels Einsatznummer oder UUID abgleichen
        if (rmld_obj.einsatznummer && !rmld_obj.waip_uuid) {
          var stmt = db.prepare(`SELECT e.uuid FROM waip_einsaetze e WHERE e.els_einsatznummer = ? ;`);
          var parameter = rmld_obj.einsatznummer;
        } else {
          var stmt = db.prepare(`SELECT e.uuid FROM waip_einsaetze e WHERE e.uuid = ? ;`);
          var parameter = rmld_obj.waip_uuid;
        }
        const row = stmt.get(parameter);
        if (row === undefined) {
          resolve();
        } else {
          resolve(row.uuid);
        }
      } catch (error) {
        reject(new Error("Fehler beim Prüfen eines Einsatzes für eine Rückmeldung. " + rmld_obj + error));
      }
    });
  };

  // einzelne Rückmeldung speichern, waip_uuid wurde vorher von db_rmld_check_einsatz ermittelt
  const db_rmld_single_save = (rmld_obj, waip_uuid) => {
    return new Promise((resolve, reject) => {
      try {
        // wenn keine Einsatznummer WAIP-Uuid gesetzt ist, einen Fehler ausgeben
        if (!rmld_obj.einsatznummer && !rmld_obj.waip_uuid) {
          throw "Einsatznummer oder WAIP-Uuid muss gesetzt sein!";
        }

        // if rmld_obj.response_alias is not set, then set to null
        if (!rmld_obj.response_alias) {
          rmld_obj.response_alias = null;
        }

        // if rmld_obj.rmld_address is not set, then set to null
        if (!rmld_obj.rmld_address) {
          rmld_obj.rmld_address = null;
        }

        // if rmld_obj.response_role is not set, then set to null
        if (!rmld_obj.response_role) {
          rmld_obj.response_role = null;
        }

        // Verschiedenen Funktionen innerhalb der Rückmeldungen auf 1 oder 0 setzen
        if (rmld_obj.response_capability_agt) {
          rmld_obj.response_capability_agt = 1;
        } else {
          rmld_obj.response_capability_agt = 0;
        }
        if (rmld_obj.response_capability_ma) {
          rmld_obj.response_capability_ma = 1;
        } else {
          rmld_obj.response_capability_ma = 0;
        }
        if (rmld_obj.response_capability_fzf) {
          rmld_obj.response_capability_fzf = 1;
        } else {
          rmld_obj.response_capability_fzf = 0;
        }
        if (rmld_obj.response_capability_med) {
          rmld_obj.response_capability_med = 1;
        } else {
          rmld_obj.response_capability_med = 0;
        }

        // if rmld_obj.time_arrival is not set, then set to null
        if (!rmld_obj.time_arrival) {
          rmld_obj.time_arrival = null;
        }

        // if rmld_obj.type_decision is not set, then set to null
        if (!rmld_obj.type_decision) {
          rmld_obj.type_decision = null;
        }

        // if rmld_obj.time_decision is not set, then set to null
        if (!rmld_obj.time_decision) {
          rmld_obj.time_decision = null;
        }

        // if rmld_obj.time_receive is not set, then set to null
        if (!rmld_obj.time_receive) {
          rmld_obj.time_receive = null;
        }

        // if rmld_obj.wache_nr is not set, then set to null
        if (!rmld_obj.wache_nr) {
          rmld_obj.wache_nr = null;
        }

        // if rmld_obj.wache_nr is number, convert to string
        if (typeof rmld_obj.wache_nr === "number") {
          rmld_obj.wache_nr = rmld_obj.wache_nr.toString();
        }

        // Abfrage für Insert / Replace vorbereiten
        const stmt = db.prepare(`
            INSERT OR REPLACE INTO waip_rueckmeldungen (
              id, waip_uuid, rmld_uuid, rmld_alias, rmld_address, rmld_role, 
              rmld_capability_agt, rmld_capability_ma, rmld_capability_fzf, rmld_capability_med,
              time_receive, type_decision, time_decision, time_arrival, wache_id, wache_nr, wache_name)
            VALUES (
              (SELECT id FROM waip_rueckmeldungen WHERE rmld_uuid = ?),
              ?,
              ?,
              ?,
              ?,
              ?,
              ?,
              ?,
              ?,
              ?,
              ?,
              ?,
              ?,
              ?,
              (SELECT id FROM waip_wachen WHERE nr_wache = ?),
              (SELECT nr_wache FROM waip_wachen WHERE nr_wache = ?),
              (SELECT name_wache FROM waip_wachen WHERE nr_wache = ?)
            ); 
          `);

        // Daten in Datenbank speichern
        const info = stmt.run(
          rmld_obj.response_uuid,
          waip_uuid,
          rmld_obj.response_uuid,
          rmld_obj.response_alias,
          rmld_obj.response_address,
          rmld_obj.response_role,
          rmld_obj.response_capability_agt,
          rmld_obj.response_capability_ma,
          rmld_obj.response_capability_fzf,
          rmld_obj.response_capability_med,
          rmld_obj.time_receive,
          rmld_obj.type_decision,
          rmld_obj.time_decision,
          rmld_obj.time_arrival,
          rmld_obj.wache_nr,
          rmld_obj.wache_nr,
          rmld_obj.wache_nr
        );

        resolve(rmld_obj.response_uuid);
      } catch (error) {
        reject(new Error("Fehler beim verarbeiten einer Rückmeldung. " + rmld_obj + error));
      }
    });
  };

  // bestimmte Rückmeldungen zu einem Einsatz einer Wache laden
  const db_rmlds_get_for_wache = (wachen_nr, waip_id, arr_rmld_uuid) => {
    return new Promise((resolve, reject) => {
      try {
        // wachen_nr muss 2, 4 oder 6 Zeichen lang sein
        let len = wachen_nr.toString().length;
        if (len != 1 && len != 2 && len != 4 && len != 6 && len == null) {
          throw `Wachennummer ${wachen_nr} hat keine valide Länge (1, 2, 4 oder 6)!`;
        }

        // Filter für Wachen-Nummer vorbereiten
        let wache_sql_filter = `AND wache_id IN (SELECT id FROM waip_wachen WHERE nr_wache LIKE ${wachen_nr} || '%') `;

        // wenn wachen_nr 0, dann % fuer Abfrage festlegen
        if (parseInt(wachen_nr) == 0) {
          wache_sql_filter = `AND wache_id IN (SELECT id FROM waip_wachen WHERE nr_wache LIKE '%') `;
        }

        // wenn die Wachen-ID 1 bis 5 ist, handelt es sich um eine Leitstelle
        if (wachen_nr.toString().length === 1 && parseInt(wachen_nr) >= 1 && parseInt(wachen_nr) <= 5) {
          wache_sql_filter = `AND wache_id IN (SELECT id FROM waip_wachen WHERE nr_leitstelle LIKE ${wachen_nr}) `;
        }

        // Abfrage für Rückmeldungen arr_rmld_uuid, in abhängigkeit ob arr_rmld_uuid gesetzt
        if (arr_rmld_uuid) {
          const stmt = db.prepare(`
            SELECT * 
            FROM waip_rueckmeldungen 
            WHERE waip_uuid = (SELECT uuid FROM waip_einsaetze WHERE ID = ?)
            ${wache_sql_filter}
            AND type_decision = ? 
            AND rmld_uuid IN (SELECT value FROM json_each(?));
          `);

          const rows = stmt.all(waip_id, "accept", JSON.stringify(arr_rmld_uuid));

          if (rows.length === 0) {
            resolve(null);
          } else {
            resolve(rows);
          }
        } else {
          const stmt = db.prepare(`
            SELECT * 
            FROM waip_rueckmeldungen 
            WHERE waip_uuid = (SELECT uuid FROM waip_einsaetze WHERE ID = ?)
            ${wache_sql_filter}
            AND type_decision = ? ;
          `);

          const rows = stmt.all(waip_id, "accept");

          if (rows.length === 0) {
            resolve(null);
          } else {
            resolve(rows);
          }
        }
      } catch (error) {
        reject(new Error("Fehler beim laden von Rückmeldungen. " + wachen_nr + waip_id + arr_rmld_uuid + error));
      }
    });
  };

  // Benutzer-Objekt für Authorisierung aus der Datenbank laden
  const auth_deserializeUser = (id) => {
    return new Promise((resolve, reject) => {
      try {
        const stmt = db.prepare(`
          SELECT 
            id, 
            user, 
            permissions,
            COALESCE(rollen, '') AS rollen,
            (SELECT config_value FROM waip_user_config WHERE user_id = ? AND config_type = 'resetcounter') reset_counter
          FROM waip_user 
          WHERE id = ?;
        `);
        const row = stmt.get(id, id);
        if (row === undefined) {
          resolve(null);
        } else {
          resolve(row);
        }
      } catch (error) {
        reject(new Error("Fehler bei auth_deserializeUser. " + id + error));
      }
    });
  };

  // Authorisierung über IP-Adresse
  const auth_ipstrategy = (profile_ip) => {
    return new Promise((resolve, reject) => {
      try {
        const stmt = db.prepare(`
          SELECT user, id FROM waip_user WHERE ip_address = ?;
        `);
        const row = stmt.get(profile_ip);
        if (row === undefined) {
          resolve(null);
        } else {
          resolve(row);
        }
      } catch (error) {
        reject(new Error("Fehler bei auth_ipstrategy. " + profile_ip + error));
      }
    });
  };

  // Abfrage des verschlüsselten Passwords zum Abgleich
  const auth_localstrategy_cryptpassword = (user) => {
    return new Promise((resolve, reject) => {
      try {
        // extern = 1: Konto ist mit Keycloak verknüpft und darf sich nicht per Passwort anmelden
        const stmt = db.prepare(`
          SELECT
            u.password,
            EXISTS (SELECT 1 FROM waip_user_credentials c WHERE c.user_id = u.id AND c.provider IS NOT NULL) AS extern
          FROM waip_user u WHERE u.user = ?;
        `);
        const row = stmt.get(user);
        if (row === undefined) {
          resolve(null);
        } else {
          resolve(row);
        }
      } catch (error) {
        reject(new Error("Fehler bei auth_localstrategy_cryptpassword. " + user + error));
      }
    });
  };

  // User und Id für Authorisierung
  const auth_localstrategy_userid = (user) => {
    return new Promise((resolve, reject) => {
      try {
        const stmt = db.prepare(`
          SELECT user, id FROM waip_user WHERE user = ?;
        `);
        const row = stmt.get(user);
        if (row === undefined) {
          resolve(null);
        } else {
          resolve(row);
        }
      } catch (error) {
        reject(new Error("Fehler bei auth_localstrategy_userid. " + user + error));
      }
    });
  };

  // Authorisierung mittels Client-Zertifikat (CN)
  const auth_certstrategy_userid = (cn) => {
    return new Promise(async (resolve, reject) => {
      try {
        const auth_regex = app_cfg.global.authRegex || "([a-zA-Z0-9_.-]+)"; // Default Regex falls nicht gesetzt
        const a_regex = new RegExp(auth_regex);
        const a_match = cn.match(a_regex);

        if (!a_match) {
          // Abbruch, Nutzername nicht ermittelbar
          resolve(null);
        } else {
          // prüfen ob CN als User bereits in Datenbank enthalten ist
          const user_name = a_match[0];

          // User aus DB abfragen
          const user_obj = await auth_localstrategy_userid(user_name);

          // mit Keycloak verknüpfte Konten nie per Zertifikat anmelden (gleicher Name, anderer Mensch möglich)
          if (user_obj !== null && auth_user_ist_extern(user_obj.id)) {
            resolve(null);
            return;
          }

          if (user_obj !== null) {
            // User in DB gefunden, zurückgeben
            resolve(user_obj);
          } else {
            // User nicht in DB gefunden, neuen User anlegen
            let permissions = "keine";

            // Berechtigung aus CN ermitteln
            const rights_regex = app_cfg.global.rightsRegex || "([a-zA-Z0-9_.-]+)"; // Default Regex falls nicht gesetzt
            const r_regex = new RegExp(rights_regex);
            const r_match = cn.match(r_regex);
            // Berechtigung setzen
            if (r_match) {
              permissions = r_match[1];
            }

            // User anlegen
            await auth_create_new_user(user_name, null, "Nutzer mit Zertifikat", permissions, null);

            // User-Objekt abfragen
            const user_obj = await auth_localstrategy_userid(user_name);

            // User zurueckgeben
            resolve(user_obj);
          }
        }
      } catch (error) {
        reject(new Error("Fehler bei auth_certstrategy_userid. " + cn + error));
      }
    });
  };

  // sicherstellen das User Rechte für die API hat
  const auth_ensureApi = (id) => {
    return new Promise((resolve, reject) => {
      try {
        const stmt = db.prepare(`
          SELECT permissions FROM waip_user WHERE id = ?;
        `);
        const row = stmt.get(id);

        if (row === undefined) {
          resolve(false);
        } else {
          if (row.permissions == "api") {
            resolve(true);
          } else {
            resolve(false);
          }
        }
      } catch (error) {
        reject(new Error("Fehler bei auth_ensureApi. " + id + error));
      }
    });
  };

  // sicherstellen das User Admin-Rechte hat
  const auth_ensureAdmin = (id) => {
    return new Promise((resolve, reject) => {
      try {
        const stmt = db.prepare(`
          SELECT permissions FROM waip_user WHERE id = ?;
        `);
        const row = stmt.get(id);
        if (row === undefined) {
          resolve(false);
        } else {
          if (row.permissions == "admin") {
            resolve(true);
          } else {
            resolve(false);
          }
        }
      } catch (error) {
        reject(new Error("Fehler bei auth_ensureAdmin. " + id + error));
      }
    });
  };

  // sicherstellen, dass der Benutzer Stammdaten pflegen darf (Administrator oder Zusatzrolle "datenpflege")
  const auth_ensureDatenpflege = (id) => {
    try {
      const row = db.prepare(`SELECT permissions, COALESCE(rollen, '') AS rollen FROM waip_user WHERE id = ?;`).get(id);
      if (!row) return false;
      return row.permissions === "admin" || row.rollen.split(",").includes("datenpflege");
    } catch (error) {
      throw new Error("Fehler bei auth_ensureDatenpflege. " + id + error);
    }
  };

  /* ##### Wachen-Admin und Alarmmonitor-Übersicht (Version 2.2.4) ##### */

  // Benutzer, die ein Wachen-Admin verwalten darf: keine Administratoren/API-Benutzer und keine Benutzer mit
  // Zusatzrollen (andere Wachen-Admins, Datenpfleger). Gilt bei jeder Abfrage, nicht nur beim Zuweisen, damit
  // eine später vergebene Rolle die Zuständigkeit sofort aufhebt.
  const VERWALTBAR_SQL = `u.permissions NOT IN ('admin', 'api') AND COALESCE(u.rollen, '') = ''`;

  // Darf der Benutzer die Seite „Alarmmonitore“ öffnen? "admin" (alle Monitore), "wachenadmin" (zugewiesene) oder false
  const auth_monitore_recht = (id) => {
    try {
      const row = db.prepare(`SELECT permissions, COALESCE(rollen, '') AS rollen FROM waip_user WHERE id = ?;`).get(id);
      if (!row) return false;
      if (row.permissions === "admin") return "admin";
      return row.rollen.split(",").includes("wachenadmin") ? "wachenadmin" : false;
    } catch (error) {
      throw new Error("Fehler bei auth_monitore_recht. " + id + error);
    }
  };

  // IDs der Benutzer, die ein Wachen-Admin verwalten darf (Administrator: alle verwaltbaren Benutzer)
  const db_monitore_verwaltbar_ids = (verwalter_id) => {
    const recht = auth_monitore_recht(verwalter_id);
    if (!recht) return [];
    const rows =
      recht === "admin"
        ? db.prepare(`SELECT u.id FROM waip_user u WHERE ${VERWALTBAR_SQL};`).all()
        : db
            .prepare(`
              SELECT u.id FROM waip_user_zustaendig z
              JOIN waip_user u ON u.id = z.user_id
              WHERE z.verwalter_id = ? AND u.id <> z.verwalter_id AND ${VERWALTBAR_SQL};
            `)
            .all(verwalter_id);
    return rows.map((r) => r.id);
  };

  // Darf verwalter_id den Benutzer user_id verwalten? (frisch aus der DB, bei jeder Aktion zu prüfen)
  const db_monitore_darf_verwalten = (verwalter_id, user_id) => {
    const id = Number(user_id);
    if (!Number.isInteger(id) || id <= 0) return false;
    return db_monitore_verwaltbar_ids(verwalter_id).includes(id);
  };

  // Zuständigkeiten aller Wachen-Admins: { verwalter_id: [user_id, ...] } (Benutzerverwaltung)
  const db_zustaendig_alle = () => {
    const ergebnis = {};
    for (const r of db.prepare(`SELECT verwalter_id, user_id FROM waip_user_zustaendig ORDER BY verwalter_id, user_id;`).all()) {
      (ergebnis[r.verwalter_id] = ergebnis[r.verwalter_id] || []).push(r.user_id);
    }
    return ergebnis;
  };

  // Zuständigkeiten eines Wachen-Admins ersetzen; nur verwaltbare Benutzer (nicht er selbst) werden übernommen.
  // Rückgabe: Anzahl gespeicherter Zuständigkeiten
  const db_zustaendig_setzen = (verwalter_id, user_ids) => {
    const erlaubt = new Set(db.prepare(`SELECT u.id FROM waip_user u WHERE ${VERWALTBAR_SQL};`).all().map((r) => r.id));
    const ids = [...new Set([].concat(user_ids || []).map(Number))].filter((id) => Number.isInteger(id) && id !== Number(verwalter_id) && erlaubt.has(id));
    const setzen = db.transaction(() => {
      db.prepare(`DELETE FROM waip_user_zustaendig WHERE verwalter_id = ?;`).run(verwalter_id);
      const einfuegen = db.prepare(`INSERT INTO waip_user_zustaendig (verwalter_id, user_id) VALUES (?, ?);`);
      for (const id of ids) einfuegen.run(verwalter_id, id);
    });
    setzen();
    return ids.length;
  };

  // Alarmmonitor eines angemeldeten Benutzers als gesehen vermerken (Aufruf, Session-Erneuerung, Trennen)
  const db_monitor_gesehen = (user_id, wache_nr, ip) => {
    if (!user_id || wache_nr === undefined || wache_nr === null) return;
    db.prepare(`
      INSERT INTO waip_monitore (user_id, wache_nr, letzte_ip) VALUES (?, ?, ?)
      ON CONFLICT (user_id, wache_nr) DO UPDATE SET
        letzte_ip = COALESCE(excluded.letzte_ip, letzte_ip),
        zuletzt_gesehen = DATETIME(CURRENT_TIMESTAMP, 'LOCALTIME');
    `).run(user_id, String(wache_nr).slice(0, 32), ip ? String(ip).slice(0, 64) : null);
  };

  // gemerkten Alarmmonitor entfernen (z.B. Probeaufruf); er erscheint wieder, sobald er sich erneut verbindet
  const db_monitor_entfernen = (user_id, wache_nr) => {
    return db.prepare(`DELETE FROM waip_monitore WHERE user_id = ? AND wache_nr = ?;`).run(user_id, String(wache_nr)).changes;
  };

  // Alarmmonitore, die sich 90 Tage nicht gemeldet haben, vergessen
  const MONITORE_VERGESSEN_TAGE = 90;
  const db_monitore_aufraeumen = () => {
    return db
      .prepare(`DELETE FROM waip_monitore WHERE zuletzt_gesehen < DATETIME('now', 'localtime', ?);`)
      .run(`-${MONITORE_VERGESSEN_TAGE} days`).changes;
  };

  // Übersicht der Alarmmonitore für die Seite „Alarmmonitore“: je verwaltbarem Benutzer die gemerkten und die
  // gerade verbundenen Monitore (/waip), gruppiert nach aufgerufener Nummer. Keine Socket-IDs, Einsatz-IDs
  // oder Netzkopplung (Wachen-Admins sehen nur, ob und wo ein Monitor läuft).
  const db_monitore_uebersicht = async (verwalter_id) => {
    const ids = db_monitore_verwaltbar_ids(verwalter_id);
    if (ids.length === 0) return [];
    const platzhalter = ids.map(() => "?").join(",");
    const benutzer = db
      .prepare(`SELECT id, user, COALESCE(description, '') AS description, permissions FROM waip_user WHERE id IN (${platzhalter}) ORDER BY user COLLATE NOCASE;`)
      .all(...ids);
    const gemerkt = db.prepare(`SELECT user_id, wache_nr, letzte_ip, erstmals, zuletzt_gesehen FROM waip_monitore WHERE user_id IN (${platzhalter});`).all(...ids);
    const verbunden = db
      .prepare(`
        SELECT user_id, client_room, client_ips, client_status, connect_time
        FROM waip_clients
        WHERE client_nsp = '/waip' AND user_id IN (${platzhalter})
        ORDER BY connect_time;
      `)
      .all(...ids);

    // Namen der Leitstellen, Kreise, Träger und Wachen wie auf der Auswahlseite
    const namen = new Map();
    try {
      for (const w of await db_wache_get_all()) if (!namen.has(String(w.nr))) namen.set(String(w.nr), w.name);
    } catch (e) {
      // ohne Namen weiter, es wird dann nur die Nummer angezeigt
    }

    const nach_benutzer = new Map(benutzer.map((b) => [b.id, { ...b, monitore: new Map() }]));
    const monitor = (user_id, nr) => {
      const b = nach_benutzer.get(user_id);
      const schluessel = String(nr);
      if (!b.monitore.has(schluessel)) {
        b.monitore.set(schluessel, { wache_nr: schluessel, wache_name: namen.get(schluessel) || null, letzte_ip: null, erstmals: null, zuletzt_gesehen: null, verbindungen: [] });
      }
      return b.monitore.get(schluessel);
    };
    for (const g of gemerkt) Object.assign(monitor(g.user_id, g.wache_nr), { letzte_ip: g.letzte_ip ? String(g.letzte_ip).replace(/^::ffff:/, "") : null, erstmals: g.erstmals, zuletzt_gesehen: g.zuletzt_gesehen });
    for (const v of verbunden) {
      // Sockets, die noch keinen Alarmmonitor aufgerufen haben (kein Raum), zählen nicht
      if (v.client_room === null || v.client_room === undefined || v.client_room === "") continue;
      monitor(v.user_id, v.client_room).verbindungen.push({
        ip: String(v.client_ips || "").split(",")[0].trim().replace(/^::ffff:/, "") || null,
        seit: v.connect_time,
        einsatz: v.client_status !== "Standby",
      });
    }

    return [...nach_benutzer.values()].map((b) => {
      const monitore = [...b.monitore.values()].sort((x, y) => y.verbindungen.length - x.verbindungen.length || String(y.zuletzt_gesehen || "").localeCompare(String(x.zuletzt_gesehen || "")));
      return {
        id: b.id,
        user: b.user,
        description: b.description,
        permissions: b.permissions,
        monitore: monitore,
        online: monitore.reduce((n, m) => n + m.verbindungen.length, 0),
        nummern_online: monitore.filter((m) => m.verbindungen.length > 0).length,
      };
    });
  };

  // Beschreibung eines Benutzers ändern (Wachen-Admin, Seite „Alarmmonitore“)
  const db_user_set_beschreibung = (user_id, beschreibung) => {
    return db.prepare(`UPDATE waip_user SET description = ? WHERE id = ?;`).run(String(beschreibung || "").trim().slice(0, 200), user_id).changes;
  };

  // Neuen User anlegen. optionen.rechte_modus: "ergaenzen"/"ersetzen", optionen.anmeldung: { provider, sub }
  // verknüpft das neue Konto gleich mit Keycloak (z.B. vorab angelegt, bevor sich der Benutzer erstmals anmeldet)
  const auth_create_new_user = (user, password, description, permissions, ip_address, rollen = "", optionen = {}) => {
    return new Promise((resolve, reject) => {
      try {
        // Prüfen ob User bereits in Datenbank vorhanden
        const stmt1 = db.prepare(`
          SELECT user FROM waip_user WHERE user = ?
        `);
        const row1 = stmt1.get(user);

        // wenn User bereits vorhanden, dann Error ausgeben
        if (row1 !== undefined) {
          throw new Error("Es existiert bereits ein Benutzer mit diesem Namen! " + user);
        }

        const rechte_modus = optionen.rechte_modus === "ersetzen" ? "ersetzen" : "ergaenzen";
        const anlegen = db.transaction(() => {
          const info = db
            .prepare(`
              INSERT INTO waip_user (
                user,
                password,
                description,
                permissions,
                permissions_lokal,
                permissions_extern,
                rechte_modus,
                ip_address,
                rollen
              ) VALUES (?, ?, ?, ?, ?, '', ?, ?, ?);
            `)
            .run(user, password, description, rechte_wirksam(permissions, "", rechte_modus), permissions, rechte_modus, ip_address, rollen);
          if (optionen.anmeldung) {
            verknuepfung_setzen(info.lastInsertRowid, optionen.anmeldung);
          }
          return info.lastInsertRowid;
        });
        resolve(anlegen());
      } catch (error) {
        if (error.code === "VERKNUEPFUNG_BELEGT") return reject(error);
        reject(new Error("Fehler beim Anlegen eines neuen Users. " + user + error));
      }
    });
  };

  // ist das Konto mit Keycloak verknüpft?
  const auth_user_ist_extern = (user_id) => {
    return db.prepare(`SELECT 1 FROM waip_user_credentials WHERE user_id = ? AND provider IS NOT NULL`).get(user_id) !== undefined;
  };

  // Keycloak-Verknüpfung eines Benutzers setzen (anmeldung = { provider, sub }) oder entfernen (anmeldung = null).
  // Nur innerhalb einer Transaktion aufrufen. Ist die Keycloak-ID schon einem anderen Benutzer zugeordnet, wird ein
  // Fehler mit code "VERKNUEPFUNG_BELEGT" und dem Namen dieses Benutzers geworfen.
  const verknuepfung_setzen = (user_id, anmeldung) => {
    if (anmeldung) {
      const belegt = db
        .prepare(`
          SELECT u.user FROM waip_user_credentials c JOIN waip_user u ON u.id = c.user_id
          WHERE c.provider = ? AND c.external_id = ? AND c.user_id <> ?;
        `)
        .get(anmeldung.provider, anmeldung.sub, user_id);
      if (belegt) {
        const fehler = new Error(`Die Keycloak-ID ist bereits mit dem Benutzer '${belegt.user}' verknüpft.`);
        fehler.code = "VERKNUEPFUNG_BELEGT";
        throw fehler;
      }
    }
    const bisher = db.prepare(`SELECT provider, external_id FROM waip_user_credentials WHERE user_id = ? AND provider IS NOT NULL`).get(user_id);
    const unveraendert = bisher && anmeldung && bisher.provider === anmeldung.provider && bisher.external_id === anmeldung.sub;
    if (unveraendert) return;
    db.prepare(`DELETE FROM waip_user_credentials WHERE user_id = ? AND provider IS NOT NULL`).run(user_id);
    if (anmeldung) {
      db.prepare(`INSERT INTO waip_user_credentials (user_id, provider, external_id) VALUES (?, ?, ?)`).run(user_id, anmeldung.provider, anmeldung.sub);
      // ohne Verknüpfung gab es keine Rechte aus Keycloak; ein verknüpftes Konto meldet sich nur noch über Keycloak an
      db.prepare(`UPDATE waip_user SET password = NULL WHERE id = ?`).run(user_id);
    }
    // Rechte aus dem bisherigen Keycloak-Konto gelten nicht weiter, die neuen kommen beim nächsten Login
    db.prepare(`UPDATE waip_user SET permissions_extern = '', extern_aktualisiert = NULL WHERE id = ?`).run(user_id);
  };

  // Anmeldung über Keycloak: verknüpftes Konto suchen oder neu anlegen und die Wachen-Rechte aus Keycloak
  // übernehmen. daten = { provider, provider_name, sub, benutzername, name, wachen: ["5201", "66"] }
  // Rückgabe: { id, user, neu, rechte_vorher, rechte }
  const auth_oidc_anmelden = (daten) => {
    try {
      const anmelden = db.transaction(() => {
        let row = db
          .prepare(`
            SELECT u.id, u.user, u.permissions FROM waip_user_credentials c JOIN waip_user u ON u.id = c.user_id
            WHERE c.provider = ? AND c.external_id = ?;
          `)
          .get(daten.provider, daten.sub);
        let neu = false;
        if (!row) {
          // freien Benutzernamen suchen: Keycloak-Name, bei Gleichheit mit einem bestehenden Konto "name@provider"
          const basis = String(daten.benutzername || daten.sub).trim().slice(0, 100);
          const frei = (name) => db.prepare(`SELECT 1 FROM waip_user WHERE user = ?`).get(name) === undefined;
          let name = basis;
          for (let i = 1; !frei(name); i++) {
            name = i === 1 ? `${basis}@${daten.provider}` : `${basis}@${daten.provider}-${i}`;
          }
          const beschreibung = `Keycloak (${daten.provider_name})` + (daten.name ? `: ${daten.name}` : "");
          const info = db
            .prepare(`
              INSERT INTO waip_user (user, password, description, permissions, permissions_lokal, permissions_extern, rechte_modus, ip_address, rollen)
              VALUES (?, NULL, ?, 'keine', '', '', 'ergaenzen', NULL, '');
            `)
            .run(name, beschreibung);
          db.prepare(`INSERT INTO waip_user_credentials (user_id, provider, external_id) VALUES (?, ?, ?)`).run(info.lastInsertRowid, daten.provider, daten.sub);
          row = { id: info.lastInsertRowid, user: name, permissions: "keine" };
          neu = true;
        }
        const extern = [...new Set(daten.wachen)].join(",");
        const u = db.prepare(`SELECT COALESCE(permissions_lokal, permissions) AS lokal, rechte_modus FROM waip_user WHERE id = ?`).get(row.id);
        const rechte = rechte_wirksam(u.lokal, extern, u.rechte_modus);
        db.prepare(`
          UPDATE waip_user SET permissions_extern = ?, permissions = ?, extern_aktualisiert = DATETIME(CURRENT_TIMESTAMP, 'LOCALTIME') WHERE id = ?;
        `).run(extern, rechte, row.id);
        return { id: row.id, user: row.user, neu: neu, rechte_vorher: neu ? null : row.permissions, rechte: rechte };
      });
      return anmelden();
    } catch (error) {
      throw new Error("Fehler bei auth_oidc_anmelden. " + daten.provider + " " + error);
    }
  };

  // einen Nutzer aus der Datebank löschen
  const auth_deleteUser = (user_id) => {
    return new Promise((resolve, reject) => {
      try {
        // Credentials loeschen
        const stmt1 = db.prepare(`
          DELETE FROM waip_user_credentials WHERE user_id = ?;
        `);
        stmt1.run(user_id);
        // Config loeschen
        const stmt2 = db.prepare(`
          DELETE FROM waip_user_config WHERE user_id = ?;
        `);
        stmt2.run(user_id);
        // Zuständigkeiten (als Wachen-Admin oder als verwalteter Monitor) und bekannte Monitore loeschen
        db.prepare(`DELETE FROM waip_user_zustaendig WHERE verwalter_id = ? OR user_id = ?;`).run(user_id, user_id);
        db.prepare(`DELETE FROM waip_monitore WHERE user_id = ?;`).run(user_id);
        // Nutzer loeschen
        const stmt3 = db.prepare(`
          DELETE FROM waip_user WHERE id = ?;
        `);
        const info = stmt3.run(user_id);
        if (info === undefined) {
          resolve(null);
        } else {
          resolve(info.changes);
        }
      } catch (error) {
        reject(new Error("Fehler bei auth_deleteUser. " + user_id + error));
      }
    });
  };

  // einen Nutzer in der Datenbank bearbeiten. felder = { password_hash (null = unverändert), description,
  // permissions_lokal, ip_address, rollen, rechte_modus, anmeldung ({ provider, sub } oder null = Wachalarm) }
  const auth_editUser = (id, felder) => {
    return new Promise((resolve, reject) => {
      try {
        const rechte_modus = felder.rechte_modus === "ersetzen" ? "ersetzen" : "ergaenzen";
        const bearbeiten = db.transaction(() => {
          const info = db
            .prepare(`
              UPDATE waip_user SET
                password = COALESCE(?, password),
                description = ?,
                permissions_lokal = ?,
                rechte_modus = ?,
                ip_address = ?,
                rollen = ?
              WHERE id = ?;
            `)
            .run(felder.password_hash, felder.description, felder.permissions_lokal, rechte_modus, felder.ip_address, felder.rollen, id);
          if (info.changes === 0) return 0;
          verknuepfung_setzen(id, felder.anmeldung);
          const u = db.prepare(`SELECT permissions_lokal, permissions_extern FROM waip_user WHERE id = ?`).get(id);
          db.prepare(`UPDATE waip_user SET permissions = ? WHERE id = ?`).run(rechte_wirksam(u.permissions_lokal, u.permissions_extern, rechte_modus), id);
          return info.changes;
        });
        resolve(bearbeiten());
      } catch (error) {
        if (error.code === "VERKNUEPFUNG_BELEGT") return reject(error);
        reject(new Error("Fehler bei auth_editUser. " + id + error));
      }
    });
  };

  // einen Nutzer in der Datenbank anhand seiner ID suchen
  const auth_getUser = (user_id) => {
    return new Promise((resolve, reject) => {
      try {
        const stmt = db.prepare(`
          SELECT id, user, description FROM waip_user WHERE id = ?;
        `);
        const row = stmt.get(user_id);
        if (row === undefined) {
          resolve(null);
        } else {
          resolve(row);
        }
      } catch (error) {
        reject(new Error("Fehler bei auth_getUser. " + user_id + error));
      }
    });
  };

  // die Alarmmonitore fuer einen Nutzer laden
  const db_get_user_waips = (user_id) => {
    return new Promise(async (resolve, reject) => {
      try {
        // Permission fuer Nutzer laden
        const stmt = db.prepare(`
          SELECT permissions FROM waip_user WHERE id = ?;
        `);
        const user_permissions = stmt.get(user_id);
        if (user_permissions === undefined) {
          resolve(null);
        } else {
          let arr_user_waips = [];
          let has_waips = false;
          // wenn user_permissions nur eine Nummer ist, dann diese als Array zurückgeben
          if (user_permissions.permissions.match(/^[0-9]+$/)) {
            arr_user_waips.push(user_permissions);
            has_waips = true;
          }
          // wenn user_permissions mehrere Nummern sind, dann diese als Array zurückgeben
          if (user_permissions.permissions.match(/^[0-9,]+$/)) {
            arr_user_waips = user_permissions.permissions.split(",");
            has_waips = true;
          }
          if (has_waips) {
            // alle Wachen laden
            const alle_wachen = await db_wache_get_all();

            // alle_wachen enthält unteranderem nr_wache, nr_leitstelle, nr_kreis
            // alle_wachen reduzieren um die Wachen-Nummern, welche in arr_user_waips enthalten sind
            const rows = alle_wachen.filter((wache) => {
              return arr_user_waips.some((r) => {
                if (r.length === 1) {
                  // wenn r nur eine Zahl (1-5) dann genau nur diese Zahl vergleichen, sonst startsWith
                  return wache.nr === r;
                }
                // wenn r mehr als eine Zahl, dann mit startsWith vergleichen (12, 123, 1234, 12345, 123456)
                return wache.nr.startsWith(r);
              });
            });
            // gefilterte Wachen zurückgeben
            resolve(rows);
          } else {
            // null zurückgeben wenn kein Wachenrecht gefunden
            resolve(null);
          }
        }
      } catch (error) {
        reject(new Error("Fehler bei db_get_user_waips. " + user_id + error));
      }
    });
  };

  // die Einsaetze fuer einen Nutzer laden
  const db_get_user_dbrds = (user_id) => {
    return new Promise(async (resolve, reject) => {
      try {
        // Permission fuer Nutzer laden
        const stmt = db.prepare(`
          SELECT permissions FROM waip_user WHERE id = ?;
        `);
        const user_permissions = stmt.get(user_id);
        if (user_permissions === undefined) {
          resolve(null);
        } else {
          let arr_user_waips = [];
          let has_waips = false;
          // wenn user_permissions nur eine Nummer ist, dann diese als Array zurückgeben
          if (user_permissions.permissions.match(/^[0-9]+$/)) {
            arr_user_waips.push(user_permissions);
            has_waips = true;
          }
          // wenn user_permissions mehrere Nummern sind, dann diese als Array zurückgeben
          if (user_permissions.permissions.match(/^[0-9,]+$/)) {
            arr_user_waips = user_permissions.permissions.split(",");
            has_waips = true;
          }
          if (has_waips) {
            // alle vorhanden Einsätze laden
            const alle_einsaetze = await db_einsatz_get_active();

            if (alle_einsaetze) {
              // alle Einsaetze entfernen die nicht zur Berechtigung des Users passen
              const einsatz_l = alle_einsaetze.filter((einsatz) => {
                return arr_user_waips.some((r) => {
                  return einsatz.l === r;
                });
              });
              const einsatz_a = alle_einsaetze.filter((einsatz) => {
                return arr_user_waips.some((r) => {
                  return einsatz.a === r;
                });
              });
              const einsatz_b = alle_einsaetze.filter((einsatz) => {
                return arr_user_waips.some((r) => {
                  return einsatz.b === r;
                });
              });
              const einsatz_c = alle_einsaetze.filter((einsatz) => {
                return arr_user_waips.some((r) => {
                  return einsatz.c === r;
                });
              });
              // übergebe alle einsätze die rausgefiltert wurden
              resolve([...new Set([...einsatz_l, ...einsatz_a, ...einsatz_b, ...einsatz_c])]);
            } else {
              resolve(null);
            }
          } else {
            // null zurückgeben wenn kein Wachenrecht gefunden
            resolve(null);
          }
        }
      } catch (error) {
        reject(new Error("Fehler bei db_get_user_dbrds. " + user_id + error));
      }
    });
  };

  // Alle Wachen laden
  const db_wachen_get_all_full = () => {
    return new Promise((resolve, reject) => {
      try {
        const stmt = db.prepare(`SELECT * FROM waip_wachen ORDER BY nr_wache ASC;`);
        const rows = stmt.all();
        resolve(rows);
      } catch (error) {
        reject(new Error("Fehler beim Laden aller Wachen. " + error));
      }
    });
  };

  // Schalter "Rettungswache" aus dem Formular: "1" = ja, "0" = nein, sonst NULL = automatisch nach Nummer
  const rettungswache_wert = (wert) => (wert === "1" ? 1 : wert === "0" ? 0 : null);

  // Wache bearbeiten
  const db_wache_update = (wache) => {
    return new Promise((resolve, reject) => {
      try {
        const stmt = db.prepare(`
        UPDATE waip_wachen SET
          nr_leitstelle = ?,
          name_leitstelle = ?,
          kfz_leitstelle = ?,
          nr_wache = ?,
          name_wache = ?,
          nr_kreis = ?,
          name_kreis = ?,
          kfz_kreis = ?,
          nr_traeger = ?,
          name_traeger = ?,
          nr_standort = ?,
          nr_abteilung = ?,
          name_beschreibung = ?,
          name_erweiterung = ?,
          wgs84_x = ?,
          wgs84_y = ?,
          aktiv = ?,
          rettungswache = ?
        WHERE id = ?;
      `);
        const info = stmt.run(
          wache.nr_leitstelle,
          wache.name_leitstelle,
          wache.kfz_leitstelle,
          wache.nr_wache,
          wache.name_wache,
          wache.nr_kreis,
          wache.name_kreis,
          wache.kfz_kreis,
          wache.nr_traeger,
          wache.name_traeger,
          wache.nr_standort,
          wache.nr_abteilung,
          wache.name_beschreibung,
          wache.name_erweiterung,
          wache.wgs84_x,
          wache.wgs84_y,
          wache.aktiv === "on" ? 1 : 0,
          rettungswache_wert(wache.rettungswache),
          wache.id
        );
        resolve(info.changes);
      } catch (error) {
        reject(new Error("Fehler beim Bearbeiten der Wache. " + error));
      }
    });
  };

  // Wache löschen
  const db_wache_delete = (id) => {
    return new Promise((resolve, reject) => {
      try {
        const stmt = db.prepare(`DELETE FROM waip_wachen WHERE id = ?;`);
        const info = stmt.run(id);
        resolve(info.changes);
      } catch (error) {
        reject(new Error("Fehler beim Löschen der Wache. " + error));
      }
    });
  };

  // Neue Wache anlegen
  const db_wache_create = (wache) => {
    return new Promise((resolve, reject) => {
      try {
        const stmt = db.prepare(`
        INSERT INTO waip_wachen (
          nr_leitstelle,
          name_leitstelle,
          kfz_leitstelle,
          nr_wache,
          name_wache,
          nr_kreis,
          name_kreis,
          kfz_kreis,
          nr_traeger,
          name_traeger,
          nr_standort,
          nr_abteilung,
          name_beschreibung,
          wgs84_x,
          wgs84_y,
          aktiv,
          rettungswache
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        );
      `);
        const info = stmt.run(
          wache.nr_leitstelle,
          wache.name_leitstelle,
          wache.kfz_leitstelle,
          wache.nr_wache,
          wache.name_wache,
          wache.nr_kreis,
          wache.name_kreis,
          wache.kfz_kreis,
          wache.nr_traeger,
          wache.name_traeger,
          wache.nr_standort,
          wache.nr_abteilung,
          wache.name_beschreibung,
          wache.wgs84_x,
          wache.wgs84_y,
          wache.aktiv === "on" ? 1 : 0,
          rettungswache_wert(wache.rettungswache)
        );
        resolve(info.lastInsertRowid);
      } catch (error) {
        reject(new Error("Fehler beim Anlegen einer neuen Wache. " + error));
      }
    });
  };

  // Alle Ersetzungen laden
  const db_replace_get_all_full = () => {
    return new Promise((resolve, reject) => {
      try {
        const stmt = db.prepare(`SELECT * FROM waip_replace ORDER BY rp_typ ASC, rp_input ASC;`);
        const rows = stmt.all();
        resolve(rows);
      } catch (error) {
        reject(new Error("Fehler beim Laden aller Ersetzungen. " + error));
      }
    });
  };

  // Ersetzung bearbeiten
  const db_replace_update = (replace) => {
    return new Promise((resolve, reject) => {
      try {
        const stmt = db.prepare(`
        UPDATE waip_replace SET
          rp_typ = ?,
          rp_input = ?,
          rp_output = ?
        WHERE id = ?;
      `);
        const info = stmt.run(replace.rp_typ, replace.rp_input, replace.rp_output, replace.id);
        resolve(info.changes);
      } catch (error) {
        reject(new Error("Fehler beim Bearbeiten der Ersetzung. " + error));
      }
    });
  };

  // Ersetzung löschen
  const db_replace_delete = (id) => {
    return new Promise((resolve, reject) => {
      try {
        const stmt = db.prepare(`DELETE FROM waip_replace WHERE id = ?;`);
        const info = stmt.run(id);
        resolve(info.changes);
      } catch (error) {
        reject(new Error("Fehler beim Löschen der Ersetzung. " + error));
      }
    });
  };

  // Neue Ersetzung anlegen
  const db_replace_create = (replace) => {
    return new Promise((resolve, reject) => {
      try {
        const stmt = db.prepare(`
        INSERT INTO waip_replace (
          rp_typ,
          rp_input,
          rp_output
        ) VALUES (
          ?, ?, ?
        );
      `);
        const info = stmt.run(replace.rp_typ, replace.rp_input, replace.rp_output);
        resolve(info.lastInsertRowid);
      } catch (error) {
        reject(new Error("Fehler beim Anlegen einer neuen Ersetzung. " + error));
      }
    });
  };

  /* ##### Verknüpfte Wachen (waip_replace, rp_typ 'station_alias') ##### */
  // rp_input = Name der (virtuellen) Wache, wie er beim Einsatzmittel in den Einsatzdaten steht,
  // rp_output = Nummer der echten Wache, auf deren Alarmmonitor die Einsätze erscheinen. Ein Name kann
  // mehreren Wachen zugeordnet sein (je Zuordnung eine Zeile).

  // alle Verknüpfungen, gruppiert nach Name der virtuellen Wache, mit Prüfangaben aus den Wachen-Stammdaten
  const db_wachen_alias_get_all = () => {
    const rows = db
      .prepare(
        `
        SELECT
          r.id,
          r.rp_input AS name,
          r.rp_output AS nr,
          (SELECT w.name_wache FROM waip_wachen w WHERE CAST(w.nr_wache AS TEXT) = r.rp_output ORDER BY w.aktiv DESC LIMIT 1) AS ziel_name,
          (SELECT MAX(w.aktiv) FROM waip_wachen w WHERE CAST(w.nr_wache AS TEXT) = r.rp_output) AS ziel_aktiv,
          (SELECT CAST(w.nr_wache AS TEXT) FROM waip_wachen w WHERE w.name_wache = r.rp_input ORDER BY w.aktiv DESC LIMIT 1) AS stamm_nr,
          (SELECT MAX(w.aktiv) FROM waip_wachen w WHERE w.name_wache = r.rp_input) AS stamm_aktiv,
          (SELECT w.name_wache FROM waip_wachen w WHERE w.name_wache = r.rp_input COLLATE NOCASE ORDER BY w.aktiv DESC LIMIT 1) AS stamm_name_aehnlich
        FROM waip_replace r
        WHERE r.rp_typ = 'station_alias'
        ORDER BY r.rp_input COLLATE NOCASE, r.rp_output;
      `
      )
      .all();

    const gruppen = new Map();
    for (const r of rows) {
      if (!gruppen.has(r.name)) {
        gruppen.set(r.name, {
          name: r.name,
          stamm_nr: r.stamm_nr,
          stamm_aktiv: r.stamm_aktiv === 1,
          // gleicher Name nur in anderer Groß-/Kleinschreibung: trifft beim Einsatz nicht
          stamm_name_aehnlich: !r.stamm_nr && r.stamm_name_aehnlich ? r.stamm_name_aehnlich : null,
          ziele: [],
        });
      }
      gruppen.get(r.name).ziele.push({ id: r.id, nr: r.nr, name: r.ziel_name, aktiv: r.ziel_aktiv === 1, bekannt: r.ziel_name != null });
    }
    return [...gruppen.values()];
  };

  // Verknüpfungen einer virtuellen Wache ersetzen (alter_name leer = neu anlegen). Alle Zeilen des alten
  // Namens werden in einem Zug durch die neuen Zuordnungen ersetzt.
  const db_wachen_alias_speichern = db.transaction((alter_name, name, nummern) => {
    if (alter_name) db.prepare(`DELETE FROM waip_replace WHERE rp_typ = 'station_alias' AND rp_input = ?;`).run(alter_name);
    const stmt = db.prepare(`INSERT INTO waip_replace (rp_typ, rp_input, rp_output) VALUES ('station_alias', ?, ?);`);
    for (const nr of nummern) stmt.run(name, nr);
  });

  // alle Verknüpfungen einer virtuellen Wache löschen, liefert die Anzahl der gelöschten Zuordnungen
  const db_wachen_alias_loeschen = (name) =>
    db.prepare(`DELETE FROM waip_replace WHERE rp_typ = 'station_alias' AND rp_input = ?;`).run(name).changes;

  // Wachen für die Auswahl (ohne Global/Leitstellen-Einträge), aktive zuerst je Nummer
  const db_wachen_alias_auswahl = () =>
    db
      .prepare(
        `
        SELECT CAST(nr_wache AS TEXT) AS nr, name_wache AS name, MAX(aktiv) AS aktiv
        FROM waip_wachen
        WHERE nr_wache IS NOT NULL AND nr_wache != 0 AND name_wache IS NOT NULL AND name_wache != ''
        GROUP BY nr_wache, name_wache
        ORDER BY nr_wache;
      `
      )
      .all();

  /* ##### Standby-Widgets: Wetter-Standorte und Benutzereinstellungen ##### */

  // Alle Wetter-Standorte laden (sortiert nach Ebene: Leitstelle, Kreis, Träger, Wache)
  const db_wetter_orte_get_all = () => {
    return new Promise((resolve, reject) => {
      try {
        const rows = db.prepare(`SELECT * FROM waip_wetter_orte ORDER BY LENGTH(nr), nr;`).all();
        resolve(rows);
      } catch (error) {
        reject(new Error("Fehler beim Laden der Wetter-Standorte. " + error));
      }
    });
  };

  // Wetter-Standort anlegen
  const db_wetter_ort_create = (ort) => {
    return new Promise((resolve, reject) => {
      try {
        const info = db
          .prepare(`INSERT INTO waip_wetter_orte (nr, name, lat, lon, warncell_id) VALUES (?, ?, ?, ?, ?);`)
          .run(ort.nr, ort.name, ort.lat, ort.lon, ort.warncell_id);
        resolve(info.lastInsertRowid);
      } catch (error) {
        reject(new Error("Fehler beim Anlegen des Wetter-Standorts. " + error));
      }
    });
  };

  // Wetter-Standort bearbeiten (die Nummer bleibt fest)
  const db_wetter_ort_update = (ort) => {
    return new Promise((resolve, reject) => {
      try {
        const info = db
          .prepare(`UPDATE waip_wetter_orte SET name = ?, lat = ?, lon = ?, warncell_id = ? WHERE id = ?;`)
          .run(ort.name, ort.lat, ort.lon, ort.warncell_id, ort.id);
        resolve(info.changes);
      } catch (error) {
        reject(new Error("Fehler beim Bearbeiten des Wetter-Standorts. " + error));
      }
    });
  };

  // Wetter-Standort löschen
  const db_wetter_ort_delete = (id) => {
    return new Promise((resolve, reject) => {
      try {
        const info = db.prepare(`DELETE FROM waip_wetter_orte WHERE id = ?;`).run(id);
        resolve(info.changes);
      } catch (error) {
        reject(new Error("Fehler beim Löschen des Wetter-Standorts. " + error));
      }
    });
  };

  // Wetter-Standort für eine Monitor-Nummer ermitteln. Es gilt der genaueste Eintrag aus waip_wetter_orte:
  // Wache (6) -> Träger (4) -> Kreis (2) -> Leitstelle (1). Ohne Eintrag wird die Koordinate der Wache
  // (bei Träger/Kreis/Leitstelle der Mittelpunkt ihrer aktiven Wachen) aus waip_wachen verwendet.
  // Achtung: in waip_wachen ist wgs84_x die geografische Breite, wgs84_y die Länge.
  // Rückgabe: { nr, name, lat, lon, warncell_id, quelle } oder null.
  const db_wetter_ort_ermitteln = (wachen_nr) => {
    try {
      const nr = String(wachen_nr ?? "").trim();
      if (!/^\d+$/.test(nr) || ![1, 2, 4, 6].includes(nr.length)) return null;

      // Leitstelle der Wache / des Trägers / des Kreises ermitteln
      let leitstelle = null;
      let gruppe = null;
      if (nr.length === 6) {
        gruppe = db
          .prepare(`SELECT nr_leitstelle, name_wache name, wgs84_x lat, wgs84_y lon FROM waip_wachen WHERE nr_wache = ? AND aktiv = 1 LIMIT 1;`)
          .get(Number(nr));
      } else if (nr.length === 4) {
        gruppe = db
          .prepare(`
            SELECT MIN(nr_leitstelle) nr_leitstelle, MIN(name_traeger) name, AVG(NULLIF(wgs84_x, 0)) lat, AVG(NULLIF(wgs84_y, 0)) lon
            FROM waip_wachen WHERE nr_kreis = ? AND nr_traeger = ? AND aktiv = 1;
          `)
          .get(nr.slice(0, 2), nr.slice(2, 4));
      } else if (nr.length === 2) {
        gruppe = db
          .prepare(`
            SELECT MIN(nr_leitstelle) nr_leitstelle, MIN(name_kreis) name, AVG(NULLIF(wgs84_x, 0)) lat, AVG(NULLIF(wgs84_y, 0)) lon
            FROM waip_wachen WHERE nr_kreis = ? AND aktiv = 1;
          `)
          .get(nr);
      } else if (nr !== "0") {
        // Leitstelle 0 ist "Global" (alle Einsätze), dafür gibt es keinen sinnvollen Mittelpunkt
        gruppe = db
          .prepare(`
            SELECT MIN(nr_leitstelle) nr_leitstelle, MIN(name_leitstelle) name, AVG(NULLIF(wgs84_x, 0)) lat, AVG(NULLIF(wgs84_y, 0)) lon
            FROM waip_wachen WHERE nr_leitstelle = ? AND aktiv = 1;
          `)
          .get(nr);
      }
      if (gruppe && gruppe.nr_leitstelle != null) leitstelle = String(gruppe.nr_leitstelle);

      const stmt_ort = db.prepare(`SELECT nr, name, lat, lon, warncell_id FROM waip_wetter_orte WHERE nr = ?;`);

      // 1. eigener Eintrag genau für diese Nummer
      const eigener = stmt_ort.get(nr);
      if (eigener) return { ...eigener, quelle: "wetter_orte" };

      // 2. eigene Koordinate aus den Wachen-Stammdaten (Wache bzw. Mittelpunkt ihrer Wachen); sie ist genauer
      //    als ein übergeordneter Eintrag, sonst bekäme z.B. jede Wache das Wetter ihres Kreis-Eintrags
      if (gruppe && Number(gruppe.lat) && Number(gruppe.lon)) {
        return { nr: nr, name: gruppe.name, lat: Number(gruppe.lat), lon: Number(gruppe.lon), warncell_id: null, quelle: "wachen" };
      }

      // 3. ohne eigene Koordinate: übergeordnete Einträge vom genauesten zum gröbsten (Träger, Kreis, Leitstelle)
      const kandidaten = [];
      if (nr.length > 4) kandidaten.push(nr.slice(0, 4));
      if (nr.length > 2) kandidaten.push(nr.slice(0, 2));
      if (leitstelle && leitstelle !== "0" && leitstelle !== nr && !kandidaten.includes(leitstelle)) kandidaten.push(leitstelle);
      for (const kandidat of kandidaten) {
        const ort = stmt_ort.get(kandidat);
        if (ort) return { ...ort, quelle: "wetter_orte" };
      }
      return null;
    } catch (error) {
      throw new Error(`Fehler beim Ermitteln des Wetter-Standorts für ${wachen_nr}. ` + error);
    }
  };

  // Übersicht für die Admin-Seite: je Leitstelle und Kreis eine Zeile (mit automatischer Koordinate aus den
  // Wachen), darunter die genaueren Einträge für Träger und Wachen; Einträge ohne passende Leitstelle/Kreis am Ende.
  const db_wetter_uebersicht = () => {
    try {
      const gruppen = db
        .prepare(`
          SELECT * FROM (
          SELECT nr_leitstelle AS nr, MIN(name_leitstelle) AS name, nr_leitstelle AS leitstelle,
                 AVG(NULLIF(wgs84_x, 0)) AS auto_lat, AVG(NULLIF(wgs84_y, 0)) AS auto_lon
            FROM waip_wachen WHERE aktiv = 1 AND nr_leitstelle IS NOT NULL AND nr_leitstelle <> '0' GROUP BY nr_leitstelle
          UNION ALL
          SELECT nr_kreis AS nr, MIN(name_kreis) AS name, MIN(nr_leitstelle) AS leitstelle,
                 AVG(NULLIF(wgs84_x, 0)) AS auto_lat, AVG(NULLIF(wgs84_y, 0)) AS auto_lon
            FROM waip_wachen WHERE aktiv = 1 AND nr_kreis IS NOT NULL AND nr_kreis <> '00' GROUP BY nr_kreis
          ) ORDER BY leitstelle, LENGTH(nr), nr;
        `)
        .all();
      const orte = db.prepare(`SELECT * FROM waip_wetter_orte ORDER BY nr;`).all();
      const ort_von = new Map(orte.map((o) => [String(o.nr), o]));
      const verwendet = new Set();
      const zeilen = [];
      const runden = (wert) => (Number(wert) ? Math.round(Number(wert) * 100000) / 100000 : null);
      const zeile = (nr, name, auto) => {
        const ort = ort_von.get(nr) || null;
        if (ort) verwendet.add(nr);
        zeilen.push({ nr, ebene: nr.length, name: name || "", ort, auto_lat: auto ? runden(auto.auto_lat) : null, auto_lon: auto ? runden(auto.auto_lon) : null });
      };
      for (const g of gruppen) {
        const nr = String(g.nr);
        zeile(nr, g.name, g);
        if (nr.length === 2) {
          // genauere Einträge (Träger, Wache) dieses Kreises
          for (const o of orte) {
            const onr = String(o.nr);
            if ((onr.length === 4 || onr.length === 6) && onr.startsWith(nr)) zeile(onr, o.name, null);
          }
        }
      }
      for (const o of orte) {
        if (!verwendet.has(String(o.nr))) zeile(String(o.nr), o.name, null);
      }
      return zeilen;
    } catch (error) {
      throw new Error("Fehler beim Laden der Wetter-Übersicht. " + error);
    }
  };

  // Kreise (Nummer und Name) zu einer Monitor-Nummer, z.B. für die Waldbrandgefahrenstufe.
  // Wache/Träger/Kreis: der Kreis aus den ersten beiden Ziffern, Leitstelle: alle ihre Kreise.
  const db_kreise_fuer_nr = (wachen_nr) => {
    try {
      const nr = String(wachen_nr ?? "").trim();
      if (!/^\d+$/.test(nr)) return [];
      if (nr.length === 1) {
        if (nr === "0") return [];
        return db.prepare(`SELECT DISTINCT nr_kreis, name_kreis FROM waip_wachen WHERE nr_leitstelle = ? AND aktiv = 1;`).all(nr);
      }
      if ([2, 4, 6].includes(nr.length)) {
        return db.prepare(`SELECT DISTINCT nr_kreis, name_kreis FROM waip_wachen WHERE nr_kreis = ? AND aktiv = 1;`).all(nr.slice(0, 2));
      }
      return [];
    } catch (error) {
      throw new Error(`Fehler beim Ermitteln der Kreise für ${wachen_nr}. ` + error);
    }
  };

  // Ticker-Quellen: alle Leitstellen und Kreise aus waip_wachen mit ihren Kalendern (leere Liste = keine)
  const db_ticker_quellen_liste = () => {
    try {
      const ebenen = db
        .prepare(`
          SELECT nr, name, leitstelle FROM (
            SELECT DISTINCT nr_leitstelle AS nr, name_leitstelle AS name, nr_leitstelle AS leitstelle
              FROM waip_wachen WHERE nr_leitstelle IS NOT NULL AND nr_leitstelle <> '0' AND aktiv = 1
            UNION
            SELECT DISTINCT nr_kreis AS nr, name_kreis AS name, nr_leitstelle AS leitstelle
              FROM waip_wachen WHERE nr_kreis IS NOT NULL AND nr_kreis <> '00' AND aktiv = 1
          )
          ORDER BY leitstelle, LENGTH(nr), nr;
        `)
        .all();
      const kalender = db.prepare(`SELECT * FROM waip_ticker_quellen ORDER BY id;`).all();
      return ebenen.map((e) => ({ ...e, kalender: kalender.filter((k) => k.nr === String(e.nr)) }));
    } catch (error) {
      throw new Error("Fehler beim Laden der Ticker-Quellen. " + error);
    }
  };

  // Ticker-Kalender anlegen (ohne id) oder ändern
  const db_ticker_quelle_speichern = ({ id, nr, url, name, notiz, nur_rettungsdienst }, benutzer) => {
    try {
      const werte = [url, name, notiz, nur_rettungsdienst ? 1 : 0, benutzer, new Date().toISOString()];
      if (id) {
        return db
          .prepare(`UPDATE waip_ticker_quellen SET url = ?, name = ?, notiz = ?, nur_rettungsdienst = ?, geaendert_von = ?, geaendert_am = ? WHERE id = ? AND nr = ?;`)
          .run(...werte, id, nr).changes;
      }
      return db
        .prepare(`INSERT INTO waip_ticker_quellen (url, name, notiz, nur_rettungsdienst, geaendert_von, geaendert_am, nr) VALUES (?, ?, ?, ?, ?, ?, ?);`)
        .run(...werte, nr).changes;
    } catch (error) {
      throw new Error("Fehler beim Speichern einer Ticker-Quelle. " + error);
    }
  };

  const db_ticker_quelle_loeschen = (id) => {
    try {
      return db.prepare(`DELETE FROM waip_ticker_quellen WHERE id = ?;`).run(id).changes;
    } catch (error) {
      throw new Error("Fehler beim Löschen einer Ticker-Quelle. " + error);
    }
  };

  // Ticker-Quellen für eine Monitor-Nummer: Kalender der Leitstelle und (ab Kreis-Ebene) des Kreises.
  // Monitor einer Leitstelle: nur deren Ticker; Kreis, Träger, Wache: Leitstelle + Kreis.
  // name = Anzeigename des Kalenders, ohne Angabe der Name der Leitstelle bzw. des Kreises.
  const db_ticker_quellen_fuer_nr = (wachen_nr) => {
    try {
      const nr = String(wachen_nr ?? "").trim();
      if (!/^\d+$/.test(nr) || nr === "0") return [];
      let leitstelle = null;
      let kreis = null;
      if (nr.length === 1) {
        leitstelle = db.prepare(`SELECT nr_leitstelle AS nr, name_leitstelle AS name FROM waip_wachen WHERE nr_leitstelle = ? AND aktiv = 1 LIMIT 1;`).get(nr);
      } else if ([2, 4, 6].includes(nr.length)) {
        const zeile = db
          .prepare(`SELECT nr_leitstelle, name_leitstelle, nr_kreis, name_kreis FROM waip_wachen WHERE nr_kreis = ? AND aktiv = 1 LIMIT 1;`)
          .get(nr.slice(0, 2));
        if (zeile) {
          leitstelle = { nr: zeile.nr_leitstelle, name: zeile.name_leitstelle };
          kreis = { nr: zeile.nr_kreis, name: zeile.name_kreis };
        }
      }
      const kalender_von = db.prepare(`SELECT url, name, nur_rettungsdienst FROM waip_ticker_quellen WHERE nr = ? ORDER BY id;`);
      const quellen = [];
      for (const [ebene, eintrag] of [["leitstelle", leitstelle], ["kreis", kreis]]) {
        if (!eintrag || !eintrag.nr) continue;
        for (const k of kalender_von.all(String(eintrag.nr))) {
          quellen.push({ ebene, nr: String(eintrag.nr), name: k.name || eintrag.name || "", url: k.url, nur_rettungsdienst: k.nur_rettungsdienst === 1 });
        }
      }
      return quellen;
    } catch (error) {
      throw new Error(`Fehler beim Ermitteln der Ticker-Quellen für ${wachen_nr}. ` + error);
    }
  };

  // Zeigt ein Monitor Ticker-Meldungen, die nur für den Rettungsdienst gedacht sind?
  // "uebersicht" = ja, gekennzeichnet (global, Leitstelle, Kreis), "ja" = Rettungswache bzw. Träger mit mindestens
  // einer Rettungswache, "nein" = alle anderen. Rettungswache: Schalter in der Wachenverwaltung, sonst Nummer xx90xx.
  const db_ticker_rettungsdienst = (wachen_nr) => {
    try {
      const nr = String(wachen_nr ?? "").trim();
      if (nr.length <= 2) return "uebersicht";
      const nach_nummer = nr.slice(2, 4) === "90" ? 1 : 0;
      const zeile =
        nr.length === 6
          ? db.prepare(`SELECT rettungswache AS rd FROM waip_wachen WHERE nr_wache = ? ORDER BY aktiv DESC LIMIT 1;`).get(Number(nr))
          : db.prepare(`SELECT MAX(COALESCE(rettungswache, ?)) AS rd FROM waip_wachen WHERE nr_kreis = ? AND nr_traeger = ? AND aktiv = 1;`).get(nach_nummer, nr.slice(0, 2), nr.slice(2, 4));
      return (zeile?.rd ?? nach_nummer) === 1 ? "ja" : "nein";
    } catch (error) {
      throw new Error(`Fehler beim Ermitteln der Rettungswache für ${wachen_nr}. ` + error);
    }
  };

  // Standby-Einstellungen eines Benutzers laden (Wetter/Kalender an, Kalender-Adresse).
  // Wetter ist für jedes Konto eingeschaltet, solange der Benutzer (oder die Administration) es nicht ausschaltet,
  // damit auch neue Konten (Passwort, Zertifikat, Keycloak) es ohne eigenen Eintrag erhalten.
  const db_user_get_config_standby = (user_id) => {
    try {
      const rows = db
        .prepare(`
          SELECT config_type, config_value FROM waip_user_config
          WHERE user_id = ? AND config_type IN ('standby_wetter', 'standby_kalender', 'ical_url', 'ticker_url');
        `)
        .all(user_id);
      const cfg = Object.fromEntries(rows.map((r) => [r.config_type, r.config_value]));
      return {
        wetter: cfg.standby_wetter === undefined ? true : cfg.standby_wetter === "1",
        kalender: cfg.standby_kalender === "1",
        ical_url: cfg.ical_url || "",
        ticker_url: cfg.ticker_url || "",
      };
    } catch (error) {
      throw new Error("Fehler beim Laden der Standby-Einstellungen eines Benutzers. " + error);
    }
  };

  // Standby-Einstellungen eines Benutzers speichern
  const db_user_set_config_standby = (user_id, standby) => {
    return new Promise((resolve, reject) => {
      try {
        const stmt = db.prepare(`
          INSERT OR REPLACE INTO waip_user_config (id, user_id, config_type, config_value)
          VALUES ((SELECT id FROM waip_user_config WHERE user_id = ? AND config_type = ?), ?, ?, ?);
        `);
        const speichern = db.transaction(() => {
          stmt.run(user_id, "standby_wetter", user_id, "standby_wetter", standby.wetter ? "1" : "0");
          stmt.run(user_id, "standby_kalender", user_id, "standby_kalender", standby.kalender ? "1" : "0");
          stmt.run(user_id, "ical_url", user_id, "ical_url", standby.ical_url || "");
          stmt.run(user_id, "ticker_url", user_id, "ticker_url", standby.ticker_url || "");
        });
        speichern();
        resolve(true);
      } catch (error) {
        reject(new Error("Fehler beim Speichern der Standby-Einstellungen eines Benutzers. " + error));
      }
    });
  };

  // Kartenbreite im Alarmmonitor (Querformat): 20–60 % in 5er-Schritten, null = Standard-Layout
  const karte_breite_pruefen = (wert) => {
    const n = Number(wert);
    return Number.isInteger(n) && n >= 20 && n <= 60 && n % 5 === 0 ? n : null;
  };

  // Kartenbreite eines Benutzers laden (null = Standard)
  const db_user_get_config_karte = (user_id) => {
    try {
      const row = db
        .prepare(`SELECT config_value FROM waip_user_config WHERE user_id = ? AND config_type = 'karte_breite';`)
        .get(user_id);
      return row ? karte_breite_pruefen(row.config_value) : null;
    } catch (error) {
      throw new Error("Fehler beim Laden der Kartenbreite eines Benutzers. " + error);
    }
  };

  // Kartenbreite eines Benutzers speichern, ungültige Werte/„Standard“ entfernen den Eintrag
  const db_user_set_config_karte = (user_id, wert) => {
    try {
      const breite = karte_breite_pruefen(wert);
      if (breite === null) {
        db.prepare(`DELETE FROM waip_user_config WHERE user_id = ? AND config_type = 'karte_breite';`).run(user_id);
      } else {
        db.prepare(`
          INSERT OR REPLACE INTO waip_user_config (id, user_id, config_type, config_value)
          VALUES ((SELECT id FROM waip_user_config WHERE user_id = ? AND config_type = 'karte_breite'), ?, 'karte_breite', ?);
        `).run(user_id, user_id, String(breite));
      }
      return breite;
    } catch (error) {
      throw new Error("Fehler beim Speichern der Kartenbreite eines Benutzers. " + error);
    }
  };

  return {
    db_user_get_config_karte,
    db_user_set_config_karte,
    db_wetter_orte_get_all,
    db_wetter_ort_create,
    db_wetter_ort_update,
    db_wetter_ort_delete,
    db_wetter_ort_ermitteln,
    db_kreise_fuer_nr,
    db_wetter_uebersicht,
    db_ticker_quellen_liste,
    db_ticker_quelle_speichern,
    db_ticker_quelle_loeschen,
    db_ticker_quellen_fuer_nr,
    db_ticker_rettungsdienst,
    db_user_get_config_standby,
    db_user_set_config_standby,
    db_alarmdaten_filter_aktiv,
    db_einsatz_speichern,
    db_einsatz_for_client_ermitteln,
    db_einsatz_check_uuid,
    db_einsatz_check_history,
    db_einsatz_get_for_wache,
    db_einsatz_get_by_uuid,
    db_einsatz_get_uuid_by_enr,
    db_einsatz_get_waipid_by_uuid,
    db_einsatz_get_active,
    db_einsatz_get_waip_rooms,
    db_einsaetze_get_old,
    db_einsatz_statusupdate,
    db_einsatz_loeschen,
    db_einsatz_archivieren,
    db_archiv_aufraeumen,
    db_archiv_get_all,
    db_archiv_check_uuid,
    db_wache_get_all,
    db_wache_vorhanden,
    db_einsatzmittel_update,
    db_tts_einsatzmittel,
    db_tts_ortsdaten,
    db_client_update_status,
    db_client_get_connected,
    db_client_update_netzkopplung,
    db_monitoring_get_stats,
    db_client_delete,
    db_client_check_waip_id,
    db_log,
    db_log_get_10000,
    db_socket_get_by_id,
    db_socket_get_all_to_standby,
    db_user_set_config_time,
    db_user_get_config,
    db_user_get_all,
    db_client_get_alarm_anzeigbar,
    db_user_check_permission_for_waip,
    db_user_check_permission_for_rmld,
    db_rmld_check_einsatz,
    db_rmld_single_save,
    db_rmlds_get_for_wache,
    auth_deserializeUser,
    auth_ipstrategy,
    auth_localstrategy_cryptpassword,
    auth_localstrategy_userid,
    auth_certstrategy_userid,
    auth_ensureApi,
    auth_ensureAdmin,
    auth_ensureDatenpflege,
    auth_monitore_recht,
    db_monitore_verwaltbar_ids,
    db_monitore_darf_verwalten,
    db_zustaendig_alle,
    db_zustaendig_setzen,
    db_monitor_gesehen,
    db_monitor_entfernen,
    db_monitore_aufraeumen,
    db_monitore_uebersicht,
    db_user_set_beschreibung,
    auth_create_new_user,
    auth_user_ist_extern,
    auth_oidc_anmelden,
    auth_deleteUser,
    auth_editUser,
    auth_getUser,
    db_get_user_waips,
    db_get_user_dbrds,
    db_wachen_get_all_full,
    db_wache_update,
    db_wache_delete,
    db_wache_create,
    db_routen_stationen_get,
    db_route_speichern,
    db_routen_get,
    db_einsatz_get_uuid_by_id,
    db_replace_get_all_full,
    tts_ersetzungen_anwenden,
    db_replace_update,
    db_replace_delete,
    db_replace_create,
    db_wachen_alias_get_all,
    db_wachen_alias_speichern,
    db_wachen_alias_loeschen,
    db_wachen_alias_auswahl,
  };
};
