module.exports = (io, sql, app_cfg, logger, waip, widgets) => {
  // Socket.IO-Konfigurationen

  // Fehlgeschlagene Verbindungsaufbauten (z.B. unbekannte Session-ID nach Neustart, ungültiger Transport,
  // Code 5 = nicht unterstütztes Protokoll; seit allowEIO3 in index.js sind auch socket.io-2-Clients erlaubt).
  // Pro IP und Fehlercode wird nur der erste Fehler eines Zeitfensters als Warnung geschrieben, weitere
  // werden gezählt und nach Ablauf des Fensters als eine Zusammenfassung protokolliert.
  const VERBINDUNGSFEHLER_FENSTER_MS = 10 * 60 * 1000;
  const VERBINDUNGSFEHLER_MAX_EINTRAEGE = 5000;
  const verbindungsfehler = new Map(); // "ip|code" -> { fields, code, message, eio, transport, beginn, unterdrueckt }

  // Query-Werte stammen vom Client: nur kurze, harmlose Zeichen übernehmen
  const query_wert = (wert) => (typeof wert === "string" && wert !== "" ? wert.replace(/[^\w.-]/g, "").slice(0, 16) : "-");

  // Art des Clients für die spätere Auswertung im Log grob einordnen (User-Agent und Merkmale der ersten Anfrage).
  // Nur ein Hinweis, Clients können das beliebig vortäuschen.
  const CLIENT_ARTEN = {
    browser: "Browser",
    python: "Python",
    socketio2: "socket.io 2 (z.B. Kiosk-Standby bis 1.4)",
    "nur-websocket": "nur WebSocket (z.B. Kiosk-Standby 1.5)",
    node: "Node.js",
    sonstiges: "sonstiger Client",
    unbekannt: "unbekannt",
  };
  const client_art_ermitteln = (user_agent, query) => {
    const ua = String(user_agent || "");
    query = query || {};
    if (/^Mozilla\//.test(ua)) return "browser";
    // python-engineio hängt time.time() als t=1795695033.8089526 an, Browser und Node einen kurzen Zeichencode
    if (/python|aiohttp|urllib/i.test(ua) || /^\d{9,}\.\d+$/.test(String(query.t || ""))) return "python";
    if (query.EIO !== "4") return "socketio2";
    if (query.transport === "websocket") return "nur-websocket";
    if (/node|undici|axios|got\b/i.test(ua)) return "node";
    return ua ? "sonstiges" : "unbekannt";
  };
  const client_info = (user_agent, query) => {
    const art = client_art_ermitteln(user_agent, query);
    const eio = query_wert((query || {}).EIO);
    const transport = query_wert((query || {}).transport);
    return { art, eio, transport, text: `${CLIENT_ARTEN[art]}, EIO=${eio}, ${transport}` };
  };
  // je Socket einmal aus der ersten Anfrage (Handshake) ermitteln
  const socket_client = (socket) => {
    if (!socket.data.client) socket.data.client = client_info(socket.handshake.headers["user-agent"], socket.handshake.query);
    return socket.data.client;
  };

  const verbindungsfehler_zusammenfassen = (eintrag) => {
    if (eintrag.unterdrueckt === 0) return;
    const minuten = Math.max(1, Math.round((Date.now() - eintrag.beginn) / 60000));
    logger.event(
      `Socket.IO-Verbindungsfehler von ${eintrag.fields.client_ip}: ${eintrag.unterdrueckt} weitere in ${minuten} Min. ` +
        `(${eintrag.message}, Code ${eintrag.code}, ${eintrag.client.text})`,
      {
        ...eintrag.fields,
        level: "warn",
        action: "socket-verbindungsfehler-zusammenfassung",
        category: "network",
        type: ["connection", "error"],
        outcome: "failure",
        reason: eintrag.message,
        wachalarm: {
          socket_fehlercode: eintrag.code,
          client_art: eintrag.client.art,
          socket_eio: eintrag.client.eio,
          socket_transport: eintrag.client.transport,
          anzahl_unterdrueckt: eintrag.unterdrueckt,
        },
      }
    );
  };

  io.engine.on("connection_error", (err) => {
    const fields = err.req ? logger.from_req(err.req) : {};
    const client = client_info(err.req && err.req.headers["user-agent"], err.req && err.req._query);
    const schluessel = `${fields.client_ip}|${err.code}`;
    const jetzt = Date.now();

    const eintrag = verbindungsfehler.get(schluessel);
    if (eintrag && jetzt - eintrag.beginn < VERBINDUNGSFEHLER_FENSTER_MS) {
      eintrag.unterdrueckt++;
      return;
    }
    if (eintrag) {
      verbindungsfehler_zusammenfassen(eintrag);
      verbindungsfehler.delete(schluessel);
    }
    // Schutz vor unbegrenztem Wachstum bei sehr vielen Adressen: dann ohne Zählung weiter protokollieren
    if (verbindungsfehler.size < VERBINDUNGSFEHLER_MAX_EINTRAEGE) {
      verbindungsfehler.set(schluessel, { fields, code: err.code, message: err.message, client, beginn: jetzt, unterdrueckt: 0 });
    }

    logger.event(
      `Socket.IO-Verbindungsfehler von ${fields.client_ip}: ${err.message} (Code ${err.code}, ${client.text})` +
        ` – weitere gleiche Fehler dieser IP werden ${VERBINDUNGSFEHLER_FENSTER_MS / 60000} Min. lang nur gezählt`,
      {
        ...fields,
        level: "warn",
        action: "socket-verbindungsfehler",
        category: "network",
        type: ["connection", "error"],
        outcome: "failure",
        reason: err.message,
        wachalarm: { socket_fehlercode: err.code, client_art: client.art, socket_eio: client.eio, socket_transport: client.transport },
      }
    );
  });

  // abgelaufene Zeitfenster zusammenfassen und aufräumen, auch wenn die IP keine weiteren Fehler mehr erzeugt
  setInterval(() => {
    const jetzt = Date.now();
    for (const [schluessel, eintrag] of verbindungsfehler) {
      if (jetzt - eintrag.beginn >= VERBINDUNGSFEHLER_FENSTER_MS) {
        verbindungsfehler_zusammenfassen(eintrag);
        verbindungsfehler.delete(schluessel);
      }
    }
  }, 60 * 1000).unref();

  // Gemeinsame Felder fuer Ereignisse eines Alarmmonitors/Dashboards
  const socket_fields = (socket, remote_ip, extra) => {
    const client = socket_client(socket);
    return {
      ...logger.from_socket(socket, remote_ip),
      wachalarm: {
        socket_id: socket.id,
        namespace: socket.nsp.name,
        wache_nr: socket.data.wachen_nr,
        client_art: client.art,
        socket_eio: client.eio,
        socket_transport: client.transport,
        ...extra,
      },
    };
  };

  // angemeldeter Benutzer der Session (Passport-ID), null für Gäste. Eine abgelaufene Anmeldung über Keycloak
  // (siehe OIDC_<ID>_SESSION_STUNDEN) zählt als Gast, auch wenn die Session selbst noch läuft.
  const session_user_id = (session) => {
    if (!session || !session.passport || !session.passport.user) return null;
    if (session.oidc && Date.now() > session.oidc.ablauf) return null;
    return session.passport.user;
  };

  // Wachalarm
  const nsp_waip = io.of("/waip");
  nsp_waip.on("connection", (socket) => {
    // socket.data.user wird beim WAIP-Event frisch aus der DB geladen (siehe unten).
    // Damit ist die Berechtigungspruefung vollstaendig unabhaengig vom Passport-Snapshot
    // aus dem WebSocket-Handshake, der durch Race Conditions inkonsistent sein kann.
    socket.data.user = null;

    // Client-IP ermitteln
    const remote_ip = getRemoteIp(socket);
    const connected_at = Date.now();

    // Alarmmonitor eines angemeldeten Benutzers für die Übersicht „Alarmmonitore“ als gesehen vermerken
    // (Gäste nicht). Fehler hier dürfen den Monitor nie stören.
    const monitor_gesehen = () => {
      try {
        const user_id = socket.data.user && socket.data.user.id;
        if (user_id && socket.data.wachen_nr !== undefined) sql.db_monitor_gesehen(user_id, socket.data.wachen_nr, remote_ip);
      } catch (error) {
        logger.log("error", `Fehler beim Vermerken des Alarmmonitors ${socket.id}: ${error && error.message}`);
      }
    };

    // Session-Reload: haelt die Session im Store am Leben damit sie nicht ablaeuft.
    // Aktualisiert zusaetzlich socket.data.user, damit Berechtigungsaenderungen
    // (z.B. durch Admin) ohne Seiten-Reload wirksam werden.
    let session_fehlt_gemeldet = false;
    const session_timer = setInterval(() => {
      // ohne Session (z.B. Session-Store beim Verbindungsaufbau nicht erreichbar) gibt es nichts zu erneuern;
      // ein Fehler hier würde sonst im Timer auftreten und die gesamte Anwendung beenden
      if (!socket.request.session || typeof socket.request.session.reload !== "function") {
        if (!session_fehlt_gemeldet) {
          session_fehlt_gemeldet = true;
          logger.log("warn", `Keine Session für Socket ${socket.id} (${remote_ip}) vorhanden, Erneuerung übersprungen.`);
        }
        return;
      }
      try {
        socket.request.session.reload(async (err) => {
          if (!err) {
            try {
              // Ablaufzeit verlängern: touch() setzt das Cookie wieder auf die volle Laufzeit, store.touch()
              // schreibt nur das neue Ablaufdatum (und nur, solange die Session noch gültig ist).
              // Kein save(): Das gespeicherte Session-JSON enthält das Cookie-Ablaufdatum vom Anlegen der
              // Session (der HTTP-Keepalive aktualisiert per touch nur die Spalte "expired"). Ein save()
              // schrieb dieses alte Datum zurück und ließ die Session sofort ablaufen -> Verbindungsabbruch.
              socket.request.session.touch();
              socket.request.sessionStore.touch(socket.request.session.id, socket.request.session, () => {});

              // User frisch aus DB laden, damit Berechtigungsaenderungen wirken
              const passport_id = session_user_id(socket.request.session);
              if (passport_id) {
                const refreshed_user = await sql.auth_deserializeUser(passport_id);
                if (refreshed_user) {
                  socket.data.user = refreshed_user;
                  monitor_gesehen();
                  logger.log("debug", `Session und User fuer ${remote_ip} (${socket.id}) erneuert: ${refreshed_user.user}.`);
                } else {
                  // User nicht mehr in DB -> als Gast behandeln
                  socket.data.user = { id: null, user: "Gast", permissions: null };
                  logger.log("warn", `User nach Session-Reload nicht mehr in DB, Socket ${socket.id} wird als Gast behandelt.`);
                }
              } else {
                logger.log("debug", `Session fuer ${remote_ip} (${socket.id}) erneuert (kein Passport-User).`);
              }
            } catch (refreshErr) {
              logger.log("error", `Fehler beim Aktualisieren des Users nach Session-Reload fuer ${socket.id}: ${refreshErr.message}`);
            }
          } else {
            const user_name = socket.data.user ? socket.data.user.user : "Gast";
            logger.event(`Fehler beim Erneuern der Session fuer ${remote_ip} (${socket.id} ${user_name}), Verbindung wird zurueckgesetzt: ${err.message} [${socket_client(socket).text}]`, {
              ...socket_fields(socket, remote_ip),
              level: "warn",
              action: "session-erneuerung",
              category: "session",
              type: "error",
              outcome: "failure",
              error: err,
            });
            socket.emit("io.error", `Fehler beim Erneuern der Session fuer (${socket.id}), Verbindung wird zurueckgesetzt!`);
            socket.conn.close();
          }
        });
      } catch (error) {
        logger.log("error", `Fehler beim Erneuern der Session fuer ${socket.id}: ${error && error.message}`);
      }
    }, app_cfg.global.session_cookie_max_age / 2); // Reload alle 30 Minuten (bei 1 Stunde Session-Cookie)

    // Verbindungsfehler protokollieren
    socket.on("connection_error", (err) => {
      logger.log("error", err.message);
    });

    // trennen protokollieren und Client-Socket aus DB löschen
    socket.on("disconnect", (reason, details) => {
      logger.event(`Alarmmonitor von ${remote_ip} (${socket.id}) geschlossen. (Grund: ${reason}) [${socket_client(socket).text}]`, {
        ...socket_fields(socket, remote_ip),
        action: "monitor-getrennt",
        category: ["network", "session"],
        type: ["connection", "end"],
        outcome: "success",
        reason: reason,
        duration_ms: Date.now() - connected_at,
      });
      monitor_gesehen();
      sql.db_client_delete(socket).catch((error) => logger.log("error", `Fehler beim Entfernen des Clients ${socket.id}: ${error}`));
      clearInterval(session_timer);
      widgets.monitor_trennen(socket);
    });

    // bei jedem Connect die Server-Version senden, damit der Client diese prueft und die Seite ggf. neu laedt
    socket.emit("io.version", app_cfg.global.app_id);

    // Aufruf des Alarmmonitors einer bestimmten Wache verarbeiten
    socket.on("WAIP", async (wachen_nr, optionen) => {
      try {
        // Monitor-Optionen aus der Adresse (z.B. ?wetter=on), nur bekannte Werte übernehmen
        const wetter_option = optionen && typeof optionen === "object" ? optionen.wetter : null;
        socket.data.widgets_parameter = { wetter: wetter_option === "on" || wetter_option === "off" ? wetter_option : null };

        // prüfen ob Wachenummer in der Datenbank hinterlegt ist
        const result = await sql.db_wache_vorhanden(wachen_nr);
        if (!result) {
          throw `Abfrage der Wache ${wachen_nr} lieferte kein Ergebnis!`;
        }

        // User frisch aus der DB laden und in socket.data.user speichern.
        // Passport setzt socket.request.user nur einmalig beim Handshake (Snapshot).
        // Durch Race Conditions kann dieser Snapshot beim Eintreffen eines Alarms
        // fehlen oder veraltet sein. socket.data ist unser eigener, stabiler Speicher.
        const passport_id = session_user_id(socket.request.session);
        const fresh_user = passport_id ? await sql.auth_deserializeUser(passport_id) : null;
        socket.data.user = fresh_user || { id: null, user: "Gast", permissions: null };
        logger.log("debug", `WAIP: User fuer Socket ${socket.id} geladen: ${socket.data.user.user} (Rechte: ${socket.data.user.permissions}).`);

        // Permissions jetzt schon in waip_clients schreiben (Standby), damit
        // db_user_check_permission_for_waip sie bei einem sofort eingehenden Alarm findet.
        // Muss VOR socket.join() passieren, damit kein Alarm ohne Permissions durchrutscht.
        await sql.db_client_update_status(socket, "Standby");

        // Raum der Wache beitreten
        socket.data.wachen_nr = String(wachen_nr);
        socket.join(wachen_nr);
        monitor_gesehen();
        logger.event(`Alarmmonitor Nr. ${wachen_nr} wurde von ${remote_ip} (${socket.id}) aufgerufen. [${socket_client(socket).text}]`, {
          ...socket_fields(socket, remote_ip, { rechte: socket.data.user.permissions }),
          db: "waip",
          action: "monitor-verbunden",
          category: ["network", "session"],
          type: ["connection", "start"],
          outcome: "success",
        });

        // anzuzeigenden Einsatz für die aktuelle Wache und den aktuellen User abfragen
        const waip_data = await sql.db_einsatz_for_client_ermitteln(socket, wachen_nr);

        // prüfen, ob der Einsatz noch angezeigt werden darf (gleiche Regel wie bei der Alarmierung,
        // inkl. Alarmierungszeitpunkt der Wache bei Nachalarmierung)
        const anzeige = waip_data ? await waip.einsatz_anzeige_pruefen(socket, waip_data.id, wachen_nr) : null;
        const einsatzdaten = anzeige ? anzeige.einsatzdaten : null;

        // wenn Einsatz vorhanden, dann diesen senden, sonst Standby senden
        if (einsatzdaten) {
          // Einsatz senden, falls vorhanden
          logger.log("log", `Einsatz ${einsatzdaten.id} für Wache ${wachen_nr} vorhanden, wird jetzt an Client ${socket.id} gesendet.`);

          // letzten Einsatz an Alarmmonitor senden
          waip.waip_verteilen_socket(einsatzdaten, socket, wachen_nr, anzeige.ablaufzeit);

          // alle vorhanden Rückmeldungen zur Wache aus Datenbank laden
          const rmld_waip_arr = await sql.db_rmlds_get_for_wache(wachen_nr, einsatzdaten.id, null);

          // vorhandene Rückmeldungen an Alarmmonitor senden
          if (rmld_waip_arr) {
            waip.rmld_arr_verteilen_socket(rmld_waip_arr, socket);
          }

          // Routen senden (wenn OSRM aktiviert)
          waip.routen_verteilen_socket(einsatzdaten.id, socket);
        } else {
          // Standby an Alarmmonitor senden
          waip.standby_verteilen_socket(socket);
          logger.log("log", `Kein Einsatz für Wache ${wachen_nr} vorhanden, gehe in Standby.`);
        }

        // Standby-Widgets (Wetter, Warnungen, Kalender) einrichten und erste Daten senden
        widgets.monitor_starten(socket);
      } catch (error) {
        const logMessage = `Fehler beim Aufruf des Alarmmonitors Nr. ${wachen_nr} von ${remote_ip} (${socket.id})! ${error}`;
        logger.event(logMessage, {
          ...socket_fields(socket, remote_ip, { wache_nr: String(wachen_nr).slice(0, 64) }),
          level: "warn",
          action: "monitor-verbunden",
          category: ["network", "session"],
          type: ["connection", "start"],
          outcome: "failure",
          error: error,
        });

        // Fehlermeldung senden und Verbindung trennen
        socket.emit("io.error", logMessage);
        socket.disconnect(true);
      }
    });

    // Nachfrage des Monitors, wenn seine Anzeigezeit abgelaufen ist, aber kein Standby kam
    socket.on("waip_ablauf_pruefen", async (waip_id, ack) => {
      if (typeof ack !== "function") return;
      try {
        const id = Number(waip_id);
        if (!Number.isInteger(id) || id <= 0) return ack({ anzeigen: false });
        ack(await waip.einsatz_ablauf_pruefen(socket, id));
      } catch (error) {
        logger.log("error", `Fehler bei der Ablauf-Nachfrage von ${remote_ip} (${socket.id}) zu Einsatz ${waip_id}: ${error}`);
        ack({ anzeigen: null });
      }
    });

    // Ergebnis der clientseitigen Netzkopplungspruefung entgegennehmen
    socket.on("netzkopplung_check", async (data) => {
      try {
        if (!data || !Array.isArray(data.results)) {
          logger.log("debug", `Ungueltige Netzkopplungspruefung von ${remote_ip} (${socket.id}) ignoriert.`);
          return;
        }

        // Nur konfigurierte Testadressen werten, die Angaben des Clients sind nicht vertrauenswuerdig
        const urls = app_cfg.public.netzkopplung_check_urls;
        const erreichbar = urls.filter((url) => data.results.some((r) => r && r.url === url && r.reachable === true));
        const hosts = erreichbar.map((url) => {
          try {
            return new URL(url).hostname;
          } catch (e) {
            return url;
          }
        });

        // 0 = keine, 1 = alle, 2 = einzelne Testadressen erreichbar. Schon eine erreichbare
        // Adresse bedeutet Internet-Zugriff (z.B. ueber einen Proxy mit Freigabeliste).
        let status = 0;
        if (erreichbar.length > 0) {
          status = erreichbar.length === urls.length ? 1 : 2;
        }

        // Im Socket merken, damit db_client_update_status das Ergebnis uebernehmen kann,
        // falls der Client-Eintrag noch nicht existiert (z.B. direkt nach einem Reconnect)
        socket.data.netzkopplung = { status: status, erreichbar: hosts.length > 0 ? hosts.join(", ") : null };
        await sql.db_client_update_netzkopplung(socket);
        // Jede Pruefung protokollieren, damit der Verlauf je Client nachvollziehbar ist
        const status_text = ["nein", "ja", "teilweise"][status];
        logger.event(
          status > 0
            ? `Client ${remote_ip} (${socket.id}) erreicht ${status === 1 ? "alle" : "einzelne"} Internet-Testadressen (${hosts.join(", ")}), Verdacht auf Netzkopplung.`
            : `Netzkopplungspruefung von ${remote_ip} (${socket.id}): keine Internet-Testadresse erreichbar.`,
          {
            ...socket_fields(socket, remote_ip, {
              netzkopplung: { status: status, status_text: status_text, erreichbar: hosts.length > 0 ? hosts : undefined, geprueft: urls.length },
            }),
            level: status > 0 ? "warn" : "info",
            kind: status > 0 ? "alert" : "event",
            action: "netzkopplung-pruefung",
            category: ["network", "intrusion_detection"],
            type: status > 0 ? ["connection", "indicator"] : "info",
            outcome: "success",
          }
        );
      } catch (error) {
        logger.log("error", `Fehler bei Verarbeitung der Netzkopplungspruefung von ${remote_ip} (${socket.id}): ${error.message}`);
      }
    });
  });

  // Dashboard
  const nsp_dbrd = io.of("/dbrd");
  nsp_dbrd.on("connection", (socket) => {
    // socket.data.user wird beim dbrd-Event frisch aus der DB geladen (siehe unten).
    socket.data.user = null;

    // Client-IP ermitteln
    const remote_ip = getRemoteIp(socket);
    const connected_at = Date.now();

    // Verbindungsfehler protokollieren
    socket.on("connection_error", (err) => {
      logger.log("error", err.message);
    });

    // trennen protokollieren und Client-Socket aus DB löschen
    socket.on("disconnect", (reason, details) => {
      logger.event(`Dashboard von ${remote_ip} (${socket.id}) geschlossen. (Grund: ${reason}) [${socket_client(socket).text}]`, {
        ...socket_fields(socket, remote_ip),
        action: "dashboard-getrennt",
        category: ["network", "session"],
        type: ["connection", "end"],
        outcome: "success",
        reason: reason,
        duration_ms: Date.now() - connected_at,
      });
      sql.db_client_delete(socket).catch((error) => logger.log("error", `Fehler beim Entfernen des Clients ${socket.id}: ${error}`));
    });

    // bei jedem Connect die Server-Version senden, damit der Client diese prueft und die Seite ggf. neu laedt
    socket.emit("io.version", app_cfg.global.app_id);

    // Aufruf des Dashboards für einen bestimmten Einsatz-UUID verarbeiten
    socket.on("dbrd", async (uuid) => {
      try {
        // prüfen ob Dashboard/Einsatz vorhanden
        const dbrd = await sql.db_einsatz_check_uuid(uuid);
        if (!dbrd) {
          throw `Das Dashboards mit der UUID ${uuid} ist nicht mehr vorhanden (Anfrage lieferte kein Ergebnis)!`;
        } else {
          // User frisch aus der DB laden (analog zum WAIP-Event).
          const dbrd_passport_id = session_user_id(socket.request.session);
          const dbrd_fresh_user = dbrd_passport_id ? await sql.auth_deserializeUser(dbrd_passport_id) : null;
          socket.data.user = dbrd_fresh_user || { id: null, user: "Gast", permissions: null };
          logger.log("debug", `DBRD: User fuer Socket ${socket.id} geladen: ${socket.data.user.user} (Rechte: ${socket.data.user.permissions}).`);

          // Permissions in waip_clients schreiben bevor socket.join, damit
          // db_user_check_permission_for_waip sie sofort findet.
          await sql.db_client_update_status(socket, "Standby");

          // Dashboard/Einsatz scheint vorhanden/plausibel, Socket-Room beitreten
          socket.join(dbrd.uuid);
          logger.event(`Dashboard mit der UUID ${uuid} wurde von ${remote_ip} (${socket.id}) aufgerufen. [${socket_client(socket).text}]`, {
            ...socket_fields(socket, remote_ip, { einsatz_uuid: dbrd.uuid, einsatz_id: dbrd.id, rechte: socket.data.user.permissions }),
            db: "dbrd",
            action: "dashboard-verbunden",
            category: ["network", "session"],
            type: ["connection", "start"],
            outcome: "success",
          });

          // Einsatz an Dashboard senden
          waip.dbrd_verteilen_socket(dbrd.uuid, socket).catch((error) =>
            logger.log("error", `Fehler beim Senden des Dashboards ${dbrd.uuid} an ${socket.id}: ${error}`)
          );

          // alle vorhanden Rückmeldungen zum Dashboard aus Datenbank laden
          const rmld_waip_arr = await sql.db_rmlds_get_for_wache(0, dbrd.id, null);

          // vorhandene Rückmeldungen an Alarmmonitor senden
          if (rmld_waip_arr) {
            waip.rmld_arr_verteilen_socket(rmld_waip_arr, socket);
          }
        }
      } catch (error) {
        const logMessage = `Fehler beim Aufruf des Dashboards mit der UUID ${uuid} von ${remote_ip} (${socket.id})! ${error}`;
        logger.event(logMessage, {
          ...socket_fields(socket, remote_ip, { einsatz_uuid: typeof uuid === "string" ? uuid.slice(0, 64) : undefined }),
          level: "warn",
          action: "dashboard-verbunden",
          category: ["network", "session"],
          type: ["connection", "start"],
          outcome: "failure",
          error: error,
        });

        // Fehlermeldung senden und Verbindung trennen
        socket.emit("io.error", logMessage);
        socket.disconnect(true);
      }
    });
  });

  // Hilfsfunktion zum Ermitteln der Client-IP aus dem Socket
  const getRemoteIp = (socket) => {
    // Verbesserte IP-Adress-Ermittlung
    let client_ip = null;

    // Liste der möglichen Proxy-Header in Prioritätsreihenfolge
    const proxy_headers = [
      "x-real-ip",
      "x-client-ip",
      "cf-connecting-ip",
      "fastly-client-ip",
      "true-client-ip",
      "x-cluster-client-ip",
      "x-forwarded-for",
      "forwarded-for",
      "forwarded",
    ];

    // Durchsuche alle Proxy-Header
    for (const header of proxy_headers) {
      if (socket.handshake.headers[header]) {
        // Bei x-forwarded-for den ersten Eintrag nehmen (original client)
        if (header === "x-forwarded-for") {
          client_ip = socket.handshake.headers[header].split(",")[0].trim();
        } else {
          client_ip = socket.handshake.headers[header];
        }
        break;
      }
    }

    // Fallback auf Socket-Adresse
    if (!client_ip) {
      client_ip = socket.handshake.address;
    }

    // Bei IPv6-Format (::ffff:xxx.xxx.xxx.xxx) nur den IPv4-Teil verwenden
    if (client_ip && client_ip.includes("::ffff:")) {
      client_ip = client_ip.split("::ffff:")[1];
    }

    // Fallback auf localhost wenn keine IP gefunden wurde
    return client_ip;
  };
};
