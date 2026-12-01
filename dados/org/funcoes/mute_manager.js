const fs = require("fs");
const path = require("path");

const DEFAULT_GROUPS_DIR = path.resolve(process.cwd(), "dados", "grupos");

const DEFAULT_CONFIG = {
  baseDeleteIntervalMs: 180, // Ritmo suave padrão (~5 deletes/s) sem sobrecarregar WebSocket
  burstDeleteIntervalMs: 320, // Ritmo sob fila longa (>15 msgs)
  burstThreshold: 15,
  maxQueuePerGroup: 500, // Proteção anti-OOM em rajadas extremas
  maxRetriesPerMessage: 4,
  retryBaseDelayMs: 1000,
  reconnectWaitBaseMs: 1000,
  reconnectWaitMaxMs: 5000,
  maxReconnectWaits: 30, // Aguarda até ~2 min por reconexão antes de desistir de uma msg
  dedupeTtlMs: 120000,
  counterFlushDebounceMs: 1500,
};

// Cache em memória do estado de mute por grupo: Map<groupId, Record<canonicalJid, MuteEntry>>
const _groupMuteCache = new Map();
// Debounce timers para flush de contadores de mensagens deletadas
const _flushTimers = new Map();
// Filas assíncronas de exclusão independentes por grupo: Map<groupId, GroupQueueState>
const _deleteQueues = new Map();

let _config = { ...DEFAULT_CONFIG };
let _defaultGroupsDir = DEFAULT_GROUPS_DIR;
let _defaultGetConn = () => global.conn;

// ═══════════════════════════════════════════════════════════
// UTILITÁRIOS DE IDENTIDADE (LID ↔ PN ↔ DIGITS)
// ═══════════════════════════════════════════════════════════

function extractDigits(value) {
  if (!value) return "";
  return String(value).split("@")[0].split(":")[0].replace(/\D/g, "");
}

function normalizeJid(value) {
  if (!value) return "";
  const raw = String(value).trim();
  if (!raw) return "";
  if (raw.includes("@")) {
    const [left, domain] = raw.split("@");
    const cleanLeft = (left || "").split(":")[0];
    return `${cleanLeft}@${domain.toLowerCase()}`;
  }
  const digits = raw.replace(/\D/g, "");
  return digits ? `${digits}@s.whatsapp.net` : raw;
}

function _collectIdentityTokens(inputs, groupMembers = null) {
  const arr = Array.isArray(inputs) ? inputs : [inputs];
  const jids = new Set();
  const digits = new Set();

  const addVal = (v) => {
    if (!v) return;
    if (typeof v === "object") {
      addVal(v.id);
      addVal(v.jid);
      addVal(v.lid);
      addVal(v.phoneNumber);
      addVal(v.pn);
      return;
    }
    const norm = normalizeJid(v);
    if (norm) jids.add(norm.toLowerCase());
    const d = extractDigits(v);
    if (d.length >= 6) digits.add(d);
  };

  for (const item of arr) addVal(item);

  // Cruza com groupMembers para unificar LID e PN do mesmo participante
  if (Array.isArray(groupMembers) && groupMembers.length > 0 && digits.size > 0) {
    for (const gm of groupMembers) {
      if (!gm || typeof gm !== "object") continue;
      const gmVals = [gm.id, gm.lid, gm.phoneNumber, gm.pn].filter(Boolean);
      const matched = gmVals.some((v) => {
        const d = extractDigits(v);
        const n = normalizeJid(v).toLowerCase();
        return (d && digits.has(d)) || (n && jids.has(n));
      });
      if (matched) {
        for (const v of gmVals) addVal(v);
      }
    }
  }

  return { jids, digits };
}

// ═══════════════════════════════════════════════════════════
// PERSISTÊNCIA ATÔMICA E CACHE EM MEMÓRIA POR GRUPO
// ═══════════════════════════════════════════════════════════

function _getGroupFilePath(groupId, groupsDir = _defaultGroupsDir) {
  return path.join(groupsDir, `${groupId}.json`);
}

function _readGroupFileSafe(groupId, groupsDir = _defaultGroupsDir) {
  const filePath = _getGroupFilePath(groupId, groupsDir);
  if (!fs.existsSync(filePath)) return null;
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    return JSON.parse(raw);
  } catch (err) {
    console.error(`[MUTE] Erro ao ler JSON do grupo ${groupId}:`, err?.message || err);
    return null;
  }
}

function _writeGroupMuteAtomic(groupId, mutedUsers, groupsDir = _defaultGroupsDir) {
  try {
    fs.mkdirSync(groupsDir, { recursive: true });
    const filePath = _getGroupFilePath(groupId, groupsDir);
    let data = [{ groupId }];

    if (fs.existsSync(filePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
        if (Array.isArray(parsed) && parsed[0] && typeof parsed[0] === "object") {
          data = parsed;
        } else if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          data = [parsed];
        }
      } catch (parseErr) {
        console.error(
          `[MUTE] JSON corrompido detectado em ${groupId}, preservando estado de mute:`,
          parseErr?.message || parseErr,
        );
      }
    }

    data[0].mutedUsers = mutedUsers;
    const payload = JSON.stringify(data, null, 2) + "\n";
    const tmpPath = `${filePath}.mute.${process.pid}.${Date.now()}.tmp`;

    fs.writeFileSync(tmpPath, payload, "utf8");
    try {
      fs.renameSync(tmpPath, filePath);
    } catch {
      fs.writeFileSync(filePath, payload, "utf8");
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch { }
    }
    return true;
  } catch (err) {
    console.error(`[MUTE] Erro ao salvar estado do grupo ${groupId}:`, err?.message || err);
    return false;
  }
}

function loadGroupMuteData(groupId, options = {}) {
  if (!groupId) return {};
  const groupsDir = options.groupsDir || _defaultGroupsDir;
  const cacheKey = `${groupsDir}::${groupId}`;

  if (!options.forceDisk && _groupMuteCache.has(cacheKey)) {
    return _groupMuteCache.get(cacheKey);
  }

  const parsed = _readGroupFileSafe(groupId, groupsDir);
  let mutedUsers = {};
  if (Array.isArray(parsed) && parsed[0] && typeof parsed[0].mutedUsers === "object") {
    mutedUsers = parsed[0].mutedUsers || {};
  } else if (parsed && typeof parsed === "object" && typeof parsed.mutedUsers === "object") {
    mutedUsers = parsed.mutedUsers || {};
  }

  _groupMuteCache.set(cacheKey, mutedUsers);
  return mutedUsers;
}

function saveGroupMuteData(groupId, mutedUsers, options = {}) {
  const groupsDir = options.groupsDir || _defaultGroupsDir;
  const cacheKey = `${groupsDir}::${groupId}`;
  const cleanMap = mutedUsers && typeof mutedUsers === "object" ? mutedUsers : {};
  _groupMuteCache.set(cacheKey, cleanMap);

  const pendingFlush = _flushTimers.get(cacheKey);
  if (pendingFlush) {
    clearTimeout(pendingFlush);
    _flushTimers.delete(cacheKey);
  }

  return _writeGroupMuteAtomic(groupId, cleanMap, groupsDir);
}

function _scheduleCounterFlush(groupId, groupsDir = _defaultGroupsDir) {
  const cacheKey = `${groupsDir}::${groupId}`;
  if (_flushTimers.has(cacheKey)) return;

  const timer = setTimeout(() => {
    _flushTimers.delete(cacheKey);
    const data = _groupMuteCache.get(cacheKey);
    if (data) {
      _writeGroupMuteAtomic(groupId, data, groupsDir);
    }
  }, _config.counterFlushDebounceMs);

  if (typeof timer.unref === "function") timer.unref();
  _flushTimers.set(cacheKey, timer);
}

// ═══════════════════════════════════════════════════════════
// CONSULTA E MUTAÇÃO DO ESTADO DE SILENCIAMENTO
// ═══════════════════════════════════════════════════════════

function findMutedEntry(groupId, candidates, groupMembers = null, options = {}) {
  if (!groupId || !candidates) return null;
  const mutedUsers = loadGroupMuteData(groupId, options);
  const keys = Object.keys(mutedUsers);
  if (keys.length === 0) return null;

  // Fast-path O(1): usa apenas identificadores diretos da mensagem (sem varrer 1000+ groupMembers!)
  let { jids, digits } = _collectIdentityTokens(candidates, null);
  if (jids.size === 0 && digits.size === 0) return null;

  const findMatchInMuted = (tokJids, tokDigits) => {
    for (const key of keys) {
      const entry = mutedUsers[key];
      if (!entry || typeof entry !== "object") continue;
      const entryTokens = _collectIdentityTokens([key, ...(entry.aliases || [])], null);
      for (const j of tokJids) {
        if (entryTokens.jids.has(j)) return key;
      }
      for (const d of tokDigits) {
        if (entryTokens.digits.has(d)) return key;
      }
    }
    return null;
  };

  let matchedKey = findMatchInMuted(jids, digits);

  // Fallback lento (só para mutados legados antigos que ainda não têm par LID+PN salvo em aliases)
  if (!matchedKey && Array.isArray(groupMembers) && groupMembers.length > 0) {
    const hasLegacyWithoutAliases = keys.some((k) => {
      const e = mutedUsers[k];
      return !Array.isArray(e?.aliases) || e.aliases.length < 2;
    });
    if (hasLegacyWithoutAliases) {
      const expanded = _collectIdentityTokens(candidates, groupMembers);
      jids = expanded.jids;
      digits = expanded.digits;
      matchedKey = findMatchInMuted(jids, digits);
    }
  }

  if (!matchedKey) return null;

  const now = Date.now();
  const entry = mutedUsers[matchedKey];
  // Auto-expirar apenas mutes com prazo definido já vencido
  if (entry.expiresAt) {
    const expTs = new Date(entry.expiresAt).getTime();
    if (Number.isFinite(expTs) && expTs <= now) {
      delete mutedUsers[matchedKey];
      saveGroupMuteData(groupId, mutedUsers, options);
      return null;
    }
  }

  // Enriquecer aliases automaticamente em memória (LID ↔ PN) sem bloquear
  const existingAliases = new Set((entry.aliases || []).map((a) => normalizeJid(a).toLowerCase()));
  let aliasAdded = false;
  for (const j of jids) {
    if (!existingAliases.has(j)) {
      existingAliases.add(j);
      aliasAdded = true;
    }
  }
  if (aliasAdded) {
    entry.aliases = Array.from(existingAliases);
    _scheduleCounterFlush(groupId, options.groupsDir || _defaultGroupsDir);
  }

  return { jid: matchedKey, number: extractDigits(matchedKey), ...entry };
}

function isMuted(groupId, userJidOrCandidates, groupMembers = null, options = {}) {
  return Boolean(findMutedEntry(groupId, userJidOrCandidates, groupMembers, options));
}

function muteUser(
  groupId,
  userJid,
  mutedBy,
  reason = "Não especificado",
  durationMs = null,
  durationText = "Permanente ♾️",
  options = {},
) {
  try {
    const groupMembers = options.groupMembers || null;
    const extraAliases = options.aliases || [];
    const mutedUsers = loadGroupMuteData(groupId, options);
    const normalizedJid = normalizeJid(userJid);
    if (!normalizedJid) return false;

    const { jids } = _collectIdentityTokens([normalizedJid, ...extraAliases], groupMembers);
    const entry = {
      mutedAt: new Date().toISOString(),
      mutedBy: normalizeJid(mutedBy),
      deletedMessages: 0,
      reason: reason || "Não especificado",
      durationText: durationText || "Permanente ♾️",
      aliases: Array.from(jids),
    };
    if (durationMs && durationMs > 0) {
      entry.expiresAt = new Date(Date.now() + durationMs).toISOString();
    }

    // Evitar entradas duplicadas sob outro alias (ex: LID + PN) para a mesma pessoa
    const existing = findMutedEntry(groupId, [normalizedJid, ...extraAliases], groupMembers, options);
    if (existing && existing.jid !== normalizedJid) {
      delete mutedUsers[existing.jid];
    }

    mutedUsers[normalizedJid] = entry;
    return saveGroupMuteData(groupId, mutedUsers, options);
  } catch (err) {
    console.error("[MUTE] Erro ao mutar usuário:", err?.message || err);
    return false;
  }
}

function unmuteUser(groupId, userJidOrCandidates, groupMembers = null, options = {}) {
  try {
    const existing = findMutedEntry(groupId, userJidOrCandidates, groupMembers, options);
    if (!existing) return null;

    const mutedUsers = loadGroupMuteData(groupId, options);
    const saved = mutedUsers[existing.jid];
    delete mutedUsers[existing.jid];
    saveGroupMuteData(groupId, mutedUsers, options);
    return saved || existing;
  } catch (err) {
    console.error("[MUTE] Erro ao desmutar usuário:", err?.message || err);
    return null;
  }
}

function incrementDeletedMessages(groupId, userJidOrCandidates, options = {}) {
  try {
    const groupsDir = options.groupsDir || _defaultGroupsDir;
    const existing = findMutedEntry(groupId, userJidOrCandidates, null, { groupsDir });
    if (!existing) return false;

    const mutedUsers = loadGroupMuteData(groupId, { groupsDir });
    if (!mutedUsers[existing.jid]) return false;

    mutedUsers[existing.jid].deletedMessages =
      (mutedUsers[existing.jid].deletedMessages || 0) + 1;
    _scheduleCounterFlush(groupId, groupsDir);
    return true;
  } catch (err) {
    console.error("[MUTE] Erro ao incrementar contador:", err?.message || err);
    return false;
  }
}

function getMutedUsers(groupId, options = {}) {
  try {
    const mutedUsers = loadGroupMuteData(groupId, options);
    const now = Date.now();
    const result = [];
    let expiredAny = false;

    for (const [jid, info] of Object.entries(mutedUsers)) {
      if (!info || typeof info !== "object") continue;
      if (info.expiresAt) {
        const expTs = new Date(info.expiresAt).getTime();
        if (Number.isFinite(expTs) && expTs <= now) {
          delete mutedUsers[jid];
          expiredAny = true;
          continue;
        }
      }
      result.push({
        jid,
        number: extractDigits(jid),
        ...info,
      });
    }

    if (expiredAny) {
      saveGroupMuteData(groupId, mutedUsers, options);
    }
    return result;
  } catch (err) {
    console.error("[MUTE] Erro ao listar mutados:", err?.message || err);
    return [];
  }
}

// ═══════════════════════════════════════════════════════════
// DETECÇÃO DE QUALQUER TIPO DE CONTEÚDO ENVIADO PELO MEMBRO
// ═══════════════════════════════════════════════════════════

function isDeletableUserMessage(info) {
  if (!info || !info.key || !info.key.id) return false;
  if (info.key.fromMe) return false;
  if (!info.message || typeof info.message !== "object") return false;

  const keys = Object.keys(info.message).filter(
    (k) => k !== "messageContextInfo" && k !== "senderKeyDistributionMessage",
  );
  if (keys.length === 0) return false;

  // Ignorar apenas protocolMessage pura (ex: aviso de mensagem já apagada)
  if (keys.length === 1 && keys[0] === "protocolMessage") {
    return false;
  }

  // Qualquer outro conteúdo é deletável: texto, figurinha, imagem, vídeo, áudio/voz,
  // documento, GIF, legenda, viewOnce, ephemeral, contato, localização, enquete, álbum, etc.
  return true;
}

// ═══════════════════════════════════════════════════════════
// FILA ASSÍNCRONA DE EXCLUSÃO (CONCORRÊNCIA, RETRY, RECONEXÃO)
// ═══════════════════════════════════════════════════════════

function _isConnReady(conn) {
  if (!conn || typeof conn.sendMessage !== "function") return false;
  if (conn.ws && conn.ws.readyState !== undefined && conn.ws.readyState !== 1) {
    return false;
  }
  return true;
}

function _classifyDeleteError(err) {
  const code = String(
    err?.output?.statusCode ?? err?.statusCode ?? err?.status ?? err?.data ?? err?.code ?? "",
  ).toLowerCase();
  const msg = String(err?.message || err || "").toLowerCase();

  if (
    code === "401" ||
    code === "403" ||
    msg.includes("not-authorized") ||
    msg.includes("forbidden")
  ) {
    return "permission_denied";
  }

  if (
    code === "404" ||
    msg.includes("item-not-found") ||
    msg.includes("not-found")
  ) {
    return "not_found";
  }

  if (
    msg.includes("connection closed") ||
    msg.includes("stream errored") ||
    msg.includes("socket") ||
    msg.includes("not open") ||
    msg.includes("disconnected") ||
    code === "econnreset" ||
    code === "econnrefused"
  ) {
    return "disconnected";
  }

  if (
    code === "429" ||
    code === "500" ||
    code === "502" ||
    code === "503" ||
    code === "504" ||
    code === "etimedout" ||
    msg.includes("rate-overlimit") ||
    msg.includes("rate limit") ||
    msg.includes("overlimit") ||
    msg.includes("timed out") ||
    msg.includes("timeout") ||
    msg.includes("service-unavailable") ||
    msg.includes("internal-server-error") ||
    msg.includes("resource-constraint")
  ) {
    return "retryable";
  }

  return "key_or_unknown";
}

function _getQueueState(groupId) {
  let q = _deleteQueues.get(groupId);
  if (!q) {
    q = {
      items: [],
      running: false,
      seenIds: new Map(), // msgId -> ts (evita duplicatas e vazamento)
      adaptiveDelayMs: _config.baseDeleteIntervalMs,
      stats: {
        enqueued: 0,
        deleted: 0,
        failed: 0,
        retries: 0,
        droppedOverflow: 0,
      },
      drainResolvers: [],
    };
    _deleteQueues.set(groupId, q);
  }
  return q;
}

function _pruneSeenIds(q, now = Date.now()) {
  if (q.seenIds.size < 200) return;
  for (const [id, ts] of q.seenIds.entries()) {
    if (now - ts > _config.dedupeTtlMs) {
      q.seenIds.delete(id);
    }
  }
}

function _sleep(ms) {
  const duration = Math.max(0, Number(ms) || 0);
  if (duration === 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, duration));
}

function _buildCandidateDeleteKeys(item) {
  const { groupId, msgKey, sender, senderAlt } = item;
  const candidates = [];
  const seenSig = new Set();

  const pushKey = (k) => {
    if (!k || !k.id || !k.remoteJid) return;
    const sig = `${k.remoteJid}|${k.id}|${k.participant || ""}`;
    if (seenSig.has(sig)) return;
    seenSig.add(sig);
    candidates.push(k);
  };

  // 1. Key completa com participant original da mensagem (preferencial no Baileys 7)
  if (msgKey?.participant) {
    pushKey({
      remoteJid: groupId,
      fromMe: false,
      id: msgKey.id,
      participant: msgKey.participant,
    });
  }

  // 2. Key original exatamente como recebida
  if (msgKey) {
    pushKey({ ...msgKey, remoteJid: msgKey.remoteJid || groupId, fromMe: false });
  }

  // 3. Fallback LID ↔ PN via participantAlt / senderAlt / sender
  const altPart = msgKey?.participantAlt || senderAlt || sender;
  if (altPart) {
    pushKey({
      remoteJid: groupId,
      fromMe: false,
      id: msgKey.id,
      participant: altPart,
    });
  }

  return candidates;
}

async function _attemptDeleteItem(q, item) {
  const getConn = item.getConn || _defaultGetConn;
  const candidateKeys = _buildCandidateDeleteKeys(item);
  if (candidateKeys.length === 0) {
    return { deleted: false, permanent: true, reason: "missing_delete_key" };
  }

  let reconnectWaits = 0;

  while (true) {
    const conn = typeof getConn === "function" ? getConn() : null;

    if (!_isConnReady(conn)) {
      reconnectWaits++;
      if (reconnectWaits > _config.maxReconnectWaits) {
        return { deleted: false, permanent: true, reason: "connection_unavailable_timeout" };
      }
      const waitMs = Math.min(
        _config.reconnectWaitMaxMs,
        _config.reconnectWaitBaseMs * reconnectWaits,
      );
      await _sleep(waitMs);
      continue;
    }

    let lastErr = null;
    let lastKind = "key_or_unknown";

    for (let kIdx = 0; kIdx < candidateKeys.length; kIdx++) {
      const delKey = candidateKeys[kIdx];
      try {
        await conn.sendMessage(item.groupId, { delete: delKey });
        return { deleted: true };
      } catch (err) {
        lastErr = err;
        lastKind = _classifyDeleteError(err);

        if (lastKind === "permission_denied") {
          return { deleted: false, permanent: true, reason: err?.message || "permission_denied" };
        }
        if (lastKind === "disconnected" || lastKind === "retryable") {
          // Não desperdiçar outras chaves quando o problema é conexão ou rate-limit
          break;
        }
        // Se for key_or_unknown / not_found, tenta próxima key alternativa (LID ↔ PN)
      }
    }

    if (lastKind === "disconnected") {
      reconnectWaits++;
      if (reconnectWaits > _config.maxReconnectWaits) {
        return { deleted: false, permanent: true, reason: lastErr?.message || "disconnected" };
      }
      const waitMs = Math.min(
        _config.reconnectWaitMaxMs,
        _config.reconnectWaitBaseMs * reconnectWaits,
      );
      await _sleep(waitMs);
      continue;
    }

    if (lastKind === "retryable") {
      // Backoff adaptativo em caso de 429/rate-limit ou erro transitório
      q.adaptiveDelayMs = Math.min(1500, Math.max(q.adaptiveDelayMs * 2, 400));
      item.attempts = (item.attempts || 0) + 1;
      if (item.attempts <= _config.maxRetriesPerMessage) {
        q.stats.retries++;
        const backoff = _config.retryBaseDelayMs * Math.pow(2, item.attempts - 1);
        await _sleep(backoff);
        continue;
      }
      return { deleted: false, permanent: true, reason: lastErr?.message || "max_retries_exceeded" };
    }

    // Erro de chave ou desconhecido: tenta mais 1 vez após pequeno delay antes de desistir
    item.attempts = (item.attempts || 0) + 1;
    if (item.attempts <= 1 && lastKind !== "not_found") {
      q.stats.retries++;
      await _sleep(_config.retryBaseDelayMs);
      continue;
    }

    return { deleted: false, permanent: true, reason: lastErr?.message || lastKind };
  }
}

async function _runGroupDeleteWorker(groupId) {
  const q = _getQueueState(groupId);
  if (q.running) return;
  q.running = true;

  try {
    while (q.items.length > 0) {
      const item = q.items.shift();
      if (!item) continue;

      try {
        const res = await _attemptDeleteItem(q, item);
        if (res.deleted) {
          q.stats.deleted++;
          // SOMENTE incrementa contador quando a exclusão realmente obteve sucesso!
          incrementDeletedMessages(
            item.groupId,
            [item.mutedKey, item.sender, item.senderAlt].filter(Boolean),
            { groupsDir: item.groupsDir || _defaultGroupsDir },
          );
          // Relaxa gradualmente o atraso adaptativo após sucesso
          const targetDelay =
            q.items.length >= _config.burstThreshold
              ? _config.burstDeleteIntervalMs
              : _config.baseDeleteIntervalMs;
          q.adaptiveDelayMs = Math.max(targetDelay, Math.floor(q.adaptiveDelayMs * 0.8));
        } else {
          q.stats.failed++;
          console.error(
            `[MUTE-QUEUE] Falha ao apagar msg ${item.msgKey?.id} em ${groupId} (motivo: ${res.reason})`,
          );
        }
      } catch (unexpectedErr) {
        q.stats.failed++;
        console.error(
          `[MUTE-QUEUE] Erro inesperado ao processar msg ${item.msgKey?.id} em ${groupId}:`,
          unexpectedErr?.message || unexpectedErr,
        );
      }

      if (q.items.length > 0) {
        const pace =
          q.items.length >= _config.burstThreshold
            ? Math.max(q.adaptiveDelayMs, _config.burstDeleteIntervalMs)
            : q.adaptiveDelayMs;
        await _sleep(pace);
      }
    }
  } finally {
    q.running = false;
    // Se chegaram novos itens durante o encerramento, relança imediatamente
    if (q.items.length > 0) {
      setImmediate(() => _runGroupDeleteWorker(groupId));
    } else {
      const resolvers = q.drainResolvers.splice(0, q.drainResolvers.length);
      for (const r of resolvers) {
        try {
          r();
        } catch { }
      }
    }
  }
}

function enqueueMutedMessageDelete(options = {}) {
  const {
    groupId,
    msgKey,
    sender = null,
    senderAlt = null,
    mutedKey = null,
    getConn = _defaultGetConn,
    groupsDir = _defaultGroupsDir,
  } = options;

  if (!groupId || !msgKey || !msgKey.id) {
    return { enqueued: false, reason: "invalid_key" };
  }

  const q = _getQueueState(groupId);
  const now = Date.now();
  _pruneSeenIds(q, now);

  const msgId = String(msgKey.id);
  const prevTs = q.seenIds.get(msgId);
  if (prevTs && now - prevTs < _config.dedupeTtlMs) {
    return { enqueued: false, reason: "duplicate" };
  }
  q.seenIds.set(msgId, now);

  // Proteção contra vazamento de memória em filas acumuladas
  if (q.items.length >= _config.maxQueuePerGroup) {
    q.items.shift();
    q.stats.droppedOverflow++;
  }

  q.items.push({
    groupId,
    msgKey: { ...msgKey },
    sender,
    senderAlt,
    mutedKey,
    getConn,
    groupsDir,
    enqueuedAt: now,
    attempts: 0,
  });
  q.stats.enqueued++;

  if (!q.running) {
    _runGroupDeleteWorker(groupId);
  }

  return { enqueued: true, queueLength: q.items.length };
}

function waitForGroupQueueDrain(groupId) {
  const q = _deleteQueues.get(groupId);
  if (!q || (!q.running && q.items.length === 0)) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    q.drainResolvers.push(resolve);
  });
}

function getGroupQueueStats(groupId) {
  const q = _deleteQueues.get(groupId);
  if (!q) {
    return { pending: 0, running: false, enqueued: 0, deleted: 0, failed: 0, retries: 0, droppedOverflow: 0 };
  }
  return {
    pending: q.items.length,
    running: q.running,
    ...q.stats,
  };
}

function configureMuteManager(opts = {}) {
  if (opts.groupsDir) _defaultGroupsDir = opts.groupsDir;
  if (typeof opts.getConn === "function") _defaultGetConn = opts.getConn;
  if (opts.config && typeof opts.config === "object") {
    _config = { ..._config, ...opts.config };
  }
}

function flushAllPendingCountersNow() {
  for (const [cacheKey, timer] of Array.from(_flushTimers.entries())) {
    clearTimeout(timer);
    _flushTimers.delete(cacheKey);
    const sepIdx = cacheKey.lastIndexOf("::");
    if (sepIdx > 0) {
      const groupsDir = cacheKey.slice(0, sepIdx);
      const groupId = cacheKey.slice(sepIdx + 2);
      const data = _groupMuteCache.get(cacheKey);
      if (data) _writeGroupMuteAtomic(groupId, data, groupsDir);
    }
  }
}

function _resetInternalStateForTests() {
  for (const timer of _flushTimers.values()) clearTimeout(timer);
  _flushTimers.clear();
  _groupMuteCache.clear();
  _deleteQueues.clear();
  _config = { ...DEFAULT_CONFIG };
  _defaultGroupsDir = DEFAULT_GROUPS_DIR;
  _defaultGetConn = () => global.conn;
}

module.exports = {
  DEFAULT_GROUPS_DIR,
  DEFAULT_CONFIG,
  extractDigits,
  normalizeJid,
  loadGroupMuteData,
  saveGroupMuteData,
  findMutedEntry,
  isMuted,
  muteUser,
  unmuteUser,
  incrementDeletedMessages,
  getMutedUsers,
  isDeletableUserMessage,
  enqueueMutedMessageDelete,
  waitForGroupQueueDrain,
  getGroupQueueStats,
  configureMuteManager,
  flushAllPendingCountersNow,
  _resetInternalStateForTests,
};
