import {
  calcFinalPrice,
  committedStockFor,
  customerPriceForLine,
  packPriceOf,
  piecePriceOf,
} from "./cartMath.js";

export const presentationPieces = (product, format) =>
  format === "box" ? Number(product.box_qty) || 0
    : format === "pack" ? Number(product.pack_qty) || 0 : 1;

export const presentationPrice = (product, format) =>
  format === "box" ? product.box_price
    : format === "pack" ? packPriceOf(product) : piecePriceOf(product);

export const canIncreaseLine = (cart, line, increase, allowWithoutStock = false) => {
  if (allowWithoutStock) return true;
  const pieces = line.isBoxItem ? presentationPieces(line, "box")
    : line.isPackItem ? presentationPieces(line, "pack") : 1;
  return Number(line.stock) - committedStockFor(line, cart) >= pieces * increase;
};

export const presentationLine = (product, format, qty, pricing) => {
  const isBox = format === "box";
  const isPack = format === "pack";
  const catalogPrice = presentationPrice(product, format);
  const special = customerPriceForLine(product, pricing, { isBox, isPack });
  const price = special ?? catalogPrice;
  return {
    ...product,
    quantity: qty,
    isBoxItem: isBox,
    isPackItem: isPack,
    price,
    finalPrice: special ?? calcFinalPrice(price, product.discount_percent),
    catalogPrice,
    customerPriced: special != null,
    prices: product.prices || [],
  };
};

const sameFormat = (line, product, format) =>
  line.id === product.id && !!line.isBoxItem === (format === "box") &&
  !!line.isPackItem === (format === "pack");

// Sustituye únicamente la última captura; las unidades anteriores quedan intactas.
export const addPresentation = (cart, product, format, qty, pricing, {
  replace = null,
  allowWithoutStock = false,
} = {}) => {
  if (!Number.isInteger(qty) || qty < 1) return { error: "Cantidad inválida" };
  const pieces = presentationPieces(product, format);
  const unitPrice = Number(presentationPrice(product, format));
  if (!pieces || !Number.isFinite(unitPrice) || unitPrice <= 0) {
    return { error: "Este formato no tiene precio o cantidad configurados" };
  }
  const sourceIndex = replace
    ? cart.findIndex((line) => sameFormat(line, product, replace.format))
    : -1;
  if (replace && (!Number.isInteger(replace.qty) || replace.qty < 1 ||
      sourceIndex < 0 || cart[sourceIndex].quantity < replace.qty)) {
    return { error: "La última captura ya cambió; vuelve a escanear el producto" };
  }
  if (replace?.format === format && replace.qty === qty) return { cart };
  const afterRemoval = cart.map((line, index) => {
    if (index !== sourceIndex) return line;
    const quantity = line.quantity - replace.qty;
    if (!quantity) return { ...line, quantity };
    const discount = Number(line.discount) || 0;
    if (!discount) return { ...line, quantity };
    const remainingDiscount = Math.round(discount * quantity / line.quantity * 100) / 100;
    return {
      ...line, quantity, discount: remainingDiscount,
      finalPrice: (line.price * quantity - remainingDiscount) / quantity,
    };
  }).filter((line) => line.quantity > 0);
  const available = Number(product.stock) - committedStockFor(product, afterRemoval);
  if (!allowWithoutStock && available < pieces * qty) {
    return { error: `Stock insuficiente: ${Math.max(0, available)} piezas disponibles` };
  }
  const item = presentationLine(product, format, qty, pricing);
  const match = afterRemoval.findIndex((line) => sameFormat(line, product, format));
  if (match < 0) return { cart: [...afterRemoval, item] };
  const next = [...afterRemoval];
  next[match] = { ...next[match], quantity: next[match].quantity + qty };
  return { cart: next };
};
