const fs = require("fs");
const path = require("path");

const DEFAULT_GROUPS_DIR = path.resolve(process.cwd(), "dados", "grupos");

const DEFAULT_TIMINGS = {
  manual: {
    initialMinMs: 0,
    initialMaxMs: 0,
    itemMinMs: 900,
    itemMaxMs: 1500,
    retryBaseMs: 2000,
    maxRetries: 3,
    refreshEvery: 15,
  },
  auto: {
    // Intervalo aleatório sorteado individualmente ANTES de cada aprovação: 5s a 60s
    minDelaySec: 5,
    maxDelaySec: 60,
    retryBaseMs: 3000,
    maxRetries: 3,
    refreshEvery: 10,
  },
  pollIntervalMs: 15000,
  startupDelayMs: 5000,
  recentlyProcessedTtlMs: 120000,
  failedJidCooldownMs: 180000,
  permissionCooldownMs: 300000,
  silentApprovalTtlMs: 5 * 60 * 1000, // 5 min para suprimir boas-vindas/X9 de aprovações automáticas
};

// Estado em memória por grupo (independente por grupo)
const _groupStates = new Map();
// Registro de aprovações silenciosas recentes por grupo: Map<groupId, Map<token, expiresAt>>
const _silentApproved = new Map();

let _schedulerTimer = null;
let _startupTimer = null;
let _schedulerConfig = null;

function _getGroupState(groupId) {
  let st = _groupStates.get(groupId);
  if (!st) {
    st = {
      activeJob: null, // { id, mode, action, cancelled, abortWait, promise }
      recentlyProcessed: new Map(), // jidKey -> { action, ts }
      failedCooldown: new Map(), // jidKey -> expiresAt
      permissionCooldownUntil: 0,
      jobCounter: 0,
    };
    _groupStates.set(groupId, st);
  }
  return st;
}

function _randInt(min, max) {
  const lo = Math.max(0, Math.floor(Number(min) || 0));
  const hi = Math.max(lo, Math.floor(Number(max) || lo));
  if (hi === lo) return lo;
  return lo + Math.floor(Math.random() * (hi - lo + 1));
}

function drawAutoApprovalDelayMs(minSec = DEFAULT_TIMINGS.auto.minDelaySec, maxSec = DEFAULT_TIMINGS.auto.maxDelaySec) {
  const lo = Math.max(0, Number(minSec) || 0);
  const hi = Math.max(lo, Number(maxSec) || lo);
  // Se estiver no padrão (segundos inteiros >= 1), sorteia segundos inteiros de 5 a 60s (ex: 12s, 47s, 8s...)
  if (lo >= 1 && Number.isInteger(lo) && Number.isInteger(hi)) {
    return _randInt(lo, hi) * 1000;
  }
  // Suporte a delays curtos (ms) para testes determinísticos rápidos
  return _randInt(Math.round(lo * 1000), Math.round(hi * 1000));
}

function _sleepAbortable(ms, jobCtx) {
  const duration = Math.max(0, Number(ms) || 0);
  if (duration === 0) return Promise.resolve();
  if (jobCtx?.cancelled) return Promise.resolve();

  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (jobCtx && jobCtx.abortWait === abort) {
        jobCtx.abortWait = null;
      }
      resolve();
    };
    const timer = setTimeout(finish, duration);

    const abort = () => {
      clearTimeout(timer);
      finish();
    };

    if (jobCtx) {
      jobCtx.abortWait = abort;
      if (jobCtx.cancelled) abort();
    }
  });
}

// ═══════════════════════════════════════════════════════════
// SUPRESSÃO SILENCIOSA DE BOAS-VINDAS (APENAS AUTOACEITAR)
// ═══════════════════════════════════════════════════════════

function _collectSilentTokens(entryOrList) {
  const arr = Array.isArray(entryOrList) ? entryOrList : [entryOrList];
  const tokens = new Set();

  for (const item of arr) {
    if (!item) continue;
    if (typeof item === "object") {
      for (const field of [item.jid, item.id, item.phoneNumber, item.pn, item.lid]) {
        if (!field) continue;
        const k = normalizeJidKey(field);
        if (k) tokens.add(k);
        const d = String(field).split("@")[0].split(":")[0].replace(/\D/g, "");
        if (d.length >= 8) tokens.add(d);
      }
    } else {
      const s = String(item).trim();
      if (!s) continue;
      const k = normalizeJidKey(s);
      if (k) tokens.add(k);
      const d = s.split("@")[0].split(":")[0].replace(/\D/g, "");
      if (d.length >= 8) tokens.add(d);
    }
  }
  return Array.from(tokens);
}

function _pruneSilentGroup(groupId, now = Date.now()) {
  const map = _silentApproved.get(groupId);
  if (!map) return null;
  for (const [tok, exp] of map.entries()) {
    if (now >= exp) map.delete(tok);
  }
  if (map.size === 0) {
    _silentApproved.delete(groupId);
    return null;
  }
  return map;
}

function markAutoApprovedSilent(groupId, entryOrCandidates, ttlMs = DEFAULT_TIMINGS.silentApprovalTtlMs) {
  if (!groupId) return;
  const tokens = _collectSilentTokens(entryOrCandidates);
  if (tokens.length === 0) return;

  const now = Date.now();
  let map = _pruneSilentGroup(groupId, now);
  if (!map) {
    map = new Map();
    _silentApproved.set(groupId, map);
  }
  const expiresAt = now + Math.max(1000, Number(ttlMs) || DEFAULT_TIMINGS.silentApprovalTtlMs);
  for (const tok of tokens) {
    map.set(tok, expiresAt);
  }
}

function clearAutoApprovedSilent(groupId, entryOrCandidates) {
  if (!groupId) return;
  const map = _silentApproved.get(groupId);
  if (!map) return;
  const tokens = _collectSilentTokens(entryOrCandidates);
  for (const tok of tokens) {
    map.delete(tok);
  }
  if (map.size === 0) _silentApproved.delete(groupId);
}

function isAutoApprovedSilent(groupId, entryOrCandidates) {
  if (!groupId) return false;
  const now = Date.now();
  const map = _pruneSilentGroup(groupId, now);
  if (!map) return false;

  const tokens = _collectSilentTokens(entryOrCandidates);
  for (const tok of tokens) {
    const exp = map.get(tok);
    if (exp && now < exp) return true;
  }
  return false;
}

// ═══════════════════════════════════════════════════════════
// UTILITÁRIOS DE JID, DEDUPLICAÇÃO E ORDENAÇÃO FIFO (CHEGADA)
// ═══════════════════════════════════════════════════════════

function extractRequestJid(entry) {
  if (!entry) return null;
  if (typeof entry === "string") {
    const trimmed = entry.trim();
    if (!trimmed) return null;
    if (trimmed.includes("@")) return trimmed;
    const digits = trimmed.replace(/\D/g, "");
    return digits ? `${digits}@s.whatsapp.net` : null;
  }
  if (typeof entry === "object") {
    const raw = entry.jid || entry.id || entry.phoneNumber || entry.pn || entry.lid;
    if (!raw) return null;
    const str = String(raw).trim();
    if (!str) return null;
    if (str.includes("@")) return str;
    const digits = str.replace(/\D/g, "");
    return digits ? `${digits}@s.whatsapp.net` : null;
  }
  return null;
}

function extractRequestDigits(entry) {
  if (!entry) return "";
  if (typeof entry === "object") {
    const pn = entry.phoneNumber || entry.pn;
    if (pn) {
      const d = String(pn).split("@")[0].split(":")[0].replace(/\D/g, "");
      if (d) return d;
    }
  }
  const jid = extractRequestJid(entry);
  if (!jid) return "";
  return String(jid).split("@")[0].split(":")[0].replace(/\D/g, "");
}

function extractRequestTimestamp(entry) {
  if (!entry || typeof entry !== "object") return null;
  const raw =
    entry.request_time ??
    entry.requestTime ??
    entry.timestamp ??
    entry.t ??
    null;
  if (raw === null || raw === undefined || raw === "") return null;
  const num = Number(raw);
  return Number.isFinite(num) && num > 0 ? num : null;
}

function normalizeJidKey(jid) {
  if (!jid) return "";
  const raw = String(jid).trim().toLowerCase();
  const [userPart, domain] = raw.split("@");
  const cleanUser = (userPart || "").split(":")[0];
  return domain ? `${cleanUser}@${domain}` : cleanUser;
}

/**
 * Deduplica e organiza rigorosamente por ORDEM DE CHEGADA (FIFO):
 * - Quem tem request_time menor chegou primeiro e é aprovado primeiro.
 * - Em caso de empate ou ausência de request_time, preserva a ordem original recebida.
 */
function dedupePendingRequests(list) {
  if (!Array.isArray(list)) return [];
  const seenKeys = new Set();
  const result = [];

  for (let idx = 0; idx < list.length; idx++) {
    const item = list[idx];
    const jid = extractRequestJid(item);
    if (!jid) continue;
    const key = normalizeJidKey(jid);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    result.push({
      raw: item,
      jid,
      key,
      digits: extractRequestDigits(item),
      requestTime: extractRequestTimestamp(item),
      originalIndex: idx,
    });
  }

  result.sort((a, b) => {
    if (a.requestTime !== null && b.requestTime !== null && a.requestTime !== b.requestTime) {
      return a.requestTime - b.requestTime;
    }
    if (a.requestTime !== null && b.requestTime === null) return -1;
    if (a.requestTime === null && b.requestTime !== null) return 1;
    return a.originalIndex - b.originalIndex;
  });

  return result;
}

function findMatchingPendingRequest(list, targetQuery) {
  if (!targetQuery) return null;
  const deduped = dedupePendingRequests(list);
  const rawQuery = String(targetQuery).trim();
  const normQueryJid = rawQuery.includes("@") ? normalizeJidKey(rawQuery) : null;
  const queryDigits = rawQuery.split("@")[0].split(":")[0].replace(/\D/g, "");

  return (
    deduped.find((item) => {
      if (normQueryJid && item.key === normQueryJid) return true;
      if (!queryDigits) return false;
      if (item.digits === queryDigits) return true;
      if (
        queryDigits.length >= 8 &&
        item.digits.length >= 8 &&
        item.digits.endsWith(queryDigits.slice(-8))
      ) {
        return true;
      }
      return false;
    }) || null
  );
}

// ═══════════════════════════════════════════════════════════
// PERSISTÊNCIA INDIVIDUAL POR GRUPO
// ═══════════════════════════════════════════════════════════

function getGroupFilePath(groupId, groupsDir = DEFAULT_GROUPS_DIR) {
  return path.join(groupsDir, `${groupId}.json`);
}

function readGroupConfig(groupId, groupsDir = DEFAULT_GROUPS_DIR) {
  const filePath = getGroupFilePath(groupId, groupsDir);
  if (!fs.existsSync(filePath)) return null;
  try {
    const raw = fs.readFileSync(filePath, "utf-8");
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length > 0 && typeof parsed[0] === "object") {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

function writeGroupConfigAtomic(groupId, data, groupsDir = DEFAULT_GROUPS_DIR) {
  fs.mkdirSync(groupsDir, { recursive: true });
  const filePath = getGroupFilePath(groupId, groupsDir);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const payload = JSON.stringify(data, null, 2) + "\n";
  fs.writeFileSync(tmpPath, payload, "utf-8");
  try {
    fs.renameSync(tmpPath, filePath);
  } catch {
    fs.writeFileSync(filePath, payload, "utf-8");
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch { }
  }
}

function isAutoAceitarEnabled(groupId, groupsDir = DEFAULT_GROUPS_DIR) {
  if (!groupId || !String(groupId).endsWith("@g.us")) return false;
  const cfg = readGroupConfig(groupId, groupsDir);
  return Boolean(cfg?.[0]?.autoaceitar === true);
}

function setAutoAceitarEnabled(groupId, enabled, options = {}) {
  const groupsDir = options.groupsDir || DEFAULT_GROUPS_DIR;
  const dataGpRef = options.dataGpRef || null;
  const nextVal = Boolean(enabled);

  let cfg = readGroupConfig(groupId, groupsDir);
  if (!cfg) {
    if (Array.isArray(dataGpRef) && dataGpRef[0] && typeof dataGpRef[0] === "object") {
      cfg = dataGpRef;
    } else {
      cfg = [{ groupId, autoaceitar: nextVal }];
    }
  }

  cfg[0].autoaceitar = nextVal;
  if (Array.isArray(dataGpRef) && dataGpRef[0] && typeof dataGpRef[0] === "object") {
    dataGpRef[0].autoaceitar = nextVal;
  }

  writeGroupConfigAtomic(groupId, cfg, groupsDir);

  if (!nextVal) {
    stopAutoAceitarForGroup(groupId);
  } else {
    const st = _getGroupState(groupId);
    st.permissionCooldownUntil = 0;
  }

  return nextVal;
}

function toggleAutoAceitar(groupId, options = {}) {
  const groupsDir = options.groupsDir || DEFAULT_GROUPS_DIR;
  const current = isAutoAceitarEnabled(groupId, groupsDir);
  const next = !current;
  setAutoAceitarEnabled(groupId, next, options);
  return { enabled: next, previous: current };
}

function listAutoAceitarEnabledGroups(groupsDir = DEFAULT_GROUPS_DIR) {
  if (!fs.existsSync(groupsDir)) return [];
  let files = [];
  try {
    files = fs.readdirSync(groupsDir);
  } catch {
    return [];
  }

  const enabledGroups = [];
  for (const file of files) {
    if (!file.endsWith("@g.us.json")) continue;
    const groupId = file.slice(0, -5);
    if (isAutoAceitarEnabled(groupId, groupsDir)) {
      enabledGroups.push(groupId);
    }
  }
  return enabledGroups;
}

// ═══════════════════════════════════════════════════════════
// CLASSIFICAÇÃO DE STATUS E ERROS DA API DO WHATSAPP/BAILEYS
// ═══════════════════════════════════════════════════════════

function classifyResultStatus(status) {
  if (status === undefined || status === null || status === "") return "ambiguous";
  const s = String(status).trim().toLowerCase();
  if (s === "200" || s === "ok") return "success";
  if (
    s === "404" ||
    s === "409" ||
    s === "410" ||
    s.includes("not-found") ||
    s.includes("conflict") ||
    s.includes("already") ||
    s.includes("gone") ||
    s.includes("expired")
  ) {
    return "already_gone";
  }
  if (
    s === "401" ||
    s === "403" ||
    s.includes("not-authorized") ||
    s.includes("forbidden")
  ) {
    return "permission_denied";
  }
  if (
    s === "429" ||
    s === "500" ||
    s === "502" ||
    s === "503" ||
    s === "504" ||
    s.includes("rate-overlimit") ||
    s.includes("overlimit") ||
    s.includes("resource-constraint") ||
    s.includes("internal-server-error") ||
    s.includes("service-unavailable") ||
    s.includes("timeout")
  ) {
    return "retryable";
  }
  return "failed";
}

function classifyThrownError(err) {
  const code =
    err?.output?.statusCode ??
    err?.statusCode ??
    err?.status ??
    err?.data ??
    err?.code ??
    "";
  const msg = String(err?.message || err || "").toLowerCase();
  const codeStr = String(code).trim().toLowerCase();

  if (
    codeStr === "401" ||
    codeStr === "403" ||
    msg.includes("not-authorized") ||
    msg.includes("forbidden")
  ) {
    return "permission_denied";
  }

  if (
    codeStr === "404" ||
    codeStr === "409" ||
    codeStr === "410" ||
    msg.includes("item-not-found") ||
    msg.includes("not-found") ||
    msg.includes("conflict") ||
    msg.includes("already")
  ) {
    return "already_gone";
  }

  if (
    codeStr === "429" ||
    codeStr === "500" ||
    codeStr === "502" ||
    codeStr === "503" ||
    codeStr === "504" ||
    codeStr === "etimedout" ||
    codeStr === "econnreset" ||
    codeStr === "econnrefused" ||
    codeStr === "eai_again" ||
    msg.includes("rate-overlimit") ||
    msg.includes("rate limit") ||
    msg.includes("overlimit") ||
    msg.includes("timed out") ||
    msg.includes("timeout") ||
    msg.includes("connection closed") ||
    msg.includes("stream errored") ||
    msg.includes("service-unavailable") ||
    msg.includes("internal-server-error") ||
    msg.includes("resource-constraint") ||
    msg.includes("econnreset") ||
    msg.includes("etimedout")
  ) {
    return "retryable";
  }

  return "failed";
}

// ═══════════════════════════════════════════════════════════
// CONSULTA SEGURA DE PENDENTES (COM RETRY PARA ERROS TRANSITÓRIOS)
// ═══════════════════════════════════════════════════════════

async function fetchPendingRequestsSafe(conn, groupId, options = {}) {
  const maxRetries = options.maxRetries ?? 2;
  const retryBaseMs = options.retryBaseMs ?? 1500;
  const jobCtx = options.jobCtx || null;

  let lastErr = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (jobCtx?.cancelled) return { ok: false, aborted: true, list: [] };
    try {
      const raw = await conn.groupRequestParticipantsList(groupId);
      const list = dedupePendingRequests(Array.isArray(raw) ? raw : []);
      return { ok: true, list };
    } catch (err) {
      lastErr = err;
      const kind = classifyThrownError(err);
      if (kind === "permission_denied") {
        return { ok: false, permissionError: true, error: err, list: [] };
      }
      if (kind !== "retryable" || attempt >= maxRetries) {
        return { ok: false, error: err, list: [] };
      }
      const backoff = retryBaseMs * Math.pow(2, attempt) + _randInt(0, 400);
      await _sleepAbortable(backoff, jobCtx);
    }
  }
  return { ok: false, error: lastErr, list: [] };
}

// ═══════════════════════════════════════════════════════════
// CONTROLE DE FILA / CONCORRÊNCIA POR GRUPO
// ═══════════════════════════════════════════════════════════

function stopAutoAceitarForGroup(groupId) {
  const st = _groupStates.get(groupId);
  if (!st || !st.activeJob) return false;
  if (st.activeJob.mode === "auto") {
    st.activeJob.cancelled = true;
    if (typeof st.activeJob.abortWait === "function") {
      try {
        st.activeJob.abortWait();
      } catch { }
    }
    return true;
  }
  return false;
}

function isGroupProcessing(groupId) {
  const st = _groupStates.get(groupId);
  return Boolean(st && st.activeJob);
}

async function _acquireGroupLock(groupId, mode, action) {
  const st = _getGroupState(groupId);

  if (mode === "auto" && st.activeJob) {
    return null;
  }

  // Comando manual do ADM tem prioridade e pausa imediatamente o loop automático
  if (mode === "manual" && st.activeJob && st.activeJob.mode === "auto") {
    stopAutoAceitarForGroup(groupId);
  }

  while (st.activeJob) {
    const prevPromise = st.activeJob.promise;
    if (!prevPromise) break;
    try {
      await prevPromise;
    } catch { }
    if (mode === "auto" && st.activeJob) {
      return null;
    }
  }

  let releaseResolve;
  const donePromise = new Promise((r) => {
    releaseResolve = r;
  });

  const jobCtx = {
    id: ++st.jobCounter,
    mode,
    action,
    cancelled: false,
    abortWait: null,
    promise: donePromise,
    release: () => {
      if (st.activeJob === jobCtx) {
        st.activeJob = null;
      }
      releaseResolve();
    },
  };

  st.activeJob = jobCtx;
  return jobCtx;
}

function _cleanupGroupMaps(st, now) {
  for (const [k, v] of st.recentlyProcessed.entries()) {
    if (now - v.ts > DEFAULT_TIMINGS.recentlyProcessedTtlMs) {
      st.recentlyProcessed.delete(k);
    }
  }
  for (const [k, exp] of st.failedCooldown.entries()) {
    if (now >= exp) {
      st.failedCooldown.delete(k);
    }
  }
}

// ═══════════════════════════════════════════════════════════
// PROCESSAMENTO INDIVIDUAL COM RETRY E VERIFICAÇÃO REAL
// ═══════════════════════════════════════════════════════════

async function _isStillPending(conn, groupId, jidKey, jobCtx, timings) {
  const check = await fetchPendingRequestsSafe(conn, groupId, {
    maxRetries: 1,
    retryBaseMs: Math.min(timings.retryBaseMs, 1000),
    jobCtx,
  });
  if (!check.ok) return null;
  return check.list.some((item) => item.key === jidKey);
}

async function _processSingleMember({
  conn,
  groupId,
  item,
  action,
  mode,
  jobCtx,
  shouldContinue,
  timings,
}) {
  const maxRetries = Math.max(0, Number(timings.maxRetries ?? 3));
  const retryBaseMs = Math.max(0, Number(timings.retryBaseMs ?? 2000));

  let lastReason = "unknown";
  let lastStatus = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (jobCtx.cancelled || !shouldContinue()) {
      return { outcome: "aborted", jid: item.jid, key: item.key };
    }

    // Marca supressão silenciosa ANTES do update em modo auto (evita race com group-participants.update!)
    if (mode === "auto" && action === "approve") {
      markAutoApprovedSilent(groupId, [item.raw, item.jid, item.digits]);
    }

    try {
      const res = await conn.groupRequestParticipantsUpdate(groupId, [item.jid], action);
      const arr = Array.isArray(res) ? res : [];
      const match =
        arr.find((r) => normalizeJidKey(r?.jid) === item.key) ||
        (arr.length === 1 ? arr[0] : null);

      const statusKind = match ? classifyResultStatus(match.status) : "ambiguous";

      if (statusKind === "success") {
        return { outcome: "success", jid: item.jid, key: item.key, status: "200" };
      }

      if (statusKind === "already_gone") {
        if (mode === "auto") clearAutoApprovedSilent(groupId, [item.raw, item.jid, item.digits]);
        return {
          outcome: "already_gone",
          jid: item.jid,
          key: item.key,
          status: String(match?.status || "404"),
        };
      }

      if (statusKind === "permission_denied") {
        if (mode === "auto") clearAutoApprovedSilent(groupId, [item.raw, item.jid, item.digits]);
        return {
          outcome: "permission_denied",
          jid: item.jid,
          key: item.key,
          status: String(match?.status || "403"),
          reason: "Sem permissão de administrador ou modo aprovação desativado",
        };
      }

      if (statusKind === "ambiguous") {
        const stillThere = await _isStillPending(conn, groupId, item.key, jobCtx, timings);
        if (stillThere === false) {
          return {
            outcome: "success",
            jid: item.jid,
            key: item.key,
            status: "verified_removed",
          };
        }
        if (mode === "auto") clearAutoApprovedSilent(groupId, [item.raw, item.jid, item.digits]);
        lastReason = "Resposta vazia/ambígua da API";
        lastStatus = "ambiguous";
        if (attempt < maxRetries) {
          const waitMs = retryBaseMs * Math.pow(2, attempt) + _randInt(0, Math.min(500, retryBaseMs));
          await _sleepAbortable(waitMs, jobCtx);
          continue;
        }
        return {
          outcome: "failed",
          jid: item.jid,
          key: item.key,
          status: lastStatus,
          reason: lastReason,
        };
      }

      if (statusKind === "retryable") {
        if (mode === "auto") clearAutoApprovedSilent(groupId, [item.raw, item.jid, item.digits]);
        lastReason = `Limitação temporária (${match?.status})`;
        lastStatus = String(match?.status);
        if (attempt < maxRetries) {
          const waitMs = retryBaseMs * Math.pow(2, attempt) + _randInt(0, Math.min(800, retryBaseMs));
          await _sleepAbortable(waitMs, jobCtx);
          continue;
        }
        return {
          outcome: "failed",
          jid: item.jid,
          key: item.key,
          status: lastStatus,
          reason: lastReason,
        };
      }

      if (mode === "auto") clearAutoApprovedSilent(groupId, [item.raw, item.jid, item.digits]);
      return {
        outcome: "failed",
        jid: item.jid,
        key: item.key,
        status: String(match?.status || "error"),
        reason: `Status ${match?.status || "desconhecido"}`,
      };
    } catch (err) {
      const errKind = classifyThrownError(err);
      lastReason = err?.message || String(err);
      lastStatus = String(err?.output?.statusCode || err?.data || err?.code || "throw");

      if (errKind === "permission_denied") {
        if (mode === "auto") clearAutoApprovedSilent(groupId, [item.raw, item.jid, item.digits]);
        return {
          outcome: "permission_denied",
          jid: item.jid,
          key: item.key,
          status: lastStatus,
          reason: lastReason,
        };
      }

      if (errKind === "already_gone") {
        if (mode === "auto") clearAutoApprovedSilent(groupId, [item.raw, item.jid, item.digits]);
        return {
          outcome: "already_gone",
          jid: item.jid,
          key: item.key,
          status: lastStatus,
          reason: lastReason,
        };
      }

      if (errKind === "retryable") {
        const stillThere = await _isStillPending(conn, groupId, item.key, jobCtx, timings);
        if (stillThere === false) {
          return {
            outcome: "success",
            jid: item.jid,
            key: item.key,
            status: "verified_after_error",
          };
        }
        if (mode === "auto") clearAutoApprovedSilent(groupId, [item.raw, item.jid, item.digits]);
        if (attempt < maxRetries) {
          const waitMs = retryBaseMs * Math.pow(2, attempt) + _randInt(0, Math.min(800, retryBaseMs));
          await _sleepAbortable(waitMs, jobCtx);
          continue;
        }
      } else {
        if (mode === "auto") clearAutoApprovedSilent(groupId, [item.raw, item.jid, item.digits]);
      }

      return {
        outcome: "failed",
        jid: item.jid,
        key: item.key,
        status: lastStatus,
        reason: lastReason,
      };
    }
  }

  if (mode === "auto") clearAutoApprovedSilent(groupId, [item.raw, item.jid, item.digits]);
  return {
    outcome: "failed",
    jid: item.jid,
    key: item.key,
    status: lastStatus,
    reason: lastReason,
  };
}

// ═══════════════════════════════════════════════════════════
// MOTOR COMPARTILHADO: FILA SEQUENCIAL FIFO DE SOLICITAÇÕES
// ═══════════════════════════════════════════════════════════

async function processJoinRequests(options = {}) {
  const {
    conn,
    groupId,
    action = "approve", // "approve" | "reject"
    mode = "manual", // "manual" | "auto"
    targetQuery = null,
    limit = null,
    preloadedPending = null,
    shouldContinue = () => true,
    onProgress = null,
    onDelayDrawn = null,
    delays = {},
    groupsDir = DEFAULT_GROUPS_DIR,
  } = options;

  if (!conn || typeof conn.groupRequestParticipantsUpdate !== "function") {
    return {
      ok: false,
      error: "Conexão indisponível para gerenciar solicitações.",
      action,
      mode,
      requested: 0,
      succeeded: 0,
      skippedAlreadyGone: 0,
      failed: 0,
      remaining: 0,
      stoppedEarly: false,
      permissionError: false,
      succeededJids: [],
      alreadyGoneJids: [],
      failedDetails: [],
      drawnDelaysMs: [],
    };
  }

  const baseTimings = mode === "auto" ? DEFAULT_TIMINGS.auto : DEFAULT_TIMINGS.manual;
  const timings = {
    minDelaySec: delays.minDelaySec ?? baseTimings.minDelaySec ?? 5,
    maxDelaySec: delays.maxDelaySec ?? baseTimings.maxDelaySec ?? 60,
    itemMinMs: delays.itemMinMs ?? baseTimings.itemMinMs ?? 900,
    itemMaxMs: delays.itemMaxMs ?? baseTimings.itemMaxMs ?? 1500,
    retryBaseMs: delays.retryBaseMs ?? baseTimings.retryBaseMs ?? 2000,
    maxRetries: delays.maxRetries ?? baseTimings.maxRetries ?? 3,
    refreshEvery: delays.refreshEvery ?? baseTimings.refreshEvery ?? 10,
  };

  const st = _getGroupState(groupId);
  const jobCtx = await _acquireGroupLock(groupId, mode, action);
  if (!jobCtx) {
    return {
      ok: true,
      skippedBusy: true,
      action,
      mode,
      requested: 0,
      succeeded: 0,
      skippedAlreadyGone: 0,
      failed: 0,
      remaining: 0,
      stoppedEarly: false,
      permissionError: false,
      succeededJids: [],
      alreadyGoneJids: [],
      failedDetails: [],
      drawnDelaysMs: [],
    };
  }

  const checkAlive = () => {
    if (jobCtx.cancelled) return false;
    if (mode === "auto" && !isAutoAceitarEnabled(groupId, groupsDir)) {
      jobCtx.cancelled = true;
      return false;
    }
    return Boolean(shouldContinue());
  };

  try {
    const now = Date.now();
    _cleanupGroupMaps(st, now);

    // 1. Obter lista inicial ordenada rigorosamente por ordem de chegada (FIFO)
    let pendingList = null;
    if (Array.isArray(preloadedPending)) {
      pendingList = dedupePendingRequests(preloadedPending);
    } else {
      const fetched = await fetchPendingRequestsSafe(conn, groupId, {
        maxRetries: timings.maxRetries,
        retryBaseMs: timings.retryBaseMs,
        jobCtx,
      });
      if (!fetched.ok) {
        if (fetched.permissionError) {
          st.permissionCooldownUntil = Date.now() + DEFAULT_TIMINGS.permissionCooldownMs;
        }
        return {
          ok: false,
          aborted: Boolean(fetched.aborted),
          permissionError: Boolean(fetched.permissionError),
          error: fetched.error?.message || String(fetched.error || "Erro ao consultar solicitações"),
          action,
          mode,
          requested: 0,
          succeeded: 0,
          skippedAlreadyGone: 0,
          failed: 0,
          remaining: 0,
          stoppedEarly: Boolean(fetched.aborted),
          succeededJids: [],
          alreadyGoneJids: [],
          failedDetails: [],
          drawnDelaysMs: [],
        };
      }
      pendingList = fetched.list;
    }

    if (pendingList.length === 0) {
      return {
        ok: true,
        empty: true,
        action,
        mode,
        requested: 0,
        succeeded: 0,
        skippedAlreadyGone: 0,
        failed: 0,
        remaining: 0,
        stoppedEarly: false,
        permissionError: false,
        succeededJids: [],
        alreadyGoneJids: [],
        failedDetails: [],
        drawnDelaysMs: [],
      };
    }

    // 2. Selecionar alvos preservando integralmente a ordem FIFO
    let queue = pendingList;
    if (targetQuery) {
      const matched = findMatchingPendingRequest(pendingList, targetQuery);
      if (!matched) {
        return {
          ok: true,
          notFoundTarget: true,
          action,
          mode,
          requested: 0,
          succeeded: 0,
          skippedAlreadyGone: 0,
          failed: 0,
          remaining: pendingList.length,
          stoppedEarly: false,
          permissionError: false,
          succeededJids: [],
          alreadyGoneJids: [],
          failedDetails: [],
          drawnDelaysMs: [],
        };
      }
      queue = [matched];
    } else if (Number.isInteger(limit) && limit > 0) {
      queue = pendingList.slice(0, limit);
    }

    if (mode === "auto") {
      const tsNow = Date.now();
      queue = queue.filter((item) => {
        const recent = st.recentlyProcessed.get(item.key);
        if (recent && tsNow - recent.ts < DEFAULT_TIMINGS.recentlyProcessedTtlMs) {
          return false;
        }
        const failUntil = st.failedCooldown.get(item.key);
        if (failUntil && tsNow < failUntil) {
          return false;
        }
        return true;
      });
    }

    if (queue.length === 0) {
      return {
        ok: true,
        empty: true,
        action,
        mode,
        requested: 0,
        succeeded: 0,
        skippedAlreadyGone: 0,
        failed: 0,
        remaining: pendingList.length,
        stoppedEarly: false,
        permissionError: false,
        succeededJids: [],
        alreadyGoneJids: [],
        failedDetails: [],
        drawnDelaysMs: [],
      };
    }

    // 3. Processamento SEQUENCIAL (1 por vez) rigorosamente na ordem de chegada
    const seenInRun = new Set();
    const succeededMap = new Map(); // key -> jid
    const alreadyGoneJids = [];
    const failedDetails = [];
    const drawnDelaysMs = [];
    let stoppedEarly = false;
    let permissionError = false;
    let livePendingKeys = null;

    for (let i = 0; i < queue.length; i++) {
      if (!checkAlive()) {
        stoppedEarly = true;
        break;
      }

      const item = queue[i];
      if (seenInRun.has(item.key)) continue;
      seenInRun.add(item.key);

      // Em modo auto: sorteia intervalo aleatório individual (5 a 60s) ANTES de cada aprovação
      if (mode === "auto") {
        const drawnMs = drawAutoApprovalDelayMs(timings.minDelaySec, timings.maxDelaySec);
        drawnDelaysMs.push(drawnMs);
        if (typeof onDelayDrawn === "function") {
          try {
            onDelayDrawn({ item, delayMs: drawnMs, index: i });
          } catch { }
        }
        await _sleepAbortable(drawnMs, jobCtx);
        if (!checkAlive()) {
          stoppedEarly = true;
          break;
        }
      }

      // Reconsulta periódica em filas grandes (ou antes de aprovar em modo auto se passou tempo)
      // para pular imediatamente quem cancelou durante a espera sem gastar requisição desnecessária
      if (
        (mode === "auto" && i > 0 && timings.refreshEvery > 0 && i % timings.refreshEvery === 0) ||
        (mode === "manual" && i > 0 && timings.refreshEvery > 0 && i % timings.refreshEvery === 0)
      ) {
        const snap = await fetchPendingRequestsSafe(conn, groupId, {
          maxRetries: 1,
          retryBaseMs: Math.min(timings.retryBaseMs, 1000),
          jobCtx,
        });
        if (snap.ok) {
          livePendingKeys = new Set(snap.list.map((p) => p.key));
        }
      }

      if (livePendingKeys && !livePendingKeys.has(item.key)) {
        alreadyGoneJids.push(item.jid);
        continue;
      }

      const res = await _processSingleMember({
        conn,
        groupId,
        item,
        action,
        mode,
        jobCtx,
        shouldContinue: checkAlive,
        timings,
      });

      if (res.outcome === "aborted") {
        stoppedEarly = true;
        break;
      }

      if (res.outcome === "success") {
        succeededMap.set(item.key, item.jid);
        st.recentlyProcessed.set(item.key, { action, ts: Date.now() });
        st.failedCooldown.delete(item.key);
      } else if (res.outcome === "already_gone") {
        alreadyGoneJids.push(item.jid);
        st.recentlyProcessed.set(item.key, { action: "gone", ts: Date.now() });
      } else if (res.outcome === "permission_denied") {
        permissionError = true;
        st.permissionCooldownUntil = Date.now() + DEFAULT_TIMINGS.permissionCooldownMs;
        failedDetails.push({
          jid: item.jid,
          status: res.status,
          reason: res.reason,
        });
        stoppedEarly = true;
        break;
      } else {
        failedDetails.push({
          jid: item.jid,
          status: res.status,
          reason: res.reason,
        });
        if (mode === "auto") {
          st.failedCooldown.set(
            item.key,
            Date.now() + DEFAULT_TIMINGS.failedJidCooldownMs,
          );
        }
      }

      if (typeof onProgress === "function") {
        try {
          onProgress({
            processed: i + 1,
            total: queue.length,
            succeeded: succeededMap.size,
            alreadyGone: alreadyGoneJids.length,
            failed: failedDetails.length,
            lastItem: item,
            lastOutcome: res.outcome,
          });
        } catch { }
      }

      // Modo manual: intervalo suave entre solicitações (modo auto já sorteia ANTES de cada item!)
      if (mode === "manual" && i < queue.length - 1 && checkAlive()) {
        const waitBetween = _randInt(timings.itemMinMs, timings.itemMaxMs);
        await _sleepAbortable(waitBetween, jobCtx);
      }
    }

    // 4. Verificação final real contra o estado atual no WhatsApp
    let remainingCount = Math.max(0, pendingList.length - queue.length);
    if (!permissionError && !jobCtx.cancelled) {
      const verify = await fetchPendingRequestsSafe(conn, groupId, {
        maxRetries: 1,
        retryBaseMs: Math.min(timings.retryBaseMs, 1000),
        jobCtx,
      });
      if (verify.ok) {
        remainingCount = verify.list.length;
        const stillPendingSet = new Set(verify.list.map((p) => p.key));

        for (const [key, jid] of Array.from(succeededMap.entries())) {
          if (stillPendingSet.has(key)) {
            succeededMap.delete(key);
            st.recentlyProcessed.delete(key);
            if (mode === "auto") clearAutoApprovedSilent(groupId, jid);
            failedDetails.push({
              jid,
              status: "unverified_still_pending",
              reason: "Permaneceu pendente após verificação final",
            });
          }
        }
      }
    }

    const succeededJids = Array.from(succeededMap.values());

    return {
      ok: !permissionError,
      action,
      mode,
      requested: queue.length,
      totalInitialPending: pendingList.length,
      succeeded: succeededJids.length,
      skippedAlreadyGone: alreadyGoneJids.length,
      failed: failedDetails.length,
      remaining: remainingCount,
      stoppedEarly,
      permissionError,
      succeededJids,
      alreadyGoneJids,
      failedDetails,
      drawnDelaysMs,
    };
  } finally {
    jobCtx.release();
  }
}

// ═══════════════════════════════════════════════════════════
// EXECUÇÃO CONTÍNUA E AGENDADOR INDEPENDENTE POR GRUPO
// ═══════════════════════════════════════════════════════════

async function triggerAutoAceitarCheck(groupId, conn, options = {}) {
  const groupsDir = options.groupsDir || DEFAULT_GROUPS_DIR;
  if (!groupId || !conn) return null;
  if (!isAutoAceitarEnabled(groupId, groupsDir)) return null;

  const st = _getGroupState(groupId);
  if (st.activeJob) return null;
  if (st.permissionCooldownUntil && Date.now() < st.permissionCooldownUntil) {
    return null;
  }

  const maxPasses = options.maxPasses ?? 20;
  let lastReport = null;

  for (let pass = 0; pass < maxPasses; pass++) {
    if (!isAutoAceitarEnabled(groupId, groupsDir)) break;

    const report = await processJoinRequests({
      conn,
      groupId,
      action: "approve",
      mode: "auto",
      groupsDir,
      delays: options.delays || {},
      onProgress: options.onProgress || null,
      onDelayDrawn: options.onDelayDrawn || null,
    });

    lastReport = report;

    if (
      !report ||
      report.skippedBusy ||
      report.empty ||
      report.stoppedEarly ||
      report.permissionError
    ) {
      break;
    }

    const madeProgress = report.succeeded > 0 || report.skippedAlreadyGone > 0;
    if (!madeProgress || report.remaining <= 0) {
      break;
    }
  }

  return lastReport;
}

async function runAutoAceitarTickNow(options = {}) {
  const cfg = { ...(_schedulerConfig || {}), ...options };
  const groupsDir = cfg.groupsDir || DEFAULT_GROUPS_DIR;
  const getConn = cfg.getConn || (() => global.conn);
  const conn = typeof getConn === "function" ? getConn() : null;

  if (!conn || typeof conn.groupRequestParticipantsList !== "function") {
    return { ok: false, reason: "no_conn", checked: 0 };
  }

  const enabledGroups = listAutoAceitarEnabledGroups(groupsDir);
  // Processamento INDEPENDENTE por grupo: cada grupo dispara sua própria fila sem bloquear outros grupos
  const tasks = [];
  for (const groupId of enabledGroups) {
    if (!isAutoAceitarEnabled(groupId, groupsDir)) continue;
    if (isGroupProcessing(groupId)) continue;

    const p = triggerAutoAceitarCheck(groupId, conn, {
      groupsDir,
      delays: cfg.delays || {},
    })
      .then((res) => ({ groupId, res }))
      .catch((err) => {
        console.error(`[AUTOACEITAR] Erro no grupo ${groupId}:`, err?.message || err);
        return { groupId, error: err?.message || String(err) };
      });
    tasks.push(p);
  }

  const results = await Promise.all(tasks);
  return { ok: true, checked: enabledGroups.length, results };
}

function initAutoAceitarScheduler(options = {}) {
  if (_schedulerTimer) return true;

  const pollIntervalMs = Math.max(
    500,
    Number(options.pollIntervalMs ?? DEFAULT_TIMINGS.pollIntervalMs),
  );
  const startupDelayMs = Math.max(
    0,
    Number(options.startupDelayMs ?? DEFAULT_TIMINGS.startupDelayMs),
  );

  _schedulerConfig = {
    groupsDir: options.groupsDir || DEFAULT_GROUPS_DIR,
    getConn: options.getConn || (() => global.conn),
    delays: options.delays || {},
  };

  if (startupDelayMs === 0) {
    setImmediate(() => {
      runAutoAceitarTickNow().catch(() => { });
    });
  } else {
    _startupTimer = setTimeout(() => {
      _startupTimer = null;
      runAutoAceitarTickNow().catch(() => { });
    }, startupDelayMs);
    if (typeof _startupTimer.unref === "function") _startupTimer.unref();
  }

  _schedulerTimer = setInterval(() => {
    runAutoAceitarTickNow().catch(() => { });
  }, pollIntervalMs);
  if (typeof _schedulerTimer.unref === "function") _schedulerTimer.unref();

  return true;
}

function stopAutoAceitarScheduler() {
  if (_startupTimer) {
    clearTimeout(_startupTimer);
    _startupTimer = null;
  }
  if (_schedulerTimer) {
    clearInterval(_schedulerTimer);
    _schedulerTimer = null;
  }
  for (const groupId of _groupStates.keys()) {
    stopAutoAceitarForGroup(groupId);
  }
  _schedulerConfig = null;
}

function _resetInternalStateForTests() {
  stopAutoAceitarScheduler();
  _groupStates.clear();
  _silentApproved.clear();
}

module.exports = {
  DEFAULT_GROUPS_DIR,
  DEFAULT_TIMINGS,
  drawAutoApprovalDelayMs,
  markAutoApprovedSilent,
  clearAutoApprovedSilent,
  isAutoApprovedSilent,
  extractRequestJid,
  extractRequestDigits,
  extractRequestTimestamp,
  normalizeJidKey,
  dedupePendingRequests,
  findMatchingPendingRequest,
  classifyResultStatus,
  classifyThrownError,
  getGroupFilePath,
  readGroupConfig,
  isAutoAceitarEnabled,
  setAutoAceitarEnabled,
  toggleAutoAceitar,
  listAutoAceitarEnabledGroups,
  fetchPendingRequestsSafe,
  processJoinRequests,
  stopAutoAceitarForGroup,
  isGroupProcessing,
  triggerAutoAceitarCheck,
  runAutoAceitarTickNow,
  initAutoAceitarScheduler,
  stopAutoAceitarScheduler,
  _resetInternalStateForTests,
};
