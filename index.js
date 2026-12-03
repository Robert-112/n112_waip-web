// Basis-Konfiguration laden und generische App-UUID erzeugen
const app_cfg = require("./server/app_cfg.js");
// Module laden
const fs = require("fs");
const express = require("express");
const app = express();
const http = require("http");
const webserver = http.createServer(
  app
);
const io = require("socket.io")(webserver, {
  cors: {
    origin: app_cfg.public.url,
    methods: ["GET", "POST"]
  },
  // auch Clients mit socket.io-client 2.x (Engine.IO-Protokoll 3) zulassen, z.B. das Standby-Skript
  // älterer Wachalarm-Kiosk-Images (bis 1.4). Ohne diese Option werden sie mit Code 5 abgelehnt.
  allowEIO3: true,
});

const path = require("path");
const favicon = require("serve-favicon");
const bodyParser = require("body-parser");
const bcrypt = require("bcrypt");
const passport = require("passport");
// generische App-UUID erzeugen
app_cfg.global.app_id = crypto.randomUUID();
app_cfg.public.version = require("./package.json").version;

// Express-Einstellungen definieren
app.set("views", path.join(__dirname, "views"));
app.locals.basedir = app.get("views");
app.set("view engine", "pug");
if (!app_cfg.development.dev_log) {
  app.set("view cache", true);
}
app.use(favicon(path.join(__dirname, "public", "favicon.ico")));
app.use(express.static(path.join(__dirname, "public")));
app.use(bodyParser.json());
app.use(
  bodyParser.urlencoded({
    extended: false,
  })
);

// Scripte einbinden
let sql_cfg = require("./server/sql_cfg.js")(bcrypt, app_cfg);
let sql = require("./server/sql_qry.js")(sql_cfg, app_cfg);
let logger = require("./server/logger.js")(sql, app_cfg);
let tts = require("./server/tts.js")(fs, logger, sql, app_cfg);
let waip = require("./server/waip.js")(io, sql, fs, logger, app_cfg, tts);
let saver = require("./server/saver.js")(app_cfg, sql, waip, logger);
let widgets = require("./server/widgets.js")(io, sql, app_cfg, logger);
let socket = require("./server/socket.js")(io, sql, app_cfg, logger, waip, widgets);
let auth = require("./server/auth.js")(app, app_cfg, sql, bcrypt, passport, io, logger);
let oidc = require("./server/oidc.js")(app_cfg, sql, passport, logger);
let routes = require("./server/routing.js")(app, sql, app_cfg, passport, auth, saver, logger, tts, widgets, oidc, waip);

// Server starten
webserver.listen(app_cfg.global.http_port, () => {
  sql.db_log("Anwendung", "Wachalarm-IP-Webserver auf Port " + app_cfg.global.http_port + " gestartet").catch((error) =>
    logger.log("error", "Start konnte nicht in die Datenbank protokolliert werden: " + error)
  );
  logger.event(`Wachalarm-IP-Webserver ${app_cfg.public.version} auf Port ${app_cfg.global.http_port} gestartet.`, {
    action: "anwendung-gestartet",
    category: "process",
    type: "start",
    outcome: "success",
    wachalarm: {
      port: app_cfg.global.http_port,
      node_version: process.version,
      tts_provider: app_cfg.tts.provider,
      osrm_aktiv: app_cfg.osrm.enabled,
      dev_log: app_cfg.development.dev_log,
    },
  });

  // Sicherheitsrelevante Standardwerte melden (Secrets nicht per .env/Umgebung gesetzt)
  const unsichere_werte = ["SESSION_SECRET", "JWT_SECRET"].filter((key) => !process.env[key]);
  if (unsichere_werte.length > 0) {
    logger.event(`Unsichere Konfiguration: ${unsichere_werte.join(", ")} nicht gesetzt, es wird der Standardwert verwendet!`, {
      level: "warn",
      action: "unsichere-konfiguration",
      kind: "alert",
      category: "configuration",
      type: "info",
      wachalarm: { standardwerte: unsichere_werte },
    });
  }

  logger.start_metrics(io);
});
