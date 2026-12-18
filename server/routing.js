module.exports = function (app, sql, app_cfg, passport, auth, saver, logger, tts, widgets, oidc, waip) {
  // HTTP-Antworten mit Fehlerstatus (401/403/404/5xx) strukturiert protokollieren
  app.use(logger.http_error_middleware);

  // Änderungen an der Konfiguration durch Administratoren protokollieren
  const config_event = (req, message, action, type, wachalarm) => {
    logger.event(message, {
      ...logger.from_req(req),
      action: action,
      category: "configuration",
      type: type,
      outcome: "success",
      wachalarm: wachalarm,
    });
  };

  // Erfolgreiche Anmeldung protokollieren
  const login_success = (req, user, methode) => {
    logger.event(`Benutzer ${user.user} hat sich angemeldet (${methode}).`, {
      ...logger.from_req(req),
      user: { name: user.user, id: user.id },
      action: "login",
      category: "authentication",
      type: "start",
      outcome: "success",
      wachalarm: { login_methode: methode, angemeldet_bleiben: methode === "passwort" ? Boolean(req.body.rememberme) : undefined },
    });
  };
  // Hilfsfunktion zum prüfen ob der Inhaltstyp JSON ist
  const checkContentType = (req, res, next) => {
    if (!req.is("application/json")) {
      const msg = `Der Inhalt der Anfrage wurde mit ungültigem oder nicht erlaubtem Medientyp übermittelt (${req.originalUrl}).`;
      res.status(415).send(msg);
      logger.log("error", msg);
    } else {
      next();
    }
  };

  // Hilfsfunktion zum Ermitteln der Client-IP
  const getRemoteIp = (req) => {
    // Prüfe verschiedene Header in der Reihenfolge ihrer Zuverlässigkeit
    const headers = [req.headers["x-real-ip"], req.headers["x-forwarded-for"], req.socket.remoteAddress];

    for (const header of headers) {
      if (!header) continue;

      // Bei x-forwarded-for nehmen wir die erste IP (Client-IP)
      if (header === req.headers["x-forwarded-for"]) {
        const ips = header.split(",").map((ip) => ip.trim());
        if (ips.length > 0) return ips[0];
      } else {
        return header;
      }
    }

    // Fallback auf localhost wenn keine IP gefunden wurde
    return "127.0.0.1";
  };

  /* ########################### */
  /* ##### Statische Seiten #### */
  /* ########################### */

  // Startseite
  app.get("/", async (req, res, next) => {
    try {
      let user_waips = null;
      let user_dbrds = null;
      if (req.user) {
        // Alarmmonitore und aktuelle Dashboards fuer den User laden
        user_waips = await sql.db_get_user_waips(req.user.id);
        user_dbrds = await sql.db_get_user_dbrds(req.user.id);
      }
      // Anzahl laufender Einsätze für die Dashboard-Kachel (dieselbe Liste wie die öffentliche Dashboard-Übersicht)
      const einsaetze = await sql.db_einsatz_get_active();
      res.render("page_home", {
        public: app_cfg.public,
        title: "Wachalarm IP-Web",
        user: req.user,
        user_waips: user_waips,
        user_dbrds: user_dbrds,
        einsaetze_aktiv: einsaetze ? einsaetze.length : 0,
        session_max_age: app_cfg.global.session_cookie_max_age,
      });
    } catch (error) {
      const err = new Error(`Fehler beim Laden der Startseite. ` + error);
      logger.log("error", err);
      err.status = 500;
      next(err);
    }
  });

  // Ueber die Anwendung
  app.get("/ueber", (req, res) => {
    res.render("about", {
      public: app_cfg.public,
      title: "Über",
      user: req.user,
      session_max_age: app_cfg.global.session_cookie_max_age,
    });
  });

  // Impressum
  app.get("/impressum", (req, res) => {
    if (app_cfg.public.ext_imprint) {
      res.redirect(app_cfg.public.url_imprint);
    } else {
      res.render("imprint", {
        public: app_cfg.public,
        title: "Impressum",
        user: req.user,
        session_max_age: app_cfg.global.session_cookie_max_age,
      });
    }
  });

  // Datenschutzerklaerung
  app.get("/datenschutz", (req, res) => {
    if (app_cfg.public.ext_privacy) {
      res.redirect(app_cfg.public.url_privacy);
    } else {
      res.render("privacy", {
        public: app_cfg.public,
        title: "Datenschutzerklärung",
        user: req.user,
        session_max_age: app_cfg.global.session_cookie_max_age,
        archiv_tage: app_cfg.global.archive_days,
        einsatz_minuten: app_cfg.global.time_to_delete_waip,
      });
    }
  });

  /* ##################### */
  /* ######## API ######## */
  /* ##################### */

  // Aufruf von /api
  app.get("/api", (req, res, next) => {
    const err = new Error(`Der Aufruf dieser Seite ist nicht gestattet. 
     Kontaktieren Sie den Betreiber der Seite für weitere Informationen.`);
    logger.log("error", err);
    err.status = 403;
    next(err);
  });

  // API-Token abrufen
  // Ohne Session: die API arbeitet nur mit dem Token, fehlgeschlagene Anmeldungen bekommen 401 als JSON
  // (vorher Umleitung mit failureFlash, ohne connect-flash endete das in "req.flash is not a function")
  app.post("/api/get_token", (req, res, next) => {
    passport.authenticate("local", { session: false }, async (err, user) => {
      if (err) {
        return next(err);
      }
      if (!user) {
        return res.status(401).json({ msg: "Authentifizierung fehlgeschlagen! Bitte prüfen Sie Benutzername und Passwort." });
      }
      req.user = user;
      const new_token = await auth.ensureApi(req.user.id);
      logger.event(`API-Token für ${req.user.user} ${new_token ? "ausgestellt" : "verweigert (keine API-Berechtigung)"}.`, {
        ...logger.from_req(req),
        level: new_token ? "info" : "warn",
        action: "api-token",
        category: ["authentication", "api"],
        type: new_token ? "allowed" : "denied",
        outcome: new_token ? "success" : "failure",
        reason: new_token ? undefined : "keine-api-berechtigung",
      });
      if (new_token) {
        res.json({ message: "Neues Zugangs-Token generiert", token: new_token });
      } else {
        res.status(401).json({ msg: "Keine Berechtigung zur Nutzung der Rest-API" });
      }
    })(req, res, next);
  });

  // POST von neuen oder aktualisierten Einsätzen
  app.post("/api/einsatzdaten", passport.authenticate("jwt", { session: false }), checkContentType, async (req, res) => {
    try {
      // Client-IP ermitteln
      const remote_ip = getRemoteIp(req);
      // Einsatz speichern
      const result = await saver.save_einsatz(req.body, remote_ip);
      // Protokollieren (nur IDs und Zähler, keine Einsatzinhalte)
      const msg = "Einsatzdaten erfolgreich übermittelt und verarbeitet (/api/einsatzdaten).";
      logger.event(result ? `Einsatz ${result.waip_id} von ${remote_ip} empfangen und gespeichert.` : `Einsatz von ${remote_ip} empfangen, aber verworfen (keine aktive Wache beteiligt).`, {
        ...logger.from_req(req),
        action: result ? "einsatz-empfangen" : "einsatz-verworfen",
        category: "api",
        type: "creation",
        outcome: "success",
        reason: result ? undefined : "keine-aktive-wache",
        wachalarm: result ? { einsatz_id: result.waip_id, anzahl_wachen: result.anzahl_wachen, anzahl_einsatzmittel: result.anzahl_einsatzmittel } : undefined,
      });
      // OK zurücksenden
      res.status(200);
      res.send(msg);
    } catch (error) {
      // Fehler Protokollieren und Fehlermeldung senden
      const msg = "Fehler bei der Datenverarbeitung (/api/einsatzdaten).";
      logger.event(msg + " " + error, {
        ...logger.from_req(req),
        level: "error",
        action: "einsatz-empfangen",
        category: "api",
        type: "error",
        outcome: "failure",
        error: error,
      });
      res.status(500);
      res.send(msg);
    }
  });

  // POST des aktuellen Status eines Einsatzes (laufend, abgeschlossen)
  app.post("/api/einsatzstatus", passport.authenticate("jwt", { session: false }), checkContentType, async (req, res) => {
    try {
      // Client-IP ermitteln
      const remote_ip = getRemoteIp(req);
      // Rückmeldungen speichern
      await saver.save_einsatzstatus(req.body, remote_ip);
      const msg = "Einsatzstatus erfolgreich aktualisiert (/api/einsatzstatus).";
      logger.log("log", msg);
      // OK zurücksenden
      res.status(200);
      res.send(msg);
    } catch (error) {
      // Fehler Protokollieren und Fehlermeldung senden
      const msg = "Fehler bei der Datenverarbeitung (/api/einsatzstatus).";
      logger.log("error", msg + " " + error);
      res.status(500);
      res.send(msg);
    }
  });

  // POST von neuen oder aktualisierten Rückmeldungen
  app.post("/api/rueckmeldung", passport.authenticate("jwt", { session: false }), checkContentType, async (req, res) => {
    try {
      // Client-IP ermitteln
      const remote_ip = getRemoteIp(req);
      // Rückmeldungen speichern
      await saver.save_rmld(req.body, remote_ip);
      const msg = "Rückmeldungen erfolgreich übermittelt und verarbeitet (/api/rueckmeldung).";
      logger.event(msg, {
        ...logger.from_req(req),
        action: "rueckmeldung-empfangen",
        category: "api",
        type: "creation",
        outcome: "success",
        wachalarm: { anzahl_rueckmeldungen: Array.isArray(req.body) ? req.body.length : undefined },
      });
      // OK zurücksenden
      res.status(200);
      res.send(msg);
    } catch (error) {
      // Fehler Protokollieren und Fehlermeldung senden
      const msg = "Fehler bei der Datenverarbeitung (/api/rueckmeldung).";
      logger.event(msg + " " + error, {
        ...logger.from_req(req),
        level: "error",
        action: "rueckmeldung-empfangen",
        category: "api",
        type: "error",
        outcome: "failure",
        error: error,
      });
      res.status(500);
      res.send(msg);
    }
  });

  // POST von neuen oder aktualisierten Statusmeldungen
  app.post("/api/einsatzmittel", passport.authenticate("jwt", { session: false }), checkContentType, async (req, res) => {
    try {
      // Client-IP ermitteln
      const remote_ip = getRemoteIp(req);
      // Einsatzmittel speichern
      await saver.save_einsatzmittel(req.body, remote_ip);
      logger.log("log", "Einsatzmittel erfolgreich übermittelt und verarbeitet (/api/einsatzmittel).");
      res.sendStatus(200);
    } catch (error) {
      // Fehler Protokollieren und Fehlermeldung senden
      const msg = "Fehler bei der Datenverarbeitung (/api/einsatzmittel).";
      logger.log("error", msg + " " + error);
      res.status(500);
      res.send(msg);
    }
  });

  /* ##################### */
  /* ####### Login ####### */
  /* ##################### */

  // Loginseite
  app.get("/login", (req, res) => {
    res.render("login", {
      public: app_cfg.public,
      title: "Login",
      user: req.user,
      session_max_age: app_cfg.global.session_cookie_max_age,
      error: req.query.error || null,
    });
  });

  // Login-Formular verarbeiten
  app.post("/login", (req, res, next) => {
    passport.authenticate("local", (err, user, info) => {
      if (err) {
        return next(err);
      }
      if (!user) {
        const msg = encodeURIComponent("Authentifizierung fehlgeschlagen! Bitte prüfen Sie Benutzername und Passwort.");
        return res.redirect("/login?error=" + msg);
      }
      req.logIn(user, (err) => {
        if (err) {
          return next(err);
        }
        if (req.body.rememberme) {
          // der Benutzer muss sich fuer 5 Jahre nicht anmelden
          req.session.cookie.maxAge = 5 * 365 * 24 * 60 * 60 * 1000;
        }
        login_success(req, user, "passwort");
        return res.redirect("/");
      });
    })(req, res, next);
  });

  app.get("/login_cert", (req, res, next) => {
    passport.authenticate("trusted-header", (err, user, info) => {
      if (err) {
        logger.event("Interner Fehler bei der Zertifikats-Authentifizierung: " + err, {
          ...logger.from_req(req),
          level: "error",
          action: "login",
          category: "authentication",
          type: ["start", "error"],
          outcome: "failure",
          error: err,
          wachalarm: { login_methode: "zertifikat" },
        });
        return res.redirect("/login?error=" + encodeURIComponent("Interner Fehler bei der Zertifikats-Authentifizierung."));
      }
      if (!user) {
        // CN aus dem vom Proxy gesetzten Header; gilt nur, wenn der Proxy das Zertifikat als geprüft meldet
        const dn = req.headers["x-ssl-client-dn"];
        const cn = auth.cnAusDn(dn);
        const geprueft = auth.zertifikatGeprueft(req.headers);
        const grund = !dn ? "kein-zertifikat" : !geprueft ? "zertifikat-ungeprueft" : "zertifikat-unbekannt";
        const text = {
          "kein-zertifikat": "kein Zertifikat",
          "zertifikat-ungeprueft": "Zertifikat vom Proxy nicht als geprüft gemeldet, CN " + cn,
          "zertifikat-unbekannt": "kein Benutzer für CN " + cn,
        }[grund];
        logger.event(`Anmeldung per Client-Zertifikat fehlgeschlagen (${text}).`, {
          ...logger.from_req(req),
          user: cn ? { name: cn } : undefined,
          level: "warn",
          action: "login",
          category: "authentication",
          type: "start",
          outcome: "failure",
          reason: grund,
          wachalarm: { login_methode: "zertifikat" },
        });
        return res.redirect(
          "/login?error=" +
            encodeURIComponent("Authentifizierung mittels Client-Zertifikat fehlgeschlagen! Bitte wenden Sie sich an den Administrator.")
        );
      }
      req.logIn(user, (err) => {
        if (err) {
          return next(err);
        }
        // der Benutzer muss sich fuer 1 Tag nicht anmelden
        req.session.cookie.maxAge = 1 * 24 * 60 * 60 * 1000;
        login_success(req, user, "zertifikat");
        return res.redirect("/");
      });
    })(req, res, next);
  });

  // Anmeldung über Keycloak (OpenID Connect): /login/oidc/<id> leitet zu Keycloak weiter, Keycloak leitet nach
  // der Anmeldung auf /login/oidc/<id>/callback zurück. Beides läuft über dieselbe Passport-Strategy.
  const oidc_login = async (req, res, next) => {
    const p = oidc.provider(String(req.params.provider));
    if (!p) {
      const err = new Error("Diese Anmeldung über Keycloak ist nicht eingerichtet.");
      err.status = 404;
      return next(err);
    }
    const fehler = (text) => res.redirect("/login?error=" + encodeURIComponent(text));
    let strategie;
    try {
      strategie = await oidc.strategie(p);
    } catch (error) {
      // fetch meldet nur "fetch failed", die eigentliche Ursache (z.B. Proxy, DNS, Zertifikat) steht in der
      // innersten error.cause (bei Proxy-Fehlern zwei Ebenen tief)
      let innerste = error;
      for (let i = 0; i < 5 && innerste.cause; i++) innerste = innerste.cause;
      const ursache = innerste !== error && innerste.message ? ` (${innerste.message})` : "";
      logger.event(`Keycloak '${p.id}' (${p.issuer}${p.proxy ? ", über Proxy" : ""}) ist nicht erreichbar: ${error.message}${ursache}`, {
        ...logger.from_req(req),
        level: "error",
        action: "login",
        category: "authentication",
        type: ["start", "error"],
        outcome: "failure",
        error: error,
        wachalarm: { login_methode: "keycloak", keycloak: p.id },
      });
      return fehler(`Die Anmeldung über ${p.name} ist zurzeit nicht möglich (Server nicht erreichbar). Bitte später erneut versuchen.`);
    }
    passport.authenticate(strategie, (err, user, info) => {
      if (err) {
        logger.event(`Fehler bei der Anmeldung über Keycloak '${p.id}': ${err.message || err}`, {
          ...logger.from_req(req),
          level: "error",
          action: "login",
          category: "authentication",
          type: ["start", "error"],
          outcome: "failure",
          error: err,
          wachalarm: { login_methode: "keycloak", keycloak: p.id },
        });
        return fehler(`Bei der Anmeldung über ${p.name} ist ein Fehler aufgetreten. Bitte erneut versuchen.`);
      }
      if (!user) {
        if (info && info.message === "keine-rolle") {
          return fehler(`Ihr Konto bei ${p.name} ist für den ${app_cfg.public.app_name} nicht freigeschaltet. Bitte wenden Sie sich an den Administrator.`);
        }
        logger.event(`Anmeldung über Keycloak '${p.id}' fehlgeschlagen: ${(info && info.message) || "unbekannt"}`, {
          ...logger.from_req(req),
          level: "warn",
          action: "login",
          category: "authentication",
          type: "start",
          outcome: "failure",
          reason: (info && info.message) || "unbekannt",
          wachalarm: { login_methode: "keycloak", keycloak: p.id },
        });
        return fehler(`Die Anmeldung über ${p.name} wurde abgebrochen oder ist fehlgeschlagen.`);
      }
      const anmeldung = req.oidc_anmeldung;
      req.logIn(user, (err) => {
        if (err) {
          return next(err);
        }
        // erst nach req.logIn speichern, Passport legt dabei eine neue Session an
        const dauer = p.session_stunden * 60 * 60 * 1000;
        req.session.oidc = { provider: p.id, id_token: anmeldung && anmeldung.id_token, ablauf: Date.now() + dauer };
        req.session.cookie.maxAge = dauer;
        login_success(req, user, "keycloak");
        return res.redirect("/");
      });
    })(req, res, next);
  };
  app.get("/login/oidc/:provider", oidc_login);
  app.get("/login/oidc/:provider/callback", oidc_login);

  // Logout verarbeiten
  app.post("/logout", function (req, res) {
    if (req.user) {
      logger.event(`Benutzer ${req.user.user} hat sich abgemeldet.`, {
        ...logger.from_req(req),
        action: "logout",
        category: ["authentication", "session"],
        type: "end",
        outcome: "success",
      });
    }
    // nach einer Anmeldung über Keycloak auch dort abmelden (geteilte PCs), danach zurück zur Startseite
    const keycloak_abmelden = oidc.abmelde_url(req.session && req.session.oidc);
    req.session.destroy(function (err) {
      res.redirect(keycloak_abmelden || "/");
    });
  });

  /* ######################### */
  /* ##### Session Utils ##### */
  /* ######################### */

  // Keep-Alive für Session (wird vom Client periodisch aufgerufen)
  app.get("/session/keepalive", (req, res) => {
    try {
      if (req.session) {
        // Touch erneuert das Ablaufdatum im Store (bei entsprechendem Store) und rolling sendet neues Cookie
        req.session.touch();
        res.json({ status: "ok", expires: req.session.cookie.expires });
      } else {
        res.status(440).json({ status: "no-session" });
      }
    } catch (error) {
      logger.log("error", "Fehler beim KeepAlive der Session: " + error);
      res.status(500).json({ status: "error" });
    }
  });

  /* ######################### */
  /* ##### Monitoring     ##### */
  /* ######################### */

  // Netze, auf die sich die Netzkopplungs-Meldung im Checkmk-Check beschraenkt (NETZKOPPLUNG_CHECKMK_NETZE).
  // Erlaubt sind CIDR-Angaben (165.149.0.0/16, auch IPv6) und der Anfang einer IPv4-Adresse (165.149. oder 165.149.*).
  const net = require("net");
  const checkmk_netze = new net.BlockList();
  const checkmk_netze_text = [];
  for (const eintrag of app_cfg.netzkopplung.checkmk_netze) {
    try {
      let adresse, praefix;
      if (eintrag.includes("/")) {
        [adresse, praefix] = eintrag.split("/");
        praefix = Number(praefix);
      } else if (net.isIP(eintrag)) {
        adresse = eintrag;
        praefix = net.isIPv6(eintrag) ? 128 : 32;
      } else {
        // Anfang einer IPv4-Adresse: fehlende Oktette mit 0 auffuellen
        const oktette = eintrag.replace(/[.*]+$/, "").split(".");
        if (oktette.length < 1 || oktette.length > 4 || !oktette.every((o) => /^\d{1,3}$/.test(o) && Number(o) <= 255)) {
          throw new Error("ungueltiges Format");
        }
        praefix = oktette.length * 8;
        adresse = [...oktette, "0", "0", "0"].slice(0, 4).join(".");
      }
      const typ = net.isIPv6(adresse) ? "ipv6" : "ipv4";
      if (!net.isIP(adresse) || !Number.isInteger(praefix) || praefix < 0 || praefix > (typ === "ipv6" ? 128 : 32)) {
        throw new Error("ungueltiges Format");
      }
      checkmk_netze.addSubnet(adresse, praefix, typ);
      checkmk_netze_text.push(`${adresse}/${praefix}`);
    } catch (error) {
      logger.log("warn", `NETZKOPPLUNG_CHECKMK_NETZE: Eintrag "${eintrag}" wird ignoriert (${error.message}).`);
    }
  }

  // Erste Client-IP aus waip_clients.client_ips (X-Forwarded-For/Forwarded vor der Socket-Adresse) bereinigen
  const client_haupt_ip = (client_ips) => {
    let ip = String(client_ips || "").split(",")[0].trim().replace(/^"|"$/g, "");
    const klammer = ip.match(/^\[([^\]]+)\]/); // [IPv6]:Port (Forwarded-Header)
    if (klammer) ip = klammer[1];
    else if (/^[\d.]+:\d+$/.test(ip)) ip = ip.split(":")[0]; // IPv4:Port
    if (/^::ffff:[\d.]+$/i.test(ip)) ip = ip.slice(7); // IPv4-mapped IPv6
    return net.isIP(ip) ? ip : null;
  };

  // liegt der Client in einem der Netze? ohne konfigurierte Netze zaehlt jeder Client
  const client_in_checkmk_netz = (client) => {
    if (checkmk_netze_text.length === 0) return true;
    const ip = client_haupt_ip(client.client_ips);
    return ip !== null && checkmk_netze.check(ip, net.isIPv6(ip) ? "ipv6" : "ipv4");
  };

  // Check_MK Local Check: gibt Anwendungsstatus im Check_MK-Format aus (mehrere Services).
  // Nur von localhost erreichbar; keine Session-Auth erforderlich.
  app.get("/check_mk", async (req, res, next) => {
    const client_ip = req.ip;
    if (client_ip !== "127.0.0.1" && client_ip !== "::1" && client_ip !== "::ffff:127.0.0.1") {
      return res.status(403).end();
    }
    try {
      const [rows, stats] = await Promise.all([
        sql.db_client_get_connected(),
        sql.db_monitoring_get_stats(),
      ]);

      const lines = [];

      // Service 1: verbundene Clients
      const clients = rows || [];
      const total = clients.length;
      const waip  = clients.filter((c) => c.client_nsp === "/waip").length;
      const dbrd  = clients.filter((c) => c.client_nsp === "/dbrd").length;
      const alarm = clients.filter((c) => c.client_status && c.client_status !== "Standby").length;
      lines.push(`0 waip_clients total=${total};;;0;|waip=${waip};;;0;|dbrd=${dbrd};;;0;|alarm=${alarm};;;0; ${total} Clients (${waip}x /waip, ${dbrd}x /dbrd, ${alarm}x im Einsatz)`);

      // Service 1b: Netzkopplung (reine Info, kein Warning/Error)
      // 1 = alle, 2 = einzelne Internet-Testadressen erreichbar, beides gilt als Verdacht;
      // mit NETZKOPPLUNG_CHECKMK_NETZE nur Clients aus diesen Netzen
      const verdacht = clients.filter((c) => (c.netzkopplung === 1 || c.netzkopplung === 2) && client_in_checkmk_netz(c));
      const netzkopplung_count = verdacht.length;
      const netze_text = checkmk_netze_text.length > 0 ? ` in ${checkmk_netze_text.join(", ")}` : "";
      const ips = [...new Set(verdacht.map((c) => client_haupt_ip(c.client_ips) || "unbekannt"))];
      const ips_text = ips.length > 0 ? `: ${ips.slice(0, 10).join(", ")}${ips.length > 10 ? ` (+${ips.length - 10} weitere)` : ""}` : "";
      lines.push(`0 waip_netzkopplung count=${netzkopplung_count};;;0; ${netzkopplung_count} Client(s)${netze_text} mit erreichbaren Internet-Testadressen (moegliche Netzkopplung)${ips_text}`);

      // Service 2: Einsätze in der Datenbank
      const einsatz_total = stats.einsatz.total ?? 0;
      const last_min      = stats.einsatz.last_min;
      const last_text     = last_min != null ? `letzter vor ${last_min} min` : "keine Einsätze vorhanden";
      lines.push(`0 waip_einsaetze count=${einsatz_total};;;0;|last_min=${last_min ?? ""};;;0; ${einsatz_total} Einsätze in DB (${last_text})`);

      // Service 3: konfigurierte Wachen
      const wachen_total  = stats.wachen.total  ?? 0;
      const wachen_active = stats.wachen.active ?? 0;
      lines.push(`0 waip_wachen active=${wachen_active};;;0;|total=${wachen_total};;;0; ${wachen_active}/${wachen_total} Wachen aktiv konfiguriert`);

      // Service 4: Prozess-Laufzeit
      const uptime_s = Math.floor(process.uptime());
      const uptime_h = Math.floor(uptime_s / 3600);
      const uptime_m = Math.floor((uptime_s % 3600) / 60);
      lines.push(`0 waip_uptime seconds=${uptime_s};;;0; Laufzeit: ${uptime_h}h ${uptime_m}min`);

      res.type("text").send(lines.join("\n") + "\n");
    } catch (error) {
      logger.log("error", "Fehler beim Abrufen der Monitoring-Daten fuer Check_MK: " + error);
      res.type("text").send("3 waip_clients - Datenbankabfrage fehlgeschlagen\n");
    }
  });

  /* ######################### */
  /* ##### Einstellungen ##### */
  /* ######################### */

  // Einstellungen anzeigen
  app.get("/einstellungen", auth.ensureAuthenticated, async (req, res, next) => {
    try {
      res.render("user/user_config", {
        public: app_cfg.public,
        title: "Einstellungen",
        user: req.user,
        werte: (await einstellungen_laden([req.user.id]))[req.user.id],
        ...(await einstellungen_dialog_daten()),
        session_max_age: app_cfg.global.session_cookie_max_age,
        error: req.query.error || null,
        success: req.query.success || null,
      });
    } catch (error) {
      const err = new Error(`Fehler beim Laden der Seite für die Einstellungen. ` + error);
      logger.log("error", err);
      err.status = 500;
      next(err);
    }
  });

  // Standby-Einstellungen eines Benutzers prüfen und speichern (eigene Einstellungen und Benutzerverwaltung).
  // Adressen prüft (und lädt probeweise) der Kalender-Dienst; unveränderte Adressen werden nicht erneut geprüft.
  // Liefert { fehler } bei ungültiger Eingabe, sonst die gespeicherten Werte inkl. Domains fürs Log.
  const standby_speichern = async (user_id, body) => {
    const wetter = body.standby_wetter === "on";
    const kalender = body.standby_kalender === "on";
    const bisher = sql.db_user_get_config_standby(user_id);
    const adresse_pruefen = async (feld, bezeichnung) => {
      const eingabe = String(body[feld] || "").trim().slice(0, 2000);
      if (!eingabe) return { url: "", domain: null };
      if (eingabe === bisher[feld]) return { url: eingabe, domain: null };
      try {
        const geprueft = await widgets.kalender_url_pruefen(eingabe);
        return { url: geprueft.url, domain: geprueft.domain };
      } catch (error) {
        if (error instanceof widgets.KalenderFehler) throw new widgets.KalenderFehler(error.code, `${bezeichnung}: ${error.message}`);
        throw error;
      }
    };
    let termine, ticker;
    try {
      termine = await adresse_pruefen("ical_url", "Termin-Kalender");
      ticker = await adresse_pruefen("ticker_url", "Ticker-Kalender");
    } catch (error) {
      if (error instanceof widgets.KalenderFehler) return { fehler: error.message };
      throw error;
    }
    if (kalender && !termine.url) {
      return { fehler: "Bitte eine öffentliche Kalender-Adresse angeben oder die Termine ausschalten." };
    }
    await sql.db_user_set_config_standby(user_id, { wetter, kalender, ical_url: termine.url, ticker_url: ticker.url });
    // verbundene Monitore des Benutzers sofort umstellen
    widgets.benutzer_aktualisiert(user_id);
    return {
      wetter,
      kalender,
      ticker: Boolean(ticker.url),
      log: { wetter: wetter, kalender: kalender, kalender_domain: termine.domain || undefined, ticker: Boolean(ticker.url), ticker_domain: ticker.domain || undefined },
    };
  };

  // eigene Monitor-Einstellungen speichern (Anzeigezeit, Kartenbreite, Standby; Felder: monitor_einstellungen.pug)
  app.post("/einstellungen", auth.ensureAuthenticated, async (req, res) => {
    const zurueck = (art, text) => res.redirect("/einstellungen?" + art + "=" + encodeURIComponent(text));
    try {
      const r = await einstellungen_speichern(req, req.user);
      zurueck(r.fehler ? "error" : "success", r.fehler || r.text);
    } catch (error) {
      logger.log("error", error);
      zurueck("error", "Fehler beim Speichern der Einstellungen.");
    }
  });

  // Verbindungsstatus der gespeicherten Kalender (wird nach dem Laden der Seite abgefragt)
  app.post("/einstellungen/kalender_status", auth.ensureAuthenticated, checkContentType, async (req, res) => {
    try {
      res.json(await widgets.standby_kalender_status(sql.db_user_get_config_standby(req.user.id)));
    } catch (error) {
      logger.log("error", error);
      res.status(500).json({ error: "Status konnte nicht ermittelt werden." });
    }
  });

  /* ##################### */
  /* ##### Wachalarm ##### */
  /* ##################### */

  // /waip nach /waip/0 umleiten
  app.get("/waip", async (req, res, next) => {
    try {
      const data = await sql.db_wache_get_all();
      res.render("overviews/overview_waip", {
        public: app_cfg.public,
        title: "Alarmmonitor",
        list_wachen: data,
        widgets_wetter_verfuegbar: widgets.wetter_aktiv || widgets.waldbrand_aktiv,
        widgets_wetter_standard: widgets.wetter_standard,
        user: req.user,
        session_max_age: app_cfg.global.session_cookie_max_age,
      });
    } catch (error) {
      const err = new Error(`Fehler beim Laden der Seite /waip. ` + error);
      logger.log("error", err);
      err.status = 500;
      next(err);
    }
  });

  // Alarmmonitor aufrufen /waip/<wachennummer>
  app.get("/waip/:wachen_id", async (req, res, next) => {
    try {
      const parameter_id = req.params.wachen_id;
      const rmldOff = req.query.rmld === "off"; // optionaler Parameter zum Deaktivieren der Rückmeldungen
      const soundOff = req.query.sound === "off"; // optionaler Parameter zum Deaktivieren der Audio-Blockadeprüfung
      const animOff = req.query.anim === "off"; // optionaler Parameter zum Reduzieren von Animationen (leistungsschwache Geräte)
      // optionaler Parameter für Wetter/Warnungen im Standby (on/off), auch ohne Anmeldung
      const wetterParam = req.query.wetter === "on" || req.query.wetter === "off" ? req.query.wetter : null;
      const wache = await sql.db_wache_vorhanden(parameter_id);
      if (wache) {
        res.render("waip", {
          public: app_cfg.public,
          title: "Alarmmonitor - " + wache.name,
          wachen_id: parameter_id,
          data_wache: wache.name,
          map_service: app_cfg.public.map_service,
          app_id: app_cfg.global.app_id,
          user: req.user,
          session_max_age: app_cfg.global.session_cookie_max_age,
          rmld_off: rmldOff,
          sound_off: soundOff,
          anim_off: animOff,
          wetter_param: wetterParam,
          // persönliche Kartenbreite nur für angemeldete Benutzer (null = Standard-Layout)
          karte_breite: req.user ? sql.db_user_get_config_karte(req.user.id) : null,
        });
      } else {
        const err = new Error(`Wache ${parameter_id} nicht vorhanden!`);
        err.status = 404;
        next(err);
      }
    } catch (error) {
      const err = new Error(`Fehler beim Laden der Seite /waip/${req.params.wachen_id}. ` + error);
      logger.log("error", err);
      err.status = 500;
      next(err);
    }
  });

  /* ######################## */
  /* ###### Dashboard ####### */
  /* ######################## */

  // Dashboard-Übersicht anzeigen
  app.get("/dbrd", async (req, res, next) => {
    try {
      const data = await sql.db_einsatz_get_active();
      res.render("overviews/overview_dbrd", {
        public: app_cfg.public,
        title: "Dashboard",
        map_service: app_cfg.public.map_service,
        user: req.user,
        session_max_age: app_cfg.global.session_cookie_max_age,
        dataSet: data,
        archiv_tage: app_cfg.global.archive_days,
        // ?archiv=<uuid> kommt von der Weiterleitung eines beendeten Dashboards
        archiv_markiert: /^[0-9a-f-]{36}$/i.test(req.query.archiv || "") ? req.query.archiv : "",
      });
    } catch (error) {
      const err = new Error(`Fehler beim Laden der Seite /dbrd. ` + error);
      logger.log("error", err);
      err.status = 500;
      next(err);
    }
  });

  // Kurz-Archiv beendeter Brand-/Hilfeleistungseinsätze (öffentlich, nur reduzierte Angaben).
  // Wird erst beim Aufklappen in der Dashboard-Übersicht geladen. Muss vor /dbrd/:dbrd_uuid stehen.
  app.get("/dbrd/archiv", (req, res) => {
    try {
      const markiert = /^[0-9a-f-]{36}$/i.test(req.query.markiert || "") ? req.query.markiert : "";
      res.set("Cache-Control", "no-store");
      res.json({ tage: app_cfg.global.archive_days, einsaetze: sql.db_archiv_get_all(markiert) });
    } catch (error) {
      logger.log("error", new Error(`Fehler beim Laden des Kurz-Archivs. ` + error));
      res.status(500).json({ error: "Das Archiv konnte nicht geladen werden." });
    }
  });

  // Dashboard für einen Einsatz anzeigen
  app.get("/dbrd/:dbrd_uuid", async (req, res, next) => {
    try {
      let dbrd_uuid = req.params.dbrd_uuid;
      const wache = await sql.db_einsatz_check_uuid(dbrd_uuid);
      if (!wache && sql.db_archiv_check_uuid(dbrd_uuid)) {
        // Einsatz bereits gelöscht, aber noch im Kurz-Archiv: dorthin weiterleiten
        return res.redirect("/dbrd?archiv=" + encodeURIComponent(dbrd_uuid));
      }
      if (wache) {
        res.render("dbrd", {
          public: app_cfg.public,
          title: "Dashboard",
          dbrd_uuid: dbrd_uuid,
          map_service: app_cfg.public.map_service,
          app_id: app_cfg.global.app_id,
          user: req.user,
          session_max_age: app_cfg.global.session_cookie_max_age,
        });
      } else {
        // unbekannte oder ungültige UUID: kein Serverfehler, sondern 404 (wie bei /waip/<nr>)
        const err = new Error("Dieser Einsatz ist nicht (mehr) vorhanden.");
        err.status = 404;
        return next(err);
      }
    } catch (error) {
      const err = new Error(`Fehler beim Laden der Seite /dbrd/<dbrd_uuid>. ` + error);
      logger.log("error", err);
      err.status = 500;
      next(err);
    }
  });

  /* ########################## */
  /* ##### Administration ##### */
  /* ########################## */

  // verbundene Clients anzeigen
  app.get("/adm_show_clients", auth.ensureAdmin, async (req, res, next) => {
    try {
      const data = await sql.db_client_get_connected();
      res.render("admin/adm_show_clients", {
        public: app_cfg.public,
        title: "Verbundene PCs/Benutzer",
        user: req.user,
        session_max_age: app_cfg.global.session_cookie_max_age,
        dataSet: data,
      });
    } catch (error) {
      const err = new Error(`Fehler beim Laden der Seite /adm_show_clients. ` + error);
      logger.log("error", err);
      err.status = 500;
      next(err);
    }
  });

  // laufende Einsaetze anzeigen
  app.get("/adm_show_missions", auth.ensureAdmin, async (req, res, next) => {
    try {
      const data = await sql.db_einsatz_get_active();
      res.render("admin/adm_show_missions", {
        public: app_cfg.public,
        title: "Akutelle Einsätze",
        user: req.user,
        session_max_age: app_cfg.global.session_cookie_max_age,
        dataSet: data,
      });
    } catch (error) {
      const err = new Error(`Fehler beim Laden der Seite /adm_show_missions. ` + error);
      logger.log("error", err);
      err.status = 500;
      next(err);
    }
  });

  // Logdatei
  app.get("/adm_show_log", auth.ensureAdmin, async (req, res, next) => {
    try {
      const data = await sql.db_log_get_10000();
      res.render("admin/adm_show_log", {
        public: app_cfg.public,
        title: "Log-Datei",
        user: req.user,
        session_max_age: app_cfg.global.session_cookie_max_age,
        dataSet: data,
      });
    } catch (error) {
      const err = new Error(`Fehler beim Laden der Seite /adm_show_log. ` + error);
      logger.log("error", err);
      err.status = 500;
      next(err);
    }
  });

  // persönliche Einstellungen je Benutzer (Anzeigezeit, Kartenbreite, Standby) für den Dialog „Einstellungen“
  const einstellungen_laden = async (ids) => {
    const einstellungen = {};
    for (const id of ids) {
      einstellungen[id] = {
        resetcounter: (await sql.db_user_get_config(id)).resetcounter_eigen,
        karte_breite: sql.db_user_get_config_karte(id),
        standby: sql.db_user_get_config_standby(id),
      };
    }
    return einstellungen;
  };

  // Angaben für den Dialog „Einstellungen“ (views/includes/einstellungen_dialog.pug)
  const einstellungen_dialog_daten = async () => ({
    anzeigezeit_max: app_cfg.global.time_to_delete_waip,
    anzeigezeit_standard: app_cfg.global.default_time_for_standby,
    widgets_wetter_aktiv: widgets.wetter_aktiv || widgets.waldbrand_aktiv,
    widgets_kalender_aktiv: widgets.kalender_aktiv,
    widgets_kalender_erlaubt: await widgets.erlaubte_kalender(),
  });

  // Monitor-Einstellungen eines Benutzers speichern: die eigenen (Seite „Einstellungen“) oder die eines anderen
  // (Administration, Wachen-Admin). Felder aus views/includes/monitor_einstellungen.pug.
  // Rückgabe: { fehler } oder { text } für die Erfolgsmeldung
  const einstellungen_speichern = async (req, ziel) => {
    const eigene = Number(ziel.id) === Number(req.user.id);
    const vor = eigene ? "" : `Einstellungen von ${ziel.user}: `;
    const minuten = Number(req.body.set_reset_counter);
    if (req.body.set_reset_counter && !(Number.isInteger(minuten) && minuten >= 1 && minuten <= app_cfg.global.time_to_delete_waip)) {
      return { fehler: `${vor}Die Anzeigezeit muss zwischen 1 und ${app_cfg.global.time_to_delete_waip} Minuten liegen.` };
    }
    const r = await standby_speichern(ziel.id, req.body);
    if (r.fehler) return { fehler: vor + r.fehler };
    await sql.db_user_set_config_time(ziel.id, req.body.set_reset_counter);
    const breite = sql.db_user_set_config_karte(ziel.id, req.body.karte_breite);
    logger.event(`Einstellungen von ${ziel.user}${eigene ? "" : " durch " + req.user.user} geändert (Anzeigezeit: ${req.body.set_reset_counter ? minuten + " Min." : "Standard"}, Kartenbreite: ${breite === null ? "Standard" : breite + " %"}, Wetter: ${r.wetter ? "an" : "aus"}, Kalender: ${r.kalender ? "an" : "aus"}, Ticker: ${r.ticker ? "an" : "aus"}).`, {
      ...logger.from_req(req),
      action: "benutzer-einstellungen",
      category: "configuration",
      type: "change",
      outcome: "success",
      wachalarm: { ziel_benutzer: ziel.user, standby: r.log },
    });
    return { text: `${eigene ? "Ihre Einstellungen" : "Die Monitor-Einstellungen von " + ziel.user} wurden gespeichert. Die Kartenbreite gilt nach dem Neuladen des Alarmmonitors, die Anzeigezeit ab dem nächsten Einsatz.` };
  };

  // Benutzer editieren
  app.get("/adm_edit_users", auth.ensureAdmin, async (req, res, next) => {
    try {
      const data = await sql.db_user_get_all();
      const einstellungen = await einstellungen_laden((data || []).map((u) => u.id));
      // Benutzer, die einem Wachen-Admin zugewiesen werden können (wie in sql.db_monitore_verwaltbar_ids)
      const verwaltbar = (data || [])
        .filter((u) => u.permissions !== "admin" && u.permissions !== "api" && !u.rollen)
        .map((u) => ({ id: u.id, user: u.user, description: u.description || "" }))
        .sort((a, b) => a.user.localeCompare(b.user, "de"));
      res.render("admin/adm_edit_users", {
        public: app_cfg.public,
        title: "Benutzer und Rechte verwalten",
        user: req.user,
        users: data,
        einstellungen,
        verwaltbar,
        zustaendig: sql.db_zustaendig_alle(),
        ...(await einstellungen_dialog_daten()),
        // Keycloaks zur Auswahl im Dialog; nicht mehr konfigurierte, aber noch verknüpfte erscheinen zusätzlich
        anmeldungen: [
          ...app_cfg.public.oidc_anmeldung,
          ...[...new Set((data || []).map((u) => u.oidc_provider).filter((id) => id && !oidc.provider(id)))].map((id) => ({ id: id, name: id + " (nicht mehr eingerichtet)" })),
        ],
        session_max_age: app_cfg.global.session_cookie_max_age,
        error: req.query.error || null,
        success: req.query.success || null,
      });
    } catch (error) {
      const err = new Error(`Fehler beim Laden der Seite /adm_edit_users. ` + error);
      logger.log("error", err);
      err.status = 500;
      next(err);
    }
  });

  app.post("/adm_edit_users", auth.ensureAdmin, (req, res) => {
    if (req.user && req.user.permissions == "admin") {
      switch (req.body["modal_method"]) {
        case "DELETE":
          auth.deleteUser(req, res);
          break;
        case "EDIT":
          auth.editUser(req, res);
          break;
        case "ADDNEW":
          auth.createUser(req, res);
          break;
      }
    } else {
      res.redirect("/adm_edit_users");
    }
  });

  // persönliche Einstellungen eines Benutzers durch die Administration ändern (ohne den Benutzer zu fragen)
  app.post("/adm_edit_users/einstellungen", auth.ensureAdmin, async (req, res) => {
    const zurueck = (art, text) => res.redirect("/adm_edit_users?" + art + "=" + encodeURIComponent(text));
    try {
      const ziel = ((await sql.db_user_get_all()) || []).find((u) => String(u.id) === String(req.body.user_id));
      if (!ziel) return zurueck("error", "Benutzer nicht gefunden.");
      const r = await einstellungen_speichern(req, ziel);
      if (r.fehler) return zurueck("error", r.fehler);
      zurueck("success", r.text);
    } catch (error) {
      logger.log("error", error);
      zurueck("error", "Fehler beim Speichern der Einstellungen des Benutzers.");
    }
  });

  // Verbindungsstatus der gespeicherten Kalender eines Benutzers (Dialog „Einstellungen“)
  app.post("/adm_edit_users/kalender_status", auth.ensureAdmin, checkContentType, async (req, res) => {
    try {
      const id = Number(req.body.user_id);
      if (!Number.isInteger(id)) return res.status(400).json({ error: "Ungültige Benutzer-ID." });
      res.json(await widgets.standby_kalender_status(sql.db_user_get_config_standby(id)));
    } catch (error) {
      logger.log("error", error);
      res.status(500).json({ error: "Status konnte nicht ermittelt werden." });
    }
  });

  /* ##### Alarmmonitore (Administration und Wachen-Admin, Version 2.2.4) ##### */

  // Ziel-Benutzer einer Aktion auf der Seite „Alarmmonitore“: nur, wenn der angemeldete Benutzer ihn verwalten
  // darf (bei jeder Anfrage frisch aus der Datenbank, nie aus dem Formular übernommen)
  const monitor_ziel = async (req) => {
    if (!sql.db_monitore_darf_verwalten(req.user.id, req.body.user_id)) return null;
    return await sql.auth_getUser(Number(req.body.user_id));
  };
  // aufgerufene Nummer aus dem Formular (wie /waip/<nr>)
  const monitor_nr = (wert) => (/^\d{1,10}$/.test(String(wert || "")) ? String(wert) : null);

  app.get("/monitore", auth.ensureMonitore, async (req, res, next) => {
    try {
      const monitore = await sql.db_monitore_uebersicht(req.user.id);
      res.render("admin/monitore", {
        public: app_cfg.public,
        title: "Monitorübersicht",
        user: req.user,
        session_max_age: app_cfg.global.session_cookie_max_age,
        alle: req.monitore_recht === "admin",
        monitore,
        einstellungen: await einstellungen_laden(monitore.map((m) => m.id)),
        ...(await einstellungen_dialog_daten()),
        error: req.query.error || null,
        success: req.query.success || null,
      });
    } catch (error) {
      const err = new Error("Fehler beim Laden der Seite /monitore. " + error);
      logger.log("error", err);
      err.status = 500;
      next(err);
    }
  });

  // Einstellungen eines verwalteten Benutzers ändern
  app.post("/monitore/einstellungen", auth.ensureMonitore, async (req, res) => {
    const zurueck = (art, text) => res.redirect("/monitore?" + art + "=" + encodeURIComponent(text));
    try {
      const ziel = await monitor_ziel(req);
      if (!ziel) return zurueck("error", "Diesen Benutzer dürfen Sie nicht verwalten.");
      const r = await einstellungen_speichern(req, ziel);
      zurueck(r.fehler ? "error" : "success", r.fehler || r.text);
    } catch (error) {
      logger.log("error", error);
      zurueck("error", "Fehler beim Speichern der Einstellungen des Benutzers.");
    }
  });

  // Verbindungsstatus der gespeicherten Kalender eines verwalteten Benutzers (Dialog „Einstellungen“)
  app.post("/monitore/kalender_status", auth.ensureMonitore, checkContentType, async (req, res) => {
    try {
      if (!sql.db_monitore_darf_verwalten(req.user.id, req.body.user_id)) return res.status(403).json({ error: "Keine Berechtigung." });
      res.json(await widgets.standby_kalender_status(sql.db_user_get_config_standby(Number(req.body.user_id))));
    } catch (error) {
      logger.log("error", error);
      res.status(500).json({ error: "Status konnte nicht ermittelt werden." });
    }
  });

  // Beschreibung eines verwalteten Benutzers ändern (z.B. Standort des Monitors)
  app.post("/monitore/beschreibung", auth.ensureMonitore, async (req, res) => {
    const zurueck = (art, text) => res.redirect("/monitore?" + art + "=" + encodeURIComponent(text));
    try {
      const ziel = await monitor_ziel(req);
      if (!ziel) return zurueck("error", "Diesen Benutzer dürfen Sie nicht verwalten.");
      sql.db_user_set_beschreibung(ziel.id, req.body.description);
      config_event(req, `Beschreibung von ${ziel.user} wurde von ${req.user.user} geändert.`, "monitor-beschreibung", "change", { ziel_benutzer: ziel.user });
      zurueck("success", `Beschreibung von ${ziel.user} wurde gespeichert.`);
    } catch (error) {
      logger.log("error", error);
      zurueck("error", "Fehler beim Speichern der Beschreibung.");
    }
  });

  // verbundene Alarmmonitore eines verwalteten Benutzers (an einer aufgerufenen Nummer) neu laden
  app.post("/monitore/neu_laden", auth.ensureMonitore, async (req, res) => {
    const zurueck = (art, text) => res.redirect("/monitore?" + art + "=" + encodeURIComponent(text));
    try {
      const ziel = await monitor_ziel(req);
      const nr = monitor_nr(req.body.wache_nr);
      if (!ziel || nr === null) return zurueck("error", "Diesen Alarmmonitor dürfen Sie nicht verwalten.");
      const anzahl = waip.monitore_neu_laden(ziel.id, nr);
      config_event(req, `${anzahl} Alarmmonitor(e) von ${ziel.user} (Nr. ${nr}) wurde(n) von ${req.user.user} neu geladen.`, "monitor-neu-laden", "change", { ziel_benutzer: ziel.user, wache_nr: nr, anzahl_monitore: anzahl });
      if (anzahl === 0) return zurueck("error", `Der Alarmmonitor ${nr} von ${ziel.user} ist derzeit nicht verbunden.`);
      zurueck("success", `${anzahl === 1 ? "Der Alarmmonitor" : anzahl + " Alarmmonitore"} ${nr} von ${ziel.user} ${anzahl === 1 ? "wird" : "werden"} in wenigen Sekunden neu geladen.`);
    } catch (error) {
      logger.log("error", error);
      zurueck("error", "Fehler beim Neuladen des Alarmmonitors.");
    }
  });

  // gemerkten, nicht verbundenen Alarmmonitor aus der Übersicht entfernen
  app.post("/monitore/entfernen", auth.ensureMonitore, async (req, res) => {
    const zurueck = (art, text) => res.redirect("/monitore?" + art + "=" + encodeURIComponent(text));
    try {
      const ziel = await monitor_ziel(req);
      const nr = monitor_nr(req.body.wache_nr);
      if (!ziel || nr === null) return zurueck("error", "Diesen Alarmmonitor dürfen Sie nicht verwalten.");
      sql.db_monitor_entfernen(ziel.id, nr);
      config_event(req, `Alarmmonitor ${nr} von ${ziel.user} wurde von ${req.user.user} aus der Übersicht entfernt.`, "monitor-entfernt", "deletion", { ziel_benutzer: ziel.user, wache_nr: nr });
      zurueck("success", `Alarmmonitor ${nr} von ${ziel.user} wurde aus der Liste entfernt. Verbindet er sich wieder, erscheint er erneut.`);
    } catch (error) {
      logger.log("error", error);
      zurueck("error", "Fehler beim Entfernen des Alarmmonitors.");
    }
  });

  // Wachen-Administration anzeigen
  app.get("/adm_edit_wachen", auth.ensureDatenpflege, async (req, res, next) => {
    try {
      const wachen = await sql.db_wachen_get_all_full();
      res.render("admin/adm_edit_wachen", {
        public: app_cfg.public,
        title: "Wachen verwalten",
        user: req.user,
        session_max_age: app_cfg.global.session_cookie_max_age,
        wachen,
        map_service: app_cfg.public.map_service,
        error: req.query.error || null,
        success: req.query.success || null,
      });
    } catch (error) {
      const err = new Error("Fehler beim Laden der Seite /adm_edit_wachen. " + error);
      logger.log("error", err);
      err.status = 500;
      next(err);
    }
  });

  // Wache bearbeiten
  app.post("/adm_edit_wachen/edit", auth.ensureDatenpflege, async (req, res) => {
    try {
      // Nummer und Schalter "Rettungswache" bestimmen, ob ein Monitor Ticker-Meldungen des Rettungsdienstes zeigt
      const ticker_merkmale = async () => {
        const w = (await sql.db_wachen_get_all_full()).find((w) => w.id === Number(req.body.id));
        return w ? `${w.nr_wache}|${w.rettungswache}|${w.aktiv}` : "";
      };
      const vorher = await ticker_merkmale();
      await sql.db_wache_update(req.body);
      if ((await ticker_merkmale()) !== vorher) widgets.ticker_quellen_geaendert();
      config_event(req, `Wache ${req.body.nr_wache} (ID ${req.body.id}) wurde von ${req.user.user} bearbeitet (aktiv: ${req.body.aktiv ? "ja" : "nein"}).`, "wache-geaendert", "change", {
        wache_nr: req.body.nr_wache,
        ziel_id: req.body.id,
      });
      res.redirect("/adm_edit_wachen?success=" + encodeURIComponent("Wache erfolgreich bearbeitet."));
    } catch (error) {
      res.redirect("/adm_edit_wachen?error=" + encodeURIComponent("Fehler beim Bearbeiten der Wache. " + error));
    }
  });

  // Wache löschen
  app.post("/adm_edit_wachen/delete", auth.ensureDatenpflege, async (req, res) => {
    try {
      await sql.db_wache_delete(req.body.id);
      config_event(req, `Wache mit ID ${req.body.id} wurde von ${req.user.user} gelöscht.`, "wache-geloescht", "deletion", {
        ziel_id: req.body.id,
      });
      res.redirect("/adm_edit_wachen?success=" + encodeURIComponent("Wache erfolgreich gelöscht."));
    } catch (error) {
      res.redirect("/adm_edit_wachen?error=" + encodeURIComponent("Fehler beim Löschen der Wache. " + error));
    }
  });

  // Neue Wache anlegen
  app.post("/adm_edit_wachen/create", auth.ensureDatenpflege, async (req, res) => {
    try {
      await sql.db_wache_create(req.body);
      config_event(req, `Wache ${req.body.nr_wache} wurde von ${req.user.user} angelegt.`, "wache-angelegt", "creation", {
        wache_nr: req.body.nr_wache,
      });
      res.redirect("/adm_edit_wachen?success=" + encodeURIComponent("Wache erfolgreich angelegt."));
    } catch (error) {
      res.redirect("/adm_edit_wachen?error=" + encodeURIComponent("Fehler beim Anlegen der Wache. " + error));
    }
  });

  /* ##### Wetter-Standorte (Standby-Widgets) ##### */

  // Eingaben eines Wetter-Standorts prüfen und vereinheitlichen; gibt { ort } oder { fehler } zurück
  const wetter_ort_pruefen = async (body, mit_nr) => {
    const zahl = (wert) => Number(String(wert ?? "").trim().replace(",", "."));
    const ort = {
      id: body.id,
      nr: String(body.nr ?? "").trim(),
      name: String(body.name ?? "").trim().slice(0, 100),
      lat: zahl(body.lat),
      lon: zahl(body.lon),
      warncell_id: String(body.warncell_id ?? "").trim(),
    };
    if (mit_nr && (!/^\d+$/.test(ort.nr) || ![1, 2, 4, 6].includes(ort.nr.length))) {
      return { fehler: "Die Nummer muss 1 (Leitstelle), 2 (Kreis), 4 (Träger) oder 6 (Wache) Ziffern haben." };
    }
    // neuer Eintrag ohne Koordinate (z.B. nur eine feste Warnzelle): Mittelpunkt der Wachen übernehmen
    if (mit_nr && !String(body.lat ?? "").trim() && !String(body.lon ?? "").trim()) {
      const auto = sql.db_wetter_ort_ermitteln(ort.nr);
      if (!auto || auto.quelle !== "wachen") return { fehler: `Für ${ort.nr} gibt es keine Koordinate aus den Wachen, bitte Breite und Länge angeben.` };
      body = { ...body, lat: String(auto.lat), lon: String(auto.lon) };
      ort.lat = auto.lat;
      ort.lon = auto.lon;
    }
    if (!String(body.lat ?? "").trim() || !isFinite(ort.lat) || ort.lat < -90 || ort.lat > 90) return { fehler: "Die Breite (Lat) ist ungültig, z.B. 52.41787." };
    if (!String(body.lon ?? "").trim() || !isFinite(ort.lon) || ort.lon < -180 || ort.lon > 180) return { fehler: "Die Länge (Lon) ist ungültig, z.B. 12.53254." };
    if (ort.warncell_id && !/^\d{6,10}$/.test(ort.warncell_id)) return { fehler: "Die Warnzelle muss eine Zahl (DWD-Warnzellen-ID) sein oder leer bleiben." };
    ort.warncell_id = ort.warncell_id ? Number(ort.warncell_id) : null;
    if (mit_nr && !ort.name) {
      // Bezeichnung aus den Wachen übernehmen, falls nicht angegeben
      try {
        ort.name = (await sql.db_wache_vorhanden(ort.nr)).name;
      } catch (e) {
        ort.name = "";
      }
    }
    return { ort };
  };

  // Wetter-Standorte anzeigen
  app.get("/adm_edit_wetter", auth.ensureDatenpflege, async (req, res, next) => {
    try {
      const zeilen = sql.db_wetter_uebersicht();
      res.render("admin/adm_edit_wetter", {
        public: app_cfg.public,
        title: "Wetter-Standorte verwalten",
        user: req.user,
        session_max_age: app_cfg.global.session_cookie_max_age,
        zeilen,
        map_service: app_cfg.public.map_service,
        wetter_aktiv: widgets.wetter_aktiv,
        brightsky_url: app_cfg.widgets.brightsky_url,
        waldbrand_url: app_cfg.widgets.waldbrand_url,
        waldbrand_ab_stufe: app_cfg.widgets.waldbrand_ab_stufe,
        error: req.query.error || null,
        success: req.query.success || null,
      });
    } catch (error) {
      const err = new Error("Fehler beim Laden der Seite /adm_edit_wetter. " + error);
      logger.log("error", err);
      err.status = 500;
      next(err);
    }
  });

  // Wetter-Standort anlegen
  app.post("/adm_edit_wetter/create", auth.ensureDatenpflege, async (req, res) => {
    try {
      const { ort, fehler } = await wetter_ort_pruefen(req.body, true);
      if (fehler) return res.redirect("/adm_edit_wetter?error=" + encodeURIComponent(fehler));
      await sql.db_wetter_ort_create(ort);
      config_event(req, `Wetter-Standort ${ort.nr} wurde von ${req.user.user} angelegt.`, "wetter-ort-angelegt", "creation", { wetter_ort: ort.nr });
      res.redirect("/adm_edit_wetter?success=" + encodeURIComponent(`Standort ${ort.nr} angelegt. Verbundene Monitore übernehmen ihn beim nächsten Aufruf.`));
    } catch (error) {
      const doppelt = String(error).includes("UNIQUE");
      res.redirect("/adm_edit_wetter?error=" + encodeURIComponent(doppelt ? "Für diese Nummer gibt es bereits einen Standort." : "Fehler beim Anlegen des Standorts. " + error));
    }
  });

  // Wetter-Standort bearbeiten
  app.post("/adm_edit_wetter/edit", auth.ensureDatenpflege, async (req, res) => {
    try {
      const { ort, fehler } = await wetter_ort_pruefen(req.body, false);
      if (fehler) return res.redirect("/adm_edit_wetter?error=" + encodeURIComponent(fehler));
      await sql.db_wetter_ort_update(ort);
      config_event(req, `Wetter-Standort ID ${ort.id} wurde von ${req.user.user} bearbeitet.`, "wetter-ort-geaendert", "change", { ziel_id: ort.id });
      res.redirect("/adm_edit_wetter?success=" + encodeURIComponent("Standort gespeichert. Verbundene Monitore übernehmen ihn beim nächsten Aufruf."));
    } catch (error) {
      res.redirect("/adm_edit_wetter?error=" + encodeURIComponent("Fehler beim Bearbeiten des Standorts. " + error));
    }
  });

  // Wetter-Standort löschen
  app.post("/adm_edit_wetter/delete", auth.ensureDatenpflege, async (req, res) => {
    try {
      await sql.db_wetter_ort_delete(req.body.id);
      config_event(req, `Wetter-Standort ID ${req.body.id} wurde von ${req.user.user} gelöscht.`, "wetter-ort-geloescht", "deletion", { ziel_id: req.body.id });
      res.redirect("/adm_edit_wetter?success=" + encodeURIComponent("Eigener Standort gelöscht. Es gilt wieder die Koordinate aus den Wachen bzw. der übergeordnete Eintrag."));
    } catch (error) {
      res.redirect("/adm_edit_wetter?error=" + encodeURIComponent("Fehler beim Löschen des Standorts. " + error));
    }
  });

  // Erreichbarkeit von Bright Sky für die Statusanzeige der Admin-Seite
  app.post("/adm_edit_wetter/status", auth.ensureDatenpflege, checkContentType, async (req, res) => {
    res.json(await widgets.dienste_pruefen());
  });

  // Wetter und Warnungen für eine Nummer oder Koordinate testen (ohne Zwischenspeicher)
  app.post("/adm_edit_wetter/test", auth.ensureDatenpflege, checkContentType, async (req, res) => {
    try {
      let ort = null;
      if (req.body.nr) {
        ort = sql.db_wetter_ort_ermitteln(String(req.body.nr).trim());
        if (!ort) return res.status(404).json({ error: "Für diese Nummer wurde kein Standort gefunden (weder hier noch in den Wachen)." });
      } else {
        const { ort: geprueft, fehler } = await wetter_ort_pruefen(req.body, false);
        if (fehler) return res.status(400).json({ error: fehler });
        ort = geprueft;
      }
      const start = Date.now();
      const ergebnis = await widgets.wetter_testen(ort, req.body.nr ? String(req.body.nr).trim() : null);
      res.json({ ort, ...ergebnis, dauer_ms: Date.now() - start });
    } catch (error) {
      logger.log("warn", `Wetter-Test fehlgeschlagen: ${error.message}`);
      res.status(502).json({ error: "Bright Sky nicht erreichbar oder fehlerhaft: " + error.message });
    }
  });

  // Ersetzung vor dem Speichern prüfen. Bei orte_tts ist der Eingabewert ein regulärer Ausdruck,
  // ein fehlerhafter Ausdruck würde sonst erst bei der nächsten Sprachansage auffallen.
  const ersetzung_pruefen = (rp) => {
    const typ = String(rp.rp_typ || "").trim();
    const input = String(rp.rp_input || "");
    if (!typ || !input.trim() || rp.rp_output === undefined || rp.rp_output === null || String(rp.rp_output) === "") {
      return "Typ, Eingabewert und Ausgabewert müssen ausgefüllt sein.";
    }
    if (typ === "orte_tts") {
      try {
        new RegExp(input, "gi");
      } catch (error) {
        return `Der Eingabewert ist kein gültiger regulärer Ausdruck (${error.message}).`;
      }
      if ("".match(new RegExp(input, "gi"))) {
        return "Der Eingabewert würde einen leeren Text treffen und überall eingefügt werden.";
      }
    }
    return null;
  };

  /* ##### Verknüpfte Wachen (waip_replace, rp_typ 'station_alias') ##### */
  // nur Administratoren: eine falsche Verknüpfung löst Alarme auf fremden Wachen aus

  // Formulardaten prüfen: Name der virtuellen Wache und mindestens eine bekannte Wache als Ziel
  const wachen_alias_pruefen = (body, gruppen) => {
    const alter_name = String(body.alter_name || "");
    const name = String(body.name || "").trim();
    const roh = Array.isArray(body.nr) ? body.nr : body.nr ? [body.nr] : [];
    const nummern = [...new Set(roh.map((n) => String(n).trim()).filter(Boolean))];

    if (!name) return { fehler: "Bitte den Namen der virtuellen Wache angeben." };
    if (name.length > 150) return { fehler: "Der Name der virtuellen Wache ist zu lang (max. 150 Zeichen)." };
    if (alter_name && !gruppen.some((g) => g.name === alter_name)) {
      return { fehler: `Die Verknüpfung „${alter_name}“ gibt es nicht mehr. Bitte die Seite neu laden.` };
    }
    if (name !== alter_name && gruppen.some((g) => g.name === name)) {
      return { fehler: `Für „${name}“ gibt es bereits eine Verknüpfung. Bitte diese bearbeiten.` };
    }
    if (nummern.length === 0) return { fehler: "Bitte mindestens eine Wache auswählen, auf der die Einsätze erscheinen sollen." };

    const wachen = sql.db_wachen_alias_auswahl();
    const unbekannt = nummern.filter((nr) => !/^\d{1,10}$/.test(nr) || !wachen.some((w) => w.nr === nr));
    if (unbekannt.length) return { fehler: `Unbekannte Wachennummer: ${unbekannt.join(", ")}. Bitte eine Wache aus der Liste wählen.` };
    const eigene = wachen.find((w) => w.name === name);
    if (eigene && nummern.includes(eigene.nr)) {
      return { fehler: `Die Wache ${eigene.nr} ist die virtuelle Wache selbst, ihre Einsätze erscheinen dort ohnehin.` };
    }
    return { alter_name, name, nummern };
  };

  // Seite anzeigen
  app.get("/adm_edit_alias", auth.ensureAdmin, async (req, res, next) => {
    try {
      res.render("admin/adm_edit_alias", {
        public: app_cfg.public,
        title: "Verknüpfte Wachen verwalten",
        user: req.user,
        session_max_age: app_cfg.global.session_cookie_max_age,
        gruppen: sql.db_wachen_alias_get_all(),
        wachen: sql.db_wachen_alias_auswahl(),
        error: req.query.error || null,
        success: req.query.success || null,
      });
    } catch (error) {
      const err = new Error("Fehler beim Laden der Seite /adm_edit_alias. " + error);
      logger.log("error", err);
      err.status = 500;
      next(err);
    }
  });

  // Verknüpfung anlegen oder ändern (alter_name gesetzt = ändern)
  app.post("/adm_edit_alias/speichern", auth.ensureAdmin, async (req, res) => {
    try {
      const geprueft = wachen_alias_pruefen(req.body, sql.db_wachen_alias_get_all());
      if (geprueft.fehler) return res.redirect("/adm_edit_alias?error=" + encodeURIComponent(geprueft.fehler));
      const { alter_name, name, nummern } = geprueft;
      sql.db_wachen_alias_speichern(alter_name, name, nummern);
      const text = `Verknüpfte Wache „${name}“ → ${nummern.join(", ")} wurde von ${req.user.user} ${alter_name ? "geändert" : "angelegt"}.`;
      config_event(req, text, alter_name ? "wachen-alias-geaendert" : "wachen-alias-angelegt", alter_name ? "change" : "creation", {
        ziel_id: name,
      });
      res.redirect(
        "/adm_edit_alias?success=" +
          encodeURIComponent(`Verknüpfung „${name}“ gespeichert. Sie gilt ab dem nächsten Einsatz bzw. dem nächsten Neuladen eines Monitors.`)
      );
    } catch (error) {
      logger.log("error", `Verknüpfte Wache nicht gespeichert: ${error.message}`);
      res.redirect("/adm_edit_alias?error=" + encodeURIComponent("Fehler beim Speichern der Verknüpfung. " + error.message));
    }
  });

  // alle Verknüpfungen einer virtuellen Wache löschen
  app.post("/adm_edit_alias/loeschen", auth.ensureAdmin, async (req, res) => {
    try {
      const name = String(req.body.name || "");
      const anzahl = sql.db_wachen_alias_loeschen(name);
      if (!anzahl) return res.redirect("/adm_edit_alias?error=" + encodeURIComponent("Diese Verknüpfung gibt es nicht (mehr)."));
      config_event(req, `Verknüpfte Wache „${name}“ wurde von ${req.user.user} gelöscht.`, "wachen-alias-geloescht", "deletion", { ziel_id: name });
      res.redirect("/adm_edit_alias?success=" + encodeURIComponent(`Verknüpfung „${name}“ gelöscht.`));
    } catch (error) {
      logger.log("error", `Verknüpfte Wache nicht gelöscht: ${error.message}`);
      res.redirect("/adm_edit_alias?error=" + encodeURIComponent("Fehler beim Löschen der Verknüpfung. " + error.message));
    }
  });

  /* ##### Ersetzungen und Aussprache (waip_replace) ##### */

  // Typen mit Wirkung auf die Sprachansage (Probehören möglich, je Eingabewert nur ein Eintrag)
  const TTS_TYPEN = ["orte_tts", "em_tts"];
  const TTS_VORSCHAU_MAX_LAENGE = 500;

  // Verknüpfte Wachen (station_alias) liegen in derselben Tabelle, werden aber auf eigener Seite gepflegt
  const ersetzungen_laden = async () => (await sql.db_replace_get_all_full()).filter((r) => r.rp_typ !== "station_alias");
  const ersetzung_laden = async (id) => (await ersetzungen_laden()).find((r) => r.id === Number(id));

  // Seite anzeigen: alle Ersetzungen, Probehören für die Sprachansage
  /* ##### Ticker-Quellen (Kalender der Leitstellen und Kreise) ##### */

  // Höchstzahl je Leitstelle/Kreis: Leitstelle + Kreis + eigener Ticker bleiben unter den 10 Quellen des Kalender-Dienstes
  const TICKER_MAX_KALENDER = 4;

  const ticker_kalender_finden = (id) => {
    for (const ebene of sql.db_ticker_quellen_liste()) {
      const kalender = ebene.kalender.find((k) => k.id === Number(id));
      if (kalender) return { ebene, kalender };
    }
    return {};
  };

  app.get("/adm_edit_ticker", auth.ensureDatenpflege, async (req, res, next) => {
    try {
      const quellen = sql.db_ticker_quellen_liste();
      res.render("admin/adm_edit_ticker", {
        public: app_cfg.public,
        title: "Ticker-Quellen verwalten",
        user: req.user,
        quellen: quellen,
        kalender_aktiv: widgets.kalender_aktiv,
        kalender_url: app_cfg.widgets.kalender_url,
        max_kalender: TICKER_MAX_KALENDER,
        herkunft_anzeigen: app_cfg.widgets.ticker_quelle,
        error: req.query.error || null,
        success: req.query.success || null,
      });
    } catch (error) {
      const err = new Error(`Fehler beim Laden der Seite Ticker-Quellen. ` + error);
      logger.log("error", err);
      err.status = 500;
      next(err);
    }
  });

  // Kalender anlegen (ohne id) oder ändern
  app.post("/adm_edit_ticker/speichern", auth.ensureDatenpflege, async (req, res) => {
    const zurueck = (art, text) => res.redirect("/adm_edit_ticker?" + art + "=" + encodeURIComponent(text));
    const feld = (name, max) => String(req.body[name] || "").replace(/\s+/g, " ").trim().slice(0, max);
    try {
      const nr = feld("nr", 2);
      const id = Number(req.body.id) || null;
      const ebene = sql.db_ticker_quellen_liste().find((e) => e.nr === nr);
      if (!/^\d{1,2}$/.test(nr) || !ebene) return zurueck("error", "Unbekannte Leitstelle bzw. unbekannter Kreis.");
      if (id && !ebene.kalender.some((k) => k.id === id)) return zurueck("error", `${ebene.name}: Der Kalender ist nicht mehr vorhanden.`);
      if (!id && ebene.kalender.length >= TICKER_MAX_KALENDER) return zurueck("error", `${ebene.name}: Es sind höchstens ${TICKER_MAX_KALENDER} Kalender möglich.`);
      let geprueft;
      try {
        geprueft = await widgets.kalender_url_pruefen(feld("url", 2000));
      } catch (error) {
        if (error instanceof widgets.KalenderFehler) return zurueck("error", `${ebene.name}: ${error.message}`);
        throw error;
      }
      if (ebene.kalender.some((k) => k.url === geprueft.url && k.id !== id)) return zurueck("error", `${ebene.name}: Dieser Kalender ist bereits eingetragen.`);
      const eintrag = { id, nr, url: geprueft.url, name: feld("name", 30), notiz: feld("notiz", 200), nur_rettungsdienst: req.body.zielgruppe === "rettungsdienst" };
      if (!sql.db_ticker_quelle_speichern(eintrag, req.user.user)) return zurueck("error", `${ebene.name}: Der Kalender ist nicht mehr vorhanden.`);
      const bezeichnung = eintrag.name || ebene.name;
      config_event(req, `Ticker-Kalender ${bezeichnung} (${nr}) von ${req.user.user} ${id ? "geändert" : "angelegt"}.`, "ticker-quelle", id ? "change" : "creation", {
        ticker_quelle: { nr, domain: geprueft.domain || undefined, nur_rettungsdienst: eintrag.nur_rettungsdienst },
      });
      widgets.ticker_quellen_geaendert();
      zurueck("success", `${ebene.name}: Ticker-Kalender „${bezeichnung}“ gespeichert.`);
    } catch (error) {
      logger.log("error", error);
      zurueck("error", "Fehler beim Speichern des Ticker-Kalenders.");
    }
  });

  app.post("/adm_edit_ticker/loeschen", auth.ensureDatenpflege, async (req, res) => {
    const zurueck = (art, text) => res.redirect("/adm_edit_ticker?" + art + "=" + encodeURIComponent(text));
    try {
      const { ebene, kalender } = ticker_kalender_finden(req.body.id);
      if (!kalender) return zurueck("error", "Der Kalender ist nicht mehr vorhanden.");
      sql.db_ticker_quelle_loeschen(kalender.id);
      const bezeichnung = kalender.name || ebene.name;
      config_event(req, `Ticker-Kalender ${bezeichnung} (${ebene.nr}) von ${req.user.user} entfernt.`, "ticker-quelle", "deletion", { ticker_quelle: { nr: ebene.nr, entfernt: true } });
      widgets.ticker_quellen_geaendert();
      zurueck("success", `${ebene.name}: Ticker-Kalender „${bezeichnung}“ entfernt.`);
    } catch (error) {
      logger.log("error", error);
      zurueck("error", "Fehler beim Entfernen des Ticker-Kalenders.");
    }
  });

  // Status aller eingetragenen Ticker-Kalender (laufende Meldungen, Stand, Fehler) für die Tabelle
  app.post("/adm_edit_ticker/status", auth.ensureDatenpflege, checkContentType, async (req, res) => {
    try {
      const kalender = sql.db_ticker_quellen_liste().flatMap((e) => e.kalender);
      res.json({ status: await widgets.ticker_quellen_status(kalender) });
    } catch (error) {
      res.status(error instanceof widgets.KalenderFehler ? 502 : 500).json({ error: error.message });
    }
  });

  // aktuelle Meldungen eines Ticker-Kalenders bzw. Status des Kalender-Dienstes (Admin-Seite)
  app.post("/adm_edit_ticker/test", auth.ensureDatenpflege, checkContentType, async (req, res) => {
    try {
      if (!req.body.id) return res.json(await widgets.kalender_dienst_status());
      const { kalender } = ticker_kalender_finden(req.body.id);
      if (!kalender) return res.status(404).json({ error: "Dieser Ticker-Kalender ist nicht mehr vorhanden." });
      res.json(await widgets.ticker_testen(kalender.url));
    } catch (error) {
      res.status(error instanceof widgets.KalenderFehler ? 502 : 500).json({ error: error.message });
    }
  });

  app.get("/adm_edit_replace", auth.ensureDatenpflege, async (req, res, next) => {
    try {
      res.render("admin/adm_edit_replace", {
        public: app_cfg.public,
        title: "Ersetzungen verwalten",
        user: req.user,
        session_max_age: app_cfg.global.session_cookie_max_age,
        ersetzungen: await ersetzungen_laden(),
        tts_typen: TTS_TYPEN,
        tts_provider: tts.tts_provider_key(),
        tts_stimme: tts.tts_provider_key() === "piper" ? app_cfg.tts.piper_voice : null,
        max_laenge: TTS_VORSCHAU_MAX_LAENGE,
        error: req.query.error || null,
      });
    } catch (error) {
      const err = new Error("Fehler beim Laden der Seite /adm_edit_replace. " + error);
      logger.log("error", err);
      err.status = 500;
      next(err);
    }
  });

  // Frühere eigene Testseite ist in der Ersetzungsseite aufgegangen
  app.get("/adm_tts_test", (req, res) => res.redirect(301, "/adm_edit_replace"));

  // Probehören: Text (optional mit Ersetzungen bzw. einer noch nicht gespeicherten Ersetzung) sprechen lassen.
  // Antwort als JSON mit dem tatsächlich gesprochenen Text, den Treffern und der Audiodatei (Base64-WAV).
  app.post("/adm_edit_replace/vorschau", auth.ensureDatenpflege, checkContentType, async (req, res) => {
    try {
      const modus = String(req.body.modus || "ersetzt");
      const kandidat = req.body.kandidat && typeof req.body.kandidat === "object" ? req.body.kandidat : null;
      let text = String(req.body.text || "").trim();
      let treffer = [];
      let fehlerhaft = [];

      if (kandidat && !TTS_TYPEN.includes(kandidat.rp_typ)) {
        return res.status(400).json({ error: "Dieser Typ wirkt nicht auf die Sprachansage und kann nicht angehört werden." });
      }

      if (kandidat && kandidat.rp_typ === "em_tts") {
        // Fahrzeugtyp: so sprechen, wie er in der Alarmansage vorkommt ("Für <Ausgabewert> <Nr>")
        if (!String(kandidat.rp_output || "").trim()) return res.status(400).json({ error: "Bitte einen Ausgabewert eingeben." });
        text = `Für ${String(kandidat.rp_output).trim()} 1`;
        // Als Entwurf markieren, solange die Werte nicht dem gespeicherten Eintrag entsprechen
        const gespeichert = kandidat.id ? await ersetzung_laden(kandidat.id) : null;
        const entwurf = !gespeichert || gespeichert.rp_input !== kandidat.rp_input || gespeichert.rp_output !== kandidat.rp_output;
        treffer = [{ id: kandidat.id || null, rp_input: kandidat.rp_input, rp_output: kandidat.rp_output, anzahl: 1, kandidat: entwurf }];
      } else {
        if (!text) return res.status(400).json({ error: "Bitte einen Text eingeben." });
        if (kandidat && kandidat.rp_input) {
          try {
            new RegExp(String(kandidat.rp_input), "gi");
          } catch (error) {
            return res.status(400).json({ error: `Der Eingabewert ist kein gültiger regulärer Ausdruck (${error.message}).` });
          }
        }
        if (modus !== "roh") {
          ({ text, treffer, fehlerhaft } = sql.tts_ersetzungen_anwenden(text, kandidat));
        }
      }

      text = tts.tts_text_bereinigen(text).replace(/\s+/g, " ").trim();
      if (text.length > TTS_VORSCHAU_MAX_LAENGE) {
        return res.status(400).json({ error: `Der Text ist zu lang (max. ${TTS_VORSCHAU_MAX_LAENGE} Zeichen).` });
      }
      if (!text) return res.status(400).json({ error: "Nach den Ersetzungen bleibt kein Text übrig." });

      const start = Date.now();
      const { audio, mime, provider } = await tts.tts_vorschau(text);
      res.json({
        text_gesprochen: text,
        treffer,
        fehlerhaft,
        provider,
        dauer_ms: Date.now() - start,
        mime,
        audio: audio.toString("base64"),
      });
    } catch (error) {
      logger.log("warn", `Aussprache-Vorschau fehlgeschlagen: ${error.message}`);
      res.status(502).json({ error: "Sprachausgabe fehlgeschlagen: " + error.message });
    }
  });

  // Ersetzung speichern: mit id wird der Eintrag geändert, sonst neu angelegt. Bei den Sprachausgabe-Typen
  // wird ein vorhandener Eintrag mit gleichem Eingabewert überschrieben (dort wirkt ohnehin nur einer).
  app.post("/adm_edit_replace/speichern", auth.ensureDatenpflege, checkContentType, async (req, res) => {
    try {
      const rp = {
        id: req.body.id ? Number(req.body.id) : null,
        rp_typ: String(req.body.rp_typ || "").trim(),
        rp_input: String(req.body.rp_input || ""),
        rp_output: String(req.body.rp_output || "").trim(),
      };
      // Leerzeichen am Rand nur bei Regex-Suchtexten erhalten (können dort gewollt sein)
      if (rp.rp_typ !== "orte_tts") rp.rp_input = rp.rp_input.trim();
      const pruef_fehler = ersetzung_pruefen(rp);
      if (pruef_fehler) return res.status(400).json({ error: pruef_fehler });
      if (rp.rp_typ === "station_alias") {
        return res.status(400).json({ error: "Verknüpfte Wachen werden auf der Seite „Verknüpfte Wachen“ gepflegt." });
      }

      const vorhandene = await ersetzungen_laden();
      if (!rp.id) {
        const gleich = TTS_TYPEN.includes(rp.rp_typ) && vorhandene.find((r) => r.rp_typ === rp.rp_typ && r.rp_input === rp.rp_input);
        if (gleich) rp.id = gleich.id;
      } else if (!vorhandene.some((r) => r.id === rp.id)) {
        return res.status(404).json({ error: "Die Ersetzung existiert nicht mehr. Bitte als neuen Eintrag speichern." });
      }

      let aktion;
      if (rp.id) {
        await sql.db_replace_update(rp);
        aktion = "geaendert";
        config_event(req, `Ersetzung mit ID ${rp.id} wurde von ${req.user.user} bearbeitet.`, "ersetzung-geaendert", "change", {
          ziel_id: rp.id,
        });
      } else {
        rp.id = Number(await sql.db_replace_create(rp));
        aktion = "angelegt";
        config_event(req, `Ersetzung mit ID ${rp.id} wurde von ${req.user.user} angelegt.`, "ersetzung-angelegt", "creation", {
          ziel_id: rp.id,
        });
      }
      res.json({ ok: true, id: rp.id, aktion, ersetzungen: await ersetzungen_laden() });
    } catch (error) {
      logger.log("error", `Ersetzung nicht gespeichert: ${error.message}`);
      res.status(500).json({ error: "Fehler beim Speichern der Ersetzung. " + error.message });
    }
  });

  // Ersetzung löschen
  app.post("/adm_edit_replace/loeschen", auth.ensureDatenpflege, checkContentType, async (req, res) => {
    try {
      const id = Number(req.body.id);
      if (!id || !(await ersetzung_laden(id))) return res.status(404).json({ error: "Die Ersetzung existiert nicht (mehr)." });
      await sql.db_replace_delete(id);
      config_event(req, `Ersetzung mit ID ${id} wurde von ${req.user.user} gelöscht.`, "ersetzung-geloescht", "deletion", {
        ziel_id: id,
      });
      res.json({ ok: true, id, ersetzungen: await ersetzungen_laden() });
    } catch (error) {
      logger.log("error", `Ersetzung nicht gelöscht: ${error.message}`);
      res.status(500).json({ error: "Fehler beim Löschen der Ersetzung. " + error.message });
    }
  });

  /* ###################### */
  /* ##### Testseiten ##### */
  /* ###################### */

  // Wachalarm-Uhr testen
  app.get("/test_clock", function (req, res) {
    res.render("tests/test_clock", {
      public: app_cfg.public,
      title: "Test Datum/Uhrzeit",
      user: req.user,
      session_max_age: app_cfg.global.session_cookie_max_age,
    });
  });

  // Alarmmonitor testen
  app.get("/test_wachalarm", function (req, res) {
    res.render("tests/test_wachalarm", {
      public: app_cfg.public,
      title: "Test Wachalarm",
      user: req.user,
      session_max_age: app_cfg.global.session_cookie_max_age,
    });
  });

  // Dashboard testen
  app.get("/test_dashboard", function (req, res) {
    res.render("tests/test_dashboard", {
      public: app_cfg.public,
      title: "Test Dashboard",
      user: req.user,
      session_max_age: app_cfg.global.session_cookie_max_age,
    });
  });

  /* ######################## */
  /* ##### Fehlerseiten ##### */
  /* ######################## */

  // 404 abfangen und an error handler weiterleiten
  app.use((req, res, next) => {
    let err = new Error("Seite nicht gefunden!");
    err.status = 404;
    next(err);
  });

  // error handler
  app.use((err, req, res, next) => {
    // set locals, only providing error in development
    res.locals.message = err.message;
    res.locals.error = app_cfg.development.dev_log ? err : {};
    // render the error page
    res.status(err.status || 500);
    res.render("page_error", {
      public: app_cfg.public,
      user: req.user,
    });
  });
};
