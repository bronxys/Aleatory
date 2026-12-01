const fs = require("fs");
const path = require("path");
const moment = require("moment-timezone");

const DEFAULT_STORE_PATH = path.join(__dirname, "../json/horarios_grupo.json");
const TIMEZONE = "America/Sao_Paulo";

// Limites seguros para contagem regressiva (!grupo a/f <tempo>)
const MAX_DURATION_MS = 30 * 24 * 60 * 60 * 1000; // 30 dias
const MAX_SAFE_TIMEOUT_MS = 2147483647; // ~24.8 dias (limite 32-bit do setTimeout)
const RECONCILE_INTERVAL_MS = 10 * 1000; // Reconciliação de segurança + verificação de diários
const MAX_EXPIRED_GRACE_MS = 24 * 60 * 60 * 1000;

// Timers ativos de contagem regressiva por chave `${grupoId}:cd:${tipo}`
const _activeTimers = new Map();
// Trava anti-duplicação durante execução assíncrona
const _executingKeys = new Set();

let _reconcileTimer = null;
let _startupTimer = null;
let _schedulerOpts = {
  storePath: DEFAULT_STORE_PATH,
  getConn: () => global.conn,
  keepTimersRef: false,
};

function _cdTimerKey(grupoId, tipo) {
  return `${grupoId}:cd:${tipo}`;
}

function _isConnReady(connOverride = null) {
  try {
    const conn = connOverride || (_schedulerOpts.getConn ? _schedulerOpts.getConn() : global.conn);
    if (!conn || typeof conn.groupSettingUpdate !== "function") return false;
    if (conn.ws && conn.ws.readyState !== undefined && conn.ws.readyState !== 1) return false;
    return true;
  } catch {
    return false;
  }
}

function _isPermissionError(err) {
  const code = String(
    err?.output?.statusCode ?? err?.statusCode ?? err?.data ?? err?.code ?? "",
  ).toLowerCase();
  const msg = String(err?.message || err || "").toLowerCase();
  return (
    code === "401" ||
    code === "403" ||
    code === "404" ||
    msg.includes("not-authorized") ||
    msg.includes("forbidden") ||
    msg.includes("item-not-found") ||
    msg.includes("not a participant")
  );
}

// ═══════════════════════════════════════════════════════════
// 1) PARSER DE CONTAGEM REGRESSIVA (!grupo a/f 15s | 5m | 12h)
// ═══════════════════════════════════════════════════════════

function parseCountdownInput(rawInput) {
  if (typeof rawInput !== "string") return { ok: false, reason: "empty" };
  const text = rawInput.trim();
  if (!text) return { ok: false, reason: "empty" };

  const normalized = text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");

  const match = normalized.match(
    /^(\d+)\s*(s|seg|segs|segundo|segundos|m|min|mins|minuto|minutos|h|hr|hrs|hora|horas)$/,
  );
  if (!match) return { ok: false, reason: "invalid_format" };

  const amount = parseInt(match[1], 10);
  const rawUnit = match[2];
  if (!Number.isFinite(amount) || amount <= 0) {
    return { ok: false, reason: "non_positive" };
  }

  let unit;
  let multiplierMs;
  let singular;
  let plural;

  if (rawUnit.startsWith("s")) {
    unit = "s";
    multiplierMs = 1000;
    singular = "segundo";
    plural = "segundos";
  } else if (rawUnit.startsWith("m")) {
    unit = "m";
    multiplierMs = 60 * 1000;
    singular = "minuto";
    plural = "minutos";
  } else {
    unit = "h";
    multiplierMs = 60 * 60 * 1000;
    singular = "hora";
    plural = "horas";
  }

  const ms = amount * multiplierMs;
  if (!Number.isFinite(ms) || ms <= 0 || ms > MAX_DURATION_MS) {
    return { ok: false, reason: "out_of_range" };
  }

  const label = `${amount} ${amount === 1 ? singular : plural}`;
  return { ok: true, amount, unit, ms, label };
}

function formatRemainingTime(ms) {
  const totalSec = Math.max(0, Math.ceil((Number(ms) || 0) / 1000));
  if (totalSec === 0) return "agora";

  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;

  const parts = [];
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  if (seconds > 0 || parts.length === 0) parts.push(`${seconds}s`);
  return parts.join(" ");
}

// ═══════════════════════════════════════════════════════════
// 2) PARSER DE HORÁRIO DIÁRIO AUTOMÁTICO (!abrirgp / !fechargp)
// Aceita sem burocracia:
//   "05:00" | "5:00" | "05h" | "05h30" | "diario 05:00" | "diário 00:00"
//   Opcional (retrocompatível): "data 25/12/2026 08:00" | "25/12/2026 08:00"
// ═══════════════════════════════════════════════════════════

function _normalizeClockToken(token) {
  if (!token) return null;
  const clean = String(token).trim().toLowerCase();
  let m = clean.match(/^(\d{1,2}):(\d{2})$/);
  if (m) {
    const h = parseInt(m[1], 10);
    const min = parseInt(m[2], 10);
    if (h >= 0 && h <= 23 && min >= 0 && min <= 59) {
      return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
    }
    return null;
  }
  m = clean.match(/^(\d{1,2})h(\d{2})?$/);
  if (m) {
    const h = parseInt(m[1], 10);
    const min = m[2] ? parseInt(m[2], 10) : 0;
    if (h >= 0 && h <= 23 && min >= 0 && min <= 59) {
      return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
    }
    return null;
  }
  return null;
}

function _isValidDateBR(str) {
  const m = String(str || "").match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (!m) return false;
  const dd = parseInt(m[1], 10);
  const mm = parseInt(m[2], 10);
  const yyyy = parseInt(m[3], 10);
  if (mm < 1 || mm > 12 || dd < 1 || dd > 31 || yyyy < 2024 || yyyy > 2100) return false;
  return moment(`${m[1]}/${m[2]}/${m[3]}`, "DD/MM/YYYY", true).isValid();
}

function parseDailyScheduleInput(rawInput) {
  if (typeof rawInput !== "string") return { ok: false, reason: "empty" };
  const text = rawInput.trim();
  if (!text) return { ok: false, reason: "empty" };

  const norm = text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
  const parts = norm.split(/\s+/).filter(Boolean);

  // Caso 1: "05:00" | "5:00" | "05h" | "05h30" (direto = diário!)
  if (parts.length === 1) {
    const clock = _normalizeClockToken(parts[0]);
    if (clock) return { ok: true, modo: "diario", valor: clock, hora: clock };
    return { ok: false, reason: "invalid_time" };
  }

  // Caso 2: "diario 05:00" | "todos 05:00"
  if (parts.length === 2 && (parts[0] === "diario" || parts[0] === "diaria" || parts[0] === "todos")) {
    const clock = _normalizeClockToken(parts[1]);
    if (clock) return { ok: true, modo: "diario", valor: clock, hora: clock };
    return { ok: false, reason: "invalid_time" };
  }

  // Caso 3: "25/12/2026 08:00" (data específica direta)
  if (parts.length === 2 && _isValidDateBR(parts[0])) {
    const clock = _normalizeClockToken(parts[1]);
    if (clock) return { ok: true, modo: "data", valor: `${parts[0]} ${clock}`, data: parts[0], hora: clock };
    return { ok: false, reason: "invalid_time" };
  }

  // Caso 4: "data 25/12/2026 08:00" (retrocompatibilidade)
  if (parts.length === 3 && parts[0] === "data") {
    if (!_isValidDateBR(parts[1])) return { ok: false, reason: "invalid_date" };
    const clock = _normalizeClockToken(parts[2]);
    if (!clock) return { ok: false, reason: "invalid_time" };
    return { ok: true, modo: "data", valor: `${parts[1]} ${clock}`, data: parts[1], hora: clock };
  }

  return { ok: false, reason: "invalid_format" };
}

// ═══════════════════════════════════════════════════════════
// 3) PERSISTÊNCIA ATÔMICA EM DISCO (UNIFICADA E RETROCOMPATÍVEL)
// ═══════════════════════════════════════════════════════════

function _gerarIdCurto(existentes) {
  const set = new Set((existentes || []).map(String));
  for (let tries = 0; tries < 200; tries++) {
    const id = String(Math.floor(Math.random() * 90) + 10);
    if (!set.has(id)) return id;
  }
  return String(Date.now()).slice(-4);
}

function _normalizeRecord(entry) {
  if (!entry || typeof entry !== "object") return null;
  if (entry.tipo !== "abrir" && entry.tipo !== "fechar") return null;

  // Registro de contagem regressiva (!grupo a/f <tempo>)
  if (entry.modo === "countdown" || (!entry.modo && Number.isFinite(Number(entry.executeAt)))) {
    const executeAt = Number(entry.executeAt);
    if (!Number.isFinite(executeAt) || executeAt <= 0) return null;
    return {
      id: `cd_${entry.tipo}`,
      tipo: entry.tipo,
      modo: "countdown",
      durationMs: Number(entry.durationMs) || 0,
      durationLabel: String(entry.durationLabel || ""),
      executeAt,
      createdAt: Number(entry.createdAt) || Date.now(),
      adm: entry.adm || null,
      retries: Number(entry.retries) || 0,
    };
  }

  // Registro diário ou data específica (!abrirgp / !fechargp)
  if (entry.modo === "diario" || entry.modo === "data") {
    const valor = String(entry.valor || "").trim();
    if (!valor) return null;
    return {
      id: String(entry.id || _gerarIdCurto([])),
      tipo: entry.tipo,
      modo: entry.modo,
      valor,
      adm: entry.adm || null,
      criadoEm: entry.criadoEm || new Date().toISOString(),
      _ultimaExec: entry._ultimaExec || null,
    };
  }

  return null;
}

function getHorarios(storePath = _schedulerOpts.storePath || DEFAULT_STORE_PATH) {
  try {
    if (!fs.existsSync(storePath)) return [];
    const raw = fs.readFileSync(storePath, "utf-8");
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];

    const cleaned = [];
    for (const gp of parsed) {
      if (!gp || !gp.grupoId || !Array.isArray(gp.horarios)) continue;
      const validos = gp.horarios.map(_normalizeRecord).filter(Boolean);
      const cdByTipo = new Map();
      const others = [];
      for (const h of validos) {
        if (h.modo === "countdown") cdByTipo.set(h.tipo, h);
        else others.push(h);
      }
      const merged = [...others, ...cdByTipo.values()];
      if (merged.length > 0) {
        cleaned.push({ grupoId: gp.grupoId, horarios: merged });
      }
    }
    return cleaned;
  } catch {
    return [];
  }
}

function setHorarios(data, storePath = _schedulerOpts.storePath || DEFAULT_STORE_PATH) {
  const dir = path.dirname(storePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const payload = JSON.stringify(Array.isArray(data) ? data : [], null, 2) + "\n";
  const tmpPath = `${storePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, payload, "utf-8");
  try {
    fs.renameSync(tmpPath, storePath);
  } catch {
    fs.writeFileSync(storePath, payload, "utf-8");
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch { }
  }
}

function _clearCountdownTimer(grupoId, tipo) {
  const key = _cdTimerKey(grupoId, tipo);
  const existing = _activeTimers.get(key);
  if (existing) {
    clearTimeout(existing.timer);
    _activeTimers.delete(key);
  }
}

function _removeCountdownFromStore(grupoId, tipo, expectedExecuteAt = null, storePath) {
  const sp = storePath || _schedulerOpts.storePath || DEFAULT_STORE_PATH;
  const lista = getHorarios(sp);
  const gp = lista.find((g) => g.grupoId === grupoId);
  if (!gp) return false;

  const idx = gp.horarios.findIndex(
    (h) =>
      h.modo === "countdown" &&
      h.tipo === tipo &&
      (expectedExecuteAt === null || h.executeAt === expectedExecuteAt),
  );
  if (idx < 0) return false;

  gp.horarios.splice(idx, 1);
  setHorarios(
    lista.filter((g) => g.horarios.length > 0),
    sp,
  );
  return true;
}

// ═══════════════════════════════════════════════════════════
// 4) EXECUÇÃO DE CONTAGEM REGRESSIVA E DE HORÁRIO DIÁRIO
// ═══════════════════════════════════════════════════════════

async function _executeCountdown(grupoId, tipo, expectedExecuteAt, options = {}) {
  const sp = options.storePath || _schedulerOpts.storePath || DEFAULT_STORE_PATH;
  const key = _cdTimerKey(grupoId, tipo);

  if (_executingKeys.has(key)) return { skipped: true, reason: "already_executing" };
  _clearCountdownTimer(grupoId, tipo);

  const lista = getHorarios(sp);
  const gp = lista.find((g) => g.grupoId === grupoId);
  const record = gp?.horarios.find((h) => h.modo === "countdown" && h.tipo === tipo);
  if (!record || (expectedExecuteAt !== null && record.executeAt !== expectedExecuteAt)) {
    return { skipped: true, reason: "cancelled_or_replaced" };
  }

  const remaining = record.executeAt - Date.now();
  if (remaining > 50) {
    _armCountdownTimer(grupoId, record, sp);
    return { skipped: true, reason: "not_due_yet" };
  }

  const conn = options.conn || (_schedulerOpts.getConn ? _schedulerOpts.getConn() : global.conn);
  if (!_isConnReady(conn)) {
    return { ok: false, deferred: true, reason: "conn_not_ready" };
  }

  _executingKeys.add(key);
  try {
    const setting = tipo === "fechar" ? "announcement" : "not_announcement";
    let settingOk = false;
    let lastError = null;

    try {
      await conn.groupSettingUpdate(grupoId, setting);
      settingOk = true;
    } catch (err) {
      lastError = err;
      if (!_isPermissionError(err) && (record.retries || 0) < 2) {
        record.retries = (record.retries || 0) + 1;
        record.executeAt = Date.now() + 5000;
        setHorarios(lista, sp);
        _armCountdownTimer(grupoId, record, sp);
        console.error(
          `[HORÁRIOS] Erro temporário ao ${tipo} ${grupoId} (${record.retries}/2):`,
          err?.message || err,
        );
        return { ok: false, retrying: true, error: err?.message || String(err) };
      }
    }

    _removeCountdownFromStore(grupoId, tipo, record.executeAt, sp);

    if (settingOk) {
      const msgOk =
        tipo === "fechar"
          ? `🔒 *Grupo fechado automaticamente.*\n> Temporizador concluído: ${record.durationLabel}`
          : `🔓 *Grupo aberto automaticamente.*\n> Temporizador concluído: ${record.durationLabel}`;
      if (typeof conn.sendMessage === "function") {
        try {
          await conn.sendMessage(grupoId, { text: msgOk });
        } catch { }
      }
      return { ok: true, grupoId, tipo, modo: "countdown" };
    }

    console.error(`[HORÁRIOS] Falha ao ${tipo} grupo ${grupoId}:`, lastError?.message || lastError);
    if (typeof conn.sendMessage === "function") {
      try {
        await conn.sendMessage(grupoId, {
          text:
            tipo === "fechar"
              ? `⚠️ Não foi possível fechar o grupo automaticamente.\n> Verifique se o bot ainda é administrador.`
              : `⚠️ Não foi possível abrir o grupo automaticamente.\n> Verifique se o bot ainda é administrador.`,
        });
      } catch { }
    }
    return { ok: false, grupoId, tipo, error: lastError?.message || String(lastError) };
  } finally {
    _executingKeys.delete(key);
  }
}

async function _executeDailyOrDate(grupoId, record, nowMoment, options = {}) {
  const key = `${grupoId}:sched:${record.id}`;
  if (_executingKeys.has(key)) return { skipped: true };

  const conn = options.conn || (_schedulerOpts.getConn ? _schedulerOpts.getConn() : global.conn);
  if (!_isConnReady(conn)) return { ok: false, deferred: true };

  _executingKeys.add(key);
  try {
    const setting = record.tipo === "fechar" ? "announcement" : "not_announcement";
    let settingOk = false;
    let lastError = null;
    try {
      await conn.groupSettingUpdate(grupoId, setting);
      settingOk = true;
    } catch (err) {
      lastError = err;
    }

    const horaAtual = nowMoment.format("HH:mm");
    const dataAtual = nowMoment.format("DD/MM/YYYY");

    if (settingOk) {
      const msgOk =
        record.tipo === "fechar"
          ? `🔒 *Grupo fechado automaticamente*\n> 🕐 Horário programado: *${horaAtual}* (${dataAtual})`
          : `🔓 *Grupo aberto automaticamente*\n> 🕐 Horário programado: *${horaAtual}* (${dataAtual})`;
      if (typeof conn.sendMessage === "function") {
        try {
          await conn.sendMessage(grupoId, { text: msgOk });
        } catch { }
      }
      return { ok: true, grupoId, tipo: record.tipo, modo: record.modo };
    }

    console.error(
      `[HORÁRIOS] Falha no horário ${record.id} (${record.tipo}) em ${grupoId}:`,
      lastError?.message || lastError,
    );
    if (typeof conn.sendMessage === "function") {
      try {
        await conn.sendMessage(grupoId, {
          text:
            record.tipo === "fechar"
              ? `⚠️ Não foi possível fechar o grupo às *${horaAtual}*.\n> Verifique se o bot ainda é administrador.`
              : `⚠️ Não foi possível abrir o grupo às *${horaAtual}*.\n> Verifique se o bot ainda é administrador.`,
        });
      } catch { }
    }
    return { ok: false, grupoId, tipo: record.tipo, error: lastError?.message || String(lastError) };
  } finally {
    _executingKeys.delete(key);
  }
}

function _armCountdownTimer(grupoId, record, storePath) {
  const sp = storePath || _schedulerOpts.storePath || DEFAULT_STORE_PATH;
  const key = _cdTimerKey(grupoId, record.tipo);
  _clearCountdownTimer(grupoId, record.tipo);

  const delayMs = Math.max(0, record.executeAt - Date.now());
  const chunkMs = Math.min(delayMs, MAX_SAFE_TIMEOUT_MS);

  const timer = setTimeout(() => {
    _activeTimers.delete(key);
    _executeCountdown(grupoId, record.tipo, record.executeAt, { storePath: sp }).catch((err) =>
      console.error(`[HORÁRIOS] Erro no timer ${key}:`, err?.message || err),
    );
  }, chunkMs);

  if (!_schedulerOpts.keepTimersRef && typeof timer.unref === "function") {
    timer.unref();
  }

  _activeTimers.set(key, {
    timer,
    executeAt: record.executeAt,
    tipo: record.tipo,
    grupoId,
  });
}

// ═══════════════════════════════════════════════════════════
// 5) API PÚBLICA (CONTAGEM REGRESSIVA + DIÁRIO + LISTAR/CANCELAR)
// ═══════════════════════════════════════════════════════════

// Usado por !grupo a <tempo> e !grupo f <tempo>
function scheduleGroupAction(grupoId, tipo, rawInput, adm = null, options = {}) {
  if (tipo !== "abrir" && tipo !== "fechar") return { ok: false, reason: "invalid_type" };

  const parsed = parseCountdownInput(rawInput);
  if (!parsed.ok) return { ok: false, reason: parsed.reason };

  const sp = options.storePath || _schedulerOpts.storePath || DEFAULT_STORE_PATH;
  const lista = getHorarios(sp);
  let gp = lista.find((g) => g.grupoId === grupoId);
  if (!gp) {
    gp = { grupoId, horarios: [] };
    lista.push(gp);
  }

  const now = Date.now();
  const prevIdx = gp.horarios.findIndex((h) => h.modo === "countdown" && h.tipo === tipo);
  const replaced = prevIdx >= 0;
  const previous = replaced ? gp.horarios[prevIdx] : null;

  const record = {
    id: `cd_${tipo}`,
    tipo,
    modo: "countdown",
    durationMs: parsed.ms,
    durationLabel: parsed.label,
    executeAt: now + parsed.ms,
    createdAt: now,
    adm: adm || null,
    retries: 0,
  };

  if (replaced) gp.horarios[prevIdx] = record;
  else gp.horarios.push(record);

  setHorarios(lista, sp);
  _armCountdownTimer(grupoId, record, sp);

  return { ok: true, replaced, previous, schedule: record, parsed };
}

// Usado por !abrirgp <hora> / !fechargp <hora> (diário automático ou data)
function scheduleDailyAction(grupoId, tipo, rawInput, adm = null, options = {}) {
  if (tipo !== "abrir" && tipo !== "fechar") return { ok: false, reason: "invalid_type" };

  const parsed = parseDailyScheduleInput(rawInput);
  if (!parsed.ok) return { ok: false, reason: parsed.reason };

  const sp = options.storePath || _schedulerOpts.storePath || DEFAULT_STORE_PATH;
  const lista = getHorarios(sp);
  let gp = lista.find((g) => g.grupoId === grupoId);
  if (!gp) {
    gp = { grupoId, horarios: [] };
    lista.push(gp);
  }

  const existing = gp.horarios.find(
    (h) => h.tipo === tipo && h.modo === parsed.modo && h.valor === parsed.valor,
  );
  if (existing) {
    return { ok: true, duplicate: true, schedule: existing, parsed };
  }

  const id = _gerarIdCurto(gp.horarios.map((h) => h.id));
  const record = {
    id,
    tipo,
    modo: parsed.modo,
    valor: parsed.valor,
    adm: adm || null,
    criadoEm: new Date().toISOString(),
    _ultimaExec: null,
  };

  gp.horarios.push(record);
  setHorarios(lista, sp);

  return { ok: true, duplicate: false, schedule: record, parsed };
}

function listarHorarios(grupoId, options = {}) {
  const sp = options.storePath || _schedulerOpts.storePath || DEFAULT_STORE_PATH;
  const lista = getHorarios(sp);
  const gp = lista.find((g) => g.grupoId === grupoId);
  if (!gp) return [];
  const now = Date.now();
  return gp.horarios.map((h) => {
    if (h.modo === "countdown") {
      const rem = Math.max(0, h.executeAt - now);
      return { ...h, remainingMs: rem, remainingLabel: formatRemainingTime(rem) };
    }
    return { ...h };
  });
}

function removeHorario(grupoId, target, options = {}) {
  const sp = options.storePath || _schedulerOpts.storePath || DEFAULT_STORE_PATH;
  const norm = String(target || "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");

  if (norm === "todos" || norm === "tudo" || norm === "all") {
    return zerarHorariosGrupo(grupoId, options) > 0;
  }

  const lista = getHorarios(sp);
  const gp = lista.find((g) => g.grupoId === grupoId);
  if (!gp || gp.horarios.length === 0) return false;

  if (!norm && gp.horarios.length === 1) {
    const only = gp.horarios[0];
    if (only.modo === "countdown") _clearCountdownTimer(grupoId, only.tipo);
    gp.horarios.splice(0, 1);
    setHorarios(
      lista.filter((g) => g.horarios.length > 0),
      sp,
    );
    return true;
  }

  const byIdIdx = gp.horarios.findIndex((h) => String(h.id).toLowerCase() === norm);
  if (byIdIdx >= 0) {
    const item = gp.horarios[byIdIdx];
    if (item.modo === "countdown") _clearCountdownTimer(grupoId, item.tipo);
    gp.horarios.splice(byIdIdx, 1);
    setHorarios(
      lista.filter((g) => g.horarios.length > 0),
      sp,
    );
    return true;
  }

  let tipo = null;
  if (norm === "abrir" || norm === "abertura" || norm === "abrirgp" || norm === "a" || norm === "grupo a") {
    tipo = "abrir";
  } else if (norm === "fechar" || norm === "fechamento" || norm === "fechargp" || norm === "f" || norm === "grupo f") {
    tipo = "fechar";
  }

  if (tipo) {
    const cdIdx = gp.horarios.findIndex((h) => h.modo === "countdown" && h.tipo === tipo);
    if (cdIdx >= 0) {
      _clearCountdownTimer(grupoId, tipo);
      gp.horarios.splice(cdIdx, 1);
      setHorarios(
        lista.filter((g) => g.horarios.length > 0),
        sp,
      );
      return true;
    }
    const matchingType = gp.horarios.filter((h) => h.tipo === tipo);
    if (matchingType.length === 1) {
      const idx = gp.horarios.indexOf(matchingType[0]);
      gp.horarios.splice(idx, 1);
      setHorarios(
        lista.filter((g) => g.horarios.length > 0),
        sp,
      );
      return true;
    }
  }

  return false;
}

function zerarHorariosGrupo(grupoId, options = {}) {
  const sp = options.storePath || _schedulerOpts.storePath || DEFAULT_STORE_PATH;
  _clearCountdownTimer(grupoId, "abrir");
  _clearCountdownTimer(grupoId, "fechar");

  const lista = getHorarios(sp);
  const gp = lista.find((g) => g.grupoId === grupoId);
  const count = gp ? gp.horarios.length : 0;
  const filtered = lista.filter((g) => g.grupoId !== grupoId);
  if (count > 0 || filtered.length !== lista.length) {
    setHorarios(filtered, sp);
  }
  return count;
}

function zerarTodosHorarios(options = {}) {
  const sp = options.storePath || _schedulerOpts.storePath || DEFAULT_STORE_PATH;
  for (const { timer } of _activeTimers.values()) clearTimeout(timer);
  _activeTimers.clear();
  setHorarios([], sp);
}

// ═══════════════════════════════════════════════════════════
// 6) RECONCILIAÇÃO E SCHEDULER UNIFICADO (DIÁRIOS + COUNTDOWNS)
// ═══════════════════════════════════════════════════════════

async function reconcileSchedulesNow(options = {}) {
  const sp = options.storePath || _schedulerOpts.storePath || DEFAULT_STORE_PATH;
  const lista = getHorarios(sp);
  if (lista.length === 0) return { checked: 0, executed: 0, armed: 0 };

  const nowTs = Number(options.nowTs) || Date.now();
  const agora = moment(nowTs).tz(TIMEZONE);
  const horaAtual = agora.format("HH:mm");
  const dataAtual = agora.format("DD/MM/YYYY");

  let executed = 0;
  let armed = 0;
  let dirty = false;

  for (const gp of lista) {
    const removerIds = new Set();

    for (const h of [...gp.horarios]) {
      if (h.modo === "countdown") {
        const key = _cdTimerKey(gp.grupoId, h.tipo);
        const diff = h.executeAt - nowTs;
        if (diff <= 0) {
          if (Math.abs(diff) > MAX_EXPIRED_GRACE_MS) {
            _clearCountdownTimer(gp.grupoId, h.tipo);
            removerIds.add(h.id);
            dirty = true;
            continue;
          }
          const res = await _executeCountdown(gp.grupoId, h.tipo, h.executeAt, {
            storePath: sp,
            conn: options.conn,
          });
          if (res?.ok) executed++;
        } else {
          const existing = _activeTimers.get(key);
          if (!existing || existing.executeAt !== h.executeAt) {
            _armCountdownTimer(gp.grupoId, h, sp);
            armed++;
          }
        }
      } else if (h.modo === "diario") {
        if (h.valor === horaAtual && h._ultimaExec !== dataAtual) {
          h._ultimaExec = dataAtual;
          dirty = true;
          const res = await _executeDailyOrDate(gp.grupoId, h, agora, { conn: options.conn });
          if (res?.deferred) {
            h._ultimaExec = null;
          } else if (res?.ok) {
            executed++;
          }
        }
      } else if (h.modo === "data") {
        const [dtPart, hrPart] = String(h.valor || "").split(" ");
        if (dtPart === dataAtual && hrPart === horaAtual) {
          const res = await _executeDailyOrDate(gp.grupoId, h, agora, { conn: options.conn });
          if (!res?.deferred) {
            removerIds.add(h.id);
            dirty = true;
            if (res?.ok) executed++;
          }
        }
      }
    }

    if (removerIds.size > 0) {
      gp.horarios = gp.horarios.filter((x) => !removerIds.has(x.id));
    }
  }

  if (dirty) {
    const refreshed = lista.filter((g) => g.horarios.length > 0);
    setHorarios(refreshed, sp);
  }

  return { checked: lista.length, executed, armed };
}

function initHorariosScheduler(options = {}) {
  if (_reconcileTimer) return true;

  _schedulerOpts = {
    storePath: options.storePath || DEFAULT_STORE_PATH,
    getConn: options.getConn || (() => global.conn),
    keepTimersRef: Boolean(options.keepTimersRef),
  };

  const reconcileIntervalMs = Math.max(
    250,
    Number(options.reconcileIntervalMs ?? RECONCILE_INTERVAL_MS),
  );
  const startupDelayMs = Math.max(0, Number(options.startupDelayMs ?? 2000));

  const bootList = getHorarios(_schedulerOpts.storePath);
  const now = Date.now();
  for (const gp of bootList) {
    for (const h of gp.horarios) {
      if (h.modo === "countdown" && h.executeAt > now) {
        _armCountdownTimer(gp.grupoId, h, _schedulerOpts.storePath);
      }
    }
  }

  _startupTimer = setTimeout(() => {
    _startupTimer = null;
    reconcileSchedulesNow({ storePath: _schedulerOpts.storePath }).catch((e) =>
      console.error("[HORÁRIOS] Erro na reconciliação inicial:", e?.message || e),
    );
  }, startupDelayMs);
  if (!_schedulerOpts.keepTimersRef && typeof _startupTimer.unref === "function") {
    _startupTimer.unref();
  }

  _reconcileTimer = setInterval(() => {
    reconcileSchedulesNow({ storePath: _schedulerOpts.storePath }).catch((e) =>
      console.error("[HORÁRIOS] Erro na reconciliação:", e?.message || e),
    );
  }, reconcileIntervalMs);
  if (!_schedulerOpts.keepTimersRef && typeof _reconcileTimer.unref === "function") {
    _reconcileTimer.unref();
  }

  return true;
}

function stopHorariosScheduler() {
  if (_startupTimer) {
    clearTimeout(_startupTimer);
    _startupTimer = null;
  }
  if (_reconcileTimer) {
    clearInterval(_reconcileTimer);
    _reconcileTimer = null;
  }
  for (const { timer } of _activeTimers.values()) clearTimeout(timer);
  _activeTimers.clear();
  _executingKeys.clear();
}

function _resetInternalStateForTests() {
  stopHorariosScheduler();
  _schedulerOpts = {
    storePath: DEFAULT_STORE_PATH,
    getConn: () => global.conn,
    keepTimersRef: false,
  };
}

module.exports = {
  DEFAULT_STORE_PATH,
  parseCountdownInput,
  parseDailyScheduleInput,
  formatRemainingTime,
  getHorarios,
  setHorarios,
  scheduleGroupAction,
  scheduleDailyAction,
  listarHorarios,
  removeHorario,
  zerarHorariosGrupo,
  zerarTodosHorarios,
  reconcileSchedulesNow,
  initHorariosScheduler,
  stopHorariosScheduler,
  _resetInternalStateForTests,
};
