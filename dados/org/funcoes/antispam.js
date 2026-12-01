"use strict";

const { unwrapMessageContainer, isStickerMessage } = require("./wa_adapter.js");

const DEFAULT_CONFIG = {
  // ── 1) Cooldowns por categoria de comando (por membro) ──
  // Comandos de figurinhas e comandos básicos: 12s por membro
  cmdCooldownMs: 12000,
  // Menus (evita poluição no grupo): 30s por membro
  menuCooldownMs: 30000,
  // Play / downloads de música e vídeo: 30s por membro
  playCooldownMs: 30000,
  // Aviso de cooldown enviado no máximo 1x por usuário/grupo a cada 5 minutos (depois apenas reage com ⚠️)
  cmdNoticeCooldownMs: 300000,

  // ── 2) Flood por categoria -> apaga rajada + aplica ADV (3/3 = BAN) ──
  // Mensagens de texto comuns
  msgLimit: 5,
  msgWindowMs: 8000,
  // Mensagens repetidas (copiar e colar)
  repeatLimit: 3,
  repeatWindowMs: 10000,
  repeatMinLen: 2,
  // Figurinhas (normais, animadas, Lottie e figurinhas com áudio #134/#26)
  stickerLimit: 4,
  stickerWindowMs: 8000,
  // Vídeos e recados de vídeo (videoMessage / ptvMessage)
  videoLimit: 3,
  videoWindowMs: 10000,
  // Links / URLs (http, https, www, wa.me, chat.whatsapp.com, t.me, etc.)
  linkLimit: 3,
  linkWindowMs: 10000,
  // Outras mídias (imagens, áudios/PTT, documentos, contatos, localizações, enquetes)
  mediaLimit: 4,
  mediaWindowMs: 10000,
  // Flood misto (qualquer combinação de texto + figurinha + vídeo + link + mídia)
  mixedLimit: 5,
  mixedWindowMs: 8000,

  // ── 3) Proteção anti-ban para o número do bot ──
  // Aviso de flood enviado no máximo 1x por usuário a cada 1 minuto (se flodar de novo dentro de 1m, ignora em silêncio)
  floodNoticeCooldownMs: 60000,
  // Pausa pós-ADV: impede aplicar 2 ADVs na mesma rajada e reduz respostas do bot
  floodGraceMs: 5000,
  // Limite de avisos de cooldown por grupo (mesmo se 10 pessoas spammarem juntas, o bot não floda respostas)
  groupNoticeCooldownMs: 2500,
  // Máximo de mensagens apagadas por rajada (com intervalo entre deletes no index.js)
  maxDeletePerBurst: 5,
  // Controle de memória (container 1 GB — maior que 5 min para preservar o cooldown de avisos)
  maxTrackedUsers: 600,
  staleEntryMs: 360000,
};

const _userStates = new Map();
const _groupLastNoticeAt = new Map();

const URL_REGEX =
  /(?:https?:\/\/|www\.|(?:chat\.whatsapp\.com|wa\.me|t\.me|telegram\.me|discord\.gg|discord\.com\/invite|youtu\.be|youtube\.com|tiktok\.com|vm\.tiktok\.com|vt\.tiktok\.com|instagram\.com|instagr\.am|bit\.ly|tinyurl\.com|kwai\.com|x\.com|twitter\.com)\/)/i;

const BARE_DOMAIN_PATH_REGEX =
  /(?:^|\s)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:com|net|org|br|io|gg|me|tv|co|xyz|app|site|online|shop|link|ly)\b(?:\/[^\s]*)?/i;

const MIN_CUSTOM_COOLDOWN_MS = 1000; // 1 segundo
const MAX_CUSTOM_COOLDOWN_MS = 60 * 60 * 1000; // 1 hora (60 minutos)

function formatAntiSpamDuration(ms) {
  const totalSec = Math.max(1, Math.round((Number(ms) || 0) / 1000));
  if (totalSec < 60) {
    return `${totalSec} ${totalSec === 1 ? "segundo" : "segundos"}`;
  }
  const mins = Math.floor(totalSec / 60);
  const remSec = totalSec % 60;
  if (remSec === 0) {
    return `${mins} ${mins === 1 ? "minuto" : "minutos"}`;
  }
  return `${mins}m ${remSec}s`;
}

/**
 * Faz parse do tempo informado pelo ADM em !antispam <tempo>:
 * Aceita: 5s, 15s, 1m, 2m, 30 segundos, 1 minuto, 1h, ou "padrao"/"default"/"reset".
 */
function parseAntiSpamTime(rawInput) {
  if (typeof rawInput !== "string") return { ok: false, reason: "empty" };
  const text = rawInput.trim();
  if (!text) return { ok: false, reason: "empty" };

  const norm = text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");

  if (norm === "padrao" || norm === "default" || norm === "reset") {
    return {
      ok: true,
      isDefault: true,
      ms: DEFAULT_CONFIG.cmdCooldownMs,
      label: formatAntiSpamDuration(DEFAULT_CONFIG.cmdCooldownMs),
    };
  }

  const m = norm.match(
    /^(\d+)\s*(s|seg|segs|segundo|segundos|m|min|mins|minuto|minutos|h|hr|hrs|hora|horas)$/,
  );
  if (!m) return { ok: false, reason: "invalid_format" };

  const amount = parseInt(m[1], 10);
  const unit = m[2];
  if (!Number.isFinite(amount) || amount <= 0) {
    return { ok: false, reason: "non_positive" };
  }

  let mult = 1000;
  if (unit.startsWith("m")) mult = 60 * 1000;
  else if (unit.startsWith("h")) mult = 60 * 60 * 1000;

  const ms = amount * mult;
  if (ms < MIN_CUSTOM_COOLDOWN_MS || ms > MAX_CUSTOM_COOLDOWN_MS) {
    return { ok: false, reason: "out_of_range" };
  }

  return {
    ok: true,
    isDefault: false,
    ms,
    label: formatAntiSpamDuration(ms),
  };
}

function normalizeShortText(text) {
  if (typeof text !== "string") return "";
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function containsLink(text) {
  if (typeof text !== "string" || !text.trim()) return false;
  return URL_REGEX.test(text) || BARE_DOMAIN_PATH_REGEX.test(text);
}

/**
 * Ignora eventos de protocolo/reação que não representam mensagens enviadas pelo membro.
 */
function isIgnoredForAntiSpam(messageObj) {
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

/**
 * Classifica o tipo real da mensagem para o Anti-Spam rígido:
 * - "sticker" (normais, animadas, Lottie e figurinhas com áudio)
 * - "link"    (qualquer mensagem/legenda contendo URL/link)
 * - "video"   (vídeos, GIFs mp4 e recados de vídeo ptvMessage)
 * - "media"   (imagens, áudios/PTT, documentos, contatos, localizações, enquetes)
 * - "text"    (mensagens comuns de texto)
 */
function classifyAntiSpamMessage(messageObj, text = "", isStickerHint = false) {
  if (isStickerHint || isStickerMessage(messageObj)) {
    return "sticker";
  }

  const { unwrapped } = unwrapMessageContainer(messageObj || {});
  const target = unwrapped || messageObj || {};

  // Verificar link tanto no texto quanto em matchedText/canonicalUrl do extendedTextMessage
  const extended = target.extendedTextMessage || null;
  const linkProbeText = [
    text,
    extended?.matchedText || "",
    extended?.canonicalUrl || "",
  ]
    .filter(Boolean)
    .join(" ");

  if (containsLink(linkProbeText)) {
    return "link";
  }

  if (target.videoMessage || target.ptvMessage) {
    return "video";
  }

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

function pruneStaleStates(now, cfg = DEFAULT_CONFIG) {
  if (_userStates.size <= cfg.maxTrackedUsers) return;
  for (const [k, st] of _userStates.entries()) {
    if (now - (st.lastSeen || 0) > cfg.staleEntryMs) {
      _userStates.delete(k);
    }
  }
}

const MENU_COMMANDS = new Set([
  "help",
  "ajuda",
  "comandos",
  "infogold",
  "infofig",
  "infofigaudio",
  "infoantispam",
  "infospam",
  "infoantispan",
  "infoantiflood",
  "infoantivarzea",
  "infovarzea",
  "antivarzeainfo",
  "novidades",
]);

const PLAY_COMMANDS = new Set([
  "ytmp3",
  "ytmp4",
  "tiktok",
  "tiktok_audio",
  "instagram",
  "insta_audio",
  "facebook",
  "face_audio",
  "spotify",
  "sound",
  "kwai",
  "twitter",
  "twitter_audio",
]);

function classifyCommandCooldownTier(commandName) {
  const cmd = normalizeShortText(String(commandName || "")).replace(/\s+/g, "");
  if (!cmd) return "basic";
  if (cmd.startsWith("menu") || MENU_COMMANDS.has(cmd)) return "menu";
  if (cmd.startsWith("play") || PLAY_COMMANDS.has(cmd)) return "play";
  return "basic";
}

function getOrCreateState(stateKey, now, cfg = DEFAULT_CONFIG) {
  pruneStaleStates(now, cfg);
  let st = _userStates.get(stateKey);
  if (!st) {
    st = {
      events: [], // [{ ts, category, key, normText }]
      cmdCooldownUntil: 0,
      menuCooldownUntil: 0,
      playCooldownUntil: 0,
      cmdNoticeMutedUntil: 0,
      floodNoticeMutedUntil: 0,
      floodGraceUntil: 0,
      floodGraceAllowDelete: false,
      lastSeen: now,
    };
    _userStates.set(stateKey, st);
  }
  st.lastSeen = now;
  return st;
}

function canSendGroupNotice(groupId, now, cfg) {
  const last = _groupLastNoticeAt.get(groupId) || 0;
  if (now - last < cfg.groupNoticeCooldownMs) return false;
  _groupLastNoticeAt.set(groupId, now);
  return true;
}

function triggerFloodWarn(st, now, cfg, kind, reason, items) {
  // Se o bot já avisou esse usuário sobre flood há menos de 1 minuto, ignora silenciosamente (sem flood do bot!)
  if (now < st.floodNoticeMutedUntil) {
    st.events = [];
    st.floodGraceUntil = now + cfg.floodGraceMs;
    st.floodGraceAllowDelete = false;
    return {
      action: "flood_muted",
      kind,
      reason,
      blockProcessing: true,
    };
  }

  const keysToDelete = items
    .map((x) => x.key)
    .filter(Boolean)
    .slice(-cfg.maxDeletePerBurst);
  st.events = [];
  st.floodNoticeMutedUntil = now + cfg.floodNoticeCooldownMs;
  st.floodGraceUntil = now + cfg.floodGraceMs;
  st.floodGraceAllowDelete = true;
  return {
    action: "warn",
    kind,
    reason,
    keysToDelete,
    blockProcessing: true,
  };
}

/**
 * Avalia uma mensagem recebida de um membro não-ADM quando o anti-spam está ativo.
 *
 * Retornos possíveis:
 * - { action: "allow" }
 * - { action: "cmd_cooldown", remainingSec, shouldNotify, blockCommand: true }
 * - { action: "grace_skip", deleteKey, blockProcessing: true }
 * - { action: "flood_muted", kind, reason, blockProcessing: true }
 * - { action: "warn", kind, reason, keysToDelete, blockProcessing: true }
 */
function evaluateAntiSpam({
  groupId,
  userKey,
  isCmd = false,
  command = "",
  isSticker = false,
  messageObj = null,
  text = "",
  msgKey = null,
  now = Date.now(),
  customCooldownMs = null,
  config = DEFAULT_CONFIG,
}) {
  if (!groupId || !userKey) return { action: "allow" };
  const cfg = { ...DEFAULT_CONFIG, ...(config || {}) };
  const hasCustomCooldown =
    Number.isFinite(Number(customCooldownMs)) &&
    Number(customCooldownMs) >= MIN_CUSTOM_COOLDOWN_MS;
  const effectiveCmdMs = hasCustomCooldown
    ? Math.min(Number(customCooldownMs), MAX_CUSTOM_COOLDOWN_MS)
    : cfg.cmdCooldownMs;
  // Quando o ADM define um tempo personalizado (ex: !antispam 5s / 15s / 1m),
  // ele vale uniformemente para TODOS os comandos do bot (básicos, figurinhas, menus e play)
  const effectiveMenuMs = hasCustomCooldown ? effectiveCmdMs : cfg.menuCooldownMs;
  const effectivePlayMs = hasCustomCooldown ? effectiveCmdMs : cfg.playCooldownMs;

  const stateKey = `${groupId}_${userKey}`;
  const st = getOrCreateState(stateKey, now, cfg);

  // ── 1) Cooldown de comandos por membro (padrão 12s / 30s ou tempo custom definido pelo ADM) ──
  if (isCmd) {
    const tier = classifyCommandCooldownTier(command);
    const tierUntil = hasCustomCooldown
      ? 0
      : tier === "menu"
        ? st.menuCooldownUntil
        : tier === "play"
          ? st.playCooldownUntil
          : 0;
    const activeUntil = Math.max(st.cmdCooldownUntil, tierUntil);

    if (now < activeUntil) {
      const blockedByTier = !hasCustomCooldown && tierUntil > st.cmdCooldownUntil ? tier : "basic";
      const appliedCooldownMs =
        blockedByTier === "menu"
          ? effectiveMenuMs
          : blockedByTier === "play"
            ? effectivePlayMs
            : effectiveCmdMs;
      const tierCooldownSec = Math.ceil(appliedCooldownMs / 1000);
      const tierCooldownLabel = formatAntiSpamDuration(appliedCooldownMs);
      const remainingSec = Math.max(1, Math.ceil((activeUntil - now) / 1000));
      // Controle estritamente individual por usuário e por grupo (1 aviso a cada 5 minutos)
      const shouldNotify = now >= st.cmdNoticeMutedUntil;
      if (shouldNotify) {
        st.cmdNoticeMutedUntil = now + cfg.cmdNoticeCooldownMs;
      }
      return {
        action: "cmd_cooldown",
        tier: blockedByTier,
        tierCooldownSec,
        tierCooldownLabel,
        remainingSec,
        shouldNotify,
        shouldReact: true,
        blockCommand: true,
      };
    }

    // Comando liberado -> inicia cooldown geral (e específico de menu/play quando no modo padrão)
    st.cmdCooldownUntil = now + effectiveCmdMs;
    if (tier === "menu") st.menuCooldownUntil = now + effectiveMenuMs;
    else if (tier === "play") st.playCooldownUntil = now + effectivePlayMs;
    return { action: "allow" };
  }

  // Janela de acomodação pós-ADV: evita aplicar 2 ADVs na mesma rajada e bloqueia reprocessamento
  if (now < st.floodGraceUntil) {
    return {
      action: "grace_skip",
      deleteKey: st.floodGraceAllowDelete ? (msgKey || null) : null,
      blockProcessing: true,
    };
  }

  // Classificar mensagem (figurinha, link, vídeo, mídia ou texto)
  const category = classifyAntiSpamMessage(messageObj, text, isSticker);
  const normText = normalizeShortText(text);

  // Limpar entradas fora da maior janela configurada
  const maxWindowMs = Math.max(
    cfg.msgWindowMs,
    cfg.repeatWindowMs,
    cfg.stickerWindowMs,
    cfg.videoWindowMs,
    cfg.linkWindowMs,
    cfg.mediaWindowMs,
    cfg.mixedWindowMs
  );
  st.events = st.events.filter((x) => now - x.ts < maxWindowMs);
  st.events.push({
    ts: now,
    category,
    key: msgKey || null,
    normText,
  });

  // ── 2) Flood de LINKS (3 em 10s) ──
  if (category === "link") {
    const links = st.events.filter(
      (x) => x.category === "link" && now - x.ts < cfg.linkWindowMs
    );
    if (links.length >= cfg.linkLimit) {
      return triggerFloodWarn(st, now, cfg, "link_flood", "Flood de links", links);
    }
  }

  // ── 3) Flood de VÍDEOS (3 em 10s) ──
  if (category === "video") {
    const videos = st.events.filter(
      (x) => x.category === "video" && now - x.ts < cfg.videoWindowMs
    );
    if (videos.length >= cfg.videoLimit) {
      return triggerFloodWarn(st, now, cfg, "video_flood", "Flood de vídeos", videos);
    }
  }

  // ── 4) Flood de FIGURINHAS (4 em 8s — inclui animadas e com áudio) ──
  if (category === "sticker") {
    const stickers = st.events.filter(
      (x) => x.category === "sticker" && now - x.ts < cfg.stickerWindowMs
    );
    if (stickers.length >= cfg.stickerLimit) {
      return triggerFloodWarn(
        st,
        now,
        cfg,
        "sticker_flood",
        "Flood de figurinhas",
        stickers
      );
    }
  }

  // ── 5) Flood de MÍDIAS (fotos, áudios, docs, contatos, enquetes — 4 em 10s) ──
  if (category === "media") {
    const medias = st.events.filter(
      (x) => x.category === "media" && now - x.ts < cfg.mediaWindowMs
    );
    if (medias.length >= cfg.mediaLimit) {
      return triggerFloodWarn(
        st,
        now,
        cfg,
        "media_flood",
        "Flood de mídias",
        medias
      );
    }
  }

  // ── 6) Flood de MENSAGENS REPETIDAS (3 idênticas em 10s) ──
  if (normText.length >= cfg.repeatMinLen) {
    const repeated = st.events.filter(
      (x) => x.normText === normText && now - x.ts < cfg.repeatWindowMs
    );
    if (repeated.length >= cfg.repeatLimit) {
      return triggerFloodWarn(
        st,
        now,
        cfg,
        "repeat_flood",
        "Flood de mensagens repetidas",
        repeated
      );
    }
  }

  // ── 7) Flood de MENSAGENS DE TEXTO (5 em 8s) ──
  if (category === "text") {
    const texts = st.events.filter(
      (x) => x.category === "text" && now - x.ts < cfg.msgWindowMs
    );
    if (texts.length >= cfg.msgLimit) {
      return triggerFloodWarn(
        st,
        now,
        cfg,
        "message_flood",
        "Flood de mensagens",
        texts
      );
    }
  }

  // ── 8) Flood MISTO (qualquer combinação de texto/figurinha/vídeo/mídia/link — 5 em 8s) ──
  const mixed = st.events.filter((x) => now - x.ts < cfg.mixedWindowMs);
  if (mixed.length >= cfg.mixedLimit) {
    return triggerFloodWarn(
      st,
      now,
      cfg,
      "mixed_flood",
      "Flood (mensagens/mídias/figurinhas)",
      mixed
    );
  }

  return { action: "allow" };
}

function resetAntiSpamState(groupId, userKey) {
  if (!groupId) {
    _userStates.clear();
    _groupLastNoticeAt.clear();
    return;
  }
  if (!userKey) {
    _groupLastNoticeAt.delete(groupId);
    const prefix = `${groupId}_`;
    for (const k of _userStates.keys()) {
      if (k.startsWith(prefix)) _userStates.delete(k);
    }
    return;
  }
  _userStates.delete(`${groupId}_${userKey}`);
}

module.exports = {
  DEFAULT_CONFIG,
  MIN_CUSTOM_COOLDOWN_MS,
  MAX_CUSTOM_COOLDOWN_MS,
  parseAntiSpamTime,
  formatAntiSpamDuration,
  containsLink,
  classifyAntiSpamMessage,
  classifyCommandCooldownTier,
  isIgnoredForAntiSpam,
  evaluateAntiSpam,
  resetAntiSpamState,
};
