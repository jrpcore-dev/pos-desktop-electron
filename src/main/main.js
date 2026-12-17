const {
  app,
  BrowserWindow,
  ipcMain,
  dialog,
  shell,
  Tray,
  Menu,
  nativeImage,
  safeStorage,
  Notification,
} = require("electron");
const { autoUpdater } = require("electron-updater");
const path = require("path");
const fs = require("fs");
const Database = require("better-sqlite3");
const { hashPin, verifyPin } = require("./pins");
const activation = require("./activation");
const ipcScopes = require("./ipc-scopes");
const salesCore = require("./sales-core");
const salesCancelCore = require("./sales-cancel-core");
const dbSchema = require("./db-schema");
// 3e · troceado de imports: el proceso principal es uno solo y un lote de
// 27 000 filas no tiene por qué ocupárselo entero.
const { runBatched } = require("./batch-runner");
// A1 · único punto del que sale el aviso `db-changed` del Host: se mira
// `change_log`, que es por donde PASA toda escritura (local, por /api/sales,
// stock o edición). A2 · poda del log y de las tumbas.
const { startChangeLogWatch } = require("./change-log-watch");
const changeLogCompact = require("./change-log-compact");
// 3g/C · identidad del que hace la petición: se rellena sólo dentro de
// `/api/rpc`, para que los handlers sepan de qué caja viene la llamada.
const rpcContext = require("./rpc-context");
// 3g/D · puente IPC→HTTP de la caja: el rol cliente manda al Host los
// canales con scope `rpc` en lugar de ejecutarlos aquí.
const boxRpc = require("./box-rpc-client");
const offlineQueue = require("./offline-queue");
// Bloque 6 · respaldos verificados y retención (24 + 8).
const backupService = require("./backup-service");
const smartAlerts = require("./smart-alerts");
const credit = require("./credit");
const { cleanCatalogName } = require("./catalog-names");

// El PASO 2 extrajo ensureColumn/createTables/runMigrations de este fichero
// a ./db-schema: aquí se reimportan con los MISMOS nombres para que los call
// sites de main.js (createTables(db) / runMigrations(db)) sigan intactos.
const { createTables, runMigrations } = dbSchema;

// Entrega 2a: rol del dispositivo. Por defecto "host" (comportamiento intacto).
// El guard solo rechaza handlers cuando el rol es "client" (fail-closed).
let deviceRole = ipcScopes.ROLES.HOST;
const notifySessionExpired = () => {
  try {
    if (mainWin && !mainWin.isDestroyed()) {
      mainWin.webContents.send("session-expired");
    }
  } catch (err) {}
};
ipcScopes.installIpcScopeGuard({
  ipcMain,
  getRole: () => deviceRole,
  // 3g/D · `db` se lee al vuelo en cada llamada: el guard se instala antes de
  // abrir la BD y esto sólo se ejecuta cuando un renderer invoca un canal.
  forwardRpc: (channel, args) =>
    Promise.resolve(boxRpc.forward(db, channel, args)).then((result) => {
      // Bloque 4 · la sesión del Host caducó: el renderer abre el ReauthModal
      // sin desmontar la venta en curso (el carrito sigue en React).
      if (result && result.code === "SESSION_EXPIRED") notifySessionExpired();
      // Caja · actualización programada "al cerrar caja".
      if (channel === "close-cash-register" && result && result.success) installIfScheduled();
      return result;
    }),
});

const legacyUserData = path.join(app.getPath("appData"), "JRP POS");
const overrideUserData = process.env.VENDIA_USERDATA;
if (overrideUserData) {
  app.setPath("userData", overrideUserData);
} else if (fs.existsSync(legacyUserData)) {
  app.setPath("userData", legacyUserData);
}

app.setAppUserModelId("com.vendia.desktop");

const dbDir = path.join(app.getPath("userData"), "db");
if (!fs.existsSync(dbDir)) {
  fs.mkdirSync(dbDir, { recursive: true });
}

const logDir = path.join(app.getPath("userData"), "logs");
if (!fs.existsSync(logDir)) {
  fs.mkdirSync(logDir, { recursive: true });
}
const errorLogPath = path.join(logDir, "vendia-error.log");

const appendErrorLog = (entry) => {
  try {
    if (
      fs.existsSync(errorLogPath) &&
      fs.statSync(errorLogPath).size > 5 * 1024 * 1024
    ) {
      const old = path.join(logDir, "vendia-error.old.log");
      if (fs.existsSync(old)) fs.unlinkSync(old);
      fs.renameSync(errorLogPath, old);
    }
    fs.appendFileSync(errorLogPath, entry);
  } catch (e) {}
};

process.on("uncaughtException", (err) => {
  appendErrorLog(
    `[${new Date().toISOString()}] uncaughtException\n${err && err.stack ? err.stack : String(err)}\n---\n`,
  );
});
process.on("unhandledRejection", (reason) => {
  appendErrorLog(
    `[${new Date().toISOString()}] unhandledRejection\n${reason instanceof Error ? reason.stack : String(reason)}\n---\n`,
  );
});

ipcMain.handle("log-error", (e, payload) => {
  appendErrorLog(
    `[${new Date().toISOString()}] renderer\n${String(payload)}\n---\n`,
  );
});

const dbPath = path.join(dbDir, "pos-system.db");
let db = new Database(dbPath);
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

const nomarize = (s) =>
  (s == null ? "" : String(s))
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/ñ/g, "n")
    .replace(/Ñ/g, "N")
    .toLowerCase();
try {
  db.function("nomar", nomarize);
} catch (e) {}



createTables(db);

// Candado de activación + dispositivos emparejados (Entrega 2b: añade de forma
// aditiva device_type, scopes, device_code, protocol_version y approved).
activation.ensureSchema(db);

// Entrega 2a: el rol se lee una vez al arrancar. Ausente = "host".
try {
  const roleRow = db
    .prepare("SELECT value FROM settings WHERE key = 'device_role'")
    .get();
  deviceRole = ipcScopes.normalizeRole(roleRow && roleRow.value);
} catch {
  deviceRole = ipcScopes.ROLES.HOST;
}

// B6 · ¿Este aparato es una caja? No basta con `device_role`: existe una
// ventana (par no escrito todavía) en la que la caja ya lleva `host_url` pero
// el rol aún no. En esa ventana también tiene que dejar de ejecutar las tareas
// de Host, porque las cuatro de abajo arreglan o respaldan datos LOCALES y en
// una caja no hay nada propio que migrar: su verdad vive en el Host.
const isBoxDevice = () =>
  deviceRole === ipcScopes.ROLES.CLIENT ||
  String(activation.getSetting(db, "host_url") || "").trim() !== "";


runMigrations(db);

// Fiado: saldos que quedaron negativos por cancelar una venta ya pagada (antes
// de que la cancelación respetara lo abonado) se corrigen a $0. Sólo en el
// Host, que es donde vive el fiado.
if (!isBoxDevice()) {
  try {
    const fixed = credit.repairNegativeBalances(db);
    if (fixed) console.log(`[fiado] ${fixed} saldo(s) negativo(s) corregido(s) a $0`);
  } catch (e) {
    console.error("[fiado] no se pudieron corregir saldos negativos:", e.message);
  }
}

// 3a.i · device_id del Host, generado en el primer arranque (settings).
const hostDeviceId = dbSchema.ensureHostDeviceId(db);

// Nombre visible de ESTA PC (el Host) en ventas, cortes y reportes. Sin él las
// pantallas recortaban el device_id y salía "host-8f9". Lo cambia el admin en
// Configuración → Dispositivos; las cajas lo reciben ya resuelto por RPC.
const HOST_DEVICE_NAME_KEY = "host_device_name";
const DEFAULT_HOST_DEVICE_NAME = "Caja 1";
// En memoria, no leído en cada llamada: la función SQL de abajo corre DENTRO
// de otra consulta y better-sqlite3 no deja consultar desde ahí ("This
// database connection is busy executing a query").
let hostDeviceNameCache =
  String(activation.getSetting(db, HOST_DEVICE_NAME_KEY) || "").trim() ||
  DEFAULT_HOST_DEVICE_NAME;
const hostDeviceName = () => hostDeviceNameCache;
const setHostDeviceName = (name) => {
  activation.setSetting(db, HOST_DEVICE_NAME_KEY, name);
  hostDeviceNameCache = name;
};
// Paso 1 · en una CAJA las ventas y cortes del Host llevan el device_id del
// Host vinculado, no el host_device_id que esta BD generó al nacer. También
// en memoria, por el mismo motivo que el nombre (la función SQL de abajo).
let businessHostIdCache = hostDeviceId;
const businessHostId = () => businessHostIdCache;
// Se relee al arrancar, al emparejar y cuando la réplica trae ajustes (el
// nombre del Host viaja como ajuste de negocio).
const refreshHostIdentity = () => {
  try {
    const linked = isBoxDevice()
      ? String(activation.getSetting(db, "linked_host_device_id") || "").trim()
      : "";
    businessHostIdCache = linked || hostDeviceId;
    hostDeviceNameCache =
      String(activation.getSetting(db, HOST_DEVICE_NAME_KEY) || "").trim() ||
      DEFAULT_HOST_DEVICE_NAME;
  } catch (err) {}
};
refreshHostIdentity();
// Para el SQL: `device_name` de una fila del Host (device_id NULL = ventas
// anteriores a la 3g/C, o el propio host_device_id) sale con este nombre.
db.function("host_device_name", () => hostDeviceName());
db.function("host_device_id", () => businessHostId());
const deviceNameSql = (alias) =>
  `COALESCE(pd.device_name, CASE WHEN ${alias}.device_id IS NULL OR ${alias}.device_id = host_device_id() THEN host_device_name() END) AS device_name`;

// 3g/C · el device_id al que pertenece la caja del llamante.
//
// Fuera de una llamada RPC no hay contexto y devuelve el del propio Host, con
// lo que el comportamiento local queda idéntico al de siempre. Dentro de
// `/api/rpc` devuelve el de la caja que pidió el handler, y así cada consulta
// de registro se recorta a SU caja en vez de mirar el cajón del vecino.
// Un solo sitio: todos los handlers de registro pasan por aquí.
const callerDeviceId = () => rpcContext.currentDeviceId() || hostDeviceId;

// ─── TAECEL (recargas / paquetes) ───────────────────────────────────────────
// El Host es el único que habla con Taecel. Las cajas piden estos canales por
// RPC; el ledger y las credenciales viven sólo aquí.
const taecel = require("./taecel").createTaecel({
  db,
  cipher: safeStorage,
});
const serviceTx = require("./service-transactions").createServiceTransactions({
  db,
  taecel,
  emit: (tables, ids) => emitDbChanged(tables, ids),
  logger: (scope, err) =>
    appendErrorLog(
      `[${new Date().toISOString()}] taecel/${scope}\n${
        err && err.stack ? err.stack : String(err)
      }\n---\n`,
    ),
});

const resolveCallerCashier = (fallback = {}) => {
  const rpcCashierId = rpcContext.currentCashierId();
  const id = rpcCashierId || fallback.cashierId || null;
  if (!id) {
    return {
      id: null,
      name: fallback.cashierName || "Usuario Principal",
      role: fallback.role || "cashier",
    };
  }
  const row = db
    .prepare("SELECT id, name, role FROM cashiers WHERE id = ?")
    .get(id);
  return row
    ? { id: row.id, name: row.name, role: row.role }
    : {
        id,
        name: fallback.cashierName || "Usuario Principal",
        role: fallback.role || "cashier",
      };
};

ipcMain.handle("taecel:status", async () => taecel.getStatus());
ipcMain.handle("taecel:get-balance", async (e, opts) =>
  taecel.getBalance({ force: !!(opts && opts.force) }),
);
// El catálogo sale con la comisión de la tienda ya puesta en cada compañía.
ipcMain.handle("taecel:get-catalog", async (e, opts) =>
  serviceTx.withFees(await taecel.getCatalog({ force: !!(opts && opts.force) })),
);
ipcMain.handle("taecel:refresh-catalog", async () =>
  serviceTx.withFees(await taecel.getCatalog({ force: true })),
);
ipcMain.handle("taecel:get-fees", async () => serviceTx.getFees());
ipcMain.handle("taecel:set-fees", async (e, payload) => serviceTx.setFees(payload || {}));
ipcMain.handle("taecel:set-credentials", async (e, creds) =>
  taecel.saveCredentials(
    creds && creds.key,
    creds && creds.nip,
    rpcContext.currentCashierId(),
  ),
);
ipcMain.handle("taecel:test-credentials", async (e, creds) =>
  taecel.testCredentials(creds && creds.key, creds && creds.nip),
);
ipcMain.handle("taecel:recharge", async (e, payload) => {
  const body = payload || {};
  const cashier = resolveCallerCashier(body);
  const deviceId = rpcContext.currentDeviceId() || body.deviceId || hostDeviceId;
  return serviceTx.createRecharge(body, {
    deviceId,
    cashierId: cashier.id,
    cashierName: cashier.name,
    role: cashier.role,
  });
});
ipcMain.handle("taecel:transaction-status", async (e, payload) =>
  serviceTx.checkTransaction(payload || {}),
);
ipcMain.handle("taecel:mixed-sale", async (e, payload = {}) => {
  const cashier = resolveCallerCashier(payload);
  try {
    return await serviceTx.createMixedSale(payload, {
      deviceId: callerDeviceId(),
      cashierId: cashier.id,
      cashierName: cashier.name,
      role: cashier.role,
    });
  } catch (error) {
    return { success: false, error: error.message };
  }
});
ipcMain.handle("taecel:history", async (e, payload) =>
  serviceTx.history(payload || {}),
);
ipcMain.handle("taecel:reveal-reference", async (e, payload) =>
  serviceTx.revealReference(payload || {}),
);
// Números ya recargados con éxito (para "Repetir" y no pedir confirmarlos):
// el último de cada número, sin repetir, de las compañías pedidas. El número
// completo sólo vive cifrado; aquí se descifra para la pantalla de cobro.
ipcMain.handle("taecel:get-recent-numbers", async (e, { carrierIds, limit = 30 } = {}) => {
  try {
    const ids = (Array.isArray(carrierIds) ? carrierIds : []).map(String).filter(Boolean);
    const rows = db
      .prepare(
        `SELECT reference_hash, reference_enc, carrier_id, carrier_name, product_code,
                product_name, amount_cents, requested_at
           FROM service_transactions
          WHERE status = 'applied' AND reference_enc IS NOT NULL
            ${ids.length ? `AND CAST(carrier_id AS TEXT) IN (${ids.map(() => "?").join(",")})` : ""}
          ORDER BY id DESC
          LIMIT 500`,
      )
      .all(...ids);
    const seen = new Set();
    const out = [];
    for (const r of rows) {
      if (seen.has(r.reference_hash)) continue;
      seen.add(r.reference_hash);
      const number = taecel.decryptReference(r.reference_enc);
      if (!number) continue;
      out.push({
        number,
        carrierId: r.carrier_id != null ? String(r.carrier_id) : null,
        carrierName: r.carrier_name,
        sku: r.product_code,
        productName: r.product_name,
        amountCents: Number(r.amount_cents) || 0,
        at: r.requested_at,
      });
      if (out.length >= Math.min(60, Number(limit) || 30)) break;
    }
    return { ok: true, numbers: out };
  } catch (error) {
    return { ok: false, error: error.message, numbers: [] };
  }
});
ipcMain.handle("taecel:reconcile", async (e, payload) => {
  const body = payload || {};
  const cashier = resolveCallerCashier(body);
  if (cashier.id) {
    const row = db
      .prepare("SELECT role FROM cashiers WHERE id = ?")
      .get(cashier.id);
    if (row && row.role !== "admin") {
      return {
        ok: false,
        code: "FORBIDDEN",
        error: "Sólo un administrador puede reconciliar recargas",
      };
    }
  }
  return serviceTx.reconcileDate(body);
});

const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
  process.exit(0);
}

const apiServer = require("./api-server");
const clientLink = require("./client-link");
const protocol = require("./protocol");
const discovery = require("./discovery");
const hostWatcher = require("./host-watcher");
const customersCore = require("./customers-core");
const catalogCore = require("./catalog-core");
const productsCore = require("./products-core");
const cashCore = require("./cash-core");
const pricesCore = require("./prices-core");
const promosCore = require("./promos-core");
const reportsCore = require("./reports-core");
const replicaEngine = require("./replica-engine");
const replicaLive = require("./replica-live");

let mainWin = null;
let isQuitting = false;
let tray = null;

// ─── AUTO-UPDATER (GitHub Releases) ─────────────────────────────────────────
let updateState = null;
let updateDownloading = false;

const sendUpdateStatus = (payload) => {
  updateState = payload;
  if (mainWin && !mainWin.isDestroyed()) {
    mainWin.webContents.send("update:status", payload);
  }
};

const setupAutoUpdater = () => {
  autoUpdater.autoDownload = false; // Solo descarga si el usuario hace clic
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.on("update-available", async (info) => {
    const version = info && info.version;
    // Caja: si el Host va más atrás, se avisa en vez de ofrecer la descarga.
    const hostBehind = await hostVersionBehind(version);
    sendUpdateStatus({ status: "available", version, ...(hostBehind ? { hostBehind } : {}) });
  });
  autoUpdater.on("download-progress", (p) => {
    sendUpdateStatus({
      status: "downloading",
      percent: p && p.percent != null ? Math.round(p.percent) : 0,
    });
  });
  autoUpdater.on("update-downloaded", (info) => {
    sendUpdateStatus({ status: "downloaded", version: info && info.version });
  });
  autoUpdater.on("update-not-available", () => {
    if (updateState && updateState.status !== "idle") {
      sendUpdateStatus({ status: "idle" });
    }
  });
  autoUpdater.on("error", (err) => {
    const message = err && err.message ? err.message : String(err);
    if (!updateDownloading) {
      // Error de check (repo/release no disponible, red, etc.): no hay
      // actualización real -> ocultar el botón en vez de mostrarlo.
      if (updateState && updateState.status !== "idle") {
        sendUpdateStatus({ status: "idle" });
      }
      return;
    }
    updateDownloading = false;
    sendUpdateStatus({ status: "error", message });
  });

  const check = () => {
    if (!app.isPackaged) return;
    if (updateState && updateState.status === "downloaded") return;
    autoUpdater.checkForUpdates().catch(() => {});
  };

  if (app.isPackaged) {
    setTimeout(check, 8000);
    setInterval(check, 4 * 60 * 60 * 1000);
  }
};

ipcMain.handle("update:download", async () => {
  if (!app.isPackaged) {
    return { success: false, error: "No disponible en desarrollo" };
  }
  if (updateState && updateState.hostBehind) {
    return { success: false, code: "HOST_BEHIND", error: "Primero actualiza el Host" };
  }
  try {
    updateDownloading = true;
    await autoUpdater.downloadUpdate();
    updateDownloading = false;
    return { success: true };
  } catch (err) {
    updateDownloading = false;
    const message = err && err.message ? err.message : String(err);
    if (!updateState || updateState.status !== "error") {
      sendUpdateStatus({ status: "error", message });
    }
    return { success: false, error: message };
  }
});

ipcMain.handle("update:install", () => {
  if (updateState && updateState.status === "downloaded") {
    autoUpdater.quitAndInstall();
    return { success: true };
  }
  return { success: false, error: "No hay actualización descargada" };
});

// "Actualizar al cerrar caja": queda programada y se instala sola tras el corte
// (en el Host o en la caja). Con `false` se quita la programación.
let updateOnClose = false;
ipcMain.handle("update:schedule-on-close", (event, on = true) => {
  if (!updateState || updateState.status !== "downloaded") {
    return { success: false, error: "No hay actualización descargada" };
  }
  updateOnClose = !!on;
  sendUpdateStatus({ ...updateState, scheduled: updateOnClose });
  return { success: true, scheduled: updateOnClose };
});
const installIfScheduled = () => {
  if (!updateOnClose || !updateState || updateState.status !== "downloaded") return;
  updateOnClose = false;
  // Un momento para que la pantalla muestre el corte cerrado.
  setTimeout(() => {
    try {
      autoUpdater.quitAndInstall();
    } catch (err) {}
  }, 2500);
};

// En una caja: la versión nueva no puede quedar por delante del Host (el
// protocolo lo exige). Devuelve la versión del Host si va más atrás.
const semverParts = (v) => String(v || "").replace(/^v/, "").split(/[.-]/).slice(0, 3).map((n) => parseInt(n, 10) || 0);
const semverGt = (a, b) => {
  const x = semverParts(a);
  const y = semverParts(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
};
const hostVersionBehind = async (version) => {
  if (deviceRole !== ipcScopes.ROLES.CLIENT || !version) return null;
  try {
    const url = String(activation.getSetting(db, clientLink.SETTINGS.HOST_URL) || "").replace(/\/+$/, "");
    if (!url) return null;
    const res = await fetch(`${url}/api/activation/info`, { signal: AbortSignal.timeout(4000) });
    const info = await res.json();
    const hostVersion = info && info.app_version;
    return hostVersion && semverGt(version, hostVersion) ? hostVersion : null;
  } catch (err) {
    return null;
  }
};

ipcMain.handle("update:get-state", () => updateState || { status: "idle" });

ipcMain.handle("print-pdf", async (event, data) => {
  const tmpPath = path.join(
    app.getPath("temp"),
    `vendia-print-${Date.now()}-${Math.floor(Math.random() * 9999)}.pdf`,
  );
  try {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    fs.writeFileSync(tmpPath, Buffer.from(bytes));

    const printWin = new BrowserWindow({
      width: 900,
      height: 720,
      show: false,
      title: "Vista previa de impresión",
      autoHideMenuBar: true,
      webPreferences: {
        sandbox: true,
      },
    });

    printWin.once("closed", () => {
      try {
        fs.unlinkSync(tmpPath);
      } catch (e) {
        /* noop */
      }
    });

    await printWin.loadFile(tmpPath);
    printWin.show();

    return { success: true };
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch (e) {
      /* noop */
    }
    return { success: false, error: err && err.message ? err.message : String(err) };
  }
});

const createTray = () => {
  try {
    const devIcon = path.join(__dirname, "../../build/Icon.ico");
    const prodIcon = path.join(process.resourcesPath, "Icon.ico");
    const iconPath = fs.existsSync(devIcon) ? devIcon : prodIcon;
    const icon = fs.existsSync(iconPath)
      ? nativeImage.createFromPath(iconPath)
      : nativeImage.createFromDataURL(
          "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAVklEQVR4nGNgGAWjYBSMglEwCkbBKBgFo2AUjIJRMApGwSgYBaNgFIyCUTAKRsEoGAWjYBSMglEwCkbBKBgFo2AUjIJRMApGwSgYBaNgFIyCUTAKRsEoGAWjYBSMgmEAANwzAAPkCkNyAAAAAElFTkSuQmCC",
        );
    tray = new Tray(icon);
    tray.setToolTip("Sistema Ventas - POS (servidor activo)");
    const menu = Menu.buildFromTemplate([
      {
        label: "Abrir Sistema",
        click: () => {
          if (!mainWin || mainWin.isDestroyed()) {
            createMainWindow();
          } else {
            mainWin.show();
            mainWin.focus();
          }
        },
      },
      { type: "separator" },
      {
        label: "Salir",
        click: () => {
          isQuitting = true;
          app.quit();
        },
      },
    ]);
    tray.setContextMenu(menu);
    tray.on("click", () => {
      if (!mainWin || mainWin.isDestroyed()) {
        createMainWindow();
      } else {
        mainWin.show();
        mainWin.focus();
      }
    });
  } catch (err) {
    console.error("Error creating tray:", err.message);
  }
};

const TITLEBAR_COLORS = {
  // Mismos fondos que .app-navbar en el renderer.
  light: { color: "#f6f7f9", symbolColor: "#0f1729" },
  dark: { color: "#12212f", symbolColor: "#f8fafc" },
  // Modo marca: para Login/SetupWizard (fondo full-bleed con gradiente
  // hsl(222 47% 14%) -> hsl(218 55% 32%)). Este color aproxima la esquina
  // superior derecha del gradiente para que los controles nativos se
  // fundan con la marca en vez de verse un rectángulo blanco/negro.
  brand: { color: "#1c3259", symbolColor: "#f8fafc" },
  // Atenuados: mismos tonos bajo el fondo oscurecido de un diálogo o panel
  // abierto (≈ bg-black/55), para que la franja no quede como un parche claro.
  "light-dim": { color: "#6f6f70", symbolColor: "#070a12" },
  "dark-dim": { color: "#080f15", symbolColor: "#707172" },
  "brand-dim": { color: "#0d1728", symbolColor: "#707172" },
};
const TITLEBAR_HEIGHT = 56; // Alineado con la altura del navbar (h-14)

ipcMain.on("set-titlebar-theme", (event, mode) => {
  if (!mainWin || mainWin.isDestroyed()) return;
  const colors = TITLEBAR_COLORS[mode] ?? TITLEBAR_COLORS.light;
  mainWin.setTitleBarOverlay({ ...colors, height: TITLEBAR_HEIGHT });
});

const createMainWindow = () => {
  mainWin = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 1024,
    minHeight: 700,
    titleBarStyle: "hidden",
    titleBarOverlay: { ...TITLEBAR_COLORS.light, height: TITLEBAR_HEIGHT },
    title: "Vendia",
    // Sin destello blanco: nace con el fondo de la app y se muestra cuando ya
    // pintó su primer cuadro (el rayo de carga de index.html).
    show: false,
    backgroundColor: "#f8fafc",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  {
    const win = mainWin;
    let revealed = false;
    const reveal = () => {
      if (revealed || win.isDestroyed()) return;
      revealed = true;
      win.show();
    };
    win.once("ready-to-show", reveal);
    // Por si la página tarda o falla: la ventana nunca se queda escondida.
    setTimeout(reveal, 4000);
  }

  mainWin.on("close", (e) => {
    if (!isQuitting) {
      e.preventDefault();
      mainWin.hide();
    }
  });

  try {
    const devURL =
      typeof MAIN_WINDOW_VITE_DEV_SERVER_URL !== "undefined"
        ? MAIN_WINDOW_VITE_DEV_SERVER_URL
        : null;
    if (devURL) {
      mainWin.loadURL(devURL);
    } else {
      mainWin.loadFile(
        path.join(__dirname, `../renderer/main_window/index.html`),
      );
    }
  } catch (err) {
    console.error("Error loading window:", err.message);
  }

  return mainWin;
};

app.on("ready", async () => {
  // Sin menú de aplicación: evita recargas accidentales (Ctrl+R) y devtools
  Menu.setApplicationMenu(null);
  // B6 · en caja se saltan las cuatro tareas de datos locales del Host:
  // migrar respaldos propios, migrar continuidad de caja, respaldo automático
  // y su temporizador de 6 h. El temporizador tampoco se crea, para no dejar
  // un intervalo vivo que nada va a consumir.
  const boxDevice = isBoxDevice();
  if (!boxDevice) {
    migrateLegacyBackups();
    migrateRegisterContinuity();
    maybeRunAutoBackup();
    // Revisa seguido para respetar el intervalo; cuál toca lo decide la función.
    setInterval(maybeRunAutoBackup, 5 * 60 * 1000);

    // Alertas inteligentes (caducidad, stock sin movimiento, pedido
    // sugerido): las genera el Host; las cajas las leen por RPC. Primera
    // pasada con retraso para no competir con el arranque.
    const runSmartAlerts = () => {
      if (deviceRole !== ipcScopes.ROLES.HOST) return;
      try {
        smartAlerts.generateSmartAlerts(db);
      } catch (err) {
        console.error("[alertas] generación fallida:", err && err.message);
      }
    };
    setTimeout(runSmartAlerts, 30 * 1000);
    setInterval(runSmartAlerts, 60 * 60 * 1000);
  }
  // Bloque 6 · la caja designada revisa si hay respaldo nuevo. Fase 3 · va
  // FUERA del bloque anterior: una caja siempre es `boxDevice`, así que ahí
  // dentro nunca corría y la promoción usaba la última copia bajada a mano.
  if (deviceRole === ipcScopes.ROLES.CLIENT) {
    maybePullBackup();
    setInterval(maybePullBackup, 15 * 60 * 1000);
  }

  // 3e · se espera dentro de `ready` a propósito: el orden de arranque es el
  // de siempre (catálogo cargado ANTES de crear la ventana), solo que ahora
  // la carga troceada devuelve el hilo y no congela el arranque.
  // B6 · en caja no se siembra nada: el snapshot del Host la reemplaza entero
  // con `swap`, así que importar el catálogo local sólo sería perder tiempo.
  if (!boxDevice) {
    await seedCatalogIfEmpty(process.env.JRP_FORCE_CATALOG_IMPORT === "1");
    await migrateCatalogNames();
  }

  createMainWindow();
  createTray();
  setupAutoUpdater();

  // Pre-compila el worker RAW (tickets ESC/POS y cajón) en segundo plano
  // para que el primer ticket también sea rápido (no bloquea el arranque).
  rawPrinter.ensure().catch(() => {});

  // 3c · el token de emparejamiento de la caja se cifra con safeStorage.
  clientLink.setSecretCipher(clientLink.safeStorageCipher());

  // 3f · si esta caja ya tenía la réplica aplicada, retoma el delta desde donde
  // se quedó. Va DESPUÉS del cipher porque necesita leer el token de emparejar.
  // Antes, las ventas en cola que la copia local no tiene (de una versión
  // anterior) se escriben en ella para que Caja y Transacciones las vean.
  if (boxDevice && replicaEngine.state(db).sync_completed) {
    try {
      boxRpc.rematerializeSales(db, (m) => console.warn(m));
    } catch (err) {
      console.warn("[sales-local]", err && err.message);
    }
  }
  startLiveReplica();
  // Bloque 4 · la caja reintenta su cola aunque el arranque anterior haya
  // quedado a medias. Sin Host no hace nada.
  startOfflineQueueSync();

  // A1 · aviso al renderer del Host: UN solo sonda sobre `change_log`, que es
  // por donde pasa toda escritura (venta local, /api/sales, stock, edición).
  // Sale ya coalescido y entra en `emitDbChanged`. En rol cliente no apaga:
  // la caja tiene su propio aviso desde la réplica y, además, A3 le deja el
  // `change_log` vacío.
  if (deviceRole !== ipcScopes.ROLES.CLIENT) {
    startChangeLogWatch(db, { onRows: emitDbChanged });

    // A2 · poda al arrancar y una vez al día. Retención: `change_log` 7 días
    // (suelo de 1000 filas) y `replica_tombstones` 30 días; al borrar se
    // sube `change_log_first_seq` para que ninguna caja pida un hueco muerto.
    const runChangeLogCompaction = () => {
      try {
        const r = changeLogCompact.compact(db);
        if (r.deleted || r.tombstones) {
          console.log(
            `[change_log] poda · ${r.deleted} eventos · ${r.tombstones} tumbas · first_seq=${r.firstSeq}`,
          );
        }
      } catch (err) {
        console.error("[change_log] poda fallida:", err && err.message);
      }
    };
    runChangeLogCompaction();
    setInterval(runChangeLogCompaction, changeLogCompact.RUN_EVERY_MS);
  }

  // Sólo el Host levanta API local (3456) y anuncio UDP (3457). Una CAJA no
  // se anuncia como Host: si lo hiciera, el botón "detectar en la red"
  // listaría DOS candidatas y otra caja podría emparejarse contra la máquina
  // equivocada. Al convertir la PC en caja en caliente, box-save-settings
  // apaga servidor y descubrimiento en el acto.
  if (deviceRole !== ipcScopes.ROLES.CLIENT) {
    (async () => {
      const result = await apiServer.startServer(db, 3456, {
        appVersion: app.getVersion(),
        getCatalogImage: catalogImageFor,
        // Ventas que llegan por HTTP (otra caja o móvil) también avisan a las
        // pantallas del Host vía db-changed (chip "Hay datos nuevos").
        onDataChanged: emitDbChanged,
        // Bloque 6 · la caja designada baja la copia más reciente.
        getLatestBackup: getLatestBackupPayload,
        onPairEvent: handlePairEvent,
        // Medición · ratos en que el Host estuvo trabado (logs/host-lag.log).
        onHostLag: (entry) => {
          try {
            const lagPath = path.join(logDir, "host-lag.log");
            if (fs.existsSync(lagPath) && fs.statSync(lagPath).size > 2 * 1024 * 1024) {
              fs.renameSync(lagPath, path.join(logDir, "host-lag.old.log"));
            }
            fs.appendFileSync(lagPath, JSON.stringify(entry) + "\n");
          } catch (err) {}
        },
      });
      if (result.success) {
        await discovery.startDiscovery(3456);
        console.log(`Mobile API ready on port ${3456}`);
      } else {
        console.error("Failed to start mobile API:", result.error);
      }
    })();
  } else {
    console.log("Rol caja: API local y descubrimiento UDP desactivados.");
  }

  // Task reminder checker every 30 seconds
  setInterval(() => {
    if (!mainWin || mainWin.isDestroyed()) return;
    try {
      const today = new Date().toLocaleDateString("en-CA", {
        timeZone: "America/Mexico_City",
      });
      const now = new Date();
      const mxTimeStr = now.toLocaleString("en-US", {
        timeZone: "America/Mexico_City",
        hour: "numeric",
        minute: "numeric",
        hour12: false,
      });
      const [currH, currM] = mxTimeStr.split(":").map(Number);
      const currentMinutes = currH * 60 + currM;
      const tasks = db
        .prepare(
          "SELECT * FROM tasks WHERE task_date = ? AND completed = 0 AND task_time IS NOT NULL",
        )
        .all(today);
      for (const task of tasks) {
        if (notifiedTasks.has(task.id)) continue;
        const [h, m] = task.task_time.split(":").map(Number);
        const taskMinutes = h * 60 + m;
        const reminderMinutes = task.reminder_minutes || 30;
        if (
          currentMinutes >= taskMinutes - reminderMinutes &&
          currentMinutes <= taskMinutes + 1
        ) {
          notifiedTasks.add(task.id);
          mainWin.webContents.send("task-reminder", {
            id: task.id,
            title: task.title,
            description: task.description,
            task_time: task.task_time,
          });
        }
      }
    } catch (e) {
      console.error("[TASKS REMINDER ERROR]", e.message);
    }
  }, 30000);
});

app.on("before-quit", () => {
  isQuitting = true;
  rawPrinter.destroy();
  apiServer.stopServer();
  discovery.stopDiscovery();
});

app.on("window-all-closed", () => {
  if (isQuitting) {
    app.quit();
  }
});

app.on("activate", () => {
  if (!mainWin || BrowserWindow.getAllWindows().length === 0) {
    createMainWindow();
  } else {
    mainWin.show();
  }
});

app.on("second-instance", () => {
  if (!mainWin || mainWin.isDestroyed()) {
    createMainWindow();
  } else {
    if (mainWin.isMinimized()) mainWin.restore();
    mainWin.show();
    mainWin.focus();
  }
});

// ─── PRODUCTS ───────────────────────────────────────────────

// Promos por cantidad de un producto (ver db-schema: product_prices).
const { PRICE_TIER_TYPES, PRICE_TIER_UNITS } = productsCore;

const savePrices = (productId, prices) => productsCore.savePrices(db, productId, prices);

const attachPrices = (products) => {
  if (!products || !products.length) return products;
  const rows = db
    .prepare(
      `SELECT product_id, type, qty, price, unit FROM product_prices WHERE product_id IN (${products.map(() => "?").join(",")}) ORDER BY product_id, qty`,
    )
    .all(...products.map((p) => p.id));
  const map = {};
  for (const r of rows) {
    (map[r.product_id] = map[r.product_id] || []).push({
      type: r.type,
      qty: r.qty,
      price: r.price,
      unit: r.unit || "piece",
    });
  }
  for (const p of products) p.prices = map[p.id] || [];
  return products;
};

// ─── LÍNEA BASE DE STOCK COMPARTIDA (multicaja) ─────────────────────────────
// El "inicial del día" de la barra de progreso se calculaba en cada equipo
// con SUS movimientos y SUS ventas. El Host tiene TODAS las ventas (las cajas
// las reenvían por HTTP), pero una caja no ve las ventas de las demás: por
// eso caja 2 mostraba "17 de 17" en vez de "17 de 18". Ahora el Host fija una
// vez al día `products.day_open_stock` (stock a la medianoche MX) y mantiene
// `products.day_sold` (vendido de hoy) con cada venta: como son columnas de
// `products`, se replican a las cajas con la propia fila y todos leen el
// mismo dato. En la caja sólo se LEEN (nunca se escriben).
let stockBaselineDay = null; // día ya fijado en esta sesión (caché en memoria)
const ensureStockBaseline = () => {
  if (deviceRole === ipcScopes.ROLES.CLIENT) return; // la caja sólo lee
  const today = mxToday();
  if (stockBaselineDay === today) return; // ya fijado hoy: ni una consulta
  const dayRow = db
    .prepare("SELECT value FROM settings WHERE key = 'stock_baseline_day'")
    .get();
  if (dayRow && dayRow.value === today) {
    stockBaselineDay = today;
    return;
  }

  // Misma fórmula de siempre (inicial = stock − entradas − devoluciones +
  // salidas + vendido), pero sobre TODOS los productos y PERSISTIDA: lo que
  // era un cálculo local por equipo pasa a ser un dato compartido. Como el
  // Host tiene todas las ventas, el resultado es exacto a cualquier hora.
  const { start, end } = toUTCDateRange(today);
  const movRows = db
    .prepare(
      `SELECT product_id, type, SUM(quantity) as qty
       FROM stock_movements
       WHERE created_at >= ? AND created_at < ?
       GROUP BY product_id, type`,
    )
    .all(start, end);
  const soldRows = db
    .prepare(
      `SELECT si.product_id, SUM(si.stock_deducted) as qty
       FROM sale_items si
       JOIN sales s ON s.id = si.sale_id
       WHERE s.created_at >= ? AND s.created_at < ?
       GROUP BY si.product_id`,
    )
    .all(start, end);

  const mov = {};
  for (const r of movRows) {
    const m = (mov[r.product_id] = mov[r.product_id] || { in: 0, out: 0, dev: 0 });
    if (r.type === "in") m.in += r.qty || 0;
    else if (r.type === "out") m.out += r.qty || 0;
    else if (r.type === "devolution") m.dev += r.qty || 0;
  }
  const sold = {};
  for (const r of soldRows) sold[r.product_id] = r.qty || 0;

  const products = db
    .prepare("SELECT id, stock, day_open_stock, day_sold FROM products")
    .all();
  const upBaseline = db.prepare(
    "UPDATE products SET day_open_stock = ? WHERE id = ?",
  );
  const upSold = db.prepare("UPDATE products SET day_sold = ? WHERE id = ?");
  const setDay = db.prepare(
    "INSERT OR REPLACE INTO settings (key, value) VALUES ('stock_baseline_day', ?)",
  );
  db.transaction(() => {
    for (const p of products) {
      const m = mov[p.id] || { in: 0, out: 0, dev: 0 };
      const ts = sold[p.id] || 0;
      const baseline = (p.stock || 0) - m.in - m.dev + m.out + ts;
      // Sólo escribe filas que cambiaron: los productos quietos conservan su
      // baseline (igual a su stock) y no ensucian el change_log.
      if (p.day_open_stock !== baseline) upBaseline.run(baseline, p.id);
      if ((p.day_sold || 0) !== ts) upSold.run(ts, p.id);
    }
    setDay.run(today);
  })();
  stockBaselineDay = today;
};

// `startOfDay` (referencia de la barra de stock): SIEMPRE hay referencia.
// Preferencia al dato compartido `day_open_stock` (lo fija el Host y se
// replica a las cajas → multicaja); si aún no existe, la fórmula local de
// SIEMPRE — así la barra NUNCA cae al respaldo de "stock mínimo".
// `todaySold`: contador compartido `day_sold` si > 0; si no, el vivo local.
const attachDaySummary = (products) => {
  if (!products || !products.length) return products;
  ensureStockBaseline();
  const ids = products.map((p) => p.id);
  const placeholders = ids.map(() => "?").join(",");
  const { start, end } = toUTCDateRange(mxToday());

  const movRows = db
    .prepare(
      `SELECT product_id, type, SUM(quantity) as qty
       FROM stock_movements
       WHERE product_id IN (${placeholders}) AND created_at >= ? AND created_at < ?
       GROUP BY product_id, type`,
    )
    .all(...ids, start, end);
  const saleRows = db
    .prepare(
      `SELECT si.product_id, SUM(si.stock_deducted) as qty
       FROM sale_items si
       JOIN sales s ON s.id = si.sale_id
       WHERE si.product_id IN (${placeholders}) AND s.created_at >= ? AND s.created_at < ?
       GROUP BY si.product_id`,
    )
    .all(...ids, start, end);

  const todayIn = {};
  const todayOut = {};
  const todayDev = {};
  const todaySold = {};
  for (const r of movRows) {
    if (r.type === "in") todayIn[r.product_id] = r.qty || 0;
    else if (r.type === "out") todayOut[r.product_id] = r.qty || 0;
    else if (r.type === "devolution") todayDev[r.product_id] = r.qty || 0;
  }
  for (const r of saleRows) todaySold[r.product_id] = r.qty || 0;

  for (const p of products) {
    const ti = todayIn[p.id] || 0;
    const to = todayOut[p.id] || 0;
    const td = todayDev[p.id] || 0;
    const ts = todaySold[p.id] || 0;
    p.todayIn = ti;
    p.todaySold = p.day_sold || ts;
    p.startOfDay = p.day_open_stock ?? (p.stock || 0) - ti - td + to + ts;
  }
  return products;
};

const LOW_STOCK_ALERT_SQL = `p.stock <= COALESCE(p.min_stock, 5) AND p.id NOT IN (${smartAlerts.DAILY_PRODUCT_IDS_SQL})`;

ipcMain.handle("get-products", async (event, params) => {
  const {
    search,
    category_id,
    supplier_id,
    stock_filter,
    product_id,
    sortField,
    sortDir,
    page,
    rowsPerPage,
  } = params || {};
  const conditions = [];
  const queryParams = [];
  const searchName = search?.length >= 2 ? nomarize(search.trim()) : "";
  if (search && search.length >= 2) {
    conditions.push(
      "(nomar(p.name) LIKE ? OR nomar(p.brand) LIKE ? OR p.barcode LIKE ?)",
    );
    const n = `%${nomarize(search)}%`;
    const raw = `%${search.trim()}%`;
    queryParams.push(n, n, raw);
  }
  if (category_id) {
    conditions.push("p.category_id = ?");
    queryParams.push(parseInt(category_id));
  }
  if (supplier_id) {
    conditions.push("p.supplier_id = ?");
    queryParams.push(parseInt(supplier_id));
  }
  // Un producto concreto (abrirlo en edición desde un aviso).
  if (product_id) {
    conditions.push("p.id = ?");
    queryParams.push(parseInt(product_id));
  }
  // Filtro rápido de las tarjetas de Inventario. Sólo afecta la lista: los
  // contadores (stats) siguen calculándose sobre los demás filtros. Mismas
  // reglas que lowStockCount / discountedCount para que lista y número
  // coincidan.
  const STOCK_FILTERS = {
    low: LOW_STOCK_ALERT_SQL,
    discounted: "p.discount_percent > 0",
  };
  const listConditions = STOCK_FILTERS[stock_filter]
    ? [...conditions, STOCK_FILTERS[stock_filter]]
    : conditions;
  const where =
    listConditions.length > 0
      ? "WHERE p.is_active = 1 AND " + listConditions.join(" AND ")
      : "WHERE p.is_active = 1";
  const allowedSort = { name: "p.name", price: "p.price", stock: "p.stock" };
  const col = allowedSort[sortField] || "p.name";
  const dir = sortDir === "desc" ? "DESC" : "ASC";
  const rankByName = col === "p.name" && /\p{L}/u.test(searchName);
  const relevanceOrder = rankByName
    ? `CASE
         WHEN nomar(p.name) = ? THEN 0
         WHEN instr(nomar(p.name), ? || ' ') = 1 THEN 1
         WHEN instr(nomar(p.name), ?) = 1 THEN 2
         WHEN instr(' ' || nomar(p.name), ' ' || ?) > 1 THEN 3
         WHEN instr(nomar(p.name), ?) > 1 THEN 4
         ELSE 5
       END ASC, `
    : "";
  const relevanceParams = rankByName ? Array(5).fill(searchName) : [];

  const total = db
    .prepare(
      `
    SELECT COUNT(*) as count FROM products p ${where}
  `,
    )
    .get(...queryParams).count;

  const limit = Math.min(Math.max(parseInt(rowsPerPage) || 10, 1), 100);
  const offset = Math.max(parseInt(page) || 0, 0) * limit;

  const products = db
    .prepare(
      `
    SELECT p.id, p.name, p.barcode, p.price, p.stock, p.cost_price, p.sale_unit,
           p.min_stock, p.box_qty, p.box_price, p.pack_qty, p.pack_price, p.discount_percent,
           p.has_discount, p.allow_manual_discount, p.promo_fixed_price, p.promo_start_date, p.promo_end_date, p.supplier_id, p.category_id,
           p.brand, p.image_path, p.expiry_date,
           c.name as category_name, s.name as supplier_name
    FROM products p
    LEFT JOIN categories c ON p.category_id = c.id
    LEFT JOIN suppliers s ON p.supplier_id = s.id
    ${where}
    ORDER BY ${relevanceOrder}${col} ${dir}
    LIMIT ? OFFSET ?
  `,
    )
    .all(...queryParams, ...relevanceParams, limit, offset);

  const statsConditions =
    conditions.length > 0
      ? "p.is_active = 1 AND " + conditions.join(" AND ")
      : "p.is_active = 1";
  const statsParams = conditions.length > 0 ? [...queryParams] : [];

  const stats = db
    .prepare(
      `
    SELECT
      COUNT(*) as totalCount,
      COALESCE(SUM(p.price * p.stock), 0) as totalValue,
      SUM(CASE WHEN ${LOW_STOCK_ALERT_SQL} THEN 1 ELSE 0 END) as lowStockCount,
      SUM(CASE WHEN p.discount_percent > 0 THEN 1 ELSE 0 END) as discountedCount
    FROM products p WHERE ${statsConditions}
  `,
    )
    .get(...statsParams);

  return { products: attachDaySummary(attachPrices(products)), total, stats };
});

ipcMain.handle("get-all-products", async () => {
  const products = db
    .prepare(
      `
    SELECT p.*, c.name as category_name, s.name as supplier_name, s.phone as supplier_phone
    FROM products p
    LEFT JOIN categories c ON p.category_id = c.id
    LEFT JOIN suppliers s ON p.supplier_id = s.id
    -- Sólo los productos de la tienda (mismo criterio que la lista de
    -- Inventario): fuera el catálogo de referencia y los eliminados.
    WHERE p.is_active = 1
    ORDER BY p.name ASC
  `,
    )
    .all();

  return { products: attachPrices(products) };
});

ipcMain.handle("get-next-barcode", async () => productsCore.nextInternalBarcode(db));

ipcMain.handle("check-barcode-exists", async (event, barcode) => {
  if (!barcode) return { exists: false };
  const indexImage = catalogImageFor(barcode);
  const row = db
    .prepare(
      `SELECT id, name, cat_name, brand, is_active, is_catalog,
              sale_unit, box_qty, box_price, category_id, image_path
       FROM products WHERE barcode = ?`,
    )
    .get(String(barcode).trim());
  if (!row) return { exists: false, index_image: indexImage };
  return {
    exists: true,
    index_image: indexImage,
    active: row.is_active === 1,
    name: row.name,
    cat_name: row.cat_name || "",
    brand: row.brand || "",
    id: row.id,
    is_catalog: row.is_catalog === 1,
    cat_image:
      row.is_catalog === 1 && row.is_active !== 1
        ? row.image_path || catalogImageFor(barcode)
        : null,
    sale_unit: row.sale_unit || null,
    box_qty: row.box_qty || 0,
    box_price: row.box_price || 0,
    category_id: row.category_id,
  };
});

const autoMinStock = (stock) =>
  Math.max(1, Math.floor((parseFloat(stock) || 0) * 0.4));

ipcMain.handle("add-product", async (event, rawProduct) => {
  try {
    // Categoría o proveedor creados en una caja: llegan por uid.
    const refs = catalogCore.resolveRefs(db, rawProduct);
    if (!refs.success) return refs;
    return productsCore.add(db, refs.data);
  } catch (error) {
    let msg = error.message;
    if (error.code === "SQLITE_CONSTRAINT_UNIQUE") msg = productsCore.BARCODE_TAKEN;
    return { success: false, error: msg };
  }
});

ipcMain.handle("update-product", async (event, id, rawProduct) => {
  try {
    if (!rawProduct || !id) return { success: false, error: "Datos inválidos" };
    const refs = catalogCore.resolveRefs(db, rawProduct);
    if (!refs.success) return refs;
    return productsCore.update(db, id, refs.data);
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle("delete-product", async (event, productId) => {
  try {
    const info = db
      .prepare("UPDATE products SET is_active = 0 WHERE id = ?")
      .run(productId);
    return { success: true, changes: info.changes };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle("get-product-by-barcode", async (event, barcode) => {
  try {
    const product = db
      .prepare("SELECT * FROM products WHERE barcode = ? AND is_active = 1")
      .get(String(barcode || "").trim());
    return {
      success: !!product,
      product: product ? attachPrices([product])[0] : null,
    };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

const SEARCH_LIMIT = 25;

ipcMain.handle("search-products", async (event, query) => {
  try {
    const qRaw = String(query || "").trim();
    const n = nomarize(qRaw);
    if (!qRaw || !n) return [];

    const rows = db
      .prepare(
        `SELECT p.*, c.name AS category_name,
          CASE
            WHEN p.barcode = ? THEN 0
            WHEN p.search_name = ? OR ((p.search_name IS NULL OR p.search_name = '') AND nomar(p.name) = ?) THEN 1
            WHEN p.barcode LIKE ? THEN 2
            WHEN p.search_name LIKE ? THEN 3
            WHEN p.search_name LIKE ? THEN 4
            WHEN ' ' || p.search_name LIKE ? THEN 5
            WHEN instr(p.search_name, ?) > 1 THEN 6
            WHEN p.barcode LIKE ? THEN 7
            ELSE 8
          END AS rank
        FROM products p
        LEFT JOIN categories c ON p.category_id = c.id
        WHERE p.is_active = 1
          AND (
            p.barcode = ? OR p.search_name = ? OR p.barcode LIKE ?
            OR p.search_name LIKE ? OR p.search_name LIKE ?
            OR ' ' || p.search_name LIKE ? OR instr(p.search_name, ?) > 1
            OR p.barcode LIKE ?
            OR ((p.search_name IS NULL OR p.search_name = '') AND instr(nomar(p.name), ?) > 0)
          )
        ORDER BY rank ASC,
          CASE WHEN p.barcode LIKE '200%' THEN 0 ELSE 1 END ASC,
          p.name COLLATE NOCASE ASC
        LIMIT ?`,
      )
      .all(
        qRaw,
        n,
        n,
        `${qRaw}%`,
        `${n} %`,
        `${n}%`,
        `% ${n}%`,
        n,
        `%${qRaw}%`,
        qRaw,
        n,
        `${qRaw}%`,
        `${n} %`,
        `${n}%`,
        `% ${n}%`,
        n,
        `%${qRaw}%`,
        n,
        SEARCH_LIMIT,
      );

    return attachPrices(rows).map(({ rank, ...rest }) => rest);
  } catch (error) {
    return [];
  }
});

// ─── CUSTOMERS ────────────────────────────────────────────────

ipcMain.handle("get-tiers", async () => {
  try {
    // Con cuántos clientes y precios especiales tiene cada nivel (para la
    // pantalla de niveles en Clientes).
    return db
      .prepare(
        `SELECT t.*,
                (SELECT COUNT(*) FROM customers c WHERE c.tier_id = t.id) AS customers_count,
                (SELECT COUNT(*) FROM tier_prices tp WHERE tp.tier_id = t.id) AS prices_count
         FROM customer_tiers t ORDER BY t.position, t.id`,
      )
      .all();
  } catch (e) {
    return [];
  }
});

// ─── NIVELES DE PRECIO (Clientes → Niveles) ─────────────────────────────────
// Sólo el propietario. Un nivel agrupa precios especiales por producto
// (tier_prices) que se aplican a los clientes que lo tienen.
const tierName = (name) => String(name || "").trim().slice(0, 40);

ipcMain.handle("add-tier", async (event, { name, role } = {}) => {
  try {
    if (role !== "admin") return { success: false, error: "Solo el propietario puede crear niveles" };
    const n = tierName(name);
    if (!n) return { success: false, error: "Escribe el nombre del nivel" };
    const pos = db.prepare("SELECT COALESCE(MAX(position), -1) + 1 AS p FROM customer_tiers").get().p;
    const info = db
      .prepare("INSERT INTO customer_tiers (name, position) VALUES (?, ?)")
      .run(n, pos);
    return { success: true, id: info.lastInsertRowid };
  } catch (error) {
    return {
      success: false,
      error: /UNIQUE/.test(error.message) ? "Ya existe un nivel con ese nombre" : error.message,
    };
  }
});

ipcMain.handle("update-tier", async (event, { id, name, role } = {}) => {
  try {
    if (role !== "admin") return { success: false, error: "Solo el propietario puede editar niveles" };
    const n = tierName(name);
    if (!n) return { success: false, error: "Escribe el nombre del nivel" };
    db.prepare("UPDATE customer_tiers SET name = ? WHERE id = ?").run(n, id);
    return { success: true };
  } catch (error) {
    return {
      success: false,
      error: /UNIQUE/.test(error.message) ? "Ya existe un nivel con ese nombre" : error.message,
    };
  }
});

// Eliminar: los clientes con ese nivel quedan sin nivel (precio normal) y
// se borran sus precios especiales.
ipcMain.handle("delete-tier", async (event, { id, role } = {}) => {
  try {
    if (role !== "admin") return { success: false, error: "Solo el propietario puede eliminar niveles" };
    db.transaction(() => {
      db.prepare("UPDATE customers SET tier_id = NULL WHERE tier_id = ?").run(id);
      db.prepare("DELETE FROM tier_prices WHERE tier_id = ?").run(id);
      db.prepare("DELETE FROM customer_tiers WHERE id = ?").run(id);
    })();
    return { success: true };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle("get-customer-by-qr", async (event, code) => {
  try {
    const customer = db
      .prepare(
        `SELECT c.*, t.name AS tier_name FROM customers c
         LEFT JOIN customer_tiers t ON t.id = c.tier_id
         WHERE c.qr_code = ?`,
      )
      .get(String(code || "").trim());
    if (customer) {
      db.prepare("UPDATE customers SET last_seen_at = CURRENT_TIMESTAMP WHERE id = ?").run(
        customer.id,
      );
    }
    return { success: !!customer, customer: customer || null };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle("search-customers", async (event, query) => {
  try {
    const q = String(query || "").trim();
    const n = nomarize(q);
    if (!n) {
      return db
        .prepare(
          `SELECT c.*, t.name AS tier_name FROM customers c
           LEFT JOIN customer_tiers t ON t.id = c.tier_id
           ORDER BY c.name COLLATE NOCASE ASC LIMIT 200`,
        )
        .all();
    }
    return db
      .prepare(
        `SELECT c.*, t.name AS tier_name FROM customers c
         LEFT JOIN customer_tiers t ON t.id = c.tier_id
         WHERE nomar(c.name) LIKE ? OR c.phone LIKE ?
         ORDER BY c.last_seen_at IS NULL, c.last_seen_at DESC, c.name COLLATE NOCASE ASC
         LIMIT 20`,
      )
      .all(`%${n}%`, `%${q}%`);
  } catch (error) {
    return [];
  }
});

ipcMain.handle("get-recent-customers", async () => {
  try {
    return db
      .prepare(
        `SELECT c.*, t.name AS tier_name FROM customers c
         LEFT JOIN customer_tiers t ON t.id = c.tier_id
         WHERE c.last_seen_at IS NOT NULL
         ORDER BY c.last_seen_at DESC LIMIT 8`,
      )
      .all();
  } catch (error) {
    return [];
  }
});

ipcMain.handle("get-customer", async (event, id) => {
  try {
    const customer = db
      .prepare(
        `SELECT c.*, t.name AS tier_name FROM customers c
         LEFT JOIN customer_tiers t ON t.id = c.tier_id WHERE c.id = ?`,
      )
      .get(id);
    return { success: !!customer, customer: customer || null };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle("add-customer", async (event, data) => {
  try {
    return customersCore.addCustomer(db, data);
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle("update-customer", async (event, id, data) => {
  try {
    return customersCore.updateCustomer(db, id, data);
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle("delete-customer", async (event, id) => {
  try {
    // Con historial de fiado no se borra: se perdería su estado de cuenta.
    const hasCredit = db
      .prepare("SELECT 1 FROM customer_credit_movements WHERE customer_id = ? LIMIT 1")
      .get(id);
    if (hasCredit) {
      return {
        success: false,
        code: "CUSTOMER_HAS_CREDIT",
        error: "Este cliente tiene historial de fiado y no se puede eliminar.",
      };
    }
    db.prepare("DELETE FROM customers WHERE id = ?").run(id);
    return { success: true };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// ─── FIADO (ver credit.js) ──────────────────────────────────────────────────
// Configuración por cliente: activar, límite (0 = sin límite) y saldo
// inicial (sólo si todavía no tiene movimientos). Sólo el propietario.
ipcMain.handle(
  "set-customer-credit",
  async (event, { customerId, enabled, limit, initialBalance, role, cashierId, cashierName } = {}) => {
    try {
      if (role !== "admin")
        return { success: false, error: "Solo el propietario puede configurar el fiado" };
      const lim = Number(limit) || 0;
      if (lim < 0) return { success: false, error: "Límite inválido" };
      const run = db.transaction(() => {
        db.prepare(
          "UPDATE customers SET credit_enabled = ?, credit_limit = ? WHERE id = ?",
        ).run(enabled ? 1 : 0, lim, customerId);
        const initial = Number(initialBalance) || 0;
        if (initial > 0) {
          const has = db
            .prepare("SELECT 1 FROM customer_credit_movements WHERE customer_id = ? LIMIT 1")
            .get(customerId);
          if (has) throw new Error("El saldo inicial solo se captura la primera vez");
          credit.adjust(db, {
            customerId,
            amount: initial,
            kind: "initial",
            cashierId,
            cashierName,
            deviceId: callerDeviceId(),
          });
        }
      });
      run();
      return { success: true, ...credit.summary(db, customerId) };
    } catch (error) {
      return { success: false, error: error.message };
    }
  },
);

ipcMain.handle("get-customer-credit", async (event, { customerId } = {}) => {
  try {
    return { success: true, ...credit.summary(db, customerId) };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle("get-credit-balances", async () => {
  try {
    return { success: true, ...credit.balances(db) };
  } catch (error) {
    return { success: false, error: error.message, byCustomer: {}, receivable: 0, debtors: 0 };
  }
});
// Historial general de fiado (todos los clientes) en un rango de días de MX.
ipcMain.handle(
  "get-credit-movements",
  async (event, { startDate, endDate, type, query } = {}) => {
    try {
      const { start } = toUTCDateRange(startDate);
      const { end } = toUTCDateRange(endDate || startDate);
      return { success: true, ...credit.movementsAll(db, { start, end, type, query }) };
    } catch (error) {
      return { success: false, error: error.message, movements: [], totals: null };
    }
  },
);

// Abono desde Clientes: entra a la caja abierta de quien lo cobra.
ipcMain.handle(
  "credit-payment",
  async (event, { customerId, amount, method, cashierId, cashierName, role, clientRequestId } = {}) => {
    try {
      const reg = findOpenRegister(cashierId, role);
      const result = db.transaction(() =>
        credit.recordPayment(db, {
          customerId,
          amount,
          method,
          registerId: reg ? reg.id : null,
          deviceId: callerDeviceId(),
          cashierId,
          cashierName,
          clientRequestId,
        }),
      )();
      emitDbChanged(["cash_register"], {});
      return { success: true, registerId: reg ? reg.id : null, ...result };
    } catch (error) {
      return { success: false, code: error.code, error: error.message };
    }
  },
);

// Ajuste del propietario (condonación, corrección…), siempre con motivo.
ipcMain.handle(
  "credit-adjust",
  async (event, { customerId, amount, note, role, cashierId, cashierName } = {}) => {
    try {
      if (role !== "admin")
        return { success: false, error: "Solo el propietario puede ajustar saldos" };
      const result = db.transaction(() =>
        credit.adjust(db, {
          customerId,
          amount,
          note,
          cashierId,
          cashierName,
          deviceId: callerDeviceId(),
        }),
      )();
      return { success: true, ...result };
    } catch (error) {
      return { success: false, error: error.message };
    }
  },
);

ipcMain.handle("touch-customer", async (event, id) => {
  try {
    db.prepare(
      "UPDATE customers SET last_seen_at = CURRENT_TIMESTAMP WHERE id = ?",
    ).run(id);
    return { success: true };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle("get-customer-prices", async (event, customerId) => {
  try {
    return db
      .prepare(
        `SELECT cp.*, p.name AS product_name FROM customer_prices cp
         JOIN products p ON p.id = cp.product_id
         WHERE cp.customer_id = ? ORDER BY p.name`,
      )
      .all(customerId);
  } catch (error) {
    return [];
  }
});

// Precios especiales: reglas en prices-core.js. Desde una caja llegan con
// `refs` (uid del cliente/producto creados allá; al quitar, la pareja).
ipcMain.handle("set-customer-price", async (event, customerId, productId, price, refs = {}) => {
  try {
    return pricesCore.set(db, "customer_prices", {
      ownerId: customerId,
      ownerUid: refs && refs.customerUid,
      productId,
      productUid: refs && refs.productUid,
      price,
    });
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle("delete-customer-price", async (event, id, refs = null) => {
  try {
    return pricesCore.remove(
      db,
      "customer_prices",
      id,
      refs && { ownerId: refs.customerId, ownerUid: refs.customerUid, productId: refs.productId, productUid: refs.productUid },
    );
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle("get-tier-prices", async (event, tierId) => {
  try {
    return db
      .prepare(
        `SELECT tp.*, p.name AS product_name FROM tier_prices tp
         JOIN products p ON p.id = tp.product_id
         WHERE tp.tier_id = ? ORDER BY p.name`,
      )
      .all(tierId);
  } catch (error) {
    return [];
  }
});

ipcMain.handle("set-tier-price", async (event, tierId, productId, price, refs = {}) => {
  try {
    return pricesCore.set(db, "tier_prices", {
      ownerId: tierId,
      productId,
      productUid: refs && refs.productUid,
      price,
    });
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle("delete-tier-price", async (event, id, refs = null) => {
  try {
    return pricesCore.remove(
      db,
      "tier_prices",
      id,
      refs && { ownerId: refs.tierId, productId: refs.productId, productUid: refs.productUid },
    );
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle("get-customer-pricing", async (event, customerId) => {
  try {
    const customer = db
      .prepare("SELECT * FROM customers WHERE id = ?")
      .get(customerId);
    if (!customer) return { success: false, error: "Cliente no encontrado" };
    const exceptions = db
      .prepare(
        "SELECT product_id, price FROM customer_prices WHERE customer_id = ?",
      )
      .all(customerId);
    const tierPrices = customer.tier_id
      ? db
          .prepare(
            "SELECT product_id, price FROM tier_prices WHERE tier_id = ?",
          )
          .all(customer.tier_id)
      : [];
    return {
      success: true,
      customer,
      exceptions: Object.fromEntries(
        exceptions.map((r) => [r.product_id, r.price]),
      ),
      tierPrices: Object.fromEntries(
        tierPrices.map((r) => [r.product_id, r.price]),
      ),
    };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// ─── PROMOCIONES AVANZADAS ─────────────────────────────────────────────────
// Promos por categoría/marca y paquetes. Se leen en la propia caja (tablas
// replicadas) y se escriben en el Host. Con el setting `promos_advanced`
// apagado el carrito no las aplica, pero se conservan.
const promosAdvancedOn = () =>
  db.prepare("SELECT value FROM settings WHERE key = 'promos_advanced'").get()
    ?.value === "true";

const loadBundles = () => {
  const bundles = db.prepare("SELECT * FROM bundles ORDER BY name COLLATE NOCASE").all();
  const items = db
    .prepare(
      `SELECT bi.bundle_id, bi.slot, bi.qty, bi.product_id, p.name, p.price, p.sale_unit, p.is_active
       FROM bundle_items bi LEFT JOIN products p ON p.id = bi.product_id
       ORDER BY bi.bundle_id, bi.slot, p.name`,
    )
    .all();
  const byBundle = {};
  for (const it of items) {
    const slots = (byBundle[it.bundle_id] = byBundle[it.bundle_id] || {});
    const slot = (slots[it.slot] = slots[it.slot] || { slot: it.slot, qty: it.qty, products: [] });
    slot.products.push({
      id: it.product_id,
      name: it.name || "(producto eliminado)",
      price: it.price || 0,
      sale_unit: it.sale_unit,
      is_active: it.is_active === 1,
    });
  }
  return bundles.map((b) => ({
    ...b,
    slots: Object.values(byBundle[b.id] || {}).sort((a, c) => a.slot - c.slot),
  }));
};

ipcMain.handle("get-promotions", async () => {
  try {
    const groupPromos = db
      .prepare(
        `SELECT g.*, c.name AS category_name FROM group_promos g
         LEFT JOIN categories c ON c.id = g.category_id
         ORDER BY g.is_active DESC, g.id DESC`,
      )
      .all();
    const brands = db
      .prepare(
        `SELECT brand, COUNT(*) AS products FROM products
         WHERE is_active = 1 AND TRIM(COALESCE(brand, '')) NOT IN ('', 'Sin marca')
         GROUP BY brand ORDER BY brand COLLATE NOCASE`,
      )
      .all();
    return {
      success: true,
      enabled: promosAdvancedOn(),
      groupPromos,
      bundles: loadBundles(),
      brands,
    };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// Tablero: todas las promos configuradas en productos.
ipcMain.handle("get-product-promos", async () => {
  try {
    const products = db
      .prepare(
        `SELECT p.id, p.name, p.barcode, p.brand, p.price, p.sale_unit, p.box_qty, p.box_price,
                p.pack_qty, p.pack_price, p.has_discount, p.discount_percent, p.promo_fixed_price,
                p.promo_start_date, p.promo_end_date, c.name AS category_name
         FROM products p LEFT JOIN categories c ON c.id = p.category_id
         WHERE p.is_active = 1 AND p.has_discount = 1 AND (
           p.discount_percent > 0 OR p.promo_fixed_price > 0 OR
           EXISTS (SELECT 1 FROM product_prices pp WHERE pp.product_id = p.id))
         ORDER BY p.name COLLATE NOCASE`,
      )
      .all();
    return { success: true, products: attachPrices(products) };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// Promos por categoría/marca y paquetes: reglas en promos-core.js, las mismas
// que aplica una caja en su copia. Desde una caja llegan con su `uid`, y la
// categoría o los productos creados allá por uid.
ipcMain.handle("save-group-promo", async (event, promo = {}) => {
  try {
    return promosCore.saveGroupPromo(db, promo || {});
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle("delete-group-promo", async (event, id) => {
  try {
    db.prepare("DELETE FROM group_promos WHERE id = ?").run(id);
    return { success: true };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// bundle: { id?, uid?, name, price, start_date, end_date, is_active,
//           slots: [{ qty, productIds: [..], productUids: [..] }] }
ipcMain.handle("save-bundle", async (event, bundle = {}) => {
  try {
    return promosCore.saveBundle(db, bundle || {});
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle("set-bundle-active", async (event, id, active, refs = {}) => {
  try {
    return promosCore.setBundleActive(db, id, active, refs && refs.uid);
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle("delete-bundle", async (event, id) => {
  try {
    db.transaction(() => {
      db.prepare("DELETE FROM bundle_items WHERE bundle_id = ?").run(id);
      db.prepare("DELETE FROM bundles WHERE id = ?").run(id);
    })();
    return { success: true };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle("get-products-by-ids", async (event, ids) => {
  try {
    const arr = (Array.isArray(ids) ? ids : [])
      .map((v) => parseInt(v))
      .filter((n) => Number.isFinite(n) && n > 0);
    if (arr.length === 0) return [];
    const placeholders = arr.map(() => "?").join(",");
    return db
      .prepare(
        `
        SELECT p.* FROM products p
        WHERE p.id IN (${placeholders}) AND p.is_active = 1
      `,
      )
      .all(...arr);
  } catch (error) {
    return [];
  }
});

// Sin fechas: histórico (la terminal de venta). Con `startDate`/`endDate`
// (fechas de México): sólo lo vendido en ese periodo, como el resto de Reportes.
ipcMain.handle("get-top-products", async (event, { deviceId, startDate, endDate } = {}) => {
  try {
    const dev = deviceWhere(deviceId, "s");
    if (startDate && endDate) {
      const { start } = toUTCDateRange(startDate);
      const { end } = toUTCDateRange(endDate);
      return db
        .prepare(
          `SELECT p.*, c.name as category_name, SUM(si.quantity) as total_sold
             FROM sale_items si
             JOIN sales s ON si.sale_id = s.id
             JOIN products p ON p.id = si.product_id
             LEFT JOIN categories c ON p.category_id = c.id
            WHERE s.created_at >= ? AND s.created_at < ?
              AND (s.status IS NULL OR s.status != 'cancelado')${dev.sql}
            GROUP BY p.id
            ORDER BY total_sold DESC
            LIMIT 20`,
        )
        .all(start, end, ...dev.args);
    }
    return db
      .prepare(
        `
      SELECT p.*, c.name as category_name,
        -- s.id es NULL cuando la venta fue cancelada (el JOIN la excluye):
        -- sin este CASE, SUM(si.quantity) contaba también las unidades de
        -- ventas canceladas, a diferencia del resto del sistema que las filtra.
        COALESCE(SUM(CASE WHEN s.id IS NOT NULL THEN si.quantity ELSE 0 END),0) as total_sold
      FROM products p
      LEFT JOIN sale_items si ON p.id = si.product_id
      LEFT JOIN sales s ON si.sale_id = s.id AND (s.status IS NULL OR s.status != 'cancelado')${dev.sql}
      LEFT JOIN categories c ON p.category_id = c.id
      WHERE p.is_active = 1
      GROUP BY p.id
      ORDER BY total_sold DESC
      LIMIT 20
    `,
      )
      .all(...dev.args);
  } catch (error) {
    return [];
  }
});

// Reportes · movimiento de un producto por día (contra el periodo anterior) y
// lista de compra sugerida. Reglas en reports-core.js.
ipcMain.handle("get-product-movement", async (event, { startDate, endDate, productId, deviceId } = {}) => {
  try {
    return reportsCore.productMovement(db, { startDate, endDate, productId, dev: deviceWhere(deviceId, "s") });
  } catch (error) {
    return { success: false, error: error.message };
  }
});
// Abre WhatsApp con un texto ya escrito (p. ej. la lista de compra para el
// proveedor). Sólo wa.me con un número de 10–13 dígitos; sin número, WhatsApp
// deja elegir el contacto. Nada más se puede abrir por aquí.
ipcMain.handle("open-whatsapp", async (event, { phone, text } = {}) => {
  try {
    let digits = String(phone || "").replace(/\D/g, "");
    if (digits.length === 10) digits = `52${digits}`; // número de México sin lada de país
    const target = digits.length >= 11 && digits.length <= 13 ? digits : "";
    const body = encodeURIComponent(String(text || "").slice(0, 4000));
    await shell.openExternal(`https://wa.me/${target}?text=${body}`);
    return { success: true };
  } catch (error) {
    return { success: false, error: error.message };
  }
});
// Ganancia real del periodo (cobrado − costo de lo vendido) y por día.
ipcMain.handle("get-profit-by-range", async (event, { startDate, endDate, deviceId } = {}) => {
  try {
    return reportsCore.profitByRange(db, { startDate, endDate, dev: deviceWhere(deviceId, "s") });
  } catch (error) {
    return { success: false, error: error.message };
  }
});
ipcMain.handle("get-purchase-suggestions", async (event, { limit } = {}) => {
  try {
    return reportsCore.purchaseSuggestions(db, { limit: Number(limit) || null });
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// ─── CATEGORIES ─────────────────────────────────────────────

ipcMain.handle("get-low-stock-count", async () => {
  try {
    const { count } = db
      .prepare(
        `SELECT COUNT(*) AS count FROM products p WHERE p.is_active = 1 AND ${LOW_STOCK_ALERT_SQL}`,
      )
      .get();
    return { success: true, count };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle("get-categories", async () => {
  return db
    .prepare(
      `
      SELECT c.*, COUNT(p.id) as product_count
      FROM categories c
      LEFT JOIN products p ON p.category_id = c.id
      GROUP BY c.id
      ORDER BY c.name
    `,
    )
    .all();
});

ipcMain.handle("add-category", async (event, data) => {
  try {
    const r = catalogCore.add(db, "categories", data);
    return r.success ? { success: true, id: r.id } : r;
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle("update-category", async (event, id, data) => {
  try {
    return catalogCore.update(db, "categories", id, data);
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle("delete-category", async (event, id) => {
  try {
    const linked = db
      .prepare("SELECT COUNT(*) as count FROM products WHERE category_id = ?")
      .get(id);
    if (linked.count > 0)
      return {
        success: false,
        error: `No se puede eliminar: ${linked.count} producto(s) usan esta categoría`,
      };
    db.prepare("DELETE FROM categories WHERE id = ?").run(id);
    return { success: true };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// ─── SUPPLIERS ──────────────────────────────────────────────

ipcMain.handle("get-suppliers", async () => {
  return db
    .prepare(
      `
    SELECT s.*, COUNT(p.id) as product_count
    FROM suppliers s
    LEFT JOIN products p ON s.id = p.supplier_id
    GROUP BY s.id
    ORDER BY s.name
  `,
    )
    .all();
});

ipcMain.handle("add-supplier", async (event, data) => {
  try {
    const r = catalogCore.add(db, "suppliers", data);
    return r.success ? { success: true, id: r.id } : r;
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle("update-supplier", async (event, id, data) => {
  try {
    return catalogCore.update(db, "suppliers", id, data);
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle("delete-supplier", async (event, id) => {
  try {
    const linked = db
      .prepare("SELECT COUNT(*) as count FROM products WHERE supplier_id = ?")
      .get(id);
    if (linked.count > 0)
      return {
        success: false,
        error: `No se puede eliminar: ${linked.count} producto(s) usan este proveedor`,
      };
    db.prepare("DELETE FROM suppliers WHERE id = ?").run(id);
    return { success: true };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// ─── STOCK MOVEMENTS ────────────────────────────────────────

const roundCash = (amount) => {
  const base = Math.floor(amount);
  const cents = Math.round((amount - base) * 100);
  if (cents <= 29) return base;
  if (cents <= 79) return base + 0.5;
  return base + 1;
};

ipcMain.handle(
  "add-stock",
  async (
    event,
    {
      productId: rawProductId,
      productUid,
      quantity,
      enteredQuantity,
      confirmedStockQuantity,
      cost,
      cashierId,
      registerExpense,
      supplierId,
      updateCostPrice,
      expiryDate,
    },
  ) => {
    // Producto creado en una caja: llega por uid hasta que el Host le da id.
    const productId = productsCore.resolveId(db, rawProductId, productUid);
    if (!productId) {
      return { success: false, code: "PRODUCT_PENDING", error: "El producto nuevo aún no llega al Host" };
    }
    const txn = db.transaction(() => {
      const product = db
        .prepare(
          "SELECT name, barcode, cost_price, sale_unit, box_qty FROM products WHERE id = ?",
        )
        .get(productId);
      if (!product) throw new Error("Producto no encontrado");

      const rawQty = String(quantity ?? "").trim();
      const isWeightUnit = product.sale_unit === "weight";
      const qty = isWeightUnit
        ? parseFloat(rawQty)
        : /^\d+$/.test(rawQty)
          ? parseInt(rawQty, 10)
          : NaN;
      if (!isFinite(qty) || qty <= 0)
        throw new Error(
          isWeightUnit
            ? "Cantidad no válida"
            : "Cantidad no válida. Solo números enteros.",
        );
      if (productsCore.stockEntryNeedsConfirmation(qty, product.barcode, enteredQuantity) &&
          confirmedStockQuantity !== true) {
        throw new Error("Revisa y confirma la cantidad. Podría ser un código de barras.");
      }

      const isBox =
        (product.sale_unit === "box" ||
          product.sale_unit === "package" ||
          product.sale_unit === "boxpack") &&
        product.box_qty > 0;
      const totalCost =
        cost && parseFloat(cost) > 0
          ? parseFloat(cost)
          : isBox
            ? ((product.cost_price || 0) / product.box_qty) * qty
            : (product.cost_price || 0) * qty;
      const roundedCost = roundCash(totalCost);

      // Optional cost price update (the user confirmed the new unit/box cost)
      if (
        updateCostPrice !== undefined &&
        !isNaN(parseFloat(updateCostPrice))
      ) {
        const rounded =
          Math.round((parseFloat(updateCostPrice) + Number.EPSILON) * 100) /
          100;
        db.prepare("UPDATE products SET cost_price = ? WHERE id = ?").run(
          rounded,
          productId,
        );
      }

      const supplier = supplierId
        ? db
            .prepare("SELECT id, name FROM suppliers WHERE id = ?")
            .get(supplierId)
        : null;
      const supplierName = supplier?.name || null;

      db.prepare("UPDATE products SET stock = stock + ? WHERE id = ?").run(
        qty,
        productId,
      );
      // Caducidad opcional: un lote por entrada (ver smart-alerts.js).
      if (expiryDate) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(String(expiryDate)))
          throw new Error("Fecha de caducidad no válida");
        db.prepare(
          "INSERT INTO product_lots (product_id, quantity, expiry_date) VALUES (?, ?, ?)",
        ).run(productId, qty, String(expiryDate));
      }
      db.prepare(
        "INSERT INTO stock_movements (product_id, type, quantity, cost, notes, cashier_id, supplier_id) VALUES (?, 'in', ?, ?, ?, ?, ?)",
      ).run(
        productId,
        qty,
        roundedCost,
        supplierName
          ? `Compra de inventario — ${supplierName}`
          : "Compra de inventario",
        cashierId || null,
        supplier ? supplier.id : null,
      );

      const expenseRecorded = registerExpense === true &&
        roundedCost > 0 &&
        db.prepare("SELECT value FROM settings WHERE key = 'inventory_cash_payment'").get()?.value === "true";
      if (expenseRecorded) {
        const openReg = findOpenRegister(cashierId, "cashier");
        if (openReg) {
          db.prepare(
            "UPDATE cash_register SET expenses = COALESCE(expenses, 0) + ? WHERE id = ?",
          ).run(roundedCost, openReg.id);
        }
        const reason = supplierName
          ? `Compra de ${product.name} — ${supplierName}`
          : `Compra de inventario: ${product.name}`;
        db.prepare(
          "INSERT INTO cash_register_expenses (register_id, amount, reason, product_id, quantity) VALUES (?, ?, ?, ?, ?)",
        ).run(openReg?.id ?? null, roundedCost, reason, productId, qty);
      }

      return { productName: product.name, expenseRecorded };
    });
    try {
      const result = txn();
      return { success: true, ...result };
    } catch (error) {
      return { success: false, error: error.message };
    }
  },
);

ipcMain.handle(
  "adjust-stock",
  async (event, { productId, quantity, notes, cashierId }) => {
    const txn = db.transaction(() => {
      const product = db
        .prepare("SELECT name, stock FROM products WHERE id = ?")
        .get(productId);
      if (!product) throw new Error("Producto no encontrado");
      const oldStock = product.stock;
      const diff = quantity - oldStock;
      const type = diff >= 0 ? "in" : "out";
      db.prepare("UPDATE products SET stock = ? WHERE id = ?").run(
        quantity,
        productId,
      );
      if (diff !== 0) {
        db.prepare(
          "INSERT INTO stock_movements (product_id, type, quantity, notes, cashier_id) VALUES (?, ?, ?, ?, ?)",
        ).run(
          productId,
          type,
          Math.abs(diff),
          notes || "Ajuste manual",
          cashierId || null,
        );
      }
    });
    try {
      txn();
      return { success: true };
    } catch (error) {
      return { success: false, error: error.message };
    }
  },
);

// ─── BLOQUE 4/E · CONFLICTOS DE STOCK ───────────────────────────────────────
// Una venta NUNCA se rechaza por stock; si deja inventario negativo queda
// marcada (`stock_conflict`) para que el admin revise. La resolución es
// idempotente por venta: reintentar con la misma venta devuelve la primera
// respuesta y no vuelve a ajustar el inventario.
ipcMain.handle("get-stock-conflicts", async () => {
  try {
    const rows = db
      .prepare(
        `SELECT s.id, s.folio, s.created_at, s.total, s.device_id,
                s.conflict_detail, s.cashier_name,
                pd.device_code, ${deviceNameSql("s")}
         FROM sales s
         LEFT JOIN paired_devices pd ON pd.device_id = s.device_id
         WHERE s.stock_conflict = 1 AND COALESCE(s.conflict_resolved, 0) = 0
         ORDER BY s.created_at DESC, s.id DESC
         LIMIT 500`,
      )
      .all();
    return {
      success: true,
      conflicts: rows.map((r) => {
        let detail = [];
        try {
          detail = JSON.parse(r.conflict_detail || "[]");
        } catch (err) {}
        return { ...r, conflict_detail: detail };
      }),
    };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle(
  "resolve-stock-conflict",
  async (event, { saleId, adjustments, note, cashierId, resolvedBy } = {}) => {
    try {
      const prev = db
        .prepare(
          "SELECT response_json FROM stock_conflict_resolutions WHERE sale_id = ?",
        )
        .get(Number(saleId));
      if (prev) {
        return { ...JSON.parse(prev.response_json), idempotent: true };
      }
      const txn = db.transaction(() => {
        const sale = db
          .prepare(
            "SELECT id, folio, stock_conflict FROM sales WHERE id = ?",
          )
          .get(Number(saleId));
        if (!sale) throw new Error("Venta no encontrada");
        if (!sale.stock_conflict) throw new Error("La venta no tiene conflicto de stock");
        const applied = [];
        for (const adj of Array.isArray(adjustments) ? adjustments : []) {
          const pid = Number(adj.product_id);
          const product = db
            .prepare("SELECT id, name, stock FROM products WHERE id = ?")
            .get(pid);
          if (!product) throw new Error(`Producto ${pid} no encontrado`);
          const target =
            adj.new_stock != null
              ? Number(adj.new_stock)
              : Number(product.stock) + Number(adj.delta || 0);
          if (!Number.isFinite(target) || target < 0) {
            throw new Error(`Stock inválido para ${product.name}`);
          }
          if (target !== Number(product.stock)) {
            db.prepare("UPDATE products SET stock = ? WHERE id = ?").run(
              target,
              pid,
            );
            db.prepare(
              "INSERT INTO stock_movements (product_id, type, quantity, notes, cashier_id) VALUES (?, ?, ?, ?, ?)",
            ).run(
              pid,
              target >= Number(product.stock) ? "in" : "out",
              Math.abs(target - Number(product.stock)),
              note ||
                `Revisión de conflicto · venta ${sale.folio || sale.id}`,
              cashierId || null,
            );
          }
          applied.push({
            product_id: pid,
            name: product.name,
            before: product.stock,
            after: target,
          });
        }
        const response = {
          success: true,
          saleId: Number(saleId),
          applied,
          resolvedAt: new Date().toISOString(),
        };
        db.prepare(
          "INSERT INTO stock_conflict_resolutions (sale_id, payload_json, response_json, resolved_by) VALUES (?, ?, ?, ?)",
        ).run(
          Number(saleId),
          JSON.stringify({ adjustments, note }),
          JSON.stringify(response),
          resolvedBy || (cashierId ? `cashier:${cashierId}` : "host"),
        );
        db.prepare(
          "UPDATE sales SET conflict_resolved = 1 WHERE id = ?",
        ).run(Number(saleId));
        return response;
      });
      return txn();
    } catch (error) {
      return { success: false, error: error.message };
    }
  },
);

ipcMain.handle(
  "remove-stock",
  async (event, { productId: rawProductId, productUid, quantity, notes, role, cashierId }) => {
    if (!role || role !== "admin") {
      return {
        success: false,
        error: "Solo el propietario puede hacer salidas de stock",
      };
    }
    // Producto creado en una caja: llega por uid hasta que el Host le da id.
    const productId = productsCore.resolveId(db, rawProductId, productUid);
    if (!productId) {
      return { success: false, code: "PRODUCT_PENDING", error: "El producto nuevo aún no llega al Host" };
    }
    const txn = db.transaction(() => {
      const product = db
        .prepare("SELECT name, stock, sale_unit FROM products WHERE id = ?")
        .get(productId);
      if (!product) throw new Error("Producto no encontrado");
      const rawQty = String(quantity ?? "").trim();
      const isWeightUnit = product.sale_unit === "weight";
      const qty = isWeightUnit
        ? parseFloat(rawQty)
        : /^\d+$/.test(rawQty)
          ? parseInt(rawQty, 10)
          : NaN;
      if (!isFinite(qty) || qty <= 0)
        throw new Error(
          isWeightUnit
            ? "Cantidad inválida"
            : "Cantidad no válida. Solo números enteros.",
        );
      const info = db
        .prepare(
          "UPDATE products SET stock = stock - ? WHERE id = ? AND stock >= ?",
        )
        .run(qty, productId, qty);
      if (info.changes === 0) {
        const current = db
          .prepare("SELECT stock FROM products WHERE id = ?")
          .get(productId);
        const err = new Error("Stock insuficiente");
        err.code = "INSUFFICIENT_STOCK";
        err.stock = {
          product: product.name,
          productId,
          available: current ? current.stock : 0,
          requested: qty,
        };
        throw err;
      }
      db.prepare(
        "INSERT INTO stock_movements (product_id, type, quantity, notes, cashier_id) VALUES (?, 'out', ?, ?, ?)",
      ).run(productId, qty, notes || "Salida de stock", cashierId || null);
    });
    try {
      txn();
      return { success: true };
    } catch (error) {
      const failure = { success: false, error: error.message };
      if (error.code) {
        failure.code = error.code;
        if (error.stock) failure.stock = error.stock;
      }
      return failure;
    }
  },
);

ipcMain.handle(
  "get-stock-movements",
  async (
    event,
    { search, type, startDate, endDate, cashierId, role, supplierId } = {},
  ) => {
    try {
      // El saldo se reconstruye con todo el historial del producto, incluso
      // cuando la lista visible está filtrada. Las ventas del mismo segundo se
      // ordenan antes de los movimientos, incluida su posible devolución.
      let sql = `SELECT sm.*, p.name as product_name, p.barcode, p.sale_unit,
                      c.name as cashier_name, s.name as supplier_name,
                      p.stock - COALESCE((
                        SELECT SUM(CASE WHEN later.type IN ('in', 'devolution')
                                        THEN later.quantity ELSE -later.quantity END)
                          FROM stock_movements later
                         WHERE later.product_id = sm.product_id
                           AND (later.created_at, later.id) > (sm.created_at, sm.id)
                      ), 0) + COALESCE((
                        SELECT SUM(si.stock_deducted)
                          FROM sale_items si
                          JOIN sales sale ON sale.id = si.sale_id
                         WHERE si.product_id = sm.product_id
                           AND si.stock_deducted > 0 AND sale.created_at > sm.created_at
                      ), 0) AS stock_after
               FROM stock_movements sm
               JOIN products p ON sm.product_id = p.id
               LEFT JOIN cashiers c ON sm.cashier_id = c.id
               LEFT JOIN suppliers s ON sm.supplier_id = s.id
               WHERE 1=1`;
      const params = [];
      if (search) {
        sql += " AND (nomar(p.name) LIKE ? OR p.barcode LIKE ?)";
        const like = `%${nomarize(search)}%`;
        const raw = `%${search}%`;
        params.push(like, raw);
      }
      if (type) {
        sql += " AND sm.type = ?";
        params.push(type);
      }
      if (supplierId) {
        sql += " AND sm.supplier_id = ?";
        params.push(parseInt(supplierId));
      }
      // El rango y el cajero SIEMPRE se respetan. Antes se saltaban cuando
      // había búsqueda (`&& !search`) y buscar un producto devolvía
      // movimientos de cualquier fecha.
      if (startDate) {
        const { start } = toUTCDateRange(startDate);
        sql += " AND sm.created_at >= ?";
        params.push(start);
      }
      if (endDate) {
        const { end } = toUTCDateRange(endDate);
        sql += " AND sm.created_at < ?";
        params.push(end);
      }
      if (role !== "admin" && cashierId) {
        sql += " AND sm.cashier_id = ?";
        params.push(cashierId);
      }
      sql += " ORDER BY sm.created_at DESC, sm.id DESC LIMIT 500";
      return db.prepare(sql).all(...params).map((movement) => {
        const delta = ["in", "devolution"].includes(movement.type)
          ? movement.quantity
          : -movement.quantity;
        return { ...movement, stock_before: movement.stock_after - delta };
      });
    } catch (error) {
      return [];
    }
  },
);

// ── Kardex por producto ─────────────────────────────────────────────────────
// Estado de cuenta del stock en un rango: saldo inicial, cada entrada, salida,
// venta y devolución en orden, y el saldo corrido. Cierra siempre contra el
// stock actual: el saldo inicial se obtiene hacia atrás (stock actual − todo lo
// que pasó desde el inicio del rango), así cuadra aunque el producto se haya
// creado con stock o el rango no empiece en su alta.
//
// Las ventas NO viven en `stock_movements`: se suman desde `sale_items`
// (`stock_deducted`, la misma unidad que `products.stock`). Una venta cancelada
// conserva su `stock_deducted` y su devolución está como movimiento
// 'devolution', así que el par se anula solo y el saldo sigue cuadrando.
const MAX_KARDEX_ROWS = 1000;

ipcMain.handle(
  "get-product-kardex",
  async (event, { productId, startDate, endDate } = {}) => {
    try {
      const id = parseInt(productId, 10);
      if (!id) return { success: false, error: "Elige un producto" };
      const product = db
        .prepare(
          "SELECT id, name, barcode, stock, sale_unit, box_qty, min_stock FROM products WHERE id = ?",
        )
        .get(id);
      if (!product) return { success: false, error: "Producto no encontrado" };

      const movements = db
        .prepare(
          `SELECT sm.id, sm.type, sm.quantity, sm.cost, sm.reference, sm.notes,
                  sm.created_at, c.name AS cashier_name
             FROM stock_movements sm
             LEFT JOIN cashiers c ON c.id = sm.cashier_id
            WHERE sm.product_id = ?
            ORDER BY sm.created_at ASC, sm.id ASC`,
        )
        .all(id);

      const sales = db
        .prepare(
          `SELECT si.id, si.stock_deducted AS quantity, s.id AS sale_id,
                  s.folio, s.created_at, s.cashier_name, s.payment_method,
                  pd.device_code, ${deviceNameSql("s")},
                  COALESCE(s.status, 'completado') AS sale_status,
                  COALESCE(si.status, 'activo') AS item_status
             FROM sale_items si
             JOIN sales s ON s.id = si.sale_id
             LEFT JOIN paired_devices pd ON pd.device_id = s.device_id
            WHERE si.product_id = ? AND si.stock_deducted > 0
            ORDER BY s.created_at ASC, si.id ASC`,
        )
        .all(id);

      const events = [];
      for (const m of movements) {
        const qty = Number(m.quantity) || 0;
        events.push({
          key: `m-${m.id}`,
          id: m.id,
          kind: "movement",
          at: m.created_at,
          type: m.type,
          quantity: qty,
          delta: m.type === "in" || m.type === "devolution" ? qty : -qty,
          cost: m.cost || 0,
          reference: m.reference || "",
          notes: m.notes || "",
          cashier_name: m.cashier_name || "",
        });
      }
      for (const s of sales) {
        const qty = Number(s.quantity) || 0;
        events.push({
          key: `s-${s.id}`,
          id: s.id,
          kind: "sale",
          at: s.created_at,
          type: "sale",
          quantity: qty,
          delta: -qty,
          cost: 0,
          reference: s.folio ? `Venta ${s.folio}` : `Venta #${s.sale_id}`,
          notes: s.payment_method || "",
          cashier_name: s.cashier_name || "",
          device_name: s.device_name || s.device_code || "",
          cancelled:
            s.sale_status === "cancelado" || s.item_status === "cancelado",
        });
      }
      events.sort((a, b) => {
        if (a.at !== b.at) return a.at < b.at ? -1 : 1;
        // Una venta precede a su posible devolución en el mismo segundo.
        if (a.kind !== b.kind) return a.kind === "sale" ? -1 : 1;
        return a.id - b.id;
      });

      const start = startDate ? toUTCDateRange(startDate).start : null;
      const end = endDate ? toUTCDateRange(endDate).end : null;
      const inRange = events.filter(
        (e) => (!start || e.at >= start) && (!end || e.at < end),
      );

      const current = Number(product.stock) || 0;
      const truncated = inRange.length > MAX_KARDEX_ROWS;
      const rows = truncated ? inRange.slice(-MAX_KARDEX_ROWS) : inRange;
      const firstEvent = rows[0]
        ? events.indexOf(rows[0])
        : events.findIndex((e) => !start || e.at >= start);
      const opening = firstEvent < 0
        ? current
        : current - events.slice(firstEvent).reduce((sum, e) => sum + e.delta, 0);

      let balance = opening;
      const out = rows.map((e) => {
        const balanceBefore = Math.round(balance * 1000) / 1000;
        balance += e.delta;
        return { ...e, balance_before: balanceBefore, balance: Math.round(balance * 1000) / 1000 };
      });

      const totals = { in: 0, out: 0, sales: 0, devolution: 0 };
      for (const e of out) {
        if (e.type === "sale") totals.sales += e.quantity;
        else if (e.type === "devolution") totals.devolution += e.quantity;
        else if (e.type === "in") totals.in += e.quantity;
        else totals.out += e.quantity;
      }

      return {
        success: true,
        product,
        startDate: startDate || null,
        endDate: endDate || null,
        opening: Math.round(opening * 1000) / 1000,
        closing: Math.round(balance * 1000) / 1000,
        current,
        truncated,
        totals,
        rows: out,
      };
    } catch (error) {
      return { success: false, error: error.message };
    }
  },
);

ipcMain.handle("get-product-day-summary", async (event, { productId } = {}) => {
  const empty = {
    lastChange: null,
    previo: null,
    lastDay: null,
    isToday: false,
    showHistory: false,
    adds: [],
    todayIn: 0,
    todayOut: 0,
  };
  try {
    if (!productId) return empty;
    const product = db
      .prepare("SELECT id, stock FROM products WHERE id = ?")
      .get(productId);
    if (!product) return empty;

    const toMXL = (utc) =>
      new Date(String(utc).replace(" ", "T") + "Z").toLocaleDateString(
        "en-CA",
        { timeZone: "America/Mexico_City" },
      );
    const todayMX = new Date().toLocaleDateString("en-CA", {
      timeZone: "America/Mexico_City",
    });
    const yesterdayMX = new Date(Date.now() - 86400000).toLocaleDateString(
      "en-CA",
      {
        timeZone: "America/Mexico_City",
      },
    );

    const movements = db
      .prepare(
        "SELECT id, type, quantity, created_at FROM stock_movements WHERE product_id = ? ORDER BY created_at ASC",
      )
      .all(productId);
    const saleItems = db
      .prepare(
        `SELECT si.stock_deducted AS qty, s.created_at
           FROM sale_items si
           JOIN sales s ON s.id = si.sale_id
           WHERE si.product_id = ?
           ORDER BY s.created_at ASC`,
      )
      .all(productId);

    const events = [];
    for (const m of movements) {
      events.push({
        t: m.created_at,
        type: m.type,
        qty: m.quantity,
        delta:
          m.type === "in" || m.type === "devolution" ? m.quantity : -m.quantity,
      });
    }
    for (const s of saleItems) {
      events.push({
        t: s.created_at,
        type: "sale",
        qty: s.qty || 0,
        delta: -(s.qty || 0),
      });
    }
    events.sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0));

    const currentStock = product.stock || 0;

    // ── Último cambio de stock (movimiento o venta) ──
    let lastChange = null;
    if (events.length > 0) {
      const last = events[events.length - 1];
      lastChange = {
        delta: last.delta,
        created_at: last.t,
        isToday: toMXL(last.t) === todayMX,
      };
    }

    // ── Historial de cargas (último día con carga) ──
    let netAfter = 0;
    const addEvents = [];
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i];
      if (ev.type === "in") {
        addEvents.unshift({
          created_at: ev.t,
          quantity: ev.qty,
          stockAfter: currentStock - netAfter,
        });
      }
      netAfter += ev.delta;
    }

    // ── Stock previo: fijo, anclado a la última carga ──
    let previo = null;
    if (addEvents.length > 0) {
      const lastAdd = addEvents[addEvents.length - 1];
      previo =
        lastChange && lastChange.delta >= 0
          ? lastAdd.stockAfter - lastAdd.quantity
          : lastAdd.stockAfter;
    } else if (events.length > 0) {
      previo = currentStock - events.reduce((s, e) => s + e.delta, 0);
    }

    // ── Acumulado de hoy para el badge ──
    const todayEvents = events.filter((e) => toMXL(e.t) === todayMX);
    const todayIn = todayEvents
      .filter((e) => e.type === "in")
      .reduce((s, e) => s + e.qty, 0);
    const todayOut = todayEvents
      .filter((e) => e.delta < 0)
      .reduce((s, e) => s + e.delta, 0);

    let lastDay = null;
    let isToday = false;
    let showHistory = false;
    let adds = [];
    if (addEvents.length > 0) {
      lastDay = toMXL(addEvents[addEvents.length - 1].created_at);
      const dayAdds = addEvents.filter((a) => toMXL(a.created_at) === lastDay);
      isToday = lastDay === todayMX;
      showHistory = lastDay === todayMX || lastDay === yesterdayMX;
      adds = dayAdds.map((a) => ({
        created_at: a.created_at,
        quantity: a.quantity,
        stockAfter: a.stockAfter,
      }));
    }

    if (!lastChange) return empty;

    return {
      lastChange,
      previo,
      lastDay,
      isToday,
      showHistory,
      adds,
      todayIn,
      todayOut,
    };
  } catch (error) {
    return empty;
  }
});

// ─── SALES ──────────────────────────────────────────────────

ipcMain.handle(
  "record-sale",
  async (
    event,
    {
      cart,
      total,
      paymentMethod,
      discountTotal,
      cashierName,
      cashierId,
      role,
      customerId,
      creditPaid,
      creditPaidMethod,
      ownerPin,
    },
  ) => {
    const recordSale = db.transaction(() =>
      salesCore.createSaleTx(db, {
        cart,
        total,
        paymentMethod,
        discountTotal,
        cashierName,
        cashierId,
        role,
        customerId,
        deviceId: callerDeviceId(),
        creditPaid,
        creditPaidMethod,
        ownerPin,
      }),
    );

    try {
      const out = recordSale();
      // Aviso a Transacciones/Reportes: la venta ya quedó escrita (el envío
      // lo coalesce emitDbChanged; cada pantalla filtra por tabla).
      if (out && out.success !== false) emitDbChanged(["sales"], {});
      return out;
    } catch (error) {
      const failure = { success: false, error: error.message };
      if (error.code) {
        failure.code = error.code;
        if (error.stock) failure.stock = error.stock;
      }
      return failure;
    }
  },
);

ipcMain.handle(
  "cancel-sale",
  async (event, { saleId, cashierName, reason, role, cashierId, cancelledAt }) => {
    try {
      if (!saleId) return { success: false, error: "Venta inválida" };
      const sale = db.prepare("SELECT * FROM sales WHERE id = ?").get(saleId);
      // Reglas y cancelación compartidas con la caja (sales-cancel-core):
      // recarga Taecel no, una caja sólo sus ventas, fuera del admin dentro
      // del plazo; una caja que la canceló sin Host manda su hora.
      const caller = callerDeviceId();
      const ok = salesCancelCore.check(db, sale, { role, caller });
      if (!ok.success) return ok;
      salesCancelCore.apply(db, sale, { cashierName, reason, cashierId, caller, cancelledAt });
      emitDbChanged(["sales"], {});
      return { success: true };
    } catch (error) {
      return { success: false, error: error.message };
    }
  },
);

ipcMain.handle(
  "cancel-sale-item",
  async (
    event,
    { saleId, itemId, cashierName, reason, role, cashierId, quantity, cancelledAt },
  ) => {
    try {
      if (!saleId || !itemId)
        return { success: false, error: "Datos inválidos" };
      // Reglas y devolución compartidas con la caja (sales-cancel-core).
      const sale = db.prepare("SELECT * FROM sales WHERE id = ?").get(saleId);
      const item = sale
        ? db.prepare("SELECT * FROM sale_items WHERE id = ? AND sale_id = ?").get(itemId, saleId)
        : null;
      const caller = callerDeviceId();
      const ok = salesCancelCore.checkItem(db, sale, item, { role, caller });
      if (!ok.success) return ok;
      const out = salesCancelCore.applyItem(db, sale, item, {
        quantity,
        cashierName,
        reason,
        cashierId,
        caller,
        cancelledAt,
      });
      if (out.success) emitDbChanged(["sales"], {});
      return out;
    } catch (error) {
      return { success: false, error: error.message };
    }
  },
);

const MX_UTC_OFFSET = 6;

const mxToday = () =>
  new Date().toLocaleDateString("en-CA", {
    timeZone: "America/Mexico_City",
  });

function toUTCDateRange(mxDateStr) {
  if (!mxDateStr) return { start: null, end: null };
  const start = `${mxDateStr} ${String(MX_UTC_OFFSET).padStart(2, "0")}:00:00`;
  const [y, m, d] = mxDateStr.split("-").map(Number);
  const next = new Date(Date.UTC(y, m - 1, d + 1));
  const nextStr = `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, "0")}-${String(next.getUTCDate()).padStart(2, "0")}`;
  const end = `${nextStr} ${String(MX_UTC_OFFSET).padStart(2, "0")}:00:00`;
  return { start, end };
}

// ─── REGISTER HELPERS ──────────────────────────────────────
function findOpenRegister(cashierId, role) {
  return salesCore.findOpenRegister(db, cashierId, role, callerDeviceId());
}

// Bloque 5 · filtro por caja para reportes/cortes. `deviceId` vacío = todas;
// "__host__" = las ventas locales del Host (device_id NULL).
const deviceWhere = (deviceId, alias = "") => {
  const col = alias ? `${alias}.device_id` : "device_id";
  if (!deviceId || deviceId === "all") return { sql: "", args: [] };
  // Las ventas nuevas del Host llevan su `host_device_id`, no NULL: el filtro
  // "Host" debe incluir ambas (NULL = ventas anteriores a la 3g/C).
  if (deviceId === "__host__")
    return { sql: ` AND (${col} IS NULL OR ${col} = ?)`, args: [businessHostId()] };
  return { sql: ` AND ${col} = ?`, args: [deviceId] };
};

function isWithinCancelWindow(closedAt) {
  if (!closedAt) return false;
  const closedDateStr = new Date(
    new Date(closedAt.replace(" ", "T") + "Z").getTime() -
      MX_UTC_OFFSET * 3600000,
  )
    .toISOString()
    .slice(0, 10);
  const today = mxToday();
  const yesterdayDate = new Date();
  yesterdayDate.setDate(yesterdayDate.getDate() - 1);
  const yesterday = yesterdayDate.toLocaleDateString("en-CA", {
    timeZone: "America/Mexico_City",
  });
  return closedDateStr >= yesterday;
}

ipcMain.handle(
  "get-sales-for-today",
  async (event, { date, registerId, deviceId } = {}) => {
    try {
      const today = date || mxToday();
      const { start, end } = toUTCDateRange(today);
      const dev = deviceWhere(deviceId, "s");
      // Con turno asignado, el corte se amarra al TURNO y no al calendario:
      // con la caja abierta varios días, la ventana de "hoy" escondía las
      // ventas de los días anteriores del MISMO turno (lista, total y
      // conteo), mientras `currentCash` y el cierre sí sumaban todo el turno.
      // Sin turno se conserva la vista "del día". Único cliente: EndOfDay.
      let sales;
      if (registerId) {
        sales = db
          .prepare(
            `SELECT s.*, pd.device_code, ${deviceNameSql("s")},
              CASE WHEN cr.status = 'open' THEN 1 
                   WHEN cr.status = 'closed' AND date(cr.closed_at, '-6 hours') >= date(?, '-1 day') THEN 1 
                   ELSE 0 END as can_cancel
            FROM sales s 
            LEFT JOIN cash_register cr ON s.register_id = cr.id
            LEFT JOIN paired_devices pd ON pd.device_id = s.device_id
            WHERE s.register_id = ?
            ORDER BY s.created_at DESC`,
          )
          .all(today, registerId);
      } else {
        sales = db
          .prepare(
            `SELECT s.*, pd.device_code, ${deviceNameSql("s")},
              CASE WHEN cr.status = 'open' THEN 1 
                   WHEN cr.status = 'closed' AND date(cr.closed_at, '-6 hours') >= date(?, '-1 day') THEN 1 
                   ELSE 0 END as can_cancel
            FROM sales s 
            LEFT JOIN cash_register cr ON s.register_id = cr.id
            LEFT JOIN paired_devices pd ON pd.device_id = s.device_id
            WHERE s.created_at >= ? AND s.created_at < ?${dev.sql}
            ORDER BY s.created_at DESC`,
          )
          .all(today, start, end, ...dev.args);
      }
      const itemRows = db
        .prepare(
          `SELECT si.sale_id, COALESCE(p.name, si.product_name) AS name,
                  SUM(CASE WHEN si.status = 'cancelado' THEN 0
                       ELSE si.quantity - COALESCE(si.returned_qty, 0) END) AS qty,
                  MAX(COALESCE(p.sale_unit, 'piece')) AS sale_unit
           FROM sale_items si
           JOIN sales s ON si.sale_id = s.id
           LEFT JOIN products p ON si.product_id = p.id
           WHERE ${registerId ? "s.register_id = ?" : `s.created_at >= ? AND s.created_at < ?${dev.sql}`}
           GROUP BY si.sale_id, name
           ORDER BY name ASC`,
        )
        .all(...(registerId ? [registerId] : [start, end, ...dev.args]));
      const bySale = {};
      itemRows.forEach((r) => {
        (bySale[r.sale_id] = bySale[r.sale_id] || []).push({
          name: r.name,
          qty: Math.round((Number(r.qty) || 0) * 1000) / 1000,
          weight: r.sale_unit === "weight",
        });
      });
      const itemDetail = db
        .prepare(
          `SELECT si.id, si.sale_id, si.product_id,
                  COALESCE(p.name, si.product_name) AS product_name,
                  si.quantity, si.price_at_sale, si.discount_percent,
                  si.stock_deducted, si.returned_qty, si.status,
                  si.cancelled_at, si.cancelled_by,
                  COALESCE(p.sale_unit, 'piece') AS sale_unit
           FROM sale_items si
           JOIN sales s ON si.sale_id = s.id
           LEFT JOIN products p ON si.product_id = p.id
           WHERE ${registerId ? "s.register_id = ?" : `s.created_at >= ? AND s.created_at < ?${dev.sql}`}
           ORDER BY si.id ASC`,
        )
        .all(...(registerId ? [registerId] : [start, end, ...dev.args]));
      const itemsBySale = {};
      itemDetail.forEach((i) => {
        (itemsBySale[i.sale_id] = itemsBySale[i.sale_id] || []).push(i);
      });
      sales = sales.map((s) => ({
        ...s,
        products: bySale[s.id] || [],
        items: itemsBySale[s.id] || [],
      }));
      return { success: true, sales };
    } catch (error) {
      return { success: false, error: error.message };
    }
  },
);

ipcMain.handle("get-outside-register-sales", async () => {
  try {
    const today = mxToday();
    const [y, m, d] = today.split("-").map(Number);
    const yesterdayDt = new Date(Date.UTC(y, m - 1, d - 1));
    const yesterday = `${yesterdayDt.getUTCFullYear()}-${String(
      yesterdayDt.getUTCMonth() + 1,
    ).padStart(2, "0")}-${String(yesterdayDt.getUTCDate()).padStart(2, "0")}`;
    const { start } = toUTCDateRange(yesterday);
    const { end } = toUTCDateRange(today);
    // Bloque 4/A · una caja remota solo ve SUS ventas fuera de caja; el Host
    // local (callerDeviceId() === null) sigue viendo todas.
    const dev = callerDeviceId();
    const sales = db
      .prepare(
        "SELECT * FROM sales WHERE register_id IS NULL AND (status IS NULL OR status != 'cancelado') AND created_at >= ? AND created_at < ? AND (? IS NULL OR device_id = ?) ORDER BY created_at DESC",
      )
      .all(start, end, dev || null, dev || null);
    const itemRows = db
      .prepare(
        `SELECT si.sale_id, COALESCE(p.name, si.product_name) AS name,
                SUM(CASE WHEN si.status = 'cancelado' THEN 0
                     ELSE si.quantity - COALESCE(si.returned_qty, 0) END) AS qty,
                MAX(COALESCE(p.sale_unit, 'piece')) AS sale_unit
         FROM sale_items si
         JOIN sales s ON si.sale_id = s.id
         LEFT JOIN products p ON si.product_id = p.id
         WHERE s.register_id IS NULL AND s.created_at >= ? AND s.created_at < ?
           AND (? IS NULL OR s.device_id = ?)
         GROUP BY si.sale_id, name
         ORDER BY name ASC`,
      )
      .all(start, end, dev || null, dev || null);
    const bySale = {};
    itemRows.forEach((r) => {
      (bySale[r.sale_id] = bySale[r.sale_id] || []).push({
        name: r.name,
        qty: Math.round((Number(r.qty) || 0) * 1000) / 1000,
        weight: r.sale_unit === "weight",
      });
    });
    const result = sales.map((s) => ({
      ...s,
      products: bySale[s.id] || [],
    }));
    return { success: true, sales: result };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle("get-sales-by-range", async (event, { startDate, endDate, deviceId, search, method, listOnly } = {}) => {
  try {
    const { start } = toUTCDateRange(startDate);
    const { end } = toUTCDateRange(endDate);
    const dev = deviceWhere(deviceId, "s");
    const term = nomarize(String(search ?? "").trim());
    const matchingItems = `
      FROM sale_items si
      LEFT JOIN products p ON p.id = si.product_id
      WHERE si.sale_id = s.id AND (
        instr(nomar(si.product_name), q.term) > 0 OR
        instr(nomar(p.name), q.term) > 0 OR
        instr(nomar(p.barcode), q.term) > 0
      )`;
    const sales = db
      .prepare(
        `${term ? "WITH search_query(term) AS (VALUES (?))" : ""}
         SELECT s.*, pd.device_code, ${deviceNameSql("s")}
           ${term ? `, (SELECT json_group_array(json_object(
             'id', si.id, 'name', COALESCE(NULLIF(si.product_name, ''), p.name),
             'quantity', si.quantity, 'price', si.price_at_sale,
             'sale_unit', p.sale_unit, 'status', si.status, 'returned_qty', si.returned_qty
           )) ${matchingItems}) AS matching_items` : ""}
         FROM sales s
         LEFT JOIN paired_devices pd ON pd.device_id = s.device_id
         ${term ? "CROSS JOIN search_query q" : ""}
         WHERE s.created_at >= ? AND s.created_at < ?${dev.sql}
         ${method ? "AND s.payment_method = ?" : ""}
         ${term ? `AND (
           instr(nomar(s.cashier_name), q.term) > 0 OR
           instr(nomar(s.folio), q.term) > 0 OR
           instr('#' || s.id, q.term) > 0 OR
           EXISTS (SELECT 1 ${matchingItems})
         )` : ""}
         ORDER BY s.created_at DESC, s.id DESC LIMIT 500`,
      )
      .all(...(term ? [term] : []), start, end, ...dev.args, ...(method ? [method] : []))
      .map(({ matching_items, ...sale }) => matching_items
        ? { ...sale, matching_items: JSON.parse(matching_items) }
        : sale);
    if (listOnly) return { success: true, sales };
    const total = db
      .prepare(
        `SELECT COALESCE(SUM(total),0) as total FROM sales s WHERE s.created_at >= ? AND s.created_at < ? AND (s.status IS NULL OR s.status != 'cancelado')${dev.sql}`,
      )
      .get(start, end, ...dev.args).total;
    const count = db
      .prepare(
        `SELECT COUNT(*) as c FROM sales s WHERE s.created_at >= ? AND s.created_at < ? AND (s.status IS NULL OR s.status != 'cancelado')${dev.sql}`,
      )
      .get(start, end, ...dev.args).c;
    const byMethod = db
      .prepare(
        `SELECT s.payment_method, COUNT(*) as count, SUM(s.total) as total FROM sales s WHERE s.created_at >= ? AND s.created_at < ? AND (s.status IS NULL OR s.status != 'cancelado')${dev.sql} GROUP BY s.payment_method`,
      )
      .all(start, end, ...dev.args);
    return { success: true, sales, total, count, byMethod };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// Bloque 5 · catálogo de cajas para el filtro de reportes y cortes.
ipcMain.handle("list-sale-devices", async () => {
  try {
    const devices = db
      .prepare(
        `SELECT device_id, device_code, device_name, pending_sync, last_seen_at
         FROM paired_devices
         WHERE device_type = 'desktop_box' AND COALESCE(revoked, 0) = 0
         ORDER BY device_code, device_name`,
      )
      .all();
    const hasHost = !!db
      .prepare(
        "SELECT 1 FROM sales WHERE (device_id IS NULL OR device_id = ?) LIMIT 1",
      )
      .get(businessHostId());
    return { success: true, devices, hasHost, hostName: hostDeviceName() };
  } catch (error) {
    return { success: false, error: error.message, devices: [], hasHost: false };
  }
});

// Paleta de comandos (Ctrl+K): ventas cuyo folio contiene lo escrito.
ipcMain.handle("find-sales-by-folio", async (event, query) => {
  try {
    const q = String(query || "").trim().toUpperCase();
    if (q.length < 3) return [];
    return db
      .prepare(
        `SELECT s.id, s.folio, s.total, s.payment_method, s.status, s.created_at,
                c.name AS customer_name
         FROM sales s LEFT JOIN customers c ON c.id = s.customer_id
         WHERE UPPER(s.folio) LIKE ?
         ORDER BY s.id DESC LIMIT 5`,
      )
      .all(`%${q}%`);
  } catch (error) {
    return [];
  }
});

ipcMain.handle("get-sale-details", async (event, saleId) => {  try {
    // Con la caja donde se vendió y el cliente (fiado o con nivel).
    const sale = db
      .prepare(
        `SELECT s.*, pd.device_code, ${deviceNameSql("s")}, c.name AS customer_name
           FROM sales s
           LEFT JOIN paired_devices pd ON pd.device_id = s.device_id
           LEFT JOIN customers c ON c.id = s.customer_id
          WHERE s.id = ?`,
      )
      .get(saleId);
    // Cada producto con su foto y, si se devolvió, el motivo (va en la nota
    // del movimiento de devolución de esa venta).
    const items = db
      .prepare(
        `
      SELECT si.*, COALESCE(p.name, si.product_name) AS name, p.barcode, p.sale_unit AS sale_unit,
             p.image_path,
             (SELECT NULLIF(sm.notes, '') FROM stock_movements sm
               WHERE sm.product_id = si.product_id AND sm.type = 'devolution'
                 AND sm.reference LIKE '%venta #' || si.sale_id
               ORDER BY sm.id DESC LIMIT 1) AS return_reason
      FROM sale_items si
      LEFT JOIN products p ON si.product_id = p.id
      WHERE si.sale_id = ?
    `,
      )
      .all(saleId);
    return { success: true, sale, items };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle("get-sales-by-date", async (event, { date, deviceId } = {}) => {
  try {
    const { start, end } = toUTCDateRange(date);
    const today = mxToday();
    const dev = deviceWhere(deviceId, "s");
    const sales = db
      .prepare(
        `SELECT s.*, pd.device_code, ${deviceNameSql("s")},
          CASE WHEN cr.status = 'open' THEN 1 
               WHEN cr.status = 'closed' AND date(cr.closed_at, '-6 hours') >= date(?, '-1 day') THEN 1 
               ELSE 0 END as can_cancel
        FROM sales s 
        LEFT JOIN cash_register cr ON s.register_id = cr.id
        LEFT JOIN paired_devices pd ON pd.device_id = s.device_id
        WHERE s.created_at >= ? AND s.created_at < ?${dev.sql}
        ORDER BY s.created_at DESC`,
      )
      .all(today, start, end, ...dev.args);
    const total = db
      .prepare(
        `SELECT COALESCE(SUM(total),0) as total FROM sales s WHERE s.created_at >= ? AND s.created_at < ? AND (s.status IS NULL OR s.status != 'cancelado')${dev.sql}`,
      )
      .get(start, end, ...dev.args).total;
    const count = sales.filter((s) => s.status !== "cancelado").length;
    const byMethod = db
      .prepare(
        `SELECT s.payment_method, COUNT(*) as count, SUM(s.total) as total FROM sales s WHERE s.created_at >= ? AND s.created_at < ? AND (s.status IS NULL OR s.status != 'cancelado')${dev.sql} GROUP BY s.payment_method`,
      )
      .all(start, end, ...dev.args);
    return { success: true, sales, total, count, byMethod };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle(
  "get-expenses-by-range",
  async (event, { startDate, endDate, deviceId } = {}) => {
    try {
      const { start } = toUTCDateRange(startDate);
      const { end } = toUTCDateRange(endDate);
      // Bloque 5 · el gasto pertenece a la caja que abrió el turno.
      const dev = deviceWhere(deviceId, "cr");
      const expenses = db
        .prepare(
          `
      SELECT e.*, cr.name as register_name, opener.name AS register_opener_name
      FROM cash_register_expenses e
      LEFT JOIN cash_register cr ON e.register_id = cr.id
      LEFT JOIN cashiers opener ON cr.opened_by = opener.id
      WHERE e.created_at >= ? AND e.created_at < ?${dev.sql}
        AND (e.kind IS NULL OR e.kind != 'in')
      ORDER BY e.created_at DESC
    `,
        )
        .all(start, end, ...dev.args);
      const activeExpenses = expenses.filter((e) => e.status !== "cancelado");
      const totalExpenses = activeExpenses.reduce(
        (sum, e) => sum + e.amount,
        0,
      );
      return {
        success: true,
        expenses,
        totalExpenses,
        count: activeExpenses.length,
      };
    } catch (error) {
      return { success: false, error: error.message };
    }
  },
);

ipcMain.handle("get-expenses-by-date", async (event, { date, deviceId } = {}) => {
  try {
    const { start, end } = toUTCDateRange(date);
    const dev = deviceWhere(deviceId, "cr");
    const expenses = db
      .prepare(
        `
      SELECT e.*, cr.name as register_name, opener.name AS register_opener_name
      FROM cash_register_expenses e
      LEFT JOIN cash_register cr ON e.register_id = cr.id
      LEFT JOIN cashiers opener ON cr.opened_by = opener.id
      WHERE e.created_at >= ? AND e.created_at < ?${dev.sql}
        AND (e.kind IS NULL OR e.kind != 'in')
      ORDER BY e.created_at DESC
    `,
      )
      .all(start, end, ...dev.args);
    const activeExpenses = expenses.filter((e) => e.status !== "cancelado");
    const totalExpenses = activeExpenses.reduce((sum, e) => sum + e.amount, 0);
    return {
      success: true,
      expenses,
      totalExpenses,
      count: activeExpenses.length,
    };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// ─── SETTINGS ───────────────────────────────────────────────

ipcMain.handle("get-setting", async (event, key) => {
  try {
    const setting = db
      .prepare("SELECT value FROM settings WHERE key = ?")
      .get(key);
    return setting ? setting.value : null;
  } catch (error) {
    return null;
  }
});

ipcMain.handle("save-setting", async (event, key, value, cashierId) => {
  try {
    // 3g/E · el rol NO se cambia por aquí: sólo el asistente de vinculación
    // (box-save-settings → clientLink.saveSettings) puede poner la caja en
    // modo cliente o devolverla a Host.
    if (key === "device_role") {
      return {
        success: false,
        error: "El rol del dispositivo sólo se cambia desde el asistente de vinculación.",
      };
    }
    if (key === "inventory_cash_payment" || key === "inventory_daily_products") {
      const caller = db.prepare(
        "SELECT role FROM cashiers WHERE id = ? AND is_active = 1",
      ).get(rpcContext.currentCashierId() ?? cashierId ?? null);
      if (caller?.role !== "admin") {
        return { success: false, error: "Este ajuste requiere un administrador." };
      }
      if (key === "inventory_cash_payment" && value !== "true" && value !== "false") {
        return { success: false, error: "Valor de inventario inválido." };
      }
      if (key === "inventory_daily_products") {
        const ids = JSON.parse(value);
        if (!Array.isArray(ids) || !ids.every((id) => Number.isSafeInteger(id) && id > 0)) {
          return { success: false, error: "Lista de productos de compra diaria inválida." };
        }
        value = JSON.stringify([...new Set(ids)]);
      }
    }
    // Frontera de validación: la config de impresión se sanitiza aquí —
    // el nombre viaja al spooler de Windows y el ancho alimenta el CSS
    // del ticket y el pageSize del trabajo de impresión.
    if (key === "printer_name") {
      const name = String(value ?? "");
      if (name.length > 128 || /[\r\n\0]/.test(name)) {
        return { success: false, error: "Nombre de impresora inválido." };
      }
    }
    if (key === "paper_width_mm" && ![48, 58, 80].includes(Number(value))) {
      return {
        success: false,
        error: "Ancho de papel no soportado (48, 58 u 80 mm).",
      };
    }
    if (key === "print_mode" && !["auto", "escpos", "driver"].includes(value)) {
      return { success: false, error: "Modo de impresión no soportado." };
    }
    if (
      key === "escpos_dots_width" &&
      !["", "384", "512", "576"].includes(String(value ?? ""))
    ) {
      return { success: false, error: "Ancho en puntos no soportado." };
    }
    db.prepare(
      "INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)",
    ).run(key, value);
    // Las pantallas abiertas (terminal, encabezado) releen sus ajustes.
    emitDbChanged(["settings"], {});
    return { success: true };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle("get-all-settings", async () => {
  try {
    const rows = db.prepare("SELECT key, value FROM settings").all();
    const result = {};
    for (const row of rows) result[row.key] = row.value;
    return result;
  } catch (error) {
    return {};
  }
});

// ─── ACTIVACIÓN DE LA APP MÓVIL ─────────────────────────────

const getActivationStatus = () => {
  const enabled = activation.isEnabled(db);
  const ends = activation.graceEndsAt(db);
  const graceEndsMs = ends ? new Date(ends).getTime() : null;
  // Revocado no se borra (sus ventas siguen nombrando al dispositivo), pero sale
  // de la lista; si vuelve con el código reaparece como pendiente.
  const devices = activation.listDevices(db).filter((d) => d.revoked !== 1).map((d) => ({
    deviceId: d.device_id,
    deviceName: d.device_name || "Dispositivo móvil",
    deviceType: d.device_type || "mobile",
    deviceCode: d.device_code || null,
    protocolVersion: d.protocol_version || null,
    approved: d.approved === 1,
    pendingSync: Number(d.pending_sync) || 0,
    cashierName: d.cashier_name || null,
    activatedAt: d.activated_at,
    lastSeenAt: d.last_seen_at,
    state:
      d.approved !== 1
        ? "pending"
        : d.last_seen_at &&
            Date.now() - new Date(String(d.last_seen_at).replace(" ", "T") + "Z").getTime() <
              24 * 60 * 60 * 1000
          ? "online"
          : "offline",
  }));
  return {
    enabled,
    code: activation.getActivationCode(db),
    graceEndsAt: ends,
    graceActive: enabled && graceEndsMs !== null && Date.now() < graceEndsMs,
    graceDaysLeft:
      enabled && graceEndsMs !== null ? Math.max(1, Math.ceil((graceEndsMs - Date.now()) / 86400000)) : 0,
    devices,
    host: { deviceId: hostDeviceId, deviceName: hostDeviceName() },
  };
};

ipcMain.handle("get-activation-status", async () => getActivationStatus());

ipcMain.handle("set-activation-enabled", async (event, enabled) => {
  try {
    if (enabled) activation.ensureGraceEnd(db);
    activation.setSetting(db, "activation_enabled", enabled ? "1" : "0");
    return { success: true, status: getActivationStatus() };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle("set-activation-grace", async (event, mode) => {
  try {
    const target =
      mode === "reset"
        ? new Date(Date.now() + activation.GRACE_DAYS * 86400000).toISOString()
        : new Date(Date.now() - 60 * 1000).toISOString();
    activation.setGraceEnd(db, target);
    return { success: true, status: getActivationStatus() };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle("revoke-device", async (event, deviceId) => {
  const out = activation.revokeDevice(db, deviceId);
  // El flujo de eventos sólo se autentica al conectar: se corta aquí.
  apiServer.closeDeviceStreams(deviceId);
  return out;
});

// Bloque 5 · administración de cajas: renombrar sin re-emparejar.
ipcMain.handle("rename-device", async (event, { deviceId, name } = {}) => {
  try {
    const id = String(deviceId || "").trim();
    const nextName = String(name || "").trim();
    if (!id) return { success: false, error: "Dispositivo inválido" };
    if (!nextName) return { success: false, error: "El nombre no puede estar vacío" };
    if (nextName.length > 80)
      return { success: false, error: "El nombre es demasiado largo" };
    // Esta PC no está en paired_devices: su nombre vive en settings.
    if (id === hostDeviceId) {
      setHostDeviceName(nextName);
      return { success: true, status: getActivationStatus() };
    }
    const info = db
      .prepare("UPDATE paired_devices SET device_name = ? WHERE device_id = ?")
      .run(nextName, id);
    return { success: info.changes > 0, status: getActivationStatus() };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// Una caja pide emparejarse: el Host tiene que enterarse aunque esté en otra
// pantalla o minimizado. La lista de pendientes sale de get-server-status; esto
// sólo añade el aviso del sistema y deja rastro de lo que falló.
// Sin aviso, un código equivocado no dejaba rastro: no se crea solicitud y en el
// Host parecía que la caja nunca había llegado. Dura lo que tarda en reintentarse.
const PAIR_FAILURE_TTL_MS = 10 * 60 * 1000;
const PAIR_FAILURE_NOTICE_MS = 60 * 1000;
let lastPairFailure = null;
let lastPairNoticeAt = 0;
function handlePairEvent({ type, deviceName, deviceCode, reason } = {}) {
  const name = String(deviceName || "Caja nueva").slice(0, 80);
  const failed = type === "invalid_code" || type === "error";
  lastPairFailure = failed ? { deviceName: name, type, reason: reason || null, at: Date.now() } : null;
  emitDbChanged(["paired_devices"], {});
  appendErrorLog(
    `[${new Date().toISOString()}] pair/${type} ${name}${deviceCode ? ` (${deviceCode})` : ""}${reason ? `: ${reason}` : ""}\n---\n`,
  );
  // Cualquiera en la red puede probar códigos: los fallos avisan una vez por minuto.
  if (failed) {
    if (Date.now() - lastPairNoticeAt < PAIR_FAILURE_NOTICE_MS) return;
    lastPairNoticeAt = Date.now();
  }
  try {
    if (!Notification.isSupported()) return;
    const note = new Notification({
      title:
        type === "pending"
          ? "Caja esperando aprobación"
          : type === "invalid_code"
            ? "Código de activación incorrecto"
            : "Falló el emparejamiento de una caja",
      body:
        type === "pending"
          ? `${name}${deviceCode ? ` · Caja ${deviceCode}` : ""}. Apruébala en Configuración → Dispositivos.`
          : type === "invalid_code"
            ? `${name} intentó vincularse. Revisa el código en Configuración → Dispositivos.`
            : `${name} no se pudo registrar. Revisa el log del Host.`,
    });
    note.on("click", () => {
      if (!mainWin || mainWin.isDestroyed()) return;
      if (mainWin.isMinimized()) mainWin.restore();
      mainWin.show();
      mainWin.focus();
    });
    note.show();
  } catch (err) {}
}

// Entrega 2b: aprobar/rechazar un dispositivo pendiente (p.ej. una caja
// desktop_box auto-declarada). Aprobar asigna el set de scopes de su tipo.
ipcMain.handle("approve-device", async (event, deviceId) => {
  try {
    const res = activation.approveDevice(db, deviceId);
    if (!res.success) return res;
    emitDbChanged(["paired_devices"], {});
    return { success: true, scopes: res.scopes, status: getActivationStatus() };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle("reject-device", async (event, deviceId) => {
  try {
    const res = activation.rejectDevice(db, deviceId);
    if (!res.success) return res;
    emitDbChanged(["paired_devices"], {});
    return { success: true, status: getActivationStatus() };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle("rotate-activation-code", async () => {
  try {
    activation.rotateCode(db);
    return { success: true, status: getActivationStatus() };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// ─── VÍNCULO CAJA ↔ HOST (Entrega 3c) ─────────────────────────────
// El asistente del renderer aún no está conectado: estos canales exponen
// la lógica de client-link.js y están clasificados en ipc-scopes.js.
// El Host cambió de IP: todo lee la dirección guardada, así que basta con avisar.
const onHostMoved = ({ host_url: url }) => {
  appendErrorLog(`[${new Date().toISOString()}] host/movido ${url}\n---\n`);
  boxRpc.noteHostMoved(db);
};

// Búsqueda manual desde Configuración, con o sin IP escrita.
ipcMain.handle("box-find-host", async (event, { address } = {}) => {
  const opts = {};
  if (address) {
    const parsed = clientLink.parseHostAddress(address);
    if (!parsed) return { success: false, code: "BAD_ADDRESS", error: "Escribe una IP válida, por ejemplo 192.168.1.20" };
    opts.manualIps = [parsed.ip];
    opts.manualPort = parsed.port;
  }
  const res = await clientLink.relocateHost(db, opts);
  if (res.success && res.moved) onHostMoved(res);
  return res;
});

ipcMain.handle("box-discover-hosts", async (event, opts) =>
  clientLink.discoverHosts(opts || {}),
);

ipcMain.handle("box-pair", async (event, { hostUrl, code, deviceName } = {}) => {
  const badFormat = clientLink.checkCodeFormat(code);
  if (badFormat) return badFormat;
  const out = await clientLink.pairAsBox(db, { hostUrl, code, deviceName });
  refreshHostIdentity();
  return out;
});

ipcMain.handle("box-wait-approval", async (event, opts) =>
  clientLink.waitForApproval(db, opts || {}),
);

ipcMain.handle("box-link-status", async (event, opts) =>
  clientLink.linkStatus(db, opts || {}),
);

ipcMain.handle("box-get-settings", async () => clientLink.getSettings(db));

// Esta PC ya no será caja: se reinicia para arrancar como cualquier instalación
// nueva (servidor, descubrimiento, siembra) y mostrar el asistente inicial.
ipcMain.handle("box-cancel-setup", async () => {
  const out = clientLink.cancelBoxSetup(db);
  if (!out.success) return out;
  try {
    replicaEngine.resetSync(db);
  } catch (err) {}
  setTimeout(() => {
    app.relaunch();
    app.exit(0);
  }, 150);
  return out;
});

ipcMain.handle("box-save-settings", async (event, patch) => {
  // Bloque 4/A · una instalación Host con operación real NO puede convertirse
  // en caja por accidente al actualizar. Solo una PC nueva (sin ventas ni
  // cortes) puede adoptar el rol cliente.
  if (patch && patch.device_role === ipcScopes.ROLES.CLIENT) {
    const hasSales = db.prepare("SELECT COUNT(*) AS c FROM sales").get().c;
    const hasRegisters = db.prepare("SELECT COUNT(*) AS c FROM cash_register").get().c;
    if (deviceRole === ipcScopes.ROLES.HOST && (hasSales > 0 || hasRegisters > 0)) {
      return {
        success: false,
        code: "HOST_HAS_DATA",
        error:
          "Esta instalación ya tiene ventas o cortes y es el Host del negocio. No puede convertirse en caja. Usa otra PC para una caja adicional.",
      };
    }
  }
  const out = clientLink.saveSettings(db, patch || {});
  // Conversión en caliente a caja: esta PC deja de ser Host YA — servidor
  // local y anuncio UDP apagados — y el guard IPC aplica el rol cliente de
  // inmediato (así ninguna otra caja la descubre como Host).
  if (patch && patch.device_role === ipcScopes.ROLES.CLIENT) {
    deviceRole = ipcScopes.ROLES.CLIENT;
    try {
      apiServer.stopServer();
    } catch (err) {}
    try {
      discovery.stopDiscovery();
    } catch (err) {}
    startOfflineQueueSync();
  }
  return out;
});

// ─── MEDICIÓN CAJA → HOST (paso 4) ──────────────────────────────────────────
// Cada petición de la caja al Host queda en logs/rpc-timing.log, una línea
// JSON con canal, total, tiempo del Host y red. Sirve para saber si lo lento
// es la red o el Host antes de mover datos a la caja. Rota a los 2 MB.
const rpcTimingPath = path.join(logDir, "rpc-timing.log");
boxRpc.setTimingSink((entry) => {
  try {
    if (fs.existsSync(rpcTimingPath) && fs.statSync(rpcTimingPath).size > 2 * 1024 * 1024) {
      const old = path.join(logDir, "rpc-timing.old.log");
      if (fs.existsSync(old)) fs.unlinkSync(old);
      fs.renameSync(rpcTimingPath, old);
    }
    fs.appendFileSync(rpcTimingPath, `${JSON.stringify(entry)}\n`);
  } catch (e) {}
});
ipcMain.handle("rpc-timing-stats", async () => ({
  path: rpcTimingPath,
  channels: boxRpc.timingSummary(),
}));

// Paso 2 · la cola de operaciones avisa a las pantallas (stock y movimientos).
boxRpc.setOpsChangedHook((tables) => emitDbChanged(tables, {}));
ipcMain.handle("pending-ops-list", async () => boxRpc.opsList(db, ["pending", "syncing", "needs_auth", "conflict"]));
ipcMain.handle("pending-ops-cancel", async (event, id) => boxRpc.opsCancel(db, Number(id)));
ipcMain.handle("pending-ops-sync-now", async () => boxRpc.syncOps(db));

// ─── COLA OFFLINE (Bloque 4) ────────────────────────────────────────────────
// Estos canales son del aparato (SYSTEM): listan/cancelan/sincronizan la cola
// local. La venta en sí viaja al Host cuando hay red.
ipcMain.handle("pending-sales-summary", async () => boxRpc.pendingSummary(db));
ipcMain.handle("pending-sales-list", async (event, statuses) =>
  boxRpc.pendingList(db, Array.isArray(statuses) ? statuses : null),
);
ipcMain.handle("pending-sales-cancel", async (event, id) => boxRpc.pendingCancel(db, Number(id)));
ipcMain.handle("pending-sales-retry", async () => boxRpc.pendingRetry(db));
ipcMain.handle("pending-sales-sync-now", async () => boxRpc.syncPending(db));

let offlineQueueTimer = null;
function startOfflineQueueSync() {
  if (deviceRole !== ipcScopes.ROLES.CLIENT) return;
  if (offlineQueueTimer) return;
  // Reintento sin límite (decisión del dueño): cada 15 s mientras haya cola.
  offlineQueueTimer = setInterval(() => {
    try {
      const pending = boxRpc.pendingSummary(db);
      if (pending.count > 0) boxRpc.syncPending(db).catch(() => {});
      // Paso 2 · y la cola de operaciones (stock), con el mismo ritmo.
      if (boxRpc.opsSummary(db).count > 0) boxRpc.syncOps(db).catch(() => {});
    } catch (err) {}
  }, 15000);
  offlineQueueTimer.unref?.();
}


// ─── RÉPLICA EN LA CAJA (Entrega 3d) ───────────────────────
// El motor escribe en las MISMAS tablas que el Host, por una ruta interna:
// ningún canal IPC escribe en ellas.

// 3d · coalescencia de 'db-changed': agrupa tablas/ids durante ~150 ms para no
// inundar al renderer con un evento por fila (una venta toca varias tablas).
const dbChangedPending = { tables: new Set(), ids: {} };
let dbChangedTimer = null;
const emitDbChanged = (tables = [], ids = {}) => {
  if (tables.includes("settings")) refreshHostIdentity();
  for (const t of tables) dbChangedPending.tables.add(t);
  for (const [t, list] of Object.entries(ids)) {
    const acc = (dbChangedPending.ids[t] = dbChangedPending.ids[t] || new Set());
    for (const id of list || []) acc.add(String(id));
  }
  if (dbChangedTimer) return;
  dbChangedTimer = setTimeout(() => {
    dbChangedTimer = null;
    if (!mainWin || mainWin.isDestroyed()) return;
    const payload = {
      tables: [...dbChangedPending.tables],
      ids: Object.fromEntries(
        Object.entries(dbChangedPending.ids).map(([t, s]) => [t, [...s]]),
      ),
      at: Date.now(),
    };
    dbChangedPending.tables.clear();
    dbChangedPending.ids = {};
    mainWin.webContents.send("db-changed", payload);
  }, 150);
};

// Taecel · el Host es el único que consulta StatusTXN. La caja sólo lee el
// ledger por RPC. El poller respeta 5 s y se detiene a los 60 s (ver
// service-transactions.applyStatus).
if (!isBoxDevice()) {
  try {
    serviceTx.recoverAmbiguous();
    serviceTx.startPoller();
  } catch (err) {
    appendErrorLog(
      `[${new Date().toISOString()}] taecel/poller-start\n${
        err && err.stack ? err.stack : String(err)
      }\n---\n`,
    );
  }
}

// 3f · arranque del bucle de réplica en vivo. Idempotente: si ya corre para
// esta BD no abre una segunda conexión compitiendo por el mismo cursor. Sólo
// arranca con la réplica ya aplicada; antes no hay delta que aplicar y el
// snapshot manda.
let stopHostWatcher = null;
const startLiveReplica = () => {
  if (!replicaEngine.state(db).sync_completed) return false;
  if (!stopHostWatcher) {
    stopHostWatcher = hostWatcher.startHostWatcher({
      isHostOk: () => replicaLive.hostOkInfo(db).reachable,
      relocate: () => clientLink.relocateHost(db),
      onMoved: onHostMoved,
    });
  }
  replicaLive.startLiveSync({
    db,
    // Paso 2 · la réplica pisa productos con la fila del Host: lo que la cola
    // aún no subió se vuelve a aplicar encima antes de avisar a las pantallas.
    onChanged: (tables, ids, meta) => {
      // Productos creados o editados aquí que aún no suben (fila y promos por
      // cantidad): primero, porque una venta reescrita puede usarlos.
      if (tables.includes("products")) {
        try {
          boxRpc.reapplyPendingRows(db, "products");
        } catch (err) {}
      }
      if (tables.includes("products") || tables.includes("product_prices")) {
        try {
          boxRpc.reapplyPendingPrices(db);
        } catch (err) {}
      }
      // Ventas hechas aquí que el Host aún no confirma: un resync vació la
      // tabla y se vuelven a escribir (eso ya descuenta su stock); en un
      // cambio normal se quitan las que el Host ya sustituyó y su stock se
      // descuenta otra vez sobre el que trajo la réplica.
      try {
        if (meta && meta.resync) {
          boxRpc.rematerializeSales(db, (m) => console.warn(m));
        } else {
          if (tables.includes("sales") || tables.includes("sale_items")) boxRpc.dropOrphanSaleItems(db);
          if (tables.includes("products") && ids && ids.products) {
            // Un producto creado aquí ya llegó con el id del Host: sus partidas
            // pendientes pasan a ese id antes de volver a descontar.
            const moved = boxRpc.relinkSaleProducts(db);
            boxRpc.reapplyPendingSales(db, [...ids.products, ...moved]);
          }
        }
      } catch (err) {
        console.warn("[sales-local]", err && err.message);
      }
      if (tables.includes("products")) {
        try {
          boxRpc.reapplyPendingOps(db, meta && meta.resync ? null : ids && ids.products);
        } catch (err) {}
      }
      // Lo mismo con clientes, categorías y proveedores creados o editados en
      // la caja que aún no suben.
      for (const table of [
        "customers", "categories", "suppliers", "cash_register_expenses", "group_promos", "bundles",
        // Ventas propias canceladas aquí que aún no suben.
        "sales", "sale_items",
      ]) {
        if (!tables.includes(table)) continue;
        try {
          boxRpc.reapplyPendingRows(db, table);
        } catch (err) {}
      }
      // Productos de paquetes puestos aquí que aún no suben (tras las filas: el
      // paquete provisional tiene que existir).
      if (["bundles", "bundle_items", "products"].some((t) => tables.includes(t))) {
        try {
          boxRpc.reapplyPendingBundleItems(db);
        } catch (err) {}
      }
      // Precios especiales por nivel y por cliente puestos aquí que aún no
      // suben (también si cambió el id de un cliente o producto creado aquí).
      if (["customer_prices", "tier_prices", "customers", "products"].some((t) => tables.includes(t))) {
        try {
          boxRpc.reapplyPendingPairs(db);
        } catch (err) {}
      }
      // Totales de la caja: lo retirado o entrado aquí sin subir se vuelve a
      // sumar sobre la fila que trajo el Host.
      if (tables.includes("cash_register")) {
        try {
          // Sin resync, sólo las filas que la réplica reescribió (las demás ya
          // lo tienen sumado): nunca "todas".
          boxRpc.reapplyPendingAdds(db, "cash_register", meta && meta.resync ? null : (ids && ids.cash_register) || []);
        } catch (err) {}
      }
      emitDbChanged(tables, ids);
    },
    // Tras un resync entero cambiaron TODAS las tablas: se avisa de todas
    // (incluidos los ajustes, que no están en el orden de swap).
    onResync: () => emitDbChanged([...replicaEngine.SWAP_ORDER, "settings"], {}),
    // Aviso visible de sincronización (inicio, avance y fin) para la caja.
    onSync: (payload) => {
      if (mainWin && !mainWin.isDestroyed()) {
        mainWin.webContents.send("replica-sync", payload);
      }
      // Al conectar o reconectar sube lo que quedó en cola.
      if (payload && payload.phase === "done") boxRpc.syncOps(db).catch(() => {});
    },
  });
  return true;
};

ipcMain.handle("replica-status", async () => replicaEngine.state(db));

ipcMain.handle("replica-sync-now", async (event, opts) => {
  const st = replicaEngine.state(db);
  if (!st.sync_completed) {
    // Descarga inicial: staging + swap atómico. `db-changed` se emite al final.
    // B7 · el progreso se manda como EVENTO: `onProgress` es una función de
    // main y por IPC sólo pasan datos. Canal nuevo, por eso se declara aquí y
    // se regenera el allowlist de preload.
    const onProgress = (payload) => {
      if (mainWin && !mainWin.isDestroyed()) {
        mainWin.webContents.send("replica-progress", payload);
      }
    };
    // Cada tropiezo queda en el log del equipo con su motivo real.
    const onRetry = (info) =>
      appendErrorLog(
        `[${new Date().toISOString()}] replica/snapshot reintento ${info.attempt} · ${info.table} · ${info.code}: ${info.error}\n---\n`,
      );
    const result = await replicaEngine.downloadSnapshot(db, {
      ...(opts || {}),
      onProgress,
      onRetry,
    });
    if (result && !result.success && result.code !== "NOT_APPROVED") {
      appendErrorLog(
        `[${new Date().toISOString()}] replica/snapshot falló · ${result.table || "-"} · ${result.code}: ${result.error}\n---\n`,
      );
    }
    if (result && result.success) {
      emitDbChanged(result.tables || [], {});
      // De aquí en adelante la caja sigue sola: los deltas ya no pide nada.
      startLiveReplica();
      // Y si quedaron ventas de una caída anterior, se suben ahora.
      boxRpc.syncPending(db).catch(() => {});
    }
    return result;
  }
  return { success: false, code: "ALREADY_SYNCED", error: "La réplica ya está al día" };
});

ipcMain.handle("replica-reset", async () => replicaEngine.resetSync(db));

ipcMain.handle("get-server-status", () => {
  const api = apiServer.getStatus();
  const out = { running: api.running, port: api.port || 3456, role: deviceRole };
  // Cajas que esperan aprobación: el banner del Host las lista.
  if (deviceRole !== ipcScopes.ROLES.CLIENT) {
    try {
      out.pendingDevices = activation
        .listDevices(db)
        .filter((d) => d.approved !== 1 && d.revoked !== 1)
        .map((d) => ({
          deviceId: d.device_id,
          deviceName: d.device_name || "Caja nueva",
          deviceCode: d.device_code || null,
        }));
    } catch (err) {
      out.pendingDevices = [];
    }
    if (lastPairFailure && Date.now() - lastPairFailure.at < PAIR_FAILURE_TTL_MS) {
      out.pairFailure = lastPairFailure;
    }
  }
  // 3g/F · en la caja el estado que importa es el Host al que sirve: el
  // encabezado lo enseña como "conectado/desconectado" en vez del servidor local.
  if (deviceRole === ipcScopes.ROLES.CLIENT) {
    out.host = replicaLive.hostOkInfo(db);
    // Bloque 5 · aviso de versión menor distinta (nunca bloquea).
    out.protocolWarning =
      activation.getSetting(db, "protocol_warning") || "";
    // Bloque 4/D · ventas pendientes y antigüedad de la réplica.
    try {
      out.pending = boxRpc.pendingSummary(db);
    } catch (err) {
      out.pending = { count: 0 };
    }
    // Paso 2 · operaciones de inventario en cola.
    try {
      out.pendingOps = boxRpc.opsSummary(db);
    } catch (err) {
      out.pendingOps = { count: 0 };
    }
    const st = replicaEngine.state(db);
    const syncedAt = Number(st.synced_at || 0) || null;
    // Fase 4 · la antigüedad se mide desde el último delta confirmado, no
    // desde el snapshot: una caja al día no debe mostrar "datos de hace 4 h".
    const freshAt = Number(st.fresh_at || 0) || syncedAt;
    out.replica = {
      synced_at: syncedAt,
      fresh_at: freshAt,
      stale_ms: freshAt ? Date.now() - freshAt : null,
      state: st.state,
      sync_completed: !!st.sync_completed,
    };
  }
  return out;
});

// ─── CASHIERS ────────────────────────────────────────────────

ipcMain.handle("get-cashiers", async () => {
  try {
    return db
      .prepare("SELECT id, name, role, is_active FROM cashiers ORDER BY name")
      .all();
  } catch (error) {
    // No se traga el error en silencio: una lista vacía por fallo de lectura
    // es indistinguible de "no hay cajeros" y parece que no conectó.
    console.error("[get-cashiers]", error && error.message);
    return [];
  }
});

// Cajeros con su día: la caja que tienen abierta (nombre y hora), la hora en
// que cerraron hoy y lo vendido hoy en sus cajas. Lectura local también en la
// caja (réplica). "Hoy" es la fecha de México.
//   register_online: true = esa caja está conectada (el Host la ve en su flujo,
//   o es este mismo equipo); false = abierta pero desconectada; null = no se
//   sabe (una caja no ve la conexión de las demás).
//   register_code: la letra de la caja si hay varias con el mismo nombre.
ipcMain.handle("get-cashiers-overview", async () => {
  try {
    const today = new Date().toLocaleDateString("en-CA", { timeZone: "America/Mexico_City" });
    const self = isBoxDevice()
      ? String(activation.getSetting(db, "box_device_id") || "")
      : businessHostId();
    const online = isBoxDevice() ? null : new Set(apiServer.connectedDevices());
    const rows = db
      .prepare(
        `SELECT c.id, c.name, c.role, c.is_active,
                r.id AS register_id, r.opened_at AS register_opened_at,
                CASE WHEN r.id IS NULL THEN NULL ELSE ${deviceNameSql("r").replace(" AS device_name", "")} END AS register_device,
                r.device_id AS register_device_id,
                CASE WHEN (SELECT COUNT(*) FROM paired_devices d2 WHERE d2.device_name = pd.device_name) > 1
                     THEN pd.device_code END AS register_code,
                (SELECT MAX(x.closed_at) FROM cash_register x
                  WHERE COALESCE(x.cashier_id, x.opened_by) = c.id AND x.status = 'closed'
                    AND date(x.closed_at, '-6 hours') = @today) AS closed_today_at,
                (SELECT COUNT(*) FROM sales s JOIN cash_register x ON x.id = s.register_id
                  WHERE COALESCE(x.cashier_id, x.opened_by) = c.id AND COALESCE(s.status, '') != 'cancelado'
                    AND date(s.created_at, '-6 hours') = @today) AS today_count,
                (SELECT COALESCE(SUM(s.total), 0) FROM sales s JOIN cash_register x ON x.id = s.register_id
                  WHERE COALESCE(x.cashier_id, x.opened_by) = c.id AND COALESCE(s.status, '') != 'cancelado'
                    AND date(s.created_at, '-6 hours') = @today) AS today_total
           FROM cashiers c
           LEFT JOIN cash_register r ON r.id = (
             SELECT y.id FROM cash_register y
              WHERE y.status = 'open' AND COALESCE(y.cashier_id, y.opened_by) = c.id
              ORDER BY y.id DESC LIMIT 1)
           LEFT JOIN paired_devices pd ON pd.device_id = r.device_id
          ORDER BY c.name`,
      )
      .all({ today });
    return rows.map(({ register_device_id: dev, ...r }) => ({
      ...r,
      register_online: !r.register_id
        ? null
        : !dev || dev === self || dev === businessHostId()
          ? true
          : online
            ? online.has(dev)
            : null,
    }));
  } catch (error) {
    console.error("[get-cashiers-overview]", error && error.message);
    return { success: false, error: error.message };
  }
});

// PIN nuevo o cambiado: mínimo 4 dígitos. Los de 3 que ya existían no se
// tocan y siguen sirviendo para entrar.
const PIN_NEW_MIN = 4;
const newPinError = (pin) =>
  pin && !new RegExp(`^\\d{${PIN_NEW_MIN},6}$`).test(String(pin))
    ? { success: false, code: "PIN_TOO_SHORT", error: `El PIN debe tener de ${PIN_NEW_MIN} a 6 dígitos` }
    : null;

ipcMain.handle("add-cashier", async (event, cashier) => {
  try {
    const bad = newPinError(cashier && cashier.pin);
    if (bad) return bad;
    const { salt, hash } = hashPin(cashier.pin || "0000");
    const info = db
      .prepare(
        "INSERT INTO cashiers (name, pin, pin_hash, pin_salt, role, is_active) VALUES (?, '', ?, ?, ?, ?)",
      )
      .run(cashier.name, hash, salt, cashier.role || "cashier", 1);
    return { success: true, id: info.lastInsertRowid };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle("update-cashier", async (event, id, cashier) => {
  try {
    const bad = newPinError(cashier && cashier.pin);
    if (bad) return bad;
    if (cashier.pin) {
      const { salt, hash } = hashPin(cashier.pin);
      db.prepare(
        "UPDATE cashiers SET name=?, pin='', pin_hash=?, pin_salt=?, role=?, is_active=? WHERE id=?",
      ).run(
        cashier.name,
        hash,
        salt,
        cashier.role || "cashier",
        cashier.is_active,
        id,
      );
    } else {
      db.prepare(
        "UPDATE cashiers SET name=?, role=?, is_active=? WHERE id=?",
      ).run(cashier.name, cashier.role || "cashier", cashier.is_active, id);
    }
    return { success: true };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle("verify-cashier-pin", async (event, id, pin) => {
  try {
    const cashier = db
      .prepare("SELECT id, name, pin, pin_hash, pin_salt, role FROM cashiers WHERE id = ?")
      .get(id);
    if (!cashier) return { success: false, error: "Cajero no encontrado" };
    const ok = cashier.pin_hash && cashier.pin_salt
      ? verifyPin(pin, cashier.pin_salt, cashier.pin_hash)
      : cashier.pin === pin;
    if (!ok) return { success: false, error: "PIN incorrecto" };
    return {
      success: true,
      cashier: { id: cashier.id, name: cashier.name, role: cashier.role },
    };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// Confirmación de un administrador para que otro usuario haga algo puntual. A
// diferencia de verify-cashier-pin, no inicia sesión: en una caja aquél cambiaría
// la sesión a la del administrador. Se resuelve local con los NIP replicados.
const ADMIN_PIN_MAX_FAILS = 5;
const ADMIN_PIN_LOCK_MS = 60 * 1000;
let adminPinFails = 0;
let adminPinLockedUntil = 0;
ipcMain.handle("verify-admin-pin", async (event, pin) => {
  try {
    if (Date.now() < adminPinLockedUntil) {
      return { success: false, error: "Demasiados intentos. Espera un minuto." };
    }
    const admins = db
      .prepare("SELECT id, name, pin, pin_hash, pin_salt FROM cashiers WHERE role = 'admin' AND COALESCE(is_active, 1) = 1")
      .all();
    const admin = admins.find((a) =>
      a.pin_hash && a.pin_salt ? verifyPin(String(pin), a.pin_salt, a.pin_hash) : a.pin && a.pin === String(pin),
    );
    if (!admin) {
      adminPinFails += 1;
      if (adminPinFails >= ADMIN_PIN_MAX_FAILS) {
        adminPinFails = 0;
        adminPinLockedUntil = Date.now() + ADMIN_PIN_LOCK_MS;
      }
      return { success: false, error: "NIP incorrecto" };
    }
    adminPinFails = 0;
    return { success: true, admin: { id: admin.id, name: admin.name } };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle("delete-cashier", async (event, id) => {
  try {
    db.prepare("DELETE FROM cashiers WHERE id = ?").run(id);
    return { success: true };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle("is-first-time", async () => {
  try {
    const setting = db
      .prepare("SELECT value FROM settings WHERE key = ?")
      .get("store_name");
    const done = db
      .prepare("SELECT value FROM settings WHERE key = ?")
      .get("setup_completed");
    // Si la configuración ya terminó, el asistente no vuelve a aparecer,
    // y un error de BD NUNCA lo reabre: mejor el login con su error.
    if (done && done.value === "true") return false;
    return !setting;
  } catch (error) {
    return false;
  }
});

// ─── CASH REGISTER ──────────────────────────────────────────

// Retiro (gasto) y entrada de dinero: reglas en cash-core.js, las mismas que
// aplica una caja en su copia. Desde una caja llegan con su `uid` (reenviar
// no duplica) y la caja abierta cuando se hicieron.
ipcMain.handle("register-cash-expense", async (event, data = {}) => {
  try {
    const r = cashCore.add(db, "out", data || {}, callerDeviceId());
    if (!r.success) return r;
    emitDbChanged(["cash_register", "cash_register_expenses"], {});
    return { success: true, expenses: r.total, id: r.id };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// Entrada de dinero a la caja abierta (cambio extra, préstamo del dueño…).
// Suma al efectivo esperado del corte; no es venta ni cuenta como gasto.
ipcMain.handle("register-cash-income", async (event, data = {}) => {
  try {
    const r = cashCore.add(db, "in", data || {}, callerDeviceId());
    if (!r.success) return r;
    emitDbChanged(["cash_register", "cash_register_expenses"], {});
    return { success: true, cashIn: r.total, id: r.id };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// Dinero de una caja por método. Fiado: lo pagado al momento suma a su
// método como cualquier venta, la parte fiada va aparte (no entra al cajón) y
// la cobranza (abonos desde Clientes) entra al efectivo esperado si fue en
// efectivo. Esperado = apertura + cashSales + collected.cash − gastos.
const registerMoney = (registerId) => {
  const rows = db
    .prepare(
      "SELECT payment_method, SUM(total) as total FROM sales WHERE register_id = ? AND (status IS NULL OR status != 'cancelado') GROUP BY payment_method",
    )
    .all(registerId);
  const by = (m) => rows.find((r) => r.payment_method === m)?.total || 0;
  const cr = credit.registerCredit(db, registerId);
  return {
    cashSales: by("cash") + cr.paid.cash,
    cardSales: by("card") + cr.paid.card,
    transferSales: by("transfer") + cr.paid.transfer,
    creditSales: cr.creditSales,
    collected: cr.collected,
  };
};

ipcMain.handle(
  "get-cash-register-status",
  async (event, { cashierId, role } = {}) => {
    try {
      let register = findOpenRegister(cashierId, role);
      if (!register) {
        register = db
          .prepare(
            "SELECT * FROM cash_register WHERE date = ? AND device_id = ? ORDER BY id DESC LIMIT 1",
          )
          .get(mxToday(), callerDeviceId());
      }
      if (register) {
        const opener = db
          .prepare("SELECT name, role FROM cashiers WHERE id = ?")
          .get(register.opened_by);
        register.opener_name = opener?.name || null;
        register.opener_role = opener?.role || null;
        // Fiado de esta caja (para el corte en vivo y su historial).
        const money = registerMoney(register.id);
        register.credit = {
          creditSales: money.creditSales,
          collected: money.collected,
        };
        if (register.status === "open") {
          register.currentCash =
            (register.opening_balance || 0) +
            money.cashSales +
            money.collected.cash +
            (register.cash_in || 0) -
            (register.expenses || 0);
        }
      }
      return { success: true, register };
    } catch (error) {
      return { success: false, error: error.message };
    }
  },
);

ipcMain.handle(
  "open-cash-register",
  async (event, { openingBalance, cashierId, role }) => {
    try {
      const today = mxToday();
      // Cerrar las cajas previas y abrir la nueva debe ser atómico: si algo
      // falla a mitad, no debe quedar un turno sin caja o una caja cerrada
      // sin su reemplazo.
      const openRegister = db.transaction(() => {
        const openRegisters = db
          .prepare(
            "SELECT * FROM cash_register WHERE status = 'open' AND device_id = ? ORDER BY id ASC",
          )
          .all(callerDeviceId());
        for (const existing of openRegisters) {
          // Auto-close the previous register before opening new one
          const { cashSales, cardSales, transferSales, collected } =
            registerMoney(existing.id);
          const totalExpenses = existing.expenses || 0;
          const expectedClose =
            (existing.opening_balance || 0) +
            cashSales +
            collected.cash +
            (existing.cash_in || 0) -
            totalExpenses;

          db.prepare(
            `UPDATE cash_register SET
              cash_sales=?, card_sales=?, transfer_sales=?, expenses=?,
              expected_close=?, declared_close=?, difference=?, name='Cierre automático', status='closed', closed_at=CURRENT_TIMESTAMP, closed_by=?
              WHERE id=?`,
          ).run(
            cashSales,
            cardSales,
            transferSales,
            totalExpenses,
            expectedClose,
            expectedClose,
            0,
            cashierId || null,
            existing.id,
          );
        }

        db.prepare(
          "INSERT INTO cash_register (date, opening_balance, cashier_id, opened_by, device_id) VALUES (?, ?, ?, ?, ?)",
        ).run(today, openingBalance || 0, cashierId || null, cashierId || null, callerDeviceId());
      });

      openRegister();
      emitDbChanged(["cash_register"], {});
      return { success: true };
    } catch (error) {
      return { success: false, error: error.message };
    }
  },
);

ipcMain.handle(
  "close-cash-register",
  async (
    event,
    {
      declaredClose,
      expenses,
      name,
      cashierId,
      role,
      registerId,
      force,
      confirmServicePending,
    },
  ) => {
    try {
      let register;
      if (registerId) {
        register = db
          .prepare(
            `SELECT cr.*, c.role AS opener_role
             FROM cash_register cr
             LEFT JOIN cashiers c ON cr.opened_by = c.id
             WHERE cr.id = ? AND cr.status = 'open'`,
          )
          .get(registerId);
      } else {
        register = db
          .prepare(
            `SELECT cr.*, c.role AS opener_role
             FROM cash_register cr
             LEFT JOIN cashiers c ON cr.opened_by = c.id
             WHERE cr.status = 'open' AND cr.device_id = ?
             ORDER BY cr.id DESC LIMIT 1`,
          )
          .get(callerDeviceId());
      }
      if (!register) return { success: false, error: "No hay caja abierta" };

      const openerIsAdmin = register.opener_role === "admin";
      const isOwnRegister =
        String(register.opened_by) === String(cashierId) ||
        String(register.cashier_id) === String(cashierId);
      if (!force && role !== "admin" && !openerIsAdmin && !isOwnRegister) {
        return {
          success: false,
          error: "No hay caja abierta que puedas cerrar hoy",
        };
      }

      // Recargas que todavía no se pudieron confirmar con Taecel. No se suman
      // como venta (aún no existen en `sales`), pero el cierre debe advertirlo.
      const servicePending = serviceTx.pendingSummary(register.id);
      if (!confirmServicePending && servicePending.hasPending) {
        return {
          success: false,
          code: "SERVICE_PENDING",
          error:
            "Hay recargas pendientes o por verificar. Confirma que quieres cerrar la caja.",
          pending: servicePending,
        };
      }

      // Por método (sólo esta caja), con el fiado ya repartido.
      const { cashSales, cardSales, transferSales, collected } =
        registerMoney(register.id);
      const totalExpenses = (register.expenses || 0) + (expenses || 0);
      const expectedClose =
        register.opening_balance +
        cashSales +
        collected.cash +
        (register.cash_in || 0) -
        totalExpenses;
      const difference =
        expectedClose >= 0
          ? (declaredClose || 0) - expectedClose
          : expectedClose + (declaredClose || 0);

      db.prepare(
        `UPDATE cash_register SET
      cash_sales=?, card_sales=?, transfer_sales=?, expenses=?,
      expected_close=?, declared_close=?, difference=?, name=?, status='closed', closed_at=CURRENT_TIMESTAMP, closed_by=?
      WHERE id=?`,
      ).run(
        cashSales,
        cardSales,
        transferSales,
        totalExpenses,
        expectedClose,
        declaredClose || 0,
        difference,
        name || null,
        cashierId || null,
        register.id,
      );

      emitDbChanged(["cash_register"], {});
      // Bloque 6 · cada cierre de caja deja su respaldo (sólo en el Host).
      if (deviceRole === ipcScopes.ROLES.HOST) {
        runHostBackup("close").catch(() => {});
      }
      // Actualización programada "al cerrar caja": sólo si cerró la caja de
      // ESTE equipo (no la de una caja que llamó por la red).
      if (!rpcContext.inCallContext()) installIfScheduled();
      return {
        success: true,
        expectedClose,
        difference,
        servicePending,
      };
    } catch (error) {
      return { success: false, error: error.message };
    }
  },
);

ipcMain.handle(
  "get-closed-registers",
  async (event, { cashierId, role } = {}) => {
    try {
      let query = `
      SELECT cr.*,
        pd.device_code, ${deviceNameSql("cr")},
        opener.name AS opener_name,
        closer.name AS closer_name,
        (SELECT COUNT(*) FROM sales WHERE register_id = cr.id AND (status IS NULL OR status != 'cancelado')) as sale_count,
        (SELECT COALESCE(SUM(si.quantity), 0) FROM sale_items si JOIN sales s ON si.sale_id = s.id WHERE s.register_id = cr.id AND (s.status IS NULL OR s.status != 'cancelado') AND (si.status IS NULL OR si.status != 'cancelado')) as total_items,
        (SELECT COALESCE(SUM(s.total), 0) FROM sales s WHERE s.register_id = cr.id AND (s.status IS NULL OR s.status != 'cancelado')) as total_sales
      FROM cash_register cr
      LEFT JOIN paired_devices pd ON pd.device_id = cr.device_id
      LEFT JOIN cashiers opener ON cr.opened_by = opener.id
      LEFT JOIN cashiers closer ON cr.closed_by = closer.id
      WHERE cr.status = 'closed'
    `;
      const params = [];

      if (role !== "admin" && cashierId) {
        query += ` AND cr.closed_by = ? AND cr.closed_at >= datetime('now', '-7 days')`;
        params.push(cashierId);
      }

      query += ` ORDER BY cr.closed_at DESC`;

      const registers = db.prepare(query).all(...params);
      return { success: true, registers };
    } catch (error) {
      return { success: false, error: error.message };
    }
  },
);

ipcMain.handle(
  "get-cash-register-expenses",
  async (event, { cashierId, role } = {}) => {
    try {
      const register = findOpenRegister(cashierId, role);
      if (!register) return { success: true, expenses: [] };
      const expenses = db
        .prepare(
          "SELECT * FROM cash_register_expenses WHERE register_id = ? AND (status IS NULL OR status != 'cancelado') ORDER BY created_at DESC",
        )
        .all(register.id);
      return { success: true, expenses };
    } catch (error) {
      return { success: false, error: error.message };
    }
  },
);

ipcMain.handle("get-previous-register-today", async () => {
  try {
    const register = db
      .prepare(
        "SELECT * FROM cash_register WHERE status = 'closed' AND closed_at IS NOT NULL AND device_id = ? ORDER BY closed_at DESC LIMIT 1",
      )
      .get(callerDeviceId());
    return { success: true, register: register || null };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle(
  "delete-cash-expense",
  async (event, { expenseId, cashierId, role }) => {
    try {
      if (!expenseId) return { success: false, error: "Gasto inválido" };
      const expense = db
        .prepare("SELECT * FROM cash_register_expenses WHERE id = ?")
        .get(expenseId);
      if (!expense) return { success: false, error: "Gasto no encontrado" };

      const register = expense.register_id
        ? db
            .prepare(
              `SELECT cr.*, c.role AS opener_role
               FROM cash_register cr
               LEFT JOIN cashiers c ON cr.opened_by = c.id
               WHERE cr.id = ?`,
            )
            .get(expense.register_id)
        : null;
      if (expense.status === "cancelado")
        return { success: false, error: "Este gasto ya fue cancelado" };

      if (register && register.status === "open") {
        const openerIsAdmin = register.opener_role === "admin";
        const isOwnRegister =
          String(register.opened_by) === String(cashierId) ||
          String(register.cashier_id) === String(cashierId);
        if (role !== "admin" && !openerIsAdmin && !isOwnRegister) {
          return {
            success: false,
            error: "No puedes cancelar gastos de esta caja",
          };
        }
      } else {
        // Closed register: only cancel within the 1-day window (admin always ok)
        if (
          role !== "admin" &&
          !(
            register &&
            register.closed_at &&
            isWithinCancelWindow(register.closed_at)
          )
        ) {
          return {
            success: false,
            error: "No puedes cancelar gastos fuera del plazo permitido",
          };
        }
      }

      const doCancel = db.transaction(() => {
        db.prepare(
          "UPDATE cash_register_expenses SET status='cancelado', cancelled_at=CURRENT_TIMESTAMP, cancelled_by=? WHERE id=?",
        ).run(cashierId || null, expenseId);
        let newExpenses = null;
        if (register && register.status === "open" && expense.kind === "in") {
          // Entrada de dinero: se descuenta del total de entradas, no de gastos.
          db.prepare("UPDATE cash_register SET cash_in = ? WHERE id = ?").run(
            Math.max(0, (register.cash_in || 0) - (expense.amount || 0)),
            register.id,
          );
        } else if (register && register.status === "open") {
          newExpenses = Math.max(
            0,
            (register.expenses || 0) - (expense.amount || 0),
          );
          db.prepare("UPDATE cash_register SET expenses = ? WHERE id = ?").run(
            newExpenses,
            register.id,
          );
        }
        if (expense.product_id && (expense.quantity || 0) > 0) {
          db.prepare("UPDATE products SET stock = stock - ? WHERE id = ?").run(
            expense.quantity,
            expense.product_id,
          );
          db.prepare(
            "INSERT INTO stock_movements (product_id, type, quantity, reference, notes, cashier_id) VALUES (?, 'out', ?, ?, ?, ?)",
          ).run(
            expense.product_id,
            expense.quantity,
            `expense:${expense.id}`,
            "Cancelación de compra (gasto)",
            cashierId || null,
          );
        }
        return newExpenses;
      });
      const expenses = doCancel();
      emitDbChanged(["cash_register", "cash_register_expenses"], {});
      return { success: true, expenses };
    } catch (error) {
      return { success: false, error: error.message };
    }
  },
);

// ─── RESUMEN DEL CORTE (solo totales, sin listas) ────────────
ipcMain.handle("get-register-sales-detail", async (event, registerId) => {
  try {
    const register = db
      .prepare(
        `
      SELECT cr.*, opener.name AS opener_name, closer.name AS closer_name
      FROM cash_register cr
      LEFT JOIN cashiers opener ON cr.opened_by = opener.id
      LEFT JOIN cashiers closer ON cr.closed_by = closer.id
      WHERE cr.id = ?
    `,
      )
      .get(registerId);
    if (!register) return { success: false, error: "Caja no encontrada" };

    const totalSales = db
      .prepare(
        "SELECT COALESCE(SUM(total),0) as t FROM sales WHERE register_id = ? AND (status IS NULL OR status != 'cancelado')",
      )
      .get(registerId).t;
    const totalItems = db
      .prepare(
        "SELECT COALESCE(SUM(si.quantity),0) as t FROM sale_items si JOIN sales s ON si.sale_id = s.id WHERE s.register_id = ? AND (s.status IS NULL OR s.status != 'cancelado') AND (si.status IS NULL OR si.status != 'cancelado')",
      )
      .get(registerId).t;
    const saleCount = db
      .prepare(
        "SELECT COUNT(*) as c FROM sales WHERE register_id = ? AND (status IS NULL OR status != 'cancelado')",
      )
      .get(registerId).c;
    const totalExpenses = db
      .prepare(
        "SELECT COALESCE(SUM(amount),0) as t FROM cash_register_expenses WHERE register_id = ? AND (status IS NULL OR status != 'cancelado') AND (kind IS NULL OR kind != 'in')",
      )
      .get(registerId).t;
    const totalCashIn = db
      .prepare(
        "SELECT COALESCE(SUM(amount),0) as t FROM cash_register_expenses WHERE register_id = ? AND (status IS NULL OR status != 'cancelado') AND kind = 'in'",
      )
      .get(registerId).t;
    const productsCount = db
      .prepare(
        `SELECT COUNT(DISTINCT si.product_id) as c
         FROM sale_items si JOIN sales s ON si.sale_id = s.id
         WHERE s.register_id = ?
           AND (s.status IS NULL OR s.status != 'cancelado')
           AND (si.status IS NULL OR si.status != 'cancelado')`,
      )
      .get(registerId).c;

    const liveMoney = registerMoney(registerId);
    const liveCash = liveMoney.cashSales;
    const liveCard = liveMoney.cardSales;
    const liveTransfer = liveMoney.transferSales;
    const cancelledCount = db
      .prepare(
        "SELECT COUNT(*) AS c FROM sales WHERE register_id = ? AND status = 'cancelado'",
      )
      .get(registerId).c;

    return {
      success: true,
      register,
      totalSales,
      totalItems,
      saleCount,
      totalExpenses,
      totalCashIn,
      productsCount,
      live: {
        cashSales: liveCash,
        cardSales: liveCard,
        transferSales: liveTransfer,
        creditSales: liveMoney.creditSales,
        collected: liveMoney.collected,
        expenses: totalExpenses,
        cashIn: totalCashIn,
        cancelledCount,
      },
    };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// ─── MOVIMIENTOS DEL CORTE (feed unificado, paginado y filtrable) ───
ipcMain.handle(
  "get-register-movements",
  async (
    event,
    {
      registerId,
      search = "",
      kind = "all",
      method = "all",
      status = "all",
      sort = "recent",
      page = 1,
      pageSize = 25,
    } = {},
  ) => {
    try {
      if (!registerId) return { success: true, rows: [], total: 0 };

      const cteParams = [mxToday(), registerId, mxToday(), registerId];
      const cte = `
        WITH movements AS (
          SELECT
            'income' AS kind,
            s.id AS ref_id,
            s.created_at AS created_at,
            s.payment_method AS method,
            s.total AS amount,
            NULL AS reason,
            CASE WHEN s.status = 'cancelado' THEN 'cancelled' ELSE 'active' END AS state,
            CASE WHEN cr.status = 'open' THEN 1
                 WHEN cr.status = 'closed' AND date(cr.closed_at, '-6 hours') >= date(?, '-1 day') THEN 1
                 ELSE 0 END AS can_cancel,
            (SELECT group_concat(COALESCE(p.name, si.product_name), ', ')
               FROM sale_items si
               LEFT JOIN products p ON si.product_id = p.id
              WHERE si.sale_id = s.id
                AND (si.status IS NULL OR si.status != 'cancelado')) AS products
          FROM sales s
          LEFT JOIN cash_register cr ON s.register_id = cr.id
          WHERE s.register_id = ?
          UNION ALL
          SELECT
            CASE WHEN e.kind = 'in' THEN 'cash_in' ELSE 'expense' END AS kind,
            e.id AS ref_id,
            e.created_at AS created_at,
            NULL AS method,
            CASE WHEN e.kind = 'in' THEN e.amount ELSE -e.amount END AS amount,
            e.reason AS reason,
            CASE WHEN e.status = 'cancelado' THEN 'cancelled' ELSE 'active' END AS state,
            CASE WHEN cr.status = 'open' THEN 1
                 WHEN cr.status = 'closed' AND date(cr.closed_at, '-6 hours') >= date(?, '-1 day') THEN 1
                 ELSE 0 END AS can_cancel,
            NULL AS products
          FROM cash_register_expenses e
          LEFT JOIN cash_register cr ON e.register_id = cr.id
          WHERE e.register_id = ?
        )
      `;

      const where = [];
      const whereParams = [];

      if (kind === "income" || kind === "expense") {
        where.push("kind = ?");
        whereParams.push(kind);
      }
      if (method !== "all") {
        where.push("method = ?");
        whereParams.push(method);
      }
      if (status === "active" || status === "cancelled") {
        where.push("state = ?");
        whereParams.push(status);
      }

      const raw = String(search || "").trim();
      if (raw) {
        const like = `%${raw}%`;
        const digits = raw.replace(/[^0-9]/g, "");
        const terms = [
          "CAST(ref_id AS TEXT) LIKE ?",
          "CAST(ABS(amount) AS TEXT) LIKE ?",
          "COALESCE(reason, '') LIKE ?",
          "COALESCE(method, '') LIKE ?",
          "COALESCE(products, '') LIKE ?",
        ];
        const termParams = [like, like, like, like, like];
        if (digits && digits !== raw) {
          terms.push(
            "CAST(ref_id AS TEXT) LIKE ?",
            "CAST(ABS(amount) AS TEXT) LIKE ?",
          );
          termParams.push(`%${digits}%`, `%${digits}%`);
        }
        where.push(`(${terms.join(" OR ")})`);
        whereParams.push(...termParams);
      }

      const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
      const sortMap = {
        recent: "created_at DESC, ref_id DESC",
        oldest: "created_at ASC, ref_id ASC",
        amount_desc: "ABS(amount) DESC, created_at DESC",
        amount_asc: "ABS(amount) ASC, created_at DESC",
      };
      const orderSql = sortMap[sort] || sortMap.recent;

      const sizeN = Math.min(Math.max(parseInt(pageSize, 10) || 25, 5), 200);
      const pageN = Math.max(parseInt(page, 10) || 1, 1);

      const total = db
        .prepare(`${cte} SELECT COUNT(*) AS c FROM movements ${whereSql}`)
        .get(...cteParams, ...whereParams).c;

      const rows = db
        .prepare(
          `${cte} SELECT * FROM movements ${whereSql} ORDER BY ${orderSql} LIMIT ? OFFSET ?`,
        )
        .all(...cteParams, ...whereParams, sizeN, (pageN - 1) * sizeN);

      return { success: true, rows, total, page: pageN, pageSize: sizeN };
    } catch (error) {
      return { success: false, error: error.message, rows: [], total: 0 };
    }
  },
);

// ─── PRODUCTOS VENDIDOS DEL CORTE (agregado, paginado y filtrable) ───
ipcMain.handle(
  "get-register-products",
  async (
    event,
    { registerId, search = "", page = 1, pageSize = 25 } = {},
  ) => {
    try {
      if (!registerId) return { success: true, rows: [], total: 0 };

      const where = [
        "s.register_id = ?",
        "(s.status IS NULL OR s.status != 'cancelado')",
        "(si.status IS NULL OR si.status != 'cancelado')",
      ];
      const params = [registerId];

      const raw = String(search || "").trim();
      if (raw) {
        const like = `%${raw}%`;
        where.push(
          "(COALESCE(p.name, si.product_name) LIKE ? OR COALESCE(p.barcode, '') LIKE ?)",
        );
        params.push(like, like);
      }
      const whereSql = `WHERE ${where.join(" AND ")}`;

      const inner = `
        SELECT
          si.product_id AS product_id,
          COALESCE(p.name, si.product_name, 'Producto') AS product_name,
          COALESCE(p.barcode, '') AS barcode,
          SUM(si.quantity - COALESCE(si.returned_qty, 0)) AS quantity,
          SUM((si.quantity - COALESCE(si.returned_qty, 0)) * si.price_at_sale) AS gross,
          SUM((si.quantity - COALESCE(si.returned_qty, 0)) * si.price_at_sale *
              (1 - COALESCE(si.discount_percent, 0) / 100.0)) AS subtotal
        FROM sale_items si
        JOIN sales s ON si.sale_id = s.id
        LEFT JOIN products p ON si.product_id = p.id
        ${whereSql}
        GROUP BY si.product_id, COALESCE(p.name, si.product_name)
        HAVING SUM(si.quantity - COALESCE(si.returned_qty, 0)) > 0
      `;

      const total = db
        .prepare(`SELECT COUNT(*) AS c FROM (${inner})`)
        .get(...params).c;

      const sizeN = Math.min(Math.max(parseInt(pageSize, 10) || 25, 5), 200);
      const pageN = Math.max(parseInt(page, 10) || 1, 1);

      const rows = db
        .prepare(
          `SELECT * FROM (${inner})
           ORDER BY subtotal DESC, product_name COLLATE NOCASE ASC
           LIMIT ? OFFSET ?`,
        )
        .all(...params, sizeN, (pageN - 1) * sizeN);

      return { success: true, rows, total, page: pageN, pageSize: sizeN };
    } catch (error) {
      return { success: false, error: error.message, rows: [], total: 0 };
    }
  },
);

// ─── VENTAS SEMANALES ────────────────────────────────────────
ipcMain.handle("get-weekly-sales", async (event, { weeks = 12 }) => {
  try {
    const today = mxToday();
    const [y, m, d] = today.split("-").map(Number);
    const weeksAgo = new Date(Date.UTC(y, m - 1, d - weeks * 7));
    const start = `${weeksAgo.getUTCFullYear()}-${String(weeksAgo.getUTCMonth() + 1).padStart(2, "0")}-${String(weeksAgo.getUTCDate()).padStart(2, "0")}`;

    const rows = db
      .prepare(
        `SELECT strftime('%Y-%W', created_at) as week_key,
                strftime('%Y-%m-%d', MIN(created_at)) as week_start,
                SUM(total) as total,
                COUNT(*) as count
         FROM sales
         WHERE created_at >= ? AND (status IS NULL OR status != 'cancelado')
         GROUP BY week_key
         ORDER BY week_key ASC`,
      )
      .all(start);

    return { success: true, rows };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// ─── INSIGHTS (bandeja de avisos) ───────────────────────────
ipcMain.handle("get-insights", async () => {
  try {
    const rows = db
      .prepare(
        `SELECT * FROM insights WHERE status IN ('unread', 'deferred')
         ORDER BY created_at DESC, id DESC LIMIT 30`,
      )
      .all();
    const unread = db
      .prepare(`SELECT COUNT(*) as c FROM insights WHERE status IN ('unread', 'deferred')`)
      .get().c;
    return { success: true, rows, unread };
  } catch (error) {
    return { success: false, error: error.message, rows: [], unread: 0 };
  }
});

ipcMain.handle("mark-insight", async (event, { id, status }) => {
  try {
    if (status === "deferred") {
      const result = db.prepare(
        `UPDATE insights SET status = 'deferred' WHERE id = ? AND status = 'unread'`,
      ).run(id);
      return { success: true, updated: result.changes > 0 };
    }
    db.prepare(`UPDATE insights SET status = ? WHERE id = ?`).run(status, id);
    return { success: true };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// Botones de los avisos: reducir (merma), rebajar, ya no hay, descartar.
ipcMain.handle("insight-action", async (event, args = {}) => {
  try {
    const result = smartAlerts.applyInsightAction(db, args);
    return { success: true, ...result };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// Pulso semanal real: compara últimos 7 días contra los 7 anteriores
ipcMain.handle("run-weekly-pulse", async () => {
  try {
    // El botón "generar ahora" también refresca las alertas inteligentes.
    try {
      smartAlerts.generateSmartAlerts(db);
    } catch (err) {
      console.error("[alertas] generación fallida:", err && err.message);
    }
    const weekKey = new Date().toISOString().slice(0, 10);
    const range = (daysAgo, span) => {
      const to = new Date(Date.now() - daysAgo * 86400000 - 6 * 3600000);
      const from = new Date(to.getTime() - span * 86400000);
      return { from: from.toISOString().slice(0, 10), to: to.toISOString().slice(0, 10) };
    };
    const cur = range(0, 7);
    const prev = range(7, 7);
    const sum = (a, b) =>
      db
        .prepare(
          `SELECT COALESCE(SUM(total),0) t, COUNT(*) c FROM sales
           WHERE DATE(created_at,'-6 hours') >= ? AND DATE(created_at,'-6 hours') < ?
             AND (status IS NULL OR status != 'cancelado')`,
        )
        .get(a, b);
    const c = sum(cur.from, cur.to);
    const p = sum(prev.from, prev.to);
    const delta = p.t > 0 ? ((c.t - p.t) / p.t) * 100 : 0;
    const top = db
      .prepare(
        `SELECT product_name, SUM(quantity) qty FROM sale_items si
         JOIN sales s ON s.id = si.sale_id
         WHERE DATE(s.created_at,'-6 hours') >= ? AND DATE(s.created_at,'-6 hours') < ?
           AND (s.status IS NULL OR s.status != 'cancelado')
         GROUP BY product_name ORDER BY qty DESC LIMIT 3`,
      )
      .all(cur.from, cur.to);
    const body = `Ventas $${c.t.toFixed(0)} (${delta >= 0 ? "+" : ""}${delta.toFixed(0)}% vs sem. pasada). Top: ${
      top.map((t) => `${t.product_name} (${t.qty})`).join(", ") || "sin datos"
    }`;
    db.prepare(`DELETE FROM insights WHERE type = 'weekly_pulse' AND week_key = ?`).run(weekKey);
    db.prepare(
      `INSERT INTO insights (type, title, body, route, week_key)
       VALUES ('weekly_pulse', 'Pulso semanal', ?, '/reports', ?)`,
    ).run(body, weekKey);
    return { success: true, body };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// ─── VENTAS DIARIAS POR SEMANA ──────────────────────────────
ipcMain.handle(
  "get-daily-sales-week",
  async (event, { startDate, endDate, deviceId } = {}) => {
    try {
      const { start, end } = toUTCDateRange(startDate);
      const { end: endE } = toUTCDateRange(endDate);
      const dev = deviceWhere(deviceId, "sales");
      const rows = db
        .prepare(
          `SELECT DATE(created_at, '-6 hours') as date,
                SUM(total) as total,
                COUNT(*) as count
         FROM sales
         WHERE created_at >= ? AND created_at < ? AND (status IS NULL OR status != 'cancelado')${dev.sql}
         GROUP BY DATE(created_at, '-6 hours')
         ORDER BY date ASC`,
        )
        .all(start, endE, ...dev.args);
      return { success: true, rows };
    } catch (error) {
      return { success: false, error: error.message };
    }
  },
);

// ─── VENTAS SEMANALES POR MES ───────────────────────────────
ipcMain.handle(
  "get-weekly-sales-range",
  async (event, { startDate, endDate, deviceId } = {}) => {
    try {
      const dev = deviceWhere(deviceId, "sales");
      const rows = db
        .prepare(
          `SELECT strftime('%Y-%W', created_at, '-6 hours') as week_key,
                strftime('%Y-%m-%d', MIN(created_at), '-6 hours') as week_start,
                SUM(total) as total,
                COUNT(*) as count
         FROM sales
         WHERE created_at >= ? AND created_at < ? AND (status IS NULL OR status != 'cancelado')${dev.sql}
         GROUP BY week_key
         ORDER BY week_key ASC`,
        )
        .all(startDate, endDate, ...dev.args);
      return { success: true, rows };
    } catch (error) {
      return { success: false, error: error.message };
    }
  },
);

// ─── BACKUP ──────────────────────────────────────────────────

const getBackupDir = () => {
  const dir = path.join(app.getPath("documents"), "POSBackups");
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
};

// Valida que una ruta recibida del renderer sea un .db dentro de la carpeta de
// respaldos. Devuelve la ruta resuelta o null si no es válida.
const resolveBackupPath = (backupPath) => {
  if (typeof backupPath !== "string" || backupPath.trim() === "") return null;
  const resolved = path.resolve(backupPath);
  const backupDir = path.resolve(getBackupDir());
  if (!resolved.startsWith(backupDir + path.sep) || !resolved.endsWith(".db"))
    return null;
  return resolved;
};

// Devuelve una ruta libre añadiendo sufijo numérico si ya existe.
const uniqueFilePath = (candidate) => {
  if (!fs.existsSync(candidate)) return candidate;
  const dir = path.dirname(candidate);
  const ext = path.extname(candidate);
  const base = path.basename(candidate, ext);
  let i = 1;
  let next = path.join(dir, `${base}-${i}${ext}`);
  while (fs.existsSync(next)) {
    i++;
    next = path.join(dir, `${base}-${i}${ext}`);
  }
  return next;
};

const migrateLegacyBackups = () => {
  try {
    const oldDir = path.join(dbDir, "backups");
    if (!fs.existsSync(oldDir)) return;
    const files = fs.readdirSync(oldDir).filter((f) => f.endsWith(".db"));
    if (!files.length) return;
    const newDir = getBackupDir();
    const dest = fs.readdirSync(newDir).filter((f) => f.endsWith(".db"));
    files.forEach((f) => {
      if (!dest.includes(f)) {
        fs.copyFileSync(path.join(oldDir, f), path.join(newDir, f));
      }
    });
  } catch (error) {
    console.error("Legacy backup migration failed:", error.message);
  }
};

// ─── BLOQUE 6 · RESPALDOS AUTOMÁTICOS Y RECEPCIÓN ───────────────────────────
const getReceivedBackupDir = () => {
  const dir = path.join(app.getPath("documents"), "POSBackups", "Recibidos");
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
};

function getLatestBackupPayload() {
  try {
    const latest = backupService.latestBackup(getBackupDir());
    if (!latest) return null;
    return { name: latest.name, buffer: fs.readFileSync(latest.path) };
  } catch (err) {
    return null;
  }
}

const getBackupConfig = () => ({  externalDir: activation.getSetting(db, "backup_external_dir") || "",
  receiverDeviceId:
    activation.getSetting(db, "backup_receiver_device_id") || "",
  lastRun: Number(activation.getSetting(db, "backup_last_run") || 0) || 0,
});

// Crea la copia del Host y la replica a la carpeta externa. `kind` puede ser
// "auto" (periódica), "close" (al cerrar caja) o "manual".
const runHostBackup = async (kind = "auto") => {
  if (deviceRole !== ipcScopes.ROLES.HOST) {
    return {
      success: false,
      code: "HOST_ONLY",
      error: "Los respaldos se generan en el Host",
    };
  }
  try {
    const dir = getBackupDir();
    const cfg = getBackupConfig();
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const base = kind === "close" ? "pos-close" : "pos-auto";
    const name = `${base}-${stamp}.db`;
    const filePath = uniqueFilePath(path.join(dir, name));
    // Antes de copiar: lo que cambie durante la copia cuenta para la siguiente.
    const fingerprint = backupService.dataFingerprint(db);
    await db.backup(filePath);
    const external = backupService.copyExternal(filePath, cfg.externalDir);

    // Copia diaria (se conserva como "semanal", 8 máximo).
    const today = mxToday();
    const weeklyPath = path.join(dir, `pos-weekly-${today}.db`);
    let weekly = null;
    if (!fs.existsSync(weeklyPath)) {
      await db.backup(weeklyPath);
      weekly = path.basename(weeklyPath);
      backupService.copyExternal(weeklyPath, cfg.externalDir);
    }
    backupService.applyRetention(dir);
    activation.setSetting(db, "backup_last_run", String(Date.now()));
    activation.setSetting(db, "backup_last_day", today);
    activation.setSetting(db, "backup_fingerprint", fingerprint || "");
    return {
      success: true,
      name: path.basename(filePath),
      weekly,
      external,
    };
  } catch (error) {
    return { success: false, error: error.message };
  }
};

// La caja designada jala la copia más reciente. No hay push desde el Host
// porque éste no guarda el token en claro de la caja.
const pullHostBackup = async () => {
  if (deviceRole !== ipcScopes.ROLES.CLIENT) {
    return { success: false, code: "BOX_ONLY", error: "Sólo en una caja" };
  }
  const cfg = getBackupConfig();
  const url = String(
    activation.getSetting(db, clientLink.SETTINGS.HOST_URL) || "",
  ).replace(/\/+$/, "");
  const deviceId = activation.getSetting(
    db,
    clientLink.SETTINGS.BOX_DEVICE_ID,
  );
  const token = clientLink.readPairedToken(db);
  if (!url || !deviceId || !token) {
    return {
      success: false,
      code: "NOT_PAIRED",
      error: "La caja no está emparejada con el Host",
    };
  }
  let res;
  try {
    res = await fetch(`${url}/api/backup/latest`, {
      headers: {
        "x-device-id": deviceId,
        "x-device-token": token,
        "x-protocol-version": protocol.PROTOCOL_VERSION,
      },
      signal: AbortSignal.timeout(120000),
    });
  } catch (err) {
    return { success: false, code: "HOST_UNREACHABLE", error: err.message };
  }
  if (res.status === 204) {
    return { success: true, skipped: true, reason: "El Host no tiene respaldos" };
  }
  let data = null;
  try {
    data = await res.json();
  } catch (err) {}
  if (!data || data.success !== true || !data.contentBase64) {
    return {
      success: false,
      code: data?.code || `HTTP_${res.status}`,
      error: data?.error || "El Host no entregó el respaldo",
    };
  }
  return backupService.receiveBackup({
    dir: getReceivedBackupDir(),
    externalDir: cfg.externalDir,
    name: data.name,
    buffer: Buffer.from(data.contentBase64, "base64"),
    expectedSha256: data.sha256 || null,
  });
};

let backupPullInFlight = null;
const maybePullBackup = async () => {
  if (deviceRole !== ipcScopes.ROLES.CLIENT) return;
  if (backupPullInFlight) return backupPullInFlight;
  backupPullInFlight = pullHostBackup()
    .catch(() => null)
    .finally(() => {
      backupPullInFlight = null;
    });
  return backupPullInFlight;
};

const migrateRegisterContinuity = () => {  try {
    // 1) Close old open registers, keeping only the most recent one
    const openRegs = db
      .prepare(
        "SELECT * FROM cash_register WHERE status = 'open' ORDER BY id ASC",
      )
      .all();
    const latestByDevice = new Map();
    for (const r of openRegs) latestByDevice.set(String(r.device_id), r.id);
    const toClose = openRegs.filter((r) => latestByDevice.get(String(r.device_id)) !== r.id);
    for (const reg of toClose) {
      const { cashSales, cardSales, transferSales, collected } =
        registerMoney(reg.id);
      const totalExpenses = reg.expenses || 0;
      const expectedClose =
        (reg.opening_balance || 0) +
        cashSales +
        collected.cash +
        (reg.cash_in || 0) -
        totalExpenses;

      db.prepare(
        `UPDATE cash_register SET
          cash_sales=?, card_sales=?, transfer_sales=?, expenses=?,
          expected_close=?, declared_close=?, difference=?, name='Cierre automático', status='closed', closed_at=CURRENT_TIMESTAMP
          WHERE id=?`,
      ).run(
        cashSales,
        cardSales,
        transferSales,
        totalExpenses,
        expectedClose,
        expectedClose,
        0,
        reg.id,
      );
    }

    // 2) Attach orphan sales to the register matching their MX date
    const orphans = db
      .prepare("SELECT id, created_at FROM sales WHERE register_id IS NULL")
      .all();
    for (const sale of orphans) {
      const mxDate = new Date(
        sale.created_at.replace(" ", "T") + "Z",
      ).toLocaleDateString("en-CA", {
        timeZone: "America/Mexico_City",
      });
      const target = db
        .prepare(
          "SELECT id FROM cash_register WHERE date = ? AND device_id = ? ORDER BY id DESC LIMIT 1",
        )
        .get(mxDate, hostDeviceId);
      if (target) {
        db.prepare("UPDATE sales SET register_id = ? WHERE id = ?").run(
          target.id,
          sale.id,
        );
      }
    }
  } catch (error) {
    console.error("Register continuity migration failed:", error.message);
  }
};

ipcMain.handle("create-backup", async () => {
  try {
    const backupDir = getBackupDir();
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    const backupPath = path.join(backupDir, `pos-backup-${timestamp}.db`);
    await db.backup(backupPath);
    const stats = fs.statSync(backupPath);
    return {
      success: true,
      path: backupPath,
      size: stats.size,
      name: path.basename(backupPath),
    };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle("get-backups", async () => {
  try {
    const backupDir = getBackupDir();
    return fs
      .readdirSync(backupDir)
      .filter((f) => f.endsWith(".db"))
      .map((f) => {
        const fp = path.join(backupDir, f);
        const stats = fs.statSync(fp);
        return { name: f, path: fp, size: stats.size, date: stats.mtime };
      })
      .sort((a, b) => b.date - a.date);
  } catch (error) {
    return [];
  }
});

// Bloque 6 · configuración de respaldos (carpeta externa y caja designada).
ipcMain.handle("get-backup-config", async () => {
  const cfg = getBackupConfig();
  let received = [];
  try {
    received = fs
      .readdirSync(getReceivedBackupDir())
      .filter((f) => f.endsWith(".db"))
      .map((f) => {
        const fp = path.join(getReceivedBackupDir(), f);
        const stats = fs.statSync(fp);
        let meta = null;
        try {
          meta = JSON.parse(
            fs.readFileSync(`${fp}.sha256.json`, "utf8"),
          );
        } catch (err) {}
        return {
          name: f,
          path: fp,
          size: stats.size,
          date: stats.mtime,
          sha256: meta?.sha256 || null,
        };
      })
      .sort((a, b) => b.date - a.date);
  } catch (err) {}
  return { success: true, ...cfg, received };
});

ipcMain.handle("save-backup-config", async (event, patch = {}) => {
  try {
    if (patch.externalDir !== undefined) {
      const dir = String(patch.externalDir || "").trim();
      if (dir) fs.mkdirSync(dir, { recursive: true });
      activation.setSetting(db, "backup_external_dir", dir);
    }
    if (patch.receiverDeviceId !== undefined) {
      const id = String(patch.receiverDeviceId || "").trim();
      if (id) {
        const dev = db
          .prepare(
            "SELECT 1 FROM paired_devices WHERE device_id = ? AND device_type = 'desktop_box'",
          )
          .get(id);
        if (!dev) {
          return {
            success: false,
            error: "Esa caja no está emparejada como caja adicional",
          };
        }
      }
      activation.setSetting(db, "backup_receiver_device_id", id);
    }
    return { success: true, config: getBackupConfig() };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle("pull-backup-now", async () => {
  const res = await pullHostBackup();
  return res;
});

// Bloque 6 · promoción manual de una caja a Host. Restaura el último respaldo
// recibido (que trae host_device_id, código de activación y paired_devices),
// fuerza el rol host y reinicia la app para arrancar el servidor del Host.
ipcMain.handle("promote-to-host", async (event, { backupPath, confirm } = {}) => {
  try {
    if (deviceRole !== ipcScopes.ROLES.CLIENT) {
      return {
        success: false,
        code: "NOT_A_BOX",
        error: "Esta instalación ya es el Host",
      };
    }
    if (!confirm) {
      return {
        success: false,
        code: "CONFIRM_REQUIRED",
        error: "La promoción requiere confirmación explícita",
      };
    }
    const receivedDir = path.resolve(getReceivedBackupDir());
    let resolved = null;
    if (backupPath) {
      const candidate = path.resolve(String(backupPath));
      if (
        candidate.startsWith(receivedDir + path.sep) &&
        candidate.endsWith(".db")
      ) {
        resolved = candidate;
      }
    } else {
      resolved = backupService.latestBackup(receivedDir)?.path || null;
    }
    if (!resolved || !fs.existsSync(resolved)) {
      return {
        success: false,
        error:
          "No hay un respaldo recibido. Configura esta caja como receptora y espera la copia del Host.",
      };
    }
    const check = backupService.verifyDbFile(resolved, {
      requireIdentity: true,
    });
    if (!check.ok) {
      return {
        success: false,
        error: `El respaldo no es válido: ${check.error}`,
      };
    }
    // La identidad del negocio DEBE venir del respaldo, no de esta caja.
    let hostDeviceId = null;
    let activationCode = null;
    const src = new Database(resolved, { readonly: true, fileMustExist: true });
    try {
      hostDeviceId =
        src
          .prepare("SELECT value FROM settings WHERE key = 'host_device_id'")
          .get()?.value || null;
      activationCode =
        src
          .prepare("SELECT value FROM settings WHERE key = 'activation_code'")
          .get()?.value || null;
    } finally {
      src.close();
    }
    if (!hostDeviceId) {
      return {
        success: false,
        error:
          "El respaldo no contiene host_device_id: no puede reemplazar al Host.",
      };
    }

    // Fase 3 · dos Hosts a la vez parten el negocio en dos (ventas que una
    // base no ve, folios que retroceden). Si el Host actual todavía responde,
    // la promoción no procede: primero hay que apagarlo.
    const oldHostUrl = String(
      activation.getSetting(db, clientLink.SETTINGS.HOST_URL) || "",
    ).replace(/\/+$/, "");
    if (oldHostUrl) {
      let alive = null;
      try {
        const res = await fetch(`${oldHostUrl}/api/health`, {
          signal: AbortSignal.timeout(3000),
        });
        const data = await res.json().catch(() => null);
        if (res.ok && data && data.ok) alive = data;
      } catch (err) {
        alive = null;
      }
      if (alive && (!alive.host_device_id || alive.host_device_id === hostDeviceId)) {
        return {
          success: false,
          code: "HOST_STILL_ALIVE",
          error:
            "El Host actual sigue respondiendo en la red. Apágalo (o desconéctalo) antes de promover esta caja; si no, habría dos Hosts con datos distintos.",
        };
      }
    }

    // Copia de seguridad de esta caja antes de convertirla.
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const safetyPath = uniqueFilePath(
      path.join(getBackupDir(), `pos-pre-promotion-${stamp}.db`),
    );
    await db.backup(safetyPath);
    const fromDeviceId =
      activation.getSetting(db, clientLink.SETTINGS.BOX_DEVICE_ID) || null;
    // Fase 3 · la cola de esta caja se lee ANTES de restaurar: el respaldo
    // la reemplazaría y sus ventas sólo quedarían en la copia de seguridad.
    const unsynced = offlineQueue.unsyncedRows(db);

    // Reemplaza el contenido de la base viva conservando el esquema actual.
    backupService.restoreIntoLiveDb(db, resolved);
    runMigrations(db);
    activation.ensureSchema(db);
    const absorbed = offlineQueue.absorbIntoHost(db, unsynced, fromDeviceId);
    // Base nueva para las cajas: su cursor del change_log ya no aplica.
    dbSchema.renewHostEpoch(db);
    // El respaldo ya trae host_device_id / activation_code / paired_devices.
    // Sólo se fuerza el rol y se deja rastro de la promoción.
    activation.setSetting(db, "device_role", "host");
    activation.setSetting(db, "promoted_at", new Date().toISOString());
    if (fromDeviceId) {
      activation.setSetting(db, "promoted_from_device_id", fromDeviceId);
    }
    activation.setSetting(db, "backup_last_run", String(Date.now()));

    setImmediate(() => {
      try {
        app.relaunch();
      } finally {
        app.exit(0);
      }
    });
    return {
      success: true,
      hostDeviceId,
      activationCode,
      safetyBackup: path.basename(safetyPath),
      pendingAbsorbed: absorbed.absorbed,
      pendingKept: absorbed.kept,
      restarting: true,
    };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// Respaldo traído de fuera (USB, otra PC): se copia a la carpeta de respaldos
// para que pase por la MISMA validación y restauración que los propios
// (`restore-backup` sólo acepta rutas dentro de esa carpeta). El prefijo
// `pos-importado-` no coincide con ninguna regla de retención: no se borra solo.
ipcMain.handle("select-backup-file", async () => {
  try {
    const result = await dialog.showOpenDialog({
      title: "Seleccionar respaldo para restaurar",
      properties: ["openFile"],
      filters: [{ name: "Respaldo de Vendia", extensions: ["db"] }],
    });
    if (result.canceled || result.filePaths.length === 0)
      return { success: false, cancelled: true };
    const source = result.filePaths[0];
    const base = path
      .basename(source, path.extname(source))
      .replace(/[^A-Za-z0-9._-]+/g, "-")
      .slice(0, 60);
    const dest = uniqueFilePath(
      path.join(getBackupDir(), `pos-importado-${base || "respaldo"}.db`),
    );
    fs.copyFileSync(source, dest);
    return { success: true, path: dest, name: path.basename(dest) };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle("restore-backup", async (event, backupPath) => {  try {
    const resolved = resolveBackupPath(backupPath);
    if (!resolved)
      return { success: false, error: "Ruta de respaldo no válida" };
    if (!fs.existsSync(resolved))
      return { success: false, error: "Archivo de respaldo no encontrado" };

    // 1) Validar integridad y tablas esperadas ANTES de tocar la base viva.
    let check = null;
    try {
      check = new Database(resolved, { readonly: true, fileMustExist: true });
      const integrity = check.pragma("integrity_check", { simple: true });
      if (integrity !== "ok") {
        return {
          success: false,
          error: `El respaldo está dañado (integrity_check: ${integrity}). No se modificó nada.`,
        };
      }
      const tables = new Set(
        check
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all()
          .map((r) => r.name),
      );
      const required = [
        "products",
        "sales",
        "settings",
        // Bloque 6 · tablas de identidad: sin ellas el respaldo no puede
        // gobernar el negocio ni reconectar a las cajas ya emparejadas.
        "cashiers",
        "cash_register",
        "paired_devices",
      ];
      const missing = required.filter((t) => !tables.has(t));
      if (missing.length) {
        return {
          success: false,
          error: `El respaldo no contiene las tablas esperadas (${missing.join(", ")}). No se modificó nada.`,
        };
      }
    } catch (validationError) {
      return {
        success: false,
        error: `No se pudo validar el respaldo: ${validationError.message}. No se modificó nada.`,
      };
    } finally {
      if (check) check.close();
    }

    // 2) Copia de seguridad automática de la base actual antes de reemplazarla.
    const backupDir = getBackupDir();
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const safetyPath = uniqueFilePath(
      path.join(backupDir, `pos-pre-restore-${stamp}.db`),
    );
    await db.backup(safetyPath);

    // 3) Reemplazar la base viva con el respaldo ya validado.
    // Reemplaza el contenido de la base viva conservando el esquema actual.
    backupService.restoreIntoLiveDb(db, resolved);

    runMigrations(db);

    // Candado de activación por negocio: tabla de dispositivos emparejados +
    // settings mínimos (el código se genera una sola vez en el primer arranque).
    activation.ensureSchema(db);

    // Fase 3 · las cajas tienen datos posteriores al respaldo y un cursor
    // que no corresponde a este log: época nueva (resync para las que la
    // conocen) y marca de lote que adelanta change_log_first_seq (para las
    // de versiones anteriores).
    if (deviceRole !== ipcScopes.ROLES.CLIENT) {
      dbSchema.renewHostEpoch(db);
      dbSchema.beginBulk(db);
      dbSchema.endBulk(db);
    }

    return { success: true, safetyBackup: path.basename(safetyPath) };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle("download-backup", async (event, backupPath) => {
  try {
    const resolved = resolveBackupPath(backupPath);
    if (!resolved)
      return { success: false, error: "Ruta de respaldo no válida" };
    if (!fs.existsSync(resolved))
      return { success: false, error: "Archivo de respaldo no encontrado" };
    const result = await dialog.showSaveDialog({
      title: "Guardar respaldo",
      defaultPath: path.basename(resolved),
      filters: [{ name: "Base de datos SQLite", extensions: ["db"] }],
    });
    if (result.canceled || !result.filePath)
      return { success: false, cancelled: true };
    fs.copyFileSync(resolved, result.filePath);
    return { success: true, path: result.filePath };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle("delete-backup", async (event, backupPath) => {
  try {
    const backupDir = getBackupDir();
    const resolved = path.resolve(backupPath);
    if (!resolved.startsWith(backupDir + path.sep) || !resolved.endsWith(".db"))
      return { success: false, error: "Ruta de respaldo no válida" };
    if (!fs.existsSync(resolved))
      return { success: false, error: "Archivo no encontrado" };
    fs.unlinkSync(resolved);
    return { success: true };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// ─── BACKUP AUTOMÁTICO (semanal) ────────────────────────────

const WEEKLY_BACKUP_RETAIN = 8;
const isWeeklyBackup = (name) => /^pos-weekly-.*\.db$/.test(name);

const maybeRunAutoBackup = async () => {
  if (deviceRole !== ipcScopes.ROLES.HOST) return;
  try {
    // Antes de decidir si se copia: sin ventas no hay copia nueva, y las viejas
    // deben salir igual.
    backupService.applyRetention(getBackupDir());
    const last = Number(
      activation.getSetting(db, "backup_last_run") || 0,
    );
    // La copia diaria la resuelve runHostBackup.
    if (last && Date.now() - last < backupService.autoBackupIntervalMs(db)) return;
    // Sin cambios no se copia, salvo que falte la copia diaria de hoy.
    const fingerprint = backupService.dataFingerprint(db);
    const unchanged =
      !!fingerprint &&
      fingerprint === activation.getSetting(db, "backup_fingerprint");
    const dailyDone =
      activation.getSetting(db, "backup_last_day") === mxToday();
    if (unchanged && dailyDone) return;
    await runHostBackup("auto");
    backupService.applyRetention(getBackupDir());
  } catch (error) {
    console.error("Auto-backup failed:", error.message);
  }
};

// ─── IMPORTAR DATOS (CSV o .db) ───────────────────────────────

const IMPORT_COLUMNS = [
  {
    field: "barcode",
    aliases: [
      "barcode",
      "codigo",
      "código",
      "codigo_de_barras",
      "codigodebarras",
      "codigobarras",
      "bar_code",
      "barcode1",
      "upc",
      "ean",
    ],
  },
  {
    field: "name",
    aliases: [
      "name",
      "nombre",
      "producto",
      "descripcion",
      "product",
      "description",
      "item",
      "articulo",
      "nombre_producto",
      "nombreproducto",
    ],
  },
  { field: "brand", aliases: ["brand", "marca"] },
  {
    field: "price",
    aliases: [
      "price",
      "precio",
      "precio_venta",
      "preciodeventa",
      "precio_vta",
      "precioventa",
      "pvp",
      "precio_de_venta",
    ],
  },
  {
    field: "cost_price",
    aliases: [
      "cost_price",
      "costo",
      "costo_unitario",
      "preciocompra",
      "precio_compra",
      "precio_de_compra",
      "preciocosto",
      "precio_costo",
      "costoporpieza",
      "costo_por_pieza",
      "costounitario",
    ],
  },
  {
    field: "stock",
    aliases: [
      "stock",
      "cantidad",
      "existencias",
      "cantidad_disponible",
      "qty",
      "quantity",
      "stock_actual",
      "stockactual",
    ],
  },
  {
    field: "sale_unit",
    aliases: [
      "sale_unit",
      "unidad",
      "unidad_venta",
      "unidadventa",
      "unidad_de_venta",
      "unit",
      "unidades",
    ],
  },
  {
    field: "min_stock",
    aliases: [
      "min_stock",
      "stock_minimo",
      "stockminimo",
      "stock_min",
      "stockmin",
      "minimo",
      "mínimo",
    ],
  },
  {
    field: "box_qty",
    aliases: [
      "box_qty",
      "piezas_por_caja",
      "piezaspcaja",
      "qty_por_caja",
      "unidades_por_caja",
      "piezasporcaja",
      "unidadesporcaja",
    ],
  },
  {
    field: "box_price",
    aliases: [
      "box_price",
      "precio_caja",
      "preciocaja",
      "precio_de_caja",
      "precio_por_caja",
      "precioporcaja",
    ],
  },
  {
    field: "pack_qty",
    aliases: [
      "pack_qty",
      "piezas_por_paquete",
      "piezaspaquete",
      "pzas_por_paquete",
      "piezaspornaquete",
      "unidades_por_paquete",
    ],
  },
  {
    field: "pack_price",
    aliases: [
      "pack_price",
      "precio_paquete",
      "preciopaquete",
      "precio_por_paquete",
      "precioporpaquete",
    ],
  },
  {
    field: "category",
    aliases: [
      "category",
      "categoria",
      "categoría",
      "departamento",
      "categorianombre",
    ],
  },
];

const normalizeKey = (s) =>
  String(s || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]/g, "");

const buildColumnMap = (headers) => {
  const map = {};
  headers.forEach((h, i) => {
    const norm = normalizeKey(h);
    if (!norm) return;
    for (const col of IMPORT_COLUMNS) {
      if (col.aliases.some((a) => normalizeKey(a) === norm)) {
        map[col.field] = i;
        break;
      }
    }
  });
  return map;
};

const parseCSV = (text) => {
  const firstLine = text.slice(
    0,
    text.indexOf("\n") === -1 ? text.length : text.indexOf("\n"),
  );
  const semis = (firstLine.match(/;/g) || []).length;
  const commas = (firstLine.match(/,/g) || []).length;
  const delimiter = semis > commas ? ";" : ",";

  const rows = [];
  let row = [];
  let cell = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      cell = "";
      if (row.some((c) => c.trim() !== "")) rows.push(row);
      row = [];
    } else {
      cell += ch;
    }
  }
  if (cell !== "" || row.length) {
    row.push(cell);
    if (row.some((c) => c.trim() !== "")) rows.push(row);
  }
  return rows;
};

ipcMain.handle("select-import-file", async () => {
  try {
    const result = await dialog.showOpenDialog({
      title: "Seleccionar archivo para importar",
      properties: ["openFile"],
      filters: [
        {
          name: "CSV o Base de datos",
          extensions: ["csv", "db", "sqlite", "sqlite3"],
        },
        { name: "Todos los archivos", extensions: ["*"] },
      ],
    });
    if (result.canceled || result.filePaths.length === 0)
      return { success: false, cancelled: true };
    return { success: true, path: result.filePaths[0] };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// Bloque 5 · el mismo trabajo sirve para un archivo local del Host y para el
// contenido que manda una caja (que leyó SU archivo y no tiene la ruta aquí).
const runImportProductsFile = async (filePath) => {
  try {
    if (!filePath || !fs.existsSync(filePath))
      return { success: false, error: "Archivo no encontrado" };

    const ext = path.extname(filePath).toLowerCase();
    let headers = [];
    let dataRows = [];

    if (ext === ".csv") {
      const text = fs.readFileSync(filePath, "utf8");
      const rows = parseCSV(text);
      if (rows.length < 2)
        return { success: false, error: "El CSV no tiene datos suficientes" };
      headers = rows[0].map((h) => String(h).trim());
      dataRows = rows.slice(1);
    } else {
      const src = new Database(filePath, { readonly: true });
      try {
        const table = src
          .prepare(
            "SELECT name FROM sqlite_master WHERE type='table' AND name='products'",
          )
          .get();
        if (!table)
          return {
            success: false,
            error: "La base de datos no contiene una tabla 'products'",
          };
        const cols = src
          .prepare("PRAGMA table_info(products)")
          .all()
          .map((c) => c.name);
        headers = cols;
        const all = src.prepare("SELECT * FROM products").all();
        dataRows = all.map((r) =>
          cols.map((c) => (r[c] === null || r[c] === undefined ? "" : r[c])),
        );
      } finally {
        src.close();
      }
    }

    const colMap = buildColumnMap(headers);
    if (colMap.name === undefined)
      return {
        success: false,
        error: "No se encontró una columna de nombre/producto en el archivo",
      };

    const getVal = (row, field) =>
      colMap[field] !== undefined ? row[colMap[field]] : "";
    const toNum = (v) => {
      const n = parseFloat(String(v).replace(/[$, ]/g, "").trim());
      return isFinite(n) ? n : 0;
    };

    let imported = 0;
    let skipped = 0;
    let errors = 0;
    const seenBarcodes = new Set();
    const categoryCache = new Map();

    // 3e · preparados y existentes se resuelven UNA vez y fuera del troceado:
    // recompilarlos en cada lote sería trabajo repetido sobre 27 000 filas.
    const existingBarcodes = new Set(
      db
        .prepare("SELECT barcode FROM products WHERE barcode IS NOT NULL")
        .all()
        .map((r) => r.barcode),
    );
    const insert = db.prepare(
      `INSERT INTO products (barcode, name, search_name, brand, price, stock, cost_price, min_stock, sale_unit, box_qty, box_price, pack_qty, pack_price, category_id, is_active, allow_manual_discount, promo_fixed_price, promo_start_date, promo_end_date)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, 0, '', '')`,
    );

    // 3e · recibe UN lote por llamada y lo persiste en una sola transacción.
    const txn = db.transaction((rows) => {
      for (const row of rows) {
        try {
          const name = String(getVal(row, "name") || "").trim();
          if (!name) {
            skipped++;
            continue;
          }
          const barcode = String(getVal(row, "barcode") || "").trim();
          if (
            barcode &&
            (existingBarcodes.has(barcode) || seenBarcodes.has(barcode))
          ) {
            skipped++;
            continue;
          }
          const saleUnitRaw = String(getVal(row, "sale_unit") || "")
            .toLowerCase()
            .trim();
          const saleUnit = [
            "piece",
            "weight",
            "box",
            "package",
            "boxpack",
          ].includes(saleUnitRaw)
            ? saleUnitRaw
            : "piece";

          let categoryId = null;
          const catName = String(getVal(row, "category") || "").trim();
          if (catName) {
            if (categoryCache.has(catName)) {
              categoryId = categoryCache.get(catName);
            } else {
              let cat = db
                .prepare("SELECT id FROM categories WHERE name = ?")
                .get(catName);
              if (!cat) {
                const info = db
                  .prepare("INSERT INTO categories (name) VALUES (?)")
                  .run(catName);
                cat = { id: info.lastInsertRowid };
              }
              categoryId = cat.id;
              categoryCache.set(catName, categoryId);
            }
          }

          // Granel (kilos) conserva sus decimales: redondear a enteros dejaba
          // 1.518 kg en 2 y 0.4 kg en 0. Las piezas siguen siendo enteras.
          const toQty = (v) =>
            saleUnit === "weight"
              ? Math.round(toNum(v) * 1000) / 1000
              : Math.round(toNum(v));
          const impStock = toQty(getVal(row, "stock"));
          const impMin = toQty(getVal(row, "min_stock"));
          insert.run(
            barcode || null,
            name,
            nomarize(name),
            String(getVal(row, "brand") || "").trim() || null,
            toNum(getVal(row, "price")),
            impStock,
            toNum(getVal(row, "cost_price")),
            impMin > 0 ? impMin : autoMinStock(impStock),
            saleUnit,
            Math.round(toNum(getVal(row, "box_qty"))),
            toNum(getVal(row, "box_price")),
            Math.round(toNum(getVal(row, "pack_qty"))),
            toNum(getVal(row, "pack_price")),
            categoryId,
          );
          if (barcode) seenBarcodes.add(barcode);
          imported++;
        } catch {
          errors++;
        }
      }
    });

    // 3e · mientras dura el lote el Host está ocupado: se avisa a las cajas y,
    // si hay filas de sobra, se entra en modo lote. Con un solo frame `ready`
    // la caja se reengancha entera en vez de perseguir decenas de miles de
    // deltas; el orden importa: el hueco se fija ANTES de dar la señal.
    const bulk = dataRows.length >= dbSchema.BULK_MIN_ROWS;
    apiServer.hostBusy("import-products-data");
    if (bulk) dbSchema.beginBulk(db);
    try {
      await runBatched(dataRows, (rows) => txn(rows));
    } finally {
      if (bulk) dbSchema.endBulk(db);
      apiServer.hostReady("import-products-data");
    }

    return { success: true, imported, skipped, errors };
  } catch (error) {
    return { success: false, error: error.message };
  }
};

ipcMain.handle("import-products-data", async (event, filePath) =>
  runImportProductsFile(filePath),
);

// Bloque 5 · una caja lee el archivo en SU disco y manda el contenido al Host.
ipcMain.handle(
  "import-products-content",
  async (event, { filename, contentBase64 } = {}) => {
    try {
      if (!contentBase64)
        return { success: false, error: "El archivo llegó vacío" };
      const buf = Buffer.from(String(contentBase64), "base64");
      if (buf.length > 80 * 1024 * 1024)
        return { success: false, error: "El archivo supera 80 MB" };
      const ext =
        path.extname(String(filename || "")).toLowerCase() === ".db" ||
        path.extname(String(filename || "")).toLowerCase() === ".sqlite" ||
        path.extname(String(filename || "")).toLowerCase() === ".sqlite3"
          ? ".db"
          : ".csv";
      const tmp = path.join(
        app.getPath("temp"),
        `jrp-import-${Date.now()}-${process.pid}${ext}`,
      );
      fs.writeFileSync(tmp, buf);
      try {
        return await runImportProductsFile(tmp);
      } finally {
        try {
          fs.unlinkSync(tmp);
        } catch (err) {}
      }
    } catch (error) {
      return { success: false, error: error.message };
    }
  },
);

// Bloque 5 · leer el archivo que la caja eligió con el diálogo local.
ipcMain.handle("read-import-file", async (event, filePath) => {
  try {
    if (!filePath || !fs.existsSync(filePath))
      return { success: false, error: "Archivo no encontrado" };
    const stat = fs.statSync(filePath);
    if (stat.size > 80 * 1024 * 1024)
      return { success: false, error: "El archivo supera 80 MB" };
    const contentBase64 = fs.readFileSync(filePath).toString("base64");
    return {
      success: true,
      fileName: path.basename(filePath),
      contentBase64,
    };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// ─── CATÁLOGO (productos de referencia, no activos) ──────────────
const catalogImportKey = (s) =>
  String(s || "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/ñ/g, "n");

const CATALOG_COLUMNS = [
  {
    field: "barcode",
    aliases: [
      "sku",
      "codigo",
      "codigodebarras",
      "barcode",
      "ean",
      "upc",
      "codigodelproducto",
      "codigosku",
      "codigos",
    ],
  },
  {
    field: "name",
    aliases: [
      "descripcion",
      "nombre",
      "producto",
      "articulo",
      "desc",
      "nombredelproducto",
      "descripciondelproducto",
      "denominacion",
    ],
  },
  {
    field: "box_qty",
    aliases: [
      "piezascaja",
      "unidadescaja",
      "piezasporcaja",
      "contenidocaja",
      "unidadesporcaja",
      "piezasxcaja",
      "uniidadesxcaja",
      "piezasencaja",
    ],
  },
  {
    field: "cost_box",
    aliases: ["costocaja", "costo decaja", "costo por caja", "costoxcaja"],
  },
  {
    field: "cost_price",
    aliases: [
      "costopieza",
      "costo",
      "costoporpieza",
      "costounitario",
      "preciocompra",
      "costoxpieza",
      "costodecompra",
      "costopza",
    ],
  },
  {
    field: "price",
    aliases: [
      "preciopieza",
      "precio",
      "precioventa",
      "preciodeventa",
      "pventa",
      "preciounitario",
      "precioxpieza",
      "preciopublico",
      "preciopza",
      "preciodeventa",
    ],
  },
  {
    field: "sale_unit",
    aliases: [
      "unidaddemedida",
      "unidad",
      "presentacion",
      "unidaddeventa",
      "medida",
      "um",
      "unidaddeproducto",
    ],
  },
  {
    field: "category",
    aliases: [
      "categoria",
      "categorianombre",
      "departamento",
      "grupo",
      "clasificacion",
      "familia",
      "linea",
    ],
  },
];

const buildCatalogColumnMap = (headers) => {
  const map = {};
  headers.forEach((h, i) => {
    const norm = normalizeKey(h);
    if (!norm) return;
    for (const col of CATALOG_COLUMNS) {
      if (col.aliases.some((a) => normalizeKey(a) === norm)) {
        if (map[col.field] === undefined) map[col.field] = i;
        else if (
          norm.startsWith("preciopieza") ||
          norm.startsWith("costopieza")
        )
          map[col.field] = i;
        break;
      }
    }
  });
  return map;
};

const saleUnitFromLabel = (label) => {
  const l = String(label || "")
    .toUpperCase()
    .trim();
  if (!l) return "piece";
  if (
    [
      "UNIDAD",
      "PIEZAS",
      "PIEZA",
      "PZA",
      "PZAS",
      "PZ",
      "UND",
      "UNDS",
      "PIEZA UNICA",
    ].includes(l)
  )
    return "piece";
  return "weight";
};

ipcMain.handle("select-catalog-file", async () => {
  try {
    const result = await dialog.showOpenDialog({
      title: "Seleccionar archivo del catálogo",
      properties: ["openFile"],
      filters: [{ name: "Excel o CSV", extensions: ["xlsx", "xls", "csv"] }],
    });
    if (result.canceled || result.filePaths.length === 0)
      return { success: false, cancelled: true };
    return { success: true, path: result.filePaths[0] };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

const runCatalogImport = async (filePath) => {
  try {
    if (!filePath || !fs.existsSync(filePath))
      return { success: false, error: "Archivo no encontrado" };

    const ext = path.extname(filePath).toLowerCase();
    let headers = [];
    let dataRows = [];

    if (ext === ".csv") {
      const text = fs.readFileSync(filePath, "utf8");
      const rows = parseCSV(text);
      if (rows.length < 2)
        return { success: false, error: "El CSV no tiene datos suficientes" };
      headers = rows[0].map((h) => String(h).trim());
      dataRows = rows.slice(1);
    } else if (ext === ".xlsx" || ext === ".xls") {
      const XLSX = require("xlsx");
      const wb = XLSX.readFile(filePath);
      const ws = wb.Sheets[wb.SheetNames[0]];
      const rows = XLSX.utils.sheet_to_json(ws, {
        header: 1,
        raw: false,
        defval: "",
      });
      if (rows.length < 2)
        return {
          success: false,
          error: "El archivo no tiene datos suficientes",
        };
      headers = rows[0].map((h) => String(h ?? "").trim());
      dataRows = rows.slice(1);
    } else {
      return {
        success: false,
        error: "Formato no soportado (usa Excel .xlsx o CSV)",
      };
    }

    const colMap = buildCatalogColumnMap(headers);
    if (colMap.name === undefined)
      return {
        success: false,
        error: "No se encontró una columna de nombre/descripción en el archivo",
      };

    const getVal = (row, field) =>
      colMap[field] !== undefined
        ? String(row[colMap[field]] ?? "").trim()
        : "";
    const toPrice = (v) => {
      const n = parseFloat(String(v).replace(/[$, ]/g, ""));
      return isFinite(n) && n > 0 ? n : 0;
    };

    const existingRows = new Map(
      db
        .prepare(
          "SELECT id, barcode, is_active, is_catalog FROM products WHERE barcode IS NOT NULL",
        )
        .all()
        .map((r) => [r.barcode, r]),
    );

    const insertNew = db.prepare(
      `INSERT INTO products (barcode, name, cat_name, ref_unit, price, stock, cost_price, min_stock, sale_unit, box_qty, box_price, category_id, is_active, is_catalog)
       VALUES (?, ?, ?, ?, ?, 0, ?, 0, ?, ?, ?, ?, 0, 1)`,
    );
    const updateRef = db.prepare(
      `UPDATE products SET is_catalog = 1, cat_name = ?, ref_unit = ?, cost_price = ?, sale_unit = ?, box_qty = ?, box_price = ?, category_id = ? WHERE id = ?`,
    );
    const linkActive = db.prepare(
      `UPDATE products SET is_catalog = 1, cat_name = ?, ref_unit = ? WHERE id = ?`,
    );

    let imported = 0;
    let linked = 0;
    let updatedRef = 0;
    let skipped = 0;
    let errors = 0;
    const seen = new Map();

    const txn = db.transaction((rows) => {
      for (const row of rows) {
        try {
          const rawName = getVal(row, "name");
          if (!rawName) {
            skipped++;
            continue;
          }
          const catName = cleanCatalogName(rawName);
          const barcode = getVal(row, "barcode");
          const key = barcode || catName.toLowerCase();
          if (key && seen.has(key)) {
            skipped++;
            continue;
          }
          if (barcode) seen.set(barcode, true);
          else seen.set(catName.toLowerCase(), true);

          const refUnit = getVal(row, "sale_unit");
          const saleUnit = saleUnitFromLabel(refUnit);
          const cost = toPrice(getVal(row, "cost_price"));
          const price = toPrice(getVal(row, "price"));
          const boxQty = Math.round(toPrice(getVal(row, "box_qty")));
          const boxPrice =
            price > 0 && boxQty > 0
              ? Math.round(price * boxQty * 100) / 100
              : 0;
          const categoryId = null;

          const existing = barcode ? existingRows.get(barcode) : null;
          if (existing) {
            if (existing.is_active === 1) {
              linkActive.run(catName, refUnit, existing.id);
              linked++;
            } else {
              updateRef.run(
                catName,
                refUnit,
                cost,
                saleUnit,
                boxQty,
                boxPrice,
                categoryId,
                existing.id,
              );
              updatedRef++;
              if (barcode)
                existingRows.set(barcode, {
                  ...existing,
                  is_active: 0,
                  is_catalog: 1,
                });
            }
          } else {
            insertNew.run(
              barcode || null,
              catName,
              catName,
              refUnit,
              price,
              cost,
              saleUnit,
              boxQty,
              boxPrice,
              categoryId,
            );
            imported++;
          }
        } catch (err) {
          errors++;
        }
      }
    });

    // 3e · mismo trato que en la importación de productos activos: el Host
    // avisa de que está ocupado y, con filas de sobra, cierra el lote con una
    // sola marca en el log. Aquí además el filtro de fila hace que el XLSX
    // completo no genere ni un evento replicable.
    const bulk = dataRows.length >= dbSchema.BULK_MIN_ROWS;
    apiServer.hostBusy("import-catalog-data");
    if (bulk) dbSchema.beginBulk(db);
    try {
      await runBatched(dataRows, (rows) => txn(rows));
    } finally {
      if (bulk) dbSchema.endBulk(db);
      apiServer.hostReady("import-catalog-data");
    }

    return {
      success: true,
      imported,
      linked,
      updatedRef,
      skipped,
      errors,
    };
  } catch (error) {
    return { success: false, error: error.message };
  }
};

ipcMain.handle("import-catalog-data", async (event, filePath) => {
  return runCatalogImport(filePath);
});

const catalogSeedFile = () =>
  app.isPackaged
    ? path.join(process.resourcesPath, "bd sku.xlsx")
    : path.join(app.getAppPath(), "bd sku.xlsx");

// Fotos del catálogo precargado (`catalog-images/`, generadas con
// scripts/build-catalog-images.mjs). `index.json` liga código → archivo. Se
// entregan como data URL, igual que una foto subida a mano, así que al dar de
// alta el producto se guardan y viajan a las cajas por el camino de siempre.
const catalogImagesDir = () =>
  app.isPackaged
    ? path.join(process.resourcesPath, "catalog-images")
    : path.join(app.getAppPath(), "catalog-images");

let catalogImageIndex = null;
let catalogImageCodes = null;
const loadCatalogImageIndex = () => {
  if (catalogImageIndex) return catalogImageIndex;
  try {
    const file = path.join(catalogImagesDir(), "index.json");
    catalogImageIndex = fs.existsSync(file)
      ? JSON.parse(fs.readFileSync(file, "utf8"))
      : {};
  } catch {
    catalogImageIndex = {};
  }
  return catalogImageIndex;
};

// Condición SQL "tiene foto": una propia en `image_path` o una empaquetada.
// Los códigos van como un solo parámetro JSON (`json_each`).
const HAS_PHOTO_SQL =
  "(COALESCE(p.image_path,'') <> '' OR p.barcode IN (SELECT value FROM json_each(?)))";
const catalogImageCodesParam = () => {
  if (catalogImageCodes === null)
    catalogImageCodes = JSON.stringify(Object.keys(loadCatalogImageIndex()));
  return catalogImageCodes;
};

const catalogImageFor = (barcode) => {
  if (!barcode) return null;
  try {
    const name = loadCatalogImageIndex()[String(barcode).trim()];
    if (!name) return null;
    const data = fs.readFileSync(path.join(catalogImagesDir(), name));
    return `data:image/webp;base64,${data.toString("base64")}`;
  } catch {
    return null;
  }
};

// Fotos sugeridas del catálogo por nombre (cuando el código no coincide con
// ninguna). Candidatos: los productos del catálogo que tienen foto. Puntaje por
// palabras en común (sin acentos ni mayúsculas); los números ("600", "1.5")
// y la marca pesan más. Devuelve las mejores con su miniatura.
const SUGGEST_STOP = new Set(["de", "del", "la", "el", "los", "las", "con", "sin", "y", "en", "para", "pz", "pzs", "pieza", "piezas"]);
const suggestTokens = (text) =>
  nomarize(text)
    .replace(/(\d)\s*(ml|lt|l|gr|g|kg|oz|pz)\b/g, "$1$2")
    .split(/[^a-z0-9.]+/)
    .map((t) => t.replace(/^\.+|\.+$/g, ""))
    .filter((t) => t.length >= 2 && !SUGGEST_STOP.has(t));
let catalogSuggestPool = null;
const loadSuggestPool = () => {
  if (catalogSuggestPool) return catalogSuggestPool;
  const index = loadCatalogImageIndex();
  const codes = Object.keys(index);
  if (!codes.length) return (catalogSuggestPool = []);
  const rows = db
    .prepare(
      `SELECT barcode, COALESCE(NULLIF(cat_name, ''), name) AS name, brand
         FROM products
        WHERE is_catalog = 1 AND barcode IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify(codes));
  catalogSuggestPool = rows.map((r) => ({
    barcode: r.barcode,
    name: r.name,
    brand: r.brand || "",
    tokens: new Set(suggestTokens(`${r.name} ${r.brand || ""}`)),
    brandNorm: nomarize(r.brand || "").trim(),
  }));
  return catalogSuggestPool;
};

ipcMain.handle("catalog-image-suggest", async (event, { name, brand, barcode, limit = 8 } = {}) => {
  try {
    const words = suggestTokens(`${name || ""} ${brand || ""}`);
    if (!words.length) return { suggestions: [] };
    const brandNorm = nomarize(brand || "").trim();
    const own = String(barcode || "").trim();
    const scored = [];
    for (const c of loadSuggestPool()) {
      if (c.barcode === own) continue;
      // Primero cuentan las palabras; la medida ("600ml") sólo desempata
      // entre las que ya se parecen por nombre.
      let text = 0;
      let num = 0;
      for (const w of words) {
        const isNum = /\d/.test(w);
        if (c.tokens.has(w)) {
          if (isNum) num += 1;
          else text += 1;
        } else if (!isNum && w.length >= 4) {
          // Prefijo: "galle" encuentra "galletas".
          for (const t of c.tokens) {
            if (t.startsWith(w) || w.startsWith(t)) {
              text += 0.5;
              break;
            }
          }
        }
      }
      if (text < 1) continue;
      let score = text * 2 + num;
      if (brandNorm && c.brandNorm && c.brandNorm === brandNorm) score += 1.5;
      scored.push({ c, score });
    }
    scored.sort((a, b) => b.score - a.score || a.c.name.length - b.c.name.length);
    // Sin repetir la misma foto (varias presentaciones comparten imagen).
    const max = Math.min(12, Math.max(1, Number(limit) || 8));
    const index = loadCatalogImageIndex();
    const seen = new Set();
    const top = [];
    for (const it of scored) {
      const file = index[it.c.barcode];
      if (!file || seen.has(file)) continue;
      seen.add(file);
      top.push(it);
      if (top.length >= max) break;
    }
    return {
      suggestions: top
        .map(({ c }) => ({ barcode: c.barcode, name: c.name, image: catalogImageFor(c.barcode) }))
        .filter((s) => s.image),
    };
  } catch (error) {
    return { suggestions: [], error: error.message };
  }
});

const seedCatalogIfEmpty = async (force = false) => {
  try {
    const count = db
      .prepare("SELECT COUNT(*) c FROM products WHERE is_catalog = 1")
      .get().c;
    if (count > 0 && !force) return;
    const file = catalogSeedFile();
    if (!fs.existsSync(file)) {
      console.error("[catálogo] Archivo semilla no encontrado:", file);
      return;
    }
    const result = await runCatalogImport(file);
    catalogSuggestPool = null;
    if (result.success) {
      console.log(
        force
          ? "[catálogo] REIMPORTACIÓN forzada:"
          : "[catálogo] Carga automática:",
        `Nuevos: ${result.imported} · Vinculados: ${result.linked} · Actualizados: ${result.updatedRef} · Omitidos: ${result.skipped}`,
      );
      const total = db
        .prepare("SELECT COUNT(*) c FROM products WHERE is_catalog = 1")
        .get().c;
      console.log(`[catálogo] Total is_catalog=1 tras carga: ${total}`);
    } else {
      console.error("[catálogo] Error en carga automática:", result.error);
    }
  } catch (error) {
    console.error("[catálogo] Error en carga automática:", error.message);
  }
};

// Las instalaciones que cargaron el catálogo antes de `catalog-names` tienen
// los nombres viejos ("Har. Trigo Globo"). Se reescriben una sola vez. A un
// producto ya dado de alta solo le cambia la referencia `cat_name`; su nombre
// de venta es del usuario y no se toca.
const CATALOG_NAMES_VERSION = "1";

const migrateCatalogNames = async () => {
  try {
    const done = db
      .prepare("SELECT value FROM settings WHERE key = 'catalog_names_version'")
      .get();
    if (done && done.value === CATALOG_NAMES_VERSION) return;

    const changed = db
      .prepare(
        "SELECT id, name, cat_name, is_active FROM products WHERE is_catalog = 1 AND cat_name IS NOT NULL AND cat_name <> ''",
      )
      .all()
      .map((r) => ({ ...r, clean: cleanCatalogName(r.cat_name) }))
      .filter((r) => r.clean && r.clean !== r.cat_name);

    const setCat = db.prepare("UPDATE products SET cat_name = ? WHERE id = ?");
    const setBoth = db.prepare(
      "UPDATE products SET cat_name = ?, name = ? WHERE id = ?",
    );
    const txn = db.transaction((rows) => {
      for (const r of rows) {
        if (r.is_active !== 1 && r.name === r.cat_name)
          setBoth.run(r.clean, r.clean, r.id);
        else setCat.run(r.clean, r.id);
      }
    });

    const bulk = changed.length >= dbSchema.BULK_MIN_ROWS;
    apiServer.hostBusy("catalog-names");
    if (bulk) dbSchema.beginBulk(db);
    try {
      await runBatched(changed, (rows) => txn(rows));
    } finally {
      if (bulk) dbSchema.endBulk(db);
      apiServer.hostReady("catalog-names");
    }

    db.prepare(
      "INSERT OR REPLACE INTO settings (key, value) VALUES ('catalog_names_version', ?)",
    ).run(CATALOG_NAMES_VERSION);
    if (changed.length)
      console.log(`[catálogo] Nombres limpiados: ${changed.length}`);
  } catch (error) {
    console.error("[catálogo] Error al limpiar nombres:", error.message);
  }
};

ipcMain.handle(
  "get-catalog-products",
  async (
    event,
    {
      search = "",
      categoryId,
      status = "all",
      withPhoto = false,
      page = 1,
      pageSize = 50,
    } = {},
  ) => {
    try {
      const where = ["p.is_catalog = 1"];
      const params = [];
      if (status === "available") where.push("p.is_active = 0");
      else if (status === "registered") where.push("p.is_active = 1");
      if (withPhoto) {
        where.push(HAS_PHOTO_SQL);
        params.push(catalogImageCodesParam());
      }
      if (search && search.trim()) {
        const n = `%${nomarize(search.trim())}%`;
        where.push(
          "(nomar(COALESCE(NULLIF(p.cat_name,''), p.name)) LIKE ? OR nomar(p.name) LIKE ? OR p.barcode LIKE ? OR nomar(COALESCE(p.brand,'')) LIKE ?)",
        );
        params.push(n, n, n, n);
      }
      if (
        categoryId !== undefined &&
        categoryId !== null &&
        categoryId !== ""
      ) {
        if (categoryId === "uncategorized") {
          where.push("p.category_id IS NULL");
        } else {
          where.push("p.category_id = ?");
          params.push(parseInt(categoryId, 10));
        }
      }
      const sqlWhere = where.join(" AND ");
      const total = db
        .prepare(`SELECT COUNT(*) c FROM products p WHERE ${sqlWhere}`)
        .get(...params).c;
      const pageN = Math.max(parseInt(page, 10) || 1, 1);
      const sizeN = Math.min(Math.max(parseInt(pageSize, 10) || 50, 5), 200);
      const rows = db
        .prepare(
          `SELECT p.id, p.barcode,
                  COALESCE(NULLIF(p.cat_name,''), p.name) AS cat_name,
                  p.name AS inv_name, p.brand, p.price, p.cost_price, p.stock,
                  p.min_stock, p.sale_unit, p.ref_unit, p.box_qty, p.box_price,
                  p.is_active, p.category_id, c.name AS category_name,
                  p.image_path
           FROM products p
           LEFT JOIN categories c ON p.category_id = c.id
           WHERE ${sqlWhere}
           ORDER BY COALESCE(NULLIF(p.cat_name,''), p.name) COLLATE NOCASE ASC
           LIMIT ? OFFSET ?`,
        )
        .all(...params, sizeN, (pageN - 1) * sizeN)
        .map((r) => ({ ...r, cat_image: catalogImageFor(r.barcode) }));
      return { success: true, rows, total, page: pageN, pageSize: sizeN };
    } catch (error) {
      return { success: false, error: error.message, rows: [], total: 0 };
    }
  },
);

ipcMain.handle("get-catalog-stats", async () => {
  try {
    const one = (q) => db.prepare(q).get().c;
    const total = one("SELECT COUNT(*) c FROM products WHERE is_catalog = 1");
    const pendientes = one(
      "SELECT COUNT(*) c FROM products WHERE is_catalog = 1 AND is_active = 0",
    );
    const registrados = one(
      "SELECT COUNT(*) c FROM products WHERE is_catalog = 1 AND is_active = 1",
    );
    const sinCategoria = one(
      "SELECT COUNT(*) c FROM products WHERE is_catalog = 1 AND category_id IS NULL",
    );
    const conFoto = db
      .prepare(
        `SELECT COUNT(*) c FROM products p WHERE p.is_catalog = 1 AND ${HAS_PHOTO_SQL}`,
      )
      .get(catalogImageCodesParam()).c;
    return {
      success: true,
      total,
      pendientes,
      registrados,
      sinCategoria,
      conFoto,
    };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle("get-catalog-categories", async () => {
  try {
    const categories = db
      .prepare(
        `SELECT c.id, c.name, COUNT(p.id) AS cnt
         FROM categories c
         JOIN products p ON p.category_id = c.id AND p.is_catalog = 1
         GROUP BY c.id
         ORDER BY c.name COLLATE NOCASE ASC`,
      )
      .all();
    const uncategorized = db
      .prepare(
        "SELECT COUNT(*) c FROM products WHERE is_catalog = 1 AND category_id IS NULL",
      )
      .get().c;
    return { success: true, categories, uncategorized };
  } catch (error) {
    return { success: false, error: error.message, categories: [] };
  }
});

ipcMain.handle("activate-catalog-product", async (event, id, data) => {
  try {
    const prod = db.prepare("SELECT * FROM products WHERE id = ?").get(id);
    if (!prod || prod.is_catalog !== 1)
      return { success: false, error: "Producto de catálogo no encontrado" };

    const price = parseFloat(data.price) || 0;
    if (price <= 0)
      return { success: false, error: "El precio debe ser mayor a 0" };

    const boxQty = parseInt(data.box_qty, 10) || 0;
    db.prepare(
      `UPDATE products SET
         price = ?, cost_price = ?, min_stock = ?, sale_unit = ?, stock = ?,
         box_qty = ?, box_price = ?, pack_qty = ?, pack_price = ?,
         category_id = ?, supplier_id = ?, discount_percent = ?, has_discount = ?,
         allow_manual_discount = ?, promo_fixed_price = ?, promo_start_date = ?, promo_end_date = ?, is_active = 1
       WHERE id = ?`,
    ).run(
      price,
      parseFloat(data.cost_price) || 0,
      parseInt(data.min_stock, 10) > 0 ? parseInt(data.min_stock, 10) : 0,
      data.sale_unit || "piece",
      parseInt(data.stock, 10) || 0,
      boxQty,
      parseFloat(data.box_price) || 0,
      parseInt(data.pack_qty, 10) || 0,
      parseFloat(data.pack_price) || 0,
      data.category_id ? parseInt(data.category_id, 10) : prod.category_id,
      data.supplier_id ? parseInt(data.supplier_id, 10) : prod.supplier_id,
      data.has_discount ? parseFloat(data.discount_percent) || 0 : 0,
      data.has_discount ? 1 : 0,
      data.allow_manual_discount ? 1 : 0,
      data.promo_fixed_price || 0,
      data.promo_start_date || "",
      data.promo_end_date || "",
      id,
    );
    savePrices(
      id,
      (data.prices || [])
        .map((p) => ({
          type: p.type === "mayoreo" ? "mayoreo" : "combo",
          qty: parseInt(p.qty, 10) || 0,
          price: parseFloat(p.price) || 0,
        }))
        .filter((p) => p.qty > 0 && p.price > 0),
    );
    // La foto llega solo si el modal la trae (la del catálogo o una propia).
    if (data.image_path !== undefined)
      db.prepare("UPDATE products SET image_path = ? WHERE id = ?").run(
        data.image_path || null,
        id,
      );
    return { success: true, id };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle("delete-catalog-product", async (event, id) => {
  try {
    const prod = db.prepare("SELECT * FROM products WHERE id = ?").get(id);
    if (!prod || prod.is_catalog !== 1)
      return { success: false, error: "Producto de catálogo no encontrado" };
    if (prod.is_active === 1)
      return {
        success: false,
        error: "Ya está registrado en inventario. Elimínalo desde Productos.",
      };
    db.prepare("DELETE FROM products WHERE id = ?").run(id);
    return { success: true };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// Editar un producto del catálogo: nombre y, si llega `image` (data URL, o ""
// para quitarla), su foto propia. Sin foto propia se muestra la empaquetada.
// `null` cuenta como "no tocar": por RPC un argumento `undefined` llega así.
ipcMain.handle("update-catalog-name", async (event, id, name, image) => {
  try {
    const prod = db.prepare("SELECT * FROM products WHERE id = ?").get(id);
    if (!prod || prod.is_catalog !== 1)
      return { success: false, error: "Producto de catálogo no encontrado" };
    const clean = String(name || "")
      .replace(/\s+/g, " ")
      .trim();
    if (!clean) return { success: false, error: "El nombre no puede ir vacío" };
    const setImage = typeof image === "string";
    if (setImage && image && !/^data:image\//.test(image))
      return { success: false, error: "La foto no es válida" };
    db.transaction(() => {
      db.prepare("UPDATE products SET cat_name = ? WHERE id = ?").run(clean, id);
      if (setImage)
        db.prepare("UPDATE products SET image_path = ? WHERE id = ?").run(
          image || null,
          id,
        );
    })();
    return { success: true, cat_name: clean };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// ─── TAREAS (TASKS) ─────────────────────────────────────────
const notifiedTasks = new Set();

ipcMain.handle(
  "add-task",
  async (
    event,
    { title, description, taskDate, taskTime, reminderMinutes },
  ) => {
    try {
      const stmt = db.prepare(
        "INSERT INTO tasks (title, description, task_date, task_time, reminder_minutes) VALUES (?, ?, ?, ?, ?)",
      );
      const result = stmt.run(
        title,
        description || "",
        taskDate,
        taskTime || null,
        reminderMinutes || 30,
      );
      return { success: true, id: result.lastInsertRowid };
    } catch (error) {
      return { success: false, error: error.message };
    }
  },
);

ipcMain.handle(
  "update-task",
  async (
    event,
    { id, title, description, taskDate, taskTime, reminderMinutes },
  ) => {
    try {
      db.prepare(
        "UPDATE tasks SET title = ?, description = ?, task_date = ?, task_time = ?, reminder_minutes = ? WHERE id = ?",
      ).run(
        title,
        description || "",
        taskDate,
        taskTime || null,
        reminderMinutes || 30,
        id,
      );
      return { success: true };
    } catch (error) {
      return { success: false, error: error.message };
    }
  },
);

ipcMain.handle("delete-task", async (event, id) => {
  try {
    db.prepare("DELETE FROM tasks WHERE id = ?").run(id);
    return { success: true };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle("get-tasks-by-date", async (event, date) => {
  try {
    const tasks = db
      .prepare("SELECT * FROM tasks WHERE task_date = ? ORDER BY task_time ASC")
      .all(date);
    return { success: true, tasks };
  } catch (error) {
    return { success: false, error: error.message, tasks: [] };
  }
});

ipcMain.handle("get-today-tasks", async () => {
  try {
    const today = new Date().toLocaleDateString("en-CA", {
      timeZone: "America/Mexico_City",
    });
    const tasks = db
      .prepare(
        "SELECT * FROM tasks WHERE task_date = ? AND completed = 0 ORDER BY task_time ASC",
      )
      .all(today);
    return { success: true, tasks };
  } catch (error) {
    return { success: false, error: error.message, tasks: [] };
  }
});

ipcMain.handle("complete-task", async (event, id) => {
  try {
    db.prepare("UPDATE tasks SET completed = 1 WHERE id = ?").run(id);
    return { success: true };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// ─── BASCULA (SCALE) ────────────────────────────────────────
// Driver en ./scale.js: el puerto queda abierto (serialport nativo), con
// protocolo configurable/autodetectado y lecturas con estabilidad.

const scale = require("./scale");

const logScale = (msg) =>
  console.log(`[SCALE] ${new Date().toISOString()} ${msg}`);

const scaleDriver = new scale.ScaleDriver({ log: logScale });
// Ventana de la caja que abrió el stream (no "la primera ventana").
let scaleStreamWin = null;

const scaleTarget = () =>
  scaleStreamWin && !scaleStreamWin.isDestroyed() ? scaleStreamWin : null;

scaleDriver.on("reading", (r) => {
  if (scaleDriver.pollTimer) scaleTarget()?.webContents.send("weight-update", r);
});
scaleDriver.on("error", (err) => {
  logScale(`error: ${err.message}`);
  scaleTarget()?.webContents.send("scale-error", `Báscula: ${err.message}`);
});
scaleDriver.on("close", () => {
  logScale(`puerto cerrado (${scaleDriver.path || "?"})`);
  scaleTarget()?.webContents.send("scale-error", "Báscula desconectada");
});

const scaleReadingResult = (r) => {
  if (!r) {
    return {
      success: false,
      error: "Puerto abierto, sin lectura (revisa baud, formato y protocolo)",
    };
  }
  if (r.overload) {
    return { success: false, error: "Sobrecarga en la báscula", raw: r.raw };
  }
  return {
    success: true,
    weight: r.weight,
    stable: r.stable,
    raw: r.raw,
    profile: scaleDriver.profile,
  };
};

ipcMain.handle("list-serial-ports", async () => {
  try {
    return await scale.listPorts();
  } catch (error) {
    logScale(`list-ports error: ${error.message}`);
    return [];
  }
});

// cfg: { baudRate, profile, format } (o un número = baud, compatibilidad).
ipcMain.handle("connect-scale", async (event, portPath, cfg) => {
  try {
    await scaleDriver.open(portPath, cfg);
    logScale(`conectada ${portPath} ${JSON.stringify(scaleDriver.config)}`);
    const r = await scaleDriver.read();
    const result = scaleReadingResult(r);
    // El puerto abrió: queda conectada aunque aún no haya lectura (aviso).
    return result.success
      ? result
      : { success: true, weight: null, raw: r?.raw || "", error: result.error };
  } catch (error) {
    logScale(`connect error: ${error.message}`);
    await scaleDriver.close();
    return { success: false, error: error.message || "No se pudo conectar" };
  }
});

ipcMain.handle("read-weight", async () => {
  if (!scaleDriver.isOpen) {
    return { success: false, error: "Bascula no conectada" };
  }
  try {
    return scaleReadingResult(await scaleDriver.read());
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle("disconnect-scale", async () => {
  scaleStreamWin = null;
  await scaleDriver.close();
  logScale("user-disconnect");
  return { success: true };
});

ipcMain.handle("start-weight-stream", async (event, portPath, cfg) => {
  try {
    const wanted = scale.normalizeConfig(cfg);
    const sameConfig =
      JSON.stringify(wanted) === JSON.stringify(scaleDriver.config);
    if (!scaleDriver.isOpen || scaleDriver.path !== portPath || !sameConfig) {
      await scaleDriver.open(portPath, wanted);
    }
    scaleStreamWin = BrowserWindow.fromWebContents(event.sender);
    scaleDriver.startStream();
    return { success: true };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle("stop-weight-stream", async () => {
  scaleDriver.stopStream();
  return { success: true };
});

ipcMain.handle("is-scale-connected", async () => {
  return { connected: scaleDriver.isOpen, profile: scaleDriver.profile };
});

// ─── IMPRESIÓN DE TICKETS (WINDOWS SPOOLER + DRIVER DE LA IMPRESORA) ─────
// El motor vive en ./printing.js (config sanitizada, resolución de impresora,
// preparación/medición del documento, opciones de Electron, ejecución y
// diagnóstico). Aquí sólo se cablean las dependencias reales: la BD
// (settings), las ventanas y el directorio temporal de la app.
const { BrowserWindow: BW } = require("electron");
const printing = require("./printing");
const escpos = require("./escpos");
const escposRaster = require("./escpos-raster");
const { PAPER_WIDTHS_MM, resolvePrinterTarget } = printing;

function readSettingValue(key, fallback = null) {
  try {
    const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(key);
    return row && row.value != null ? row.value : fallback;
  } catch {
    return fallback;
  }
}

function getPrinterConfig() {
  const printerName = printing.sanitizePrinterName(
    readSettingValue("printer_name", ""),
  );
  const width = Number(readSettingValue("paper_width_mm", "58"));
  return {
    printerName,
    paperWidthMm: PAPER_WIDTHS_MM.includes(width) ? width : 58,
    printMode: escposRaster.normalizePrintMode(readSettingValue("print_mode", "auto")),
    dotsWidth: readSettingValue("escpos_dots_width", ""),
    escposCut: readSettingValue("escpos_cut", "true") !== "false",
  };
}

// getFocusedWindow() devolvía null cuando ninguna ventana tenía foco y la
// lista salía vacía; se usa la ventana principal como respaldo.
async function listSystemPrinters() {
  const win = BW.getFocusedWindow() ?? BW.getAllWindows()[0];
  return (await win?.webContents.getPrintersAsync?.()) ?? [];
}

// Worker RAW persistente (winspool): ticket ESC/POS, prueba ESC/POS y cajón.
const rawPrinter = escpos.createRawPrinterWorker({
  getTempPath: () => app.getPath("temp"),
  log: (...args) => console.error(...args),
});

const printEngine = printing.createPrintEngine({
  getPrinterConfig,
  listSystemPrinters,
  createPrintWindow: (options) => new BW(options),
  getTempPath: () => app.getPath("temp"),
  sendRaw: (printerName, payload, options) =>
    rawPrinter.send(printerName, payload, options),
  nativeImage,
});

ipcMain.handle("get-printers", async () => {
  try {
    const printers = await listSystemPrinters();
    return printers.map((p) => ({
      name: p.name,
      displayName: p.displayName || p.name,
      description: p.description || "",
      status: p.status ?? 0,
      isDefault: !!p.isDefault,
      // Lo que elegiría el modo "Automático" para esta impresora.
      autoMode: escposRaster.resolveEffectiveMode("auto", p).mode,
    }));
  } catch (error) {
    console.error("[PRINTERS] Error al listar impresoras:", error.message);
    return [];
  }
});

ipcMain.handle("print-receipt", async (event, htmlContent, overrides) =>
  printEngine.printReceipt(htmlContent, overrides),
);

// Prueba ESC/POS en crudo (diagnóstico de dialecto de la impresora):
// mismos datos de impresora/papel que print-receipt, pero en datatype RAW.
ipcMain.handle("print-escpos-test", async (event, overrides) =>
  printEngine.printEscPosTest(overrides),
);

// ─── APERTURA DE CAJON (CASH DRAWER) ─────
// Pulso ESC p por el mismo worker RAW persistente que imprime los tickets
// (compila el Add-Type una vez; los trabajos van en serie).
ipcMain.handle("open-cash-drawer", async () => {
  // Misma resolución que print-receipt: configurada → predeterminada del
  // sistema → primera disponible. El nombre viaja al worker por stdin.
  let target;
  try {
    const { printerName } = getPrinterConfig();
    target = resolvePrinterTarget(await listSystemPrinters(), printerName);
  } catch (error) {
    return { success: false, error: error.message };
  }
  if (!target.name) {
    return {
      success: false,
      error: "No se detectaron impresoras en este equipo",
    };
  }
  const result = await rawPrinter.send(target.name, escpos.CASH_DRAWER_PULSE, {
    docName: "Vendia cajon",
    timeoutMs: 8000,
  });
  return result.ok
    ? { success: true }
    : { success: false, error: result.error || "Error abriendo el cajón" };
});
