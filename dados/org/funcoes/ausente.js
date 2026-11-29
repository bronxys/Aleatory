const fs = require("fs");
const path = require("path");
const moment = require("moment-timezone");

const DEFAULT_GROUPS_DIR = path.resolve(process.cwd(), "dados", "grupos");
const DEFAULT_ACTIVITY_FILE = path.resolve(
  process.cwd(),
  "dados",
  "org",
  "json",
  "ultima_atividade.json",
);
const TIMEZONE = "America/Sao_Paulo";
const REPLY_COOLDOWN_MS = 12000; // Evita flood se vários responderem o ausente no mesmo segundo
const ACTIVITY_FLUSH_MS = 30000;

// Caches em memória para acesso O(1) sem leitura de disco a cada mensagem
const _ausentesCache = new Map(); // cacheKey -> Array<AusenteEntry>
const _activityMap = new Map(); // groupId -> Map<token, { ts, jid }>
const _replyCooldown = new Map(); // `${groupId}:${entryId}` -> lastReplyTs

let _activityLoaded = false;
let _activityFlushTimer = null;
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
    for (const [groupId, members] of Object.entries(parsed)) {
      if (!members || typeof members !== "object") continue;
      const gMap = new Map();
      for (const [tok, rec] of Object.entries(members)) {
        if (rec && Number.isFinite(Number(rec.ts))) {
          gMap.set(tok, { ts: Number(rec.ts), jid: rec.jid || tok });
        }
      }
      if (gMap.size > 0) _activityMap.set(groupId, gMap);
    }
  } catch { }
}

function _flushActivityNow(activityFile = _defaultActivityFile) {
  if (_activityFlushTimer) {
    clearTimeout(_activityFlushTimer);
    _activityFlushTimer = null;
  }
  try {
    const obj = {};
    for (const [groupId, gMap] of _activityMap.entries()) {
      const inner = {};
      for (const [tok, rec] of gMap.entries()) {
        inner[tok] = rec;
      }
      obj[groupId] = inner;
    }
    fs.mkdirSync(path.dirname(activityFile), { recursive: true });
    const tmp = `${activityFile}.${process.pid}.${Date.now()}.tmp`;
    const payload = JSON.stringify(obj, null, 2) + "\n";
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

function _scheduleActivityFlush(activityFile = _defaultActivityFile) {
  if (_activityFlushTimer) return;
  _activityFlushTimer = setTimeout(() => {
    _activityFlushTimer = null;
    _flushActivityNow(activityFile);
  }, ACTIVITY_FLUSH_MS);
  if (typeof _activityFlushTimer.unref === "function") _activityFlushTimer.unref();
}

function recordGroupLastActivity(groupId, candidates, groupMembers = null, options = {}) {
  if (!groupId || !String(groupId).endsWith("@g.us")) return;
  const activityFile = options.activityFile || _defaultActivityFile;
  _ensureActivityLoaded(activityFile);

  const { jids, digits } = collectIdentityTokens(candidates, groupMembers);
  if (jids.size === 0 && digits.size === 0) return;

  const ts = Number(options.ts) || Date.now();
  const primaryJid = Array.from(jids)[0] || "";
  let gMap = _activityMap.get(groupId);
  if (!gMap) {
    gMap = new Map();
    _activityMap.set(groupId, gMap);
  }

  for (const j of jids) gMap.set(j, { ts, jid: primaryJid });
  for (const d of digits) gMap.set(d, { ts, jid: primaryJid });

  // Limite seguro por grupo para evitar crescimento infinito
  if (gMap.size > 2000) {
    const oldestKey = gMap.keys().next().value;
    if (oldestKey !== undefined) gMap.delete(oldestKey);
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

  for (const j of jids) {
    const rec = gMap.get(j);
    if (rec && rec.ts > bestTs) bestTs = rec.ts;
  }
  for (const d of digits) {
    const rec = gMap.get(d);
    if (rec && rec.ts > bestTs) bestTs = rec.ts;
  }

  return bestTs > 0 ? bestTs : null;
}

// ═══════════════════════════════════════════════════════════
// PERSISTÊNCIA DE AUSENTES POR GRUPO (COMPATÍVEL COM dataGp[0].ausentes)
// ═══════════════════════════════════════════════════════════

function _getGroupFilePath(groupId, groupsDir = _defaultGroupsDir) {
  return path.join(groupsDir, `${groupId}.json`);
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
  return list;
}

function saveGroupAusentes(groupId, ausentesList, options = {}) {
  const groupsDir = options.groupsDir || _defaultGroupsDir;
  const dataGpRef = options.dataGpRef || null;
  const cacheKey = `${groupsDir}::${groupId}`;
  const cleanList = Array.isArray(ausentesList) ? ausentesList : [];

  _ausentesCache.set(cacheKey, cleanList);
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

  const senderTokens = collectIdentityTokens(senderCandidates, groupMembers);
  const targetTokens = collectIdentityTokens(targetCandidates, groupMembers);
  const now = Number(options.now) || Date.now();
  const cooldownMs = options.cooldownMs ?? REPLY_COOLDOWN_MS;

  const matched = [];
  for (const item of list) {
    if (!item || !item.id) continue;
    const itemTokens = collectIdentityTokens([item.id, ...(item.aliases || [])], groupMembers);
    if (!_tokensOverlap(targetTokens, itemTokens)) continue;
    // Não dispara se a própria pessoa ausente mencionou a si mesma ou respondeu própria msg
    if (_tokensOverlap(senderTokens, itemTokens)) continue;

    const cdKey = `${groupId}:${item.id}`;
    const lastSent = _replyCooldown.get(cdKey) || 0;
    if (!bypassCooldown && now - lastSent < cooldownMs) continue;
    _replyCooldown.set(cdKey, now);

    // Atualiza lastMsgTs caso haja atividade mais recente registrada
    const liveLast = getGroupLastActivity(
      groupId,
      [item.id, ...(item.aliases || [])],
      groupMembers,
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
// FORMATAÇÃO DAS MENSAGENS (COM MENUZINHO EM FORMATO `>`)
// ═══════════════════════════════════════════════════════════

function buildAusenteActivatedMessage({ mentionTag, entry, updated = false, prefix = "!" }) {
  const lastFmt = formatDateTimeBR(entry.lastMsgTs || entry.sinceTs);
  const lastLine = lastFmt ? `${lastFmt.full}` : "Agora mesmo";
  const titulo = updated
    ? `🌙 *Ausência atualizada* — ${mentionTag}`
    : `🌙 *${mentionTag} está ausente*`;

  return [
    titulo,
    `💬 _${entry.msg}_`,
    ``,
    `> 👤 Status: Ausente`,
    `> 🕒 Última msg no grupo: ${lastLine}`,
    `> 💡 Para voltar, use \`${prefix}voltei\` ou \`${prefix}on\``,
  ].join("\n");
}

function buildAusenteNoticeMessage({ mentionTag, entry, now = Date.now() }) {
  const elapsed = entry.sinceTs ? formatDurationShort(now - Number(entry.sinceTs)) : "recentemente";
  const lastFmt = formatDateTimeBR(entry.effectiveLastTs || entry.lastMsgTs || entry.sinceTs);
  const lastLine = lastFmt ? lastFmt.full : "Sem registro anterior";

  return [
    `🌙 *${mentionTag} está ausente no momento*`,
    `💬 _${entry.msg}_`,
    ``,
    `> ⏳ Ausente há: ${elapsed}`,
    `> 🕒 Última msg no grupo: ${lastLine}`,
    `> 📌 Assim que voltar, responderá você.`,
  ].join("\n");
}

function buildVolteiMessage({ mentionTag, removed, now = Date.now() }) {
  const elapsed = removed?.sinceTs ? formatDurationShort(now - Number(removed.sinceTs)) : null;
  const lines = [
    `🟢 *Bem-vindo(a) de volta, ${mentionTag}!*`,
    ``,
    `> ✅ Status: Online no grupo`,
  ];
  if (elapsed) {
    lines.push(`> ⏱️ Tempo ausente: ${elapsed}`);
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
  _activityMap.clear();
  _replyCooldown.clear();
  _activityLoaded = false;
  _defaultGroupsDir = DEFAULT_GROUPS_DIR;
  _defaultActivityFile = DEFAULT_ACTIVITY_FILE;
}

module.exports = {
  DEFAULT_GROUPS_DIR,
  DEFAULT_ACTIVITY_FILE,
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
  buildAusenteActivatedMessage,
  buildAusenteNoticeMessage,
  buildVolteiMessage,
  configureAusente,
  _flushActivityNow,
  _resetInternalStateForTests,
};
