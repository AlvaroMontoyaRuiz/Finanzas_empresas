// PUT /api/proveedores/:id   correct a supplier bill (its author or the administrator).
// The factura and its gasto are updated together, so the expense always matches the bill.
import { route, json, fail, first } from '../../_lib/util.js';
import { updateSql, insertSql, loadOwned } from '../../_lib/records.js';
import { gastoDeFactura } from '../../_lib/facturas.js';
import { parseFactura } from './index.js';

export const onRequestPut = route(async ({ env, user, body, params }) => {
  const row = await loadOwned(env, 'pasivos', params.id, user);
  if (row.tipo !== 'proveedor') fail('not_found', 404);
  const { pasivo, extra } = await parseFactura(env, body);
  const ab = await first(env, `SELECT COALESCE(SUM(monto),0) AS s FROM pasivo_pagos WHERE pasivo_id = ?`, [row.id]);
  if (pasivo.monto < ab.s) fail('monto_menor_abonos', 400, { abonado: ab.s });
  const g = gastoDeFactura(pasivo, extra);
  const gasto = await first(env, `SELECT id FROM gastos WHERE pasivo_id = ?`, [row.id]);
  const p = updateSql('pasivos', pasivo, row.id);
  const stmts = [env.DB.prepare(p.sql).bind(...p.args)];
  if (gasto) {
    const u = updateSql('gastos', g, gasto.id);
    stmts.push(env.DB.prepare(u.sql).bind(...u.args));
  } else {
    const i = insertSql('gastos', { ...g, pasivo_id: row.id, created_by: row.created_by });
    stmts.push(env.DB.prepare(i.sql).bind(...i.args));
  }
  await env.DB.batch(stmts);
  return json({ ok: true });
});
