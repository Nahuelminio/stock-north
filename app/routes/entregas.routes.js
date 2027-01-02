/**
 * Entregas: las ventas que cargan los vendedores, para entregar recién cuando
 * están marcadas en el sistema (pantalla tipo cocina de local de comida).
 *
 * Una venta de vendedor queda "pendiente" hasta que alguien la marca como
 * entregada. Las promos se muestran como un solo pedido con todos sus pods.
 * Solo se miran los últimos días, así lo viejo no se acumula.
 */
const express = require("express");
const router = express.Router();
const pool = require("../db");
const authenticate = require("../middlewares/authenticate");

// El admin o la cuenta de entregas (que no puede ver nada más del sistema)
const soloAdmin = (req, res, next) => {
  if (req.user?.rol !== "admin" && req.user?.rol !== "entregas") return res.status(403).json({ error: "Sin acceso" });
  next();
};

const DIAS = 2; // cuánto hacia atrás se miran las ventas pendientes

const {
  asegurarTablas, marcarVentas, desmarcarVentas, clavesDeVentas, reflejarEnTelegram,
} = require("../services/entregas");
const asegurarTabla = asegurarTablas;

/** Nombre corto de quien marca, para el mensaje de Telegram. */
async function nombreDe(userId) {
  const [[u]] = await pool.promise().query(
    `SELECT COALESCE(NULLIF(TRIM(nombre), ''), IF(rol = 'admin', 'Admin', NULL),
            IF(rol = 'entregas', 'Entregas', NULL), SUBSTRING_INDEX(email, '@', 1)) AS n
       FROM usuarios WHERE id = ?`, [userId]);
  return u?.n || "pantalla";
}

const limpio = (s) => String(s || "").replace(/[\u0000-\u001f]/g, " ").trim();

/**
 * GET /entregas?desde_id=N
 * Devuelve los pedidos pendientes y los entregados en las últimas horas.
 * Cada pedido junta las ventas de una misma promo, o es una venta suelta.
 */
router.get("/entregas", authenticate, soloAdmin, async (req, res) => {
  try {
    await asegurarTabla();
    const [filas] = await pool.promise().query(
      `SELECT v.id, v.fecha, v.cantidad, v.precio_unitario, v.promo_venta_id, v.vendedor_id,
              g.nombre AS gusto, p.nombre AS modelo, pr.nombre AS promo,
              COALESCE(NULLIF(TRIM(u.nombre), ''), SUBSTRING_INDEX(u.email, '@', 1)) AS vendedor,
              e.entregada_en, e.entregado_por
         FROM ventas v
         JOIN gustos g ON g.id = v.gusto_id
         JOIN productos p ON p.id = g.producto_id
         LEFT JOIN usuarios u ON u.id = v.vendedor_id
         LEFT JOIN promos_vendedor pr ON pr.id = v.promo_id
         LEFT JOIN entregas_ventas e ON e.venta_id = v.id
        WHERE v.vendedor_id IS NOT NULL
          AND v.fecha >= NOW() - INTERVAL ? DAY
          AND (e.venta_id IS NULL OR e.entregada_en >= NOW() - INTERVAL 12 HOUR)
        ORDER BY v.fecha, v.id`,
      [DIAS]
    );

    const pedidos = new Map();
    for (const f of filas) {
      const clave = f.promo_venta_id ? `p${f.promo_venta_id}` : `v${f.id}`;
      let ped = pedidos.get(clave);
      if (!ped) {
        ped = {
          clave,
          fecha: f.fecha,
          vendedor: limpio(f.vendedor),
          promo: f.promo_venta_id ? limpio(f.promo) : null,
          items: [],
          ventas: [],
          total: 0,
          entregada_en: f.entregada_en,
          entregado_por: f.entregado_por || null,
        };
        pedidos.set(clave, ped);
      }
      ped.items.push({ modelo: limpio(f.modelo), gusto: limpio(f.gusto), cantidad: Number(f.cantidad) });
      ped.ventas.push(f.id);
      ped.total += Number(f.cantidad) * Number(f.precio_unitario);
      // Un pedido está entregado solo si lo están todas sus ventas
      if (!f.entregada_en) ped.entregada_en = null;
    }

    const todos = [...pedidos.values()];
    res.json({
      pendientes: todos.filter((p) => !p.entregada_en),
      entregados: todos.filter((p) => p.entregada_en)
        .sort((a, b) => new Date(b.entregada_en) - new Date(a.entregada_en)),
    });
  } catch (e) {
    console.error("❌ GET /entregas:", e);
    res.status(500).json({ error: "No se pudieron traer las entregas" });
  }
});

const idsDe = (body) => [...new Set((body?.ventas || []).map(Number).filter((n) => n > 0))].slice(0, 500);

/** POST /entregas/marcar { ventas: [ids] } */
router.post("/entregas/marcar", authenticate, soloAdmin, async (req, res) => {
  const ids = idsDe(req.body);
  if (!ids.length) return res.status(400).json({ error: "Faltan las ventas" });
  try {
    await asegurarTabla();
    // Solo ventas de vendedor que existan (una promo anulada ya no está)
    const [ok] = await pool.promise().query(
      "SELECT id FROM ventas WHERE id IN (?) AND vendedor_id IS NOT NULL", [ids]);
    if (!ok.length) return res.status(404).json({ error: "Esa venta ya no existe" });
    const validas = ok.map((r) => r.id);
    const quien = await nombreDe(req.user.id);
    await marcarVentas(validas, req.user.id, quien);
    clavesDeVentas(validas).then((c) => reflejarEnTelegram(c, quien)).catch(() => {});
    res.json({ ok: true, marcadas: ok.length });
  } catch (e) {
    console.error("❌ POST /entregas/marcar:", e);
    res.status(500).json({ error: "No se pudo marcar como entregada" });
  }
});

/** POST /entregas/desmarcar { ventas: [ids] } — por si se tocó sin querer */
router.post("/entregas/desmarcar", authenticate, soloAdmin, async (req, res) => {
  const ids = idsDe(req.body);
  if (!ids.length) return res.status(400).json({ error: "Faltan las ventas" });
  try {
    await asegurarTabla();
    await desmarcarVentas(ids);
    clavesDeVentas(ids).then((c) => reflejarEnTelegram(c, null)).catch(() => {});
    res.json({ ok: true });
  } catch (e) {
    console.error("❌ POST /entregas/desmarcar:", e);
    res.status(500).json({ error: "No se pudo deshacer" });
  }
});

module.exports = router;
