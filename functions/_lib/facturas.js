// Facturas de proveedor = accrual accounting (contabilidad de causación).
//
// A factura por pagar is TWO things at once, each stored exactly once:
//   · a PASIVO (`pasivos`, tipo = 'proveedor')  → what is still owed. Abonos (pasivo_pagos) lower it.
//   · a GASTO  (`gastos`, pasivo_id = pasivo.id) → the expense of the company, dated on the factura date.
// So Gastos, Panel, Impuestos (IVA) and the Balance of each company count the factura the day it is issued,
// and paying it later (abonos) only moves cash: it never creates a second expense.
import { ivaSplit } from './util.js';

export const CATEGORIA_POR_CLASIFICAR = 'Por clasificar';

// The gasto that mirrors a factura. `v` = clean pasivo fields (monto, fecha, acreedor, …),
// `extra` = { categoria, nit, iva_tarifa }. The factura total always includes IVA.
export function gastoDeFactura(v, extra) {
  const { base, iva, total } = ivaSplit(1, v.monto, 1, extra.iva_tarifa);
  return {
    empresa_id: v.empresa_id,
    fecha: v.fecha,
    proveedor: v.acreedor,
    nit: extra.nit || null,
    factura: v.factura || null,
    categoria: extra.categoria,
    concepto: v.concepto,
    cantidad: 1,
    unidad: null,
    precio_unitario: v.monto,
    precio_incluye_iva: 1,
    iva_tarifa: extra.iva_tarifa,
    base,
    iva,
    total,
    medio_pago: 'credito', // bought on credit: it is not paid yet
    nota: v.nota || null,
  };
}

const norm = (s) => String(s || '').trim().toLowerCase();

// Same company and same supplier name (tolerates "ALVARO POLLOS" vs "Alvaro pollo").
function categoriaDelProveedor(f, historial) {
  const n = norm(f.acreedor);
  const exacta = historial.get(`${f.empresa_id}|${n}`);
  if (exacta) return exacta;
  for (const [k, cat] of historial) {
    const i = k.indexOf('|');
    const nombre = k.slice(i + 1);
    if (Number(k.slice(0, i)) === f.empresa_id && nombre.length >= 4 && (nombre.startsWith(n) || n.startsWith(nombre))) return cat;
  }
  return null;
}

// Best guess of the categoría for a factura that was registered before categorías existed on it.
function categoriaInicial(f, slug, historial) {
  if (slug === 'personal') return f.concepto; // Personal uses the concepto as its categoría
  const previa = categoriaDelProveedor(f, historial);
  if (previa) return previa; // same company + same supplier: the categoría already used
  const t = norm(f.concepto);
  if (/desposte|\bres\b|reses|cerdo|pollo|carne|mercado|mercanc|abasto|fruta|verdura/.test(t)) return 'Compra de mercancía';
  if (/llanta|repuesto|mantenim|taller|rodamiento|bater[ií]a/.test(t)) return 'Mantenimiento y repuestos';
  return CATEGORIA_POR_CLASIFICAR;
}

// One-time: every supplier factura that already exists becomes a gasto too.
//  · If the same expense was already typed in Gastos by hand (same company, date, supplier and total),
//    that gasto is LINKED to the factura instead of creating a second one — nothing is counted twice.
//  · Idempotent and atomic (one batch); runs once thanks to the `migraciones` marker.
export async function backfillFacturas(env) {
  const hecho = await env.DB.prepare(`SELECT 1 AS x FROM migraciones WHERE nombre = 'facturas_a_gasto'`).first();
  if (hecho) return;

  const facturas = (
    await env.DB.prepare(
      `SELECT p.*, e.slug AS slug FROM pasivos p LEFT JOIN empresas e ON e.id = p.empresa_id
        WHERE p.tipo = 'proveedor' AND p.empresa_id IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM gastos g WHERE g.pasivo_id = p.id) ORDER BY p.id`
    ).all()
  ).results || [];
  const libres = (await env.DB.prepare(`SELECT id, empresa_id, fecha, proveedor, categoria, total FROM gastos WHERE pasivo_id IS NULL`).all()).results || [];

  // most used categoría per company + supplier, from the expenses already typed
  const cuenta = new Map();
  for (const g of libres) {
    if (!g.proveedor) continue;
    const k = `${g.empresa_id}|${norm(g.proveedor)}`;
    const m = cuenta.get(k) || new Map();
    m.set(g.categoria, (m.get(g.categoria) || 0) + 1);
    cuenta.set(k, m);
  }
  const historial = new Map([...cuenta].map(([k, m]) => [k, [...m].sort((a, b) => b[1] - a[1])[0][0]]));

  const usados = new Set();
  const stmts = [];
  for (const f of facturas) {
    const igual = libres.find(
      (g) => !usados.has(g.id) && g.empresa_id === f.empresa_id && g.fecha === f.fecha && norm(g.proveedor) === norm(f.acreedor) && g.total === f.monto
    );
    if (igual) {
      usados.add(igual.id);
      stmts.push(env.DB.prepare(`UPDATE gastos SET pasivo_id = ? WHERE id = ? AND pasivo_id IS NULL`).bind(f.id, igual.id));
      continue;
    }
    const g = { ...gastoDeFactura(f, { categoria: categoriaInicial(f, f.slug, historial), nit: null, iva_tarifa: 0 }), created_by: f.created_by, created_at: f.created_at, pasivo_id: f.id };
    const cols = Object.keys(g);
    stmts.push(
      env.DB.prepare(`INSERT INTO gastos (${cols.join(', ')}) SELECT ${cols.map(() => '?').join(', ')} WHERE NOT EXISTS (SELECT 1 FROM gastos WHERE pasivo_id = ?)`).bind(...cols.map((k) => g[k]), f.id)
    );
  }
  stmts.push(env.DB.prepare(`INSERT OR IGNORE INTO migraciones (nombre) VALUES ('facturas_a_gasto')`));
  await env.DB.batch(stmts);
}
