// DELETE /api/record/:table/:id   { reason? }
// Copies the row into deletion_log, then removes it. Users delete their own rows; the admin anyone's.
import { route, json, fail } from '../../../_lib/util.js';
import { loadOwned } from '../../../_lib/records.js';

const ALLOWED = new Set(['ingresos', 'gastos', 'pasivos', 'activos']);
const ADMIN_ONLY = new Set(['pasivos', 'activos']);

export const onRequestDelete = route(async ({ env, user, body, params }) => {
  if (!ALLOWED.has(params.table)) fail('bad_table');
  const row = await loadOwned(env, params.table, params.id, user);
  if (params.table === 'gastos' && row.pasivo_id) fail('gasto_de_factura', 409); // delete the factura in Por pagar instead
  if (ADMIN_ONLY.has(params.table) && user.role !== 'admin' && !(params.table === 'pasivos' && row.tipo === 'proveedor')) fail('admin_only', 403);
  if (params.table === 'pasivos') {
    const r = await env.DB.prepare(`SELECT fecha, monto, nota FROM pasivo_pagos WHERE pasivo_id = ? ORDER BY fecha, id`).bind(row.id).all();
    row.pagos = r.results || [];
  }
  const stmts = [];
  if (params.table === 'pasivos' && row.tipo === 'proveedor') {
    // a factura takes its gasto with it (kept inside the same log entry)
    row.gasto = (await env.DB.prepare(`SELECT * FROM gastos WHERE pasivo_id = ?`).bind(row.id).first()) || null;
    stmts.push(env.DB.prepare(`DELETE FROM gastos WHERE pasivo_id = ?`).bind(row.id));
  }
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO deletion_log (table_name, record_id, payload_json, deleted_by, reason) VALUES (?, ?, ?, ?, ?)`)
      .bind(params.table, row.id, JSON.stringify(row), user.id, (body.reason || '').toString().slice(0, 300) || null),
    ...stmts,
    env.DB.prepare(`DELETE FROM ${params.table} WHERE id = ?`).bind(row.id),
  ]);
  return json({ ok: true });
});
