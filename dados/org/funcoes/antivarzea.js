"use strict";

const { unwrapMessageContainer, isStickerMessage } = require("./wa_adapter.js");

/**
 * SISTEMA ANTI-VÁRZEA (100% INDEPENDENTE DO ANTI-SPAM / ANTI-FLOOD INDIVIDUAL)
 *
 * - Coleta métricas AO VIVO de mensagens por segundo no grupo vindas de MEMBROS DIFERENTES.
 * - NÃO aplica advertência (ADV) e NÃO bane ninguém (isso fica separado no Anti-Flood individual).
 * - Quando detecta tumulto/várzea real (ex.: 5+ membros diferentes enviando mensagens no mesmo segundo),
 *   fecha o grupo, manda um aviso divertido SEM marcar todo mundo e reabre sozinho após 30 segundos.
 */

const MIN_CUSTOM_USERS = 3;
const MAX_CUSTOM_USERS = 30;

const DEFAULT_ANTIVARZEA_CONFIG = {
  // ── 1) Gatilho principal ao vivo: vários membros diferentes no mesmo segundo ──
  // Janela de 1.5s para absorver o pequeno atraso de rede do WhatsApp no "mesmo segundo"
  burstWindowMs: 1500,
  // Padrão: 5 membros diferentes mandando mensagem praticamente ao mesmo tempo já é várzea
  burstMinUniqueUsers: 5,

  // ── 2) Gatilho secundário ao vivo: rajada coletiva sustentada (3 segundos seguidos) ──
  sustainedWindowMs: 3000,
  // 12+ mensagens em 3s (4+ msgs/s) vindas de pelo menos 4 membros diferentes
  sustainedMsgLimit: 12,
  sustainedMinUniqueUsers: 4,
  // 8+ figurinhas/vídeos/mídias em 3s vindas de pelo menos 3 membros diferentes
  sustainedMediaLimit: 8,
  sustainedMediaMinUniqueUsers: 3,

  // ── 3) Fechamento temporário e proteção anti-loop ──
  // Tempo fechado antes de reabrir automaticamente (30 segundos)
  pauseDurationMs: 30000,
  // Cooldown pós-reabertura para o chat respirar sem entrar em loop de fechar/abrir (60s)
  cooldownAfterReopenMs: 60000,
  // Intervalo de retry caso o socket reconecte exatamente na hora de reabrir
  reopenRetryMs: 5000,

  // ── 4) Limites de memória (seguro para grupos de 1.000+ membros em container de 1 GB) ──
  maxEventsBuffer: 120,
  maxTrackedGroups: 300,
  staleEntryMs: 360000,
};

const _groupStates = new Map();

const ANTIVARZEA_PAUSE_MESSAGES = [
  "> 🚨 *Calma aí, galerinha! Pé no freio!* 😂\n" +
    "> Vocês estão mandando tanta mensagem e figurinha ao mesmo tempo que nem o bot tá conseguindo acompanhar — virou várzea total kkk! 🌪️\n" +
    "> ⏸️ Dei uma pausinha de *30 segundos* pra todo mundo respirar, diminuir o ritmo e voltar focando em assuntos legais! 💬✨",

  "> 🛑 *Opa, opa! Trânsito congestionado no chat!* 🚦😂\n" +
    "> Tá chovendo figurinha, vídeo e mensagem ao mesmo tempo — desse jeito ninguém consegue ler nada e o celular pede arrego kkk! 📱🔥\n" +
    "> ⏳ Fechei o grupo por *30 segundinhos* pra esfriar o motor. Já já a gente volta no ritmo certo! 😎",

  "> 😅 *Salve, galerinha! Segura essa emoção aí!* ✋\n" +
    "> Muita gente mandando mensagem e figurinha no mesmo segundo — o chat virou Fórmula 1 e tá impossível acompanhar kkk! 🏎️💨\n" +
    "> 🔒 Pausa rápida de *30 segundos* pra baixar a poeira e voltar com papo daora e menos bagunça! ✨",

  "> 🌪️ *Eita, que furacão de mensagens é esse?!* 😂\n" +
    "> Calma pessoal, tanta figurinha, vídeo e mensagem junto tá virando várzea e até o bot ficou tonto tentando ler kkk! 😵‍💫\n" +
    "> ⏱️ Vamos segurar o chat por *30 segundos* pra galera diminuir o ritmo e focar em resenha boa! 💬",

  "> 🎬 *Corta! Intervalo comercial de 30 segundos!* 😂\n" +
    "> A galera empolgou nas figurinhas e mensagens ao mesmo tempo — virou bagunça e ninguém tá entendendo mais nada kkk! 📢\n" +
    "> ☕ Respira fundo, bebe uma água e já já o grupo reabre pra continuar a resenha sem flood! ✨",
];

const ANTIVARZEA_REOPEN_MESSAGES = [
  "> 🔓 *Prontinho! Grupo aberto para fofocar!* 💬✨\n" +
    "> Bora trocar ideia de boa e sem virar várzea, combinado? 😉",

  "> 🔓 *Prontinho, galerinha! Chat liberado de novo!* 🎉\n" +
    "> Podem voltar pra fofoca e pros assuntos legais — só maneirando no ritmo, beleza? 😂💬",

  "> 🔓 *Grupo reaberto! Podem soltar a voz!* 🗣️✨\n" +
    "> Poeira baixou, motor esfriou — bora conversar de boa sem flood coletivo kkk! 😄",

  "> 🔓 *Acabou o intervalo! Grupo aberto pra fofocar!* ☕💬\n" +
    "> Foco nas conversas legais e calma no dedinho das figurinhas! 😉✨",

  "> 🔓 *Tudo calmo por aqui — grupo liberado!* 🚀\n" +
    "> Hora de voltar pra resenha boa! Só pegar leve pra não precisar fechar de novo kkk! 😂",
];

function _isPermanentPermissionError(err) {
  const code = String(
    err?.output?.statusCode ?? err?.statusCode ?? err?.data ?? err?.code ?? ""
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

/**
 * Ignora eventos técnicos/reações que não são mensagens reais enviadas no chat.
 */
function isIgnoredForAntiVarzea(messageObj) {
  if (!messageObj || typeof messageObj !== "object") return true;
  const { unwrapped } = unwrapMessageContainer(messageObj);
  const target = unwrapped || messageObj;
  const keys = Object.keys(target).filter(
    (k) => k !== "messageContextInfo" && k !== "senderKeyDistributionMessage"
  );
  if (keys.length === 0) return true;
  const ignoredOnly = new Set([
    "reactionMessage",
    "encReactionMessage",
    "protocolMessage",
    "pollUpdateMessage",
    "keepInChatMessage",
    "pinInChatMessage",
  ]);
  return keys.every((k) => ignoredOnly.has(k));
}

function classifyLiveMessage(messageObj, isStickerHint = false) {
  if (isStickerHint || isStickerMessage(messageObj)) return "sticker";
  const { unwrapped } = unwrapMessageContainer(messageObj || {});
  const target = unwrapped || messageObj || {};
  if (target.videoMessage || target.ptvMessage) return "video";
  if (
    target.imageMessage ||
    target.audioMessage ||
    target.documentMessage ||
    target.documentWithCaptionMessage ||
    target.contactMessage ||
    target.contactsArrayMessage ||
    target.locationMessage ||
    target.liveLocationMessage ||
    target.pollCreationMessage ||
    target.pollCreationMessageV2 ||
    target.pollCreationMessageV3
  ) {
    return "media";
  }
  return "text";
}

/**
 * Faz parse do limite opcional de membros simultâneos em !antivarzea <numero|padrao>.
 * Ex.: !antivarzea 5, !antivarzea 8, !antivarzea padrao
 */
function parseAntiVarzeaThreshold(rawInput) {
  if (typeof rawInput !== "string") return { ok: false, reason: "empty" };
  const norm = rawInput
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
  if (!norm) return { ok: false, reason: "empty" };

  if (norm === "padrao" || norm === "default" || norm === "reset") {
    return {
      ok: true,
      isDefault: true,
      minUsers: DEFAULT_ANTIVARZEA_CONFIG.burstMinUniqueUsers,
    };
  }

  const m = norm.match(/^(\d+)\s*(?:membros?|pessoas?|users?|usuarios?)?$/);
  if (!m) return { ok: false, reason: "invalid_format" };

  const num = parseInt(m[1], 10);
  if (!Number.isFinite(num) || num < MIN_CUSTOM_USERS || num > MAX_CUSTOM_USERS) {
    return { ok: false, reason: "out_of_range" };
  }

  return {
    ok: true,
    isDefault: num === DEFAULT_ANTIVARZEA_CONFIG.burstMinUniqueUsers,
    minUsers: num,
  };
}

function pruneStaleGroups(now, cfg = DEFAULT_ANTIVARZEA_CONFIG) {
  if (_groupStates.size <= cfg.maxTrackedGroups) return;
  for (const [gid, st] of _groupStates.entries()) {
    if (!st.isPaused && !st.reopenTimer && now - (st.lastSeen || 0) > cfg.staleEntryMs) {
      _groupStates.delete(gid);
    }
  }
}

function getOrCreateGroupState(groupId, now, cfg = DEFAULT_ANTIVARZEA_CONFIG) {
  pruneStaleGroups(now, cfg);
  let st = _groupStates.get(groupId);
  if (!st) {
    st = {
      events: [], // [{ ts, userKey, isMedia }]
      isPaused: false,
      pausedUntil: 0,
      cooldownUntil: 0,
      reopenTimer: null,
      pauseToken: 0,
      pauseCount: 0,
      lastPauseMsgIdx: -1,
      lastReopenMsgIdx: -1,
      lastSeen: now,
    };
    _groupStates.set(groupId, st);
  }
  st.lastSeen = now;
  return st;
}

function pickNonRepeating(pool, lastIdx = -1) {
  if (!Array.isArray(pool) || pool.length === 0) return { idx: -1, text: "" };
  if (pool.length === 1) return { idx: 0, text: pool[0] };
  let idx = Math.floor(Math.random() * pool.length);
  if (idx === lastIdx) idx = (idx + 1) % pool.length;
  return { idx, text: pool[idx] };
}

function buildPauseNotice(baseText, { uniqueUsers, msgCount, msgsPerSec, pauseMs }) {
  const sec = Math.max(1, Math.round((pauseMs || 30000) / 1000));
  const rateTxt = Number.isFinite(msgsPerSec) ? `${msgsPerSec.toFixed(1)} msgs/s` : `${msgCount} msgs`;
  return (
    `${baseText}\n` +
    `> 📊 _Ao vivo: ${uniqueUsers} pessoas ao mesmo tempo (${rateTxt}) · pausa de ${sec}s_`
  );
}

function isAntiVarzeaPaused(groupId, now = Date.now()) {
  if (!groupId) return false;
  const st = _groupStates.get(groupId);
  if (!st) return false;
  return Boolean(st.isPaused && now < st.pausedUntil + 30000);
}

function getAntiVarzeaLiveStats(groupId, now = Date.now()) {
  const st = groupId ? _groupStates.get(groupId) : null;
  if (!st) {
    return {
      isPaused: false,
      inCooldown: false,
      pauseCount: 0,
      recentMsgs3s: 0,
      recentUniqueUsers3s: 0,
    };
  }
  const cutoff = now - DEFAULT_ANTIVARZEA_CONFIG.sustainedWindowMs;
  const users = new Set();
  let recentMsgs = 0;
  for (let i = 0; i < st.events.length; i++) {
    if (st.events[i].ts > cutoff) {
      recentMsgs++;
      users.add(st.events[i].userKey);
    }
  }
  return {
    isPaused: Boolean(st.isPaused && now < st.pausedUntil + 30000),
    inCooldown: now < st.cooldownUntil,
    pauseCount: st.pauseCount || 0,
    recentMsgs3s: recentMsgs,
    recentUniqueUsers3s: users.size,
  };
}

/**
 * Avalia AO VIVO o fluxo de mensagens do grupo vindas de membros diferentes.
 *
 * Retornos:
 * - { action: "allow", live: { burstUsers, burstMsgs, sustainedUsers, sustainedMsgs, sustainedMedia } }
 * - { action: "cooldown", cooldownRemainingMs }
 * - { action: "group_paused", remainingMs }
 * - { action: "group_pause", kind, pauseToken, pauseMs, cooldownMs, reopenRetryMs,
 *     uniqueUsers, msgCount, mediaCount, msgsPerSec, pauseText, reopenText }
 */
function evaluateAntiVarzea({
  groupId,
  userKey,
  isSticker = false,
  messageObj = null,
  category = null,
  customMinUsers = null,
  now = Date.now(),
  config = DEFAULT_ANTIVARZEA_CONFIG,
}) {
  if (!groupId || !userKey) return { action: "allow" };
  const cfg = { ...DEFAULT_ANTIVARZEA_CONFIG, ...(config || {}) };
  const st = getOrCreateGroupState(groupId, now, cfg);

  // 1) Grupo já fechando / fechado na pausa de 30s -> não duplicar ação
  if (st.isPaused) {
    if (now < st.pausedUntil + 30000) {
      return {
        action: "group_paused",
        remainingMs: Math.max(0, st.pausedUntil - now),
      };
    }
    // Failsafe caso algum estado tenha ficado antigo
    st.isPaused = false;
    st.pausedUntil = 0;
  }

  // 2) Cooldown pós-reabertura (impede loop de fechar e reabrir)
  if (now < st.cooldownUntil) {
    return {
      action: "cooldown",
      cooldownRemainingMs: st.cooldownUntil - now,
    };
  }

  // 3) Classificar e gravar evento ao vivo na janela deslizante
  const msgCategory = category || classifyLiveMessage(messageObj, isSticker);
  const isMedia =
    msgCategory === "sticker" || msgCategory === "video" || msgCategory === "media";

  const maxWindowMs = Math.max(cfg.burstWindowMs, cfg.sustainedWindowMs);
  const maxCutoff = now - maxWindowMs;
  if (st.events.length > 0) {
    st.events = st.events.filter((e) => e.ts > maxCutoff);
  }
  st.events.push({
    ts: now,
    userKey: String(userKey),
    isMedia,
  });
  if (st.events.length > cfg.maxEventsBuffer) {
    st.events = st.events.slice(-cfg.maxEventsBuffer);
  }

  // 4) Limiares efetivos (padrão: 5 membros diferentes no mesmo segundo; escalonável se ADM personalizar)
  const hasCustomMin =
    Number.isFinite(Number(customMinUsers)) &&
    Number(customMinUsers) >= MIN_CUSTOM_USERS &&
    Number(customMinUsers) <= MAX_CUSTOM_USERS;
  const effBurstUsers = hasCustomMin ? Math.floor(Number(customMinUsers)) : cfg.burstMinUniqueUsers;
  const effSustainedMsgs = hasCustomMin
    ? Math.max(10, Math.round(effBurstUsers * 2.4))
    : cfg.sustainedMsgLimit;
  const effSustainedUsers = hasCustomMin
    ? Math.max(3, effBurstUsers - 1)
    : cfg.sustainedMinUniqueUsers;
  const effSustainedMedia = hasCustomMin
    ? Math.max(6, Math.round(effBurstUsers * 1.6))
    : cfg.sustainedMediaLimit;
  const effSustainedMediaUsers = hasCustomMin
    ? Math.max(3, effBurstUsers - 2)
    : cfg.sustainedMediaMinUniqueUsers;

  // 5) Coleta ao vivo em passada única (O(N), N <= 120 -> microssegundos)
  const burstCutoff = now - cfg.burstWindowMs;
  const sustainedCutoff = now - cfg.sustainedWindowMs;

  const burstUsers = new Set();
  const sustainedUsers = new Set();
  const sustainedMediaUsers = new Set();
  let burstMsgs = 0;
  let burstMedia = 0;
  let sustainedMsgs = 0;
  let sustainedMedia = 0;

  for (let i = 0; i < st.events.length; i++) {
    const ev = st.events[i];
    if (ev.ts > sustainedCutoff) {
      sustainedMsgs++;
      sustainedUsers.add(ev.userKey);
      if (ev.isMedia) {
        sustainedMedia++;
        sustainedMediaUsers.add(ev.userKey);
      }
    }
    if (ev.ts > burstCutoff) {
      burstMsgs++;
      burstUsers.add(ev.userKey);
      if (ev.isMedia) burstMedia++;
    }
  }

  // Regra A (principal): 5+ membros diferentes enviando mensagens praticamente no mesmo segundo
  const hitBurstPerSec = burstUsers.size >= effBurstUsers;
  // Regra B (sustentada): rajada coletiva de mídia/figurinhas/vídeos em 3s por vários membros
  const hitSustainedMedia =
    sustainedMedia >= effSustainedMedia &&
    sustainedMediaUsers.size >= effSustainedMediaUsers;
  // Regra C (sustentada): alto volume coletivo contínuo em 3s por vários membros
  const hitSustainedGeneral =
    sustainedMsgs >= effSustainedMsgs &&
    sustainedUsers.size >= effSustainedUsers;

  if (hitBurstPerSec || hitSustainedMedia || hitSustainedGeneral) {
    let kind = "live_burst_per_sec";
    let uniqueUsers = burstUsers.size;
    let msgCount = burstMsgs;
    let mediaCount = burstMedia;
    let windowSec = Math.max(1, cfg.burstWindowMs / 1000);

    if (!hitBurstPerSec && hitSustainedMedia) {
      kind = "live_media_varzea";
      uniqueUsers = sustainedMediaUsers.size;
      msgCount = sustainedMedia;
      mediaCount = sustainedMedia;
      windowSec = Math.max(1, cfg.sustainedWindowMs / 1000);
    } else if (!hitBurstPerSec && hitSustainedGeneral) {
      kind = "live_sustained_varzea";
      uniqueUsers = sustainedUsers.size;
      msgCount = sustainedMsgs;
      mediaCount = sustainedMedia;
      windowSec = Math.max(1, cfg.sustainedWindowMs / 1000);
    }

    const msgsPerSec = Number((msgCount / windowSec).toFixed(1));

    // Trava síncrona imediata antes de qualquer await
    st.pauseToken += 1;
    st.pauseCount += 1;
    st.isPaused = true;
    st.pausedUntil = now + cfg.pauseDurationMs;
    st.cooldownUntil = now + cfg.pauseDurationMs + cfg.cooldownAfterReopenMs;
    st.events = [];

    const pausePick = pickNonRepeating(ANTIVARZEA_PAUSE_MESSAGES, st.lastPauseMsgIdx);
    st.lastPauseMsgIdx = pausePick.idx;
    const reopenPick = pickNonRepeating(ANTIVARZEA_REOPEN_MESSAGES, st.lastReopenMsgIdx);
    st.lastReopenMsgIdx = reopenPick.idx;

    const pauseText = buildPauseNotice(pausePick.text, {
      uniqueUsers,
      msgCount,
      msgsPerSec,
      pauseMs: cfg.pauseDurationMs,
    });

    return {
      action: "group_pause",
      kind,
      pauseToken: st.pauseToken,
      pauseMs: cfg.pauseDurationMs,
      cooldownMs: cfg.cooldownAfterReopenMs,
      reopenRetryMs: cfg.reopenRetryMs,
      uniqueUsers,
      msgCount,
      mediaCount,
      msgsPerSec,
      pauseText,
      reopenText: reopenPick.text,
    };
  }

  return {
    action: "allow",
    live: {
      burstUsers: burstUsers.size,
      burstMsgs,
      sustainedUsers: sustainedUsers.size,
      sustainedMsgs,
      sustainedMedia,
    },
  };
}

function releaseAntiVarzeaPause(groupId, shortCooldownMs = 60000) {
  if (!groupId) return;
  const st = _groupStates.get(groupId);
  if (!st) return;
  if (st.reopenTimer) {
    clearTimeout(st.reopenTimer);
    st.reopenTimer = null;
  }
  st.pauseToken += 1;
  st.isPaused = false;
  st.pausedUntil = 0;
  st.events = [];
  st.cooldownUntil = Date.now() + Math.max(0, Number(shortCooldownMs) || 0);
}

/**
 * Cancela a reabertura automática agendada (ex.: se um ADM reabrir manualmente via !grupo a).
 */
function cancelAntiVarzeaReopen(groupId) {
  if (!groupId) return false;
  const st = _groupStates.get(groupId);
  if (!st || (!st.isPaused && !st.reopenTimer)) return false;
  if (st.reopenTimer) {
    clearTimeout(st.reopenTimer);
    st.reopenTimer = null;
  }
  st.pauseToken += 1;
  st.isPaused = false;
  st.pausedUntil = 0;
  st.events = [];
  return true;
}

/**
 * Executa o fechamento e a reabertura automática do Anti-Várzea:
 * 1) Fecha o grupo ("announcement")
 * 2) Agenda reabertura garantida em 30s (com até 2 retries caso haja reconexão momentânea)
 * 3) Envia o aviso divertido SEM marcar ninguém (zero mentions)
 * 4) Após 30s, reabre o grupo ("not_announcement") e envia o aviso de liberação
 */
async function executeAntiVarzeaPause({
  groupId,
  pauseToken,
  pauseMs = DEFAULT_ANTIVARZEA_CONFIG.pauseDurationMs,
  cooldownMs = DEFAULT_ANTIVARZEA_CONFIG.cooldownAfterReopenMs,
  reopenRetryMs = DEFAULT_ANTIVARZEA_CONFIG.reopenRetryMs,
  pauseText,
  reopenText,
  getConn,
  onReopened = null,
  onError = null,
}) {
  if (!groupId) return { ok: false, reason: "invalid_group" };
  const st = _groupStates.get(groupId);
  if (!st || (pauseToken !== undefined && st.pauseToken !== pauseToken)) {
    return { ok: false, reason: "stale_token" };
  }

  const sock = typeof getConn === "function" ? getConn() : global.conn;
  if (!sock || typeof sock.groupSettingUpdate !== "function") {
    releaseAntiVarzeaPause(groupId, 60000);
    return { ok: false, reason: "no_conn" };
  }

  // 1) Fecha o grupo primeiro; se falhar (ex.: bot sem admin), libera trava e não manda aviso
  try {
    await sock.groupSettingUpdate(groupId, "announcement");
  } catch (closeErr) {
    releaseAntiVarzeaPause(groupId, 60000);
    if (typeof onError === "function") onError("close_failed", closeErr);
    return { ok: false, reason: "close_failed", error: closeErr };
  }

  const activeToken = st.pauseToken;
  const delayMs =
    Number.isFinite(Number(pauseMs)) && Number(pauseMs) > 0
      ? Number(pauseMs)
      : DEFAULT_ANTIVARZEA_CONFIG.pauseDurationMs;
  const retryMs =
    Number.isFinite(Number(reopenRetryMs)) && Number(reopenRetryMs) >= 0
      ? Number(reopenRetryMs)
      : DEFAULT_ANTIVARZEA_CONFIG.reopenRetryMs;
  const postCooldownMs =
    Number.isFinite(Number(cooldownMs)) && Number(cooldownMs) >= 0
      ? Number(cooldownMs)
      : DEFAULT_ANTIVARZEA_CONFIG.cooldownAfterReopenMs;
  const finalPauseText =
    pauseText || pickNonRepeating(ANTIVARZEA_PAUSE_MESSAGES, -1).text;
  const finalReopenText =
    reopenText || pickNonRepeating(ANTIVARZEA_REOPEN_MESSAGES, -1).text;

  // 2) Agenda reabertura ANTES de mandar o aviso, garantindo que o grupo nunca fique fechado
  const attemptReopen = async (attempt = 1) => {
    const cur = _groupStates.get(groupId);
    if (!cur || cur.pauseToken !== activeToken) return;
    cur.reopenTimer = null;

    try {
      const activeSock = typeof getConn === "function" ? getConn() : global.conn;
      if (!activeSock || typeof activeSock.groupSettingUpdate !== "function") {
        throw new Error("Socket indisponível para reabrir o grupo");
      }
      await activeSock.groupSettingUpdate(groupId, "not_announcement");
      cur.isPaused = false;
      cur.pausedUntil = 0;
      cur.events = [];
      cur.cooldownUntil = Date.now() + postCooldownMs;

      try {
        await activeSock.sendMessage(groupId, { text: finalReopenText });
      } catch (sendReopenErr) {
        if (typeof onError === "function") onError("reopen_notice", sendReopenErr);
      }
      if (typeof onReopened === "function") {
        onReopened({ groupId, attempt, reopenText: finalReopenText });
      }
    } catch (reopenErr) {
      if (attempt < 3 && !_isPermanentPermissionError(reopenErr)) {
        if (typeof onError === "function") onError("reopen_retry", reopenErr);
        const retryTimer = setTimeout(() => {
          attemptReopen(attempt + 1);
        }, retryMs);
        if (typeof retryTimer.unref === "function") retryTimer.unref();
        cur.reopenTimer = retryTimer;
      } else {
        cur.isPaused = false;
        cur.pausedUntil = 0;
        cur.events = [];
        cur.cooldownUntil = Date.now() + postCooldownMs;
        if (typeof onError === "function") onError("reopen_failed", reopenErr);
      }
    }
  };

  if (st.reopenTimer) {
    clearTimeout(st.reopenTimer);
    st.reopenTimer = null;
  }
  const timer = setTimeout(() => {
    attemptReopen(1);
  }, delayMs);
  if (typeof timer.unref === "function") timer.unref();
  st.reopenTimer = timer;

  // 3) Envia o aviso divertido e interativo SEM marcar ninguém (sem mentions)
  try {
    await sock.sendMessage(groupId, { text: finalPauseText });
  } catch (sendPauseErr) {
    if (typeof onError === "function") onError("pause_notice", sendPauseErr);
  }

  return { ok: true, groupId, pauseMs: delayMs };
}

/**
 * Limpa contadores do Anti-Várzea. Por padrão mantém eventual timer de reabertura de 30s ativo
 * para nunca deixar um grupo trancado se o ADM desligar !antivarzea durante a pausa.
 */
function resetAntiVarzeaState(groupId = null, options = {}) {
  const cancelReopenTimer = Boolean(options && options.cancelReopenTimer);
  if (!groupId) {
    for (const [gid, st] of _groupStates.entries()) {
      if (cancelReopenTimer) {
        if (st.reopenTimer) clearTimeout(st.reopenTimer);
        _groupStates.delete(gid);
      } else {
        st.events = [];
        if (!st.isPaused) st.cooldownUntil = 0;
      }
    }
    return;
  }

  const st = _groupStates.get(groupId);
  if (!st) return;
  if (cancelReopenTimer) {
    if (st.reopenTimer) clearTimeout(st.reopenTimer);
    _groupStates.delete(groupId);
  } else {
    st.events = [];
    if (!st.isPaused) st.cooldownUntil = 0;
  }
}

module.exports = {
  DEFAULT_ANTIVARZEA_CONFIG,
  MIN_CUSTOM_USERS,
  MAX_CUSTOM_USERS,
  ANTIVARZEA_PAUSE_MESSAGES,
  ANTIVARZEA_REOPEN_MESSAGES,
  isIgnoredForAntiVarzea,
  classifyLiveMessage,
  parseAntiVarzeaThreshold,
  evaluateAntiVarzea,
  executeAntiVarzeaPause,
  releaseAntiVarzeaPause,
  cancelAntiVarzeaReopen,
  isAntiVarzeaPaused,
  getAntiVarzeaLiveStats,
  resetAntiVarzeaState,
};
