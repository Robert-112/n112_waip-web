const e = require("express");

module.exports = (io, sql, fs, logger, app_cfg, tts) => {
  const { tts_erstellen } = tts || require("./tts.js")(fs, logger, sql, app_cfg);
  const osrm = app_cfg.osrm.enabled ? require("./osrm.js")(app_cfg, logger) : null;
  // Client-Status in waip_clients speichern, ohne auf das Ergebnis zu warten. Ein Fehler wird nur
  // protokolliert, die Anzeige auf dem Monitor ist davon nicht abhängig.
  const client_status_speichern = (socket, status, ablaufzeit = null) => {
    sql.db_client_update_status(socket, status, ablaufzeit).catch((error) =>
      logger.log("error", `Fehler beim Speichern des Client-Status für ${socket.id}: ${error}`)
    );
  };

  // Sekunden bis zu einer Ablaufzeit im SQLite-Format "YYYY-MM-DD HH:MM:SS" (Ortszeit des Servers, wie
  // DATETIME('now', 'localtime')). Der Monitor rechnet damit relativ und ist so unabhängig von seiner
  // eigenen Uhr (Raspberrys ohne Internet haben oft keine genaue Zeit).
  const restzeit_sekunden = (ablaufzeit) => {
    const t = String(ablaufzeit || "").split(/[- :]/).map(Number);
    if (t.length < 6 || t.some((n) => Number.isNaN(n))) return null;
    const ende = new Date(t[0], t[1] - 1, t[2], t[3], t[4], t[5]);
    return Math.round((ende.getTime() - Date.now()) / 1000);
  };

  // jüngster Alarmierungszeitpunkt der für eine Wache alarmierten Einsatzmittel. Wichtig bei
  // Nachalarmierung: eine neu hinzugekommene Wache hat einen eigenen, viel aktuelleren Alarmzeitpunkt
  // als der Einsatz insgesamt (der Einsatz-Zeitstempel bleibt auf der Erstalarmierung stehen), damit
  // bekommt auch sie noch ihr eigenes Anzeigefenster.
  const wachen_alarmzeit_ermitteln = (einsatzdaten) =>
    ((einsatzdaten && einsatzdaten.em_alarmiert) || [])
      .map((em) => em.zeit_alarmierung_iso)
      .filter(Boolean)
      .sort()
      .pop() || null;

  // Prüfen, ob ein Einsatz auf einem Alarmmonitor (Wache wachen_nr) noch angezeigt werden darf.
  // Liefert { einsatzdaten, ablaufzeit } oder null (Einsatz gelöscht, für diese Wache nicht alarmiert
  // oder Anzeigezeit abgelaufen). Gleiche Regel wie bei der Alarmierung in einsatz_verteilen_rooms.
  const einsatz_anzeige_pruefen = async (socket, waip_id, wachen_nr) => {
    const einsatzdaten = await sql.db_einsatz_get_for_wache(waip_id, wachen_nr);
    if (!einsatzdaten || !einsatzdaten.em_alarmiert || einsatzdaten.em_alarmiert.length === 0) return null;
    const ablaufzeit = await sql.db_client_get_alarm_anzeigbar(socket, einsatzdaten.id, wachen_alarmzeit_ermitteln(einsatzdaten));
    return ablaufzeit ? { einsatzdaten, ablaufzeit } : null;
  };

  // Nachfrage eines Alarmmonitors, dessen Anzeigezeit für einen Einsatz laut eigener Restzeit seit einer
  // Weile abgelaufen ist, ohne dass ein Standby kam. Ist der Einsatz nicht mehr anzuzeigen, wird der
  // Standby (erneut) gesendet, sonst die aktuelle Restzeit zurückgemeldet.
  const einsatz_ablauf_pruefen = async (socket, waip_id) => {
    const wachen_nr = socket.data.wachen_nr;
    const anzeige = wachen_nr ? await einsatz_anzeige_pruefen(socket, waip_id, wachen_nr) : null;

    if (anzeige) {
      // Anzeige läuft noch (z.B. durch Nachalarmierung verlängert): Merker für den Standby auffrischen
      if (socket.data.waip_id === waip_id) client_status_speichern(socket, waip_id, anzeige.ablaufzeit);
      logger.log("log", `Monitor ${socket.id} fragte nach Ablauf von Einsatz ${waip_id}, Anzeige läuft noch bis ${anzeige.ablaufzeit}.`);
      return { anzeigen: true, restzeit_s: restzeit_sekunden(anzeige.ablaufzeit) };
    }

    // Monitor zeigt einen abgelaufenen Einsatz: hier hätte bereits ein Standby ankommen müssen
    logger.log("warn", `Monitor ${socket.id} (Wache ${wachen_nr}) zeigte abgelaufenen Einsatz ${waip_id} noch an, Standby wird nachgesendet.`);
    socket.data.waip_id = null;
    standby_verteilen_socket(socket);
    socket.emit("io.stopaudio", null);
    return { anzeigen: false };
  };

  const waip_verteilen_socket = (einsatzdaten, socket, wachen_nr, reset_timestamp) => {
    return new Promise(async (resolve, reject) => {
      try {
        // Lokale Kopie erstellen, damit das geteilte einsatzdaten-Objekt nicht durch
        // Berechtigungs-Stripping fuer andere Sockets im selben Raum veraendert wird.
        const data = { ...einsatzdaten };

        // Berechtigungen für den Einsatz, anhand der Wachen-Berechtigung ueberpruefen
        const permissions = await sql.db_user_check_permission_for_waip(socket, data.id);

        // wenn Berechtigungen nicht passen / nicht vorhanden sind, dann Daten entfernen
        if (!permissions) {
          data.einsatznummer = "";
          data.objekt = "";
          data.objektteil = "";
          data.besonderheiten = "";
          data.strasse = "";
          data.hausnummer = "";
          data.einsatzdetails = "";
          data.wgs84_x = "";
          data.wgs84_y = "";
          // Flag setzen, dass Berechtigungen nicht ok sind
          data.permissions = false;
        } else {
          // Flag setzen, dass Berechtigungen ok sind
          data.permissions = true;
        }

        // Ablaufzeit zum Einsatz hinzufuegen, damit diese auf der Seite ausgewertet werden kann. Die Restzeit
        // in Sekunden nutzt der Monitor, um unabhängig von seiner Uhr nachzufragen, falls kein Standby kommt.
        data.ablaufzeit = reset_timestamp;
        data.restzeit_s = restzeit_sekunden(reset_timestamp);

        // pruefen ob Einsatz bereits genau so beim Client angezeigt wurde (Doppelalarmierung)
        const doppelalarm = await sql.db_einsatz_check_history(data, socket);

        if (doppelalarm) {
          // Log das Einsatz explizit nicht an Client gesendet wurde
          logger.event(`Einsatz ${data.id} für Wache ${wachen_nr} nicht an Socket ${socket.id} gesendet, Doppelalarmierung.`, {
            ...logger.from_socket(socket),
            db: "waip",
            action: "einsatz-doppelalarm",
            category: "process",
            type: "info",
            outcome: "success",
            wachalarm: { einsatz_id: data.id, wache_nr: String(wachen_nr), socket_id: socket.id },
          });
          resolve(false);
        } else {
          // Einsatz-ID dem Socket zuweisen, fuer spaetere Abgleiche
          socket.data.waip_id = data.id;

          // Einsatzdaten an Client senden
          socket.emit("io.new_waip", data);
          // vollzugriff: Client hat die vollständigen Einsatzdaten erhalten (Berechtigung vorhanden)
          logger.event(`Einsatz ${data.id} für Wache ${wachen_nr} an ${socket.id} gesendet.`, {
            ...logger.from_socket(socket),
            db: "waip",
            action: "einsatz-gesendet",
            category: "process",
            type: "info",
            outcome: "success",
            wachalarm: { einsatz_id: data.id, wache_nr: String(wachen_nr), socket_id: socket.id, vollzugriff: data.permissions },
          });

          // Client-Status mit Einsatz-ID und genau der gesendeten Ablaufzeit speichern (Grundlage für den Standby)
          client_status_speichern(socket, data.id, reset_timestamp);

          // Sound erstellen und an Client senden
          const tts = await tts_erstellen(data, wachen_nr);
          if (tts) {
            // Sound-Link senden
            socket.emit("io.playtts", tts);
            logger.log("log", `ttsfile ${tts}`);
          }

          resolve(true);
        }
      } catch (error) {
        logger.log("error", `Fehler beim Verteilen der Waip-Einsatzdaten ${einsatzdaten.id} für einen Client ${socket.id}. ` + error);
        resolve(false);
      }
    });
  };

  const einsatz_verteilen_rooms = (waip_id) => {
    return new Promise(async (resolve, reject) => {
      try {
        // anhand der waip_id die beteiligten Wachennummern / Socket-Räume zum Einsatz ermitteln
        const socket_rooms = await sql.db_einsatz_get_waip_rooms(waip_id);

        // waip_rooms muss größer 1 sein, da sonst nur der Standard-Raum '0' vorhanden ist
        if (socket_rooms.length == 1 && socket_rooms[0].room == "0") {
          // wenn kein Raum (keine Wache) ausser '0' zurueckgeliefert wird, dann Einsatz direkt wieder loeschen weil keine Wachen dazu hinterlegt
          logger.log("warn", `Keine Wache für den Einsatz mit der ID ${waip_id} vorhanden! Einsatz wird gelöscht!`);

          // FIXME db_einsatz_loeschen liefert die Anzahl der gelöschten Daten zurück, hier beachten
          sql.db_einsatz_loeschen(waip_id).catch((error) => logger.log("error", `Fehler beim Löschen des Einsatzes ${waip_id}: ${error}`));
        } else {
          let basis_einsatzdaten = null;

          // Einsatzdaten an alle beteiligten Wachen (Websocket-Raum) verteilen. Jede Wache und jeder Monitor
          // für sich absichern: ein Fehler bei einer Wache darf die Alarmierung der übrigen nicht verhindern.
          for (const rooms of socket_rooms) {
            const wachen_nr = rooms.room;
            try {
              // Einsatzdaten passend pro Wache aus Datenbank laden
              const einsatzdaten = await sql.db_einsatz_get_for_wache(waip_id, wachen_nr);

              // ohne Einsatzdaten (z.B. Einsatz inzwischen gelöscht) gibt es für diese Wache nichts zu verteilen
              if (!einsatzdaten) {
                logger.log("warn", `Keine Einsatzdaten für Einsatz ${waip_id} und Wache ${wachen_nr} gefunden, wird nicht verteilt.`);
                continue;
              }

              // Basis-Einsatzdaten (mit Koordinaten) für OSRM merken
              if (!basis_einsatzdaten && einsatzdaten) basis_einsatzdaten = einsatzdaten;

              // alles Sockets der Wache ermitteln
              const sockets = await io.of("/waip").in(wachen_nr.toString()).fetchSockets();

              // prüfen ob für DIESE Wache (diesen Raum) tatsächlich Einsatzmittel alarmiert wurden.
              // Einsatzmittel ohne Alarmierungszeit stehen nur zur Info im Einsatz (z.B. NEF im
              // Einsatzvorschlag, das noch nicht alarmiert wurde) und dürfen den Einsatz auf dem
              // Alarmmonitor dieser Wache NICHT auslösen - sie erscheinen nur unter em_weitere.
              const keineAlarmiertenEinsatzmittel = !einsatzdaten.em_alarmiert || einsatzdaten.em_alarmiert.length === 0;

              // jüngster Alarmierungszeitpunkt der für DIESE Wache alarmierten Einsatzmittel (Nachalarmierung)
              const wachen_alarmzeit_iso = wachen_alarmzeit_ermitteln(einsatzdaten);

              // an jeden Socket entsprechende Daten senden
              for (const socket of sockets) {
                try {
                  if (keineAlarmiertenEinsatzmittel) {
                    // Nur wenn dieser Monitor genau diesen Einsatz bereits anzeigt (Alarmierung wurde
                    // zurückgenommen), auf Standby schalten. Monitore, die gerade einen anderen Einsatz
                    // oder Standby anzeigen, bleiben unberührt.
                    if (socket.data.waip_id === einsatzdaten.id) {
                      standby_verteilen_socket(socket);
                      logger.log("waip", `Einsatz ${waip_id} für Wache ${wachen_nr}: keine alarmierten Einsatzmittel mehr, sende Standby an ${socket.id}.`);
                    } else {
                      logger.log("waip", `Einsatz ${waip_id} für Wache ${wachen_nr} nicht angezeigt: keine alarmierten Einsatzmittel dieser Wache.`);
                    }
                    resolve(false);
                  } else {
                    // Prüfen ob für den Client die Anzeigezeit abgelaufen ist
                    const reset_timestamp = await sql.db_client_get_alarm_anzeigbar(socket, einsatzdaten.id, wachen_alarmzeit_iso);

                    if (!einsatzdaten || !reset_timestamp) {
                      // Standby senden
                      standby_verteilen_socket(socket);
                      logger.log("waip", `Kein anzuzeigender Einsatz für ${wachen_nr} vorhanden, sende keine Einsatzdaten, sondern Standby.`);
                      resolve(false);
                    } else {
                      // Einsatz an den einzelnen Socket versenden
                      waip_verteilen_socket(einsatzdaten, socket, wachen_nr, reset_timestamp);
                      resolve(true);
                    }
                  }
                } catch (error) {
                  logger.log("error", `Fehler beim Verteilen des Einsatzes ${waip_id} an Socket ${socket.id} (Wache ${wachen_nr}): ${error}`);
                }
              }
            } catch (error) {
              logger.log("error", `Fehler beim Verteilen des Einsatzes ${waip_id} an Wache ${wachen_nr}: ${error}`);
            }
          }

          // OSRM-Routen asynchron berechnen und verteilen (non-blocking nach Alarmausgabe)
          if (osrm && basis_einsatzdaten) {
            osrm_routen_berechnen(waip_id, basis_einsatzdaten).catch((err) =>
              logger.log("error", `OSRM Routenberechnung für Einsatz ${waip_id} fehlgeschlagen: ${err.message}`)
            );
          }
        }
      } catch (error) {
        reject(new Error(`Fehler beim Verteilen der Waip-Einsatzdaten ${waip_id} an Socket-Räume}. ` + error));
      }
    });
  };

  const standby_verteilen_socket = (socket) => {
    return new Promise(async (resolve, reject) => {
      try {
        // die Einsatz-ID aus dem Websocket entfernen
        socket.data.waip_id = null;

        // Standby ohne Daten senden senden
        socket.emit("io.standby", null);

        // Client-Status mit Standby aktualisieren
        client_status_speichern(socket, "Standby");
        resolve(true);
      } catch (error) {
        // nur protokollieren: der Aufrufer wartet nicht auf das Ergebnis
        logger.log("error", `Fehler beim Senden des Standby-Befehls für Client ${socket.id}: ${error}`);
        resolve(false);
      }
    });
  };

  const rmld_verteilen_rooms = (obj_waip_uuid_with_rmld_uuid) => {
    return new Promise(async (resolve, reject) => {
      try {
        // alle waip-uuids durchgehen und jeweils die Rückmeldungsdaten anhand der einzelnen UUIDs im Array ermitteln und senden
        for (const key in obj_waip_uuid_with_rmld_uuid) {
          const waip_uuid = key;

          // Einsatz-ID mittels Einsatz-UUID ermitteln
          const waip_id = await sql.db_einsatz_get_waipid_by_uuid(waip_uuid);

          // anhand der waip_id die beteiligten Wachennummern / Socket-Räume in '/waip' zum Einsatz ermitteln
          // BUG hier werden die Räume anhand der Waip-Id ermittelt, das ist nicht ganz passend,
          // einzelne Websockets können aber schon einen anderen Einsatz anzeigen
          const waip_rooms = await sql.db_einsatz_get_waip_rooms(waip_id);

          // Rückmeldungen an alle beteiligten Wachen ('/waip'-Websocket-Raum) verteilen
          for (const waip_room of waip_rooms) {
            const wachen_nr = waip_room.room;

            // alle zur Wache zugehörigen Alarmmonitor-Sockets ermitteln
            const waip_sockets = await io.of("/waip").in(wachen_nr.toString()).fetchSockets();

            // bestimmte Rückmeldungen passend pro Wache aus Datenbank laden
            const rmld_waip_arr = await sql.db_rmlds_get_for_wache(wachen_nr, waip_id, obj_waip_uuid_with_rmld_uuid[waip_uuid]);

            // an jeden Socket entsprechende Daten senden
            for (const waip_socket of waip_sockets) {
              // wenn socket.data.waip_id dem aktuellen Einsatz entspricht
              if (waip_socket.data.waip_id === waip_id) {
                // Rückmeldungen an Socket versenden
                rmld_arr_verteilen_socket(rmld_waip_arr, waip_socket);
              } else {
                // Protokollieren das es nicht gesendet wurde
                logger.log("log", `Rückmeldungen an Socket ${waip_socket.id} nicht gesendet, weil dieser einen anderen oder keinen Einsatz anzeigt.`);
              }
            }
          }

          // alle zum Einsatz zugehörigen Dashboard-Sockets ermitteln
          const dbrd_sockets = await io.of("/dbrd").in(waip_uuid.toString()).fetchSockets();

          // bestimmte Rückmeldungen passend pro Dashboard aus Datenbank laden
          const rmld_dbrd_arr = await sql.db_rmlds_get_for_wache(0, waip_id, obj_waip_uuid_with_rmld_uuid[waip_uuid]);

          // an jeden Socket entsprechende Daten senden
          for (const dbrd_socket of dbrd_sockets) {
            // Rückmeldungen an Socket versenden
            rmld_arr_verteilen_socket(rmld_dbrd_arr, dbrd_socket);
          }

          resolve(true);
        }
      } catch (error) {
        reject(new Error("Fehler beim Verteilen der Rückmeldungen für einen Einsatz. " + error));
      }
    });
  };

  const rmld_arr_verteilen_socket = (rmld_arr, socket) => {
    return new Promise(async (resolve, reject) => {
      try {
        // Prüfen ob Einsatz bei Socket noch angezeigt wird
        // TODO prüfen der ablaufzeit hinzufügen
        //const ablaufzeit = await sql.db_user_get_ablaufzeit(socket, einsatzdaten.id);

        // Rückmeldungen durchgehen und einzeln an Socket senden
        for (const rmld_data of rmld_arr) {
          // Lokale Kopie erstellen, damit das geteilte rmld_data-Objekt nicht durch
          // Berechtigungs-Stripping für andere Sockets im selben Raum verändert wird.
          const data = { ...rmld_data };

          // Berechtigungen für aufgerufenen Alarmmonitor überpruefen
          const permissions = await sql.db_user_check_permission_for_rmld(socket, data.wache_nr);

          // wenn Berechtigungen nicht passen / nicht vorhanden sind, dann Daten entfernen
          if (!permissions) {
            data.rmld_alias = null;
            data.rmld_address = null;
          }

          // Rueckmeldung an Socket/Client senden
          socket.emit("io.new_rmld", data);

          const logMessage1 = `Rückmeldungen an Socket ${socket.id} gesendet.`;
          logger.log("log", logMessage1);
          const logMessage2 = `Rückmeldung JSON: ${JSON.stringify(data)}`;
          logger.log("debug", logMessage2);
        }

        resolve(true);
      } catch (error) {
        logger.log("error", `Fehler beim Verteilen einer Rückmeldung für einen Client ${socket.id}. ` + error);
        resolve(false);
      }
    });
  };

  const dbrd_verteilen_socket = (dbrd_uuid, socket) => {
    return new Promise(async (resolve, reject) => {
      try {
        // Einsatzdaten laden
        const einsatzdaten = await sql.db_einsatz_get_by_uuid(dbrd_uuid);
        if (!einsatzdaten) {
          // Standby senden wenn Einsatz nicht vorhanden
          // BUG hier kein standby senden, sondern nicht vorhanden
          socket.emit("io.deleted", null);
          const logMessage = `Der angefragte Einsatz ${dbrd_uuid} ist nicht - oder nicht mehr - vorhanden!, Dashboard-Socket ${socket.id} wurde getrennt.`;
          logger.log("log", logMessage);
          client_status_speichern(socket, null);
        } else {
          const permissions = await sql.db_user_check_permission_for_waip(socket, einsatzdaten.id);

          // Daten entfernen wenn kann authentifizierter Nutzer
          if (!permissions) {
            delete einsatzdaten.einsatznummer;
            delete einsatzdaten.objekt;
            delete einsatzdaten.objektteil;
            delete einsatzdaten.besonderheiten;
            delete einsatzdaten.strasse;
            delete einsatzdaten.hausnummer;
            delete einsatzdaten.einsatzdetails;
            delete einsatzdaten.wgs84_x;
            delete einsatzdaten.wgs84_y;
            // Flag setzen, dass Berechtigungen nicht ok sind
            einsatzdaten.permissions = false;
          } else {
            // Flag setzen, dass Berechtigungen ok sind
            einsatzdaten.permissions = true;
          }

          // Einsatz-ID dem Websocket zuweisen
          socket.data.waip_id = einsatzdaten.id;
          // Einsatzdaten senden
          socket.emit("io.Einsatz", einsatzdaten);
          // Rueckmeldungen verteilen
          rmld_arr_verteilen_socket(einsatzdaten.id, socket);
          // Routen senden (wenn OSRM aktiviert)
          if (osrm) routen_verteilen_socket(einsatzdaten.id, socket);
          const logMessage = `Einsatzdaten für Dashboard ${dbrd_uuid} an Socket ${socket.id} gesendet`;
          logger.log("log", logMessage);
          client_status_speichern(socket, einsatzdaten.id);
        }

        // Client-Status mit Wachennummer aktualisieren
        client_status_speichern(socket, dbrd_uuid.uuid);
      } catch (error) {
        reject(new Error("Fehler beim Senden der Dashboard-Daten für einen Client. " + error));
      }
    });
  };

  // Routen für einen Socket senden – route_full mit Berechtigung (falls vorhanden), sonst route_half
  const routen_verteilen_socket = async (waip_id, socket) => {
    try {
      const routen = sql.db_routen_get(waip_id);
      if (!routen || !routen.length) return;

      const permissions = await sql.db_user_check_permission_for_waip(socket, waip_id);

      // Routen auf Wachen der eigenen Wachennummer begrenzen (em_alarmiert-Filter).
      // Dashboard-Sockets (kein wachen_nr) und Leitstellen-Sockets (1–5) sehen alle Routen.
      const wachen_nr = socket.data.wachen_nr;
      const wachen_nr_int = wachen_nr ? parseInt(wachen_nr) : 0;
      const filterByWache = wachen_nr && wachen_nr_int !== 0 && (wachen_nr_int < 1 || wachen_nr_int > 5);

      const payload = routen
        .filter((r) => !filterByWache || String(r.nr_wache).startsWith(wachen_nr))
        .map((r) => {
          // Mit Berechtigung die genaue Route, sonst die am Einsatzbereich gekürzte. Fehlt die genaue
          // Route (Schnittstelle liefert nur ein Polygon, keine Koordinaten), auch mit Berechtigung
          // die gekürzte nehmen - sie ist für jeden freigegeben.
          const geometry_str = (permissions && r.em_wgs84_route_full) || r.em_wgs84_route_half;
          const base = { station_id: r.station_id, nr_wache: r.nr_wache, name_wache: r.name_wache, color: osrm.wachen_color(r.nr_wache) };
          // Strecke/Fahrzeit nur mit Berechtigung: aus ihnen ließe sich sonst die Entfernung zum
          // echten Einsatzort ablesen (eingeschränkte Nutzer sehen nur die gekürzte Route)
          if (permissions && r.em_route_distanz != null && r.em_route_dauer != null) {
            base.distanz = r.em_route_distanz;
            base.dauer = r.em_route_dauer;
          }
          // Keine Route vorhanden (z.B. Wache liegt im Einsatzbereich) -> nur Label an der
          // Wachen-Position anzeigen, damit die Wache trotzdem sichtbar bleibt
          if (!geometry_str) return { ...base, coords: [r.wgs84_x, r.wgs84_y] };
          return { ...base, geometry: JSON.parse(geometry_str) };
        });

      if (payload.length) socket.emit("io.routes", payload);
    } catch (err) {
      logger.log("error", `Fehler beim Senden von Routen an Socket ${socket.id}: ${err.message}`);
    }
  };

  // Routen an alle verbundenen Sockets eines Einsatzes verteilen
  const routen_verteilen_rooms = async (waip_id) => {
    try {
      const socket_rooms = await sql.db_einsatz_get_waip_rooms(waip_id);
      for (const room of socket_rooms) {
        const sockets = await io.of("/waip").in(room.room.toString()).fetchSockets();
        for (const socket of sockets) {
          if (socket.data.waip_id === waip_id) {
            routen_verteilen_socket(waip_id, socket);
          }
        }
      }

      // Dashboard-Sockets mit Routen versorgen
      const waip_uuid = sql.db_einsatz_get_uuid_by_id(waip_id);
      if (waip_uuid) {
        const dbrd_sockets = await io.of("/dbrd").in(waip_uuid).fetchSockets();
        for (const socket of dbrd_sockets) {
          routen_verteilen_socket(waip_id, socket);
        }
      }
    } catch (err) {
      logger.log("error", `Fehler beim Verteilen von Routen für Einsatz ${waip_id}: ${err.message}`);
    }
  };

  // OSRM-Routen berechnen, in DB speichern und an alle verbundenen Clients senden
  const osrm_routen_berechnen = async (waip_id, einsatzdaten) => {
    const stationen = sql.db_routen_stationen_get(waip_id);
    if (!stationen || !stationen.length) {
      logger.log("log", `OSRM: Keine alarmierten Wachen mit Koordinaten für Einsatz ${waip_id}.`);
      return;
    }

    const hat_geometry = !!einsatzdaten.geometry;
    const einsatz_hat_koordinaten = !!(einsatzdaten.wgs84_x && einsatzdaten.wgs84_y);

    for (const station of stationen) {
      try {
        // Genaue Route von Wache zum Einsatzort (nur bei vorhandenen Einsatzkoordinaten,
        // sonst würde von 0,0 aus geroutet)
        // Strecke und Fahrzeit nur von der genauen Route (zum echten Einsatzort)
        const ergebnis_full = einsatz_hat_koordinaten
          ? await osrm.get_route(
              station.wgs84_x, station.wgs84_y,
              einsatzdaten.wgs84_x, einsatzdaten.wgs84_y
            )
          : null;
        const route_full = ergebnis_full ? ergebnis_full.geometry : null;

        let route_half;
        if (hat_geometry) {
          if (osrm.station_inside_boundary(station.wgs84_x, station.wgs84_y, einsatzdaten.geometry)) {
            // Wache liegt im Einsatzbereich: jede Route würde den echten Einsatzort verraten.
            // Für eingeschränkte Nutzer wird deshalb gar keine Route gespeichert.
            route_half = null;
            logger.log("log", `OSRM: Wache ${station.nr_wache} liegt im Einsatzbereich – route_half nicht berechnet.`);
          } else {
            // Route zum Schwerpunkt des Bereichs, am Rand abgeschnitten
            const centroid = osrm.get_centroid(einsatzdaten.geometry);
            const route_to_centroid = (await osrm.get_route(
              station.wgs84_x, station.wgs84_y,
              centroid.lat, centroid.lng
            )).geometry;
            route_half = osrm.clip_route_at_boundary(route_to_centroid, einsatzdaten.geometry);
          }
        } else {
          // Kein Bereich vorhanden: die genaue Route würde den Einsatzort verraten,
          // daher für eingeschränkte Nutzer keine Route speichern (nur Wachen-Label).
          route_half = null;
        }

        sql.db_route_speichern(waip_id, station.station_id, route_full, route_half,
          ergebnis_full ? ergebnis_full.distanz : null, ergebnis_full ? ergebnis_full.dauer : null);
        logger.log("log", `OSRM Route für Wache ${station.nr_wache} (Einsatz ${waip_id}) gespeichert.`);
      } catch (err) {
        logger.log("warn", `OSRM Route für Wache ${station.nr_wache} fehlgeschlagen: ${err.message}`);
      }
    }

    // Routen an alle aktuell verbundenen Clients senden
    await routen_verteilen_rooms(waip_id);
  };

  // TODO WAIP: Funktion um Clients remote "neuzustarten" (Seite neu laden), niedrige Prioritaet

  // Standby an alle Alarmmonitore eines veralteten Einsatzes senden, die diesen noch anzeigen
  const veralteten_einsatz_standby = async (waip) => {
    // Alarmmonitore ermitteln an die ein Standby gesendet werden muss
    const rooms_to_standby = await sql.db_einsatz_get_waip_rooms(waip.id);
    if (!rooms_to_standby) return;

    for (const room_to_standby of rooms_to_standby) {
      try {
        // für jede Wache (room_to_standby.room) die verbundenen Sockets(Clients) ermitteln und Standby senden
        const room_sockets = await io.of("/waip").in(room_to_standby.room.toString()).fetchSockets();

        // TODO hier wäre es besser, das standby an den Raum zu senden, nicht an jeden Socket

        for (const socket of room_sockets) {
          // Standby senden
          const same_id = await sql.db_client_check_waip_id(socket.id, waip.id);
          if (same_id) {
            // Einsatz-ID aus dem Websocket entfernen
            socket.data.waip_id = null;
            // Standby senden
            standby_verteilen_socket(socket);
            // Audio stoppen
            socket.emit("io.stopaudio", null);
            logger.log("log", `Standby an Alarmmonitor-Socket ${socket.id} gesendet.`);
            client_status_speichern(socket, null);
          }
        }
      } catch (error) {
        logger.log("error", `Fehler beim Senden des Standby für Einsatz ${waip.id} an Wache ${room_to_standby.room}: ${error}`);
      }
    }
  };

  // einen veralteten Einsatz aufräumen: Standby senden, archivieren, Dashboards trennen, löschen
  const veralteten_einsatz_aufraeumen = async (waip) => {
    logger.log("log", `Einsatz mit der ID ${waip.id} ist veraltet. Datenbank wird aufgeräumt.`);

    // Standby an die Alarmmonitore senden. Ein Fehler dabei darf das Löschen nicht verhindern,
    // sonst bliebe der Einsatz dauerhaft in der Datenbank stehen.
    try {
      await veralteten_einsatz_standby(waip);
    } catch (error) {
      logger.log("error", `Fehler beim Senden des Standby für Einsatz ${waip.id}: ${error}`);
    }

    // Brand-/Hilfeleistungseinsätze vor dem Löschen ins Kurz-Archiv übernehmen (nur öffentliche Angaben).
    // Muss vor io.deleted passieren, damit die Dashboards direkt ins Archiv weiterleiten können.
    let archiviert = false;
    try {
      archiviert = sql.db_einsatz_archivieren(waip.id);
      if (archiviert) logger.log("log", `Einsatz ${waip.id} wurde ins Kurz-Archiv übernommen.`);
    } catch (error) {
      logger.log("error", `Fehler beim Archivieren des Einsatzes ${waip.id}: ${error}`);
    }

    // Dashboards trennen
    // io.deletet an alle Socket senden die im Namespace /dbrd im Raum der alte_einsaetze.uuid sind
    try {
      const dbrd_sockets = await io.of("/dbrd").in(String(waip.uuid)).fetchSockets();
      // io.deletet an dbrd_sockets senden (archiviert = Weiterleitung ins Archiv statt zur Startseite)
      dbrd_sockets.forEach((socket) => {
        socket.emit("io.deleted", { archiviert: archiviert });
        logger.log("log", `Dashboard mit dem Socket ${socket.id} wurde getrennt, Einsatz gelöscht.`);
      });
    } catch (error) {
      logger.log("error", `Fehler beim Trennen der Dashboards für Einsatz ${waip.id}: ${error}`);
    }

    // Einsatz mit allen zugehörigen Daten löschen
    await sql.db_einsatz_loeschen(waip.id);
    logger.log("log", `Einsatz-Daten zu Einsatz ${waip.id} gelöscht.`);
  };

  // Funktion die alle xxx Sekunden ausgeführt wird. Jeder Schritt ist für sich abgesichert, damit ein
  // Fehler (z.B. gesperrte Datenbank) weder die Anwendung beendet noch die übrigen Schritte verhindert.
  const system_cleanup = async () => {
    // alte Einsätze aus der Datenbank laden und aufräumen
    try {
      const alte_einsaetze = await sql.db_einsaetze_get_old();
      for (const waip of alte_einsaetze || []) {
        try {
          await veralteten_einsatz_aufraeumen(waip);
        } catch (error) {
          logger.log("error", `Fehler beim Aufräumen des veralteten Einsatzes ${waip.id}: ${error}`);
        }
      }
    } catch (error) {
      logger.log("error", `Fehler beim Ermitteln veralteter Einsätze: ${error}`);
    }

    // alle User-Einstellungen prüfen und ggf. Standby senden, z.B. wenn Reset_Timestamp erreicht ist
    try {
      const socket_ids = await sql.db_socket_get_all_to_standby();
      if (socket_ids) {
        for (const row of socket_ids) {
          const sockets = await io.of("/waip").in(row.socket_id).fetchSockets();
          for (const socket of sockets) {
            // Einsatz-ID aus dem Websocket entfernen
            socket.data.waip_id = null;
            // Standby senden
            standby_verteilen_socket(socket);
            // Audio stoppen
            socket.emit("io.stopaudio", null);
            logger.log("log", `Standby an Alarmmonitor-Socket ${socket.id} gesendet`);
            client_status_speichern(socket, null);
          }
        }
      }
    } catch (error) {
      logger.log("error", `Fehler beim Zurücksetzen abgelaufener Alarmanzeigen: ${error}`);
    }

    // abgelaufene Einträge im Kurz-Archiv löschen (indizierte Abfrage, kostet ohne Treffer praktisch nichts)
    try {
      const archiv_geloescht = sql.db_archiv_aufraeumen();
      if (archiv_geloescht > 0) logger.log("log", `${archiv_geloescht} abgelaufene(r) Eintrag/Einträge im Kurz-Archiv gelöscht.`);
    } catch (error) {
      logger.log("error", `Fehler beim Aufräumen des Kurz-Archivs: ${error}`);
    }

    // Alarmmonitore vergessen, die sich lange nicht gemeldet haben (Übersicht „Alarmmonitore“)
    try {
      const monitore_geloescht = sql.db_monitore_aufraeumen();
      if (monitore_geloescht > 0) logger.log("log", `${monitore_geloescht} lange nicht verbundene(r) Alarmmonitor(e) aus der Übersicht entfernt.`);
    } catch (error) {
      logger.log("error", `Fehler beim Aufräumen der Alarmmonitor-Übersicht: ${error}`);
    }

    // loeschen alter Sounddaten nach Alter
    const retentionMinutes = app_cfg.global.time_to_delete_waip;
    const retentionMs = retentionMinutes * 60 * 1000;
    const nowTs = Date.now();
    let sound_dateien = [];
    try {
      sound_dateien = fs.readdirSync(process.cwd() + app_cfg.global.soundpath);
    } catch (error) {
      logger.log("error", `Sound-Verzeichnis ${app_cfg.global.soundpath} kann nicht gelesen werden: ${error}`);
    }
    sound_dateien.forEach((file) => {
      try {
        if (file.endsWith(".mp3") && !file.endsWith("_tmp.mp3") && !file.startsWith("bell")) {
          const fullPath = process.cwd() + app_cfg.global.soundpath + file;
          const stats = fs.statSync(fullPath);
          const age = nowTs - stats.mtimeMs;
          if (age > retentionMs) {
            fs.unlinkSync(fullPath);
            logger.log("log", `Veraltete Sound-Datei ${file} (> ${retentionMinutes}min) wurde gelöscht.`);
          }
        }
      } catch (error) {
        logger.log("error", `Fehler beim Löschen einer Sound-Datei ${file}: ${error}`);
      }
    });
  };

  // Aufräumen nie doppelt laufen lassen: dauert ein Durchlauf länger als das Intervall (z.B. bei
  // gesperrter Datenbank), wird der nächste Takt übersprungen statt parallel zu starten
  let cleanup_laeuft = false;
  const system_cleanup_takt = async () => {
    if (cleanup_laeuft) return;
    cleanup_laeuft = true;
    try {
      await system_cleanup();
    } catch (error) {
      logger.log("error", `Fehler beim Aufräumen: ${error}`);
    } finally {
      cleanup_laeuft = false;
    }
  };

  // verbundene Alarmmonitore eines Benutzers (optional nur einer aufgerufenen Nummer) neu laden lassen.
  // Der Monitor lädt erst, wenn der Server die Seite wirklich ausliefert (seite_sicher_neu_laden).
  // Rückgabe: Anzahl der benachrichtigten Monitore
  const monitore_neu_laden = (user_id, wache_nr) => {
    let anzahl = 0;
    for (const socket of io.of("/waip").sockets.values()) {
      const u = socket.data && socket.data.user;
      if (!u || u.id !== user_id) continue;
      if (wache_nr !== undefined && wache_nr !== null && String(socket.data.wachen_nr) !== String(wache_nr)) continue;
      socket.emit("io.neu_laden", null);
      anzahl++;
    }
    return anzahl;
  };

  // System alle xxx Sekunden aufräumen
  setInterval(system_cleanup_takt, app_cfg.global.system_cleanup_time);

  return {
    waip_verteilen_socket: waip_verteilen_socket,
    einsatz_verteilen_rooms: einsatz_verteilen_rooms,
    standby_verteilen_socket: standby_verteilen_socket,
    einsatz_anzeige_pruefen: einsatz_anzeige_pruefen,
    einsatz_ablauf_pruefen: einsatz_ablauf_pruefen,
    rmld_arr_verteilen_socket: rmld_arr_verteilen_socket,
    rmld_verteilen_rooms: rmld_verteilen_rooms,
    dbrd_verteilen_socket: dbrd_verteilen_socket,
    routen_verteilen_socket: routen_verteilen_socket,
    monitore_neu_laden: monitore_neu_laden,
  };
};
