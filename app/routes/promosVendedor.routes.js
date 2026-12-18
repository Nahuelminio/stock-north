/**
 * Promos para vendedores: "2 Dojo por $32.000".
 *
 * El admin arma la promo con los modelos que entran, cuántos pods lleva, a
 * cuánto se le cobra al cliente y cuánto gana el vendedor. El vendedor elige
 * los sabores y la venta se carga sola.
 *
 * Lo que el vendedor rinde es lo facturado menos su ganancia, y eso es lo que
 * queda como precio_unitario de cada venta (repartido entre los pods). Así la
 * deuda, "Mis ventas de hoy" y los reportes siguen sumando cantidad × precio
 * como siempre, sin saber que existen las promos.
 */
const express = require("express");
const router = express.Router();
const pool = require("../db");
const authenticate = require("../middlewares/authenticate");
const { marcar, limpiar } = require("../movimientos");
const { avisarVenta } = require("../services/telegram");

const soloAdmin = (req, res, next) =>
  req.user?.rol === "admin" ? next() : res.status(403).json({ error: "Acceso denegado" });
// Vendedores y sucursales: los dos venden desde su propia sucursal
const soloVendedor = (req, res, next) =>
  ["vendedor", "sucursal"].includes(req.user?.rol) ? next() : res.status(403).json({ error: "Solo vendedores o sucursales" });

const pesos = (n) => "$" + Math.round(Number(n || 0)).toLocaleString("es-AR");
const limpio = (t) => String(t || "").replace(/\s+/g, " ").trim();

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
      // Sin filas acá = la promo vale para todas las sucursales
      await q(`CREATE TABLE IF NOT EXISTS promos_vendedor_sucursales (
        promo_id INT NOT NULL,
        sucursal_id INT NOT NULL,
        PRIMARY KEY (promo_id, sucursal_id)
      )`);
      const [[col]] = await pool.promise().query(
        `SELECT COUNT(*) AS n FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'ventas' AND COLUMN_NAME = 'promo_id'`);
      if (!col.n) await q("ALTER TABLE ventas ADD COLUMN promo_id INT NULL");
    })().catch((e) => { tablas = null; throw e; });
  }
  return tablas;
}

/** Valida y normaliza lo que manda el admin. Devuelve {error} o los datos. */
function leerPromo(b) {
  const nombre = limpio(b.nombre);
  const cantidad = Number(b.cantidad);
  const precio_total = Number(b.precio_total);
  const ganancia = Number(b.ganancia);
  const modelos = [...new Set((b.modelos || []).map(Number).filter((n) => n > 0))];
  const vence = b.vence ? String(b.vence).slice(0, 10) : null;
  if (!nombre) return { error: "Ponele un nombre" };
  if (!Number.isInteger(cantidad) || cantidad < 1 || cantidad > 20) return { error: "Cantidad de pods inválida" };
  if (!(precio_total > 0)) return { error: "Precio inválido" };
  if (!(ganancia >= 0) || ganancia >= precio_total) return { error: "La ganancia tiene que ser menor que el precio" };
  if (!modelos.length) return { error: "Elegí al menos un modelo" };
  if (vence && !/^\d{4}-\d{2}-\d{2}$/.test(vence)) return { error: "Fecha inválida" };
  const sucursales = [...new Set((b.sucursales || []).map(Number).filter((n) => n > 0))];
  return { nombre, cantidad, precio_total, ganancia, modelos, vence, sucursales };
}

async function listar(where = "1=1", args = []) {
  const [promos] = await pool.promise().query(
    `SELECT pr.*,
            (SELECT COUNT(*) FROM ventas v WHERE v.promo_id = pr.id) AS pods_vendidos
       FROM promos_vendedor pr WHERE ${where} ORDER BY pr.activa DESC, pr.id DESC`, args);
  if (!promos.length) return [];
  const [mods] = await pool.promise().query(
    `SELECT pm.promo_id, p.id, p.nombre FROM promos_vendedor_modelos pm
       JOIN productos p ON p.id = pm.producto_id WHERE pm.promo_id IN (?) ORDER BY p.nombre`,
    [promos.map((p) => p.id)]);
  const [sucs] = await pool.promise().query(
    `SELECT ps.promo_id, s.id, s.nombre FROM promos_vendedor_sucursales ps
       JOIN sucursales s ON s.id = ps.sucursal_id WHERE ps.promo_id IN (?) ORDER BY s.nombre`,
    [promos.map((p) => p.id)]);
  return promos.map((p) => ({
    ...p,
    precio_total: Number(p.precio_total),
    ganancia: Number(p.ganancia),
    rinde: Number(p.precio_total) - Number(p.ganancia),
    activa: !!p.activa,
    pods_vendidos: Number(p.pods_vendidos),
    modelos: mods.filter((m) => m.promo_id === p.id).map(({ id, nombre }) => ({ id, nombre })),
    sucursales: sucs.filter((x) => x.promo_id === p.id).map(({ id, nombre }) => ({ id, nombre })),
  }));
}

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
    res.json(await listar());
  } catch (e) {
    console.error("❌ GET /promos-vendedor:", e);
    res.status(500).json({ error: "No se pudieron traer las promos" });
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
      "INSERT INTO promos_vendedor (nombre, cantidad, precio_total, ganancia, vence, activa) VALUES (?, ?, ?, ?, ?, 1)",
      [d.nombre, d.cantidad, d.precio_total, d.ganancia, d.vence]);
    await guardarModelos(conn, ins.insertId, d.modelos);
    await guardarSucursales(conn, ins.insertId, d.sucursales);
    await conn.commit();
    res.json({ ok: true, id: ins.insertId });
  } catch (e) {
    await conn.rollback();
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
      "UPDATE promos_vendedor SET nombre = ?, cantidad = ?, precio_total = ?, ganancia = ?, vence = ? WHERE id = ?",
      [d.nombre, d.cantidad, d.precio_total, d.ganancia, d.vence, req.params.id]);
    if (!r.affectedRows) { await conn.rollback(); return res.status(404).json({ error: "No existe esa promo" }); }
    await guardarModelos(conn, Number(req.params.id), d.modelos);
    await guardarSucursales(conn, Number(req.params.id), d.sucursales);
    await conn.commit();
    res.json({ ok: true });
  } catch (e) {
    await conn.rollback();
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
 * Cuántas promos se vendieron, dónde, quién y qué sabores. Las promos salen
 * de contar pods (ventas con promo_id) y dividir por los pods de la promo.
 * Lo cobrado es promos × precio; lo que rinde es la suma real de las ventas.
 */
router.get("/stats", authenticate, soloAdmin, async (req, res) => {
  const fecha = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) ? String(v) : null);
  const desde = fecha(req.query.desde), hasta = fecha(req.query.hasta);
  const filtro = ["v.promo_id IS NOT NULL"], args = [];
  if (desde) { filtro.push("v.fecha >= ?"); args.push(desde + " 00:00:00"); }
  if (hasta) { filtro.push("v.fecha <= ?"); args.push(hasta + " 23:59:59"); }
  const where = filtro.join(" AND ");
  const q = async (sql) => (await pool.promise().query(sql, args))[0];
  try {
    await asegurarTablas();
    const [porSucursal, porSabor, porDia, porQuien] = await Promise.all([
      q(`SELECT v.promo_id, v.sucursal_id, s.nombre AS sucursal, SUM(v.cantidad) AS pods,
                SUM(v.cantidad * v.precio_unitario) AS rinde
           FROM ventas v JOIN sucursales s ON s.id = v.sucursal_id
          WHERE ${where} GROUP BY v.promo_id, v.sucursal_id, s.nombre`),
      q(`SELECT v.promo_id, p.nombre AS modelo, g.nombre AS sabor, SUM(v.cantidad) AS pods
           FROM ventas v JOIN gustos g ON g.id = v.gusto_id JOIN productos p ON p.id = g.producto_id
          WHERE ${where} GROUP BY v.promo_id, p.nombre, g.nombre ORDER BY pods DESC`),
      q(`SELECT DATE(v.fecha) AS dia, v.promo_id, SUM(v.cantidad) AS pods
           FROM ventas v WHERE ${where} GROUP BY DATE(v.fecha), v.promo_id ORDER BY dia`),
      q(`SELECT v.promo_id, COALESCE(NULLIF(TRIM(u.nombre), ''), SUBSTRING_INDEX(u.email, '@', 1), s.nombre) AS quien,
                SUM(v.cantidad) AS pods
           FROM ventas v JOIN sucursales s ON s.id = v.sucursal_id LEFT JOIN usuarios u ON u.id = v.vendedor_id
          WHERE ${where} GROUP BY v.promo_id, quien ORDER BY pods DESC`),
    ]);
    const promos = await listar();
    const n = Number;
    const out = promos.map((p) => {
      const cuenta = (pods) => n(pods) / p.cantidad;
      const sucs = porSucursal.filter((x) => x.promo_id === p.id).map((x) => ({
        sucursal: limpio(x.sucursal), promos: cuenta(x.pods), pods: n(x.pods), rinde: n(x.rinde),
        cobrado: cuenta(x.pods) * p.precio_total,
      }));
      const pods = sucs.reduce((a, x) => a + x.pods, 0);
      const rinde = sucs.reduce((a, x) => a + x.rinde, 0);
      const cobrado = cuenta(pods) * p.precio_total;
      return {
        id: p.id, nombre: p.nombre, cantidad: p.cantidad, precio_total: p.precio_total, ganancia: p.ganancia,
        activa: p.activa, vence: p.vence, creada: p.creada,
        modelos: p.modelos, sucursales_promo: p.sucursales,
        promos: cuenta(pods), pods, cobrado, rinde, ganancia_total: cobrado - rinde,
        por_sucursal: sucs.sort((a, b) => b.pods - a.pods),
        por_quien: porQuien.filter((x) => x.promo_id === p.id).map((x) => ({ quien: limpio(x.quien), promos: cuenta(x.pods) })),
        sabores: porSabor.filter((x) => x.promo_id === p.id).slice(0, 10)
          .map((x) => ({ modelo: limpio(x.modelo).split(" - ")[0], sabor: limpio(x.sabor), pods: n(x.pods) })),
        por_dia: porDia.filter((x) => x.promo_id === p.id)
          .map((x) => ({ dia: String(x.dia instanceof Date ? x.dia.toISOString() : x.dia).slice(0, 10), promos: cuenta(x.pods) })),
      };
    }).sort((a, b) => b.promos - a.promos);
    res.json(out);
  } catch (e) {
    console.error("❌ GET /promos-vendedor/stats:", e);
    res.status(500).json({ error: "No se pudieron traer las estadísticas" });
  }
});

// ── Vendedor ───────────────────────────────────────────────────────────

const VIGENTE = "pr.activa = 1 AND (pr.vence IS NULL OR pr.vence >= CURDATE())";
// Una promo sin sucursales es solo para vendedores. Los usuarios de sucursal
// solo ven las promos que incluyen su sucursal de forma explícita; los
// vendedores ven las sin sucursales y las que incluyen la suya.
const INCLUYE = "EXISTS (SELECT 1 FROM promos_vendedor_sucursales x WHERE x.promo_id = pr.id AND x.sucursal_id = ?)";
const SIN_SUCURSALES = "NOT EXISTS (SELECT 1 FROM promos_vendedor_sucursales x WHERE x.promo_id = pr.id)";
const enSucursal = (rol) => rol === "vendedor" ? `(${SIN_SUCURSALES} OR ${INCLUYE})` : INCLUYE;

/** Las promos vigentes con los sabores que tienen stock en su sucursal. */
router.get("/activas", authenticate, soloVendedor, async (req, res) => {
  try {
    await asegurarTablas();
    const promos = await listar(`${VIGENTE} AND ${enSucursal(req.user.rol)}`, [req.user.sucursalId]);
    if (!promos.length) return res.json([]);
    const ids = [...new Set(promos.flatMap((p) => p.modelos.map((m) => m.id)))];
    const [sabores] = await pool.promise().query(
      `SELECT g.id, g.nombre, g.producto_id, st.cantidad
         FROM gustos g JOIN stock st ON st.gusto_id = g.id AND st.sucursal_id = ?
        WHERE g.producto_id IN (?) AND st.cantidad > 0 AND g.activo = 1
        ORDER BY g.nombre`, [req.user.sucursalId, ids]);
    res.json(promos.map(({ pods_vendidos, ...p }) => ({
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
 * Todo o nada: si un sabor no alcanza, no se carga ninguno.
 */
router.post("/:id/vender", authenticate, soloVendedor, async (req, res) => {
  const gustos = (req.body?.gustos || []).map(Number);
  const sid = Number(req.user.sucursalId);
  const conn = await pool.promise().getConnection();
  try {
    await asegurarTablas();
    await conn.beginTransaction();

    const [[promo]] = await conn.query(
      `SELECT pr.* FROM promos_vendedor pr WHERE pr.id = ? AND ${VIGENTE} AND ${enSucursal(req.user.rol)} FOR UPDATE`, [req.params.id, sid]);
    if (!promo) { await conn.rollback(); return res.status(400).json({ error: "Esa promo ya no está activa" }); }
    if (gustos.length !== promo.cantidad || gustos.some((g) => !(g > 0))) {
      await conn.rollback();
      return res.status(400).json({ error: `Elegí ${promo.cantidad} sabores` });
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

    // Lo que rinde, repartido en centavos; el último pod se queda con el resto
    const rindeCent = Math.round((Number(promo.precio_total) - Number(promo.ganancia)) * 100);
    const base = Math.floor(rindeCent / promo.cantidad);

    await marcar(conn, "venta", { usuarioId: req.user.id });
    const ids = [];
    for (let i = 0; i < gustos.length; i++) {
      const precio = (i === gustos.length - 1 ? rindeCent - base * (gustos.length - 1) : base) / 100;
      await conn.query("UPDATE stock SET cantidad = cantidad - 1 WHERE gusto_id = ? AND sucursal_id = ?", [gustos[i], sid]);
      const [ins] = await conn.query(
        `INSERT INTO ventas (gusto_id, sucursal_id, sucursal_stock_id, vendedor_id, cantidad, precio_unitario, promo_id, fecha)
         VALUES (?, ?, ?, ?, 1, ?, ?, NOW())`, [gustos[i], sid, sid, req.user.rol === "vendedor" ? req.user.id : null, precio, promo.id]);
      ids.push(ins.insertId);
    }
    await limpiar(conn);
    await conn.commit();

    // Un solo aviso por la promo entera, no uno por pod
    try {
      const [[u]] = await pool.promise().query(
        "SELECT COALESCE(NULLIF(TRIM(nombre), ''), SUBSTRING_INDEX(email, '@', 1)) AS n FROM usuarios WHERE id = ?", [req.user.id]);
      avisarVenta([
        `Promo: ${limpio(promo.nombre)}`,
        ...gustos.map((g) => { const f = filas.find((x) => x.gusto_id === g); return `· ${limpio(f.modelo)} — ${limpio(f.gusto)}`; }),
        `Cobra ${pesos(promo.precio_total)} · rinde ${pesos(rindeCent / 100)}`,
        u?.n ? `Vendio: ${limpio(u.n)}` : null,
      ].filter(Boolean).join("\n"));
    } catch (e) { console.error("aviso promo:", e.message); }

    res.json({ ok: true, ventas: ids, rinde: rindeCent / 100, ganancia: Number(promo.ganancia) });
  } catch (e) {
    await conn.rollback();
    console.error("❌ POST /promos-vendedor/vender:", e);
    res.status(500).json({ error: "No se pudo cargar la promo" });
  } finally {
    conn.release();
  }
});

module.exports = router;
