// Avisos por Telegram. Fire-and-forget: si falla, se loguea y no rompe el flujo
// que lo llamó — un aviso perdido nunca debe hacer fallar una operación real.

const TOKEN = process.env.TELEGRAM_BOT_TOKEN || "";
const CHAT_ID = process.env.TELEGRAM_CHAT_ID || "";
// Las ventas son muchas más que los comprobantes. Si se define este chat,
// van ahí y no tapan los avisos que hay que revisar a mano.
const CHAT_ID_VENTAS = process.env.TELEGRAM_CHAT_ID_VENTAS || CHAT_ID;

/** Llama a la API de Telegram y devuelve la respuesta (o null si falla). */
async function telegramApi(metodo, cuerpo) {
  if (!TOKEN) return null;
  try {
    const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${metodo}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(cuerpo),
    });
    const j = await r.json();
    if (!j.ok) console.error(`Telegram ${metodo}:`, j.description);
    return j;
  } catch (err) {
    console.error("Telegram error:", err.message || err);
    return null;
  }
}

/**
 * @param {string} texto  Texto plano (sin parse_mode, para evitar errores de parseo)
 * @param {{chatId?: string, botones?: object}} [opts]  botones: un reply_markup
 * @returns {Promise<object|null>} el mensaje enviado; quien no lo necesita lo ignora
 */
async function avisarTelegram(texto, opts = {}) {
  const chatId = opts.chatId || CHAT_ID;
  if (!TOKEN || !chatId) return null;
  const j = await telegramApi("sendMessage", {
    chat_id: chatId,
    text: texto,
    disable_web_page_preview: true,
    ...(opts.botones ? { reply_markup: opts.botones } : {}),
  });
  return j?.ok ? j.result : null;
}

/** Aviso de venta: mismo bot, pero al chat de ventas si hay uno aparte. */
function avisarVenta(texto, opts = {}) {
  return avisarTelegram(texto, { ...opts, chatId: CHAT_ID_VENTAS });
}

/** A qué chat van los avisos de venta. Sirve para no avisarle a alguien de algo
 *  que acaba de hacer él mismo. */
const chatDeVentas = () => CHAT_ID_VENTAS;

module.exports = { avisarTelegram, avisarVenta, chatDeVentas, telegramApi };
