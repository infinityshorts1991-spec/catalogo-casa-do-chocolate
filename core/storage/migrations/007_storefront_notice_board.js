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
 * Migration 007: Adds customizable notice board fields (`notice_enabled`,
 * `notice_title`, `notice_message`, `notice_style`) to `storefront_configs`.
 */
module.exports = {
  version: 7,
  name: '007_storefront_notice_board',
  up(db) {
    addColumnIfMissing(db, 'storefront_configs', 'notice_enabled', 'INTEGER NOT NULL DEFAULT 0');
    addColumnIfMissing(db, 'storefront_configs', 'notice_title', 'TEXT DEFAULT NULL');
    addColumnIfMissing(db, 'storefront_configs', 'notice_message', 'TEXT DEFAULT NULL');
    addColumnIfMissing(db, 'storefront_configs', 'notice_style', "TEXT NOT NULL DEFAULT 'INFO'");
  },
};
