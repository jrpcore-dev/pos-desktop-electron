"use strict";
const assert = require("node:assert/strict");
const fixture = require("./db-fixture");
const sales = require("../src/main/sales-core");
const reports = require("../src/main/reports-core");

const db = fixture.createMemoryDb();
db.prepare("INSERT INTO products (id, barcode, name, price, stock, sale_unit, box_qty, pack_qty, box_price, pack_price, cost_price) VALUES (1, 'test', 'Producto de prueba', 50, 60, 'boxpack', 30, 10, 120, 7, 90)").run();
db.prepare("INSERT INTO cash_register (id, date, status) VALUES (1, date('now'), 'open')").run();

const cart = [
  { id: 1, quantity: 2, price: 7, finalPrice: 7, box_qty: 30, pack_qty: 10 },
  { id: 1, quantity: 1, price: 50, finalPrice: 50, box_qty: 30, pack_qty: 10, isPackItem: true },
  { id: 1, quantity: 1, price: 120, finalPrice: 120, box_qty: 30, pack_qty: 10, isBoxItem: true },
];
const result = db.transaction((payload) => sales.createSaleTx(db, payload))({
  cart, total: 184, paymentMethod: "card", discountTotal: 0,
  cashierName: "Prueba", cashierId: null,
});
assert.equal(result.success, true);
const rows = db.prepare("SELECT quantity, price_at_sale, stock_deducted, cost_at_sale FROM sale_items WHERE sale_id = ? ORDER BY id").all(result.saleId);
assert.deepEqual(rows.map((row) => row.stock_deducted), [2, 10, 30]);
assert.deepEqual(rows.map((row) => row.cost_at_sale), [6, 30, 90]);
assert.deepEqual(rows.map((row) => row.price_at_sale * row.quantity - row.cost_at_sale), [8, 20, 30]);
assert.equal(db.prepare("SELECT stock FROM products WHERE id = 1").get().stock, 18);

db.prepare("UPDATE sales SET created_at = '2026-11-11 18:00:00' WHERE id = ?").run(result.saleId);
const profit = reports.profitByRange(db, { startDate: "2026-11-11", endDate: "2026-11-11" });
assert.equal(profit.success, true);
assert.equal(profit.profit, 58);
console.log("Ganancia pieza/paquete/caja y reporte del período: correctos");
db.close();
