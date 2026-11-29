"use strict";

const axios = require("axios");
const fs = require("fs");
const path = require("path");

/**
 * Módulo completo do Brasileirão Série A (e Série B) + Sistema de Votação / Bolão
 * de resultados dos próximos jogos da Série A.
 *
 * Fontes de dados (sem necessidade de API key):
 * 1) ESPN Public API (principal — 20 clubes completos, GP/GC/SG, aproveitamento,
 *    últimos 5 jogos, próximos jogos, ao vivo e placares encerrados).
 * 2) TheSportsDB v1 (fallback automático caso a ESPN fique indisponível).
 */

const ESPN_BASE = "https://site.api.espn.com/apis";
const DEFAULT_BADGE_SERIE_A =
  "https://a.espncdn.com/i/leaguelogos/soccer/500/85.png";
const DEFAULT_BADGE_SERIE_B =
  "https://a.espncdn.com/i/leaguelogos/soccer/500/2289.png";

const STANDINGS_TTL_MS = 10 * 60 * 1000; // 10 min
const MATCHES_TTL_MS = 4 * 60 * 1000; // 4 min
const PALPITES_FILE = path.resolve(
  __dirname,
  "..",
  "..",
  "global",
  "brasileirao_palpites.json"
);

const _standingsCache = new Map(); // leagueCode -> { ts, data }
const _matchesCache = new Map(); // leagueCode -> { ts, data }

const HTTP_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
  Accept: "application/json",
};

function normalizeText(str) {
  return String(str || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function formatYmd(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}${m}${d}`;
}

function formatDateTimeBR(isoOrDate) {
  try {
    const dt = isoOrDate instanceof Date ? isoOrDate : new Date(isoOrDate);
    if (Number.isNaN(dt.getTime())) return "Data a definir";
    return dt.toLocaleString("pt-BR", {
      timeZone: "America/Sao_Paulo",
      day: "2-digit",
      month: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "Data a definir";
  }
}

function formatShortDateBR(isoOrDate) {
  try {
    const dt = isoOrDate instanceof Date ? isoOrDate : new Date(isoOrDate);
    if (Number.isNaN(dt.getTime())) return "—";
    return dt.toLocaleString("pt-BR", {
      timeZone: "America/Sao_Paulo",
      weekday: "short",
      day: "2-digit",
      month: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "—";
  }
}

function formatFormEmojis(rawForm) {
  if (!rawForm) return "";
  return String(rawForm)
    .toUpperCase()
    .replace(/[^WDLVEP]/g, "")
    .slice(-5)
    .split("")
    .map((ch) => {
      if (ch === "W" || ch === "V") return "🟢";
      if (ch === "D" && !String(rawForm).toUpperCase().includes("W")) return "🔴";
      if (ch === "D" || ch === "E") return "🟡";
      if (ch === "L" || ch === "P") return "🔴";
      return "⚪";
    })
    .join("");
}

function pickEspnStat(stats, names) {
  if (!Array.isArray(stats)) return null;
  for (const name of names) {
    const found = stats.find((s) => s && (s.name === name || s.type === name || s.abbreviation === name));
    if (found) return found;
  }
  return null;
}

function parseEspnStandings(payload, league = "A") {
  const root =
    payload?.children?.[0]?.standings ||
    payload?.standings ||
    null;
  const entries = Array.isArray(root?.entries) ? root.entries : [];
  if (!entries.length) return null;

  const teams = entries.map((entry, idx) => {
    const stats = Array.isArray(entry.stats) ? entry.stats : [];
    const statNum = (names, fallback = 0) => {
      const s = pickEspnStat(stats, names);
      const v = Number(s?.value ?? s?.displayValue);
      return Number.isFinite(v) ? v : fallback;
    };
    const rank = statNum(["rank"], idx + 1);
    const played = statNum(["gamesPlayed", "GP"], 0);
    const wins = statNum(["wins", "W"], 0);
    const draws = statNum(["ties", "draws", "D"], 0);
    const losses = statNum(["losses", "L"], 0);
    const points = statNum(["points", "P", "PTS"], wins * 3 + draws);
    const goalsFor = statNum(["pointsFor", "F", "GF"], 0);
    const goalsAgainst = statNum(["pointsAgainst", "A", "GA"], 0);
    const goalDiff = statNum(["pointDifferential", "GD"], goalsFor - goalsAgainst);
    const formStat = pickEspnStat(stats, ["form", "lastFive"]);
    const form = formStat?.displayValue || "";
    const winPct = played > 0 ? Math.round((points / (played * 3)) * 100) : 0;

    return {
      rank,
      id: String(entry.team?.id || idx + 1),
      name: entry.team?.displayName || entry.team?.name || `Time ${idx + 1}`,
      shortName: entry.team?.shortDisplayName || entry.team?.name || `Time ${idx + 1}`,
      abbr: entry.team?.abbreviation || "",
      logo: entry.team?.logos?.[0]?.href || "",
      points,
      played,
      wins,
      draws,
      losses,
      goalsFor,
      goalsAgainst,
      goalDiff,
      winPct,
      form,
    };
  });

  teams.sort((a, b) => a.rank - b.rank || b.points - a.points || b.wins - a.wins || b.goalDiff - a.goalDiff);
  teams.forEach((t, i) => {
    if (!t.rank) t.rank = i + 1;
  });

  return {
    league,
    season: String(root?.seasonDisplayName || root?.season || new Date().getFullYear()),
    updatedAt: new Date().toISOString(),
    source: "ESPN",
    leaderLogo: teams[0]?.logo || (league === "B" ? DEFAULT_BADGE_SERIE_B : DEFAULT_BADGE_SERIE_A),
    teams,
  };
}

function parseSportsDbStandings(rows, league = "A", season = "") {
  if (!Array.isArray(rows) || !rows.length) return null;
  const teams = rows.map((t, idx) => {
    const played = Number(t.intPlayed || 0);
    const wins = Number(t.intWin || 0);
    const draws = Number(t.intDraw || 0);
    const losses = Number(t.intLoss || 0);
    const points = Number(t.intPoints || 0);
    const goalsFor = Number(t.intGoalsFor || 0);
    const goalsAgainst = Number(t.intGoalsAgainst || 0);
    const goalDiff = Number(t.intGoalDifference ?? goalsFor - goalsAgainst);
    const winPct = played > 0 ? Math.round((points / (played * 3)) * 100) : 0;
    const rawBadge = t.strBadge ? String(t.strBadge).replace(/\/(tiny|small|medium)$/i, "") : "";

    return {
      rank: Number(t.intRank || idx + 1),
      id: String(t.idTeam || idx + 1),
      name: t.strTeam || `Time ${idx + 1}`,
      shortName: t.strTeam || `Time ${idx + 1}`,
      abbr: "",
      logo: rawBadge,
      points,
      played,
      wins,
      draws,
      losses,
      goalsFor,
      goalsAgainst,
      goalDiff,
      winPct,
      form: String(t.strForm || ""),
    };
  });

  teams.sort((a, b) => a.rank - b.rank);
  return {
    league,
    season: String(rows[0]?.strSeason || season || new Date().getFullYear()),
    updatedAt: rows[0]?.dateUpdated || new Date().toISOString(),
    source: "TheSportsDB",
    leaderLogo: teams[0]?.logo || (league === "B" ? DEFAULT_BADGE_SERIE_B : DEFAULT_BADGE_SERIE_A),
    teams,
  };
}

/**
 * Busca a classificação completa do Brasileirão Série A ("A") ou Série B ("B").
 * Usa ESPN como fonte principal (20 times completos) e TheSportsDB como fallback.
 */
async function fetchBrasileiraoStandings(league = "A", options = {}) {
  const code = String(league || "A").toUpperCase() === "B" ? "B" : "A";
  const http = options.httpClient || axios;
  const force = Boolean(options.force);
  const now = Date.now();

  const cached = _standingsCache.get(code);
  if (!force && cached && now - cached.ts < STANDINGS_TTL_MS) {
    return cached.data;
  }

  const espnSlug = code === "B" ? "bra.2" : "bra.1";
  const anoAtual = new Date().getFullYear();

  // 1) ESPN Public API (temporada atual, depois temporada anterior se ainda não iniciou)
  for (const seasonParam of ["", `?season=${anoAtual}`, `?season=${anoAtual - 1}`]) {
    try {
      const url = `${ESPN_BASE}/v2/sports/soccer/${espnSlug}/standings${seasonParam}`;
      const res = await http.get(url, { timeout: 12000, headers: HTTP_HEADERS });
      const parsed = parseEspnStandings(res.data, code);
      if (parsed && parsed.teams.length >= 10) {
        _standingsCache.set(code, { ts: now, data: parsed });
        return parsed;
      }
    } catch {
      // tenta próximo endpoint
    }
  }

  // 2) Fallback: TheSportsDB
  const tsdbId = code === "B" ? "4404" : "4351";
  for (const ano of [anoAtual, anoAtual - 1]) {
    try {
      const url = `https://www.thesportsdb.com/api/v1/json/3/lookuptable.php?l=${tsdbId}&s=${ano}`;
      const res = await http.get(url, { timeout: 12000, headers: HTTP_HEADERS });
      const parsed = parseSportsDbStandings(res.data?.table, code, ano);
      if (parsed && parsed.teams.length > 0) {
        _standingsCache.set(code, { ts: now, data: parsed });
        return parsed;
      }
    } catch {
      // continua fallback
    }
  }

  // 3) Se houver cache antigo em memória, retorna em vez de falhar
  if (cached?.data) return cached.data;

  return null;
}

function parseEspnEvents(events) {
  if (!Array.isArray(events)) return [];
  const parsed = [];

  for (const ev of events) {
    const comp = ev?.competitions?.[0];
    const competitors = Array.isArray(comp?.competitors) ? comp.competitors : [];
    const home = competitors.find((c) => c.homeAway === "home") || competitors[0];
    const away = competitors.find((c) => c.homeAway === "away") || competitors[1];
    if (!home || !away) continue;

    const statusType = ev?.status?.type || comp?.status?.type || {};
    const state = String(statusType.state || "pre").toLowerCase(); // pre | in | post
    const homeScore = home.score !== undefined && home.score !== "" ? Number(home.score) : null;
    const awayScore = away.score !== undefined && away.score !== "" ? Number(away.score) : null;

    let winnerSide = null;
    if (state === "post" && Number.isFinite(homeScore) && Number.isFinite(awayScore)) {
      if (homeScore > awayScore) winnerSide = "home";
      else if (awayScore > homeScore) winnerSide = "away";
      else winnerSide = "draw";
    }

    parsed.push({
      id: String(ev.id),
      date: ev.date || comp?.date || "",
      timestamp: Date.parse(ev.date || comp?.date || "") || 0,
      state, // "pre" | "in" | "post"
      statusDetail: statusType.shortDetail || statusType.description || "",
      clock: ev?.status?.displayClock || comp?.status?.displayClock || "",
      venue: comp?.venue?.fullName || "",
      home: {
        id: String(home.team?.id || ""),
        name: home.team?.displayName || home.team?.name || "Mandante",
        shortName: home.team?.shortDisplayName || home.team?.name || "Mandante",
        abbr: home.team?.abbreviation || "",
        score: Number.isFinite(homeScore) ? homeScore : null,
      },
      away: {
        id: String(away.team?.id || ""),
        name: away.team?.displayName || away.team?.name || "Visitante",
        shortName: away.team?.shortDisplayName || away.team?.name || "Visitante",
        abbr: away.team?.abbreviation || "",
        score: Number.isFinite(awayScore) ? awayScore : null,
      },
      winnerSide,
    });
  }

  parsed.sort((a, b) => a.timestamp - b.timestamp);
  return parsed;
}

/**
 * Busca jogos recentes, ao vivo e próximos (janela -3d a +14d) do Brasileirão Série A.
 */
async function fetchSerieAMatches(options = {}) {
  const http = options.httpClient || axios;
  const force = Boolean(options.force);
  const now = Date.now();
  const cached = _matchesCache.get("A");
  if (!force && cached && now - cached.ts < MATCHES_TTL_MS) {
    return cached.data;
  }

  const start = new Date(now - 3 * 24 * 60 * 60 * 1000);
  const end = new Date(now + 14 * 24 * 60 * 60 * 1000);
  const dateRange = `${formatYmd(start)}-${formatYmd(end)}`;

  let allMatches = [];

  // 1) ESPN Scoreboard (range -3d a +14d)
  try {
    const url = `${ESPN_BASE}/site/v2/sports/soccer/bra.1/scoreboard?dates=${dateRange}&limit=50`;
    const res = await http.get(url, { timeout: 12000, headers: HTTP_HEADERS });
    allMatches = parseEspnEvents(res.data?.events || []);
  } catch {
    // tenta fallback
  }

  // Se range não trouxe próximos jogos (ex.: pausa de Data FIFA), amplia para +30 dias
  if (!allMatches.some((m) => m.state === "pre" || m.state === "in")) {
    try {
      const end30 = new Date(now + 30 * 24 * 60 * 60 * 1000);
      const url30 = `${ESPN_BASE}/site/v2/sports/soccer/bra.1/scoreboard?dates=${formatYmd(start)}-${formatYmd(end30)}&limit=50`;
      const res30 = await http.get(url30, { timeout: 12000, headers: HTTP_HEADERS });
      const more = parseEspnEvents(res30.data?.events || []);
      if (more.length > allMatches.length) allMatches = more;
    } catch {
      // ignora
    }
  }

  // 2) Fallback: TheSportsDB (próximos + passados)
  if (!allMatches.length) {
    try {
      const [nextRes, pastRes] = await Promise.all([
        http.get("https://www.thesportsdb.com/api/v1/json/3/eventsnextleague.php?id=4351", { timeout: 10000 }).catch(() => null),
        http.get("https://www.thesportsdb.com/api/v1/json/3/eventspastleague.php?id=4351", { timeout: 10000 }).catch(() => null),
      ]);
      const rawEvents = [
        ...(Array.isArray(pastRes?.data?.events) ? pastRes.data.events : []),
        ...(Array.isArray(nextRes?.data?.events) ? nextRes.data.events : []),
      ];
      allMatches = rawEvents.map((ev) => {
        const iso = ev.strTimestamp || `${ev.dateEvent || ""}T${ev.strTime || "00:00:00"}Z`;
        const hs = ev.intHomeScore !== null && ev.intHomeScore !== undefined && ev.intHomeScore !== "" ? Number(ev.intHomeScore) : null;
        const as = ev.intAwayScore !== null && ev.intAwayScore !== undefined && ev.intAwayScore !== "" ? Number(ev.intAwayScore) : null;
        const finished = Number.isFinite(hs) && Number.isFinite(as);
        return {
          id: String(ev.idEvent),
          date: iso,
          timestamp: Date.parse(iso) || 0,
          state: finished ? "post" : "pre",
          statusDetail: finished ? "Encerrado" : "",
          clock: "",
          venue: ev.strVenue || "",
          home: { id: String(ev.idHomeTeam || ""), name: ev.strHomeTeam || "Mandante", shortName: ev.strHomeTeam || "Mandante", abbr: "", score: hs },
          away: { id: String(ev.idAwayTeam || ""), name: ev.strAwayTeam || "Visitante", shortName: ev.strAwayTeam || "Visitante", abbr: "", score: as },
          winnerSide: finished ? (hs > as ? "home" : as > hs ? "away" : "draw") : null,
        };
      });
      allMatches.sort((a, b) => a.timestamp - b.timestamp);
    } catch {
      // ignora
    }
  }

  if (!allMatches.length && cached?.data) {
    return cached.data;
  }

  const data = {
    updatedAt: new Date().toISOString(),
    live: allMatches.filter((m) => m.state === "in"),
    upcoming: allMatches.filter((m) => m.state === "pre"),
    finished: allMatches.filter((m) => m.state === "post"),
    all: allMatches,
  };

  _matchesCache.set("A", { ts: now, data });
  return data;
}

// ═══════════════════════════════════════════════════════════
// FORMATAÇÃO DA TABELA COMPLETA (SÉRIE A e SÉRIE B)
// ═══════════════════════════════════════════════════════════

function formatStandingsMessage(standings, { prefix = "!", botName = "Aleatory-Bot", upcomingMatches = [] } = {}) {
  const isSerieB = standings.league === "B";
  const titulo = isSerieB ? "BRASILEIRÃO SÉRIE B" : "BRASILEIRÃO SÉRIE A";
  const teams = standings.teams.slice(0, 20);

  const getZoneEmoji = (pos) => {
    if (isSerieB) {
      if (pos <= 4) return "🟢";
      if (pos >= 17) return "🔴";
      return "⚪";
    }
    if (pos <= 4) return "🟢";
    if (pos <= 6) return "🔵";
    if (pos <= 12) return "🟡";
    if (pos >= 17) return "🔴";
    return "⚪";
  };

  let txt = `⚽🏆 *${titulo} ${standings.season}* 🏆⚽\n`;
  txt += `> 📊 Classificação Completa · _Fonte: ${standings.source}_\n\n`;

  for (let i = 0; i < teams.length; i++) {
    const t = teams[i];
    const pos = t.rank || i + 1;
    const posStr = String(pos).padStart(2, "0");
    const sg = t.goalDiff >= 0 ? `+${t.goalDiff}` : `${t.goalDiff}`;
    const medal = pos === 1 ? " 👑" : pos === 2 ? " 🥈" : pos === 3 ? " 🥉" : "";
    const formStr = t.form ? ` · ${formatFormEmojis(t.form)}` : "";

    txt += `${getZoneEmoji(pos)} *${posStr}°* *${t.shortName || t.name}*${medal}\n`;
    txt += `   *${t.points}pts* (${t.winPct}%) │ ${t.played}J ${t.wins}V ${t.draws}E ${t.losses}D │ ${t.goalsFor}:${t.goalsAgainst} (${sg})${formStr}\n`;

    if (isSerieB) {
      if (pos === 4) txt += `   ── ⬆️ *G4 Acesso Série A* ──\n`;
      else if (pos === 16) txt += `   ── ⚠️ *Z4 Rebaixamento* ──\n`;
    } else {
      if (pos === 4) txt += `   ── 🏆 *G4 Libertadores* ──\n`;
      else if (pos === 6) txt += `   ── 🏅 *Pré-Libertadores* ──\n`;
      else if (pos === 12) txt += `   ── 🟡 *Sul-Americana* ──\n`;
      else if (pos === 16) txt += `   ── ⚠️ *Z4 Rebaixamento* ──\n`;
    }
  }

  // Estatísticas extras da competição
  if (teams.length >= 2) {
    const bestAttack = [...teams].sort((a, b) => b.goalsFor - a.goalsFor)[0];
    const bestDefense = [...teams].filter((t) => t.played > 0).sort((a, b) => a.goalsAgainst - b.goalsAgainst)[0];
    const diffTop = teams[0].points - teams[1].points;

    txt += `\n📌 *Destaques*\n`;
    txt += `> 👑 Líder: *${teams[0].shortName}* (${diffTop === 0 ? "empatado em pts" : `+${diffTop} pts de vantagem`})\n`;
    if (bestAttack) txt += `> ⚽ Melhor ataque: *${bestAttack.shortName}* (${bestAttack.goalsFor} gols)\n`;
    if (bestDefense) txt += `> 🛡️ Melhor defesa: *${bestDefense.shortName}* (${bestDefense.goalsAgainst} sofridos)\n`;
  }

  // Prévia dos próximos jogos da Série A + convite pro bolão/votação
  if (!isSerieB && Array.isArray(upcomingMatches) && upcomingMatches.length > 0) {
    txt += `\n🗓️ *Próximos Jogos (Série A)*\n`;
    for (let i = 0; i < Math.min(3, upcomingMatches.length); i++) {
      const m = upcomingMatches[i];
      txt += `> *#${i + 1}* ${m.home.shortName} × ${m.away.shortName} _(${formatShortDateBR(m.date)})_\n`;
    }
    txt += `\n🗳️ *Votação de Resultados:*\n`;
    txt += `> • \`${prefix}jogosa\` — ver todos os jogos\n`;
    txt += `> • \`${prefix}palpite 1 casa|empate|fora\` _(ou placar ex: \`2x1\`)_\n`;
    txt += `> • \`${prefix}palpites\` · \`${prefix}bolao\` _(ranking)_\n`;
  }

  txt += `\n${isSerieB ? "🟢 Acesso  🔴 Z4" : "🟢 G4  🔵 Pré-Lib  🟡 Sula  🔴 Z4"}\n`;
  txt += `🕐 ${formatDateTimeBR(standings.updatedAt)} │ *${botName}*`;

  return txt;
}

// ═══════════════════════════════════════════════════════════
// SISTEMA DE VOTAÇÃO / BOLÃO DE PRÓXIMOS JOGOS (POR GRUPO)
// ═══════════════════════════════════════════════════════════

function loadPalpitesDb(filePath = PALPITES_FILE) {
  try {
    if (!fs.existsSync(filePath)) return { groups: {} };
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (raw && typeof raw === "object" && raw.groups && typeof raw.groups === "object") {
      return raw;
    }
    return { groups: {} };
  } catch {
    return { groups: {} };
  }
}

function savePalpitesDb(db, filePath = PALPITES_FILE) {
  try {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(db, null, 2), "utf8");
  } catch { }
}

function getOrCreateGroupDb(db, groupId) {
  if (!db.groups[groupId]) {
    db.groups[groupId] = {
      matches: {}, // matchId -> { home, away, date, votes: { userId: { choice, score, name, ts } }, scored: false, finalScore }
      ranking: {}, // userId -> { name, points, exactHits, resultHits, total }
    };
  }
  return db.groups[groupId];
}

function parseVoteChoice(rawChoice, match) {
  const raw = String(rawChoice || "").trim();
  if (!raw) return null;

  // Placar exato: "2x1", "2-1", "2:1", "0 x 0"
  const scoreMatch = raw.match(/^(\d{1,2})\s*[xX:\-]\s*(\d{1,2})$/);
  if (scoreMatch) {
    const h = Number(scoreMatch[1]);
    const a = Number(scoreMatch[2]);
    if (h >= 0 && h <= 20 && a >= 0 && a <= 20) {
      const choice = h > a ? "home" : a > h ? "away" : "draw";
      return { choice, score: `${h}x${a}` };
    }
  }

  const norm = normalizeText(raw);
  if (["casa", "1", "mandante", "home", "c"].includes(norm)) {
    return { choice: "home", score: null };
  }
  if (["empate", "x", "e", "draw", "emp", "0"].includes(norm)) {
    return { choice: "draw", score: null };
  }
  if (["fora", "2", "visitante", "away", "f"].includes(norm)) {
    return { choice: "away", score: null };
  }

  // Permitir votar digitando o nome ou sigla do time!
  if (match) {
    const homeTerms = [match.home?.name, match.home?.shortName, match.home?.abbr].map(normalizeText).filter(Boolean);
    const awayTerms = [match.away?.name, match.away?.shortName, match.away?.abbr].map(normalizeText).filter(Boolean);
    const matchesHome = norm.length >= 3 && homeTerms.some((t) => t === norm || t.includes(norm) || norm.includes(t));
    const matchesAway = norm.length >= 3 && awayTerms.some((t) => t === norm || t.includes(norm) || norm.includes(t));
    if (matchesHome && !matchesAway) return { choice: "home", score: null };
    if (matchesAway && !matchesHome) return { choice: "away", score: null };
  }

  return null;
}

function summarizeMatchVotes(matchRecord) {
  const votes = Object.values(matchRecord?.votes || {});
  const total = votes.length;
  let home = 0;
  let draw = 0;
  let away = 0;
  for (const v of votes) {
    if (v.choice === "home") home++;
    else if (v.choice === "draw") draw++;
    else if (v.choice === "away") away++;
  }
  const pct = (n) => (total > 0 ? Math.round((n / total) * 100) : 0);
  return { total, home, draw, away, homePct: pct(home), drawPct: pct(draw), awayPct: pct(away) };
}

function buildVoteBar(pctVal) {
  const filled = Math.round((Math.max(0, Math.min(100, pctVal)) / 100) * 8);
  return "█".repeat(filled) + "░".repeat(8 - filled);
}

/**
 * Registra ou atualiza o voto de um membro para um próximo jogo da Série A.
 */
function registerMatchVote({ groupId, userId, userName, match, rawChoice, dbPath = PALPITES_FILE }) {
  if (!match) return { ok: false, error: "Jogo não encontrado." };
  if (match.state !== "pre") {
    return { ok: false, error: "A votação para este jogo já foi encerrada (partida em andamento ou finalizada)." };
  }

  const parsed = parseVoteChoice(rawChoice, match);
  if (!parsed) {
    return {
      ok: false,
      error: `Opção inválida! Use *casa*, *empate*, *fora*, o nome do time ou um placar (ex.: *2x1*).`,
    };
  }

  const db = loadPalpitesDb(dbPath);
  const gp = getOrCreateGroupDb(db, groupId);

  if (!gp.matches[match.id]) {
    gp.matches[match.id] = {
      id: match.id,
      home: match.home.shortName || match.home.name,
      away: match.away.shortName || match.away.name,
      date: match.date,
      votes: {},
      scored: false,
      finalScore: null,
      winnerSide: null,
    };
  }

  const rec = gp.matches[match.id];
  const hadVote = Boolean(rec.votes[userId]);
  rec.votes[userId] = {
    choice: parsed.choice,
    score: parsed.score,
    name: String(userName || userId.split("@")[0]),
    ts: Date.now(),
  };

  savePalpitesDb(db, dbPath);
  const summary = summarizeMatchVotes(rec);

  return {
    ok: true,
    updated: hadVote,
    choice: parsed.choice,
    score: parsed.score,
    match: rec,
    summary,
  };
}

/**
 * Apura automaticamente os jogos encerrados do grupo e atualiza o ranking do bolão.
 * - Acertou resultado (casa/empate/fora): +3 pts
 * - Cravou placar exato: +5 pts (em vez de 3)
 */
function settleGroupMatches({ groupId, finishedMatches = [], dbPath = PALPITES_FILE }) {
  const db = loadPalpitesDb(dbPath);
  const gp = getOrCreateGroupDb(db, groupId);
  const finishedMap = new Map(finishedMatches.map((m) => [String(m.id), m]));

  const settledNow = [];

  for (const [matchId, rec] of Object.entries(gp.matches)) {
    if (rec.scored) continue;
    const fin = finishedMap.get(String(matchId));
    if (!fin || fin.state !== "post" || !fin.winnerSide) continue;

    const finalScore =
      fin.home.score !== null && fin.away.score !== null
        ? `${fin.home.score}x${fin.away.score}`
        : null;

    rec.scored = true;
    rec.finalScore = finalScore;
    rec.winnerSide = fin.winnerSide;

    const winners = [];
    for (const [uid, vote] of Object.entries(rec.votes || {})) {
      if (!gp.ranking[uid]) {
        gp.ranking[uid] = { name: vote.name || uid.split("@")[0], points: 0, exactHits: 0, resultHits: 0, total: 0 };
      }
      const r = gp.ranking[uid];
      r.name = vote.name || r.name;
      r.total += 1;

      const exactHit = Boolean(finalScore && vote.score && vote.score === finalScore);
      const resultHit = vote.choice === fin.winnerSide;

      if (exactHit) {
        r.points += 5;
        r.exactHits += 1;
        r.resultHits += 1;
        winners.push({ userId: uid, name: r.name, points: 5, exact: true });
      } else if (resultHit) {
        r.points += 3;
        r.resultHits += 1;
        winners.push({ userId: uid, name: r.name, points: 3, exact: false });
      }
    }

    settledNow.push({
      id: matchId,
      home: rec.home,
      away: rec.away,
      finalScore: finalScore || "—",
      winners,
    });
  }

  if (settledNow.length > 0) {
    savePalpitesDb(db, dbPath);
  }

  const ranking = Object.entries(gp.ranking)
    .map(([userId, data]) => ({ userId, ...data }))
    .sort((a, b) => b.points - a.points || b.exactHits - a.exactHits || b.resultHits - a.resultHits);

  return { settledNow, ranking };
}

function formatUpcomingMatchesMessage(matchesData, groupId, { prefix = "!", dbPath = PALPITES_FILE } = {}) {
  const db = loadPalpitesDb(dbPath);
  const gp = db.groups[groupId] || { matches: {} };

  let txt = `⚽🗓️ *BRASILEIRÃO SÉRIE A — JOGOS & VOTAÇÃO*\n\n`;

  if (matchesData.live.length > 0) {
    txt += `🔴 *AO VIVO AGORA*\n`;
    for (const m of matchesData.live.slice(0, 5)) {
      const placar = `${m.home.score ?? 0} × ${m.away.score ?? 0}`;
      txt += `> • *${m.home.shortName}* ${placar} *${m.away.shortName}* _(${m.clock || m.statusDetail || "Ao vivo"})_\n`;
    }
    txt += `\n`;
  }

  const upcoming = matchesData.upcoming.slice(0, 10);
  if (!upcoming.length) {
    txt += `> ℹ️ Nenhum próximo jogo agendado encontrado nos próximos dias.\n`;
    return txt;
  }

  txt += `📅 *PRÓXIMOS JOGOS (abertos para voto)*\n\n`;
  for (let i = 0; i < upcoming.length; i++) {
    const m = upcoming[i];
    const rec = gp.matches[m.id];
    const sum = summarizeMatchVotes(rec);
    txt += `*#${i + 1}* 🏟️ *${m.home.shortName}* × *${m.away.shortName}*\n`;
    txt += `> 🗓️ ${formatShortDateBR(m.date)}${m.venue ? ` · ${m.venue}` : ""}\n`;
    if (sum.total > 0) {
      txt += `> 🗳️ ${sum.total} voto(s): 🏠 ${sum.homePct}% · 🤝 ${sum.drawPct}% · ✈️ ${sum.awayPct}%\n`;
    } else {
      txt += `> 🗳️ Sem votos ainda\n`;
    }
  }

  txt += `\n💡 *Como votar:*\n`;
  txt += `> • \`${prefix}palpite 1 casa\` _(ou \`empate\` / \`fora\` / nome do time)_\n`;
  txt += `> • \`${prefix}palpite 1 2x1\` _(vota + palpita placar exato = +5 pts!)_\n`;
  txt += `> • \`${prefix}palpite enquete 1\` _(cria enquete nativa no grupo)_\n`;
  txt += `> • \`${prefix}palpites\` _(parcial)_ · \`${prefix}bolao\` _(ranking)_`;
  return txt;
}

function formatGroupVotesMessage(matchesData, groupId, { prefix = "!", dbPath = PALPITES_FILE } = {}) {
  const db = loadPalpitesDb(dbPath);
  const gp = db.groups[groupId] || { matches: {} };
  const upcoming = matchesData.upcoming.slice(0, 10);

  let txt = `🗳️📊 *PARCIAL DE VOTOS — SÉRIE A*\n\n`;
  let shown = 0;

  for (let i = 0; i < upcoming.length; i++) {
    const m = upcoming[i];
    const rec = gp.matches[m.id];
    const sum = summarizeMatchVotes(rec);
    if (sum.total === 0) continue;
    shown++;

    txt += `*#${i + 1}* *${m.home.shortName}* × *${m.away.shortName}* _(${sum.total} voto${sum.total > 1 ? "s" : ""})_\n`;
    txt += `> 🏠 ${m.home.shortName}: ${buildVoteBar(sum.homePct)} *${sum.homePct}%* (${sum.home})\n`;
    txt += `> 🤝 Empate: ${buildVoteBar(sum.drawPct)} *${sum.drawPct}%* (${sum.draw})\n`;
    txt += `> ✈️ ${m.away.shortName}: ${buildVoteBar(sum.awayPct)} *${sum.awayPct}%* (${sum.away})\n\n`;
  }

  if (shown === 0) {
    txt += `> ℹ️ Ninguém votou nos próximos jogos ainda.\n`;
    txt += `> 💡 Use \`${prefix}jogosa\` para ver os jogos e \`${prefix}palpite 1 casa|empate|fora\` para votar!`;
  } else {
    txt += `> 💡 Vote com \`${prefix}palpite <nº> casa|empate|fora\` ou placar (\`2x1\`)`;
  }

  return txt;
}

function formatBolaoRankingMessage(settledResult, { prefix = "!" } = {}) {
  const { settledNow, ranking } = settledResult;
  let txt = `🏆⚽ *BOLÃO BRASILEIRÃO SÉRIE A*\n\n`;

  if (settledNow.length > 0) {
    txt += `✅ *Jogos apurados agora:*\n`;
    for (const s of settledNow.slice(0, 5)) {
      txt += `> • *${s.home} ${s.finalScore} ${s.away}* — ${s.winners.length} acerto(s)\n`;
    }
    txt += `\n`;
  }

  if (!ranking.length) {
    txt += `> 📊 Ainda não há pontuação apurada neste grupo.\n`;
    txt += `> 💡 Vote nos próximos jogos com \`${prefix}jogosa\` e \`${prefix}palpite\`!`;
    return txt;
  }

  txt += `📊 *Ranking do Grupo* _(Resultado: +3pts · Placar exato: +5pts)_\n\n`;
  const medals = ["🥇", "🥈", "🥉"];
  for (let i = 0; i < Math.min(15, ranking.length); i++) {
    const r = ranking[i];
    const badge = medals[i] || `*${i + 1}°*`;
    txt += `> ${badge} *${r.name}* — *${r.points} pts* _(${r.resultHits} acertos · ${r.exactHits} cravados)_\n`;
  }

  return txt;
}

function buildPollPayloadForMatch(match) {
  const home = match.home.shortName || match.home.name;
  const away = match.away.shortName || match.away.name;
  return {
    poll: {
      name: `⚽ Quem vence? ${home} × ${away} (${formatShortDateBR(match.date)})`,
      values: [`🏠 Vitória ${home}`, "🤝 Empate", `✈️ Vitória ${away}`],
      selectableCount: 1,
    },
  };
}

function clearBrasileiraoCaches() {
  _standingsCache.clear();
  _matchesCache.clear();
}

module.exports = {
  fetchBrasileiraoStandings,
  fetchSerieAMatches,
  formatStandingsMessage,
  formatUpcomingMatchesMessage,
  formatGroupVotesMessage,
  formatBolaoRankingMessage,
  parseVoteChoice,
  registerMatchVote,
  settleGroupMatches,
  buildPollPayloadForMatch,
  clearBrasileiraoCaches,
  DEFAULT_BADGE_SERIE_A,
  DEFAULT_BADGE_SERIE_B,
};
