const express = require("express");
const crypto = require("crypto");
const { verifyPin } = require("./pins");
const activation = require("./activation");
const scopeDefs = require("./scopes");
const salesCore = require("./sales-core");
const productsCore = require("./products-core");
const dbSchema = require("./db-schema");
const protocol = require("./protocol");
const backupService = require("./backup-service");
const { createChangeStream } = require("./change-stream");
// 3g/C · puerta única: los handlers IPC del Host, su lista blanca y el
// contexto de quién llama.
const ipcRegistry = require("./ipc-registry");
const rpcChannels = require("./rpc-channels");
const rpcContext = require("./rpc-context");

// Serialización canónica para la huella de idempotencia (Entrega 2c-B):
// claves ordenadas en cada nivel, arrays en orden y tipos JSON normales, para
// que el mismo payload con el orden de campos cambiado produzca el mismo hash.
const canonicalStringify = (value) => {
  if (typeof value === "number" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "string") return JSON.stringify(value);
  if (value === null) return "null";
  if (Array.isArray(value)) return `[${value.map(canonicalStringify).join(",")}]`;
  if (typeof value === "object") {
    const keys = Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(String(value));
};
const sha256 = (s) => crypto.createHash("sha256").update(s, "utf8").digest("hex");

const TOKEN_TTL_MS = (() => {
  const v = Number(process.env.API_TOKEN_TTL_MS);
  return Number.isFinite(v) && v > 0 ? v : 10 * 60 * 60 * 1000;
})();
const MAX_LOGIN_ATTEMPTS = 5;
const RATE_WINDOW_MS = 15 * 60 * 1000;

const nomarize = (s) =>
  (s == null ? "" : String(s))
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/ñ/g, "n")
    .replace(/Ñ/g, "N")
    .toLowerCase();

let server = null;
// 3e · túnel SSE Host → caja. Vive con el servidor: startServer lo crea y
// stopServer lo cierra, así que no puede quedar un sonda huérfano entre pruebas.
let changeStream = null;
// 3b · throttle de last_used_at: se escribe como mucho una vez cada 5 minutos.
const LAST_USED_THROTTLE_MS = 5 * 60 * 1000;
const authAttempts = new Map(); // { cashierId: { count, windowStart } }
const pairAttempts = new Map(); // { deviceId: { count, windowStart } }

// 3b · poda de sesiones vencidas al arrancar el servidor.
const purgeExpiredSessions = (db) => {
  try {
    // Las vencidas se conservan 30 días: /api/sales las consulta para saber
    // qué cajeros iniciaron sesión en cada caja (ventas de la cola offline).
    db.prepare("DELETE FROM box_sessions WHERE expires_at <= ?").run(
      Date.now() - 30 * 24 * 60 * 60 * 1000,
    );
  } catch (err) {
    // Tabla ausente en BDs de entregas anteriores: se crea en la migración.
  }
};

const pruneAttempts = (now) => {
  for (const [k, e] of authAttempts) {
    if (now - e.windowStart >= RATE_WINDOW_MS) authAttempts.delete(k);
  }
  for (const [k, e] of pairAttempts) {
    if (now - e.windowStart >= activation.PAIR_RATE_WINDOW_MS) pairAttempts.delete(k);
  }
};

// Middleware de scope sobre el emparejamiento (Entrega 2b).
//
// - Scopes NUEVOS (sales/register/events/backup, Bloques 2c-3): el
//   emparejamiento es obligatorio SIEMPRE, aunque el candado esté apagado.
// - Scopes LEGADOS (catalog/stock, set móvil actual): con el candado apagado o
//   en gracia se comportan EXACTAMENTE como hoy (sin exigir scopes).
//   Con el candado encendido exigen estar emparejado y tener el scope.
const makeRequireScope = (db) => (scope) => (req, res, next) => {
  const deviceId = req.headers["x-device-id"];
  const deviceToken = req.headers["x-device-token"];
  const isNew = scopeDefs.isNewScope(scope);

  if (isNew) {
    if (!activation.isPaired(db, deviceId, deviceToken)) {
      return res.status(403).json({
        success: false,
        needsActivation: true,
        error: "Este dispositivo no está activado para este negocio",
      });
    }
  } else if (activation.isEnabled(db) && !activation.graceActive(db)) {
    if (!activation.isPaired(db, deviceId, deviceToken)) {
      return res.status(403).json({
        success: false,
        needsActivation: true,
        error: "Este dispositivo no está activado para este negocio",
      });
    }
  } else {
    // Candado apagado (o ventana de gracia): set legado idéntico a hoy.
    return next();
  }

  const info = activation.deviceScopes(db, deviceId);
  if (!info.ok || !scopeDefs.scopeAllowed(info.scopes, scope)) {
    return res.status(403).json({
      success: false,
      error: `Permiso insuficiente para ${scope}`,
      scopeRequired: scope,
    });
  }
  req.deviceId = deviceId;
  return next();
};

// Medición · cuánto estuvo trabado el proceso del Host. Mientras está ocupado
// no atiende peticiones, y la caja lo ve como red lenta: con este dato el
// registro de la caja separa una cosa de la otra.
const { monitorEventLoopDelay } = require("perf_hooks");
const LAG_WINDOW_MS = 5000;
const LAG_REPORT_MS = 250;
let lagHistogram = null;
let lagTimer = null;
let lastWindowLagMs = 0;
const currentLagMs = () =>
  Math.round(Math.max(lastWindowLagMs, lagHistogram ? lagHistogram.max / 1e6 : 0));
const startLagMonitor = (onHostLag) => {
  if (lagTimer) return;
  lagHistogram = monitorEventLoopDelay({ resolution: 20 });
  lagHistogram.enable();
  lagTimer = setInterval(() => {
    const maxMs = Math.round(lagHistogram.max / 1e6);
    const p99Ms = Math.round(lagHistogram.percentile(99) / 1e6);
    lastWindowLagMs = maxMs;
    lagHistogram.reset();
    if (maxMs >= LAG_REPORT_MS && typeof onHostLag === "function") {
      try {
        onHostLag({ at: new Date().toISOString(), maxMs, p99Ms });
      } catch (err) {}
    }
  }, LAG_WINDOW_MS);
  lagTimer.unref?.();
};
const stopLagMonitor = () => {
  if (lagTimer) clearInterval(lagTimer);
  lagTimer = null;
  if (lagHistogram) lagHistogram.disable();
  lagHistogram = null;
  lastWindowLagMs = 0;
};

const startServer = async (
  db,
  port = 3456,
  { appVersion, onDataChanged, getLatestBackup, onPairEvent, onHostLag, getCatalogImage } = {},
) => {
  if (server) return { success: true, port };
  startLagMonitor(onHostLag);

  const app = express();
  let replicaSeqStmtCache = null;
  const replicaSeqStmt = () =>
    replicaSeqStmtCache ||
    (replicaSeqStmtCache = db.prepare("SELECT MAX(seq) AS seq FROM change_log"));
  // Medición multicaja · cuánto tarda el Host en contestar cada petición
  // (desde que llega hasta el JSON). La caja lo resta de su tiempo total para
  // separar red de Host. Va primero para incluir el parseo del cuerpo.
  app.use((req, res, next) => {
    const startedAt = performance.now();
    const json = res.json.bind(res);
    res.json = (body) => {
      if (!res.headersSent) {
        res.setHeader("x-host-ms", String(Math.round(performance.now() - startedAt)));
        // Lo más que estuvo trabado el Host en los últimos segundos.
        res.setHeader("x-host-lag", String(currentLagMs()));
        // Paso 1 · hasta qué evento del change_log va el Host al contestar.
        // Tras una escritura la caja espera a tenerlo aplicado antes de leer
        // local: así nunca ve su propia acción "un instante antes".
        try {
          const row = replicaSeqStmt().get();
          res.setHeader("x-replica-seq", String((row && row.seq) || 0));
        } catch (err) {}
      }
      return json(body);
    };
    next();
  });
  // Fase 1 · cuerpo normal hasta 1 MB; /api/rpc admite el import del catálogo
  // (`import-products-content`, hasta 80 MB en base64 dentro del JSON).
  const jsonSmall = express.json({ limit: "1mb" });
  const jsonLarge = express.json({ limit: "120mb" });
  app.use((req, res, next) =>
    req.path === "/api/rpc" ? jsonLarge(req, res, next) : jsonSmall(req, res, next),
  );
  // Bloque 5 · versión de protocolo en CADA llamada de la caja. Distinto major
  // bloquea escrituras con mensaje claro; distinto minor solo viaja como aviso
  // en `x-protocol-warning`. El Host se actualiza primero (electron-updater).
  app.use((req, res, next) => {
    const check = protocol.checkProtocol(req.headers["x-protocol-version"]);
    req.protocolCheck = check;
    if (check.warning) res.setHeader("x-protocol-warning", check.warning);
    next();
  });
  const requireProtocolWrite = (req, res, next) => {
    const check = req.protocolCheck || protocol.checkProtocol(null);
    if (!check.ok) {
      return res.status(409).json({
        success: false,
        code: check.code || "PROTOCOL_MISMATCH",
        error: check.error,
      });
    }
    next();
  };
  // 3c · versión del build, para /api/activation/info.
  const APP_VERSION = appVersion || process.env.npm_package_version || "0.0.0";

  // 3a.i · el gasto de recepción de inventario se pega a la caja del Host.
  const hostDeviceId = dbSchema.ensureHostDeviceId(db);

  // Purga de claves de idempotencia viejas (> 7 días) y sesiones vencidas.
  try {
    // Fase 2 · 30 días: la cola offline de una caja puede tardar en subir y,
    // si la clave ya no existe, un reenvío choca con el folio en vez de
    // recibir la respuesta original.
    db.prepare("DELETE FROM idempotency_keys WHERE created_at < datetime('now', '-30 days')").run();
  } catch (err) {
    // Tabla ausente en BDs de entregas anteriores: se crea en la migración.
  }
  purgeExpiredSessions(db);

  const safe = (handler) => async (req, res) => {
    try {
      await handler(req, res);
    } catch (err) {
      console.error("API error:", err.message);
      res.status(500).json({ success: false, error: "Error interno del servidor" });
    }
  };

  // Escrituras del móvil con `Idempotency-Key` opcional (las versiones viejas
  // de la app no la mandan y siguen funcionando igual). Si la respuesta se
  // pierde y el teléfono reenvía con la misma clave, se devuelve la respuesta
  // guardada en vez de sumar el stock dos veces. `work(req)` es síncrono y
  // devuelve { status, body }; la clave se guarda en la MISMA transacción que
  // la escritura y solo si salió bien (un 4xx no aplicó nada: puede reintentarse).
  // Se preparan al primer uso: en una BD sin migrar, preparar al arrancar
  // tumbaría todo el servidor en vez de solo esta ruta.
  let idemStmts = null;
  const idemStatements = () =>
    idemStmts ||
    (idemStmts = {
      get: db.prepare(
        "SELECT request_hash, response_json, status_code FROM idempotency_keys WHERE device_id = ? AND endpoint = ? AND key = ?",
      ),
      set: db.prepare(
        "INSERT INTO idempotency_keys (device_id, endpoint, key, request_hash, response_json, status_code) VALUES (?, ?, ?, ?, ?, ?)",
      ),
    });
  // Peticiones /api/rpc con Idempotency-Key que todavía están corriendo.
  const rpcInflight = new Map();
  const idempotent = (endpoint, work) => (req, res) => {
    const key = String(req.headers["idempotency-key"] || "").trim();
    if (!key) {
      const out = work(req);
      return res.status(out.status).json(out.body);
    }
    if (key.length > 200)
      return res.status(400).json({ success: false, code: "IDEMPOTENCY_KEY_INVALID", error: "Idempotency-Key inválida" });

    const deviceId = String(req.sessionDeviceId || req.headers["x-device-id"] || "");
    const requestHash = sha256(canonicalStringify({ params: req.params || {}, body: req.body || {} }));
    const stmts = idemStatements();
    const outcome = db.transaction(() => {
      const existing = stmts.get.get(deviceId, endpoint, key);
      if (existing) {
        if (existing.request_hash !== requestHash) return { conflict: true };
        return { replay: true, status: existing.status_code, body: JSON.parse(existing.response_json) };
      }
      const out = work(req);
      if (out.status >= 200 && out.status < 300)
        stmts.set.run(deviceId, endpoint, key, requestHash, JSON.stringify(out.body), out.status);
      return out;
    }).immediate();

    if (outcome.conflict)
      return res.status(422).json({
        success: false,
        code: "IDEMPOTENCY_CONFLICT",
        error: "Idempotency-Key ya usada con un payload diferente",
      });
    if (outcome.replay) res.setHeader("idempotent-replay", "true");
    return res.status(outcome.status).json(outcome.body);
  };

  // ─── CANDADO DE ACTIVACIÓN POR NEGOCIO ─────────────────────────────
  // 3b · la sesión vive en la BD: el token se hashea (sha256) y se busca por
  // hash. Mismo contrato para todos los tipos de dispositivo: 401 si no existe,
  // si está revocado o si venció; 403 es solo de scope/emparejamiento.
  const requireAuth = (req, res, next) => {
    const token = req.headers.authorization;
    if (!token) return res.status(401).json({ success: false, error: "No autorizado" });
    const row = db
      .prepare("SELECT * FROM box_sessions WHERE token_hash = ?")
      .get(activation.hashToken(token));
    if (!row || row.revoked) {
      return res.status(401).json({ success: false, error: "No autorizado" });
    }
    const now = Date.now();
    if (row.expires_at <= now) {
      db.prepare("UPDATE box_sessions SET revoked = 1 WHERE token_hash = ?").run(row.token_hash);
      return res.status(401).json({ success: false, error: "Sesión expirada" });
    }
    // Fase 1 · la sesión es del aparato que hizo login: un token copiado a
    // otro dispositivo no sirve.
    if (row.device_id && String(req.headers["x-device-id"] || "") !== String(row.device_id)) {
      return res.status(401).json({ success: false, error: "No autorizado" });
    }
    // Un cajero desactivado o borrado pierde sus sesiones abiertas.
    const active = db
      .prepare("SELECT 1 FROM cashiers WHERE id = ? AND is_active = 1")
      .get(row.cashier_id);
    if (!active) {
      db.prepare("UPDATE box_sessions SET revoked = 1 WHERE token_hash = ?").run(row.token_hash);
      return res.status(401).json({ success: false, error: "Sesión expirada" });
    }
    // Primer uso de un token: ahora sí se cierran las sesiones anteriores de
    // este cajero en este dispositivo (las que se emitieron antes que ésta).
    if (row.device_id && Number(row.last_used_at) === Number(row.created_at)) {
      db.prepare(
        `UPDATE box_sessions SET revoked = 1
          WHERE cashier_id = ? AND device_id = ? AND revoked = 0 AND created_at < ? AND token_hash <> ?`,
      ).run(row.cashier_id, row.device_id, row.created_at, row.token_hash);
    }
    if (!row.last_used_at || now - row.last_used_at >= LAST_USED_THROTTLE_MS) {
      db.prepare("UPDATE box_sessions SET last_used_at = ? WHERE token_hash = ?").run(
        now,
        row.token_hash,
      );
    }
    req.cashierId = row.cashier_id;
    req.sessionDeviceId = row.device_id;
    next();
  };

  // Un dispositivo debe estar emparejado antes de usar la app. Con el candado
  // apagado (clientes existentes) o durante la ventana de gracia, no bloquea:
  // la migración es transparente y los teléfonos en uso se auto-emparejan.
  const requirePaired = (req, res, next) => {
    if (!activation.isEnabled(db)) return next();
    if (activation.graceActive(db)) return next();
    const deviceId = req.headers["x-device-id"];
    const deviceToken = req.headers["x-device-token"];
    if (activation.isPaired(db, deviceId, deviceToken)) {
      req.deviceId = deviceId;
      return next();
    }
    return res.status(403).json({
      success: false,
      needsActivation: true,
      error: "Este dispositivo no está activado para este negocio",
    });
  };

  // La sonda de descubrimiento (/api/auth con pin "probe") queda pública:
  // es parte de la detección del servidor, no un acceso real.
  const requirePairedExceptProbe = (req, res, next) => {
    if (!req.body || !req.body.id) return next();
    return requirePaired(req, res, next);
  };

  const requireScope = makeRequireScope(db);
  const protect = (scope) => [requireAuth, requireScope(scope)];

  // 3d · autenticación de la CAJA por su token de emparejamiento. Una caja no
  // inicia sesión de cajero (no tiene PIN en ese rol): su identidad es el
  // emparejamiento con el Host. Se exige SIEMPRE, aunque el candado de
  // activación esté apagado, y además el dispositivo debe estar aprobado.
  const requirePairedApproved = (req, res, next) => {
    const deviceId = req.headers["x-device-id"];
    const deviceToken = req.headers["x-device-token"];
    if (!activation.isPaired(db, deviceId, deviceToken)) {
      return res.status(403).json({
        success: false,
        needsActivation: true,
        error: "Este dispositivo no está activado para este negocio",
      });
    }
    const info = activation.deviceScopes(db, deviceId);
    if (!info.ok || info.approved !== true) {
      return res.status(403).json({
        success: false,
        code: "NOT_APPROVED",
        error: "El dispositivo está pendiente de aprobación en el Host",
      });
    }
    req.deviceId = deviceId;
    req.deviceScopes = info.scopes;
    next();
  };

  // Misma comprobación de scope, pero resolviendo contra los scopes del
  // dispositivo emparejado (no contra la sesión de cajero).
  const requireDeviceScope = (scope) => (req, res, next) => {
    if (!scopeDefs.scopeAllowed(req.deviceScopes || [], scope)) {
      return res.status(403).json({
        success: false,
        code: "SCOPE_MISSING",
        scopeRequired: scope,
        error: "El dispositivo no tiene el scope necesario",
      });
    }
    next();
  };

  const protectBox = (scope) => [requirePairedApproved, requireDeviceScope(scope)];

  app.post("/api/auth", requirePairedExceptProbe, requireProtocolWrite, safe((req, res) => {
    const { id, pin } = req.body;

    // Ping de descubrimiento/reconexión del móvil: SOLO comprueba conectividad.
    // No autentica, no emite token y queda fuera del rate limit. No se toca.
    if (!id && pin === "probe") return res.json({ success: true, cashier: null });

    if (!id || !pin) return res.status(400).json({ success: false, error: "ID y PIN requeridos" });

    const now = Date.now();
    pruneAttempts(now);

    const attempt = authAttempts.get(String(id));
    if (
      attempt &&
      now - attempt.windowStart < RATE_WINDOW_MS &&
      attempt.count >= MAX_LOGIN_ATTEMPTS
    ) {
      return res
        .status(429)
        .json({ success: false, error: "Demasiados intentos. Intenta de nuevo en 15 minutos." });
    }

    const cashier = db
      .prepare("SELECT id, name, role, pin, pin_hash, pin_salt FROM cashiers WHERE id = ? AND is_active = 1")
      .get(Number(id));
    const ok =
      cashier &&
      (cashier.pin_hash && cashier.pin_salt
        ? verifyPin(pin, cashier.pin_salt, cashier.pin_hash)
        : cashier.pin === pin);

    if (!ok) {
      const e = attempt || { count: 0, windowStart: now };
      if (now - e.windowStart >= RATE_WINDOW_MS) {
        e.count = 0;
        e.windowStart = now;
      }
      e.count += 1;
      if (e.count >= MAX_LOGIN_ATTEMPTS) e.windowStart = now;
      authAttempts.set(String(id), e);
      return res.status(401).json({ success: false, error: "PIN inválido" });
    }

    authAttempts.delete(String(id));

    // 3b · el token (32 bytes) viaja en claro una sola vez; en la BD solo
    // queda su SHA-256, nunca el valor crudo.
    purgeExpiredSessions(db);
    const token = crypto.randomBytes(32).toString("hex");
    const tokenHash = activation.hashToken(token);
    const devId = req.headers["x-device-id"];
    // La sesión anterior de este (cajero, dispositivo) ya NO se cierra aquí,
    // sino cuando el token nuevo se usa por primera vez (requireAuth). Con red
    // mala la caja pedía login, la respuesta se perdía (TIMEOUT) y el Host ya
    // había revocado la sesión que la caja seguía usando: todo daba 401.
    let deviceType = (req.body && req.body.deviceType) || null;
    try {
      const paired = devId
        ? db.prepare("SELECT device_type FROM paired_devices WHERE device_id = ?").get(devId)
        : null;
      if (paired && paired.device_type) deviceType = paired.device_type;
    } catch (err) {
      // paired_devices ausente: el tipo queda desconocido, no bloquea el login.
    }
    db.prepare(
      `INSERT INTO box_sessions (token_hash, cashier_id, device_id, device_type, created_at, expires_at, last_used_at, revoked)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0)`,
    ).run(tokenHash, cashier.id, devId || null, deviceType, now, now + TOKEN_TTL_MS, now);

    // Auto-emparejamiento silencioso durante la ventana de gracia (única ruta
    // de migración): el PIN correcto ya era el acceso, así que no se pide el
    // código a los dispositivos que ya están en uso. Emite el token del
    // dispositivo para que el teléfono lo recuerde y siga entrando después.
    let pairedToken = null;
    const deviceId = req.headers["x-device-id"];
    if (deviceId) {
      const auto = activation.autoPairIfGrace(db, deviceId, cashier.id, cashier.name);
      if (auto && auto.status === "paired") pairedToken = auto.pairedToken;
    }

    res.json({
      success: true,
      token,
      pairedToken,
      cashier: { id: cashier.id, name: cashier.name, role: cashier.role },
    });
  }));

  app.get("/api/cashiers", requireScope(scopeDefs.SCOPE.CATALOG_READ), safe((req, res) => {
    const cashiers = db.prepare("SELECT id, name, is_active FROM cashiers ORDER BY name").all();
    res.json({ success: true, cashiers });
  }));

  // Detalle completo de cajeros: solo con token válido.
  app.get("/api/cashiers/full", protect(scopeDefs.SCOPE.CATALOG_READ), safe((req, res) => {
    const cashiers = db.prepare("SELECT id, name, role, is_active FROM cashiers ORDER BY name").all();
    res.json({ success: true, cashiers });
  }));

  // IMPORTANT: /search must come BEFORE :barcode or Express matches "search" as barcode
  app.get("/api/products/search", protect(scopeDefs.SCOPE.CATALOG_READ), safe((req, res) => {
    const { q } = req.query;
    if (!q || q.trim().length < 1) return res.json({ success: true, products: [] });

    const term = `%${nomarize(q.trim())}%`;
    const rawTerm = `%${q.trim()}%`;
    const products = db.prepare(`
      SELECT id, barcode, name, price, stock, cost_price, sale_unit, min_stock, box_qty, box_price, pack_qty, pack_price
      FROM products
      WHERE (nomar(name) LIKE ? OR barcode LIKE ?) AND is_active = 1
      ORDER BY name LIMIT 30
    `).all(term, rawTerm);

    res.json({ success: true, products });
  }));

  const productImage = (product) =>
    product.image_path || (product.barcode ? getCatalogImage?.(product.barcode) : null) || null;

  app.get("/api/products/:id/image", protect(scopeDefs.SCOPE.CATALOG_READ), safe((req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) {
      return res.status(400).json({ success: false, error: "Producto inválido" });
    }
    const product = db.prepare("SELECT barcode, image_path FROM products WHERE id = ? AND is_active = 1").get(id);
    if (!product) return res.status(404).json({ success: false, error: "Producto no encontrado" });
    res.json({ success: true, image: productImage(product) });
  }));

  app.get("/api/products/:barcode", protect(scopeDefs.SCOPE.CATALOG_READ), safe((req, res) => {
    const product = db.prepare(`
      SELECT p.*, c.name as category_name, s.name as supplier_name
      FROM products p
      LEFT JOIN categories c ON p.category_id = c.id
      LEFT JOIN suppliers s ON p.supplier_id = s.id
      WHERE p.barcode = ? AND p.is_active = 1
    `).get(req.params.barcode);

    if (!product) return res.status(404).json({ success: false, error: "Producto no encontrado" });
    res.json({ success: true, product: { ...product, image_path: productImage(product) } });
  }));

  app.post("/api/products", protect(scopeDefs.SCOPE.CATALOG_WRITE), requireProtocolWrite, safe(idempotent("POST /api/products", (req) => {
    const { barcode, name, cost_price, price, sale_unit, category_id, min_stock, stock, box_qty, box_price } = req.body;
    const productName = typeof name === "string" ? name.trim() : "";
    if (!productName) return { status: 400, body: { success: false, error: "Nombre requerido" } };

    const exists = db.prepare("SELECT id FROM products WHERE barcode = ?").get(barcode);
    if (exists) return { status: 409, body: { success: false, error: "Ya existe un producto con ese código" } };

    // Granel (kilos) con sus decimales: parseInt dejaba 0.5 kg en 0. Las piezas,
    // enteras como siempre.
    const isWeight = (sale_unit || "piece") === "weight";
    const toQty = (v) =>
      isWeight ? Math.round((parseFloat(v) || 0) * 1000) / 1000 : parseInt(v) || 0;
    const stockNum = toQty(stock);
    const minStock =
      toQty(min_stock) > 0
        ? toQty(min_stock)
        : Math.max(1, Math.floor(stockNum * 0.4));

    const result = db.prepare(`
      INSERT INTO products (barcode, name, search_name, cost_price, price, sale_unit, stock, category_id, min_stock, is_active, box_qty, box_price)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
    `).run(
      barcode || null,
      productName,
      nomarize(productName),
      cost_price || 0,
      price || 0,
      sale_unit || "piece",
      stockNum,
      category_id || null,
      minStock,
      parseInt(box_qty) || 0,
      parseFloat(box_price) || 0
    );

    const product = db.prepare("SELECT id, barcode, name, price, stock, cost_price, sale_unit, box_qty, box_price, pack_qty, pack_price FROM products WHERE id = ?").get(result.lastInsertRowid);
    if (typeof onDataChanged === "function") onDataChanged(["products"], {});
    return { status: 200, body: { success: true, product, message: "Producto registrado correctamente" } };
  })));

  // ─── Editar / dar de baja desde el móvil: solo administradores ─────────────
  const isAdmin = (req) =>
    !!db.prepare("SELECT 1 FROM cashiers WHERE id = ? AND is_active = 1 AND role = 'admin'").get(req.cashierId);
  const ADMIN_ONLY = { status: 403, body: { success: false, code: "FORBIDDEN", error: "Solo un administrador puede hacer esto" } };
  const MOBILE_PRODUCT_COLS =
    "p.id, p.barcode, p.name, p.price, p.stock, p.cost_price, p.sale_unit, p.min_stock, p.box_qty, p.box_price, p.pack_qty, p.pack_price, c.name AS category_name, s.name AS supplier_name";
  const mobileProduct = (id) =>
    db.prepare(`
      SELECT ${MOBILE_PRODUCT_COLS}
      FROM products p
      LEFT JOIN categories c ON p.category_id = c.id
      LEFT JOIN suppliers s ON p.supplier_id = s.id
      WHERE p.id = ?
    `).get(id);

  // Campos que el móvil puede cambiar. Unidad, piezas por caja/paquete, stock,
  // promociones y precios de mayoreo se quedan en el escritorio.
  const EDITABLE = {
    name: (v) => String(v || "").trim(),
    barcode: (v) => String(v || "").trim(),
    price: (v) => parseFloat(v),
    cost_price: (v) => parseFloat(v),
    box_price: (v) => parseFloat(v),
    pack_price: (v) => parseFloat(v),
    min_stock: (v) => parseFloat(v),
  };

  app.patch("/api/products/:id", protect(scopeDefs.SCOPE.CATALOG_WRITE), requireProtocolWrite, safe(idempotent("PATCH /api/products/:id", (req) => {
    if (!isAdmin(req)) return ADMIN_ONLY;
    const id = parseInt(req.params.id);
    const current = db.prepare("SELECT * FROM products WHERE id = ? AND is_active = 1").get(id);
    if (!current) return { status: 404, body: { success: false, error: "Producto no encontrado" } };

    const changes = {};
    for (const [key, parse] of Object.entries(EDITABLE)) {
      if (!(key in (req.body || {}))) continue;
      const v = parse(req.body[key]);
      if (typeof v === "number" && (!Number.isFinite(v) || v < 0))
        return { status: 400, body: { success: false, error: `Valor inválido en ${key}` } };
      changes[key] = v;
    }
    if ("name" in changes && !changes.name)
      return { status: 400, body: { success: false, error: "Nombre requerido" } };

    // productsCore.update escribe la fila completa: se parte del producto y sus
    // precios de mayoreo actuales para no borrar lo que el móvil no edita.
    const prices = db.prepare("SELECT type, qty, price, unit FROM product_prices WHERE product_id = ?").all(id);
    const out = productsCore.update(db, id, { ...current, prices, ...changes, stock: undefined });
    if (!out.success) return { status: out.code === "BARCODE_TAKEN" ? 409 : 400, body: out };

    if (typeof onDataChanged === "function") onDataChanged(["products"], {});
    return { status: 200, body: { success: true, product: mobileProduct(id), message: "Producto actualizado" } };
  })));

  // Baja lógica, igual que el escritorio: el historial y las ventas lo conservan.
  app.delete("/api/products/:id", protect(scopeDefs.SCOPE.CATALOG_WRITE), requireProtocolWrite, safe(idempotent("DELETE /api/products/:id", (req) => {
    if (!isAdmin(req)) return ADMIN_ONLY;
    const id = parseInt(req.params.id);
    const info = db.prepare("UPDATE products SET is_active = 0 WHERE id = ? AND is_active = 1").run(id);
    if (!info.changes) return { status: 404, body: { success: false, error: "Producto no encontrado" } };
    if (typeof onDataChanged === "function") onDataChanged(["products"], {});
    return { status: 200, body: { success: true, message: "Producto eliminado" } };
  })));

  app.patch("/api/products/:id/stock", protect(scopeDefs.SCOPE.STOCK_WRITE), requireProtocolWrite, safe(idempotent("PATCH /api/products/:id/stock", (req) => {
    const { quantity, notes, cost, supplierId, registerExpense, updateCostPrice } = req.body;
    const id = parseInt(req.params.id);

    const product = db.prepare("SELECT * FROM products WHERE id = ? AND is_active = 1").get(id);
    if (!product) return { status: 404, body: { success: false, error: "Producto no encontrado" } };

    // Validación estricta: número finito > 0; entero salvo unidades de peso.
    const qty = Number(quantity);
    const isWeight = product.sale_unit === "weight";
    const valid =
      Number.isFinite(qty) && qty > 0 && (isWeight ? true : Number.isInteger(qty));
    if (!valid) return { status: 400, body: { success: false, error: "Cantidad inválida" } };

    const runTxn = db.transaction(() => {
      const enteredCost = parseFloat(cost) || 0;
      const isBox =
        (product.sale_unit === "box" || product.sale_unit === "package" || product.sale_unit === "boxpack") &&
        product.box_qty > 0;
      // The user enters the TOTAL cost of this purchase; if empty, use cost_price × quantity
      const totalCost =
        enteredCost > 0
          ? enteredCost
          : isBox
            ? ((product.cost_price || 0) / product.box_qty) * qty
            : (product.cost_price || 0) * qty;

      // Optional cost price update (the user confirmed the new unit/box cost)
      let costChange = null;
      if (req.body.updateCostPrice !== undefined && !isNaN(parseFloat(req.body.updateCostPrice))) {
        const rounded = Math.round((parseFloat(req.body.updateCostPrice) + Number.EPSILON) * 100) / 100;
        db.prepare("UPDATE products SET cost_price = ? WHERE id = ?").run(rounded, id);
        costChange = { prev: product.cost_price || 0, set: rounded };
      }

      const supplier = supplierId
        ? db.prepare("SELECT id, name FROM suppliers WHERE id = ?").get(supplierId)
        : null;
      const supplierName = supplier?.name || null;

      db.prepare("UPDATE products SET stock = stock + ? WHERE id = ?")
        .run(qty, id);
      db.prepare(`
        INSERT INTO stock_movements (product_id, type, quantity, cost, reference, notes, cashier_id, supplier_id, prev_cost_price, set_cost_price)
        VALUES (?, 'in', ?, ?, 'App móvil', ?, ?, ?, ?, ?)
      `).run(
        id, qty, totalCost,
        supplierName ? `Compra de inventario — ${supplierName}` : (notes || "Movil"),
        req.cashierId || null, supplier ? supplier.id : null,
        costChange ? costChange.prev : null, costChange ? costChange.set : null,
      );

      // Register cost as expense (even if no cash register is open)
      // unless the user opted to not deduct from the register (registerExpense=false).
      if (registerExpense !== false && totalCost > 0) {
        const openReg = db.prepare("SELECT id FROM cash_register WHERE status = 'open' AND device_id = ? ORDER BY id DESC LIMIT 1").get(hostDeviceId);
        if (openReg) {
          db.prepare("UPDATE cash_register SET expenses = COALESCE(expenses, 0) + ? WHERE id = ?").run(totalCost, openReg.id);
        }
        const reason = supplierName
          ? `Compra de ${product.name} — ${supplierName}`
          : `Compra de inventario: ${product.name}`;
        db.prepare("INSERT INTO cash_register_expenses (register_id, amount, reason, product_id, quantity) VALUES (?, ?, ?, ?, ?)")
          .run(openReg ? openReg.id : null, totalCost, reason, id, qty);
      }

      return db.prepare("SELECT id, barcode, name, price, stock, cost_price, sale_unit, category_id, min_stock, box_qty, box_price, pack_qty, pack_price FROM products WHERE id = ?").get(id);
    });

    const updated = runTxn();
    return { status: 200, body: { success: true, product: updated, message: "Stock actualizado correctamente" } };
  })));

  app.get("/api/categories", protect(scopeDefs.SCOPE.CATALOG_READ), safe((req, res) => {
    const categories = db.prepare("SELECT id, name FROM categories ORDER BY name").all();
    res.json({ success: true, categories });
  }));

  // Health-check sin autenticación para el indicador de conexión del móvil.
  // 3c · además declara el protocolo, para que una caja sepa si es compatible.
  app.get("/api/health", safe((req, res) => {
    res.json({
      success: true,
      ok: true,
      protocol_version: protocol.PROTOCOL_VERSION,
      min_supported: protocol.MIN_SUPPORTED,
      // Fase 3 · la caja que va a promoverse lo usa para saber si el Host
      // sigue vivo; también sirve para diagnosticar la versión instalada.
      host_device_id: hostDeviceId,
      host_epoch: dbSchema.ensureHostEpoch(db),
      app_version: APP_VERSION,
      // Fase 4 · ocupado (import masivo) ≠ caído.
      host_busy: changeStream ? changeStream.stats().busy || null : null,
    });
  }));

  // 3c · identidad pública mínima del Host (sin secretos): la caja la usa para
  // comprobar a qué Host se conectó antes de emparejar.
  app.get("/api/activation/info", safe((req, res) => {
    res.json({
      success: true,
      protocol_version: protocol.PROTOCOL_VERSION,
      min_supported: protocol.MIN_SUPPORTED,
      app_version: APP_VERSION,
      host_device_id: hostDeviceId,
    });
  }));

  // 3c · estado del emparejamiento de UN dispositivo (la caja que sondea).
  // Se autentica solo con los headers de emparejamiento: no exige scopes de
  // ventas, así que sirve estando pendiente. Un dispositivo REVOCADO sí puede
  // leer su estado (para saber que fue revocado), pero nada más.
  app.get("/api/activation/status", safe((req, res) => {
    const deviceId = req.headers["x-device-id"];
    const deviceToken = req.headers["x-device-token"];
    const row =
      deviceId && deviceToken
        ? db
            .prepare("SELECT paired_token_hash, device_code, approved, revoked FROM paired_devices WHERE device_id = ?")
            .get(deviceId)
        : null;
    const okToken =
      row && activation.timingSafe(activation.hashToken(deviceToken), row.paired_token_hash);
    if (!okToken) {
      return res.status(403).json({
        success: false,
        needsActivation: true,
        error: "Este dispositivo no está activado para este negocio",
      });
    }
    // Bloque 5 · administración de cajas: la caja reporta su cola pendiente.
    const pendingReported = Number(req.headers["x-pending-sales"]);
    if (Number.isFinite(pendingReported) && pendingReported >= 0) {
      db.prepare(
        "UPDATE paired_devices SET pending_sync = ? WHERE device_id = ?",
      ).run(Math.floor(pendingReported), deviceId);
    }
    res.json({
      success: true,
      approved: Number(row.approved) === 1,
      revoked: Number(row.revoked) === 1,
      device_code: row.device_code || null,
      host_device_id: hostDeviceId,
      protocol_version: protocol.PROTOCOL_VERSION,
    });
  }));

  // ─── Réplica Host → caja (Entrega 3d) ────────────────────────────────────
  // Qué columnas salen lo decide un solo sitio: db-schema.replicaPlan. Los
  // costos NO se replican (quedan 0 en la caja) y los PINs tampoco.
  const replicaPlan = dbSchema.replicaPlan(db);
  // 3e · «¿esta fila está en el conjunto replicable?». Se deriva del mismo
  // descriptor que los triggers, así que el filtro del snapshot, el de
  // /changes y el del log son siempre idénticos.
  const replicaWhere = (tbl, ref) => {
    const f = dbSchema.replicaFilterSql(tbl, ref);
    return f ? ` AND ${f}` : "";
  };
  const maxSeq = () =>
    db.prepare(`SELECT COALESCE(MAX(seq),0) s FROM ${dbSchema.CHANGE_LOG_TABLE}`).get().s;
  // Fase 3 · identidad de ESTA base. Se renueva al promover una caja o
  // restaurar un respaldo (ver dbSchema.renewHostEpoch): el log y los
  // cursores de las cajas dejan de corresponder y se les pide resync.
  const hostEpoch = () => dbSchema.ensureHostEpoch(db);
  const epochChanged = (req) => {
    const theirs = String(req.headers["x-host-epoch"] || "");
    return theirs !== "" && theirs !== hostEpoch();
  };
  // Primer seq que aún existe en el log. Sólo la compactación crea un hueco:
  // el marker `change_log_first_seq` es lo único que puede hacer que un `since`
  // legítimo (p. ej. 0 en una BD recién instalada) ya no sea servible.
  const firstSeq = () => Number(activation.getSetting(db, "change_log_first_seq") || 0);
  const readRow = (tbl, rowId) => {
    const cols = replicaPlan[tbl];
    if (!cols) return null;
    if (tbl === "settings") {
      if (!dbSchema.REPLICATED_SETTINGS_KEYS.includes(rowId)) return null;
      return db.prepare(`SELECT key, value FROM settings WHERE key = ?`).get(rowId) || null;
    }
    return (
      db
        .prepare(`SELECT ${cols.join(", ")} FROM ${tbl} WHERE id = ?${replicaWhere(tbl, tbl)}`)
        .get(rowId) || null
    );
  };
  // Cursor de snapshot: `settings` pagina por su `key` (texto) y sólo entrega
  // las claves replicadas (el resto —tokens, códigos— nunca sale del Host).
  const pageOf = (table, cursor, limit) => {
    const cols = replicaPlan[table];
    if (table === "settings") {
      const rows = db
        .prepare(
          `SELECT key, value FROM settings WHERE key > ? AND key IN (${dbSchema
            .REPLICATED_SETTINGS_KEYS.map(() => "?")
            .join(",")}) ORDER BY key LIMIT ?`,
        )
        .all(String(cursor || ""), ...dbSchema.REPLICATED_SETTINGS_KEYS, limit);
      return { rows, next: rows.length ? rows[rows.length - 1].key : String(cursor || "") };
    }
    const rows = db
      .prepare(
        `SELECT ${cols.join(", ")} FROM ${table} WHERE id > ?${replicaWhere(table, table)} ORDER BY id LIMIT ?`,
      )
      .all(Number(cursor) || 0, limit);
    return { rows, next: rows.length ? rows[rows.length - 1].id : Number(cursor) || 0 };
  };

  // Fase 1 · el hash del PIN sólo viaja a cajas (lo usan para el login sin
  // red). Un celular con catalog:read no lo recibe: con PIN de 4 dígitos se
  // podría probar entero fuera de línea.
  const PIN_COLUMNS = ["pin_hash", "pin_salt"];
  const canReceivePins = (req) =>
    scopeDefs.scopeAllowed(req.deviceScopes || [], scopeDefs.SCOPE.SALES_WRITE);
  const redactRow = (req, table, row) => {
    if (table !== "cashiers" || !row || canReceivePins(req)) return row;
    const copy = { ...row };
    for (const c of PIN_COLUMNS) if (c in copy) copy[c] = null;
    return copy;
  };

  // 3e · túnel SSE. Arranca con el servidor y se cierra con él.
  changeStream = createChangeStream({
    db,
    changeLogTable: dbSchema.CHANGE_LOG_TABLE,
    getSetting: (key) => activation.getSetting(db, key),
  });
  changeStream.start();

  // Descarga inicial por tabla: cursor + snapshot_seq estable (la caja reenvía
  // el seq de la primera página para que el corte no se desplace al paginar).
  app.get("/api/replica/snapshot", protectBox(scopeDefs.SCOPE.CATALOG_READ), safe((req, res) => {
    const table = String(req.query.table || "");
    const cols = replicaPlan[table];
    if (!cols) {
      return res.status(400).json({
        success: false,
        code: "REPLICA_TABLE_UNKNOWN",
        error: `Tabla no replicable: ${table}`,
      });
    }
    const limit = Math.min(Math.max(Number(req.query.limit) || 2000, 1), 5000);
    const cursor = req.query.cursor === undefined ? 0 : req.query.cursor;
    const snapshotSeq = Number(req.query.snapshot_seq) || maxSeq();
    const page = pageOf(table, cursor, limit);
    const rows = page.rows.map((row) => redactRow(req, table, row));
    const next = page.next;
    // El total tiene que contar lo que realmente se entrega: con 3e, los
    // productos de catálogo no viajan, así que no cuentan.
    const total =
      table === "settings"
        ? db
            .prepare(
              `SELECT COUNT(*) c FROM settings WHERE key IN (${dbSchema
                .REPLICATED_SETTINGS_KEYS.map(() => "?")
                .join(",")})`,
            )
            .get(...dbSchema.REPLICATED_SETTINGS_KEYS).c
        : db.prepare(`SELECT COUNT(*) c FROM ${table} WHERE 1=1${replicaWhere(table, table)}`).get().c;
    res.json({
      success: true,
      table,
      columns: cols,
      snapshot_seq: snapshotSeq,
      host_epoch: hostEpoch(),
      total,
      rows,
      next_cursor: next,
      has_more: rows.length === limit,
    });
  }));

  // Delta paginado con filas completas. Si el hueco pedido ya no existe en el
  // log (compactado), se pide resync completo.
  app.get("/api/replica/changes", protectBox(scopeDefs.SCOPE.CATALOG_READ), safe((req, res) => {
    const since = Number(req.query.since) || 0;
    const limit = Math.min(Math.max(Number(req.query.limit) || 500, 1), 2000);
    const boundary = firstSeq();
    if (epochChanged(req)) {
      return res.json({
        success: false,
        code: "HOST_EPOCH_CHANGED",
        resync: true,
        error: "La base del Host cambió (promoción o respaldo restaurado): hay que volver a descargar el snapshot",
      });
    }
    if (since < boundary) {
      return res.json({
        success: false,
        code: "LOG_COMPACTED",
        resync: true,
        first_seq: boundary,
        error: "El tramo pedido ya no está en el log: hay que volver a descargar el snapshot",
      });
    }
    const raw = db
      .prepare(
        `SELECT seq, tbl, row_id, op, ts FROM ${dbSchema.CHANGE_LOG_TABLE} WHERE seq > ? ORDER BY seq LIMIT ?`,
      )
      .all(since, limit);
    const changes = raw
      .map((c) => {
        // Claves de settings que la caja no necesita: ni se envían ni generan
        // un borrado (los triggers ya las filtran, esto es defensa en profundidad).
        if (c.tbl === "settings" && !dbSchema.REPLICATED_SETTINGS_KEYS.includes(c.row_id)) {
          return null;
        }
        if (c.op !== "upsert") return { ...c, row: null };
        // La fila se borró después de loguearse: mejor entregarla como borrado.
        const row = redactRow(req, c.tbl, readRow(c.tbl, c.row_id));
        return row ? { ...c, row } : { ...c, op: "delete", row: null };
      })
      .filter(Boolean);
    const lastSeq = raw.length ? raw[raw.length - 1].seq : since;
    res.json({
      success: true,
      changes,
      next_seq: lastSeq,
      has_more: raw.length === limit,
      first_seq: boundary,
      snapshot_seq: maxSeq(),
    });
  }));

  // 3f · Tumba-sigilos. A diferencia de `change_log` esta tabla NO se
  // compacta: es la vía de reconciliación cuando a la caja le queda algún
  // `delete` sin aplicar o cuando el tramo del log ya ni se puede pedir.
  // El cursor va compuesto porque `ts` resuelve a segundos: varias tumba-sigilos
  // pueden compartirlo y paginar sólo por `ts` haría saltar filas al cortar en
  // mitad de un segundo, justo el fallo silencioso que esta tabla viene a evitar.
  app.get("/api/replica/tombstones", protectBox(scopeDefs.SCOPE.CATALOG_READ), safe((req, res) => {
    const sinceTs = Number(req.query.since_ts) || 0;
    const sinceTbl = String(req.query.since_tbl || "");
    const sinceRow = String(req.query.since_row_id || "");
    const limit = Math.min(Math.max(Number(req.query.limit) || 500, 1), 2000);
    const rows = db
      .prepare(
        `SELECT tbl, row_id, ts FROM ${dbSchema.TOMBSTONE_TABLE} ` +
          `WHERE ts > ? OR (ts = ? AND (tbl > ? OR (tbl = ? AND row_id > ?))) ` +
          `ORDER BY ts, tbl, row_id LIMIT ?`,
      )
      .all(sinceTs, sinceTs, sinceTbl, sinceTbl, sinceRow, limit);
    const last = rows[rows.length - 1];
    res.json({
      success: true,
      tombstones: rows,
      has_more: rows.length === limit,
      next: last ? { ts: last.ts, tbl: last.tbl, row_id: last.row_id } : null,
    });
  }));

  // Bloque 6 · una caja designada recibe el respaldo más reciente del Host.
  // Sólo el dispositivo configurado (`backup_receiver_device_id`) puede
  // bajarlo, y debe tener el scope backup:receive (cajas desktop_box).
  app.get(
    "/api/backup/latest",
    protectBox(scopeDefs.SCOPE.BACKUP_RECEIVE),
    safe((req, res) => {
      const receiver =
        activation.getSetting(db, "backup_receiver_device_id") || "";
      if (!receiver) {
        return res.status(409).json({
          success: false,
          code: "NO_BACKUP_RECEIVER",
          error: "El Host no tiene una caja designada para respaldos",
        });
      }
      if (String(req.deviceId) !== String(receiver)) {
        return res.status(403).json({
          success: false,
          code: "NOT_BACKUP_RECEIVER",
          error: "Esta caja no es la designada para recibir respaldos",
        });
      }
      const latest =
        typeof getLatestBackup === "function" ? getLatestBackup() : null;
      if (!latest) return res.status(204).end();
      return res.json({
        success: true,
        name: latest.name,
        size: latest.buffer.length,
        sha256: backupService.sha256Buffer(latest.buffer),
        contentBase64: latest.buffer.toString("base64"),
      });
    }),
  );

  // 3e · Túnel de eventos. La caja se conecta una vez y recibe el pulso del
  // Host sin sondear; si se cae, `EventSource` reconecta solo y reenvía
  // `Last-Event-ID`, que es todo el estado que hace falta para reanudar.
  app.get("/api/events", protectBox(scopeDefs.SCOPE.EVENTS_SUBSCRIBE), (req, res) => {
    // Si el dispositivo no tiene el scope, protectBox ya respondió 403. Llegar
    // aquí significa caja emparejada y aprobada.
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      // `no-transform` evita que algún proxy comprima o retenga el flujo.
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      // nginx y compañía bufferizan por defecto: esto les dice que pasen el
      // flujo tal cual.
      "X-Accel-Buffering": "no",
    });
    // Sin Nagle: los frames son pequeños y el retardo de 40 ms se nota en
    // tiempo real.
    res.socket?.setNoDelay?.(true);
    res.socket?.setKeepAlive?.(true);
    res.flushHeaders?.();

    // `Last-Event-ID` es la forma estándar; `?since=` cubre a los clientes que
    // no sean EventSource (una caja que quiera apuntarlo a mano).
    const lastEventId = req.headers["last-event-id"];
    changeStream.subscribe({
      res,
      lastEventId,
      since: req.query.since,
      forceResync: epochChanged(req) ? "HOST_EPOCH_CHANGED" : null,
      deviceId: req.deviceId || null,
    });
    // Importante: Express no debe cerrar la petición al terminar el handler.
    // No llamamos a res.json ni a next(): el flujo vive hasta que la caja se
    // desconecta (dispara `close` y el cliente sale del conjunto).
  });

  // Escaneos/recepciones de hoy del cajero actual (origen App móvil).
  app.get("/api/stock/history/today", protect(scopeDefs.SCOPE.STOCK_READ), safe((req, res) => {
    const movements = db
      .prepare(`
        SELECT m.id, m.product_id, m.quantity, m.cost, m.created_at, m.notes,
               p.name, p.sale_unit
        FROM stock_movements m
        JOIN products p ON p.id = m.product_id
        WHERE m.type = 'in'
          AND m.reference = 'App móvil'
          AND m.reverted_by IS NULL
          AND m.cashier_id = ?
          AND date(m.created_at, 'localtime') = date('now', 'localtime')
        ORDER BY m.id DESC
      `)
      .all(req.cashierId);
    res.json({ success: true, movements });
  }));

  // Deshacer un movimiento de recepción hecho desde el móvil.
  app.delete("/api/stock/movements/:movementId", protect(scopeDefs.SCOPE.STOCK_WRITE), requireProtocolWrite, safe(idempotent("DELETE /api/stock/movements/:movementId", (req) => {
    const id = parseInt(req.params.movementId);
    const movement = db
      .prepare("SELECT id, product_id, quantity, cost, type, reference, cashier_id, prev_cost_price, set_cost_price, reverted_by FROM stock_movements WHERE id = ?")
      .get(id);
    if (!movement)
      return { status: 404, body: { success: false, error: "Movimiento no encontrado" } };
    if (movement.type !== "in" || movement.reference !== "App móvil")
      return { status: 400, body: { success: false, error: "Este movimiento no se puede deshacer desde la app móvil" } };
    if (movement.cashier_id != null && String(movement.cashier_id) !== String(req.cashierId))
      return { status: 403, body: { success: false, error: "No autorizado para deshacer este movimiento" } };
    if (movement.reverted_by != null)
      return { status: 409, body: { success: false, error: "Este movimiento ya se deshizo" } };

    // Si ya salieron piezas de esta entrada, restarla dejaría el stock mal: se
    // pide ajustarlo desde el escritorio en vez de esconder la diferencia.
    const current = db.prepare("SELECT stock, cost_price FROM products WHERE id = ?").get(movement.product_id);
    if (!current || (current.stock || 0) < movement.quantity)
      return {
        status: 409,
        body: {
          success: false,
          error: `Solo quedan ${current ? current.stock || 0 : 0} pz y esta entrada fue de ${movement.quantity}. Ajusta el stock desde el escritorio.`,
        },
      };

    // Deshacer no borra: deja una salida que lo explica y marca la entrada.
    db.transaction(() => {
      db.prepare("UPDATE products SET stock = stock - ? WHERE id = ?").run(movement.quantity, movement.product_id);
      const reversal = db.prepare(`
        INSERT INTO stock_movements (product_id, type, quantity, cost, reference, notes, cashier_id)
        VALUES (?, 'out', ?, ?, 'App móvil', ?, ?)
      `).run(movement.product_id, movement.quantity, movement.cost || 0, `Deshecho: entrada #${movement.id}`, req.cashierId || null);
      db.prepare("UPDATE stock_movements SET reverted_by = ? WHERE id = ?").run(reversal.lastInsertRowid, movement.id);
      // El costo vuelve al anterior solo si sigue siendo el que puso esta entrada.
      if (movement.set_cost_price != null && Math.abs((current.cost_price || 0) - movement.set_cost_price) < 0.005)
        db.prepare("UPDATE products SET cost_price = ? WHERE id = ?").run(movement.prev_cost_price || 0, movement.product_id);
    })();

    const product = db
      .prepare("SELECT id, barcode, name, price, stock, cost_price, sale_unit, box_qty, box_price, pack_qty, pack_price, min_stock FROM products WHERE id = ?")
      .get(movement.product_id);
    return { status: 200, body: { success: true, product, message: "Movimiento deshecho" } };
  })));

  // Recepción en lote desde la app móvil: aplica varios productos en una transacción.
  app.post("/api/products/stock/batch", protect(scopeDefs.SCOPE.STOCK_WRITE), requireProtocolWrite, safe(idempotent("POST /api/products/stock/batch", (req) => {
    const items = Array.isArray(req.body.items) ? req.body.items : null;
    if (!items || items.length === 0)
      return { status: 400, body: { success: false, error: "La lista de productos está vacía" } };

    const issues = [];
    let applied = 0;

    const runBatch = db.transaction(() => {
      for (const it of items) {
        const pid = parseInt(it.product_id);
        const product = db.prepare("SELECT * FROM products WHERE id = ? AND is_active = 1").get(pid);
        if (!product) {
          issues.push({ product_id: pid, error: "Producto no encontrado" });
          continue;
        }
        const qty = Number(it.quantity);
        const isWeight = product.sale_unit === "weight";
        const valid = Number.isFinite(qty) && qty > 0 && (isWeight ? true : Number.isInteger(qty));
        if (!valid) {
          issues.push({ product_id: pid, name: product.name, error: "Cantidad inválida" });
          continue;
        }
        const enteredCost = parseFloat(it.cost) || 0;
        const isBox =
          (product.sale_unit === "box" || product.sale_unit === "package" || product.sale_unit === "boxpack") && product.box_qty > 0;
        const totalCost =
          enteredCost > 0
            ? enteredCost
            : isBox
              ? ((product.cost_price || 0) / product.box_qty) * qty
              : (product.cost_price || 0) * qty;

        db.prepare("UPDATE products SET stock = stock + ? WHERE id = ?").run(qty, pid);
        db.prepare(`
          INSERT INTO stock_movements (product_id, type, quantity, cost, reference, notes, cashier_id, supplier_id)
          VALUES (?, 'in', ?, ?, 'App móvil', ?, ?, ?)
        `).run(pid, qty, totalCost, it.notes || "Recepción en lote", req.cashierId || null, null);
        applied += 1;
      }
    });

    runBatch();

    if (issues.length > 0 && applied === 0)
      return { status: 400, body: { success: false, error: "Ningún producto pudo aplicarse", issues } };

    const appliedIds = items
      .map((it) => parseInt(it.product_id))
      .filter((pid) => !issues.some((i) => i.product_id === pid));
    const products = appliedIds.length
      ? db
          .prepare(`SELECT id, barcode, name, price, stock, cost_price, sale_unit, box_qty, box_price, pack_qty, pack_price FROM products WHERE id IN (${appliedIds.map(() => "?").join(",")})`)
          .all(...appliedIds)
      : [];

    return { status: 200, body: { success: true, applied, issues, products } };
  })));

  // Venta desde el desktop_box (Entrega 2c-B). El parser global de body no se
  // toca: el límite virtual de 256KB se aplica aquí y el tope real de líneas
  // vive en el núcleo (MAX_CART_LINES). La huella de idempotencia se calcula
  // sobre una serialización canónica (claves ordenadas) de los campos del
  // cliente; la identidad del cajero siempre viene del token, nunca del body.
  // ─── 3g/C · PUERTA ÚNICA: la caja pide handlers del Host ──────────────────
  //
  // Un handler de `ipcMain` no sabe si lo está llamando el renderer local o
  // una caja remota, y justamente eso es lo que hay que arreglar. Aquí la
  // petición se ejecuta DENTRO de un contexto con el device_id del que llama,
  // así que `currentDeviceId()` en el handler devuelve la caja de la que vino
  // y no el Host: eso es lo que impide que dos cajas se cuelen los registros
  // la una a la otra.
  //
  // Tres filtros, en este orden:
  //   1. identidad de la caja + su scope (protectBox),
  //   2. sesión de cajero viva (requireAuth) — abrir caja es un acto de cajero,
  //   3. lista blanca de canales (rpc-channels) — todo lo demás se rechaza
  //      aunque el handler exista en el Host.
  const protectRpc = [
    requirePairedApproved,
    requireAuth,
    requireDeviceScope(scopeDefs.SCOPE.REGISTER_ALL),
  ];

  app.post("/api/rpc", protectRpc, requireProtocolWrite, safe(async (req, res) => {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const channel = String(body.channel || "");
    const args = Array.isArray(body.args) ? body.args : [];

    if (!channel) {
      return res
        .status(400)
        .json({ success: false, code: "RPC_CHANNEL_REQUIRED", error: "Falta el canal" });
    }
    if (args.length > 64) {
      return res
        .status(413)
        .json({ success: false, code: "RPC_ARGS_TOO_MANY", error: "Demasiados argumentos" });
    }
    if (!rpcChannels.has(channel)) {
      return res.status(403).json({
        success: false,
        code: "RPC_CHANNEL_NOT_ALLOWED",
        error: `El canal "${channel}" no está en la lista blanca del Host`,
      });
    }
    // Fase 1 · la lista blanca dice QUÉ puede pedir una caja; el rol de la
    // sesión dice QUIÉN. Administrar cajeros o ajustes es sólo del admin.
    if (rpcChannels.requiresAdmin(channel)) {
      const caller = db
        .prepare("SELECT role FROM cashiers WHERE id = ? AND is_active = 1")
        .get(req.cashierId);
      if (!caller || caller.role !== "admin") {
        return res.status(403).json({
          success: false,
          code: "FORBIDDEN",
          error: "Esta operación requiere un usuario administrador",
        });
      }
    }
    if (channel === "save-setting" && !rpcChannels.RPC_SETTING_KEYS.has(String(args[0]))) {
      return res.status(403).json({
        success: false,
        code: "SETTING_NOT_ALLOWED",
        error: `El ajuste "${String(args[0])}" no se puede cambiar desde una caja`,
      });
    }
    const listener = ipcRegistry.get(channel);
    if (!listener) {
      return res.status(404).json({
        success: false,
        code: "RPC_CHANNEL_UNKNOWN",
        error: `El Host no expone "${channel}"`,
      });
    }

    // Escrituras de caja (abrir/cerrar, retiros, cancelaciones) llegan con
    // Idempotency-Key: si la respuesta se perdió por un timeout y la caja
    // reintenta, se devuelve la MISMA respuesta en vez de ejecutar otra vez.
    // Abrir caja cierra la que esté abierta: repetirla dejaba un error en
    // pantalla con la caja abierta (o un corte automático de más).
    const idemKey = String(req.headers["idempotency-key"] || "").trim();
    if (idemKey.length > 200) {
      return res
        .status(400)
        .json({ success: false, code: "IDEMPOTENCY_KEY_INVALID", error: "Idempotency-Key inválida" });
    }
    const idemDevice = String(req.deviceId || "");
    const idemEndpoint = `POST /api/rpc ${channel}`;
    const idemHash = idemKey ? sha256(canonicalStringify({ channel, args })) : null;
    if (idemKey) {
      const existing = idemStatements().get.get(idemDevice, idemEndpoint, idemKey);
      if (existing) {
        if (existing.request_hash !== idemHash) {
          return res.status(422).json({
            success: false,
            code: "IDEMPOTENCY_CONFLICT",
            error: "Idempotency-Key ya usada con un payload diferente",
          });
        }
        res.setHeader("idempotent-replay", "true");
        return res.status(existing.status_code).json(JSON.parse(existing.response_json));
      }
      // El primer envío sigue corriendo (Host lento): el reintento espera a
      // ése en vez de lanzar un segundo.
      const inflightKey = `${idemDevice}|${idemEndpoint}|${idemKey}`;
      const running = rpcInflight.get(inflightKey);
      if (running) {
        const out = await running;
        res.setHeader("idempotent-replay", "true");
        return res.json(out);
      }
    }

    const run = (async () => {
      try {
        const result = await rpcContext.runWithCallContext(
          { deviceId: req.deviceId, cashierId: req.cashierId || null },
          () => listener(null, ...args),
        );
        // El valor del handler tal cual: si devuelve {success:false, ...} eso
        // es lo que el renderer tenía que ver, igual que por IPC.
        return { success: true, result: result === undefined ? null : result };
      } catch (err) {
        // Misma conducta que el IPC local: una excepción del handler se
        // devuelve como fallo de la llamada, no como 500 genérico del servidor.
        return {
          success: false,
          code: "RPC_HANDLER_ERROR",
          error: (err && err.message) || String(err),
        };
      }
    })();
    if (!idemKey) return res.json(await run);
    const inflightKey = `${idemDevice}|${idemEndpoint}|${idemKey}`;
    rpcInflight.set(inflightKey, run);
    try {
      const out = await run;
      try {
        idemStatements().set.run(idemDevice, idemEndpoint, idemKey, idemHash, JSON.stringify(out), 200);
      } catch (err) {
        // Sin registro la respuesta igual sale; sólo se pierde la repetición.
      }
      return res.json(out);
    } finally {
      rpcInflight.delete(inflightKey);
    }
  }));

  app.post("/api/sales", protect(scopeDefs.SCOPE.SALES_WRITE), requireProtocolWrite, safe(async (req, res) => {
    const key = String(req.headers["idempotency-key"] || "").trim();
    if (!key)
      return res.status(400).json({ success: false, code: "IDEMPOTENCY_KEY_REQUIRED", error: "Cabecera Idempotency-Key requerida" });
    if (key.length > 200)
      return res.status(400).json({ success: false, code: "IDEMPOTENCY_KEY_INVALID", error: "Idempotency-Key inválida" });

    const body = req.body && typeof req.body === "object" ? req.body : {};
    if (Buffer.byteLength(JSON.stringify(body), "utf8") > 256 * 1024)
      return res.status(413).json({ success: false, error: "Payload demasiado grande" });

    // Bloque 4 · sincronización de la cola offline. La venta conserva al
    // cajero que la hizo y la caja que estaba abierta; la hora de negocio es
    // la del Host (`synced_at`) y la local queda como referencia.
    const offline = body.offline === true;
    let cashier = db.prepare("SELECT id, name, role FROM cashiers WHERE id = ?").get(req.cashierId);
    // Fase 1 · el cajero que declara la cola sólo se acepta si alguna vez
    // inició sesión en ESTA caja; si no, la venta queda a nombre de la sesión
    // que la sube y se avisa. Una caja no puede firmar ventas a nombre ajeno.
    let cashierWarning = null;
    if (offline && body.cashier_id != null && Number(body.cashier_id) !== Number(req.cashierId)) {
      const claimed = db
        .prepare("SELECT id, name, role FROM cashiers WHERE id = ? AND is_active = 1")
        .get(Number(body.cashier_id));
      const seenHere =
        claimed &&
        db
          .prepare("SELECT 1 FROM box_sessions WHERE cashier_id = ? AND device_id = ? LIMIT 1")
          .get(claimed.id, req.deviceId);
      if (claimed && seenHere) cashier = claimed;
      else
        cashierWarning = {
          code: "CASHIER_UNVERIFIED",
          claimed_cashier_id: Number(body.cashier_id),
        };
    }


    let rawCid = body.customer_id;
    // Cliente creado en una caja: llega con su uid y aquí se traduce al id del
    // Host. Si su alta todavía no llega, la caja reintenta la venta después.
    if (body.customer_uid) {
      const byUid = db
        .prepare("SELECT id FROM customers WHERE uid = ?")
        .get(String(body.customer_uid));
      if (!byUid) {
        return res.status(409).json({
          success: false,
          code: "CUSTOMER_PENDING",
          error: "El cliente de esta venta todavía no llega al Host",
        });
      }
      rawCid = byUid.id;
    }
    // Productos creados en una caja: igual que el cliente, por uid. La huella
    // se calcula con el carrito tal como lo mandó la caja (un reintento da la
    // misma); lo traducido sólo va a la venta.
    const cartRes = productsCore.resolveCart(db, body.cart);
    if (!cartRes.success) {
      return res.status(409).json({
        success: false,
        code: "PRODUCT_PENDING",
        error: "Un producto de esta venta todavía no llega al Host",
      });
    }
    let cidHash;
    if (rawCid === null || rawCid === undefined) cidHash = undefined;
    else cidHash = rawCid;
    const clientFields = {
      cart: body.cart,
      total: body.total,
      paymentMethod: body.paymentMethod,
      discountTotal: body.discountTotal,
      folio: body.folio || null,
      // Fiado: lo pagado al momento forma parte de la venta.
      ...(body.paymentMethod === "credit"
        ? { credit_paid: body.credit_paid || 0, credit_paid_method: body.credit_paid_method || null }
        : {}),
      // Fase 2 · sin `register_id` ni `offline`: la misma venta enviada en
      // línea y luego reenviada desde la cola (timeout tras commit) debe
      // producir la misma huella y recibir la respuesta original, no un 422.
      ...(cidHash !== undefined ? { customer_id: cidHash } : {}),
    };
    const payload = {
      cart: cartRes.cart,
      total: body.total,
      paymentMethod: body.paymentMethod,
      discountTotal: body.discountTotal,
      cashierName: cashier ? cashier.name : "Usuario Principal",
      cashierId: cashier ? cashier.id : null,
      role: cashier ? cashier.role : null,
      customerId: rawCid,
      // 3a.i · la caja es la del dispositivo verificado, nunca del body.
      deviceId: req.deviceId,
      requireRegister: !(offline && body.register_id),
      folio: body.folio || undefined,
      registerId: offline ? body.register_id || undefined : undefined,
      syncedAt: offline ? new Date().toISOString() : undefined,
      clientCreatedAt: offline ? body.client_created_at || undefined : undefined,
      strictTotals: true,
      creditPaid: body.credit_paid,
      creditPaidMethod: body.credit_paid_method,
      ownerPin: body.owner_pin,
    };
    const requestHash = sha256(canonicalStringify(clientFields));

    const getKey = db.prepare(
      "SELECT request_hash, response_json, status_code FROM idempotency_keys WHERE device_id = ? AND endpoint = 'POST /api/sales' AND key = ?",
    );
    const setKey = db.prepare(
      "INSERT INTO idempotency_keys (device_id, endpoint, key, request_hash, response_json, status_code) VALUES (?, 'POST /api/sales', ?, ?, ?, ?)",
    );

    const runTxn = db.transaction(() => {
      const existing = getKey.get(req.deviceId, key);
      if (existing) {
        if (existing.request_hash === requestHash)
          return { replay: true, statusCode: existing.status_code, body: JSON.parse(existing.response_json) };
        return { conflict: true };
      }
      const result = salesCore.createSaleTx(db, payload);
      const responseBody = {
        success: true,
        saleId: result.saleId,
        folio: result.folio,
        ...(result.credit ? { credit: result.credit } : {}),
        warnings: [...(result.warnings || []), ...(cashierWarning ? [cashierWarning] : [])],
        ...(offline ? { synced_at: payload.syncedAt } : {}),
        // Fase 2 · hasta dónde va la serie de esta caja en el Host.
        folio_next_seq: salesCore.folioNextSeq(db, req.deviceId),
      };
      setKey.run(req.deviceId, key, requestHash, JSON.stringify(responseBody), 200);
      return { created: true, body: responseBody };
    });

    let outcome;
    try {
      outcome = runTxn.immediate();
    } catch (err) {
      if (err && typeof err.code === "string") {
        return res.status(400).json({
          success: false,
          code: err.code,
          error: err.message,
          // Con un folio repetido o fuera de serie la caja realinea su contador.
          folio_next_seq: salesCore.folioNextSeq(db, req.deviceId),
          ...(err.expected_prefix ? { expected_prefix: err.expected_prefix } : {}),
        });
      }
      throw err;
    }
    if (outcome.conflict)
      return res.status(422).json({
        success: false,
        code: "IDEMPOTENCY_CONFLICT",
        error: "Idempotency-Key ya usada con un payload diferente",
      });
    // Venta recién creada (un replay no cambió datos): avisa a las pantallas
    // del Host para el chip "Hay datos nuevos".
    if (outcome.created && typeof onDataChanged === "function")
      onDataChanged(["sales"], {});
    return res.status(outcome.replay ? outcome.statusCode : 200).json(outcome.body);
  }));

  // Emparejamiento por código de activación: público porque un teléfono nuevo
  // no tiene cómo autenticarse aún. El código se valida en tiempo constante y
  // con su propio rate limit (evita fuerza bruta del código en la LAN).
  // Lo que pasa aquí se le cuenta al Host (aviso y log): sin esto una caja
  // podía quedar esperando o fallar sin que nadie en el Host se enterara.
  const pairEvent = (event) => {
    if (typeof onPairEvent !== "function") return;
    try {
      onPairEvent(event);
    } catch (err) {}
  };

  app.post("/api/activation/pair", safe((req, res) => {
    const { deviceId, code, deviceName, deviceType, protocol_version, protocolVersion } =
      req.body || {};
    if (!deviceId || !code)
      return res.status(400).json({
        success: false,
        code: "PAIR_BAD_REQUEST",
        error: "Faltan datos de activación",
      });

    const now = Date.now();
    pruneAttempts(now);
    const key = String(deviceId);
    const attempt = pairAttempts.get(key);
    if (
      attempt &&
      now - attempt.windowStart < activation.PAIR_RATE_WINDOW_MS &&
      attempt.count >= activation.PAIR_MAX_ATTEMPTS
    ) {
      return res.status(429).json({
        success: false,
        code: "PAIR_RATE_LIMITED",
        retry_after_ms: activation.PAIR_RATE_WINDOW_MS,
        error: "Demasiados intentos. Espera 15 minutos.",
      });
    }

    // 3c · versión del protocolo: sin compatibilidad no se empareja. Comprueba
    // antes de contar intentos: no es un error de código.
    const proto = protocol.checkProtocol(protocolVersion || protocol_version);
    if (!proto.ok) {
      return res.status(426).json({
        success: false,
        code: proto.code,
        error: proto.error,
        protocol_version: protocol.PROTOCOL_VERSION,
        min_supported: protocol.MIN_SUPPORTED,
      });
    }

    const stored = activation.getActivationCode(db);
    if (!stored) {
      pairEvent({ type: "error", deviceName, reason: "Código de activación no disponible" });
      return res.status(409).json({
        success: false,
        code: "PAIR_CODE_UNAVAILABLE",
        error: "Código de activación no disponible",
      });
    }

    const submitted = activation.normalizeCode(code);
    if (!activation.timingSafe(activation.normalizeCode(stored), submitted)) {
      const e = attempt || { count: 0, windowStart: now };
      if (now - e.windowStart >= activation.PAIR_RATE_WINDOW_MS) {
        e.count = 0;
        e.windowStart = now;
      }
      e.count += 1;
      pairAttempts.set(key, e);
      pairEvent({ type: "invalid_code", deviceName });
      return res.status(401).json({
        success: false,
        code: "PAIR_CODE_INVALID",
        attempts_left: Math.max(0, activation.PAIR_MAX_ATTEMPTS - e.count),
        retry_after_ms: activation.PAIR_RATE_WINDOW_MS,
        error: "Código de activación incorrecto",
      });
    }

    pairAttempts.delete(key);
    const token = crypto.randomBytes(32).toString("hex");

    // Auto-declaración de tipo: un desktop_box queda PENDIENTE (approved=0, sin
    // scopes de escritura) hasta que el admin lo apruebe en Configuración. Un
    // mobile se empareja como hoy (approved=1, set móvil).
    const type = deviceType || scopeDefs.DEVICE_TYPE.MOBILE;
    const isDesktop = type === scopeDefs.DEVICE_TYPE.DESKTOP_BOX;
    const list = isDesktop ? [] : scopeDefs.scopesForDeviceType(type);
    let registered;
    try {
      registered = activation.registerPairing(db, {
        deviceId,
        deviceName,
        token,
        deviceType: type,
        protocolVersion: protocolVersion || protocol_version || null,
        approved: isDesktop ? 0 : 1,
        scopes: list,
      });
    } catch (err) {
      // El detalle se queda en el log del Host: esta ruta es pública en la LAN.
      pairEvent({ type: "error", deviceName, reason: err.message });
      return res.status(500).json({
        success: false,
        code: "PAIR_HOST_ERROR",
        error: "El Host no pudo registrar esta caja",
      });
    }
    if (registered && registered.approved !== 1) {
      pairEvent({ type: "pending", deviceId, deviceName, deviceCode: registered.deviceCode });
    }
    if (typeof onDataChanged === "function") onDataChanged(["paired_devices"], {});
    res.json({
      success: true,
      pairedToken: token,
      // Fase 1 · lo que quedó en la BD, no lo que se pidió: un revocado o una
      // caja que se re-empareja como móvil quedan pendientes.
      approved: registered ? registered.approved === 1 : !isDesktop,
      pending: registered ? registered.approved !== 1 : isDesktop,
      deviceType: registered && registered.deviceType ? registered.deviceType : type,
      scopes: registered && registered.approved === 1 ? list : [],
      // 3c · la caja necesita su código y con qué Host se quedó emparejada.
      device_code: registered ? registered.deviceCode : null,
      host_device_id: hostDeviceId,
      protocol_version: protocol.PROTOCOL_VERSION,
    });
  }));

  const MAX_ATTEMPTS = 3;
  let lastError = "Error desconocido al iniciar el servidor";

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const result = await new Promise((resolve) => {
      // Sin host: bind dual-stack (IPv6 :: + IPv4 mapeado). Bindear a "0.0.0.0"
      // falla con EADDRINUSE cuando hay una conexión activa en el puerto
      // (p.ej. sockets de explorer/telemetría), aunque netstat no muestre listener.
      const srv = app.listen(port);
      let settled = false;
      let errored = false;
      const finish = (r) => {
        if (!settled) {
          settled = true;
          resolve(r);
        }
      };

      srv.on("listening", () => {
        // En Windows a veces se emite 'listening' y luego 'error' (EADDRINUSE)
        // cuando el puerto ya estaba ocupado. Esperamos brevemente para que el
        // error gane y no reportar un falso éxito.
        setTimeout(() => {
          if (errored) return;
          server = srv;
          console.log(`API Server running on port ${port}`);
          finish({ success: true, port });
        }, 300);
      });

      srv.on("error", (err) => {
        errored = true;
        console.error("API Server error:", err.message);
        if (server === srv) server = null;
        finish({ success: false, error: err.message });
      });
    });

    if (result.success) return result;

    lastError = result.error;
    if (!/EADDRINUSE/i.test(lastError)) break;

    if (attempt < MAX_ATTEMPTS) {
      console.log(
        `[API] Puerto ${port} ocupado, reintentando en 1.5s (intento ${attempt + 1}/${MAX_ATTEMPTS})...`,
      );
      await new Promise((r) => setTimeout(r, 1500));
    }
  }

  try {
    const output = require("child_process")
      .execSync(`netstat -ano | findstr LISTENING | findstr ":${port} "`, {
        timeout: 3000,
        encoding: "utf8",
      })
      .toString();
    console.error(`[API] Puerto ${port} en uso por:\n${output}`);
  } catch {}

  return {
    success: false,
    error: `listen EADDRINUSE: address already in use 0.0.0.0:${port}`,
  };
};

const stopServer = () => {
  stopLagMonitor();
  // 3e · el túnel va primero: cerrar el socket sin avisar dejaría a las cajas
  // colgadas esperando frames.
  if (changeStream) {
    changeStream.stop();
    changeStream = null;
  }
  if (server) {
    server.close();
    server = null;
    // 3b · las sesiones NO se vacían: reiniciar el Host ya no desloguea.
    console.log("API Server stopped");
  }
};

const getStatus = () => ({
  running: server !== null,
  port: server ? server.address().port : null,
  // 3e · cuántas cajas están escuchando y si hay un import a medias.
  events: replicaStreamStats(),
});

// 3e · ganchos que usa el proceso de Host (main.js) sobre el túnel SSE.
// `hostBusy` / `hostReady` marcan un import masivo. Son no-op si el servidor
// no corre, para que el resto del código no tenga que comprobarlo.
const hostBusy = (reason) => changeStream?.hostBusy(reason);
const hostReady = (reason) => changeStream?.hostReady(reason);
// Fase 4 · corta el flujo SSE de una caja (al revocarla).
const closeDeviceStreams = (deviceId) => changeStream?.closeDevice(deviceId) || 0;
const replicaStreamStats = () => (changeStream ? changeStream.stats() : null);
// Cajas conectadas ahora (flujo SSE abierto). Vacío si el servidor no corre.
const connectedDevices = () => (changeStream ? changeStream.connectedDevices() : []);

module.exports = {
  startServer,
  stopServer,
  getStatus,
  makeRequireScope,
  hostBusy,
  hostReady,
  closeDeviceStreams,
  replicaStreamStats,
  connectedDevices,
};
