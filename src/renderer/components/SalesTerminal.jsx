import React, {
  useState,
  useEffect,
  useRef,
  useMemo,
  useCallback,
} from "react";
import { createPortal } from "react-dom";
import { useCashier } from "../contexts/CashierContext";
import { useDbChanges } from "../lib/useDbChanges";
import {
  ShoppingCart,
  Trash2,
  Banknote,
  UserPlus,
  X,
} from "lucide-react";
import CartItem from "./CartItem";
import CartTabs from "./CartTabs";
import SearchSection from "./SearchSection";
import FastCashDialog from "./FastCashDialog";
import WeightDialog from "./WeightDialog";
import BoxChoiceDialog from "./BoxChoiceDialog";
import QtyDialog from "./QtyDialog";
import DiscountDialog from "./DiscountDialog";
import ManualProductDialog from "./ManualProductDialog";
import CustomerSearchDialog from "./CustomerSearchDialog";
import CreditSaleDialog from "./CreditSaleDialog";
import { useFeatures } from "../lib/useFeatures";
import { useCartSide } from "../utils/cartSide";
import MixedSaleResult from "./servicios/MixedSaleResult";
import { money as serviceMoney } from "./servicios/serviceMoney";
import { Button as ShadButton } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "./ui/dialog";
import { Kbd } from "./ui/kbd";
import { Spinner } from "./ui/spinner";
import {
  ResizablePanelGroup,
  ResizablePanel,
  ResizableHandle,
} from "./ui/resizable";
import { cn } from "@/lib/utils";
import { useToast } from "./ToastProvider";
import { useLocation, useNavigate } from "react-router-dom";
import { isContainerUnit, unitLabels } from "../utils/unitLabels";
import { addPresentation, canIncreaseLine } from "../utils/presentationCart";
import {
  calcFinalPrice,
  canManualDiscount,
  lineKeyOf,
  packPriceOf,
  piecePriceOf,
  lineTotal,
  lineUnitPrice,
  committedStockFor,
  customerPriceForLine,
  applyPromotions,
  linePromo,
  promoActiveNow,
  promoLabel as promoLabelOf,
} from "../utils/cartMath";
import { buildReceiptHTML } from "../utils/receiptTemplate";
import { prepareTicketLogo } from "../utils/logo";
import { fmtMoney, fmtMoneyAbs } from "../utils/format";
import { setSaleInProgress } from "../utils/posState";
import {
  getScaleConfig,
  isScaleEnabled,
  toDriverConfig,
} from "../utils/scaleConfig";

let roundEnabled = true;
let roundStep = 0.5;
let allowSaleWithoutStock = false;

const applyRoundingConfig = (enabled, mode) => {
  roundEnabled = enabled !== false;
  const step = parseFloat(mode);
  roundStep = Number.isFinite(step) && step > 0 ? step : 0.5;
};

const roundCash = (amount) => {
  if (!roundEnabled || !roundStep) return amount;
  return Number((Math.round(amount / roundStep) * roundStep).toFixed(2));
};

const noRound = (amount) => amount;
const cashLineTotal = (item) => {
  const amount = lineTotal(item, item.quantity);
  return item.recharge ? amount : roundCash(amount);
};

// Estilo reutilizable para las teclas de atajo (barra de contexto + botón
// Cobrar). Piso de 11px, sombra apagada para que la tecla se lea como hint,
// no como un botón con elevación.
const HINT_KBD_CLS =
  "h-auto rounded border-border px-1.5 py-0.5 text-[11px] font-semibold tracking-wide text-muted-foreground shadow-none";

const parseQtyPrefix = (str) => {
  const m = /^(\d+)\*(.+)$/.exec(str);
  if (m) {
    const qty = parseInt(m[1], 10);
    return { qty: qty >= 1 ? qty : 1, rest: m[2].trim() };
  }
  return { qty: null, rest: str };
};


const useMediaQuery = (query) => {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const mql = window.matchMedia(query);
    const onChange = (e) => setMatches(e.matches);
    mql.addEventListener("change", onChange);
    setMatches(mql.matches);
    return () => mql.removeEventListener("change", onChange);
  }, [query]);
  return matches;
};

const useIsDark = () => {
  const [isDark, setIsDark] = useState(
    () => typeof document !== "undefined" && document.documentElement.classList.contains("dark"),
  );
  useEffect(() => {
    const root = document.documentElement;
    const observer = new MutationObserver(() =>
      setIsDark(root.classList.contains("dark")),
    );
    observer.observe(root, { attributes: true, attributeFilter: ["class"] });
    return () => observer.disconnect();
  }, []);
  return isDark;
};

const lastSavedPaymentMethod = () => {
  try {
    const stored = localStorage.getItem("lastPaymentMethod");
    return ["cash", "card", "transfer"].includes(stored) ? stored : "";
  } catch {
    return "";
  }
};

const CartShortcut = ({ label, keys }) => (
  <span className="inline-flex shrink-0 items-center justify-between gap-3 rounded-lg border border-border/60 bg-card px-2.5 py-1.5">
    <span className="text-xs font-medium text-muted-foreground">{label}</span>
    <span className="inline-flex gap-1">
      {keys.map(key => <Kbd key={key} className="h-5 min-w-5 justify-center rounded border-border/70 bg-muted/60 px-1 text-[11px] font-medium shadow-none">{key}</Kbd>)}
    </span>
  </span>
);

const SalesTerminal = ({ saleCarts }) => {
  const { cashier } = useCashier();
  const notify = useToast();
  const navigate = useNavigate();
  const location = useLocation();
  const [barcode, setBarcode] = useState("");
  const loadedQuoteRef = useRef(null);
  const pendingQuoteRef = useRef(null);
  const {
    carts,
    activeIndex,
    cart,
    setCart,
    paymentMethod,
    setPaymentMethod,
    customer,
    pricing,
    setCustomer,
    newSale,
    switchCart,
    cancelCart,
  } = saleCarts;
  const [mixedSale, setMixedSale] = useState(null);
  const [unconfirmedSale, setUnconfirmedSale] = useState(null);
  const rechargeLine = cart.find((item) => item.recharge);
  const lastRegisterWarnRef = useRef(0);
  // Bloque 5 · folio real de la última venta (el que devuelve el Host o la
  // cola offline). Solo cambia DE DÓNDE sale el número del ticket.
  const lastSaleFolioRef = useRef(null);
  // Bloque 4 · última caja abierta conocida: viaja en la venta offline para
  // que el Host sepa a qué corte pertenece.
  const lastRegisterRef = useRef(null);
  const [cashDialogOpen, setCashDialogOpen] = useState(false);
  // Fiado: diálogo de cobro a crédito (solo clientes con fiado activado).
  const [creditDialogOpen, setCreditDialogOpen] = useState(false);
  const [creditBusy, setCreditBusy] = useState(false);
  const [cashAmount, setCashAmount] = useState("");
  const [waitingDrawer, setWaitingDrawer] = useState(false);
  const [searchResults, setSearchResults] = useState([]);
  const [showSuggestions, setShowSuggestions] = useState(false);
  // 3d · versión local del catálogo. Sube con `db-changed` (venta local o
  // réplica) y relanza la búsqueda abierta para que sugerencias/precios no
  // queden desfasados. NO toca el carrito.
  const [catalogVersion, setCatalogVersion] = useState(0);
  useDbChanges(
    useCallback(() => setCatalogVersion((v) => v + 1), []),
    ["products", "product_prices", "customers", "customer_prices", "tier_prices"],
  );
  const [selectedSuggestionIndex, setSelectedSuggestionIndex] = useState(-1);
  const [manualProductModalOpen, setManualProductModalOpen] = useState(false);
  const [customerDialogOpen, setCustomerDialogOpen] = useState(false);
  // Configuración → Funciones (clientes / fiado).
  const features = useFeatures();
  // Configuración → Parámetros del POS: carrito a la izquierda o derecha
  // (por caja). A la izquierda el grupo se invierte visualmente.
  const cartSide = useCartSide();
  const [manualProduct, setManualProduct] = useState({ name: "", price: "" });
  const [pendingQty, setPendingQty] = useState(1);
  const [qtyDialogOpen, setQtyDialogOpen] = useState(false);
  const [qtyInput, setQtyInput] = useState("");
  const [storeSettings, setStoreSettings] = useState({
    name: "MI TIENDA POS",
    website: "www.mitienda.com",
    logo: "",
  });
  const [receiptNotes, setReceiptNotes] = useState({ header: "", footer: "" });
  const [isSearching, setIsSearching] = useState(false);
  const [searchTimedOut, setSearchTimedOut] = useState(false);
  const [weightDialog, setWeightDialog] = useState({
    open: false,
    product: null,
  });
  const [weightAmount, setWeightAmount] = useState("");
  const [scaleLive, setScaleLive] = useState(null);
  const manualWeightRef = useRef(false);
  const [boxChoiceDialog, setBoxChoiceDialog] = useState({
    open: false,
    product: null,
    qty: 1,
  });
  const [lastCapture, setLastCapture] = useState(null);
  const [discountDialog, setDiscountDialog] = useState({
    open: false,
    item: null,
  });
  const [discountValue, setDiscountValue] = useState("");
  const [printing, setPrinting] = useState(false);
  // Venta en curso (Host contestando + ticket). El ref corta el doble envío
  // en el mismo tick (Enter repetido); el estado pinta el spinner.
  const [saleBusy, setSaleBusy] = useState(false);
  const saleBusyRef = useRef(false);
  const suggestionListRef = useRef(null);
  const cartRef = useRef(cart);
  const lastEscRef = useRef(0);
  const saleKeyLockRef = useRef(0);
  const lastDiscountItemKeyRef = useRef(null);
  const isDark = useIsDark();
  const isXLargeScreen = useMediaQuery("(min-width: 1536px)");
  const isLargeScreen = useMediaQuery("(min-width: 1200px)");
  const isMediumScreen = useMediaQuery("(min-width: 900px)");
  const isSmallScreen = useMediaQuery("(max-width: 600px)");
  const DRAWER_WIDTH = isXLargeScreen ? 490 : isLargeScreen ? 430 : isMediumScreen ? 350 : isSmallScreen ? 270 : 310;
  const hasCart = cart.length > 0;
  const [cartWidth, setCartWidth] = useState(() => {
    const saved = localStorage.getItem("cartWidth");
    return saved ? parseInt(saved, 10) : 0;
  });
  const effectiveCartWidth = cartWidth || DRAWER_WIDTH;
  useEffect(() => {
    if (cartWidth > 0) localStorage.setItem("cartWidth", String(cartWidth));
  }, [cartWidth]);
  const handleCartResize = useCallback((size) => {
    if (size > 0) setCartWidth(size);
  }, []);
  const [selectedCartItemIndex, setSelectedCartItemIndex] = useState(-1);
  const [focusZone, setFocusZone] = useState("search");
  const [cartFlashKey, setCartFlashKey] = useState(null);

  // Limpia el flash de confirmación tras 600 ms para que no se quede pegado.
  useEffect(() => {
    if (!cartFlashKey) return;
    const t = setTimeout(() => setCartFlashKey(null), 600);
    return () => clearTimeout(t);
  }, [cartFlashKey]);

const processSaleRef = useRef(null);

  // Promociones avanzadas (categoría/marca y paquetes). Se leen de la BD local
  // (en una caja, replicada del Host) y se recargan cuando cambian.
  const [promoEngine, setPromoEngine] = useState(null);
  const loadPromoEngine = useCallback(async () => {
    try {
      const res = await window.api.invoke("get-promotions");
      if (res?.success) setPromoEngine(res);
    } catch {}
  }, []);
  useEffect(() => {
    loadPromoEngine();
  }, [loadPromoEngine]);
  useDbChanges(loadPromoEngine, [
    "group_promos",
    "bundles",
    "bundle_items",
    "settings",
  ]);
  // Carrito con las promos avanzadas aplicadas: es lo que se ve, se cobra y se
  // imprime. `cart` (lo guardado) nunca lleva el reparto de paquetes.
  const pricedCart = useMemo(
    () => applyPromotions(cart, promoEngine),
    [cart, promoEngine],
  );

  const cartSummary = useMemo(() => {
    const subtotal = pricedCart.reduce(
      (s, item) => s + item.price * (item.quantity || 1),
      0,
    );
    const total = pricedCart.reduce(
      (s, item) => s + lineTotal(item, item.quantity || 1),
      0,
    );
    const discountTotal = Math.max(0, subtotal - total);

    return {
      subtotal,
      total,
      discountTotal
    };
  }, [pricedCart]);

  const subtotal = cartSummary.subtotal;
  const total = cartSummary.total;

  const isCashPayment = paymentMethod === "cash";
  const cashTotal = roundEnabled
    ? pricedCart.reduce((cents, item) => cents + Math.round(cashLineTotal(item) * 100), 0) / 100
    : total;
  const cashSubtotal = roundEnabled
    ? pricedCart.reduce((cents, item) => {
        const amount = item.price * item.quantity;
        return cents + Math.round((item.recharge ? amount : roundCash(amount)) * 100);
      }, 0) / 100
    : subtotal;
  const cashDiscountTotal = roundEnabled
    ? Math.max(0, Math.round((cashSubtotal - cashTotal) * 100)) / 100
    : cartSummary.discountTotal;
  const displaySubtotal = isCashPayment ? cashSubtotal : subtotal;
  const displayTotal = isCashPayment ? cashTotal : total;
  const displayDiscountTotal = isCashPayment ? cashDiscountTotal : cartSummary.discountTotal;
  const openCartTotals = carts.map((openCart, index) => {
    if (index === activeIndex) return displayTotal;
    const lines = applyPromotions(openCart.items, promoEngine);
    if (openCart.paymentMethod === "cash" && roundEnabled) {
      return lines.reduce((cents, item) => cents + Math.round(cashLineTotal(item) * 100), 0) / 100;
    }
    return lines.reduce((sum, item) => sum + lineTotal(item, item.quantity || 1), 0);
  });
  // El cambio se deriva del total vigente: si el carrito cambia con el cobro
  // cerrado, al volver a abrirlo ya refleja el total nuevo (antes se quedaba
  // el de la primera vez y dejaba confirmar con efectivo insuficiente).
  const change = Math.round(((parseFloat(cashAmount) || 0) - displayTotal) * 100) / 100;

  const itemCount = `${cart.length} ${cart.length === 1 ? "producto" : "productos"}`;

  const [removingKeys, setRemovingKeys] = useState(() => new Set());

  // `credit` llega desde CreditSaleDialog; sin él, "Fiado" sólo abre el
  // diálogo (así Enter/F8/Cobrar pasan siempre por la confirmación).
  const processSale = async (method, credit, retryPayload) => {
    if (saleBusyRef.current) return;
    saleBusyRef.current = true;
    setSaleBusy(true);
    try {
      await runSale(method, credit, retryPayload);
    } catch (e) {
      console.error("[SALE]", e);
      showNotification("Error al registrar la venta", "error");
    } finally {
      saleBusyRef.current = false;
      setSaleBusy(false);
    }
  };

  const runSale = async (method, credit, retryPayload) => {
    if (method === "credit" && rechargeLine) {
      showNotification("Las recargas se cobran en efectivo, tarjeta o transferencia", "warning");
      return;
    }
    if (method === "credit" && !credit) {
      if (!features.credit || !customer?.credit_enabled) {
        showNotification("Selecciona un cliente con fiado activado", "warning");
        return;
      }
      setCreditDialogOpen(true);
      return;
    }
    const registerOpen = retryPayload || await checkRegisterOpen();
    if (!registerOpen) {
      warnRegisterClosed();
      return;
    }
    const cartForSale = pricedCart.map((it) => {
      const promo = linePromo(it);
      const percentageApplied = !promo && !it.customerPriced &&
        (it.bundleUnits || 0) < it.quantity && it.discount_percent > 0 && promoActiveNow(it);
      return {
        ...it,
        finalPrice: method === "cash" ? cashLineTotal(it) / it.quantity : lineUnitPrice(it, it.quantity),
        basePriceAtSale: it.price,
        discountLabelAtSale: [
          it.discount > 0 && "Descuento aplicado en caja",
          it.bundleUnits > 0 && it.bundleLabel,
          promoLabelOf(promo),
          percentageApplied && `Promoción del producto −${it.discount_percent}%`,
        ].filter(Boolean).join(" · "),
        // Con precio de cliente el % de la promoción no se aplicó.
        ...(it.customerPriced ? { discount_percent: 0 } : {}),
      };
    });
    const payload = retryPayload || {
      cart: cartForSale,
      ...(rechargeLine ? { saleKey: rechargeLine.id } : {}),
      total: method === "cash" ? cashTotal : total,
      paymentMethod: method,
      discountTotal: method === "cash" ? cashDiscountTotal : cartSummary.discountTotal,
      cashierName: cashier?.name || "Usuario Principal",
      cashierId: cashier?.id ?? null,
      customerId: customer?.id ?? null,
      registerId: lastRegisterRef.current?.id ?? null,
      ...(method === "credit"
        ? {
            creditPaid: credit.creditPaid,
            creditPaidMethod: credit.creditPaidMethod,
            ownerPin: credit.ownerPin,
          }
        : {}),
    };
    let result;
    if (rechargeLine) {
      try {
        result = await window.api.invoke("taecel:mixed-sale", payload);
      } catch {
        setUnconfirmedSale(payload);
        return;
      }
      if (!result?.success && result?.committed !== false) {
        setUnconfirmedSale(payload);
        return;
      }
      setUnconfirmedSale(null);
    } else {
      result = await window.api.invoke("record-sale", payload);
    }
    if (result.success) {
      setLastCapture(null);
      if (rechargeLine) {
        setMixedSale({
          ...result, chargedTotal: displayTotal, change,
          print: async (rows) => {
            const width = await window.api.invoke("get-setting", "paper_width_mm");
            const ticket = generateReceiptHTML(method, width, null, rows);
            const printed = await window.api.invoke("print-receipt", ticket);
            if (!printed?.success) throw new Error(printed?.error || "No se pudo imprimir el ticket");
          },
        });
        setCart([]);
      }
      const creditInfo =
        method === "credit"
          ? { customerName: customer?.name, ...(result.credit || credit.preview) }
          : null;
      if (method === "credit") {
        setCreditDialogOpen(false);
        // Lo que dejó a cuenta en efectivo entra al cajón.
        if (credit.creditPaid > 0 && credit.creditPaidMethod === "cash") {
          window.api.invoke("open-cash-drawer").catch(() => {});
        }
      }
      lastSaleFolioRef.current = result.folio || null;
      // Sin Host no se avisa en cada venta: el indicador de la barra y el
      // aviso flotante de sincronización ya lo dicen una vez.
      if (method === "cash") {
        setWaitingDrawer(true);
      } else {
        setCart([]);
        setCustomer(null, null);
        setPaymentMethod(lastSavedPaymentMethod());
        setCashDialogOpen(false);
        setCashAmount("");
        setBarcode("");
      }
      window.dispatchEvent(new CustomEvent("sale-registered"));
      showNotification("Venta registrada exitosamente", "success");
      const warnings = Array.isArray(result.warnings) ? result.warnings : [];
      const stockWarns = warnings.filter((w) => w && w.code === "STOCK_NEGATIVE");
      const custWarns = warnings.filter((w) => w && w.code === "CUSTOMER_NOT_FOUND");
      if (stockWarns.length > 0) {
        const detail = stockWarns
          .map((w) => `«${w.name}» quedó con stock ${w.stock_after} en el sistema`)
          .join(". ");
        showNotification(`${detail}. Ajusta el inventario.`, "warning");
      }
      if (custWarns.length > 0) {
        showNotification("Cliente no encontrado; la venta se guardó sin cliente.", "warning");
      }
      try {
        const printEnabled = await window.api.invoke("get-setting", "print_enabled");
        if (printEnabled === "false") {
          window.api
            .invoke("open-cash-drawer")
            .catch((e) => console.error("[DRAWER]", e));
          return;
        }
        setPrinting(true);
        try {
          const paperWidthMm = await window.api.invoke(
            "get-setting",
            "paper_width_mm",
          );
          const text = generateReceiptHTML(method, paperWidthMm, creditInfo, result.recharges);
          // Para "Imprimir último ticket" en la paleta (Ctrl+K).
          try {
            sessionStorage.setItem("lastReceiptHtml", text);
          } catch {}
          const printResult = await window.api.invoke("print-receipt", text);
          if (printResult?.success) {
            // Si la impresora configurada no existía en este equipo, el main
            // cayó a la predeterminada del sistema: avisar al cajero.
            if (printResult.fellBack) {
              showNotification(
                `La impresora configurada no está disponible; se imprimió en «${printResult.printer}».`,
                "warning",
              );
            }
            // Fiado: segunda copia para que el cliente la firme.
            if (method === "credit") {
              await window.api.invoke("print-receipt", text);
            }
            if (method === "card" || method === "transfer") {
              const setting = await window.api.invoke(
                "get-setting",
                "print_two_tickets",
              );
              if (setting === "true") {
                await window.api.invoke(
                  "print-receipt",
                  generateReceiptHTML(method, paperWidthMm, null, result.recharges),
                );
              }
            }
          } else {
            console.error("[PRINT]", printResult?.error);
            showNotification(
              printResult?.error || "No se pudo imprimir el ticket",
              "error",
            );
          }
        } catch (e) {
          console.error("[PRINT]", e);
          showNotification("No se pudo imprimir el ticket", "error");
        }
        setPrinting(false);
      } catch (e) {
        console.error("[PRINT]", e);
      }
    } else {
      showNotification(result.error || "Error al registrar la venta", "error");
    }
  };

  const handleCreditConfirm = async (credit) => {
    setCreditBusy(true);
    try {
      await processSale("credit", credit);
    } finally {
      setCreditBusy(false);
    }
  };

  // Sin cliente con fiado no puede quedar "Fiado" seleccionado.
  useEffect(() => {
    if (paymentMethod === "credit" && (rechargeLine || !features.credit || !customer?.credit_enabled)) {
      setPaymentMethod(lastSavedPaymentMethod());
    }
  }, [paymentMethod, customer, features.credit, rechargeLine]);

  // Ajustes de la tienda, del ticket y del POS. Se releen al montar y cada
  // vez que cambian (guardados aquí, o replicados desde el Host en una caja).
  const loadSettings = useCallback(async () => {
    try {
      const name = await window.api.invoke("get-setting", "store_name");
      const website = await window.api.invoke("get-setting", "store_website");
      const logo = await window.api.invoke("get-setting", "store_logo");
      const headerNote = await window.api.invoke(
        "get-setting",
        "print_header_note"
      );
      const footerNote = await window.api.invoke(
        "get-setting",
        "print_footer_note"
      );
      const roundingEnabled = await window.api.invoke(
        "get-setting",
        "rounding_enabled"
      );
      const roundingMode = await window.api.invoke(
        "get-setting",
        "rounding_mode"
      );
      const saleWithoutStock = await window.api.invoke(
        "get-setting",
        "sale_without_stock"
      );
      if (name)
        setStoreSettings((prev) => ({ ...prev, name: name.toUpperCase() }));
      if (website) setStoreSettings((prev) => ({ ...prev, website }));
      if (logo) {
        const trimmed = await prepareTicketLogo(logo);
        setStoreSettings((prev) => ({ ...prev, logo: trimmed }));
      }
      setReceiptNotes({
        header: headerNote || "",
        footer: footerNote || "",
      });
      if (roundingEnabled !== null || roundingMode !== null) {
        applyRoundingConfig(
          roundingEnabled === null ? true : roundingEnabled !== "false",
          roundingMode === null ? "0.50" : roundingMode
        );
      }
      allowSaleWithoutStock = saleWithoutStock === "true";
    } catch (e) {}
  }, []);
  useDbChanges(loadSettings, ["settings"]);

  useEffect(() => {
    loadSettings();

    const handleSettingsUpdated = (event) => {
      const { storeName, storeLogo } = event.detail || {};
      if (storeName) setStoreSettings((prev) => ({ ...prev, name: storeName.toUpperCase() }));
      if (typeof storeLogo === "string") setStoreSettings((prev) => ({ ...prev, logo: storeLogo }));
    };
    const handlePosSettingsUpdated = (event) => {
      const { roundingEnabled, roundingMode, saleWithoutStock } =
        event.detail || {};
      if (roundingEnabled !== undefined || roundingMode !== undefined) {
        applyRoundingConfig(
          roundingEnabled === undefined ? roundEnabled : roundingEnabled,
          roundingMode === undefined ? roundStep : roundingMode
        );
      }
      if (saleWithoutStock !== undefined) {
        allowSaleWithoutStock = saleWithoutStock === true;
      }
    };
    window.addEventListener("storeSettingsUpdated", handleSettingsUpdated);
    window.addEventListener("posSettingsUpdated", handlePosSettingsUpdated);
    return () => {
      window.removeEventListener("storeSettingsUpdated", handleSettingsUpdated);
      window.removeEventListener("posSettingsUpdated", handlePosSettingsUpdated);
    };
  }, [loadSettings]);

  useEffect(() => {
    cartRef.current = cart;
    processSaleRef.current = processSale;
  }, [cart, processSale]);

  useEffect(() => {
    if (cart.length === 0) {
      setSelectedCartItemIndex(-1);
      setFocusZone("search");
    }
  }, [cart.length]);

  const cartOpsRef = useRef(null);

  useEffect(() => {
    const handleKeyDown = (e) => {
      const barcodeInput = document.getElementById("barcode-input");
      const isBarcodeFocused = document.activeElement?.id === "barcode-input";
      const el = e.target;
      const isEditable =
        el?.tagName === "INPUT" ||
        el?.tagName === "TEXTAREA" ||
        el?.tagName === "SELECT" ||
        el?.isContentEditable;
      const isEnter = e.key === "Enter";
      const isModalExiting = !!document.querySelector(
        '[data-state="closed"].dialog-content',
      );
      const isInteractiveTarget = isEditable || el?.tagName === "BUTTON";
      const now = Date.now();
      const saleKeyLocked = isEnter && now < saleKeyLockRef.current;

      // Cualquier diálogo abierto (incluido el de cliente, que antes no estaba)
      // o una impresión/cobro en curso invalidan todos los atajos de función.
      const anyDialogOpen =
        cashDialogOpen ||
        discountDialog.open ||
        boxChoiceDialog.open ||
        weightDialog.open ||
        manualProductModalOpen ||
        qtyDialogOpen ||
        customerDialogOpen ||
        !!document.querySelector(
          '[data-state="open"].dialog-content, [data-state="open"].sheet-content-right',
        );

      if (anyDialogOpen || printing || saleBusyRef.current) {
        if (isEnter || e.key === "Escape")
          saleKeyLockRef.current = now + 200;
        return;
      }

      if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "u" &&
          lastCapture?.cartId === carts[activeIndex]?.id) {
        e.preventDefault();
        setBoxChoiceDialog({
          open: true,
          product: lastCapture.product,
          qty: lastCapture.qty,
          currentFormat: lastCapture.format,
          replaceLast: true,
        });
        return;
      }

      if (!isBarcodeFocused && !isEditable && !e.ctrlKey && !e.metaKey) {
        if (e.key === "F5") {
          e.preventDefault();
          barcodeInput?.focus();
          return;
        }
        if (e.key.length === 1 && /[\w\d]/.test(e.key) && !e.ctrlKey && !e.metaKey) {
          e.preventDefault();
          barcodeInput?.focus();
          setBarcode((prev) => prev + e.key);
          return;
        }
      }

      if (e.key === "F8" &&
        cartRef.current.length > 0 &&
        !saleKeyLocked &&
        !isInteractiveTarget) {
        e.preventDefault();
        if (paymentMethod === "cash") {
          saleKeyLockRef.current = now + 600;
          setCashDialogOpen(true);
        } else if (paymentMethod) {
          saleKeyLockRef.current = now + 600;
          processSaleRef.current(paymentMethod);
        } else {
          showNotification(
            "Seleccione un método de pago en el carrito",
            "warning",
          );
        }
      }
      if (e.key === "F4") {
        e.preventDefault();
        const lastItem = cartRef.current?.[cartRef.current.length - 1];
        if (lastItem && !lastItem.isWeightItem) {
          cartOpsRef.current?.updateQuantity(lastItem, 1);
        }
      }
      if (e.key === "F3") {
        e.preventDefault();
        const lastItem = cartRef.current?.[cartRef.current.length - 1];
        if (lastItem && !lastItem.isWeightItem) {
          cartOpsRef.current?.updateQuantity(lastItem, -1);
        }
      }
      if (e.key === "q" && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        document.getElementById("barcode-input")?.focus();
        setFocusZone("search");
      }
      if (e.key === "r" && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        navigate("/servicios");
      }
      if (e.key === "F2") {
        e.preventDefault();
        setManualProductModalOpen(true);
      }
      if (e.key === "F9") {
        e.preventDefault();
        setQtyInput(pendingQty === 1 ? "" : String(pendingQty));
        setQtyDialogOpen(true);
      }
      if (e.key === "F7") {
        e.preventDefault();
        const cart = cartRef.current;
        if (cart.length > 0) {
          const lastItem = cart[cart.length - 1];
          cartOpsRef.current?.removeFromCart(lastItem);
        }
      }
      if (e.key === "F6") {
        e.preventDefault();
        const eligible = cartRef.current.filter(canManualDiscount);
        if (eligible.length === 0) {
          showNotification(
            "No hay productos con descuento manual en el carrito",
            "info",
          );
          return;
        }
        const currentIdx = eligible.findIndex(
          (i) => lineKeyOf(i) === lastDiscountItemKeyRef.current,
        );
        const next = currentIdx === -1 ? 0 : (currentIdx + 1) % eligible.length;
        const target = eligible[next];
        lastDiscountItemKeyRef.current = lineKeyOf(target);
        setDiscountValue(
          target.discount > 0 ? String(target.discount.toFixed(2)) : "",
        );
        setDiscountDialog({ open: true, item: target });
      }
      if (e.key === "F11") {
        e.preventDefault();
        if (now < saleKeyLockRef.current) return;
        if (cartRef.current.length > 0) {
          showNotification(
            "Termina la venta actual antes de cerrar la caja",
            "warning",
          );
          return;
        }
        saleKeyLockRef.current = now + 600;
        localStorage.setItem("eodPendingAction", "close-register");
        navigate("/end-of-day");
      }
      if (e.key === "F10") {
        e.preventDefault();
        if (now < saleKeyLockRef.current) return;
        // Mismo criterio que F11: no abrir un corte de caja con la venta a medias.
        if (cartRef.current.length > 0) {
          showNotification(
            "Termina la venta actual antes de registrar una salida de dinero",
            "warning",
          );
          return;
        }
        saleKeyLockRef.current = now + 600;
        localStorage.setItem("eodPendingAction", "withdraw");
        navigate("/end-of-day");
      }

      if (e.key === "Tab") {
        e.preventDefault();
        if (focusZone === "search" && cartRef.current.length > 0) {
          setFocusZone("cart");
          setSelectedCartItemIndex(0);
          document.getElementById("barcode-input")?.blur();
        } else if (focusZone === "cart" || focusZone === "payment") {
          setSelectedCartItemIndex(-1);
          setFocusZone("search");
          document.getElementById("barcode-input")?.focus();
        }
      }

      if (e.key === "Escape" && !isEditable) {
        if (focusZone === "cart" || focusZone === "payment") {
          e.preventDefault();
          setSelectedCartItemIndex(-1);
          setFocusZone("search");
          document.getElementById("barcode-input")?.focus();
        } else if (document.activeElement?.id !== "barcode-input") {
          e.preventDefault();
          const now = Date.now();
          if (now - lastEscRef.current < 400) {
            cartOpsRef.current?.setCart([]);
            setLastCapture(null);
            cartOpsRef.current?.setPaymentMethod("");
            showNotification("Carrito limpiado", "success");
          }
          lastEscRef.current = now;
        }
      }

      if (focusZone === "cart" && cartRef.current.length > 0) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          if (selectedCartItemIndex >= cartRef.current.length - 1) {
            setFocusZone("payment");
          } else {
            setSelectedCartItemIndex((prev) => prev + 1);
          }
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setSelectedCartItemIndex((prev) =>
            prev > 0 ? prev - 1 : cartRef.current.length - 1,
          );
        }
        if (e.key === "ArrowRight") {
          e.preventDefault();
          const item = cartRef.current[selectedCartItemIndex];
          if (item && !item.isWeightItem) {
            cartOpsRef.current?.updateQuantity(item, 1);
          }
        }
        if (e.key === "ArrowLeft") {
          e.preventDefault();
          const item = cartRef.current[selectedCartItemIndex];
          if (item && !item.isWeightItem) {
            cartOpsRef.current?.updateQuantity(item, -1);
          }
        }
        if (e.key === "Enter" &&
          !isBarcodeFocused &&
          paymentMethod &&
          !saleKeyLocked &&
          !isInteractiveTarget &&
          !isModalExiting) {
          e.preventDefault();
          saleKeyLockRef.current = now + 600;
          if (paymentMethod === "cash") {
            setCashDialogOpen(true);
          } else {
            processSaleRef.current(paymentMethod);
          }
        }
      }

      if (focusZone === "payment") {
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          setFocusZone("cart");
          setSelectedCartItemIndex(cartRef.current.length - 1);
        }
if (e.key === "Tab" && !isEditable) {
          e.preventDefault();
          setFocusZone("search");
          document.getElementById("barcode-input")?.focus();
        }
        if (e.key === "ArrowRight") {
          e.preventDefault();
          cartOpsRef.current?.setPaymentMethod((prev) =>
            prev === "cash" ? "card" : prev === "card" ? "transfer" : "cash",
          );
        }
        if (e.key === "ArrowLeft") {
          e.preventDefault();
          cartOpsRef.current?.setPaymentMethod((prev) =>
            prev === "cash" ? "transfer" : prev === "transfer" ? "card" : "cash",
          );
        }
        if (e.key === "Enter" &&
          !isBarcodeFocused &&
          !saleKeyLocked &&
          !isInteractiveTarget &&
          !isModalExiting) {
          e.preventDefault();
          saleKeyLockRef.current = now + 600;
          if (paymentMethod === "cash") {
            setCashDialogOpen(true);
          } else if (paymentMethod) {
            processSaleRef.current(paymentMethod);
          }
        }
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [
    paymentMethod,
    navigate,
    focusZone,
    selectedCartItemIndex,
    lastCapture,
    carts,
    activeIndex,
    cashDialogOpen,
    discountDialog.open,
    boxChoiceDialog.open,
    weightDialog.open,
    manualProductModalOpen,
    qtyDialogOpen,
    customerDialogOpen,
    printing,
    pendingQty,
  ]);

  // Publica si hay una venta en curso para que los atajos globales sensibles
  // (F12 = cerrar sesión en Layout) puedan pedir confirmación.
  useEffect(() => {
    setSaleInProgress(cart.length > 0);
    return () => setSaleInProgress(false);
  }, [cart.length]);

  useEffect(() => {
    if (!weightDialog.open || !weightDialog.product) return;
    // Caja sin báscula: el peso se captura a mano, sin tocar el puerto.
    if (!isScaleEnabled()) return;
    let cancelled = false;

    manualWeightRef.current = false;
    setScaleLive(null);

    // Si el cajero escribe un peso a mano, la báscula ya no lo sobrescribe.
    const unsub = window.api.on("weight-update", (data) => {
      if (cancelled || manualWeightRef.current) return;
      if (data.overload) {
        setScaleLive({ stable: false, overload: true });
        return;
      }
      if (data.weight >= 0) setWeightAmount(data.weight.toFixed(3));
      setScaleLive({ stable: data.stable !== false, overload: false });
    });

    (async () => {
      try {
        const cfg = getScaleConfig();
        if (!cfg.port) return;
        await window.api.invoke(
          "start-weight-stream",
          cfg.port,
          toDriverConfig(cfg),
        );
      } catch (e) {}
    })();

    return () => {
      cancelled = true;
      unsub();
      setScaleLive(null);
      window.api.invoke("stop-weight-stream");
    };
  }, [weightDialog.open, weightDialog.product]);

  useEffect(() => {
    const searchQuery = barcode.replace(/^\d+\*/g, "");
    if (/^CLI-/i.test(searchQuery)) {
      setSearchResults([]);
      setShowSuggestions(false);
      setIsSearching(false);
      setSearchTimedOut(false);
      return;
    }
    const isNumeric = /^\d+$/.test(searchQuery);
    const minChars = isNumeric ? 5 : 3;
    if (searchQuery.length < minChars) {
      setSearchResults([]);
      setShowSuggestions(false);
      setIsSearching(false);
      setSearchTimedOut(false);
      return;
    }

    let cancelled = false;
    const runSearch = async () => {
      setIsSearching(true);
      setSearchTimedOut(false);
      setShowSuggestions(false);
      const timeout = setTimeout(() => {
        if (cancelled) return;
        setIsSearching(false);
        setSearchTimedOut(true);
      }, 3000);
      try {
        const products = await window.api.invoke("search-products", searchQuery);
        if (cancelled) return;
        clearTimeout(timeout);
        setSearchResults(products);
        setShowSuggestions(products.length > 0);
        setIsSearching(false);
      } catch (e) {
        if (cancelled) return;
        clearTimeout(timeout);
        setSearchResults([]);
        setShowSuggestions(false);
        setIsSearching(false);
      }
    };

    const debounceTimer = setTimeout(runSearch, 200);
    return () => {
      cancelled = true;
      clearTimeout(debounceTimer);
    };
    // catalogVersion: si el catálogo cambia con la búsqueda abierta, se vuelve
    // a consultar para que el precio/stock mostrados no queden viejos.
  }, [barcode, catalogVersion]);

  useEffect(() => {
    if (selectedSuggestionIndex < 0) return;
    const el =
      suggestionListRef.current?.querySelectorAll("[data-suggestion-idx]")[
        selectedSuggestionIndex
      ];
    el?.scrollIntoView({ block: "nearest" });
  }, [selectedSuggestionIndex, searchResults]);

  const showNotification = useCallback(
    (message, severity = "info") => {
      notify(message, severity);
    },
    [notify],
  );

  useEffect(() => {
    const quoteRows = location.state?.quoteToSell;
    const quoteId = location.state?.quoteId || location.key;
    if (!Array.isArray(quoteRows) || quoteRows.length === 0) {
      loadedQuoteRef.current = null;
      pendingQuoteRef.current = null;
      return;
    }
    if (loadedQuoteRef.current === quoteId) return;
    if (cart.length > 0) {
      if (pendingQuoteRef.current !== quoteId) {
        pendingQuoteRef.current = quoteId;
        newSale();
      }
      return;
    }
    loadedQuoteRef.current = quoteId;
    pendingQuoteRef.current = null;
    setLastCapture(null);
    setCart(quoteRows);
    setPaymentMethod("cash");
    setCustomer(null, null);
    showNotification("Cotización cargada. Revisa el carrito y cobra para abrir la caja.", "success");
    navigate("/", { replace: true, state: null });
  }, [location.state, location.key, cart.length, newSale, setCart, setPaymentMethod, setCustomer, navigate, showNotification]);

  const repriceCart = (nextPricing) => {
    setCart((prev) =>
      prev.map((it) => {
        if (it.isManual || it.quotePriceLocked || typeof it.id !== "number") return it;
        const catalog = it.catalogPrice ?? it.price;
        const special = customerPriceForLine(it, nextPricing, {
          isBox: it.isBoxItem,
          isPack: it.isPackItem,
        });
        const base = special ?? catalog;
        const customerPriced = special != null;
        if (base === it.price && customerPriced === !!it.customerPriced) return it;
        return {
          ...it,
          price: base,
          customerPriced,
          finalPrice: customerPriced
            ? base
            : calcFinalPrice(base, it.discount_percent),
        };
      }),
    );
  };

  const selectCustomer = async (found) => {
    try {
      const res = await window.api.invoke("get-customer-pricing", found.id);
      if (!res.success || !res.customer) {
        showNotification("Cliente no encontrado", "error");
        return;
      }
      const nextPricing = {
        exceptions: res.exceptions || {},
        tierPrices: res.tierPrices || {},
      };
      setCustomer(res.customer, nextPricing);
      repriceCart(nextPricing);
      window.api.invoke("touch-customer", res.customer.id);
      showNotification(`${res.customer.name} seleccionado`, "success");
    } catch {
      showNotification("No se pudo cargar el cliente", "error");
    }
  };

  const clearCustomer = () => {
    setCustomer(null, null);
    repriceCart(null);
  };

  // Clientes apagado en Funciones: un carrito que ya tenía cliente lo
  // soltaría oculto pero seguiría cobrando su precio especial y la venta
  // quedaría a su nombre. Se quita y los precios vuelven a los normales.
  const clearCustomerRef = useRef(clearCustomer);
  clearCustomerRef.current = clearCustomer;
  useEffect(() => {
    if (!features.customers && customer) clearCustomerRef.current();
  }, [features.customers, customer]);

  const checkRegisterOpen = async () => {
    try {
      const res = await window.api.invoke("get-cash-register-status", {
        cashierId: cashier?.id,
        role: cashier?.role,
      });
      if (res.success && res.register) lastRegisterRef.current = res.register;
      return !!(res.success && res.register && res.register.status === "open");
    } catch {
      return false;
    }
  };

  const warnRegisterClosed = () => {
    const now = Date.now();
    if (now - lastRegisterWarnRef.current < 5000) return;
    lastRegisterWarnRef.current = now;
    notify("Abre la caja para completar la venta", "warning");
  };

  const clearSearch = () => {
    setBarcode("");
    setShowSuggestions(false);
    setSelectedSuggestionIndex(-1);
    refocusBarcode();
  };

  const addProductToCart = (product, qtyOverride) => {
    checkRegisterOpen().then((open) => {
      if (!open) warnRegisterClosed();
    });
    const qty = qtyOverride ?? pendingQty;
    if (product.sale_unit === "weight" && !product.isManual) {
      setPendingQty(1);
      setWeightAmount("");
      setWeightDialog({ open: true, product });
      return;
    }
    if (
      (isContainerUnit(product.sale_unit) || product.pack_qty > 0) &&
      !product.isManual
    ) {
      setPendingQty(1);
      const result = addPresentation(cartRef.current, product, "piece", qty, pricing, {
        allowWithoutStock: allowSaleWithoutStock,
      });
      if (result.error) {
        showNotification(result.error, "warning");
        refocusBarcode();
        return;
      }
      cartRef.current = result.cart;
      setCart(result.cart);
      setLastCapture({ product, qty, format: "piece", cartId: carts[activeIndex]?.id });
      setCartFlashKey(lineKeyOf({ ...product, isBoxItem: false, isPackItem: false }));
      clearSearch();
      return;
    }
    setLastCapture(null);
    const special = customerPriceForLine(product, pricing);
    const basePrice = special ?? product.price;
    const effectivePrice =
      special ?? calcFinalPrice(basePrice, product.discount_percent);
    const productWithDiscount = {
      ...product,
      price: basePrice,
      finalPrice: effectivePrice,
      catalogPrice: product.price,
      customerPriced: special != null,
    };

    if (product.isManual) {
      setCart((prev) => {
        const existingIndex = prev.findIndex(
          (item) => item.id === product.id || item.name === product.name,
        );
        if (existingIndex !== -1) {
          const updatedCart = [...prev];
          updatedCart[existingIndex] = {
            ...updatedCart[existingIndex],
            quantity: updatedCart[existingIndex].quantity + qty,
          };
          return updatedCart;
        }
        return [...prev, { ...productWithDiscount, quantity: qty }];
      });
      if (qty !== 1) setPendingQty(1);
      setCartFlashKey(lineKeyOf(product));
      clearSearch();
      return;
    }
    if (!allowSaleWithoutStock && product.stock <= 0) {
      showNotification("Producto sin stock", "error");
      return;
    }
    if (
      !allowSaleWithoutStock &&
      product.stock - committedStockFor(product, cartRef.current) < 1
    ) {
      showNotification("Stock insuficiente", "warning");
      return;
    }
    setCart((prev) => {
      const existingIndex = prev.findIndex((item) => item.id === product.id);
      if (existingIndex !== -1) {
        const updatedCart = [...prev];
        updatedCart[existingIndex] = {
          ...updatedCart[existingIndex],
          quantity: updatedCart[existingIndex].quantity + qty,
        };
        return updatedCart;
      }
      return [...prev, { ...productWithDiscount, quantity: qty }];
    });
    if (qty !== 1) setPendingQty(1);
    setCartFlashKey(lineKeyOf(productWithDiscount));
    clearSearch();
  };

  const confirmWeightProduct = () => {
    const { product } = weightDialog;
    const kg = parseFloat(weightAmount) || 0;
    if (kg <= 0) return;
    if (
      !allowSaleWithoutStock &&
      product.stock - committedStockFor(product, cartRef.current) < kg
    ) {
      setWeightDialog({ open: false, product: null });
      setWeightAmount("");
      refocusBarcode();
      showNotification("Stock insuficiente", "warning");
      return;
    }
    const weightSpecial = customerPriceForLine(product, pricing);
    const weightBase = weightSpecial ?? product.price;
    const effectivePrice =
      weightSpecial ?? calcFinalPrice(weightBase, product.discount_percent);
    const productWithWeight = {
      ...product,
      price: weightBase,
      finalPrice: effectivePrice,
      catalogPrice: product.price,
      customerPriced: weightSpecial != null,
      quantity: kg,
      isWeightItem: true,
    };
    setCart((prev) => {
      const existingIndex = prev.findIndex(
        (item) => item.id === product.id && item.isWeightItem,
      );
      if (existingIndex !== -1) {
        const updatedCart = [...prev];
        updatedCart[existingIndex] = {
          ...updatedCart[existingIndex],
          quantity: Math.round((updatedCart[existingIndex].quantity + kg) * 1000) / 1000,
        };
        return updatedCart;
      }
      return [...prev, productWithWeight];
    });
    setWeightDialog({ open: false, product: null });
    setWeightAmount("");
    clearSearch();
  };

  const confirmBoxChoice = (choice) => {
    const { product, qty = 1, replaceLast = false, currentFormat = "piece" } = boxChoiceDialog;
    if (!product) return false;
    if (replaceLast && (lastCapture?.cartId !== carts[activeIndex]?.id ||
        lastCapture.product.id !== product.id || lastCapture.format !== currentFormat ||
        lastCapture.qty !== qty)) {
      showNotification("La última captura ya cambió; vuelve a escanear el producto", "warning");
      return false;
    }
    const result = addPresentation(cartRef.current, product, choice, qty, pricing, {
      replace: replaceLast ? { format: currentFormat, qty } : null,
      allowWithoutStock: allowSaleWithoutStock,
    });
    if (result.error) {
      showNotification(result.error, "warning");
      return false;
    }
    cartRef.current = result.cart;
    setCart(result.cart);
    setLastCapture(replaceLast
      ? { ...lastCapture, format: choice }
      : null);
    setBoxChoiceDialog({ open: false, product: null });
    clearSearch();
    return true;
  };

  const handleBarcodeSubmit = async (event) => {
    const rawValue = event.target?.value ?? barcode;
    const trimmedValue = rawValue.trim();
    if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      if (trimmedValue === "") return;
      setShowSuggestions(false);
      const { qty, rest } = parseQtyPrefix(trimmedValue);
      if (rest === "") {
        setBarcode("");
        setSelectedSuggestionIndex(-1);
        showNotification("Producto no encontrado", "error");
        return;
      }
      if (features.customers && /^CLI-/i.test(rest)) {
        setBarcode("");
        setSelectedSuggestionIndex(-1);
        const res = await window.api.invoke("get-customer-by-qr", rest);
        if (res.success && res.customer) {
          await selectCustomer(res.customer);
        } else {
          showNotification("Cliente no encontrado", "error");
        }
        return;
      }
      if (
        selectedSuggestionIndex >= 0 &&
        searchResults[selectedSuggestionIndex]
      ) {
        addProductToCart(searchResults[selectedSuggestionIndex], qty ?? undefined);
        return;
      }
      const { success, product } = await window.api.invoke(
        "get-product-by-barcode",
        rest,
      );
      if (success && product) {
        addProductToCart(product, qty ?? undefined);
      } else if (qty && searchResults.length > 0) {
        addProductToCart(searchResults[0], qty);
      } else {
        setBarcode("");
        setSelectedSuggestionIndex(-1);
        showNotification("Producto no encontrado", "error");
      }
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      event.stopPropagation();
      if (showSuggestions && searchResults.length > 0) {
        setSelectedSuggestionIndex((prev) =>
          prev < searchResults.length - 1 ? prev + 1 : 0,
        );
      }
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      if (showSuggestions && searchResults.length > 0) {
        setSelectedSuggestionIndex((prev) =>
          prev > 0 ? prev - 1 : searchResults.length - 1,
        );
      }
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setShowSuggestions(false);
      setSelectedSuggestionIndex(-1);
    }
  };

  // La venta no depende de esto: si falla, el producto ya va en el carrito.
  const saveManualToCatalog = async (name, price) => {
    try {
      const barcode = await window.api
        .invoke("get-next-barcode")
        .catch(() => `2${Date.now()}`);
      const res = await window.api.invoke("add-product", {
        barcode,
        name,
        brand: "Sin marca",
        price,
        stock: 0,
        cost_price: 0,
        sale_unit: "piece",
      });
      if (!res?.success) throw new Error(res?.error);
      showNotification(`${name} guardado en el catálogo`, "success");
    } catch {
      showNotification(`No se pudo guardar ${name} en el catálogo`, "warning");
    }
  };

  const handleManualProduct = ({ saveToCatalog = false } = {}) => {
    if (manualProduct.name && manualProduct.price) {
      const newProduct = {
        id: `manual-${Date.now()}`,
        name: manualProduct.name,
        price: parseFloat(manualProduct.price),
        finalPrice: parseFloat(manualProduct.price),
        discount_percent: 0,
        has_discount: 0,
        barcode: "SIN CÓDIGO",
        stock: 999,
        isManual: true,
      };
      addProductToCart(newProduct);
      if (saveToCatalog) {
        saveManualToCatalog(
          manualProduct.name.trim(),
          parseFloat(manualProduct.price),
        );
      }
      setManualProduct({ name: "", price: "" });
      setManualProductModalOpen(false);
      refocusBarcode();
    }
  };

  const refocusBarcode = () => {
    setTimeout(() => {
      document.getElementById("barcode-input")?.focus();
    }, 150);
  };

  const resetSearchState = () => {
    setBarcode("");
    setShowSuggestions(false);
    setSelectedSuggestionIndex(-1);
    setSelectedCartItemIndex(-1);
    setFocusZone("search");
  };

  const handleNewSale = () => {
    setLastCapture(null);
    newSale();
    resetSearchState();
    refocusBarcode();
  };

  const handleSwitchCart = (index) => {
    setLastCapture(null);
    switchCart(index);
    resetSearchState();
    refocusBarcode();
  };

  const handleCancelCart = (index) => {
    setLastCapture(null);
    cancelCart(index);
    resetSearchState();
    refocusBarcode();
  };

  const updateQuantity = useCallback((item, delta) => {
    setLastCapture(null);
    if (item.recharge) {
      if (delta < 0) setCart((items) => items.filter((line) => line.id !== item.id));
      return;
    }
    setCart((prev) =>
      prev
        .map((it) => {
          if (
            it.id !== item.id ||
            it.isBoxItem !== item.isBoxItem ||
            it.isPackItem !== item.isPackItem
          )
            return it;
          const step = it.isWeightItem ? 0.1 : 1;
          // Kilos con 3 decimales: 2.4 + 0.1 en JS da 2.5000000000000004.
          const newQty = Math.round((it.quantity + delta * step) * 1000) / 1000;
          if (newQty <= 0) return null;
          if (delta > 0 && !canIncreaseLine(prev, it, newQty - it.quantity, allowSaleWithoutStock)) {
            return it;
          }
          const qty = newQty;
          const disc = it.discount || 0;
          const fp =
            disc > 0 && qty > 0
              ? (it.price * qty - disc) / qty
              : it.finalPrice;
          return { ...it, quantity: qty, finalPrice: fp };
        })
        .filter(Boolean),
    );
  }, [setCart]);

  const removeFromCart = useCallback(
    (item) => {
      setLastCapture(null);
      setCart((prev) =>
        prev.filter(
          (it) =>
            it.id !== item.id ||
            it.isBoxItem !== item.isBoxItem ||
            it.isPackItem !== item.isPackItem,
        ),
      );
    },
    [setCart],
  );

  const removeWithCollapse = useCallback(
    (item) => {
      const key = lineKeyOf(item);
      setRemovingKeys((prev) => new Set(prev).add(key));
      window.setTimeout(() => {
        removeFromCart(item);
        setRemovingKeys((prev) => {
          const next = new Set(prev);
          next.delete(key);
          return next;
        });
      }, 240);
    },
    [removeFromCart],
  );

  useEffect(() => {
    cartOpsRef.current = { setCart, setPaymentMethod, updateQuantity, removeFromCart };
  }, [setCart, setPaymentMethod, updateQuantity, removeFromCart]);

  const applyDiscount = (item, amount) => {
    setCart((prev) =>
      prev.map((it) => {
        if (lineKeyOf(it) !== lineKeyOf(item)) return it;
        const qty = it.quantity || 1;
        const max = it.price * qty;
        const discount = Math.min(Math.max(parseFloat(amount) || 0, 0), max);
        const fp = discount > 0 ? (it.price * qty - discount) / qty : it.price;
        return { ...it, discount, finalPrice: fp };
      }),
    );
  };

  const clearDiscount = (item) => {
    setCart((prev) =>
      prev.map((it) => {
        if (lineKeyOf(it) !== lineKeyOf(item)) return it;
        const fp =
          it.discount_percent > 0 && !it.customerPriced
            ? calcFinalPrice(it.price, it.discount_percent)
            : it.price;
        return { ...it, discount: 0, finalPrice: fp };
      }),
    );
  };

  const openDiscountDialog = useCallback((item) => {
    lastDiscountItemKeyRef.current = lineKeyOf(item);
    setDiscountValue(item.discount > 0 ? String(item.discount.toFixed(2)) : "");
    setDiscountDialog({ open: true, item });
  }, []);

  const onSelectItem = useCallback((i) => {
    setSelectedCartItemIndex(i);
    setFocusZone("cart");
  }, []);

  const handleDiscountApply = () => {
    const item = discountDialog.item;
    if (!item) return;
    const amount = parseFloat(discountValue);
    const max = item.price * item.quantity;
    if (isNaN(amount) || amount <= 0 || amount > max) return;
    applyDiscount(item, discountValue);
    setDiscountDialog({ open: false, item: null });
  };

  // Paleta (Ctrl+K) → "Agregar al carrito": deja el producto en
  // window.__paletteAddProduct y avisa; si la terminal aún no estaba montada,
  // lo toma al montarse.
  const addToCartRef = useRef(null);
  addToCartRef.current = addProductToCart;
  useEffect(() => {
    const take = () => {
      const p = window.__paletteAddProduct;
      if (!p) return;
      window.__paletteAddProduct = null;
      addToCartRef.current?.(p);
    };
    take();
    window.addEventListener("palette-add-product", take);
    return () => window.removeEventListener("palette-add-product", take);
  }, []);

  const handlePayClick = (method) => {
    if (method !== paymentMethod) {
      setPaymentMethod(method);
      // "Fiado" depende del cliente: no se recuerda como método preferido.
      if (method === "credit") return;
      try {
        localStorage.setItem("lastPaymentMethod", method);
      } catch {}
    } else {
      setPaymentMethod("");
    }
  };

  const handleCashConfirm = () => {
    processSale("cash");
  };

  const handleDrawerDone = () => {
    setLastCapture(null);
    setWaitingDrawer(false);
    setCashDialogOpen(false);
    setCart([]);
    setCustomer(null, null);
    setPaymentMethod(lastSavedPaymentMethod());
    setCashAmount("");
    setBarcode("");
    refocusBarcode();
  };

  const generateReceiptHTML = (method, paperWidthMm, creditInfo, recharges = []) => {
    const isCash = method === "cash";
    const effTotal = isCash ? cashTotal : total;
    const receiptSubtotal = isCash ? cashSubtotal : subtotal;
    const receiptDiscount = isCash ? cashDiscountTotal : cartSummary.discountTotal;
    const showDiscounts = receiptDiscount >= 0.005;
    let rechargeIndex = 0;
    const items = pricedCart.map((item) => {
      const recharge = item.recharge ? recharges[rechargeIndex++] : null;
      const promo = linePromo(item);
      const fp = lineUnitPrice(item, item.quantity);
      const lt = isCash ? cashLineTotal(item) : lineTotal(item, item.quantity);
      const unit = item.isWeightItem
        ? "kg"
        : item.isBoxItem
          ? unitLabels(item.sale_unit)?.short || "cj"
          : item.isPackItem
            ? "pq"
            : "pza";
      const qtyDisplay = item.isWeightItem
        ? item.quantity.toFixed(3)
        : item.quantity;
      const name = recharge ? item.name :
        item.name.length > 24 ? item.name.substring(0, 22) + ".." : item.name;
      const bundleText =
        item.bundleUnits > 0
          ? item.bundleUnits < item.quantity
            ? `${item.bundleUnits} en paquete ${item.bundleLabel}`
            : `Paquete ${item.bundleLabel}`
          : null;
      const promoText = promoLabelOf(promo);
      const promoLabel = recharge
        ? [
          recharge.status === "applied" ? "Recarga aplicada" :
            recharge.status === "failed" ? `Por devolver ${serviceMoney(recharge.quote.totalCents)}` :
              "Recarga en verificación",
          recharge.transId || recharge.providerFolio,
        ].filter(Boolean).join(" · ") :
        [bundleText, promoText].filter(Boolean).join(" · ") || null;
      const discountParts = [];
      if (item.discount_percent > 0 && !item.customerPriced)
        discountParts.push(`-${item.discount_percent}%`);
      if (item.discount > 0) discountParts.push(`En caja −${fmtMoneyAbs(item.discount)}`);

      return {
        name,
        qtyDisplay,
        unit,
        unitPrice: fp,
        baseUnitPrice: item.price,
        lineTotal: lt,
        promoLabel,
        discountLabel: discountParts.join(" + ") || null,
      };
    });

    return buildReceiptHTML({
      store: storeSettings,
      headerNote: receiptNotes.header,
      footerNote: receiptNotes.footer,
      ticketNum: lastSaleFolioRef.current || Date.now().toString().slice(-6),
      date: new Date(),
      cashierName: cashier?.name || "Usuario Principal",
      items,
      subtotal: showDiscounts ? receiptSubtotal : effTotal,
      showDiscounts,
      discountTotal: receiptDiscount,
      total: effTotal,
      methodLabel:
        method === "card"
          ? "TARJETA"
          : method === "transfer"
            ? "TRANSFERENCIA"
            : method === "credit"
              ? "FIADO"
              : "EFECTIVO",
      isCash: method === "cash",
      credit: creditInfo
        ? {
            ...creditInfo,
            paidMethodLabel:
              { cash: "efectivo", card: "tarjeta", transfer: "transf." }[creditInfo.paidMethod] || "",
          }
        : null,
      paperWidthMm: paperWidthMm ?? 58,
      received: parseFloat(cashAmount) || 0,
      change: change || 0,
    });
  };

  return (
      <div className="vendia-terminal flex h-[calc(100vh-112px)] flex-col overflow-hidden">
      <ResizablePanelGroup
        orientation="horizontal"
        className={cn("flex-1 overflow-hidden", cartSide === "left" && "flex-row-reverse")}
      >
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-border bg-card shadow-sm">
        <CartTabs
          carts={carts}
          totals={openCartTotals}
          activeIndex={activeIndex}
          onNewSale={handleNewSale}
          onSwitch={handleSwitchCart}
          onCancel={handleCancelCart}
        />
        <SearchSection
          barcode={barcode}
          hasCartItems={hasCart}
          onBarcodeChange={setBarcode}
          onBarcodeKeyDown={handleBarcodeSubmit}
          pendingQty={pendingQty}
          onOpenServicios={() => navigate("/servicios")}
          searchResults={searchResults}
          showSuggestions={showSuggestions}
          selectedSuggestionIndex={selectedSuggestionIndex}
          isSearching={isSearching}
          searchTimedOut={searchTimedOut}
          suggestionListRef={suggestionListRef}
          onSuggestionClick={(product) => {
            const { qty } = parseQtyPrefix(barcode);
            addProductToCart(product, qty ?? undefined);
          }}
          onAddProduct={addProductToCart}
        />
        </div>
      </div>
      {hasCart && (
        <ResizableHandle
          withHandle
          target="next"
          reverse={cartSide === "left"}
          className="h-full w-2 bg-transparent"
        />
      )}
      <ResizablePanel
        defaultSize={effectiveCartWidth}
        minSize={0}
        maxSizeFraction={0.6}
        collapsed={!hasCart}
        onResizeEnd={handleCartResize}
        className="flex flex-col shrink-0 overflow-hidden rounded-xl border border-border bg-card shadow-sm data-[collapsed]:invisible data-[collapsed]:border-0 data-[collapsed]:shadow-none"
      >
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <span
              className={cn(
                "flex h-9 w-9 shrink-0 items-center justify-center rounded-lg transition-colors",
                focusZone === "cart"
                  ? "bg-primary text-primary-foreground"
                  : "bg-primary/10 text-primary",
              )}
            >
              <ShoppingCart size={18} />
            </span>
            <span
              className={cn(
                "truncate font-bold text-base",
                focusZone === "cart" ? "text-primary" : "text-foreground",
              )}
            >
              Carrito
            </span>
            <span className="shrink-0 rounded-full bg-primary/10 px-2 py-0.5 text-[11px] font-bold tabular-nums text-primary">
              {cart.length}
            </span>
          </div>
          <ShadButton
            variant="ghost"
            size="icon-sm"
            aria-label="Vaciar carrito"
            onClick={() => {
              setLastCapture(null);
              setCart([]);
            }}
            className="h-9 w-9 shrink-0 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
          >
            <Trash2 size={18} />
          </ShadButton>
        </div>

        {/* Cliente de la venta: visible antes de agregar artículos. */}
          {features.customers && (
          <div className="border-b border-border p-3">
            {customer ? (
              <div className="flex h-11 items-center justify-between gap-2 rounded-lg border border-primary/40 bg-primary/10 px-3">
                <span className="min-w-0 truncate text-sm font-semibold text-foreground">
                  {customer.name}
                  {customer.tier_name && (
                    <span className="ml-2 rounded bg-primary/20 px-1.5 py-0.5 text-[11px] font-bold uppercase text-primary">
                      {customer.tier_name}
                    </span>
                  )}
                </span>
                <button
                  type="button"
                  onClick={clearCustomer}
                  title="Quitar cliente"
                  className="flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive"
                >
                  <X size={16} />
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setCustomerDialogOpen(true)}
                className="flex h-11 w-full cursor-pointer items-center justify-center gap-2 rounded-lg border border-dashed border-border text-sm font-semibold text-muted-foreground transition-colors hover:border-primary/50 hover:bg-primary/5 hover:text-primary"
              >
                <UserPlus size={18} />
                Cliente
              </button>
            )}
          </div>
          )}

<div className="min-h-0 flex-1 divide-y divide-border/70 overflow-auto">
          {cart.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center gap-3 px-6 py-8 text-center">
              <ShoppingCart size={32} strokeWidth={1.4} className="text-muted-foreground/60" />
              <div><p className="text-sm font-semibold">Tu venta empieza aquí</p><p className="mt-1 text-xs text-muted-foreground">Escanea o elige un producto para agregarlo.</p></div>
            </div>
          ) : (
            pricedCart.map((item, index) => {
              const lineKey = lineKeyOf(item);
              const removing = removingKeys.has(lineKey);
              return (
                <div
                  key={lineKey}
                  className={cn(
                    "grid transition-all duration-200 ease-out",
                    removing
                      ? "grid-rows-[0fr] opacity-40"
                      : "grid-rows-[1fr] opacity-100",
                  )}
                >
                  <div className="min-h-0 overflow-hidden">
                    <CartItem
                      item={item}
                      index={index}
                      isSelected={selectedCartItemIndex === index && focusZone === "cart"}
                      onSelect={onSelectItem}
                      onQuantityChange={updateQuantity}
                      onRemove={removeWithCollapse}
                      onDiscount={openDiscountDialog}
                      onChangeLastFormat={
                        lastCapture?.cartId === carts[activeIndex]?.id &&
                        lastCapture.product.id === item.id &&
                        (item.isBoxItem ? "box" : item.isPackItem ? "pack" : "piece") === lastCapture.format &&
                        item.quantity >= lastCapture.qty
                          ? () => setBoxChoiceDialog({
                              open: true,
                              product: lastCapture.product,
                              qty: lastCapture.qty,
                              currentFormat: lastCapture.format,
                              replaceLast: true,
                            })
                          : undefined
                      }
                      round={isCashPayment && !item.recharge ? roundCash : noRound}
                      flash={cartFlashKey === lineKeyOf(item)}
                    />
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* Espacio estable: cambiar de zona de teclado no desplaza productos. */}
        {hasCart && <div className="no-scrollbar flex h-11 shrink-0 items-center gap-2 overflow-x-auto border-t border-border/65 bg-muted/20 px-3" aria-label="Ayuda de teclado del carrito">
          {focusZone === "payment" ? <>
            <CartShortcut label="Método" keys={["←", "→"]} />
            <CartShortcut label="Cobrar" keys={["Enter"]} />
          </> : <>
            <CartShortcut label="Navegar" keys={["↑", "↓"]} />
            <CartShortcut label="Cantidad" keys={["←", "→"]} />
          </>}
        </div>}

        <div
          className="sticky bottom-0 z-20 border-t border-border px-2 pb-2 pt-3 shadow-[0_-8px_16px_-12px_rgba(0,0,0,0.10)] bg-gradient-to-t from-transparent via-card/60 to-card"
        >
          {/* Totales tipo ticket */}
          <div className="mb-2.5 flex flex-col gap-0.5">
            {displayDiscountTotal > 0 && (
              <>
                <div className="flex items-baseline justify-between">
                  <span className="text-sm font-medium text-muted-foreground">
                    Subtotal
                  </span>
                  <span className="text-base font-bold tabular-nums text-foreground">
                    {fmtMoney(displaySubtotal)}
                  </span>
                </div>
                <div className="flex items-baseline justify-between">
                  <span className="text-sm font-medium text-destructive">
                    Descuentos
                  </span>
                  <span className="text-base font-bold tabular-nums text-destructive">
                    -{fmtMoney(displayDiscountTotal)}
                  </span>
                </div>
                <div className="my-1.5 border-t border-dashed border-border" />
              </>
            )}
            <div className="flex items-end justify-between gap-3">
              <div className="flex flex-col">
                <span className="text-base font-semibold text-foreground">
                  Total
                </span>
                <span className="text-xs text-muted-foreground tabular-nums">
                  {itemCount}
                </span>
              </div>
              <span
                key={displayTotal}
                className="cart-total-pop inline-block text-5xl font-bold leading-none tracking-tight text-foreground tabular-nums"
              >
                {fmtMoney(displayTotal)}
              </span>
            </div>
          </div>

          {/* Métodos de pago */}
          <div
            className={cn(
              "mb-2 flex gap-0.5 rounded-xl bg-sidebar p-0.5 transition-all duration-150",
              focusZone === "payment"
                ? "ring-1 ring-foreground/25 ring-inset"
                : "ring-1 ring-transparent ring-inset",
            )}
          >
            <button
              type="button"
              onClick={() => handlePayClick("cash")}
              title="Efectivo"
              className={cn(
                "flex h-11 min-w-0 flex-1 cursor-pointer items-center justify-center rounded-lg border transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground/70",
                paymentMethod === "cash"
                  ? "vt-choice-selected bg-card text-foreground shadow-sm"
                  : "border-transparent bg-transparent text-foreground/70 hover:bg-card/70 hover:text-foreground",
              )}
            >
              <span className="text-sm font-bold leading-none">Efectivo</span>
            </button>

            <button
              type="button"
              onClick={() => handlePayClick("card")}
              title="Tarjeta"
              className={cn(
                "flex h-11 min-w-0 flex-1 cursor-pointer items-center justify-center rounded-lg border transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground/70",
                paymentMethod === "card"
                  ? "vt-choice-selected bg-card text-foreground shadow-sm"
                  : "border-transparent bg-transparent text-foreground/70 hover:bg-card/70 hover:text-foreground",
              )}
            >
              <span className="text-sm font-bold leading-none">Tarjeta</span>
            </button>

            <button
              type="button"
              onClick={() => handlePayClick("transfer")}
              title="Transferencia"
              className={cn(
                "flex h-11 min-w-0 flex-1 cursor-pointer items-center justify-center rounded-lg border transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground/70",
                paymentMethod === "transfer"
                  ? "vt-choice-selected bg-card text-foreground shadow-sm"
                  : "border-transparent bg-transparent text-foreground/70 hover:bg-card/70 hover:text-foreground",
              )}
            >
              <span className="text-sm font-bold leading-none">Transf.</span>
            </button>

            {features.credit && customer?.credit_enabled && !rechargeLine ? (
              <button
                type="button"
                onClick={() => handlePayClick("credit")}
                className={cn(
                  "flex h-11 min-w-0 flex-1 cursor-pointer items-center justify-center rounded-lg border transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground/70",
                  paymentMethod === "credit"
                    ? "vt-choice-selected bg-card text-foreground shadow-sm"
                    : "border-transparent bg-transparent text-foreground/70 hover:bg-card/70 hover:text-foreground",
                )}
              >
                <span className="text-sm font-bold leading-none">Fiado</span>
              </button>
            ) : null}
          </div>

          <div className="flex flex-col gap-2">
            <ShadButton
              type="button"
              size="lg"
              disabled={!hasCart || !paymentMethod || saleBusy}
              onClick={() => {
                if (paymentMethod === "cash") setCashDialogOpen(true);
                else processSale(paymentMethod);
              }}
              className="terminal-charge h-16 w-full rounded-xl px-3 py-0 text-xl font-semibold shadow-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:shadow-none"
            >
              {/* Slots laterales de ancho igual (w-10) → el "Cobrar" del centro
                  queda ópticamente alineado, no desplazado por un ícono pequeño
                  y un Kbd ancho asimétricos. */}
              <span className="flex w-10 shrink-0 items-center justify-start">
                {printing || saleBusy ? (
                  <Spinner size={20} />
                ) : (
                  <Banknote size={22} />
                )}
              </span>
              <span className="flex-1 text-center">
                {printing || saleBusy ? "Cobrando..." : "Cobrar"}
              </span>
              <span className="flex w-10 shrink-0 items-center justify-end">
                <Kbd className={HINT_KBD_CLS}>Enter</Kbd>
              </span>
            </ShadButton>
          </div>
        </div>
      </ResizablePanel>


      <WeightDialog
        open={weightDialog.open}
        onClose={() => {
          setWeightDialog({ open: false, product: null });
          refocusBarcode();
        }}
        product={weightDialog.product}
        weightAmount={weightAmount}
        onWeightChange={(v) => {
          manualWeightRef.current = true;
          setScaleLive(null);
          setWeightAmount(v);
        }}
        scaleStatus={scaleLive}
        customerPrice={
          weightDialog.product
            ? customerPriceForLine(weightDialog.product, pricing)
            : null
        }
        onConfirm={confirmWeightProduct}
        isDark={isDark}
      />

      <DiscountDialog
        open={discountDialog.open}
        onClose={() => setDiscountDialog({ open: false, item: null })}
        item={discountDialog.item}
        value={discountValue}
        onValueChange={setDiscountValue}
        onApply={handleDiscountApply}
        onClear={() => {
          clearDiscount(discountDialog.item);
          setDiscountDialog({ open: false, item: null });
        }}
        isDark={isDark}
      />

      <BoxChoiceDialog
        open={boxChoiceDialog.open}
        replaceLast={boxChoiceDialog.replaceLast}
        captureQty={boxChoiceDialog.qty}
        currentFormat={boxChoiceDialog.currentFormat}
        onClose={() => {
          setBoxChoiceDialog({ open: false, product: null });
          refocusBarcode();
        }}
        product={boxChoiceDialog.product}
        onConfirm={confirmBoxChoice}
        containerNoun={
          unitLabels(boxChoiceDialog.product?.sale_unit)?.containerNoun || "Caja"
        }
        piecesPer={
          unitLabels(boxChoiceDialog.product?.sale_unit)?.piecesPer ||
          "piezas por caja"
        }
        boxPrice={boxChoiceDialog.product?.box_price}
        packPrice={
          boxChoiceDialog.product
            ? packPriceOf(boxChoiceDialog.product)
            : undefined
        }
        piecePrice={
          boxChoiceDialog.product
            ? piecePriceOf(boxChoiceDialog.product)
            : undefined
        }
        boxQty={boxChoiceDialog.product?.box_qty}
        packQty={boxChoiceDialog.product?.pack_qty}
        saleUnit={boxChoiceDialog.product?.sale_unit}
      />

      <FastCashDialog
        open={cashDialogOpen}
        onClose={() => {
          if (waitingDrawer) {
            handleDrawerDone();
          } else {
            setCashDialogOpen(false);
          }
        }}
        total={waitingDrawer && mixedSale ? mixedSale.chargedTotal : displayTotal}
        cashAmount={cashAmount}
        onCashAmountChange={setCashAmount}
        change={waitingDrawer && mixedSale ? mixedSale.change : change}
        waitingDrawer={waitingDrawer}
        processing={saleBusy && !waitingDrawer}
        onConfirm={handleCashConfirm}
        onDrawerDone={handleDrawerDone}
      />

      {mixedSale && !cashDialogOpen && (
        <MixedSaleResult key={mixedSale.saleId} sale={mixedSale} onDone={() => {
          setMixedSale(null);
          refocusBarcode();
        }} />
      )}

      {unconfirmedSale && (
        <Dialog open>
          <DialogContent className="max-w-md" onEscapeKeyDown={(event) => event.preventDefault()}>
            <DialogTitle>Cobro por confirmar</DialogTitle>
            <DialogDescription>El equipo principal podría haber registrado la venta. Comprueba el mismo cobro antes de continuar.</DialogDescription>
            <ShadButton disabled={saleBusy} onClick={() => processSale(unconfirmedSale.paymentMethod, null, unconfirmedSale)}>
              {saleBusy ? "Comprobando…" : "Comprobar cobro"}
            </ShadButton>
          </DialogContent>
        </Dialog>
      )}

      <QtyDialog
        open={qtyDialogOpen}
        onClose={() => {
          setQtyDialogOpen(false);
          refocusBarcode();
        }}
        value={qtyInput}
        onChange={(v) => setQtyInput(v)}
        onConfirm={() => {
          const qty = parseInt(qtyInput, 10);
          if (qty >= 1) {
            setPendingQty(qty);
            setQtyDialogOpen(false);
            showNotification(`Próxima captura: x${qty}`, "info");
            refocusBarcode();
          } else {
            showNotification("Cantidad inválida", "warning");
          }
        }}
      />

      <ManualProductDialog
        open={manualProductModalOpen}
        onClose={() => {
          setManualProductModalOpen(false);
          refocusBarcode();
        }}
        name={manualProduct.name}
        price={manualProduct.price}
        onNameChange={(v) => setManualProduct((p) => ({ ...p, name: v }))}
        onPriceChange={(v) => setManualProduct((p) => ({ ...p, price: v }))}
        onConfirm={handleManualProduct}
        canSaveToCatalog={cashier?.role === "admin"}
      />

      <CreditSaleDialog
        open={creditDialogOpen}
        onClose={() => {
          setCreditDialogOpen(false);
          refocusBarcode();
        }}
        customer={customer}
        total={cartSummary.total}
        busy={creditBusy}
        onConfirm={handleCreditConfirm}
      />

      <CustomerSearchDialog
        open={customerDialogOpen}
        onClose={() => {
          setCustomerDialogOpen(false);
          refocusBarcode();
        }}
        onSelect={(c) => {
          setCustomerDialogOpen(false);
          selectCustomer(c);
          refocusBarcode();
        }}
      />

      {printing &&
        createPortal(
          <div className="fixed inset-0 z-[9998] flex flex-col items-center justify-center gap-5 bg-black/60 backdrop-blur-sm">
            <div className="ticket-print">
              <div className="ticket-window">
                <div className="ticket-track">
                  {Array.from({ length: 12 }).map((_, i) => (
                    <span
                      key={i}
                      className={[
                        "ticket-line",
                        i === 11
                          ? "ticket-line--total"
                          : ["ticket-line--full", "ticket-line--med", "ticket-line--short"][i % 3],
                      ].join(" ")}
                    />
                  ))}
                  {Array.from({ length: 12 }).map((_, i) => (
                    <span
                      key={`b-${i}`}
                      className={[
                        "ticket-line",
                        i === 11
                          ? "ticket-line--total"
                          : ["ticket-line--full", "ticket-line--med", "ticket-line--short"][i % 3],
                      ].join(" ")}
                    />
                  ))}
                </div>
              </div>
            </div>
            <p className="text-base font-bold text-white">
              Imprimiendo ticket...
            </p>
          </div>,
          document.body,
        )}
      </ResizablePanelGroup>
    </div>
  );
};

export default SalesTerminal;
