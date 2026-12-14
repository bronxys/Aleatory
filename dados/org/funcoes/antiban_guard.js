"use strict";

/**
 * ╔══════════════════════════════════════════════════════════════════════╗
 * ║           ANTIBAN GUARD — CAMADA DE PROTEÇÃO BAILEYS 7.0.2           ║
 * ║   Transparente · Zero quebra de comandos · Sem lentidão percebida    ║
 * ╚══════════════════════════════════════════════════════════════════════╝
 *
 * Proteções aplicadas diretamente no socket `conn` (cobre todos os 530+
 * pontos de envio do bot sem alterar a assinatura ou comportamento de
 * nenhum comando):
 *
 * 1. Pacing adaptativo com jitter Gaussiano no `sendMessage`:
 *    - Mensagens normais espaçadas: 0ms de atraso artificial (bot continua rápido).
 *    - Rajadas simultâneas no mesmo chat ou entre vários chats: espaça com curva
 *      Gaussiana natural para eliminar carimbos robóticos de 0ms.
 *    - Reações (`react`) e `delete` em filas leves separadas (não travam respostas).
 *    - Retry automático seguro (1x) em `429 rate-overlimit` com backoff suave.
 *
 * 2. Lote humanizado no `readMessages` (`!visualizarmsg`):
 *    - Em vez de disparar 1 stanza XMPP em 0ms para cada mensagem recebida,
 *      agrupa por chat e envia o tique azul após 1.8s–3.6s (reduz em ~90% o
 *      volume de stanzas de leitura em grupos grandes).
 *
 * 3. Pacing automático em `groupParticipantsUpdate` (ban/remove/promote/demote):
 *    - Ação isolada (`!ban @user`): imediata.
 *    - Ações repetidas em sequência no mesmo grupo: espaçadas (0.9s–1.6s).
 *
 * 4. Cache com deduplicação em `groupFetchAllParticipating` (45s) e `onWhatsApp` (10min):
 *    - Impede rajadas repetidas das queries mais vigiadas pela Meta (`USync` e lista global).
 *
 * 5. Monitoramento de `reachoutTimeLock` (Erro 463):
 *    - Detecta avisos oficiais de restrição do Baileys 7.0.2 para pausar
 *      envios proativos/broadcasts antes que evoluam para banimento permanente.
 */

const DEFAULT_GUARD_OPTIONS = {
  // Pacing de mensagens normais (apenas quando há rajada; 0ms em uso espaçado)
  minSameChatGapMs: 480,
  maxSameChatGapMs: 880,
  minGlobalGapMs: 200,
  maxGlobalGapMs: 420,
  // Proteção contra surto global (>18 mensagens em 10s)
  surgeWindowMs: 10_000,
  surgeThreshold: 18,
  surgeExtraMinMs: 650,
  surgeExtraMaxMs: 1250,
  // Pacing para deletes simultâneos no mesmo chat
  deleteMinGapMs: 260,
  deleteMaxGapMs: 480,
  // Pacing para ações administrativas consecutivas no mesmo grupo
  adminMinGapMs: 900,
  adminMaxGapMs: 1650,
  // Batching humanizado de readMessages (tique azul)
  readMinDelayMs: 1800,
  readMaxDelayMs: 3600,
  readMinChatIntervalMs: 4000,
  readMaxChatsBuffered: 80,
  readMaxKeysPerChat: 25,
  // Caches anti-spam de queries pesadas
  allGroupsCacheTtlMs: 45_000,
  onWhatsAppCacheTtlMs: 10 * 60 * 1000,
  onWhatsAppMaxEntries: 500,
  // Backoff quando WhatsApp responder 429 rate-overlimit
  rateLimitCooldownMs: 15_000,
  rateLimitRetryMinMs: 2500,
  rateLimitRetryMaxMs: 4500,
  // Limites de memória (container 1 GB)
  maxTrackedChats: 500,
  maxPendingQueue: 120,
};

/**
 * Gera um atraso com distribuição Gaussiana (curva de sino) limitada em [minMs, maxMs],
 * muito mais natural que intervalos fixos ou uniformes.
 */
function gaussianJitter(minMs, maxMs) {
  const lo = Math.max(0, Number(minMs) || 0);
  const hi = Math.max(lo, Number(maxMs) || lo);
  if (hi <= lo) return lo;

  // Box-Muller transform -> média 0.5, desvio padrão ~0.18, clamp em [0, 1]
  let u1 = 0;
  let u2 = 0;
  while (u1 === 0) u1 = Math.random();
  while (u2 === 0) u2 = Math.random();
  const z = Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);
  const norm = Math.min(1, Math.max(0, 0.5 + z * 0.18));
  return Math.round(lo + norm * (hi - lo));
}

function sleep(ms) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function _isRateLimitError(err) {
  const code = err?.data || err?.output?.statusCode || err?.statusCode;
  const msg = String(err?.message || err || "");
  return code === 429 || /rate-overlimit|too many requests|429/i.test(msg);
}

function _isReachoutTimelockError(err) {
  const code = err?.data || err?.output?.statusCode || err?.statusCode;
  const msg = String(err?.message || err || "");
  return code === 463 || /463|reachout|timelock/i.test(msg);
}

function _isSocketClosed(conn) {
  try {
    if (!conn) return true;
    const ws = conn.ws;
    if (!ws) return false;
    if (typeof ws.isClosed === "boolean" && ws.isClosed) return true;
    if (typeof ws.isClosing === "boolean" && ws.isClosing) return true;
    if (ws.readyState !== undefined && ws.readyState !== 1) return true;
    return false;
  } catch {
    return false;
  }
}

function _pruneMapOldest(map, maxSize) {
  while (map.size > maxSize) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

// Estado global de reachoutTimeLock (compartilhado entre reconexões para proteger o número)
const _globalRestrictionState = {
  timelockActive: false,
  timelockUntil: 0,
  enforcementType: null,
  rateLimitHits: 0,
  lastRateLimitAt: 0,
};

function setReachoutTimelockState(isActive, untilMs = 0, enforcementType = null) {
  _globalRestrictionState.timelockActive = Boolean(isActive);
  _globalRestrictionState.timelockUntil = isActive
    ? Number(untilMs) || Date.now() + 30 * 60 * 1000
    : 0;
  _globalRestrictionState.enforcementType = enforcementType || null;
}

function isReachoutTimelocked(now = Date.now()) {
  if (!_globalRestrictionState.timelockActive) return false;
  if (_globalRestrictionState.timelockUntil > 0 && now >= _globalRestrictionState.timelockUntil) {
    _globalRestrictionState.timelockActive = false;
    _globalRestrictionState.timelockUntil = 0;
    return false;
  }
  return true;
}

function getAntiBanMetrics() {
  return {
    timelockActive: isReachoutTimelocked(),
    timelockUntil: _globalRestrictionState.timelockUntil,
    enforcementType: _globalRestrictionState.enforcementType,
    rateLimitHits: _globalRestrictionState.rateLimitHits,
    lastRateLimitAt: _globalRestrictionState.lastRateLimitAt,
  };
}

/**
 * Instala a camada transparente Anti-Ban no socket `conn` (idempotente por socket).
 */
function installAntiBanGuard(conn, userOpts = {}) {
  if (!conn || typeof conn !== "object") return null;
  if (conn.__antiBanGuard) return conn.__antiBanGuard;

  const opts = { ...DEFAULT_GUARD_OPTIONS, ...(userOpts || {}) };
  let destroyed = false;

  // ── Estado interno do socket ──
  let sendChain = Promise.resolve();
  let pendingNormalCount = 0;
  let lastGlobalSendAt = 0;
  let rateLimitedUntil = 0;
  const recentSendTimestamps = []; // timestamps dos últimos 10s
  const lastSendByChat = new Map(); // jid -> ts

  let deleteChain = Promise.resolve();
  const lastDeleteByChat = new Map(); // jid -> ts

  const adminChainByGroup = new Map(); // groupId -> Promise
  const lastAdminByGroup = new Map(); // groupId -> ts

  // Buffer de readMessages humanizado
  const pendingReads = new Map(); // remoteJid -> { keys: Map<id, key>, timer: Timeout|null, lastFlushAt: number }

  // Cache de groupFetchAllParticipating
  let allGroupsCache = null;
  let allGroupsCacheAt = 0;
  let allGroupsInFlight = null;

  // Cache de onWhatsApp (evita USyncQueries repetidas para o mesmo número)
  const onWhatsAppCache = new Map(); // normalizedPhone -> { result, ts }

  const recordRecentSend = (now) => {
    recentSendTimestamps.push(now);
    const cutoff = now - opts.surgeWindowMs;
    while (recentSendTimestamps.length > 0 && recentSendTimestamps[0] < cutoff) {
      recentSendTimestamps.shift();
    }
  };

  const handleOutboundError = (err, contextLabel) => {
    const now = Date.now();
    if (_isRateLimitError(err)) {
      rateLimitedUntil = Math.max(rateLimitedUntil, now + opts.rateLimitCooldownMs);
      _globalRestrictionState.rateLimitHits += 1;
      _globalRestrictionState.lastRateLimitAt = now;
      console.warn(
        `[ANTIBAN] 429 rate-overlimit detectado em ${contextLabel}. Aplicando desaceleração suave por ${Math.round(opts.rateLimitCooldownMs / 1000)}s.`
      );
      return "rate_limit";
    }
    if (_isReachoutTimelockError(err)) {
      setReachoutTimelockState(true, now + 30 * 60 * 1000, "ERROR_463");
      console.warn(
        `[ANTIBAN] Alerta 463 (Reachout Timelock) detectado em ${contextLabel}. Envios proativos serão pausados temporariamente para proteger o número.`
      );
      return "timelock";
    }
    return null;
  };

  // ── 1) WRAPPER DE conn.sendMessage ──
  const rawSendMessage =
    typeof conn.sendMessage === "function" ? conn.sendMessage.bind(conn) : null;

  if (rawSendMessage) {
    conn.sendMessage = async (jid, content, sendOptions) => {
      if (destroyed) {
        return rawSendMessage(jid, content, sendOptions);
      }

      // Fast-lane 1: Reações (leves, não devem bloquear nem sofrer fila de texto)
      if (content && typeof content === "object" && content.react) {
        try {
          return await rawSendMessage(jid, content, sendOptions);
        } catch (err) {
          handleOutboundError(err, "sendMessage:react");
          throw err;
        }
      }

      // Fast-lane 2: Deletes (fila dedicada leve para evitar rajada de 10 deletes no mesmo ms)
      if (content && typeof content === "object" && content.delete) {
        const task = deleteChain.then(async () => {
          if (destroyed) return rawSendMessage(jid, content, sendOptions);
          const now = Date.now();
          const lastDel = lastDeleteByChat.get(jid) || 0;
          const minGap = gaussianJitter(opts.deleteMinGapMs, opts.deleteMaxGapMs);
          const waitMs = lastDel > 0 ? Math.max(0, lastDel + minGap - now) : 0;
          if (waitMs > 0) await sleep(waitMs);
          lastDeleteByChat.set(jid, Date.now());
          _pruneMapOldest(lastDeleteByChat, opts.maxTrackedChats);
          try {
            return await rawSendMessage(jid, content, sendOptions);
          } catch (err) {
            handleOutboundError(err, "sendMessage:delete");
            throw err;
          }
        });
        deleteChain = task.catch(() => {});
        return task;
      }

      // Lane principal: mensagens normais (0ms quando espaçado; jitter natural em rajada)
      const executeSend = async () => {
        if (destroyed) return rawSendMessage(jid, content, sendOptions);
        const now = Date.now();

        // Calcular espaçamento necessário (0ms se o bot estiver tranquilo!)
        let waitMs = 0;

        if (lastGlobalSendAt > 0) {
          const globalGap = gaussianJitter(opts.minGlobalGapMs, opts.maxGlobalGapMs);
          waitMs = Math.max(waitMs, lastGlobalSendAt + globalGap - now);
        }

        const lastChatAt = lastSendByChat.get(jid) || 0;
        if (lastChatAt > 0) {
          const sameChatGap = gaussianJitter(opts.minSameChatGapMs, opts.maxSameChatGapMs);
          waitMs = Math.max(waitMs, lastChatAt + sameChatGap - now);
        }

        // Surto global (>18 mensagens em 10s): aplica respiro natural
        const cutoff = now - opts.surgeWindowMs;
        while (recentSendTimestamps.length > 0 && recentSendTimestamps[0] < cutoff) {
          recentSendTimestamps.shift();
        }
        if (recentSendTimestamps.length >= opts.surgeThreshold) {
          waitMs = Math.max(
            waitMs,
            gaussianJitter(opts.surgeExtraMinMs, opts.surgeExtraMaxMs)
          );
        }

        // Se tomou 429 recentemente, desacelera com suavidade durante o cooldown
        if (now < rateLimitedUntil) {
          waitMs = Math.max(waitMs, gaussianJitter(1200, 2200));
        }

        if (waitMs > 0) {
          await sleep(waitMs);
        }

        const sentAt = Date.now();
        lastGlobalSendAt = sentAt;
        lastSendByChat.set(jid, sentAt);
        _pruneMapOldest(lastSendByChat, opts.maxTrackedChats);
        recordRecentSend(sentAt);

        try {
          return await rawSendMessage(jid, content, sendOptions);
        } catch (err) {
          const errKind = handleOutboundError(err, "sendMessage");
          // Retry único seguro apenas em 429 (e se o socket ainda estiver aberto)
          if (errKind === "rate_limit" && !destroyed && !_isSocketClosed(conn)) {
            await sleep(gaussianJitter(opts.rateLimitRetryMinMs, opts.rateLimitRetryMaxMs));
            if (destroyed || _isSocketClosed(conn)) throw err;
            return await rawSendMessage(jid, content, sendOptions);
          }
          throw err;
        }
      };

      // Se a fila estiver muito cheia sob ataque extremo, evita acumular promessas infinitamente
      if (pendingNormalCount >= opts.maxPendingQueue) {
        return executeSend();
      }

      pendingNormalCount++;
      const runPromise = sendChain.then(executeSend, executeSend);
      sendChain = runPromise
        .catch(() => {})
        .finally(() => {
          pendingNormalCount = Math.max(0, pendingNormalCount - 1);
        });
      return runPromise;
    };
  }

  // ── 2) WRAPPER HUMANIZADO E EM LOTE DE conn.readMessages ──
  const rawReadMessages =
    typeof conn.readMessages === "function" ? conn.readMessages.bind(conn) : null;

  if (rawReadMessages) {
    const flushChatReads = async (chatJid) => {
      const bucket = pendingReads.get(chatJid);
      if (!bucket) return;
      bucket.timer = null;

      if (destroyed || _isSocketClosed(conn)) {
        bucket.keys.clear();
        return;
      }

      const keysToRead = Array.from(bucket.keys.values());
      bucket.keys.clear();
      if (keysToRead.length === 0) return;

      bucket.lastFlushAt = Date.now();
      try {
        await rawReadMessages(keysToRead);
      } catch (err) {
        handleOutboundError(err, "readMessages");
      }
    };

    conn.readMessages = async (keys) => {
      if (destroyed || !Array.isArray(keys) || keys.length === 0) return;

      // Agrupa chaves por remoteJid para enviar em lote com atraso humano (1.8s–3.6s)
      for (const k of keys) {
        if (!k || !k.remoteJid || !k.id) continue;
        if (k.remoteJid === "status@broadcast") continue;

        let bucket = pendingReads.get(k.remoteJid);
        if (!bucket) {
          while (pendingReads.size >= opts.readMaxChatsBuffered) {
            const oldestJid = pendingReads.keys().next().value;
            if (oldestJid === undefined) break;
            const oldestBucket = pendingReads.get(oldestJid);
            if (oldestBucket?.timer) clearTimeout(oldestBucket.timer);
            pendingReads.delete(oldestJid);
          }
          bucket = { keys: new Map(), timer: null, lastFlushAt: 0 };
          pendingReads.set(k.remoteJid, bucket);
        }

        bucket.keys.set(k.id, k);
        while (bucket.keys.size > opts.readMaxKeysPerChat) {
          const oldestId = bucket.keys.keys().next().value;
          if (oldestId === undefined) break;
          bucket.keys.delete(oldestId);
        }

        if (!bucket.timer) {
          const now = Date.now();
          const sinceLast = bucket.lastFlushAt ? now - bucket.lastFlushAt : Infinity;
          const minIntervalWait =
            sinceLast < opts.readMinChatIntervalMs
              ? opts.readMinChatIntervalMs - sinceLast
              : 0;
          const humanDelay = Math.max(
            minIntervalWait,
            gaussianJitter(opts.readMinDelayMs, opts.readMaxDelayMs)
          );
          bucket.timer = setTimeout(() => {
            void flushChatReads(k.remoteJid);
          }, humanDelay);
          if (typeof bucket.timer.unref === "function") bucket.timer.unref();
        }
      }
    };
  }

  // ── 3) WRAPPER DE conn.groupParticipantsUpdate (pacing por grupo em ações seguidas) ──
  const rawGroupParticipantsUpdate =
    typeof conn.groupParticipantsUpdate === "function"
      ? conn.groupParticipantsUpdate.bind(conn)
      : null;

  if (rawGroupParticipantsUpdate) {
    conn.groupParticipantsUpdate = (jid, participants, action) => {
      if (destroyed || !jid) {
        return rawGroupParticipantsUpdate(jid, participants, action);
      }
      const prev = adminChainByGroup.get(jid) || Promise.resolve();
      const next = prev
        .catch(() => {})
        .then(async () => {
          if (destroyed) return rawGroupParticipantsUpdate(jid, participants, action);
          const now = Date.now();
          const lastAt = lastAdminByGroup.get(jid) || 0;
          if (lastAt > 0) {
            const gap = gaussianJitter(opts.adminMinGapMs, opts.adminMaxGapMs);
            const waitMs = Math.max(0, lastAt + gap - now);
            if (waitMs > 0) await sleep(waitMs);
          }
          lastAdminByGroup.set(jid, Date.now());
          _pruneMapOldest(lastAdminByGroup, opts.maxTrackedChats);
          try {
            return await rawGroupParticipantsUpdate(jid, participants, action);
          } catch (err) {
            handleOutboundError(err, `groupParticipantsUpdate:${action}`);
            throw err;
          }
        });

      adminChainByGroup.set(jid, next);
      next
        .catch(() => {})
        .finally(() => {
          if (adminChainByGroup.get(jid) === next) {
            adminChainByGroup.delete(jid);
          }
        });
      return next;
    };
  }

  // ── 4) CACHE + DEDUP DE conn.groupFetchAllParticipating (45s) ──
  const rawGroupFetchAll =
    typeof conn.groupFetchAllParticipating === "function"
      ? conn.groupFetchAllParticipating.bind(conn)
      : null;

  if (rawGroupFetchAll) {
    conn.groupFetchAllParticipating = async () => {
      const now = Date.now();
      if (allGroupsCache && now - allGroupsCacheAt < opts.allGroupsCacheTtlMs) {
        return allGroupsCache;
      }
      if (allGroupsInFlight) {
        return allGroupsInFlight;
      }
      allGroupsInFlight = (async () => {
        try {
          const fresh = await rawGroupFetchAll();
          if (fresh && typeof fresh === "object") {
            allGroupsCache = fresh;
            allGroupsCacheAt = Date.now();
          }
          return fresh;
        } catch (err) {
          const kind = handleOutboundError(err, "groupFetchAllParticipating");
          if (kind === "rate_limit" && allGroupsCache) {
            return allGroupsCache;
          }
          throw err;
        } finally {
          allGroupsInFlight = null;
        }
      })();
      return allGroupsInFlight;
    };
  }

  // ── 5) CACHE DE conn.onWhatsApp (10min — evita rajada de USyncQueries) ──
  const rawOnWhatsApp =
    typeof conn.onWhatsApp === "function" ? conn.onWhatsApp.bind(conn) : null;

  if (rawOnWhatsApp) {
    conn.onWhatsApp = async (...jids) => {
      if (jids.length === 1 && typeof jids[0] === "string") {
        const rawArg = jids[0].trim();
        const digits = rawArg.replace(/\D/g, "");
        if (digits.length >= 8) {
          const key = `${rawArg.includes("@lid") ? "lid:" : "pn:"}${digits}`;
          const cached = onWhatsAppCache.get(key);
          if (cached && Date.now() - cached.ts < opts.onWhatsAppCacheTtlMs) {
            return cached.result;
          }
          try {
            const res = await rawOnWhatsApp(...jids);
            onWhatsAppCache.set(key, { result: res || [], ts: Date.now() });
            _pruneMapOldest(onWhatsAppCache, opts.onWhatsAppMaxEntries);
            return res;
          } catch (err) {
            handleOutboundError(err, "onWhatsApp");
            throw err;
          }
        }
      }
      try {
        return await rawOnWhatsApp(...jids);
      } catch (err) {
        handleOutboundError(err, "onWhatsApp");
        throw err;
      }
    };
  }

  const guardApi = {
    invalidateAllGroupsCache() {
      allGroupsCache = null;
      allGroupsCacheAt = 0;
    },
    getMetrics() {
      return {
        ...getAntiBanMetrics(),
        pendingNormalCount,
        bufferedReadChats: pendingReads.size,
        recentSends10s: recentSendTimestamps.length,
        rateLimited: Date.now() < rateLimitedUntil,
      };
    },
    destroy() {
      destroyed = true;
      for (const bucket of pendingReads.values()) {
        if (bucket.timer) clearTimeout(bucket.timer);
        bucket.keys.clear();
      }
      pendingReads.clear();
      lastSendByChat.clear();
      lastDeleteByChat.clear();
      lastAdminByGroup.clear();
      adminChainByGroup.clear();
      onWhatsAppCache.clear();
      allGroupsCache = null;
      allGroupsCacheAt = 0;
      allGroupsInFlight = null;
    },
  };

  Object.defineProperty(conn, "__antiBanGuard", {
    value: guardApi,
    enumerable: false,
    configurable: true,
  });

  return guardApi;
}

module.exports = {
  DEFAULT_GUARD_OPTIONS,
  gaussianJitter,
  installAntiBanGuard,
  setReachoutTimelockState,
  isReachoutTimelocked,
  getAntiBanMetrics,
};
