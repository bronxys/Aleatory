const fs = require("fs");
const path = require("path");

const DEFAULT_STORE_PATH = path.join(__dirname, "../json/horarios_grupo.json");

// Limites seguros (evita valores inválidos ou absurdos)
const MAX_DURATION_MS = 30 * 24 * 60 * 60 * 1000; // 30 dias (720h)
const MAX_SAFE_TIMEOUT_MS = 2147483647; // Limite 32-bit do setTimeout no Node.js (~24.8 dias)
const RECONCILE_INTERVAL_MS = 10 * 1000; // Reconciliação de segurança caso conexão oscile
const MAX_EXPIRED_GRACE_MS = 24 * 60 * 60 * 1000; // Executa vencidos em até 24h após restart

// Timers ativos por chave `${grupoId}:${tipo}`
const _activeTimers = new Map();
// Trava anti-duplicação durante execução assíncrona
const _executingKeys = new Set();

let _reconcileTimer = null;
let _startupTimer = null;
let _schedulerOpts = {
  storePath: DEFAULT_STORE_PATH,
  getConn: () => global.conn,
};

function _timerKey(grupoId, tipo) {
  return `${grupoId}:${tipo}`;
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

// ═══════════════════════════════════════════════════════════
// PARSER SIMPLES DE TEMPO (SEGUNDOS, MINUTOS E HORAS)
// Aceita SOMENTE quantidade + unidade:
//   15s | 30 segundos | 15m | 15 minutos | 2h | 2 horas
// ═══════════════════════════════════════════════════════════

function parseCountdownInput(rawInput) {
  if (typeof rawInput !== "string") {
    return { ok: false, reason: "empty" };
  }
  const text = rawInput.trim();
  if (!text) {
    return { ok: false, reason: "empty" };
  }

  const normalized = text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");

  const match = normalized.match(
    /^(\d+)\s*(s|seg|segs|segundo|segundos|m|min|mins|minuto|minutos|h|hr|hrs|hora|horas)$/,
  );

  if (!match) {
    return { ok: false, reason: "invalid_format" };
  }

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
  const totalSec = Math.max(0, Math.ceil(ms / 1000));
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
// PERSISTÊNCIA EM DISCO (SOBREVIVE A REINICIALIZAÇÕES)
// ═══════════════════════════════════════════════════════════

function _normalizeRecord(entry) {
  if (!entry || typeof entry !== "object") return null;
  if (entry.tipo !== "abrir" && entry.tipo !== "fechar") return null;
  const executeAt = Number(entry.executeAt);
  if (!Number.isFinite(executeAt) || executeAt <= 0) return null; // Ignora registros legados diario/data

  return {
    id: entry.tipo,
    tipo: entry.tipo,
    durationMs: Number(entry.durationMs) || 0,
    durationLabel: String(entry.durationLabel || ""),
    executeAt,
    createdAt: Number(entry.createdAt) || Date.now(),
    adm: entry.adm || null,
    retries: Number(entry.retries) || 0,
  };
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
      // Garante no máximo 1 registro por tipo ("abrir" / "fechar") por grupo
      const byTipo = new Map();
      for (const h of validos) {
        byTipo.set(h.tipo, h);
      }
      if (byTipo.size > 0) {
        cleaned.push({
          grupoId: gp.grupoId,
          horarios: Array.from(byTipo.values()),
        });
      }
    }
    return cleaned;
  } catch {
    return [];
  }
}

function setHorarios(data, storePath = _schedulerOpts.storePath || DEFAULT_STORE_PATH) {
  const dir = path.dirname(storePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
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

function _clearTimer(grupoId, tipo) {
  const key = _timerKey(grupoId, tipo);
  const existing = _activeTimers.get(key);
  if (existing) {
    clearTimeout(existing.timer);
    _activeTimers.delete(key);
  }
}

function _removeRecordFromStore(grupoId, tipo, expectedExecuteAt = null, storePath) {
  const sp = storePath || _schedulerOpts.storePath || DEFAULT_STORE_PATH;
  const lista = getHorarios(sp);
  const gp = lista.find((g) => g.grupoId === grupoId);
  if (!gp) return false;

  const idx = gp.horarios.findIndex(
    (h) =>
      h.tipo === tipo &&
      (expectedExecuteAt === null || h.executeAt === expectedExecuteAt),
  );
  if (idx < 0) return false;

  gp.horarios.splice(idx, 1);
  const filtered = lista.filter((g) => g.horarios.length > 0);
  setHorarios(filtered, sp);
  return true;
}

// ═══════════════════════════════════════════════════════════
// EXECUÇÃO AUTOMÁTICA COM TRATAMENTO DE ERROS E ANTI-DUPLICAÇÃO
// ═══════════════════════════════════════════════════════════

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

async function _executeSchedule(grupoId, tipo, expectedExecuteAt, options = {}) {
  const sp = options.storePath || _schedulerOpts.storePath || DEFAULT_STORE_PATH;
  const key = _timerKey(grupoId, tipo);

  if (_executingKeys.has(key)) return { skipped: true, reason: "already_executing" };
  _clearTimer(grupoId, tipo);

  // Confirma no disco que o agendamento ainda existe e não foi cancelado/substituído
  const lista = getHorarios(sp);
  const gp = lista.find((g) => g.grupoId === grupoId);
  const record = gp?.horarios.find((h) => h.tipo === tipo);
  if (!record || (expectedExecuteAt !== null && record.executeAt !== expectedExecuteAt)) {
    return { skipped: true, reason: "cancelled_or_replaced" };
  }

  // Se ainda não chegou a hora (ex: chunk intermediário ou chamada antecipada), reagenda
  const remaining = record.executeAt - Date.now();
  if (remaining > 50) {
    _armTimer(grupoId, record, sp);
    return { skipped: true, reason: "not_due_yet" };
  }

  const conn = options.conn || (_schedulerOpts.getConn ? _schedulerOpts.getConn() : global.conn);
  if (!_isConnReady(conn)) {
    // Conexão indisponível no momento: mantém salvo para o reconciliador executar assim que reconectar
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
      const permErr = _isPermissionError(err);

      // Erro temporário de rede/API: permite até 2 novas tentativas curtas (5s) antes de desistir
      if (!permErr && (record.retries || 0) < 2) {
        record.retries = (record.retries || 0) + 1;
        record.executeAt = Date.now() + 5000;
        setHorarios(lista, sp);
        _armTimer(grupoId, record, sp);
        console.error(
          `[HORÁRIOS] Erro temporário ao ${tipo} ${grupoId} (tentativa ${record.retries}/2):`,
          err?.message || err,
        );
        return { ok: false, retrying: true, error: err?.message || String(err) };
      }
    }

    // Remove o agendamento do disco após conclusão ou falha definitiva (sem loop infinito)
    _removeRecordFromStore(grupoId, tipo, record.executeAt, sp);

    if (settingOk) {
      const msgOk =
        tipo === "fechar"
          ? `🔒 *Grupo fechado automaticamente.*\n> Tempo programado: ${record.durationLabel}`
          : `🔓 *Grupo aberto automaticamente.*\n> Tempo programado: ${record.durationLabel}`;

      if (typeof conn.sendMessage === "function") {
        try {
          await conn.sendMessage(grupoId, { text: msgOk });
        } catch (sendErr) {
          console.error(`[HORÁRIOS] Erro ao avisar ${tipo} em ${grupoId}:`, sendErr?.message || sendErr);
        }
      }
      return { ok: true, grupoId, tipo };
    } else {
      console.error(
        `[HORÁRIOS] Falha ao ${tipo} grupo ${grupoId}:`,
        lastError?.message || lastError,
      );
      const msgErr =
        tipo === "fechar"
          ? `⚠️ Não foi possível fechar o grupo automaticamente.\n> Verifique se o bot ainda é administrador.`
          : `⚠️ Não foi possível abrir o grupo automaticamente.\n> Verifique se o bot ainda é administrador.`;

      if (typeof conn.sendMessage === "function") {
        try {
          await conn.sendMessage(grupoId, { text: msgErr });
        } catch { }
      }
      return { ok: false, grupoId, tipo, error: lastError?.message || String(lastError) };
    }
  } finally {
    _executingKeys.delete(key);
  }
}

function _armTimer(grupoId, record, storePath) {
  const sp = storePath || _schedulerOpts.storePath || DEFAULT_STORE_PATH;
  const key = _timerKey(grupoId, record.tipo);
  _clearTimer(grupoId, record.tipo);

  const delayMs = Math.max(0, record.executeAt - Date.now());
  const chunkMs = Math.min(delayMs, MAX_SAFE_TIMEOUT_MS);

  const timer = setTimeout(() => {
    _activeTimers.delete(key);
    _executeSchedule(grupoId, record.tipo, record.executeAt, { storePath: sp }).catch((err) =>
      console.error(`[HORÁRIOS] Erro no timer ${key}:`, err?.message || err),
    );
  }, chunkMs);

  if (typeof timer.unref === "function") {
    // Em produção, o socket mantém o processo vivo; unref não impede shutdown limpo
    // Porém, em testes isolados onde só o timer roda, respeitamos a flag keepRef opcional
    if (!_schedulerOpts.keepTimersRef) {
      timer.unref();
    }
  }

  _activeTimers.set(key, {
    timer,
    executeAt: record.executeAt,
    tipo: record.tipo,
    grupoId,
  });
}

// ═══════════════════════════════════════════════════════════
// API PÚBLICA: AGENDAR, SUBSTITUIR, LISTAR E CANCELAR
// ═══════════════════════════════════════════════════════════

function scheduleGroupAction(grupoId, tipo, rawInput, adm = null, options = {}) {
  if (tipo !== "abrir" && tipo !== "fechar") {
    return { ok: false, reason: "invalid_type" };
  }

  const parsed = parseCountdownInput(rawInput);
  if (!parsed.ok) {
    return { ok: false, reason: parsed.reason };
  }

  const sp = options.storePath || _schedulerOpts.storePath || DEFAULT_STORE_PATH;
  const lista = getHorarios(sp);
  let gp = lista.find((g) => g.grupoId === grupoId);
  if (!gp) {
    gp = { grupoId, horarios: [] };
    lista.push(gp);
  }

  const now = Date.now();
  const prevIdx = gp.horarios.findIndex((h) => h.tipo === tipo);
  const replaced = prevIdx >= 0;
  const previous = replaced ? gp.horarios[prevIdx] : null;

  const record = {
    id: tipo,
    tipo,
    durationMs: parsed.ms,
    durationLabel: parsed.label,
    executeAt: now + parsed.ms,
    createdAt: now,
    adm: adm || null,
    retries: 0,
  };

  if (replaced) {
    gp.horarios[prevIdx] = record;
  } else {
    gp.horarios.push(record);
  }

  setHorarios(lista, sp);
  _armTimer(grupoId, record, sp);

  return {
    ok: true,
    replaced,
    previous,
    schedule: record,
    parsed,
  };
}

function listarHorarios(grupoId, options = {}) {
  const sp = options.storePath || _schedulerOpts.storePath || DEFAULT_STORE_PATH;
  const lista = getHorarios(sp);
  const gp = lista.find((g) => g.grupoId === grupoId);
  if (!gp) return [];
  const now = Date.now();
  return gp.horarios.map((h) => ({
    ...h,
    remainingMs: Math.max(0, h.executeAt - now),
    remainingLabel: formatRemainingTime(Math.max(0, h.executeAt - now)),
  }));
}

function removeHorario(grupoId, target, options = {}) {
  const sp = options.storePath || _schedulerOpts.storePath || DEFAULT_STORE_PATH;
  const norm = String(target || "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");

  let tipo = null;
  if (norm === "abrir" || norm === "abertura" || norm === "abrirgp") {
    tipo = "abrir";
  } else if (norm === "fechar" || norm === "fechamento" || norm === "fechargp") {
    tipo = "fechar";
  } else if (norm === "todos" || norm === "tudo" || norm === "all") {
    const count = zerarHorariosGrupo(grupoId, options);
    return count > 0;
  } else if (!norm) {
    // Se não informou qual e existe exatamente 1 agendamento, cancela ele diretamente
    const current = listarHorarios(grupoId, options);
    if (current.length === 1) {
      tipo = current[0].tipo;
    } else {
      return false;
    }
  } else {
    // Compatibilidade caso tente passar ID
    const current = listarHorarios(grupoId, options);
    const found = current.find((h) => h.id === norm);
    if (found) tipo = found.tipo;
  }

  if (!tipo) return false;
  _clearTimer(grupoId, tipo);
  return _removeRecordFromStore(grupoId, tipo, null, sp);
}

function zerarHorariosGrupo(grupoId, options = {}) {
  const sp = options.storePath || _schedulerOpts.storePath || DEFAULT_STORE_PATH;
  _clearTimer(grupoId, "abrir");
  _clearTimer(grupoId, "fechar");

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
  for (const { timer } of _activeTimers.values()) {
    clearTimeout(timer);
  }
  _activeTimers.clear();
  setHorarios([], sp);
}

// ═══════════════════════════════════════════════════════════
// INICIALIZAÇÃO E RECONCILIAÇÃO APÓS REINICIALIZAÇÃO DO BOT
// ═══════════════════════════════════════════════════════════

async function reconcileSchedulesNow(options = {}) {
  const sp = options.storePath || _schedulerOpts.storePath || DEFAULT_STORE_PATH;
  const lista = getHorarios(sp);
  if (lista.length === 0) return { checked: 0, executed: 0, armed: 0 };

  const now = Date.now();
  let executed = 0;
  let armed = 0;
  let dirty = false;

  for (const gp of lista) {
    for (const h of [...gp.horarios]) {
      const key = _timerKey(gp.grupoId, h.tipo);
      const diff = h.executeAt - now;

      if (diff <= 0) {
        // Descarta agendamentos excessivamente antigos (>24h vencidos) para evitar surpresas
        if (Math.abs(diff) > MAX_EXPIRED_GRACE_MS) {
          _clearTimer(gp.grupoId, h.tipo);
          gp.horarios = gp.horarios.filter((x) => x.tipo !== h.tipo);
          dirty = true;
          continue;
        }
        const res = await _executeSchedule(gp.grupoId, h.tipo, h.executeAt, {
          storePath: sp,
          conn: options.conn,
        });
        if (res?.ok) executed++;
      } else {
        const existing = _activeTimers.get(key);
        if (!existing || existing.executeAt !== h.executeAt) {
          _armTimer(gp.grupoId, h, sp);
          armed++;
        }
      }
    }
  }

  if (dirty) {
    const cleaned = lista.filter((g) => g.horarios.length > 0);
    setHorarios(cleaned, sp);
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

  // Rearma todos os agendamentos futuros imediatamente ao subir o bot
  const bootList = getHorarios(_schedulerOpts.storePath);
  const now = Date.now();
  for (const gp of bootList) {
    for (const h of gp.horarios) {
      if (h.executeAt > now) {
        _armTimer(gp.grupoId, h, _schedulerOpts.storePath);
      }
    }
  }

  // Reconciliação inicial curta (executa qualquer agendamento que venceu durante o restart)
  _startupTimer = setTimeout(() => {
    _startupTimer = null;
    reconcileSchedulesNow({ storePath: _schedulerOpts.storePath }).catch((e) =>
      console.error("[HORÁRIOS] Erro na reconciliação inicial:", e?.message || e),
    );
  }, startupDelayMs);
  if (!_schedulerOpts.keepTimersRef && typeof _startupTimer.unref === "function") {
    _startupTimer.unref();
  }

  // Reconciliação periódica leve (recuperação caso a conexão caia na hora exata)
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
  for (const { timer } of _activeTimers.values()) {
    clearTimeout(timer);
  }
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
  formatRemainingTime,
  getHorarios,
  setHorarios,
  scheduleGroupAction,
  listarHorarios,
  removeHorario,
  zerarHorariosGrupo,
  zerarTodosHorarios,
  reconcileSchedulesNow,
  initHorariosScheduler,
  stopHorariosScheduler,
  _resetInternalStateForTests,
};
