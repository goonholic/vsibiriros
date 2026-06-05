// api/lead.js
// Serverless-функция Vercel для обработки формы заявки сайта «В СИБИРИ РОС».
// Принимает JSON-заявку (POST /api/lead) и отправляет её владельцу в Telegram.
//
// ВАЖНО: секретов в коде нет. Токен бота и chat_id берутся из переменных
// окружения проекта в Vercel:
//   TELEGRAM_BOT_TOKEN — токен бота от @BotFather
//   TELEGRAM_CHAT_ID    — ваш chat_id (узнать через @userinfobot)
// (как их задать — см. НАСТРОЙКА.md)
//
// Безопасность: honeypot, rate-limit по IP, лимиты длины, экранирование ввода,
// CORS, аккуратные ошибки. Работает в Node-рантайме Vercel (глобальный fetch, Node 18+).

"use strict";

// --- Лимиты длины полей ---
const LIMITS = { name: 60, contact: 80, service: 60, message: 1000 };

// --- Rate-limit ---
const RATE_LIMIT_MAX = 5;            // не более 5 заявок
const RATE_LIMIT_WINDOW_MS = 60_000; // за 60 секунд с одного IP

// Примитивный in-memory rate-limit. Память живёт только в рамках «тёплого»
// инстанса функции — этого достаточно, чтобы отсечь явный флуд. Полноценная
// защита от массовых атак — на уровне Vercel/Cloudflare (см. НАСТРОЙКА.md).
const hits = new Map(); // ip -> массив таймстампов
function rateLimited(ip) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
  arr.push(now);
  hits.set(ip, arr);
  if (hits.size > 5000) hits.clear();
  return arr.length > RATE_LIMIT_MAX;
}

// Экранирование под Telegram parse_mode=HTML
function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}
function clean(v, max) {
  return String(v == null ? "" : v).trim().slice(0, max);
}

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

function send(res, code, obj) {
  res.statusCode = code;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  for (const k in CORS) res.setHeader(k, CORS[k]);
  res.end(JSON.stringify(obj));
}

// Читаем тело: Vercel обычно сам парсит JSON в req.body, но добавим запасной путь.
async function readBody(req) {
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === "string") {
      try { return JSON.parse(req.body); } catch (_) { return {}; }
    }
    return req.body;
  }
  return await new Promise((resolve) => {
    let raw = "";
    req.on("data", (c) => {
      raw += c;
      if (raw.length > 100000) req.destroy(); // защита от слишком большого тела
    });
    req.on("end", () => { try { resolve(JSON.parse(raw || "{}")); } catch (_) { resolve({}); } });
    req.on("error", () => resolve({}));
  });
}

module.exports = async (req, res) => {
  // Предзапрос CORS
  if (req.method === "OPTIONS") {
    res.statusCode = 204;
    for (const k in CORS) res.setHeader(k, CORS[k]);
    return res.end();
  }
  if (req.method !== "POST") {
    return send(res, 405, { ok: false, error: "Method not allowed" });
  }

  // IP клиента
  const fwd = req.headers["x-forwarded-for"] || req.headers["x-real-ip"] || "";
  const ip = String(fwd).split(",")[0].trim() || "unknown";

  if (rateLimited(ip)) {
    return send(res, 429, { ok: false, error: "Слишком много запросов. Попробуйте чуть позже." });
  }

  let data;
  try { data = await readBody(req); } catch (_) {
    return send(res, 400, { ok: false, error: "Некорректный формат данных." });
  }
  if (!data || typeof data !== "object") {
    return send(res, 400, { ok: false, error: "Некорректный формат данных." });
  }

  // Honeypot: скрытое поле company должно быть пустым. Заполнено — это бот.
  if (clean(data.company, 100) !== "") {
    return send(res, 200, { ok: true });
  }

  const name = clean(data.name, LIMITS.name);
  const contact = clean(data.contact, LIMITS.contact);
  const service = clean(data.service, LIMITS.service) || "Не указано";
  const message = clean(data.message, LIMITS.message);

  if (name.length < 2 || contact.length < 3) {
    return send(res, 400, { ok: false, error: "Укажите, пожалуйста, имя и контакт для связи." });
  }

  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) {
    // Переменные не настроены — фронт покажет fallback на VK/тел.
    return send(res, 503, { ok: false, error: "Канал приёма заявок ещё не настроен." });
  }

  // Дата/время по Тюмени (UTC+5, Asia/Yekaterinburg)
  let when;
  try {
    when = new Intl.DateTimeFormat("ru-RU", {
      timeZone: "Asia/Yekaterinburg",
      day: "2-digit", month: "2-digit", year: "numeric",
      hour: "2-digit", minute: "2-digit",
    }).format(new Date());
  } catch (_) { when = new Date().toISOString(); }

  const lines = [
    "🐾 <b>Новая заявка с сайта «В СИБИРИ РОС»</b>",
    "",
    `👤 <b>Имя:</b> ${esc(name)}`,
    `📞 <b>Контакт:</b> ${esc(contact)}`,
    `✂️ <b>Тема:</b> ${esc(service)}`,
  ];
  if (message) lines.push("", "📝 <b>Сообщение:</b>", esc(message));
  lines.push("", `🕒 ${esc(when)} (Тобольск)`);
  const text = lines.join("\n");

  try {
    const tgRes = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        parse_mode: "HTML",
        disable_web_page_preview: true,
      }),
    });

    if (!tgRes.ok) {
      const detail = await tgRes.text().catch(() => "");
      console.error("Telegram error:", tgRes.status, detail);
      return send(res, 502, { ok: false, error: "Не удалось доставить заявку. Попробуйте позже или напишите в VK." });
    }
    return send(res, 200, { ok: true });
  } catch (err) {
    console.error("Send failed:", err && err.message);
    return send(res, 500, { ok: false, error: "Внутренняя ошибка. Попробуйте позже или напишите в VK." });
  }
};
