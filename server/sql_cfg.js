const fs = require("fs");
const path = require("path");

module.exports = (bcrypt, app_cfg) => {
  // Datenbank einrichten
  const Database = require("better-sqlite3");
  const db = new Database(app_cfg.global.database, app_cfg.development.dev_sqlite ? { verbose: console.log } : {});
  db.pragma("foreign_keys");
  db.pragma("journal_mode = WAL");

  // Datenbank erstellen, falls nicht vorhanden
  const stmt = db.prepare(`
    SELECT name
    FROM sqlite_master
    WHERE
    type='table' and name='waip_einsaetze';
  `);

  const row = stmt.get();

  if (row === undefined) {
    console.log("START - Datenbank scheint leer. Tabellen werden angelegt.");

    let sqlInit = `

      -- Tabelle für Einsätze
      CREATE TABLE IF NOT EXISTS waip_einsaetze (
        id INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
        uuid TEXT,
        zeitstempel DATETIME DEFAULT (DATETIME(CURRENT_TIMESTAMP, 'LOCALTIME')),
        ablaufzeit DATETIME,            -- neu  
        els_einsatznummer TEXT,         -- vorher: einsatznummer TEXT,
        alarmzeit DATETIME,             -- vorher: alarmzeit TEXT,
        einsatzart TEXT,
        stichwort TEXT,
        sondersignal INTEGER,
        besonderheiten TEXT,
        einsatzdetails TEXT,            -- neu
        ort TEXT,
        ortsteil TEXT,
        ortslage TEXT,                  -- neu
        strasse TEXT,
        hausnummer TEXT,                -- neu
        ort_sonstiges TEXT,             -- voher: sonstiger_ort TEXT,
        objekt TEXT,
        objektteil TEXT,                -- neu
        objektnummer INTEGER,           -- vorher: objektnr TEXT,
        objektart TEXT,
        wachenfolge INTEGER,
        wgs84_x REAL,                   -- vorher: TEXT
        wgs84_y REAL,                   -- vorher: TEXT
        geometry TEXT,                  -- vorher: wgs84_area TEXT,     
        UNIQUE (id, uuid)
      );
      
      -- Tabelle für Einsatzmittel
      CREATE TABLE IF NOT EXISTS waip_einsatzmittel (
        id INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT UNIQUE,
        zeitstempel DATETIME DEFAULT (DATETIME(CURRENT_TIMESTAMP, 'LOCALTIME')),
        em_waip_einsaetze_id INTEGER NOT NULL,       -- vorher: waip_einsaetze_ID
        els_einsatznummer TEXT,                      -- neu
        em_funkrufname TEXT,                         -- vorher: einsatzmittel TEXT,
        em_kennzeichen TEXT,                         -- neu
        em_typ TEXT,                                 -- neu
        em_bezeichnung TEXT,                         -- neu
        em_fmsstatus TEXT,                           -- vorher: status TEXT,
        em_wgs84_x REAL,                             -- vorher: wgs84_x TEXT,
        em_wgs84_y REAL,                             -- vorher: wgs84_y TEXT,
        em_wgs84_route_full TEXT,                    -- neu (Darstellung Einsatzroute, Version 2.0.4)
        em_wgs84_route_half TEXT,                    -- neu (Darstellung Einsatzroute, Version 2.0.4)
        em_route_distanz REAL,                       -- neu: Fahrstrecke Wache → Einsatzort in Metern (OSRM, Version 2.2.4)
        em_route_dauer REAL,                         -- neu: geschätzte Fahrzeit in Sekunden (OSRM-Pkw-Profil, Version 2.2.4)
        em_issi TEXT,                                -- neu
        em_opta TEXT,                                -- neu
        em_radiochannel TEXT,                        -- neu
        em_station_id TEXT,                          -- vorher: waip_wachen_ID INTEGER,
        em_station_nr TEXT,                          -- neu
        em_station_name TEXT,                        -- vorher: wachenname TEXT,
        em_zeitstempel_alarmierung DATETIME,         -- vorher: zeitstempel TEXT,
        em_zeitstempel_ausgerueckt DATETIME,         -- neu
        em_zeitstempel_fms DATETIME,                 -- neu
        em_zeitstempel_alarmierung_iso TEXT,         -- neu: ISO-Zeit Alarmierung
        em_zeitstempel_ausgerueckt_iso TEXT,         -- neu: ISO-Zeit Ausruecken
        em_staerke_els TEXT                          -- vorher: staerke TEXT
      );

      -- Tabelle für Wachen
      CREATE TABLE IF NOT EXISTS waip_wachen (
        id INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT UNIQUE,
        nr_leitstelle TEXT,             -- neu (Version 2.0.4)
        nr_kreis TEXT,                  -- vorher: INTEGER
        nr_traeger TEXT,
        nr_standort TEXT,               -- neu
        nr_abteilung TEXT,              -- neu
        nr_wache INTEGER,
        kfz_leitstelle TEXT,            -- neu
        kfz_kreis TEXT,                 -- neu
        name_leitstelle TEXT,           -- neu
        name_kreis TEXT,
        name_traeger TEXT,
        name_wache TEXT,
        name_beschreibung TEXT,         -- neu
        name_erweiterung TEXT,          -- neu (Version 2.0.4)
        wgs84_x REAL,                   -- vorher: wgs84_x TEXT,
        wgs84_y REAL,                   -- vorher: wgs84_y TEXT
        aktiv INTEGER DEFAULT 1,        -- neu: 1 = aktiv, 0 = inaktiv
        rettungswache INTEGER           -- neu (Version 2.2.4-e): NULL = nach Nummer (xx90xx), 1 = ja, 0 = nein
      );
      
      -- Tabelle für Historie
      CREATE TABLE IF NOT EXISTS waip_history (
        id INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT UNIQUE,
        waip_uuid TEXT,
        socket_id TEXT,
        uuid_einsatz_grunddaten TEXT,
        uuid_em_alarmiert TEXT,
        uuid_em_weitere TEXT
      );
    
      -- Tabelle der Clients
      CREATE TABLE IF NOT EXISTS waip_clients (
        id INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT UNIQUE,
        connect_time DATETIME DEFAULT (DATETIME(CURRENT_TIMESTAMP, 'LOCALTIME')),
        socket_id TEXT,
        client_ips TEXT,
        client_nsp TEXT,
        client_room TEXT,
        client_status TEXT,
        reset_timestamp DATETIME,
        user_name TEXT,
        user_permissions TEXT,
        user_agent TEXT,
        user_id INTEGER,                  -- neu (Version 2.2.4): Benutzer-ID, Gäste NULL
        netzkopplung INTEGER,             -- neu: 0 = keine, 1 = alle, 2 = einzelne Internet-Testadressen erreichbar (1 und 2 = Verdacht auf Netzkopplung)
        netzkopplung_checked_at DATETIME, -- neu: Zeitpunkt der letzten Pruefung
        netzkopplung_erreichbar TEXT      -- neu: erreichbare Internet-Testadressen (Hostnamen, kommagetrennt)
      );

      -- Tabelle für einzelne Rückmeldungen
      CREATE TABLE IF NOT EXISTS waip_rueckmeldungen (
        id INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT UNIQUE,
        zeitstempel DATETIME DEFAULT (DATETIME(CURRENT_TIMESTAMP, 'LOCALTIME')), --neu
        waip_uuid TEXT,
        rmld_uuid TEXT,
        rmld_alias TEXT,                -- vorher: alias
        rmld_address TEXT,              -- neu   
                                        -- geloescht: INTEGER einsatzkraft, maschinist, fuehrungskraft
        rmld_role TEXT,                 -- neu
        rmld_capability_agt INTEGER,    -- vorher: agt
        rmld_capability_ma INTEGER,     -- neu
        rmld_capability_fzf INTEGER,    -- neu
        rmld_capability_med INTEGER,    -- neu
        time_receive DATETIME,          -- neu
        type_decision TEXT,             -- neu
        time_decision DATETIME,         -- vorher: set_time
        time_arrival DATETIME,          -- vorher: arrival_time
        wache_id INTEGER,
        wache_nr INTEGER,
        wache_name TEXT
      );

      -- Tabelle für Benutzer
      CREATE TABLE IF NOT EXISTS waip_user (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user TEXT,
        password TEXT,
        description TEXT,               -- neu
        permissions TEXT,
        ip_address TEXT,
        reference TEXT                  -- neu
      );

      -- Tabelle für erweiterte Benutzer-Anmeldeinformationen
      CREATE TABLE IF NOT EXISTS waip_user_credentials  (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER,                -- neu
        external_id TEXT,               -- neu
        public_key TEXT,                -- neu
        FOREIGN KEY(user_id) REFERENCES waip_user(id)
      );

      -- Tabelle für Einstellungen der Benutzer
      CREATE TABLE IF NOT EXISTS waip_user_config (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER,
        config_type TEXT,               -- neu
        config_value TEXT,              -- neu
        FOREIGN KEY(user_id) REFERENCES waip_user(id)
      );
      
      -- Tabelle für Übersetzungen erstellen
      CREATE TABLE IF NOT EXISTS waip_replace (
        id INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT UNIQUE,
        rp_typ TEXT,                    -- neu (z.B. em_tts)
        rp_input TEXT,                  -- vorher: einsatzmittel_typ TEXT,
        rp_output TEXT                  -- vorher: einsatzmittel_rufname TEXT
      );
          
      -- Tabelle zur Protokollierung (Log)
      CREATE TABLE IF NOT EXISTS waip_log (
        id INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT UNIQUE,
        log_time DATETIME DEFAULT (DATETIME(CURRENT_TIMESTAMP, 'LOCALTIME')),
        log_typ TEXT,
        log_text TEXT
      );

    `;

    // weitere Standardwerte für ersten Start hinzufügen
    sqlInit = sqlInit + fs.readFileSync(path.resolve(__dirname, "../sql_seed.sql"), "utf8");

    // Datenbank mit Tabellen und Inhalten erstellen
    db.exec(sqlInit);

    // Standard-Admin hinterlegen
    const hash_adm = bcrypt.hashSync(app_cfg.global.defaultpass, app_cfg.global.saltRounds);
    const insert_adm = db.prepare(`
      INSERT INTO waip_user ( 
        user, password, permissions, ip_address 
      ) VALUES ( 
        ?, ?, 'admin', ?
      );`);
    insert_adm.run(app_cfg.global.defaultuser, hash_adm, app_cfg.global.defaultuserip);

    // Standard-API-User hinterlegen
    const hash_apiuser = bcrypt.hashSync(app_cfg.global.defaultapipass, app_cfg.global.saltRounds);
    const insert_apiuser = db.prepare(`
      INSERT INTO waip_user ( 
        user, password, permissions, ip_address 
      ) VALUES ( 
        ?, ?, 'api', ?
      );`);
    insert_apiuser.run(app_cfg.global.defaultapiuser, hash_apiuser, app_cfg.global.defaultuserip);
  } else {
    // alte Clients (Sockets) bei Neustart des Servers entfernen
    const stmt = db.prepare("DELETE FROM waip_clients");
    const info = stmt.run();

    console.log("START - Datenbank existiert bereits, keine Erstellung notwendig. Temporäre Daten in Waip_clients wurden gelöscht:", info.changes);

    // Migration: Spalte 'aktiv' zu waip_wachen hinzufügen (falls noch nicht vorhanden)
    try {
      db.exec("ALTER TABLE waip_wachen ADD COLUMN aktiv INTEGER DEFAULT 1");
      console.log("START - Migration: Spalte 'aktiv' zur Tabelle waip_wachen hinzugefügt (alle bestehenden Wachen auf aktiv gesetzt).");
    } catch (e) {
      // Spalte existiert bereits, kein Handlungsbedarf
    }

    // Migration (Version 2.2.4-e): Rettungswache ja/nein für Ticker-Meldungen des Rettungsdienstes.
    // Bestehende Wachen bleiben NULL = automatisch nach der Wachennummer (xx90xx).
    try {
      db.exec("ALTER TABLE waip_wachen ADD COLUMN rettungswache INTEGER");
      console.log("START - Migration: Spalte 'rettungswache' zur Tabelle waip_wachen hinzugefügt.");
    } catch (e) {
      // Spalte existiert bereits, kein Handlungsbedarf
    }

    // Migration: Spalte 'description' zu waip_user hinzufügen (falls noch nicht vorhanden)
    try {
      db.exec("ALTER TABLE waip_user ADD COLUMN description TEXT");
      console.log("START - Migration: Spalte 'description' zur Tabelle waip_user hinzugefuegt.");
    } catch (e) {
      // Spalte existiert bereits, kein Handlungsbedarf
    }

    // Migration: ISO-Zeit-Spalten zu waip_einsatzmittel hinzufügen (falls noch nicht vorhanden)
    try {
      db.exec("ALTER TABLE waip_einsatzmittel ADD COLUMN em_zeitstempel_alarmierung_iso TEXT");
      console.log("START - Migration: Spalte 'em_zeitstempel_alarmierung_iso' zur Tabelle waip_einsatzmittel hinzugefuegt.");
    } catch (e) {
      // Spalte existiert bereits, kein Handlungsbedarf
    }

    try {
      db.exec("ALTER TABLE waip_einsatzmittel ADD COLUMN em_zeitstempel_ausgerueckt_iso TEXT");
      console.log("START - Migration: Spalte 'em_zeitstempel_ausgerueckt_iso' zur Tabelle waip_einsatzmittel hinzugefuegt.");
    } catch (e) {
      // Spalte existiert bereits, kein Handlungsbedarf
    }

    // Migration: Routen-Spalten zu waip_einsatzmittel hinzufügen (falls noch nicht vorhanden)
    try {
      db.exec("ALTER TABLE waip_einsatzmittel ADD COLUMN em_wgs84_route_full TEXT");
      console.log("START - Migration: Spalte 'em_wgs84_route_full' zur Tabelle waip_einsatzmittel hinzugefuegt.");
    } catch (e) {
      // Spalte existiert bereits, kein Handlungsbedarf
    }

    try {
      db.exec("ALTER TABLE waip_einsatzmittel ADD COLUMN em_wgs84_route_half TEXT");
      console.log("START - Migration: Spalte 'em_wgs84_route_half' zur Tabelle waip_einsatzmittel hinzugefuegt.");
    } catch (e) {
      // Spalte existiert bereits, kein Handlungsbedarf
    }

    // Migration (Version 2.2.4): Fahrstrecke und geschätzte Fahrzeit je Route. Bestehende Einsätze
    // bleiben NULL (dort wird einfach nichts angezeigt), neue Einsätze erhalten die Werte von OSRM.
    try {
      db.exec("ALTER TABLE waip_einsatzmittel ADD COLUMN em_route_distanz REAL");
      console.log("START - Migration: Spalte 'em_route_distanz' zur Tabelle waip_einsatzmittel hinzugefuegt.");
    } catch (e) {
      // Spalte existiert bereits, kein Handlungsbedarf
    }

    try {
      db.exec("ALTER TABLE waip_einsatzmittel ADD COLUMN em_route_dauer REAL");
      console.log("START - Migration: Spalte 'em_route_dauer' zur Tabelle waip_einsatzmittel hinzugefuegt.");
    } catch (e) {
      // Spalte existiert bereits, kein Handlungsbedarf
    }

    // Migration: Netzkopplungs-Pruefung zu waip_clients hinzufügen (falls noch nicht vorhanden)
    try {
      db.exec("ALTER TABLE waip_clients ADD COLUMN netzkopplung INTEGER");
      console.log("START - Migration: Spalte 'netzkopplung' zur Tabelle waip_clients hinzugefuegt.");
    } catch (e) {
      // Spalte existiert bereits, kein Handlungsbedarf
    }

    try {
      db.exec("ALTER TABLE waip_clients ADD COLUMN netzkopplung_checked_at DATETIME");
      console.log("START - Migration: Spalte 'netzkopplung_checked_at' zur Tabelle waip_clients hinzugefuegt.");
    } catch (e) {
      // Spalte existiert bereits, kein Handlungsbedarf
    }

    try {
      db.exec("ALTER TABLE waip_clients ADD COLUMN netzkopplung_erreichbar TEXT");
      console.log("START - Migration: Spalte 'netzkopplung_erreichbar' zur Tabelle waip_clients hinzugefuegt.");
    } catch (e) {
      // Spalte existiert bereits, kein Handlungsbedarf
    }

    // Migration: Benutzer-ID der Clients (Version 2.2.4, Monitorübersicht)
    try {
      db.exec("ALTER TABLE waip_clients ADD COLUMN user_id INTEGER");
      console.log("START - Migration: Spalte 'user_id' zur Tabelle waip_clients hinzugefuegt.");
    } catch (e) {
      // Spalte existiert bereits, kein Handlungsbedarf
    }
  }

  // Wetter-Standorte für die Standby-Widgets (neu in Version 2.1.4, für neue und bestehende Datenbanken).
  // nr = Nummer wie im Aufruf /waip/<nr>: 1 = Leitstelle, 2 = Kreis, 4 = Träger, 6 = Wache.
  // warncell_id optional (DWD-Warnzelle), leer = Bright Sky ermittelt sie aus der Koordinate.
  db.exec(`
    CREATE TABLE IF NOT EXISTS waip_wetter_orte (
      id INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT UNIQUE,
      nr TEXT NOT NULL UNIQUE,
      name TEXT,
      lat REAL NOT NULL,
      lon REAL NOT NULL,
      warncell_id INTEGER
    );
  `);

  // Ticker-Kalender der Leitstellen und Kreise für den Standby (neu in Version 2.2, für neue und bestehende
  // Datenbanken). nr = 1-stellig Leitstelle, 2-stellig Kreis (wie nr_leitstelle/nr_kreis in waip_wachen).
  // Die Meldungen selbst stehen im Kalender (SOGo/Nextcloud), hier nur dessen Adresse.
  // Ab Version 2.2.4-e mehrere Kalender je Nummer: name = Anzeigename vor den Meldungen (leer = Name der
  // Leitstelle bzw. des Kreises), notiz = nur für die Admin-Seite, nur_rettungsdienst = ganzer Kalender nur für den RD.
  const ticker_quellen_anlegen = (tabelle) => `
    CREATE TABLE IF NOT EXISTS ${tabelle} (
      id INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT UNIQUE,
      nr TEXT NOT NULL,
      url TEXT NOT NULL,
      name TEXT NOT NULL DEFAULT '',
      notiz TEXT NOT NULL DEFAULT '',
      nur_rettungsdienst INTEGER NOT NULL DEFAULT 0,
      geaendert_von TEXT,
      geaendert_am TEXT
    );
  `;
  // Migration: bis 2.2.4-d war nr der Primärschlüssel (ein Kalender je Nummer). Das lässt sich in SQLite nur durch
  // Neuanlegen der Tabelle ändern; in einer Transaktion, damit bei einem Abbruch die alte Tabelle erhalten bleibt.
  const ticker_spalten = db.prepare("PRAGMA table_info(waip_ticker_quellen)").all().map((s) => s.name);
  if (ticker_spalten.length > 0 && !ticker_spalten.includes("id")) {
    const uebernommen = db.transaction(() => {
      db.exec("DROP TABLE IF EXISTS waip_ticker_quellen_neu;");
      db.exec(ticker_quellen_anlegen("waip_ticker_quellen_neu"));
      const anzahl = db
        .prepare("INSERT INTO waip_ticker_quellen_neu (nr, url, geaendert_von, geaendert_am) SELECT nr, url, geaendert_von, geaendert_am FROM waip_ticker_quellen ORDER BY nr")
        .run().changes;
      db.exec("DROP TABLE waip_ticker_quellen; ALTER TABLE waip_ticker_quellen_neu RENAME TO waip_ticker_quellen;");
      return anzahl;
    })();
    console.log(`START - Migration: Tabelle waip_ticker_quellen auf mehrere Kalender je Nummer umgestellt (${uebernommen} übernommen).`);
  }
  db.exec(ticker_quellen_anlegen("waip_ticker_quellen"));

  // Zusatzrollen der Benutzer (neu in Version 2.2), unabhängig von den Wachen-Rechten in "permissions",
  // kommagetrennt: "datenpflege", "wachenadmin" (ab 2.2.4). Für neue und bestehende Datenbanken.
  try {
    db.exec("ALTER TABLE waip_user ADD COLUMN rollen TEXT DEFAULT ''");
    console.log("START - Migration: Spalte 'rollen' zur Tabelle waip_user hinzugefuegt.");
  } catch (e) {
    // Spalte existiert bereits, kein Handlungsbedarf
  }

  // Anmeldung über Keycloak/OpenID Connect (neu in Version 2.2), für neue und bestehende Datenbanken.
  // Die Wachen-Rechte werden getrennt gespeichert: "permissions_extern" kommt bei jeder Anmeldung aus Keycloak,
  // "permissions_lokal" pflegen die Administratoren (inkl. "admin"/"api"/"keine"). "permissions" bleibt der
  // wirksame Wert, den alle Prüfungen lesen; er wird beim Login und beim Speichern daraus berechnet.
  // rechte_modus: "ergaenzen" = Keycloak + lokal, "ersetzen" = nur lokal.
  const spalten_neu = [
    ["waip_user", "permissions_lokal", "TEXT"],
    ["waip_user", "permissions_extern", "TEXT DEFAULT ''"],
    ["waip_user", "rechte_modus", "TEXT DEFAULT 'ergaenzen'"],
    ["waip_user", "extern_aktualisiert", "DATETIME"],
    // Verknüpfung mit einem Keycloak-Konto: provider = ID aus OIDC_PROVIDER, external_id = Keycloak-User-ID (sub)
    ["waip_user_credentials", "provider", "TEXT"],
  ];
  for (const [tabelle, spalte, typ] of spalten_neu) {
    try {
      db.exec(`ALTER TABLE ${tabelle} ADD COLUMN ${spalte} ${typ}`);
      console.log(`START - Migration: Spalte '${spalte}' zur Tabelle ${tabelle} hinzugefuegt.`);
    } catch (e) {
      // Spalte existiert bereits, kein Handlungsbedarf
    }
  }
  // bisherige Rechte einmalig als lokale Rechte übernehmen (auch für Standard-Admin/-API-Nutzer neuer Datenbanken)
  const rechte_uebernommen = db.prepare("UPDATE waip_user SET permissions_lokal = permissions WHERE permissions_lokal IS NULL").run().changes;
  if (rechte_uebernommen > 0) {
    console.log(`START - Migration: Rechte von ${rechte_uebernommen} Benutzer(n) als lokale Rechte übernommen.`);
  }
  // ein Keycloak-Konto gehört genau einem Benutzer, ein Benutzer hat höchstens eine Verknüpfung
  try {
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_waip_user_credentials_extern ON waip_user_credentials (provider, external_id) WHERE provider IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_waip_user_credentials_user ON waip_user_credentials (user_id) WHERE provider IS NOT NULL;
    `);
  } catch (e) {
    console.error("START - Index für Keycloak-Verknüpfungen konnte nicht angelegt werden (doppelte Einträge in waip_user_credentials?): " + e.message);
  }

  // Kurz-Archiv beendeter Brand- und Hilfeleistungseinsätze (neu in Version 2.2, für neue und bestehende
  // Datenbanken). Enthält nur die öffentlichen, datenschutzreduzierten Angaben, wird beim Löschen eines
  // Einsatzes einmalig befüllt und nach ARCHIVE_DAYS Tagen wieder geleert.
  // waip_uuid dient nur der Weiterleitung alter Dashboard-Links und wird nicht ausgeliefert.
  db.exec(`
    CREATE TABLE IF NOT EXISTS waip_archiv (
      id INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT UNIQUE,
      waip_uuid TEXT NOT NULL UNIQUE,
      alarmzeit DATETIME,
      einsatzart TEXT,
      stichwort TEXT,
      ort TEXT,
      ortsteil TEXT,
      einsatzmittel TEXT,             -- JSON: [{ f: Funkrufname, w: Wachenname }], nur alarmierte Einsatzmittel
      anzahl_einsatzmittel INTEGER,
      anzahl_rueckmeldungen INTEGER,
      archiviert_am DATETIME DEFAULT (DATETIME(CURRENT_TIMESTAMP, 'LOCALTIME'))
    );
    CREATE INDEX IF NOT EXISTS idx_waip_archiv_alarmzeit ON waip_archiv (alarmzeit);
  `);

  // Wachen-Admin (neu in Version 2.2.4, für neue und bestehende Datenbanken): Benutzer mit der Rolle
  // "wachenadmin" verwalten die ihnen zugewiesenen Monitor-Benutzer (Status, Einstellungen, Beschreibung).
  // waip_monitore merkt sich je Benutzer und aufgerufener Nummer (/waip/<nr>), wann ein Monitor zuletzt
  // verbunden war, damit auch getrennte Monitore auffallen. Nur angemeldete Benutzer, keine Gäste.
  db.exec(`
    CREATE TABLE IF NOT EXISTS waip_user_zustaendig (
      verwalter_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      PRIMARY KEY (verwalter_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_waip_user_zustaendig_user ON waip_user_zustaendig (user_id);
    CREATE TABLE IF NOT EXISTS waip_monitore (
      user_id INTEGER NOT NULL,
      wache_nr TEXT NOT NULL,
      letzte_ip TEXT,
      erstmals DATETIME DEFAULT (DATETIME(CURRENT_TIMESTAMP, 'LOCALTIME')),
      zuletzt_gesehen DATETIME DEFAULT (DATETIME(CURRENT_TIMESTAMP, 'LOCALTIME')),
      PRIMARY KEY (user_id, wache_nr)
    );
  `);

  console.log("START - Datenbank geöffnet.");

  return db;
};
