const fs = require("fs");
const path = require("path");
const moment = require("moment-timezone");
const { unwrapMessageContainer } = require("./wa_adapter.js");

const DEFAULT_GROUPS_DIR = path.resolve(process.cwd(), "dados", "grupos");
const DEFAULT_ACTIVITY_FILE = path.resolve(
  process.cwd(),
  "dados",
  "org",
  "json",
  "ultima_atividade.json",
);
const TIMEZONE = "America/Sao_Paulo";
const REPLY_COOLDOWN_MS = 60 * 1000; // 1 minuto por membro ausente/grupo para impedir flood de marcações repetidas
const ACTIVITY_FLUSH_MS = 45000;
const ACTIVITY_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // Descarta registros > 7 dias sem falar
const MAX_ACTIVITY_KEYS_PER_GROUP = 3200; // Suporta folgado grupos de 1024+ membros (PN + LID)

// Caches em memória para acesso O(1) sem leitura de disco a cada mensagem
const _ausentesCache = new Map(); // cacheKey -> Array<AusenteEntry>
const _ausentesTokenIndex = new Map(); // cacheKey -> Map<token, AusenteEntry>
const _activityMap = new Map(); // groupId -> Map<token, ts>
const _replyCooldown = new Map(); // `${groupId}:${entryId}` -> lastReplyTs

let _activityLoaded = false;
let _activityFlushTimer = null;
let _activityWriting = false;
let _defaultGroupsDir = DEFAULT_GROUPS_DIR;
let _defaultActivityFile = DEFAULT_ACTIVITY_FILE;

// ═══════════════════════════════════════════════════════════
// IDENTIDADE (LID ↔ PN ↔ DÍGITOS)
// ═══════════════════════════════════════════════════════════

function extractDigits(val) {
  if (!val) return "";
  return String(val).split("@")[0].split(":")[0].replace(/\D/g, "");
}

function normalizeJid(val) {
  if (!val) return "";
  const raw = String(val).trim();
  if (!raw) return "";
  if (raw.includes("@")) {
    const [left, domain] = raw.split("@");
    const cleanLeft = (left || "").split(":")[0];
    return `${cleanLeft}@${domain.toLowerCase()}`;
  }
  const d = raw.replace(/\D/g, "");
  return d ? `${d}@s.whatsapp.net` : raw;
}

function collectIdentityTokens(inputs, groupMembers = null) {
  const arr = Array.isArray(inputs) ? inputs : [inputs];
  const jids = new Set();
  const digits = new Set();

  const add = (v) => {
    if (!v) return;
    if (typeof v === "object") {
      add(v.id);
      add(v.jid);
      add(v.lid);
      add(v.phoneNumber);
      add(v.pn);
      return;
    }
    const norm = normalizeJid(v);
    if (norm) jids.add(norm.toLowerCase());
    const d = extractDigits(v);
    if (d.length >= 6) digits.add(d);
  };

  for (const item of arr) add(item);

  if (Array.isArray(groupMembers) && groupMembers.length > 0 && (digits.size > 0 || jids.size > 0)) {
    for (const gm of groupMembers) {
      if (!gm || typeof gm !== "object") continue;
      const vals = [gm.id, gm.lid, gm.phoneNumber, gm.pn].filter(Boolean);
      const hit = vals.some((v) => {
        const d = extractDigits(v);
        const n = normalizeJid(v).toLowerCase();
        return (d && digits.has(d)) || (n && jids.has(n));
      });
      if (hit) {
        for (const v of vals) add(v);
      }
    }
  }

  return { jids, digits };
}

function _tokensOverlap(a, b) {
  for (const j of a.jids) {
    if (b.jids.has(j)) return true;
  }
  for (const d of a.digits) {
    if (b.digits.has(d)) return true;
  }
  return false;
}

// ═══════════════════════════════════════════════════════════
// FORMATAÇÃO DE DATA, HORÁRIO E DURAÇÃO (BRT UTC-3)
// ═══════════════════════════════════════════════════════════

function formatDateTimeBR(ts) {
  const num = Number(ts);
  if (!Number.isFinite(num) || num <= 0) return null;
  const m = moment(num).tz(TIMEZONE);
  return {
    date: m.format("DD/MM/YYYY"),
    time: m.format("HH:mm"),
    full: `${m.format("DD/MM/YYYY")} às ${m.format("HH:mm")}`,
  };
}

function formatDurationShort(ms) {
  const totalSec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  if (totalSec < 60) return "agora mesmo";

  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);

  const parts = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  if (mins > 0 && days === 0) parts.push(`${mins}min`);
  return parts.join(" ") || "1min";
}

// ═══════════════════════════════════════════════════════════
// RASTREAMENTO DE ÚLTIMA MENSAGEM NO GRUPO (MEMÓRIA + DISCO)
// ═══════════════════════════════════════════════════════════

function _ensureActivityLoaded(activityFile = _defaultActivityFile) {
  if (_activityLoaded) return;
  _activityLoaded = true;
  try {
    if (!fs.existsSync(activityFile)) return;
    const parsed = JSON.parse(fs.readFileSync(activityFile, "utf8"));
    if (!parsed || typeof parsed !== "object") return;
    const cutoff = Date.now() - ACTIVITY_MAX_AGE_MS;
    for (const [groupId, members] of Object.entries(parsed)) {
      if (!members || typeof members !== "object") continue;
      const gMap = new Map();
      for (const [tok, rec] of Object.entries(members)) {
        const ts = typeof rec === "number" ? rec : Number(rec?.ts);
        if (Number.isFinite(ts) && ts >= cutoff) {
          gMap.set(tok, ts);
        }
      }
      if (gMap.size > 0) _activityMap.set(groupId, gMap);
    }
  } catch { }
}

function _buildActivitySnapshotObj() {
  const cutoff = Date.now() - ACTIVITY_MAX_AGE_MS;
  const obj = {};
  for (const [groupId, gMap] of _activityMap.entries()) {
    const inner = {};
    let count = 0;
    for (const [tok, ts] of gMap.entries()) {
      if (ts < cutoff) {
        gMap.delete(tok);
        continue;
      }
      inner[tok] = ts;
      count++;
    }
    if (count > 0) obj[groupId] = inner;
    else _activityMap.delete(groupId);
  }
  return obj;
}

function _flushActivityNow(activityFile = _defaultActivityFile) {
  if (_activityFlushTimer) {
    clearTimeout(_activityFlushTimer);
    _activityFlushTimer = null;
  }
  try {
    const payload = JSON.stringify(_buildActivitySnapshotObj());
    fs.mkdirSync(path.dirname(activityFile), { recursive: true });
    const tmp = `${activityFile}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, payload, "utf8");
    try {
      fs.renameSync(tmp, activityFile);
    } catch {
      fs.writeFileSync(activityFile, payload, "utf8");
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch { }
    }
  } catch { }
}

async function _flushActivityAsync(activityFile = _defaultActivityFile) {
  if (_activityWriting) return;
  _activityWriting = true;
  try {
    const payload = JSON.stringify(_buildActivitySnapshotObj());
    await fs.promises.mkdir(path.dirname(activityFile), { recursive: true });
    const tmp = `${activityFile}.${process.pid}.${Date.now()}.tmp`;
    await fs.promises.writeFile(tmp, payload, "utf8");
    try {
      await fs.promises.rename(tmp, activityFile);
    } catch {
      await fs.promises.writeFile(activityFile, payload, "utf8");
      await fs.promises.unlink(tmp).catch(() => { });
    }
  } catch { } finally {
    _activityWriting = false;
  }
}

function _scheduleActivityFlush(activityFile = _defaultActivityFile) {
  if (_activityFlushTimer) return;
  _activityFlushTimer = setTimeout(() => {
    _activityFlushTimer = null;
    _flushActivityAsync(activityFile).catch(() => { });
  }, ACTIVITY_FLUSH_MS);
  if (typeof _activityFlushTimer.unref === "function") _activityFlushTimer.unref();
}

/**
 * O(1) puro: registra apenas os dígitos dos identificadores diretos da mensagem
 * (sender/senderAlt/participant/participantAlt) SEM varrer groupMembers (vital p/ grupos 1000+!).
 */
function recordGroupLastActivity(groupId, candidates, _ignoredGroupMembers = null, options = {}) {
  if (!groupId || !String(groupId).endsWith("@g.us")) return;
  const activityFile = options.activityFile || _defaultActivityFile;
  _ensureActivityLoaded(activityFile);

  const arr = Array.isArray(candidates) ? candidates : [candidates];
  const ts = Number(options.ts) || Date.now();
  let gMap = _activityMap.get(groupId);
  let wrote = false;

  for (let i = 0; i < arr.length; i++) {
    const v = arr[i];
    if (!v) continue;
    const d = extractDigits(v);
    if (d.length < 6) continue;
    if (!gMap) {
      gMap = new Map();
      _activityMap.set(groupId, gMap);
    }
    // Move para o fim (LRU) sem varrer
    if (gMap.has(d)) gMap.delete(d);
    gMap.set(d, ts);
    wrote = true;
  }

  if (!wrote || !gMap) return;

  while (gMap.size > MAX_ACTIVITY_KEYS_PER_GROUP) {
    const oldestKey = gMap.keys().next().value;
    if (oldestKey === undefined) break;
    gMap.delete(oldestKey);
  }

  _scheduleActivityFlush(activityFile);
}

function getGroupLastActivity(groupId, candidates, groupMembers = null, options = {}) {
  if (!groupId) return null;
  const activityFile = options.activityFile || _defaultActivityFile;
  _ensureActivityLoaded(activityFile);

  const gMap = _activityMap.get(groupId);
  if (!gMap || gMap.size === 0) return null;

  const { jids, digits } = collectIdentityTokens(candidates, groupMembers);
  let bestTs = 0;

  for (const d of digits) {
    const ts = gMap.get(d);
    if (ts && ts > bestTs) bestTs = ts;
  }
  for (const j of jids) {
    const ts = gMap.get(j);
    if (ts && ts > bestTs) bestTs = ts;
  }

  return bestTs > 0 ? bestTs : null;
}

// ═══════════════════════════════════════════════════════════
// PERSISTÊNCIA DE AUSENTES POR GRUPO (COMPATÍVEL COM dataGp[0].ausentes)
// ═══════════════════════════════════════════════════════════

function _getGroupFilePath(groupId, groupsDir = _defaultGroupsDir) {
  return path.join(groupsDir, `${groupId}.json`);
}

function _rebuildAusentesIndex(cacheKey, list) {
  const idx = new Map();
  if (Array.isArray(list)) {
    for (const item of list) {
      if (!item || !item.id) continue;
      const all = [item.id, ...(item.aliases || [])];
      for (const raw of all) {
        if (!raw) continue;
        const norm = normalizeJid(raw).toLowerCase();
        if (norm) idx.set(norm, item);
        const d = extractDigits(raw);
        if (d.length >= 6) idx.set(d, item);
      }
    }
  }
  _ausentesTokenIndex.set(cacheKey, idx);
  return idx;
}

function loadGroupAusentes(groupId, options = {}) {
  if (!groupId) return [];
  const groupsDir = options.groupsDir || _defaultGroupsDir;
  const cacheKey = `${groupsDir}::${groupId}`;
  if (!options.forceDisk && _ausentesCache.has(cacheKey)) {
    return _ausentesCache.get(cacheKey);
  }

  const filePath = _getGroupFilePath(groupId, groupsDir);
  let list = [];
  if (fs.existsSync(filePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (Array.isArray(parsed) && parsed[0] && Array.isArray(parsed[0].ausentes)) {
        list = parsed[0].ausentes;
      }
    } catch { }
  }
  _ausentesCache.set(cacheKey, list);
  _rebuildAusentesIndex(cacheKey, list);
  return list;
}

function saveGroupAusentes(groupId, ausentesList, options = {}) {
  const groupsDir = options.groupsDir || _defaultGroupsDir;
  const dataGpRef = options.dataGpRef || null;
  const cacheKey = `${groupsDir}::${groupId}`;
  const cleanList = Array.isArray(ausentesList) ? ausentesList : [];

  _ausentesCache.set(cacheKey, cleanList);
  _rebuildAusentesIndex(cacheKey, cleanList);
  if (Array.isArray(dataGpRef) && dataGpRef[0] && typeof dataGpRef[0] === "object") {
    dataGpRef[0].ausentes = cleanList;
  }

  try {
    fs.mkdirSync(groupsDir, { recursive: true });
    const filePath = _getGroupFilePath(groupId, groupsDir);
    let data = [{ groupId, ausentes: cleanList }];
    if (fs.existsSync(filePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
        if (Array.isArray(parsed) && parsed[0] && typeof parsed[0] === "object") {
          data = parsed;
        }
      } catch { }
    }
    data[0].ausentes = cleanList;
    const payload = JSON.stringify(data, null, 2) + "\n";
    const tmpPath = `${filePath}.aus.${process.pid}.${Date.now()}.tmp`;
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
    console.error(`[AUSENTE] Erro ao salvar ausentes em ${groupId}:`, err?.message || err);
    return false;
  }
}

// ═══════════════════════════════════════════════════════════
// OPERAÇÕES: ATIVAR AUSÊNCIA, VOLTAR E DETECTAR MENÇÃO/RESPOSTA
// ═══════════════════════════════════════════════════════════

function setMemberAusente(groupId, params = {}, options = {}) {
  const {
    sender,
    senderAlt = null,
    participant = null,
    participantAlt = null,
    pushName = "",
    reason = "",
    groupMembers = null,
  } = params;

  const list = [...loadGroupAusentes(groupId, options)];
  const candidates = [sender, senderAlt, participant, participantAlt].filter(Boolean);
  const myTokens = collectIdentityTokens(candidates, groupMembers);
  if (myTokens.jids.size === 0 && myTokens.digits.size === 0) {
    return { ok: false, reason: "invalid_sender" };
  }

  const now = Number(options.now) || Date.now();
  const prevLastMsg = getGroupLastActivity(groupId, candidates, groupMembers, options);
  const lastMsgTs = prevLastMsg || now;
  const cleanReason = String(reason || "").trim() || "Ausente no momento";

  // Escolhe JID principal (prefere PN se conhecido)
  const allAliases = Array.from(myTokens.jids);
  const preferredJid =
    allAliases.find((j) => j.endsWith("@s.whatsapp.net")) ||
    normalizeJid(sender) ||
    allAliases[0];

  const existingIdx = list.findIndex((item) => {
    const itemTokens = collectIdentityTokens([item?.id, ...(item?.aliases || [])]);
    return _tokensOverlap(myTokens, itemTokens);
  });

  const updated = existingIdx >= 0;
  const entry = {
    id: preferredJid,
    aliases: allAliases,
    name: String(pushName || "").trim(),
    msg: cleanReason,
    sinceTs: updated && list[existingIdx]?.sinceTs ? Number(list[existingIdx].sinceTs) : now,
    updatedAt: now,
    lastMsgTs: updated && list[existingIdx]?.lastMsgTs ? list[existingIdx].lastMsgTs : lastMsgTs,
  };

  if (updated) {
    list[existingIdx] = entry;
  } else {
    list.push(entry);
  }

  saveGroupAusentes(groupId, list, options);
  return { ok: true, updated, entry };
}

function removeMemberAusente(groupId, params = {}, options = {}) {
  const {
    sender,
    senderAlt = null,
    participant = null,
    participantAlt = null,
    groupMembers = null,
  } = params;

  const list = [...loadGroupAusentes(groupId, options)];
  if (list.length === 0) return { ok: false, notFound: true };

  const candidates = [sender, senderAlt, participant, participantAlt].filter(Boolean);
  const myTokens = collectIdentityTokens(candidates, groupMembers);

  const idx = list.findIndex((item) => {
    const itemTokens = collectIdentityTokens([item?.id, ...(item?.aliases || [])]);
    return _tokensOverlap(myTokens, itemTokens);
  });

  if (idx < 0) return { ok: false, notFound: true };

  const removed = list[idx];
  list.splice(idx, 1);
  saveGroupAusentes(groupId, list, options);

  // Limpa eventual cooldown pendente do membro que acabou de voltar
  const cdDigits = extractDigits(removed?.id) || removed?.id;
  if (cdDigits) _replyCooldown.delete(`${groupId}:${cdDigits}`);
  if (removed?.id) _replyCooldown.delete(`${groupId}:${removed.id}`);

  return { ok: true, removed };
}

function findMentionedAusentes(groupId, params = {}, options = {}) {
  const {
    mentionedJids = [],
    quotedParticipant = null,
    senderCandidates = [],
    groupMembers = null,
    bypassCooldown = false,
  } = params;

  const list = loadGroupAusentes(groupId, options);
  if (!list || list.length === 0) return [];

  const targetCandidates = [];
  if (Array.isArray(mentionedJids)) {
    for (const j of mentionedJids) {
      if (j) targetCandidates.push(j);
    }
  }
  if (quotedParticipant) targetCandidates.push(quotedParticipant);
  if (targetCandidates.length === 0) return [];

  const groupsDir = options.groupsDir || _defaultGroupsDir;
  const cacheKey = `${groupsDir}::${groupId}`;
  const idx = _ausentesTokenIndex.get(cacheKey) || _rebuildAusentesIndex(cacheKey, list);

  // Fast-path O(1): testa diretamente contra o índice de tokens dos ausentes (sem varrer 1000+ membros!)
  const hitEntries = new Set();
  for (const raw of targetCandidates) {
    const norm = normalizeJid(raw).toLowerCase();
    const d = extractDigits(raw);
    const hit = (norm && idx.get(norm)) || (d && idx.get(d));
    if (hit) hitEntries.add(hit);
  }

  // Fallback lento (só se algum ausente antigo não tinha alias LID/PN salvo e há groupMembers)
  if (hitEntries.size === 0 && Array.isArray(groupMembers) && groupMembers.length > 0) {
    const hasMissingAlias = list.some((it) => !Array.isArray(it?.aliases) || it.aliases.length < 2);
    if (hasMissingAlias) {
      const targetTokens = collectIdentityTokens(targetCandidates, groupMembers);
      for (const j of targetTokens.jids) {
        const hit = idx.get(j);
        if (hit) hitEntries.add(hit);
      }
      for (const d of targetTokens.digits) {
        const hit = idx.get(d);
        if (hit) hitEntries.add(hit);
      }
    }
  }

  if (hitEntries.size === 0) return [];

  const senderTokens = collectIdentityTokens(senderCandidates, null);
  const now = Number(options.now) || Date.now();
  const cooldownMs = options.cooldownMs ?? REPLY_COOLDOWN_MS;
  const matched = [];

  // Limpeza leve de entradas antigas de cooldown para manter RAM baixa em grupos grandes
  if (_replyCooldown.size > 2000) {
    for (const [k, ts] of _replyCooldown.entries()) {
      if (now - ts >= cooldownMs) _replyCooldown.delete(k);
    }
  }

  for (const item of hitEntries) {
    const itemTokens = collectIdentityTokens([item.id, ...(item.aliases || [])], null);
    if (_tokensOverlap(senderTokens, itemTokens)) continue;

    const cdId = extractDigits(item.id) || item.id;
    const cdKey = `${groupId}:${cdId}`;
    const lastSent = _replyCooldown.get(cdKey) || 0;
    if (!bypassCooldown && now - lastSent < cooldownMs) continue;
    _replyCooldown.set(cdKey, now);

    const liveLast = getGroupLastActivity(
      groupId,
      [item.id, ...(item.aliases || [])],
      null,
      options,
    );
    const effectiveLastTs = Math.max(Number(item.lastMsgTs) || 0, Number(liveLast) || 0) || item.sinceTs;

    matched.push({
      ...item,
      effectiveLastTs,
    });
  }

  return matched;
}

// ═══════════════════════════════════════════════════════════
// EXTRAÇÃO DE MENÇÕES/RESPOSTAS (INCLUI EPHEMERAL / LEGENDAS)
// E ESTATÍSTICAS DO MEMBRO NO GRUPO (MENSAGENS E FIGURINHAS)
// ═══════════════════════════════════════════════════════════

function extractMentionAndQuoteContext(info, fallbackMentioned = [], fallbackQuoted = null) {
  const mentioned = new Set();
  if (Array.isArray(fallbackMentioned)) {
    for (const j of fallbackMentioned) {
      if (j) mentioned.add(String(j));
    }
  }
  let quotedParticipant = fallbackQuoted ? String(fallbackQuoted) : null;

  try {
    const rawMsg = info?.message;
    if (rawMsg && typeof rawMsg === "object") {
      const { unwrapped } = unwrapMessageContainer(rawMsg);
      const container = unwrapped || rawMsg;
      for (const val of Object.values(container)) {
        if (!val || typeof val !== "object") continue;
        const ctx = val.contextInfo;
        if (!ctx || typeof ctx !== "object") continue;
        if (Array.isArray(ctx.mentionedJid)) {
          for (const j of ctx.mentionedJid) {
            if (j) mentioned.add(String(j));
          }
        }
        if (!quotedParticipant && ctx.participant) {
          quotedParticipant = String(ctx.participant);
        }
      }
    }
  } catch { }

  return {
    mentionedJids: Array.from(mentioned),
    quotedParticipant,
  };
}

function getMemberGroupStats(countMessageList, groupId, candidates, groupMembers = null) {
  const empty = { messages: 0, figus: 0, cmdMessages: 0 };
  if (!Array.isArray(countMessageList) || !groupId) return empty;

  const grp = countMessageList.find((g) => g && g.groupId === groupId);
  if (!grp || !Array.isArray(grp.numbers) || grp.numbers.length === 0) return empty;

  const myTokens = collectIdentityTokens(candidates, groupMembers);
  if (myTokens.jids.size === 0 && myTokens.digits.size === 0) return empty;

  let messages = 0;
  let figus = 0;
  let cmdMessages = 0;

  for (const row of grp.numbers) {
    if (!row || !row.id) continue;
    const rowTokens = collectIdentityTokens([row.id]);
    if (_tokensOverlap(myTokens, rowTokens)) {
      messages += Number(row.messages) || 0;
      figus += Number(row.figus) || 0;
      cmdMessages += Number(row.cmd_messages) || 0;
    }
  }

  return { messages, figus, cmdMessages };
}

// ═══════════════════════════════════════════════════════════
// FORMATAÇÃO DAS MENSAGENS (ESTILO `>` CLEAN DO WHATSAPP)
// ═══════════════════════════════════════════════════════════

function _safeMentionTag(mentionTag, entry = null) {
  const raw = typeof mentionTag === "string" ? mentionTag.trim() : "";
  if (raw && raw !== "undefined" && raw !== "@undefined") {
    return raw.startsWith("@") ? raw : `@${raw}`;
  }
  const fallbackDigits = extractDigits(entry?.id);
  if (fallbackDigits) return `@${fallbackDigits}`;
  return entry?.name ? String(entry.name).trim() : "Membro";
}

function buildAusenteActivatedMessage({ mentionTag, entry, stats = null, updated = false, prefix = "!" }) {
  const safeTag = _safeMentionTag(mentionTag, entry);
  const lastFmt = formatDateTimeBR(entry.lastMsgTs || entry.sinceTs);
  const lastLine = lastFmt ? lastFmt.full : "Agora mesmo";
  // Mantém espaço antes e depois do @tag (nunca `*@tag`), garantindo marcação azul clicável no iOS/Android/Web
  const titulo = updated
    ? `🌙 *Ausência atualizada* — ${safeTag}`
    : `🌙 ${safeTag} *está ausente*`;

  const lines = [
    titulo,
    `💬 _${entry.msg}_`,
    ``,
    `> 🕒 Última msg: *${lastLine}*`,
  ];

  if (stats && typeof stats === "object") {
    lines.push(
      `> 💬 Mensagens: *${stats.messages || 0}*  ·  🎭 Figurinhas: *${stats.figus || 0}*`,
    );
  }

  lines.push(`> 💡 Para voltar, use \`${prefix}voltei\` ou \`${prefix}on\``);
  return lines.join("\n");
}

function buildAusenteNoticeMessage({ mentionTag, entry, stats = null, now = Date.now() }) {
  const safeTag = _safeMentionTag(mentionTag, entry);
  const elapsed = entry.sinceTs ? formatDurationShort(now - Number(entry.sinceTs)) : "agora mesmo";
  const lastFmt = formatDateTimeBR(entry.effectiveLastTs || entry.lastMsgTs || entry.sinceTs);
  const lastLine = lastFmt ? lastFmt.full : "Sem registro";

  const lines = [
    `🌙 ${safeTag} *está ausente*`,
    `💬 _${entry.msg}_`,
    ``,
    `> ⏳ Ausente há: *${elapsed}*`,
    `> 🕒 Última msg: *${lastLine}*`,
  ];

  if (stats && typeof stats === "object") {
    lines.push(
      `> 💬 Mensagens: *${stats.messages || 0}*  ·  🎭 Figurinhas: *${stats.figus || 0}*`,
    );
  }

  return lines.join("\n");
}

function buildVolteiMessage({ mentionTag, removed, now = Date.now() }) {
  const safeTag = _safeMentionTag(mentionTag, removed);
  const elapsed = removed?.sinceTs ? formatDurationShort(now - Number(removed.sinceTs)) : null;
  const lines = [
    `🟢 *Bem-vindo(a) de volta,* ${safeTag}!`,
    ``,
    `> ✅ Status: Online no grupo`,
  ];
  if (elapsed) {
    lines.push(`> ⏱️ Tempo ausente: *${elapsed}*`);
  }
  return lines.join("\n");
}

function configureAusente(opts = {}) {
  if (opts.groupsDir) _defaultGroupsDir = opts.groupsDir;
  if (opts.activityFile) {
    _defaultActivityFile = opts.activityFile;
    _activityLoaded = false;
  }
}

function _resetInternalStateForTests() {
  if (_activityFlushTimer) {
    clearTimeout(_activityFlushTimer);
    _activityFlushTimer = null;
  }
  _ausentesCache.clear();
  _ausentesTokenIndex.clear();
  _activityMap.clear();
  _replyCooldown.clear();
  _activityLoaded = false;
  _activityWriting = false;
  _defaultGroupsDir = DEFAULT_GROUPS_DIR;
  _defaultActivityFile = DEFAULT_ACTIVITY_FILE;
}

module.exports = {
  DEFAULT_GROUPS_DIR,
  DEFAULT_ACTIVITY_FILE,
  REPLY_COOLDOWN_MS,
  extractDigits,
  normalizeJid,
  collectIdentityTokens,
  formatDateTimeBR,
  formatDurationShort,
  recordGroupLastActivity,
  getGroupLastActivity,
  loadGroupAusentes,
  saveGroupAusentes,
  setMemberAusente,
  removeMemberAusente,
  findMentionedAusentes,
  extractMentionAndQuoteContext,
  getMemberGroupStats,
  buildAusenteActivatedMessage,
  buildAusenteNoticeMessage,
  buildVolteiMessage,
  configureAusente,
  _flushActivityNow,
  _resetInternalStateForTests,
};
