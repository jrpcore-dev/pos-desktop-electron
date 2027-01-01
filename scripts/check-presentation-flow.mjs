import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { addPresentation, canIncreaseLine } from "../src/renderer/utils/presentationCart.js";

const require = createRequire(import.meta.url);
const { lineCostOf } = require("../src/main/sales-core.js");

// Tres precios y un costo de compra por caja, con inventario expresado en piezas.
const product = {
  id: 7, name: "Producto de prueba", sale_unit: "boxpack", stock: 60,
  box_qty: 30, pack_qty: 10, cost_price: 90,
  price: 50, pack_price: 7, box_price: 120,
};
let cart = [];
for (const qty of [2, 1]) {
  const result = addPresentation(cart, product, "piece", qty, null);
  assert.ok(result.cart, result.error);
  cart = result.cart;
}
assert.equal(cart[0].quantity, 3);
assert.equal(cart[0].price, 7);

const changed = addPresentation(cart, product, "box", 1, null, {
  replace: { format: "piece", qty: 1 },
});
assert.ok(changed.cart, changed.error);
assert.equal(changed.cart.length, 2);
assert.equal(changed.cart[0].quantity, 2, "conserva las piezas anteriores");
assert.equal(changed.cart[1].price, 120);
assert.equal(changed.cart[1].isBoxItem, true);
assert.equal(changed.cart[1].quantity * product.box_qty, 30);

const pack = addPresentation(changed.cart, product, "pack", 1, null);
assert.ok(pack.cart, pack.error);
assert.equal(pack.cart[2].price, 50);
assert.equal(pack.cart[2].quantity * product.pack_qty, 10);
assert.equal(canIncreaseLine(pack.cart, pack.cart[1], 1), false, "una segunda caja no cabe en stock");
assert.equal(canIncreaseLine(pack.cart, pack.cart[0], 1), true, "una pieza adicional sí cabe");
assert.equal(canIncreaseLine(pack.cart, pack.cart[1], 1, true), true, "respeta venta sin stock");

const switched = addPresentation(pack.cart, product, "pack", 1, null, {
  replace: { format: "box", qty: 1 },
});
assert.ok(switched.cart, switched.error);
assert.equal(switched.cart.length, 2);
assert.equal(switched.cart[0].quantity, 2, "conserva piezas anteriores al cambiar la caja");
assert.equal(switched.cart[1].quantity, 2, "agrega al paquete ya presente");
const backToPiece = addPresentation(switched.cart, product, "piece", 1, null, {
  replace: { format: "pack", qty: 1 },
});
assert.ok(backToPiece.cart, backToPiece.error);
assert.equal(backToPiece.cart[0].quantity, 3, "restaura solo la última captura como pieza");
assert.equal(backToPiece.cart[1].quantity, 1, "conserva el paquete anterior");
const withPriorBox = addPresentation([
  { ...changed.cart[1], stock: 100 },
  { ...pack.cart[2], stock: 100 },
], { ...product, stock: 100 }, "box", 1, null, {
  replace: { format: "pack", qty: 1 },
});
assert.ok(withPriorBox.cart, withPriorBox.error);
assert.equal(withPriorBox.cart[0].quantity, 2, "conserva la caja anterior al sumar la captura corregida");
assert.equal(addPresentation(backToPiece.cart, product, "piece", 1, null, {
  replace: { format: "piece", qty: 1 },
}).cart, backToPiece.cart, "elegir el formato actual no altera el ticket");

const failedSwitch = addPresentation(pack.cart, product, "box", 1, null, {
  replace: { format: "pack", qty: 1 },
});
assert.match(failedSwitch.error, /Stock insuficiente/);
assert.equal(pack.cart[2].quantity, 1, "un cambio rechazado conserva el formato previo");

const costPiece = lineCostOf(product, 1);
const costPack = lineCostOf(product, product.pack_qty);
const costBox = lineCostOf(product, product.box_qty);
assert.equal(costPiece, 3);
assert.equal(costPack, 30);
assert.equal(costBox, 90);
assert.deepEqual([7 - costPiece, 50 - costPack, 120 - costBox], [4, 20, 30]);

const unavailable = addPresentation(pack.cart, product, "box", 1, null);
assert.match(unavailable.error, /Stock insuficiente/);
assert.equal(pack.cart[0].quantity, 2, "un rechazo conserva el ticket");

const discounted = [{ ...cart[0], discount: 3, finalPrice: 6 }];
const changedDiscounted = addPresentation(discounted, product, "pack", 1, null, {
  replace: { format: "piece", qty: 1 },
});
assert.equal(changedDiscounted.cart[0].quantity, 2);
assert.equal(changedDiscounted.cart[0].discount, 2, "el descuento de la línea se ajusta a las piezas restantes");

const discountedPack = [
  { ...pack.cart[2], quantity: 2, discount: 4, finalPrice: 48 },
];
const switchedDiscountedPack = addPresentation(discountedPack, product, "piece", 1, null, {
  replace: { format: "pack", qty: 1 },
});
assert.equal(switchedDiscountedPack.cart[0].quantity, 1);
assert.equal(switchedDiscountedPack.cart[0].discount, 2, "conserva el descuento del paquete anterior");

const pricing = { exceptions: { [product.id]: 45 } };
assert.equal(addPresentation([], product, "piece", 1, pricing).cart[0].price, 7);
assert.equal(addPresentation([], product, "pack", 1, pricing).cart[0].price, 45);
assert.equal(addPresentation([], product, "box", 1, pricing).cart[0].price, 120);

console.log("Presentaciones: última captura, stock y ganancia por formato correctos");
