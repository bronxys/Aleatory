"use strict";

const axios = require("axios");
const { unwrapMessageContainer } = require("./wa_adapter.js");

/**
 * Módulo conversacional da IA Aleatory:
 * - Desembrulha mensagens temporárias (ephemeralMessage / viewOnce / editedMessage)
 * - Detecta marcação direta @dobot (tanto por número quanto por @lid)
 * - Detecta resposta a mensagens do bot (mesmo em grupos temporários)
 * - Cadeia de fallback multi-IA (Gemini -> Pollinations POST -> Pollinations GET -> Bronxys GPT -> Fallback local inteligente)
 * - Gera perguntas aleatórias puxadas da IA para puxar papo quando alguém marca @dobot
 */

const RANDOM_QUESTION_THEMES = [
  "superpoderes e escolhas impossíveis",
  "filmes, séries ou animes",
  "comida e hábitos engraçados do dia a dia",
  "viagens dos sonhos e aventuras",
  "futebol, esportes ou jogos",
  "música e nostalgia",
  "dilemas engraçados tipo 'você prefere'",
  "planos pro futuro ou sonhos malucos",
  "curiosidades sobre tecnologia ou espaço",
  "histórias engraçadas de escola ou trabalho",
];

const FALLBACK_CONVERSATION_QUESTIONS = [
  "Se você pudesse escolher um superpoder inútil, mas muito engraçado, qual seria? 🤔",
  "Qual foi a última série ou filme que te prendeu do começo ao fim? 🎬",
  "Você prefere nunca mais comer doce ou nunca mais comer salgado? 🍕🍫",
  "Se você ganhasse na loteria hoje, qual seria a primeira loucura que você faria? 💸",
  "Qual música você nunca enjoa de ouvir, mesmo repetindo mil vezes? 🎧",
  "Se pudesse viajar pra qualquer lugar do mundo amanhã com tudo pago, pra onde iria? ✈️",
  "Qual comida todo mundo ama mas você não suporta? 😂",
  "Se pudesse voltar no tempo só pra reviver um dia da sua vida, qual escolheria? ⏳",
  "Você é do time que acorda cedo cheio de energia ou do time que vira a madrugada? 🌙",
  "Qual jogo (celular, PC ou console) mais marcou a sua vida? 🎮",
  "Se um filme fosse feito sobre a sua vida, qual seria o título? 🎥",
  "O que você faria se ficasse preso num elevador por 3 horas só com o celular em 5% de bateria? 😅",
  "Você prefere saber a data exata do seu futuro ou poder mudar um erro do passado? 🔮",
  "Qual é a mania mais estranha que você tem quando ninguém está olhando? 👀",
  "Se pudesse jantar com qualquer pessoa famosa (viva ou histórica), quem escolheria? 🍽️",
  "Qual foi a maior gafe que você já pagou e hoje morre de rir lembrando? 🤣",
  "Praia, montanha ou ficar em casa no ar-condicionado maratonando algo? 🏖️",
  "Se os animais pudessem falar, qual bicho você acha que seria o mais fofoqueiro? 🐶",
  "Qual habilidade você queria aprender instantaneamente tipo Matrix? 🧠",
  "Se você pudesse criar uma lei obrigatória no Brasil hoje, qual seria? 📜",
  "Coxinha ou pastel de feira com caldo de cana? Escolha com sabedoria! 🥟",
  "Qual foi o melhor rolê aleatório que deu muito certo na sua vida? 🔥",
  "Você sobreviveria quanto tempo num apocalipse zumbi? Seja sincero! 🧟",
  "Se pudesse dominar qualquer instrumento musical hoje, qual escolheria? 🎸",
  "Qual foi a coisa mais aleatória que você comprou na internet e não se arrependeu? 📦",
];

const _lastFallbackIndexByGroup = new Map();

function pickRandomFallbackQuestion(groupId) {
  const lastIdx = _lastFallbackIndexByGroup.get(groupId);
  let idx = Math.floor(Math.random() * FALLBACK_CONVERSATION_QUESTIONS.length);
  if (idx === lastIdx) {
    idx = (idx + 1) % FALLBACK_CONVERSATION_QUESTIONS.length;
  }
  _lastFallbackIndexByGroup.set(groupId, idx);
  return FALLBACK_CONVERSATION_QUESTIONS[idx];
}

function cleanNum(jidOrStr) {
  return String(jidOrStr || "").split("@")[0].split(":")[0].replace(/\D/g, "");
}

/**
 * Extrai texto, contextInfo, marcação @dobot e se respondeu ao bot,
 * funcionando inclusive em mensagens temporárias (ephemeralMessage).
 */
function inspectIncomingIaMessage({ info, body = "", botNumber = "", botLid = "" }) {
  const { unwrapped } = unwrapMessageContainer(info?.message || {});
  const target = unwrapped || info?.message || {};

  const isText = Boolean(
    typeof target.conversation === "string" ||
      target.extendedTextMessage?.text
  );

  const text = String(
    target.conversation ||
      target.extendedTextMessage?.text ||
      body ||
      ""
  ).trim();

  const ctx = target.extendedTextMessage?.contextInfo || null;
  const botNumClean = cleanNum(botNumber);
  const botLidClean = cleanNum(botLid);
  const botIds = new Set([botNumClean, botLidClean].filter(Boolean));

  // 1) Detecta marcação direta @dobot em mentionedJid ou no texto
  let mentionedBot = false;
  const mentionedList = Array.isArray(ctx?.mentionedJid) ? ctx.mentionedJid : [];
  for (const mj of mentionedList) {
    const mNum = cleanNum(mj);
    if (mNum && botIds.has(mNum)) {
      mentionedBot = true;
      break;
    }
  }
  if (!mentionedBot && text) {
    for (const bid of botIds) {
      if (bid.length >= 8 && text.includes(`@${bid}`)) {
        mentionedBot = true;
        break;
      }
    }
  }

  // 2) Detecta se respondeu uma mensagem do próprio bot
  let repliedToBot = false;
  if (ctx?.quotedMessage) {
    const qPartNum = cleanNum(ctx.participant || "");
    if (ctx.fromMe === true || (qPartNum && botIds.has(qPartNum))) {
      repliedToBot = true;
    }
  }

  // Texto limpo removendo a menção @numero/@lid do bot
  let strippedText = text;
  for (const bid of botIds) {
    if (bid.length >= 8) {
      strippedText = strippedText.replace(new RegExp(`@${bid}\\b`, "g"), "").trim();
    }
  }
  strippedText = strippedText.replace(/\s+/g, " ").trim();

  // Verifica se o usuário só marcou o bot (ou mandou só um "oi"/"eae" junto)
  const onlyPingOrGreeting =
    mentionedBot &&
    (strippedText.length <= 2 ||
      /^(oi+|ola|olá|eae|e ai|e aí|fala|salve|opa|hey|ei|bot|aleatory|aleatori|chama|bora|conversar|puxa papo|fala comigo|tudo bem|td bem|blz)[!?.]*$/i.test(
        strippedText
      ));

  const namedAleatory = /\b(aleatory|aleatori)\b/i.test(text);

  const quotedText =
    ctx?.quotedMessage?.conversation ||
    ctx?.quotedMessage?.extendedTextMessage?.text ||
    ctx?.quotedMessage?.ephemeralMessage?.message?.conversation ||
    ctx?.quotedMessage?.ephemeralMessage?.message?.extendedTextMessage?.text ||
    "";

  return {
    isText,
    text,
    strippedText,
    mentionedBot,
    repliedToBot,
    namedAleatory,
    onlyPingOrGreeting,
    quotedText: String(quotedText || "").trim(),
  };
}

/**
 * Consulta cadeia multi-IA (Gemini -> Pollinations POST -> Pollinations GET -> Bronxys GPT).
 * Retorna string limpa ou "" se todas as APIs externas falharem.
 */
async function generateIaTextReply({
  systemPrompt,
  history = [],
  userPrompt,
  geminiApiKey = "",
  reqapi = null,
  tokenGpt = "",
  httpClient = axios,
}) {
  const messages = [
    { role: "system", content: systemPrompt },
    ...history.slice(-6),
    ...(userPrompt ? [{ role: "user", content: userPrompt }] : []),
  ];

  // 1) Gemini API (se gemini_api_key configurada em settings.json)
  const gemKey = String(geminiApiKey || "").trim();
  if (gemKey.length > 10) {
    for (const model of ["gemini-2.5-flash", "gemini-2.0-flash"]) {
      try {
        const contents = [];
        for (const h of history.slice(-6)) {
          contents.push({
            role: h.role === "assistant" ? "model" : "user",
            parts: [{ text: String(h.content || "") }],
          });
        }
        if (userPrompt) {
          contents.push({ role: "user", parts: [{ text: userPrompt }] });
        }
        const res = await httpClient.post(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${gemKey}`,
          {
            systemInstruction: { parts: [{ text: systemPrompt }] },
            contents,
          },
          { headers: { "Content-Type": "application/json" }, timeout: 15000 }
        );
        const text = res?.data?.candidates?.[0]?.content?.parts?.[0]?.text;
        if (text && String(text).trim().length > 1) {
          return String(text).trim();
        }
      } catch {
        // tenta próximo modelo/provedor
      }
    }
  }

  // 2) Pollinations POST (OpenAI-compatible)
  for (const endpoint of [
    "https://text.pollinations.ai/openai",
    "https://text.pollinations.ai/v1/chat/completions",
  ]) {
    try {
      const res = await httpClient.post(
        endpoint,
        {
          messages,
          model: "openai",
          seed: Math.floor(Math.random() * 999999),
        },
        {
          headers: { "Content-Type": "application/json", "User-Agent": "AleatoryBot/9.0" },
          timeout: 18000,
        }
      );
      const content =
        res?.data?.choices?.[0]?.message?.content ||
        (typeof res?.data === "string" ? res.data : "");
      if (content && String(content).trim().length > 1 && !/<html|<!doctype/i.test(content)) {
        return String(content).trim();
      }
    } catch {
      // tenta próximo
    }
  }

  // 3) Pollinations GET simples (muito estável sem chave)
  try {
    const compactPrompt = `${systemPrompt}\n\nUsuário: ${userPrompt || history[history.length - 1]?.content || "Oi"}`;
    const url = `https://text.pollinations.ai/${encodeURIComponent(compactPrompt.slice(0, 900))}?model=openai&seed=${Math.floor(Math.random() * 999999)}`;
    const res = await httpClient.get(url, {
      timeout: 16000,
      responseType: "text",
      headers: { "User-Agent": "AleatoryBot/9.0" },
    });
    const text = typeof res?.data === "string" ? res.data.trim() : "";
    if (text.length > 1 && !/<html|<!doctype|error|rate limit/i.test(text.slice(0, 120))) {
      return text;
    }
  } catch {
    // tenta próximo
  }

  // 4) Bronxys Host GPT fallback (se disponível)
  if (reqapi && typeof reqapi.gpt === "function") {
    try {
      const qPrompt = userPrompt || history[history.length - 1]?.content || "";
      if (qPrompt) {
        const res = await reqapi.gpt(qPrompt, tokenGpt || "");
        const msg = res?.msg || res?.resultado || res?.response || "";
        if (msg && String(msg).trim().length > 1) {
          return String(msg).trim();
        }
      }
    } catch {
      // ignora
    }
  }

  return "";
}

/**
 * Gera uma pergunta aleatória e envolvente puxada da IA para puxar papo
 * quando alguém marca o @dobot no grupo.
 */
async function generateRandomMentionQuestion({
  groupId,
  userName = "amigo",
  geminiApiKey = "",
  reqapi = null,
  tokenGpt = "",
  httpClient = axios,
}) {
  const theme =
    RANDOM_QUESTION_THEMES[Math.floor(Math.random() * RANDOM_QUESTION_THEMES.length)];

  const sysPrompt =
    `Você é o Aleatory Bot, um bot gente boa e bem-humorado de WhatsApp em português do Brasil. ` +
    `Quando alguém te marca no grupo, você puxa conversa fazendo UMA pergunta aleatória, criativa e divertida sobre "${theme}". ` +
    `Regras: seja curto (1 a 2 frases, máx. 35 palavras), natural, use 1 ou 2 emojis, NÃO diga que é uma IA/API e termine com a pergunta para a pessoa responder.`;

  const aiQuestion = await generateIaTextReply({
    systemPrompt: sysPrompt,
    history: [],
    userPrompt: `O usuário ${userName} acabou de te marcar no grupo! Puxe assunto fazendo uma pergunta aleatória criativa sobre ${theme}.`,
    geminiApiKey,
    reqapi,
    tokenGpt,
    httpClient,
  });

  if (aiQuestion && aiQuestion.length >= 8) {
    return aiQuestion.slice(0, 400);
  }

  return pickRandomFallbackQuestion(groupId);
}

module.exports = {
  inspectIncomingIaMessage,
  generateIaTextReply,
  generateRandomMentionQuestion,
  pickRandomFallbackQuestion,
  FALLBACK_CONVERSATION_QUESTIONS,
};
