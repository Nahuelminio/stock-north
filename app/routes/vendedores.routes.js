const express = require("express");
const router = express.Router();
const pool = require("../db");
const authenticate = require("../middlewares/authenticate");

// Solo admin puede acceder
const soloAdmin = (req, res, next) => {
  if (req.user?.rol !== "admin") {
    return res.status(403).json({ error: "Acceso denegado" });
  }
  next();
};

// Helper: lunes de una semana ISO
function getMondayOfISOWeek(week, year) {
  const simple = new Date(year, 0, 1 + (week - 1) * 7);
  const dow = simple.getDay();
  const ISOweekStart = new Date(simple);
  let diff;
  if (dow === 0) diff = -6;
  else if (dow <= 4) diff = 1 - dow;
  else diff = 8 - dow;
  ISOweekStart.setDate(simple.getDate() + diff);
  return ISOweekStart;
}

// Helper: semana ISO actual
function getSemanaActual() {
  const hoy = new Date();
  const fechaUTC = new Date(Date.UTC(hoy.getFullYear(), hoy.getMonth(), hoy.getDate()));
  const diaSemana = fechaUTC.getUTCDay() || 7;
  fechaUTC.setUTCDate(fechaUTC.getUTCDate() + 4 - diaSemana);
  const inicioAno = new Date(Date.UTC(fechaUTC.getUTCFullYear(), 0, 1));
  return {
    semana: Math.ceil(((fechaUTC - inicioAno) / 86400000 + 1) / 7),
    anio: fechaUTC.getUTCFullYear(),
  };
}

const preciosVendedor = require("../services/preciosVendedor");

/**
 * GET /vendedores/precios
 * Los modelos que hay en la sucursal de los vendedores (Central), con su precio de vendedor.
 * `sugerido` es el que más usaron los vendedores en los últimos 90 días
 * (empate: el más alto), y `costo` el de la última reposición, para que
 * cargar la lista no sea adivinar.
 */
router.get("/precios", authenticate, soloAdmin, async (req, res) => {
  try {
    await preciosVendedor.asegurarTabla();
    const [filas] = await pool.promise().query(`
      SELECT p.id AS producto_id, p.nombre,
             pv.precio, pv.recomendado,
             (SELECT v.precio_unitario FROM ventas v JOIN gustos g2 ON g2.id = v.gusto_id
               WHERE g2.producto_id = p.id AND v.vendedor_id IS NOT NULL
                 AND v.fecha > NOW() - INTERVAL 90 DAY
               GROUP BY v.precio_unitario
               ORDER BY COUNT(*) DESC, v.precio_unitario DESC LIMIT 1) AS sugerido,
             (SELECT MAX(st2.precio) FROM stock st2 JOIN gustos g3 ON g3.id = st2.gusto_id
               WHERE g3.producto_id = p.id AND st2.sucursal_id IN
                 (SELECT sucursal_id FROM usuarios WHERE rol = 'vendedor')) AS precio_lista,
             -- Costo: el de la última reposición de cualquier sabor del modelo
             (SELECT r.precio_costo FROM reposiciones r JOIN gustos g4 ON g4.id = r.gusto_id
               WHERE g4.producto_id = p.id AND r.precio_costo > 0
               ORDER BY r.fecha DESC LIMIT 1) AS costo
        FROM productos p
        LEFT JOIN precios_vendedor pv ON pv.producto_id = p.id
       WHERE pv.precio IS NOT NULL OR EXISTS (
         SELECT 1 FROM gustos g JOIN stock st ON st.gusto_id = g.id
          WHERE g.producto_id = p.id AND st.cantidad > 0
            AND st.sucursal_id IN (SELECT sucursal_id FROM usuarios WHERE rol = 'vendedor'))
       ORDER BY p.nombre
    `);
    res.json(filas);
  } catch (e) {
    console.error("❌ GET /vendedores/precios:", e);
    res.status(500).json({ error: "No se pudieron traer los precios" });
  }
});

/**
 * PUT /vendedores/precios/:producto_id  { precio, recomendado }
 * `precio` vacío borra el modelo; `recomendado` vacío vuelve a usar la lista.
 */
router.put("/precios/:producto_id", authenticate, soloAdmin, async (req, res) => {
  const productoId = Number(req.params.producto_id);
  const vacio = (v) => v === null || v === undefined || v === "";
  const { precio: crudo, recomendado: crudoRec } = req.body || {};
  try {
    await preciosVendedor.asegurarTabla();
    if (vacio(crudo)) {
      await pool.promise().query("DELETE FROM precios_vendedor WHERE producto_id = ?", [productoId]);
      return res.json({ ok: true, precio: null });
    }
    const precio = Number(crudo);
    const recomendado = vacio(crudoRec) ? null : Number(crudoRec);
    if (!Number.isFinite(precio) || precio <= 0) {
      return res.status(400).json({ error: "Precio inválido" });
    }
    if (recomendado !== null && (!Number.isFinite(recomendado) || recomendado <= 0)) {
      return res.status(400).json({ error: "Precio recomendado inválido" });
    }
    await pool.promise().query(
      `INSERT INTO precios_vendedor (producto_id, precio, recomendado) VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE precio = VALUES(precio), recomendado = VALUES(recomendado)`,
      [productoId, precio, recomendado]
    );
    res.json({ ok: true, precio, recomendado });
  } catch (e) {
    console.error("❌ PUT /vendedores/precios:", e);
    res.status(500).json({ error: "No se pudo guardar el precio" });
  }
});

/** GET /vendedores/mis-precios — el vendedor ve a cuánto le queda cada modelo */
router.get("/mis-precios", authenticate, async (req, res) => {
  try {
    res.json(await preciosVendedor.mapa());
  } catch (e) {
    console.error("❌ GET /vendedores/mis-precios:", e);
    res.status(500).json({ error: "No se pudieron traer los precios" });
  }
});

/**
 * GET /vendedores/mi-lista
 * Para el vendedor: lo que paga cada modelo que hay en su sucursal y a cuánto
 * se recomienda venderlo (el que fijó el admin, o si no la lista del local).
 */
router.get("/mi-lista", authenticate, async (req, res) => {
  if (req.user?.rol !== "vendedor") return res.status(403).json({ error: "Solo vendedores" });
  try {
    await preciosVendedor.asegurarTabla();
    const [filas] = await pool.promise().query(
      `SELECT p.id AS producto_id, p.nombre, pv.precio AS costo,
              COALESCE(pv.recomendado,
                (SELECT MAX(st2.precio) FROM stock st2 JOIN gustos g2 ON g2.id = st2.gusto_id
                  WHERE g2.producto_id = p.id AND st2.sucursal_id = ?)) AS recomendado,
              SUM(st.cantidad) AS stock
         FROM productos p
         JOIN gustos g ON g.producto_id = p.id
         JOIN stock st ON st.gusto_id = g.id AND st.sucursal_id = ? AND st.cantidad > 0
         JOIN precios_vendedor pv ON pv.producto_id = p.id
        GROUP BY p.id, p.nombre, pv.precio, pv.recomendado
        ORDER BY p.nombre`,
      [req.user.sucursalId, req.user.sucursalId]
    );
    res.json(filas);
  } catch (e) {
    console.error("❌ GET /vendedores/mi-lista:", e);
    res.status(500).json({ error: "No se pudo traer tu lista" });
  }
});

/**
 * GET /vendedores/mis-ventas-hoy
 * Lo que cargó hoy el vendedor logueado, para que lo revise él mismo.
 */
router.get("/mis-ventas-hoy", authenticate, async (req, res) => {
  if (req.user?.rol !== "vendedor") return res.status(403).json({ error: "Solo vendedores" });
  try {
    const [ventas] = await pool.promise().query(
      `SELECT v.id, v.fecha, v.cantidad, v.precio_unitario,
              p.nombre AS producto_nombre, g.nombre AS gusto,
              v.promo_venta_id, pr.nombre AS promo_nombre, pv.precio_total AS promo_cobra, pv.ganancia AS promo_gana
         FROM ventas v
         JOIN gustos g ON g.id = v.gusto_id
         JOIN productos p ON p.id = g.producto_id
         LEFT JOIN promo_ventas pv ON pv.id = v.promo_venta_id
         LEFT JOIN promos_vendedor pr ON pr.id = pv.promo_id
        WHERE v.vendedor_id = ? AND DATE(v.fecha) = CURDATE()
        ORDER BY v.fecha DESC, v.id DESC`,
      [req.user.id]
    );
    const unidades = ventas.reduce((s, v) => s + Number(v.cantidad), 0);
    const total = ventas.reduce((s, v) => s + Number(v.cantidad) * Number(v.precio_unitario), 0);
    res.json({ ventas, unidades, total });
  } catch (e) {
    console.error("❌ GET /vendedores/mis-ventas-hoy:", e);
    res.status(500).json({ error: "No se pudieron traer tus ventas" });
  }
});

/**
 * GET /vendedores/lista
 * Lista todos los vendedores con su sucursal
 */
router.get("/lista", authenticate, soloAdmin, async (req, res) => {
  try {
    const [rows] = await pool.promise().query(`
      SELECT u.id, u.email, COALESCE(NULLIF(TRIM(u.nombre), ''), SUBSTRING_INDEX(u.email, '@', 1)) AS nombre, u.sucursal_id, s.nombre AS sucursal_nombre
      FROM usuarios u
      LEFT JOIN sucursales s ON s.id = u.sucursal_id
      WHERE u.rol = 'vendedor'
      ORDER BY u.email
    `);
    res.json(rows);
  } catch (e) {
    console.error("❌ Error /vendedores/lista:", e);
    res.status(500).json({ error: "Error al obtener vendedores" });
  }
});

/**
 * GET /vendedores/resumen-semana?semana=X&anio=Y
 * Retorna por vendedor: total_pares, total_monto, y desglose por día
 */
router.get("/resumen-semana", authenticate, soloAdmin, async (req, res) => {
  try {
    const hoy = getSemanaActual();
    const semana = req.query.semana ? Number(req.query.semana) : hoy.semana;
    const anio   = req.query.anio   ? Number(req.query.anio)   : hoy.anio;

    if (!Number.isInteger(semana) || semana < 1 || semana > 53)
      return res.status(400).json({ error: "Semana inválida" });
    if (!Number.isInteger(anio) || anio < 2000 || anio > 2100)
      return res.status(400).json({ error: "Año inválido" });

    const lunes = getMondayOfISOWeek(semana, anio);
    const domingo = new Date(lunes);
    domingo.setDate(lunes.getDate() + 6);

    const inicioStr = lunes.toISOString().slice(0, 10);
    const finStr = domingo.toISOString().slice(0, 10);

    // 1. Traer todos los vendedores
    const [vendedores] = await pool.promise().query(`
      SELECT u.id, u.email, COALESCE(NULLIF(TRIM(u.nombre), ''), SUBSTRING_INDEX(u.email, '@', 1)) AS nombre, u.sucursal_id, s.nombre AS sucursal_nombre
      FROM usuarios u
      LEFT JOIN sucursales s ON s.id = u.sucursal_id
      WHERE u.rol = 'vendedor'
      ORDER BY u.email
    `);

    // 2. Traer ventas de esa semana agrupadas por vendedor_id + día + sucursal
    const [ventas] = await pool.promise().query(`
      SELECT
        v.vendedor_id,
        DATE(v.fecha) AS fecha,
        DAYNAME(v.fecha) AS dia_en,
        v.sucursal_id AS stock_sucursal_id,
        s.nombre AS stock_sucursal_nombre,
        SUM(v.cantidad) AS total_pares,
        SUM(v.cantidad * COALESCE(v.precio_unitario, 0)) AS total_monto
      FROM ventas v
      LEFT JOIN sucursales s ON s.id = v.sucursal_id
      JOIN usuarios u ON u.id = v.vendedor_id AND u.rol = 'vendedor'
      WHERE DATE(v.fecha) BETWEEN ? AND ?
      GROUP BY v.vendedor_id, DATE(v.fecha), DAYNAME(v.fecha), v.sucursal_id, s.nombre
      ORDER BY v.vendedor_id, DATE(v.fecha), v.sucursal_id
    `, [inicioStr, finStr]);

    // Nombres de días en español
    const diasEs = {
      Monday: "Lunes", Tuesday: "Martes", Wednesday: "Miércoles",
      Thursday: "Jueves", Friday: "Viernes", Saturday: "Sábado", Sunday: "Domingo",
    };

    // 3. Combinar — agrupar por día y anidar sucursales
    const resultado = vendedores.map((v) => {
      const filas = ventas.filter((d) => d.vendedor_id === v.id);

      // Agrupar por fecha
      const diasMap = {};
      for (const d of filas) {
        const fecha = d.fecha instanceof Date ? d.fecha.toISOString().slice(0, 10) : String(d.fecha).slice(0, 10);
        if (!diasMap[fecha]) {
          diasMap[fecha] = { fecha, dia: diasEs[d.dia_en] || d.dia_en, total_pares: 0, total_monto: 0, sucursales: [] };
        }
        diasMap[fecha].total_pares += Number(d.total_pares);
        diasMap[fecha].total_monto += Number(d.total_monto);
        diasMap[fecha].sucursales.push({
          sucursal_id: d.stock_sucursal_id,
          sucursal_nombre: d.stock_sucursal_nombre || "—",
          total_pares: Number(d.total_pares),
          total_monto: Number(d.total_monto),
        });
      }
      const dias = Object.values(diasMap).sort((a, b) => a.fecha.localeCompare(b.fecha));

      const totalPares = dias.reduce((s, d) => s + d.total_pares, 0);
      const totalMonto = dias.reduce((s, d) => s + d.total_monto, 0);

      return {
        id: v.id,
        email: v.email,
        nombre: v.nombre,
        sucursal_nombre: v.sucursal_nombre,
        total_pares: totalPares,
        total_monto: totalMonto,
        dias,
      };
    });

    res.json({
      semana,
      anio,
      inicio: inicioStr,
      fin: finStr,
      vendedores: resultado,
    });
  } catch (e) {
    console.error("❌ Error /vendedores/resumen-semana:", e);
    res.status(500).json({ error: "Error al obtener resumen semanal" });
  }
});

/**
 * GET /vendedores/resumen-mes?mes=X&anio=Y
 * Retorna por vendedor: total_pares, total_monto, y desglose por semana del mes
 */
router.get("/resumen-mes", authenticate, soloAdmin, async (req, res) => {
  try {
    const hoy = new Date();
    const mes  = req.query.mes  ? Number(req.query.mes)  : hoy.getMonth() + 1;
    const anio = req.query.anio ? Number(req.query.anio) : hoy.getFullYear();

    if (!Number.isInteger(mes) || mes < 1 || mes > 12)
      return res.status(400).json({ error: "Mes inválido" });
    if (!Number.isInteger(anio) || anio < 2000 || anio > 2100)
      return res.status(400).json({ error: "Año inválido" });

    // 1. Traer todos los vendedores
    const [vendedores] = await pool.promise().query(`
      SELECT u.id, u.email, COALESCE(NULLIF(TRIM(u.nombre), ''), SUBSTRING_INDEX(u.email, '@', 1)) AS nombre, u.sucursal_id, s.nombre AS sucursal_nombre
      FROM usuarios u
      LEFT JOIN sucursales s ON s.id = u.sucursal_id
      WHERE u.rol = 'vendedor'
      ORDER BY u.email
    `);

    // 2. Traer ventas de ese mes agrupadas por vendedor_id + semana ISO + sucursal
    const [ventas] = await pool.promise().query(`
      SELECT
        v.vendedor_id,
        WEEK(v.fecha, 1) AS semana_iso,
        DATE(DATE_SUB(v.fecha, INTERVAL WEEKDAY(v.fecha) DAY)) AS inicio_semana,
        v.sucursal_id AS stock_sucursal_id,
        s.nombre AS stock_sucursal_nombre,
        SUM(v.cantidad) AS total_pares,
        SUM(v.cantidad * COALESCE(v.precio_unitario, 0)) AS total_monto
      FROM ventas v
      JOIN usuarios u ON u.id = v.vendedor_id AND u.rol = 'vendedor'
      LEFT JOIN sucursales s ON s.id = v.sucursal_id
      WHERE MONTH(v.fecha) = ? AND YEAR(v.fecha) = ?
      GROUP BY v.vendedor_id, WEEK(v.fecha, 1), DATE(DATE_SUB(v.fecha, INTERVAL WEEKDAY(v.fecha) DAY)), v.sucursal_id, s.nombre
      ORDER BY v.vendedor_id, semana_iso, v.sucursal_id
    `, [mes, anio]);

    // 3. Combinar — agrupar por semana y anidar sucursales
    const resultado = vendedores.map((v) => {
      const filas = ventas.filter((d) => d.vendedor_id === v.id);

      const semanasMap = {};
      for (const d of filas) {
        const key = d.semana_iso;
        const inicioStr = d.inicio_semana instanceof Date ? d.inicio_semana.toISOString().slice(0, 10) : String(d.inicio_semana).slice(0, 10);
        if (!semanasMap[key]) {
          semanasMap[key] = { semana_iso: key, inicio_semana: inicioStr, total_pares: 0, total_monto: 0, sucursales: [] };
        }
        semanasMap[key].total_pares += Number(d.total_pares);
        semanasMap[key].total_monto += Number(d.total_monto);
        semanasMap[key].sucursales.push({
          sucursal_id: d.stock_sucursal_id,
          sucursal_nombre: d.stock_sucursal_nombre || "—",
          total_pares: Number(d.total_pares),
          total_monto: Number(d.total_monto),
        });
      }
      const semanas = Object.values(semanasMap).sort((a, b) => a.semana_iso - b.semana_iso);

      const totalPares = semanas.reduce((s, d) => s + d.total_pares, 0);
      const totalMonto = semanas.reduce((s, d) => s + d.total_monto, 0);

      return {
        id: v.id,
        email: v.email,
        nombre: v.nombre,
        sucursal_nombre: v.sucursal_nombre,
        total_pares: totalPares,
        total_monto: totalMonto,
        semanas,
      };
    });

    const mesesNombres = [
      "", "Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio",
      "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre",
    ];

    res.json({
      mes,
      anio,
      mes_nombre: mesesNombres[mes],
      vendedores: resultado,
    });
  } catch (e) {
    console.error("❌ Error /vendedores/resumen-mes:", e);
    res.status(500).json({ error: "Error al obtener resumen mensual" });
  }
});

/**
 * GET /vendedores/deudas
 * Devuelve para cada vendedor: total facturado, total pagado, deuda actual
 */
router.get("/deudas", authenticate, soloAdmin, async (req, res) => {
  try {
    const [vendedores] = await pool.promise().query(`
      SELECT u.id, u.email, COALESCE(NULLIF(TRIM(u.nombre), ''), SUBSTRING_INDEX(u.email, '@', 1)) AS nombre,
        COALESCE(SUM(v.cantidad * COALESCE(v.precio_unitario, 0)), 0) AS total_facturado
      FROM usuarios u
      LEFT JOIN ventas v ON v.vendedor_id = u.id
      WHERE u.rol = 'vendedor'
      GROUP BY u.id, u.email, u.nombre
      ORDER BY u.email
    `);

    const [pagos] = await pool.promise().query(`
      SELECT vendedor_id, SUM(monto) AS total_pagado
      FROM pagos
      WHERE vendedor_id IS NOT NULL AND estado = 'ok'
      GROUP BY vendedor_id
    `);

    const pagosMap = {};
    pagos.forEach(p => { pagosMap[p.vendedor_id] = Number(p.total_pagado); });

    const resultado = vendedores.map(v => {
      const facturado = Number(v.total_facturado);
      const pagado    = pagosMap[v.id] || 0;
      return {
        id:               v.id,
        email:            v.email,
        nombre:           v.nombre,
        total_facturado:  facturado,
        total_pagado:     pagado,
        deuda:            Number((facturado - pagado).toFixed(2)),
      };
    });

    res.json(resultado);
  } catch (e) {
    console.error("❌ Error /vendedores/deudas:", e);
    res.status(500).json({ error: "Error al obtener deudas" });
  }
});

/**
 * POST /vendedores/:id/pago
 * Registra un pago de un vendedor al negocio.
 * Body: { monto, metodo, fecha? (YYYY-MM-DD), notas? }
 */
router.post("/:id/pago", authenticate, soloAdmin, async (req, res) => {
  const vendedorId = Number(req.params.id);
  const { monto, metodo, fecha, notas } = req.body;

  const montoNum = Number(monto);
  if (!Number.isFinite(montoNum) || montoNum <= 0)
    return res.status(400).json({ error: "Monto inválido" });
  if (!metodo || !String(metodo).trim())
    return res.status(400).json({ error: "Método de pago requerido" });

  try {
    // Verificar que el vendedor existe
    const [[vendedor]] = await pool.promise().query(
      "SELECT id, email FROM usuarios WHERE id = ? AND rol = 'vendedor'",
      [vendedorId]
    );
    if (!vendedor) return res.status(404).json({ error: "Vendedor no encontrado" });

    const fechaPago = fecha ? new Date(fecha + "T12:00:00") : new Date();

    await pool.promise().query(
      `INSERT INTO pagos (vendedor_id, sucursal_id, metodo, monto, fecha, referencia, estado)
       VALUES (?, NULL, ?, ?, ?, ?, 'ok')`,
      [vendedorId, String(metodo).trim(), montoNum, fechaPago, notas || null]
    );

    res.json({ ok: true, mensaje: "Pago registrado" });
  } catch (e) {
    console.error("❌ Error POST /vendedores/:id/pago:", e);
    res.status(500).json({ error: "Error al registrar pago" });
  }
});

/**
 * DELETE /vendedores/pagos/:pagoId
 * Elimina un pago mal registrado (v2)
 */
router.delete("/pagos/:pagoId", authenticate, soloAdmin, async (req, res) => {
  const pagoId = Number(req.params.pagoId);
  try {
    const [[pago]] = await pool.promise().query("SELECT id FROM pagos WHERE id = ? AND vendedor_id IS NOT NULL", [pagoId]);
    if (!pago) return res.status(404).json({ error: "Pago no encontrado" });
    await pool.promise().query("DELETE FROM pagos WHERE id = ?", [pagoId]);
    res.json({ ok: true });
  } catch (e) {
    console.error("❌ Error DELETE /vendedores/pagos/:id:", e);
    res.status(500).json({ error: "Error al eliminar pago" });
  }
});

/**
 * GET /vendedores/:id/pagos
 * Historial de pagos de un vendedor
 */
router.get("/:id/pagos", authenticate, soloAdmin, async (req, res) => {
  const vendedorId = Number(req.params.id);
  try {
    const [rows] = await pool.promise().query(
      `SELECT id, monto, metodo, fecha, referencia AS notas, estado
       FROM pagos WHERE vendedor_id = ? ORDER BY fecha DESC`,
      [vendedorId]
    );
    res.json(rows);
  } catch (e) {
    console.error("❌ Error GET /vendedores/:id/pagos:", e);
    res.status(500).json({ error: "Error al obtener pagos" });
  }
});

/**
 * GET /vendedores/conciliacion?desde=YYYY-MM-DD&hasta=YYYY-MM-DD
 *
 * Compara, día por día, lo que vendió cada vendedor contra lo que rindió.
 * Sirve para darse cuenta de un comprobante que quedó sin mandar: el total
 * general no alcanza, porque suelen pagar al día siguiente y sobre la semana
 * se compensa.
 *
 * `hasta` es exclusivo. Cuenta los pagos con comprobante y también los que
 * carga el admin a mano cuando le pagan en efectivo.
 */
router.get("/conciliacion", authenticate, soloAdmin, async (req, res) => {
  const { desde, hasta } = req.query;
  if (!desde || !hasta) {
    return res.status(400).json({ error: "Faltan las fechas (desde y hasta)" });
  }

  try {
    const [vendedores] = await pool.promise().query(
      `SELECT id, email,
              COALESCE(NULLIF(TRIM(nombre), ''), SUBSTRING_INDEX(email, '@', 1)) AS nombre
         FROM usuarios WHERE rol = 'vendedor' ORDER BY email`
    );

    const [ventas] = await pool.promise().query(
      `SELECT vendedor_id, DATE(fecha) AS dia,
              SUM(cantidad) AS unidades,
              SUM(cantidad * COALESCE(precio_unitario, 0)) AS total
         FROM ventas
        WHERE vendedor_id IS NOT NULL AND fecha >= ? AND fecha < ?
        GROUP BY vendedor_id, DATE(fecha)`,
      [desde, hasta]
    );

    const [pagos] = await pool.promise().query(
      `SELECT p.vendedor_id, DATE(p.fecha) AS dia, p.estado,
              COUNT(*) AS cantidad,
              SUM(p.monto) AS total,
              SUM((SELECT COUNT(*) FROM pagos_comprobantes c WHERE c.pago_id = p.id) > 0) AS con_comprobante
         FROM pagos p
        WHERE p.vendedor_id IS NOT NULL AND p.fecha >= ? AND p.fecha < ?
        GROUP BY p.vendedor_id, DATE(p.fecha), p.estado`,
      [desde, hasta]
    );

    // Saldo de arrastre: lo que ya venía debiendo antes del período, para que
    // un pago del lunes por una venta del domingo no se lea como faltante.
    const [previo] = await pool.promise().query(
      `SELECT u.id,
         COALESCE((SELECT SUM(v.cantidad * COALESCE(v.precio_unitario,0)) FROM ventas v
                    WHERE v.vendedor_id = u.id AND v.fecha < ?), 0) AS vendido,
         COALESCE((SELECT SUM(p.monto) FROM pagos p
                    WHERE p.vendedor_id = u.id AND p.fecha < ? AND p.estado = 'ok'), 0) AS pagado
       FROM usuarios u WHERE u.rol = 'vendedor'`,
      [desde, desde]
    );
    const arrastre = Object.fromEntries(
      previo.map((p) => [p.id, Number(p.vendido) - Number(p.pagado)])
    );

    const dia = (d) => new Date(d).toISOString().slice(0, 10);

    const resultado = vendedores.map((v) => {
      const mias = ventas.filter((x) => x.vendedor_id === v.id);
      const pagosMios = pagos.filter((x) => x.vendedor_id === v.id);
      const dias = [...new Set([...mias.map((x) => dia(x.dia)), ...pagosMios.map((x) => dia(x.dia))])].sort();

      const detalle = dias.map((d) => {
        const vd = mias.find((x) => dia(x.dia) === d);
        const ok = pagosMios.filter((x) => dia(x.dia) === d && x.estado === "ok");
        const pend = pagosMios.filter((x) => dia(x.dia) === d && x.estado !== "ok");
        const vendido = Number(vd?.total || 0);
        const pagado = ok.reduce((a, x) => a + Number(x.total), 0);
        return {
          dia: d,
          unidades: Number(vd?.unidades || 0),
          vendido,
          pagado,
          pendiente: pend.reduce((a, x) => a + Number(x.total), 0),
          comprobantes: ok.reduce((a, x) => a + Number(x.con_comprobante), 0),
          pagos_cargados: ok.reduce((a, x) => a + Number(x.cantidad), 0),
          diferencia: vendido - pagado,
        };
      });

      const vendido = detalle.reduce((a, x) => a + x.vendido, 0);
      const pagado = detalle.reduce((a, x) => a + x.pagado, 0);
      const pendiente = detalle.reduce((a, x) => a + x.pendiente, 0);

      return {
        id: v.id,
        email: v.email,
        nombre: v.nombre,
        vendido,
        pagado,
        pendiente,
        // Lo del período más lo que ya debía de antes
        falta: vendido - pagado - pendiente,
        arrastre: arrastre[v.id] || 0,
        unidades: detalle.reduce((a, x) => a + x.unidades, 0),
        detalle,
      };
    });

    res.json({ desde, hasta, vendedores: resultado });
  } catch (e) {
    console.error("❌ Error GET /vendedores/conciliacion:", e);
    res.status(500).json({ error: "No se pudo armar la conciliación" });
  }
});

/**
 * GET /vendedores/ventas/detalle?semana=X&anio=Y  (o mes=X&anio=Y)
 * Devuelve todas las ventas de todos los vendedores con producto y sabor
 */
router.get("/ventas/detalle", authenticate, soloAdmin, async (req, res) => {
  try {
    const { semana, mes, anio, desde, hasta } = req.query;
    const anioNum = anio ? Number(anio) : new Date().getFullYear();

    let whereFecha = "";
    const params = [];

    if (desde && hasta) {
      whereFecha = "AND DATE(v.fecha) BETWEEN ? AND ?";
      params.push(desde, hasta);
    } else if (semana) {
      const semanaNum = Number(semana);
      const lunes = getMondayOfISOWeek(semanaNum, anioNum);
      const domingo = new Date(lunes);
      domingo.setDate(lunes.getDate() + 6);
      whereFecha = "AND DATE(v.fecha) BETWEEN ? AND ?";
      params.push(lunes.toISOString().slice(0, 10), domingo.toISOString().slice(0, 10));
    } else if (mes) {
      whereFecha = "AND MONTH(v.fecha) = ? AND YEAR(v.fecha) = ?";
      params.push(Number(mes), anioNum);
    }

    const [rows] = await pool.promise().query(`
      SELECT
        v.id,
        v.fecha,
        v.cantidad,
        v.precio_unitario,
        (v.cantidad * COALESCE(v.precio_unitario, 0)) AS total,
        u.id AS vendedor_id,
        u.email AS vendedor_email,
        COALESCE(NULLIF(TRIM(u.nombre), ''), SUBSTRING_INDEX(u.email, '@', 1)) AS vendedor_nombre,
        g.id AS gusto_id,
        g.nombre AS sabor,
        p.id AS producto_id,
        p.nombre AS producto,
        sc.nombre AS sucursal_stock
      FROM ventas v
      JOIN usuarios u ON u.id = v.vendedor_id AND u.rol = 'vendedor'
      JOIN gustos g ON g.id = v.gusto_id
      JOIN productos p ON p.id = g.producto_id
      LEFT JOIN sucursales sc ON sc.id = v.sucursal_id
      WHERE 1=1 ${whereFecha}
      ORDER BY v.fecha DESC, u.email, p.nombre, g.nombre
    `, params);

    res.json(rows);
  } catch (e) {
    console.error("❌ Error GET /vendedores/ventas/detalle:", e);
    res.status(500).json({ error: "Error al obtener detalle de ventas" });
  }
});

/**
 * PUT /vendedores/ventas/:ventaId
 * Edita cantidad y/o precio_unitario de una venta de vendedor
 */
router.put("/ventas/:ventaId", authenticate, soloAdmin, async (req, res) => {
  const ventaId = Number(req.params.ventaId);
  const { cantidad, precio_unitario } = req.body;

  const cantNum   = Number(cantidad);
  const precioNum = Number(precio_unitario);

  if (!Number.isFinite(cantNum)   || cantNum   <= 0) return res.status(400).json({ error: "Cantidad inválida" });
  if (!Number.isFinite(precioNum) || precioNum <  0) return res.status(400).json({ error: "Precio inválido" });

  try {
    const [[venta]] = await pool.promise().query(
      "SELECT v.id, v.vendedor_id FROM ventas v JOIN usuarios u ON u.id = v.vendedor_id AND u.rol = 'vendedor' WHERE v.id = ?",
      [ventaId]
    );
    if (!venta) return res.status(404).json({ error: "Venta no encontrada" });

    await pool.promise().query(
      "UPDATE ventas SET cantidad = ?, precio_unitario = ? WHERE id = ?",
      [cantNum, precioNum, ventaId]
    );
    res.json({ ok: true });
  } catch (e) {
    console.error("❌ Error PUT /vendedores/ventas/:id:", e);
    res.status(500).json({ error: "Error al editar venta" });
  }
});

module.exports = router;
