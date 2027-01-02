/**
 * Promos para vendedores y sucursales: "2 Dojo por $32.000".
 *
 * El admin arma la promo con los modelos que entran, cuántos pods lleva, a
 * cuánto se le cobra al cliente y cuánto gana quien la vende. El que vende
 * elige los sabores y la venta se carga sola.
 *
 * Cada promo vendida queda en promo_ventas con el precio, la ganancia y el
 * costo de ESE momento, así las estadísticas no cambian si después se edita
 * la promo. Además cada pod es una fila de ventas (cantidad 1) con su parte de
 * lo que rinde: la deuda, "Mis ventas de hoy" y la competencia de vendedores
 * suman cantidad × precio como siempre, y una promo de 2 pods cuenta 2 pods.
 */
const express = require("express");
const router = express.Router();
const pool = require("../db");
const authenticate = require("../middlewares/authenticate");
const { marcar, limpiar } = require("../movimientos");
const { avisarVenta } = require("../services/telegram");
const { botonEntregado, guardarAviso } = require("../services/entregas");

const soloAdmin = (req, res, next) =>
  req.user?.rol === "admin" ? next() : res.status(403).json({ error: "Acceso denegado" });
// Vendedores y sucursales: los dos venden desde su propia sucursal
const soloVendedor = (req, res, next) =>
  ["vendedor", "sucursal"].includes(req.user?.rol) ? next() : res.status(403).json({ error: "Solo vendedores o sucursales" });

const pesos = (n) => "$" + Math.round(Number(n || 0)).toLocaleString("es-AR");
const limpio = (t) => String(t || "").replace(/\s+/g, " ").trim();
const fecha = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) ? String(v) : null);

// ── Tablas ─────────────────────────────────────────────────────────────

async function agregarColumna(tabla, columna, definicion) {
  const [[c]] = await pool.promise().query(
    `SELECT COUNT(*) AS n FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`, [tabla, columna]);
  if (!c.n) await pool.promise().query(`ALTER TABLE ${tabla} ADD COLUMN ${columna} ${definicion}`);
}

let tablas = null;
function asegurarTablas() {
  if (!tablas) {
    tablas = (async () => {
      const q = (s) => pool.promise().query(s);
      await q(`CREATE TABLE IF NOT EXISTS promos_vendedor (
        id INT AUTO_INCREMENT PRIMARY KEY,
        nombre VARCHAR(120) NOT NULL,
        cantidad INT NOT NULL,
        precio_total DECIMAL(12,2) NOT NULL,
        ganancia DECIMAL(12,2) NOT NULL,
        activa TINYINT(1) NOT NULL DEFAULT 1,
        vence DATE NULL,
        creada DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`);
      await q(`CREATE TABLE IF NOT EXISTS promos_vendedor_modelos (
        promo_id INT NOT NULL,
        producto_id INT NOT NULL,
        PRIMARY KEY (promo_id, producto_id)
      )`);
      // Sin filas acá = la promo es solo para vendedores
      await q(`CREATE TABLE IF NOT EXISTS promos_vendedor_sucursales (
        promo_id INT NOT NULL,
        sucursal_id INT NOT NULL,
        PRIMARY KEY (promo_id, sucursal_id)
      )`);
      // Una fila por promo vendida, con los valores de ese momento
      await q(`CREATE TABLE IF NOT EXISTS promo_ventas (
        id INT AUTO_INCREMENT PRIMARY KEY,
        promo_id INT NOT NULL,
        sucursal_id INT NOT NULL,
        vendedor_id INT NULL,
        usuario_id INT NULL,
        cantidad INT NOT NULL,
        precio_total DECIMAL(12,2) NOT NULL,
        ganancia DECIMAL(12,2) NOT NULL,
        rinde DECIMAL(12,2) NOT NULL,
        costo DECIMAL(12,2) NOT NULL DEFAULT 0,
        fecha DATETIME NOT NULL,
        anulada TINYINT(1) NOT NULL DEFAULT 0,
        anulada_fecha DATETIME NULL,
        anulada_detalle TEXT NULL,
        INDEX (promo_id), INDEX (fecha)
      )`);
      await agregarColumna("ventas", "promo_id", "INT NULL");
      await agregarColumna("ventas", "promo_venta_id", "INT NULL");
      await agregarColumna("promos_vendedor", "cupo_total", "INT NULL");
      await agregarColumna("promos_vendedor", "cupo_dia", "INT NULL");
      await reconstruirViejas();
    })().catch((e) => { tablas = null; throw e; });
  }
  return tablas;
}

/** Lo último que costó cada sabor, según las reposiciones. */
async function costoGustos(conn, ids) {
  if (!ids.length) return new Map();
  const [rows] = await conn.query(
    `SELECT r.gusto_id, r.precio_costo FROM reposiciones r
       JOIN (SELECT gusto_id, MAX(id) AS id FROM reposiciones
              WHERE gusto_id IN (?) AND precio_costo > 0 GROUP BY gusto_id) u ON u.id = r.id`, [ids]);
  return new Map(rows.map((r) => [r.gusto_id, Number(r.precio_costo)]));
}

/**
 * Las promos vendidas antes de que existiera promo_ventas: junta los pods de
 * a "cantidad" en el orden en que se cargaron y les arma su fila.
 */
async function reconstruirViejas() {
  const [sueltas] = await pool.promise().query(
    `SELECT v.id, v.promo_id, v.gusto_id, v.sucursal_id, v.vendedor_id, v.precio_unitario, v.fecha,
            pr.cantidad, pr.precio_total, pr.ganancia
       FROM ventas v JOIN promos_vendedor pr ON pr.id = v.promo_id
      WHERE v.promo_id IS NOT NULL AND v.promo_venta_id IS NULL ORDER BY v.promo_id, v.sucursal_id, v.vendedor_id, v.id`);
  if (!sueltas.length) return;
  const costos = await costoGustos(pool.promise(), [...new Set(sueltas.map((s) => s.gusto_id))]);
  const grupos = [];
  for (const s of sueltas) {
    const g = grupos[grupos.length - 1];
    if (g && g[0].promo_id === s.promo_id && g[0].sucursal_id === s.sucursal_id
        && g[0].vendedor_id === s.vendedor_id && g.length < s.cantidad) g.push(s);
    else grupos.push([s]);
  }
  for (const g of grupos) {
    const p = g[0];
    const parte = g.length / p.cantidad; // por si quedó una promo incompleta
    const [ins] = await pool.promise().query(
      `INSERT INTO promo_ventas (promo_id, sucursal_id, vendedor_id, cantidad, precio_total, ganancia, rinde, costo, fecha)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [p.promo_id, p.sucursal_id, p.vendedor_id, g.length, Number(p.precio_total) * parte, Number(p.ganancia) * parte,
        g.reduce((a, x) => a + Number(x.precio_unitario), 0),
        g.reduce((a, x) => a + (costos.get(x.gusto_id) || 0), 0), p.fecha]);
    await pool.promise().query("UPDATE ventas SET promo_venta_id = ? WHERE id IN (?)", [ins.insertId, g.map((x) => x.id)]);
  }
}

// ── Lectura ────────────────────────────────────────────────────────────

/** Valida y normaliza lo que manda el admin. Devuelve {error} o los datos. */
function leerPromo(b) {
  const nombre = limpio(b.nombre);
  const cantidad = Number(b.cantidad);
  const precio_total = Number(b.precio_total);
  const ganancia = Number(b.ganancia);
  const modelos = [...new Set((b.modelos || []).map(Number).filter((n) => n > 0))];
  const vence = b.vence ? String(b.vence).slice(0, 10) : null;
  const cupo = (v) => (v === "" || v == null ? null : Number(v));
  const cupo_total = cupo(b.cupo_total), cupo_dia = cupo(b.cupo_dia);
  if (!nombre) return { error: "Ponele un nombre" };
  if (!Number.isInteger(cantidad) || cantidad < 1 || cantidad > 20) return { error: "Cantidad de pods inválida" };
  if (!(precio_total > 0)) return { error: "Precio inválido" };
  if (!(ganancia >= 0) || ganancia >= precio_total) return { error: "La ganancia tiene que ser menor que el precio" };
  if (!modelos.length) return { error: "Elegí al menos un modelo" };
  if (vence && !/^\d{4}-\d{2}-\d{2}$/.test(vence)) return { error: "Fecha inválida" };
  for (const c of [cupo_total, cupo_dia])
    if (c !== null && (!Number.isInteger(c) || c < 1)) return { error: "El cupo tiene que ser un número entero" };
  const sucursales = [...new Set((b.sucursales || []).map(Number).filter((n) => n > 0))];
  return { nombre, cantidad, precio_total, ganancia, modelos, vence, sucursales, cupo_total, cupo_dia };
}

async function listar(where = "1=1", args = []) {
  const [promos] = await pool.promise().query(
    `SELECT pr.*,
            (SELECT COUNT(*) FROM promo_ventas pv WHERE pv.promo_id = pr.id AND pv.anulada = 0) AS vendidas,
            (SELECT COUNT(*) FROM promo_ventas pv WHERE pv.promo_id = pr.id AND pv.anulada = 0
                AND DATE(pv.fecha) = CURDATE()) AS vendidas_hoy
       FROM promos_vendedor pr WHERE ${where} ORDER BY pr.activa DESC, pr.id DESC`, args);
  if (!promos.length) return [];
  const ids = promos.map((p) => p.id);
  const [mods] = await pool.promise().query(
    `SELECT pm.promo_id, p.id, p.nombre FROM promos_vendedor_modelos pm
       JOIN productos p ON p.id = pm.producto_id WHERE pm.promo_id IN (?) ORDER BY p.nombre`, [ids]);
  const [sucs] = await pool.promise().query(
    `SELECT ps.promo_id, s.id, s.nombre FROM promos_vendedor_sucursales ps
       JOIN sucursales s ON s.id = ps.sucursal_id WHERE ps.promo_id IN (?) ORDER BY s.nombre`, [ids]);
  return promos.map((p) => ({
    ...p,
    precio_total: Number(p.precio_total),
    ganancia: Number(p.ganancia),
    rinde: Number(p.precio_total) - Number(p.ganancia),
    activa: !!p.activa,
    vendidas: Number(p.vendidas),
    vendidas_hoy: Number(p.vendidas_hoy),
    modelos: mods.filter((m) => m.promo_id === p.id).map(({ id, nombre }) => ({ id, nombre })),
    sucursales: sucs.filter((x) => x.promo_id === p.id).map(({ id, nombre }) => ({ id, nombre })),
  }));
}

/** Cuántas promos quedan por cupo; null = sin límite. */
const restantes = (p) => {
  const r = [p.cupo_total != null ? p.cupo_total - p.vendidas : null,
    p.cupo_dia != null ? p.cupo_dia - p.vendidas_hoy : null].filter((x) => x !== null);
  return r.length ? Math.max(0, Math.min(...r)) : null;
};

async function guardarModelos(conn, promoId, modelos) {
  await conn.query("DELETE FROM promos_vendedor_modelos WHERE promo_id = ?", [promoId]);
  await conn.query("INSERT INTO promos_vendedor_modelos (promo_id, producto_id) VALUES ?",
    [modelos.map((m) => [promoId, m])]);
}

async function guardarSucursales(conn, promoId, sucursales) {
  await conn.query("DELETE FROM promos_vendedor_sucursales WHERE promo_id = ?", [promoId]);
  if (sucursales.length)
    await conn.query("INSERT INTO promos_vendedor_sucursales (promo_id, sucursal_id) VALUES ?",
      [sucursales.map((x) => [promoId, x])]);
}

// ── Admin ──────────────────────────────────────────────────────────────

router.get("/", authenticate, soloAdmin, async (req, res) => {
  try {
    await asegurarTablas();
    res.json((await listar()).map((p) => ({ ...p, restantes: restantes(p) })));
  } catch (e) {
    console.error("❌ GET /promos-vendedor:", e);
    res.status(500).json({ error: "No se pudieron traer las promos" });
  }
});

/** Costo por modelo (lo último repuesto de cualquier sabor), para el margen. */
router.get("/costos", authenticate, soloAdmin, async (req, res) => {
  try {
    const [rows] = await pool.promise().query(
      `SELECT g.producto_id, r.precio_costo FROM reposiciones r JOIN gustos g ON g.id = r.gusto_id
        JOIN (SELECT g2.producto_id, MAX(r2.id) AS id FROM reposiciones r2 JOIN gustos g2 ON g2.id = r2.gusto_id
               WHERE r2.precio_costo > 0 GROUP BY g2.producto_id) u ON u.id = r.id`);
    res.json(Object.fromEntries(rows.map((r) => [r.producto_id, Number(r.precio_costo)])));
  } catch (e) {
    console.error("❌ GET /promos-vendedor/costos:", e);
    res.status(500).json({ error: "No se pudieron traer los costos" });
  }
});

router.post("/", authenticate, soloAdmin, async (req, res) => {
  const d = leerPromo(req.body || {});
  if (d.error) return res.status(400).json(d);
  const conn = await pool.promise().getConnection();
  try {
    await asegurarTablas();
    await conn.beginTransaction();
    const [ins] = await conn.query(
      `INSERT INTO promos_vendedor (nombre, cantidad, precio_total, ganancia, vence, cupo_total, cupo_dia, activa)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
      [d.nombre, d.cantidad, d.precio_total, d.ganancia, d.vence, d.cupo_total, d.cupo_dia]);
    await guardarModelos(conn, ins.insertId, d.modelos);
    await guardarSucursales(conn, ins.insertId, d.sucursales);
    await conn.commit();
    res.json({ ok: true, id: ins.insertId });
  } catch (e) {
    await conn.rollback().catch(() => {});
    console.error("❌ POST /promos-vendedor:", e);
    res.status(500).json({ error: "No se pudo crear la promo" });
  } finally {
    conn.release();
  }
});

router.put("/:id", authenticate, soloAdmin, async (req, res) => {
  const d = leerPromo(req.body || {});
  if (d.error) return res.status(400).json(d);
  const conn = await pool.promise().getConnection();
  try {
    await asegurarTablas();
    await conn.beginTransaction();
    const [r] = await conn.query(
      `UPDATE promos_vendedor SET nombre = ?, cantidad = ?, precio_total = ?, ganancia = ?, vence = ?,
              cupo_total = ?, cupo_dia = ? WHERE id = ?`,
      [d.nombre, d.cantidad, d.precio_total, d.ganancia, d.vence, d.cupo_total, d.cupo_dia, req.params.id]);
    if (!r.affectedRows) { await conn.rollback(); return res.status(404).json({ error: "No existe esa promo" }); }
    await guardarModelos(conn, Number(req.params.id), d.modelos);
    await guardarSucursales(conn, Number(req.params.id), d.sucursales);
    await conn.commit();
    res.json({ ok: true });
  } catch (e) {
    await conn.rollback().catch(() => {});
    console.error("❌ PUT /promos-vendedor:", e);
    res.status(500).json({ error: "No se pudo guardar la promo" });
  } finally {
    conn.release();
  }
});

router.patch("/:id/activa", authenticate, soloAdmin, async (req, res) => {
  try {
    await asegurarTablas();
    await pool.promise().query("UPDATE promos_vendedor SET activa = ? WHERE id = ?",
      [req.body?.activa ? 1 : 0, req.params.id]);
    res.json({ ok: true });
  } catch (e) {
    console.error("❌ PATCH /promos-vendedor/activa:", e);
    res.status(500).json({ error: "No se pudo cambiar" });
  }
});

/**
 * GET /promos-vendedor/stats?desde=YYYY-MM-DD&hasta=YYYY-MM-DD
 * Por promo: cuántas se vendieron, cobrado, lo que rindió, la ganancia de los
 * vendedores, el costo y tu margen; por sucursal, por quién, sabores y días.
 * Con período, compara los pods de esos modelos contra el período anterior.
 */
router.get("/stats", authenticate, soloAdmin, async (req, res) => {
  const desde = fecha(req.query.desde), hasta = fecha(req.query.hasta);
  const filtro = ["pv.anulada = 0"], args = [];
  if (desde) { filtro.push("pv.fecha >= ?"); args.push(desde + " 00:00:00"); }
  if (hasta) { filtro.push("pv.fecha <= ?"); args.push(hasta + " 23:59:59"); }
  const where = filtro.join(" AND ");
  const q = async (sql, a = args) => (await pool.promise().query(sql, a))[0];
  const n = Number;
  try {
    await asegurarTablas();
    const [porSucursal, porSabor, porDia, porQuien] = await Promise.all([
      q(`SELECT pv.promo_id, pv.sucursal_id, s.nombre AS sucursal, COUNT(*) AS promos, SUM(pv.cantidad) AS pods,
                SUM(pv.precio_total) AS cobrado, SUM(pv.rinde) AS rinde, SUM(pv.ganancia) AS ganancia, SUM(pv.costo) AS costo
           FROM promo_ventas pv JOIN sucursales s ON s.id = pv.sucursal_id
          WHERE ${where} GROUP BY pv.promo_id, pv.sucursal_id, s.nombre`),
      q(`SELECT pv.promo_id, p.nombre AS modelo, g.nombre AS sabor, SUM(v.cantidad) AS pods
           FROM promo_ventas pv JOIN ventas v ON v.promo_venta_id = pv.id
           JOIN gustos g ON g.id = v.gusto_id JOIN productos p ON p.id = g.producto_id
          WHERE ${where} GROUP BY pv.promo_id, p.nombre, g.nombre ORDER BY pods DESC`),
      q(`SELECT DATE_FORMAT(pv.fecha, '%Y-%m-%d') AS dia, pv.promo_id, COUNT(*) AS promos
           FROM promo_ventas pv WHERE ${where} GROUP BY dia, pv.promo_id ORDER BY dia`),
      q(`SELECT pv.promo_id, COALESCE(NULLIF(TRIM(u.nombre), ''), SUBSTRING_INDEX(u.email, '@', 1), s.nombre) AS quien,
                COUNT(*) AS promos, SUM(pv.cantidad) AS pods
           FROM promo_ventas pv JOIN sucursales s ON s.id = pv.sucursal_id LEFT JOIN usuarios u ON u.id = pv.vendedor_id
          WHERE ${where} GROUP BY pv.promo_id, quien ORDER BY promos DESC`),
    ]);
    const promos = await listar();

    // Comparación con el período anterior del mismo largo (solo si hay período)
    const comparar = new Map();
    if (desde) {
      const dia = 86400000;
      const fin = hasta || new Date().toLocaleDateString("en-CA");
      const dias = Math.round((new Date(fin) - new Date(desde)) / dia) + 1;
      const antHasta = new Date(new Date(desde).getTime() - dia).toISOString().slice(0, 10);
      const antDesde = new Date(new Date(desde).getTime() - dias * dia).toISOString().slice(0, 10);
      for (const p of promos) {
        const sucs = [...new Set(porSucursal.filter((x) => x.promo_id === p.id).map((x) => x.sucursal_id))];
        if (!sucs.length || !p.modelos.length) continue;
        const contar = async (a, b) => (await q(
          `SELECT COALESCE(SUM(v.cantidad), 0) AS pods,
                  COALESCE(SUM(CASE WHEN v.promo_venta_id IS NULL THEN v.cantidad END), 0) AS sin_promo
             FROM ventas v JOIN gustos g ON g.id = v.gusto_id
            WHERE g.producto_id IN (?) AND v.sucursal_id IN (?) AND v.fecha BETWEEN ? AND ?`,
          [p.modelos.map((m) => m.id), sucs, a + " 00:00:00", b + " 23:59:59"]))[0];
        const [ahora, antes] = await Promise.all([contar(desde, fin), contar(antDesde, antHasta)]);
        comparar.set(p.id, { pods: n(ahora.pods), sin_promo: n(ahora.sin_promo), anterior: n(antes.pods), dias });
      }
    }

    const out = promos.map((p) => {
      const sucs = porSucursal.filter((x) => x.promo_id === p.id).map((x) => ({
        sucursal: limpio(x.sucursal), promos: n(x.promos), pods: n(x.pods), cobrado: n(x.cobrado),
        rinde: n(x.rinde), ganancia: n(x.ganancia), costo: n(x.costo),
      }));
      const suma = (k) => sucs.reduce((a, x) => a + x[k], 0);
      const rinde = suma("rinde"), costo = suma("costo");
      return {
        id: p.id, nombre: p.nombre, cantidad: p.cantidad, precio_total: p.precio_total, ganancia: p.ganancia,
        activa: p.activa, vence: p.vence, creada: p.creada, cupo_total: p.cupo_total, cupo_dia: p.cupo_dia,
        modelos: p.modelos, sucursales_promo: p.sucursales,
        promos: suma("promos"), pods: suma("pods"), cobrado: suma("cobrado"), rinde,
        ganancia_total: suma("ganancia"), costo, margen: rinde - costo,
        por_sucursal: sucs.sort((a, b) => b.promos - a.promos),
        por_quien: porQuien.filter((x) => x.promo_id === p.id)
          .map((x) => ({ quien: limpio(x.quien), promos: n(x.promos), pods: n(x.pods) })),
        sabores: porSabor.filter((x) => x.promo_id === p.id).slice(0, 10)
          .map((x) => ({ modelo: limpio(x.modelo).split(" - ")[0], sabor: limpio(x.sabor), pods: n(x.pods) })),
        por_dia: porDia.filter((x) => x.promo_id === p.id).map((x) => ({ dia: x.dia, promos: n(x.promos) })),
        comparacion: comparar.get(p.id) || null,
      };
    }).sort((a, b) => b.promos - a.promos);
    res.json(out);
  } catch (e) {
    console.error("❌ GET /promos-vendedor/stats:", e);
    res.status(500).json({ error: "No se pudieron traer las estadísticas" });
  }
});

/** GET /promos-vendedor/ventas?promo_id=&desde=&hasta=  Cada promo vendida con sus sabores. */
router.get("/ventas", authenticate, soloAdmin, async (req, res) => {
  const filtro = ["1=1"], args = [];
  if (Number(req.query.promo_id) > 0) { filtro.push("pv.promo_id = ?"); args.push(Number(req.query.promo_id)); }
  const desde = fecha(req.query.desde), hasta = fecha(req.query.hasta);
  if (desde) { filtro.push("pv.fecha >= ?"); args.push(desde + " 00:00:00"); }
  if (hasta) { filtro.push("pv.fecha <= ?"); args.push(hasta + " 23:59:59"); }
  try {
    await asegurarTablas();
    const [ventas] = await pool.promise().query(
      `SELECT pv.*, pr.nombre AS promo, s.nombre AS sucursal,
              COALESCE(NULLIF(TRIM(u.nombre), ''), SUBSTRING_INDEX(u.email, '@', 1)) AS vendedor
         FROM promo_ventas pv JOIN promos_vendedor pr ON pr.id = pv.promo_id
         JOIN sucursales s ON s.id = pv.sucursal_id LEFT JOIN usuarios u ON u.id = pv.vendedor_id
        WHERE ${filtro.join(" AND ")} ORDER BY pv.fecha DESC, pv.id DESC LIMIT 300`, args);
    const ids = ventas.map((v) => v.id);
    const [pods] = ids.length ? await pool.promise().query(
      `SELECT v.promo_venta_id, p.nombre AS modelo, g.nombre AS sabor
         FROM ventas v JOIN gustos g ON g.id = v.gusto_id JOIN productos p ON p.id = g.producto_id
        WHERE v.promo_venta_id IN (?) ORDER BY v.id`, [ids]) : [[]];
    const nombre = (x) => `${limpio(x.modelo).split(" - ")[0]} ${limpio(x.sabor)}`;
    res.json(ventas.map((v) => {
      let sabores = pods.filter((x) => x.promo_venta_id === v.id).map(nombre);
      if (v.anulada && v.anulada_detalle) {
        try { sabores = JSON.parse(v.anulada_detalle).map(nombre); } catch { /* sin detalle */ }
      }
      return {
        id: v.id, promo_id: v.promo_id, promo: v.promo, fecha: v.fecha, sucursal: limpio(v.sucursal),
        vendedor: v.vendedor ? limpio(v.vendedor) : null, cantidad: v.cantidad,
        precio_total: Number(v.precio_total), ganancia: Number(v.ganancia), rinde: Number(v.rinde),
        costo: Number(v.costo), anulada: !!v.anulada, sabores,
      };
    }));
  } catch (e) {
    console.error("❌ GET /promos-vendedor/ventas:", e);
    res.status(500).json({ error: "No se pudieron traer las ventas de promos" });
  }
});

/**
 * POST /promos-vendedor/ventas/:id/anular
 * Borra todos los pods de esa promo, devuelve el stock y deja la promo vendida
 * marcada como anulada con el detalle guardado, para que no se pierda el rastro.
 */
router.post("/ventas/:id/anular", authenticate, soloAdmin, async (req, res) => {
  const conn = await pool.promise().getConnection();
  try {
    await asegurarTablas();
    await conn.beginTransaction();
    const [[pv]] = await conn.query("SELECT * FROM promo_ventas WHERE id = ? FOR UPDATE", [req.params.id]);
    if (!pv) { await conn.rollback(); return res.status(404).json({ error: "No existe esa venta" }); }
    if (pv.anulada) { await conn.rollback(); return res.status(400).json({ error: "Ya estaba anulada" }); }
    const [pods] = await conn.query(
      `SELECT v.*, g.nombre AS sabor, p.nombre AS modelo FROM ventas v
         JOIN gustos g ON g.id = v.gusto_id JOIN productos p ON p.id = g.producto_id
        WHERE v.promo_venta_id = ? FOR UPDATE`, [pv.id]);
    await marcar(conn, "anulación promo", { usuarioId: req.user.id });
    for (const v of pods)
      await conn.query("UPDATE stock SET cantidad = cantidad + ? WHERE gusto_id = ? AND sucursal_id = ?",
        [v.cantidad, v.gusto_id, v.sucursal_stock_id || v.sucursal_id]);
    if (pods.length) await conn.query("DELETE FROM ventas WHERE id IN (?)", [pods.map((v) => v.id)]);
    await conn.query(
      "UPDATE promo_ventas SET anulada = 1, anulada_fecha = NOW(), anulada_detalle = ? WHERE id = ?",
      [JSON.stringify(pods), pv.id]);
    await limpiar(conn);
    await conn.commit();
    res.json({ ok: true, pods: pods.length });
  } catch (e) {
    await conn.rollback().catch(() => {});
    console.error("❌ POST /promos-vendedor/ventas/anular:", e);
    res.status(500).json({ error: "No se pudo anular" });
  } finally {
    conn.release();
  }
});

// ── Vendedor / sucursal ────────────────────────────────────────────────

const VIGENTE = "pr.activa = 1 AND (pr.vence IS NULL OR pr.vence >= CURDATE())";
// Una promo sin sucursales es solo para vendedores. Los usuarios de sucursal
// solo ven las promos que incluyen su sucursal de forma explícita; los
// vendedores ven las sin sucursales y las que incluyen la suya.
const INCLUYE = "EXISTS (SELECT 1 FROM promos_vendedor_sucursales x WHERE x.promo_id = pr.id AND x.sucursal_id = ?)";
const SIN_SUCURSALES = "NOT EXISTS (SELECT 1 FROM promos_vendedor_sucursales x WHERE x.promo_id = pr.id)";
const enSucursal = (rol) => (rol === "vendedor" ? `(${SIN_SUCURSALES} OR ${INCLUYE})` : INCLUYE);

/** Las promos vigentes con los sabores que tienen stock en su sucursal. */
router.get("/activas", authenticate, soloVendedor, async (req, res) => {
  try {
    await asegurarTablas();
    const promos = (await listar(`${VIGENTE} AND ${enSucursal(req.user.rol)}`, [req.user.sucursalId]))
      .map((p) => ({ ...p, restantes: restantes(p) }))
      .filter((p) => p.restantes !== 0);
    if (!promos.length) return res.json([]);
    const ids = [...new Set(promos.flatMap((p) => p.modelos.map((m) => m.id)))];
    const [sabores] = await pool.promise().query(
      `SELECT g.id, g.nombre, g.producto_id, st.cantidad
         FROM gustos g JOIN stock st ON st.gusto_id = g.id AND st.sucursal_id = ?
        WHERE g.producto_id IN (?) AND st.cantidad > 0 AND g.activo = 1
        ORDER BY g.nombre`, [req.user.sucursalId, ids]);
    res.json(promos.map(({ vendidas, vendidas_hoy, ...p }) => ({
      ...p,
      modelos: p.modelos.map((m) => ({
        ...m,
        sabores: sabores.filter((s) => s.producto_id === m.id)
          .map((s) => ({ id: s.id, nombre: limpio(s.nombre), stock: Number(s.cantidad) })),
      })),
    })));
  } catch (e) {
    console.error("❌ GET /promos-vendedor/activas:", e);
    res.status(500).json({ error: "No se pudieron traer las promos" });
  }
});

/**
 * POST /promos-vendedor/:id/vender  { gustos: [id, id, ...] }  uno por pod.
 * Todo o nada: si un sabor no alcanza o se llenó el cupo, no se carga ninguno.
 */
router.post("/:id/vender", authenticate, soloVendedor, async (req, res) => {
  const gustos = (req.body?.gustos || []).map(Number);
  const sid = Number(req.user.sucursalId);
  const vendedorId = req.user.rol === "vendedor" ? req.user.id : null;
  const conn = await pool.promise().getConnection();
  try {
    await asegurarTablas();
    await conn.beginTransaction();

    const [[promo]] = await conn.query(
      `SELECT pr.* FROM promos_vendedor pr WHERE pr.id = ? AND ${VIGENTE} AND ${enSucursal(req.user.rol)} FOR UPDATE`,
      [req.params.id, sid]);
    if (!promo) { await conn.rollback(); return res.status(400).json({ error: "Esa promo ya no está activa" }); }
    if (gustos.length !== promo.cantidad || gustos.some((g) => !(g > 0))) {
      await conn.rollback();
      return res.status(400).json({ error: `Elegí ${promo.cantidad} sabores` });
    }

    // Cupo (el FOR UPDATE de la promo hace que dos ventas no lo pasen a la vez)
    if (promo.cupo_total != null || promo.cupo_dia != null) {
      const [[c]] = await conn.query(
        `SELECT COUNT(*) AS total, COALESCE(SUM(DATE(fecha) = CURDATE()), 0) AS hoy
           FROM promo_ventas WHERE promo_id = ? AND anulada = 0`, [promo.id]);
      if (promo.cupo_total != null && Number(c.total) >= promo.cupo_total) {
        await conn.rollback();
        return res.status(400).json({ error: "Se terminó el cupo de esta promo" });
      }
      if (promo.cupo_dia != null && Number(c.hoy) >= promo.cupo_dia) {
        await conn.rollback();
        return res.status(400).json({ error: "Se terminó el cupo de hoy de esta promo" });
      }
    }

    const [mods] = await conn.query("SELECT producto_id FROM promos_vendedor_modelos WHERE promo_id = ?", [promo.id]);
    const permitidos = new Set(mods.map((m) => m.producto_id));

    // Cuántos de cada sabor, para chequear el stock de una
    const pedidos = new Map();
    for (const g of gustos) pedidos.set(g, (pedidos.get(g) || 0) + 1);

    const [filas] = await conn.query(
      `SELECT st.gusto_id, st.cantidad, g.producto_id, g.nombre AS gusto, p.nombre AS modelo
         FROM stock st JOIN gustos g ON g.id = st.gusto_id JOIN productos p ON p.id = g.producto_id
        WHERE st.sucursal_id = ? AND st.gusto_id IN (?) FOR UPDATE`, [sid, [...pedidos.keys()]]);
    for (const [g, n] of pedidos) {
      const f = filas.find((x) => x.gusto_id === g);
      if (!f || !permitidos.has(f.producto_id)) {
        await conn.rollback();
        return res.status(400).json({ error: "Uno de los sabores no entra en esta promo" });
      }
      if (f.cantidad < n) {
        await conn.rollback();
        return res.status(400).json({ error: `No alcanza el stock de ${limpio(f.gusto)} (quedan ${f.cantidad})` });
      }
    }

    // Combos mezclados (ej. 1 Luma + 1 BC): la misma cantidad de cada modelo,
    // si no alguien vende 2 del caro al precio del combo.
    if (promo.uno_de_cada) {
      const cada = promo.cantidad / permitidos.size;
      const porModelo = new Map();
      for (const g of gustos) {
        const pid = filas.find((x) => x.gusto_id === g).producto_id;
        porModelo.set(pid, (porModelo.get(pid) || 0) + 1);
      }
      if ([...permitidos].some((m) => (porModelo.get(m) || 0) !== cada)) {
        await conn.rollback();
        return res.status(400).json({ error: `Esta promo lleva ${cada} de cada modelo` });
      }
    }

    // Lo que rinde, repartido en centavos; el último pod se queda con el resto
    const rindeCent = Math.round((Number(promo.precio_total) - Number(promo.ganancia)) * 100);
    const base = Math.floor(rindeCent / promo.cantidad);
    const costos = await costoGustos(conn, [...pedidos.keys()]);
    const costo = gustos.reduce((a, g) => a + (costos.get(g) || 0), 0);

    const [pv] = await conn.query(
      `INSERT INTO promo_ventas (promo_id, sucursal_id, vendedor_id, usuario_id, cantidad, precio_total, ganancia, rinde, costo, fecha)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
      [promo.id, sid, vendedorId, req.user.id, promo.cantidad, promo.precio_total, promo.ganancia, rindeCent / 100, costo]);

    await marcar(conn, "venta", { usuarioId: req.user.id });
    const ids = [];
    for (let i = 0; i < gustos.length; i++) {
      const precio = (i === gustos.length - 1 ? rindeCent - base * (gustos.length - 1) : base) / 100;
      await conn.query("UPDATE stock SET cantidad = cantidad - 1 WHERE gusto_id = ? AND sucursal_id = ?", [gustos[i], sid]);
      const [ins] = await conn.query(
        `INSERT INTO ventas (gusto_id, sucursal_id, sucursal_stock_id, vendedor_id, cantidad, precio_unitario, promo_id, promo_venta_id, fecha)
         VALUES (?, ?, ?, ?, 1, ?, ?, ?, NOW())`, [gustos[i], sid, sid, vendedorId, precio, promo.id, pv.insertId]);
      ids.push(ins.insertId);
    }
    await limpiar(conn);
    await conn.commit();

    // Un solo aviso por la promo entera, no uno por pod
    try {
      const [[u]] = await pool.promise().query(
        "SELECT COALESCE(NULLIF(TRIM(nombre), ''), SUBSTRING_INDEX(email, '@', 1)) AS n FROM usuarios WHERE id = ?", [req.user.id]);
      const texto = [
        `Promo: ${limpio(promo.nombre)}`,
        ...gustos.map((g) => { const f = filas.find((x) => x.gusto_id === g); return `· ${limpio(f.modelo)} — ${limpio(f.gusto)}`; }),
        `Cobra ${pesos(promo.precio_total)} · rinde ${pesos(rindeCent / 100)}`,
        u?.n ? `Vendio: ${limpio(u.n)}` : null,
      ].filter(Boolean).join("\n");
      const clave = `p${pv.insertId}`;
      avisarVenta(texto, vendedorId ? { botones: botonEntregado(clave) } : {})
        .then((m) => vendedorId && guardarAviso(clave, m, texto))
        .catch(() => {});
    } catch (e) { console.error("aviso promo:", e.message); }

    res.json({ ok: true, promo_venta_id: pv.insertId, ventas: ids, rinde: rindeCent / 100, ganancia: Number(promo.ganancia) });
  } catch (e) {
    await conn.rollback().catch(() => {});
    console.error("❌ POST /promos-vendedor/vender:", e);
    res.status(500).json({ error: "No se pudo cargar la promo" });
  } finally {
    conn.release();
  }
});

module.exports = router;
