/**
 * Entregas de las ventas de vendedores, compartido entre la pantalla y Telegram.
 *
 * Un pedido se identifica con una "clave": `v<venta_id>` para una venta suelta
 * o `p<promo_venta_id>` para una promo entera. Se marca como entregado desde la
 * pantalla o con el botón del aviso de Telegram, y el otro lado se entera:
 * la pantalla lo lee de la base y el mensaje de Telegram se edita.
 */
const pool = require("../db");
const { telegramApi } = require("./telegram");

let tablasListas = false;
async function asegurarTablas() {
  if (tablasListas) return;
  const q = (s) => pool.promise().query(s);
  await q(`CREATE TABLE IF NOT EXISTS entregas_ventas (
    venta_id INT NOT NULL PRIMARY KEY,
    entregada_en DATETIME NOT NULL,
    usuario_id INT NULL
  )`);
  // Qué mensaje de Telegram corresponde a cada pedido, para editarlo después
  await q(`CREATE TABLE IF NOT EXISTS entregas_telegram (
    clave VARCHAR(20) NOT NULL PRIMARY KEY,
    chat_id VARCHAR(40) NOT NULL,
    message_id BIGINT NOT NULL,
    texto TEXT NOT NULL,
    creado_en DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`);
  // Quién entregó, con nombre: del sistema o de la cuenta de Telegram que tocó el botón
  const [col] = await q("SHOW COLUMNS FROM entregas_ventas LIKE 'entregado_por'");
  if (!col.length) await q("ALTER TABLE entregas_ventas ADD COLUMN entregado_por VARCHAR(80) NULL");
  tablasListas = true;
}

const horaAR = (d = new Date()) =>
  d.toLocaleTimeString("es-AR", { timeZone: "America/Argentina/Buenos_Aires", hour: "2-digit", minute: "2-digit" });

const botonEntregado = (clave) => ({ inline_keyboard: [[{ text: "Entregado", callback_data: `ent:${clave}` }]] });

/** Guarda el mensaje que se mandó para un pedido (lo que devuelve sendMessage). */
async function guardarAviso(clave, mensaje, texto) {
  if (!mensaje?.message_id) return;
  try {
    await asegurarTablas();
    await pool.promise().query(
      `INSERT INTO entregas_telegram (clave, chat_id, message_id, texto) VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE chat_id = VALUES(chat_id), message_id = VALUES(message_id), texto = VALUES(texto)`,
      [clave, String(mensaje.chat.id), mensaje.message_id, texto]);
  } catch (e) {
    console.error("entregas: no se guardó el aviso", e.message);
  }
}

/** Las ventas de vendedor que forman un pedido. */
async function ventasDeClave(clave) {
  const m = /^([vp])(\d+)$/.exec(String(clave || ""));
  if (!m) return [];
  const [filas] = await pool.promise().query(
    m[1] === "v"
      ? "SELECT id FROM ventas WHERE id = ? AND vendedor_id IS NOT NULL"
      : "SELECT id FROM ventas WHERE promo_venta_id = ? AND vendedor_id IS NOT NULL",
    [Number(m[2])]);
  return filas.map((f) => f.id);
}

/** Las claves de pedido a las que pertenecen unas ventas. */
async function clavesDeVentas(ids) {
  if (!ids.length) return [];
  const [filas] = await pool.promise().query("SELECT id, promo_venta_id FROM ventas WHERE id IN (?)", [ids]);
  return [...new Set(filas.map((f) => (f.promo_venta_id ? `p${f.promo_venta_id}` : `v${f.id}`)))];
}

/** Marca ventas como entregadas. Devuelve cuántas quedaron marcadas ahora. */
async function marcarVentas(ids, usuarioId = null, quien = null) {
  await asegurarTablas();
  if (!ids.length) return 0;
  // La hora la pone la base (NOW), igual que en ventas: así no depende de la
  // zona horaria del servidor que corre el código (Render está en UTC).
  const nombre = quien ? String(quien).slice(0, 80) : null;
  const [r] = await pool.promise().query(
    `INSERT IGNORE INTO entregas_ventas (venta_id, entregada_en, usuario_id, entregado_por)
     VALUES ${ids.map(() => "(?, NOW(), ?, ?)").join(", ")}`,
    ids.flatMap((id) => [id, usuarioId, nombre]));
  return r.affectedRows;
}

async function desmarcarVentas(ids) {
  await asegurarTablas();
  if (!ids.length) return;
  await pool.promise().query("DELETE FROM entregas_ventas WHERE venta_id IN (?)", [ids]);
}

/**
 * Actualiza los mensajes de Telegram de esos pedidos: con `quien` los marca
 * como entregados y les saca el botón; sin `quien` vuelven a estar pendientes.
 * Nunca hace fallar a quien lo llama.
 */
async function reflejarEnTelegram(claves, quien = null) {
  try {
    await asegurarTablas();
    if (!claves.length) return;
    const [avisos] = await pool.promise().query("SELECT * FROM entregas_telegram WHERE clave IN (?)", [claves]);
    for (const a of avisos) {
      await telegramApi("editMessageText", {
        chat_id: a.chat_id,
        message_id: a.message_id,
        text: quien ? `${a.texto}\n\nENTREGADO · ${quien} · ${horaAR()}` : a.texto,
        reply_markup: quien ? { inline_keyboard: [] } : botonEntregado(a.clave),
      });
    }
  } catch (e) {
    console.error("entregas: no se actualizó Telegram", e.message);
  }
}

module.exports = {
  asegurarTablas, botonEntregado, guardarAviso, ventasDeClave, clavesDeVentas,
  marcarVentas, desmarcarVentas, reflejarEnTelegram,
};
