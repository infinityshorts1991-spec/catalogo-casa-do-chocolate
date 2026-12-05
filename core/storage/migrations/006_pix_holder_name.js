'use strict';

/**
 * Adds a column to a table only if it does not already exist (100% idempotent).
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} tableName
 * @param {string} columnName
 * @param {string} columnDef
 */
function addColumnIfMissing(db, tableName, columnName, columnDef) {
  const columns = db.prepare(`PRAGMA table_info(${tableName})`).all();
  const exists = columns.some((col) => col.name === columnName);
  if (!exists) {
    db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${columnDef};`);
  }
}

/**
 * Migration 006: Adds optional `pix_holder_name` (Nome / Razão Social do Titular Pix)
 * to `storefront_configs`.
 */
module.exports = {
  version: 6,
  name: '006_pix_holder_name',
  up(db) {
    addColumnIfMissing(db, 'storefront_configs', 'pix_holder_name', 'TEXT DEFAULT NULL');
  },
};
