import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, History, X } from "lucide-react";
import { VendiaBolt } from "../TicketPrinter";
import { printServiceReceipt } from "./printServiceReceipt";
import { money } from "./serviceMoney";
import {
  buildFamilies,
  defaultMember,
  familyOfOperator,
  isFreeAmount,
  quote,
  toUiTransaction,
  validateInput,
} from "./taecelCatalog";
import { useToast } from "@/components/ToastProvider";
import { cn } from "@/lib/utils";
import { NEEDS_ATTENTION } from "./serviceStatus";
import { OperatorIcon } from "./OperatorIcon";
import ServiceCatalog from "./ServiceCatalog";
import ServiceProductPicker from "./ServiceProductPicker";
import ServiceGiftcardPicker, { GiftcardHowTo } from "./ServiceGiftcardPicker";
import ServiceBillPicker from "./ServiceBillPicker";
import { referenceSpec } from "./cardInfo";
import ServiceInputField from "./ServiceInputField";
import ServiceSummary from "./ServiceSummary";
import ServiceResult from "./ServiceResult";

// Mientras Taecel no da una respuesta final, se vuelve a consultar el estado
// (nunca a cobrar) cada pocos segundos, hasta un límite.
const POLL_MS = 4000;
const POLL_MAX = 15;
const AUTO_DRAWER_WINDOW_MS = 4000;

// Alto disponible: viewport − navbar − padding del <main> (2 × 24px) − barra
// de pestañas (36px) − su margen (12px) = 6rem.
const PANEL_H = "lg:h-[calc(100dvh-var(--app-chrome-h)-6rem)]";

const newRequestId = () =>
  window.crypto?.randomUUID
    ? window.crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(16).slice(2)}`;

const canOpenRechargeDrawer = (tx) =>
  tx?.isRecharge && tx.status === "applied" && tx.paymentMethod === "cash" &&
  Boolean(tx.saleId && tx.clientRequestId);

const isToday = (iso) => {
  const d = new Date(iso);
  const now = new Date();
  return (
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  );
};

const ServiceCheckout = ({
  operators,
  transactions = [],
  onTransaction,
  providerLive = false,
  cashierId = null,
  loading = false,
  onCatalogStale,
  onAddRecharge,
}) => {
  const notify = useToast();
  const [category, setCategory] = useState("telefonia");
  const [query, setQuery] = useState("");
  const [operatorKey, setOperatorKey] = useState("");
  const [sku, setSku] = useState("");
  const [inputValue, setInputValue] = useState("");
  const [confirmValue, setConfirmValue] = useState("");
  const [inputError, setInputError] = useState("");
  const [paymentMethod, setPaymentMethod] = useState("cash");
  const [received, setReceived] = useState("");
  const [freeAmount, setFreeAmount] = useState("");
  const [tx, setTx] = useState(null);
  const [busy, setBusy] = useState(false);
  // Foco pedido tras un render (el campo puede no existir todavía).
  const [focusReq, setFocusReq] = useState(null);
  const polls = useRef(0);
  const drawerRequestId = useRef(null);
  const autoDrawerRequestId = useRef(null);
  const [drawerOpenedFor, setDrawerOpenedFor] = useState(null);
  const inputRef = useRef(null);
  const confirmRef = useRef(null);
  const listRef = useRef(null);
  const chargeRef = useRef(null);

  const families = useMemo(() => buildFamilies(operators), [operators]);
  const family = useMemo(
    () => familyOfOperator(families, operatorKey),
    [families, operatorKey],
  );
  // El miembro de la familia trae `memberLabel` ("Recargas", "Internet Amigo").
  const operator = useMemo(
    () => family?.members.find((m) => m.key === operatorKey) || null,
    [family, operatorKey],
  );
  // Un servicio de monto libre (CFE) no trae SKU fijo: el importe lo captura el
  // cajero. Los demás usan el monto fijo del producto del catálogo.
  const product = useMemo(
    () => operator?.products?.find((p) => p.sku === sku) || null,
    [operator, sku],
  );
  const baseCents = product?.amountCents ?? 0;
  const freeCents = isFreeAmount(operator)
    ? Math.round((parseFloat(freeAmount) || 0) * 100)
    : 0;
  const chargeCents = isFreeAmount(operator) ? freeCents : baseCents;
  // Para monto libre se sintetiza un producto con el importe, para que el cobro
  // y el ledger queden con nombre y monto consistentes.
  const chargeProduct =
    product || (isFreeAmount(operator) && chargeCents > 0
      ? {
          sku: operator.key,
          name: `${operator.name} $${(chargeCents / 100).toFixed(2)}`,
          amountCents: chargeCents,
        }
      : null);
  const quoteData = useMemo(
    () => (chargeProduct && chargeCents > 0 ? quote(operator, chargeCents) : null),
    [operator, chargeProduct, chargeCents],
  );

  // Compañías más cobradas hoy (aplicadas), para tenerlas a un toque.
  const frequent = useMemo(() => {
    const counts = new Map();
    for (const t of transactions || []) {
      if (t.status !== "applied" || !t.createdAt || !isToday(t.createdAt)) continue;
      const fam = familyOfOperator(families, t.operatorKey);
      if (fam) counts.set(fam, (counts.get(fam) || 0) + 1);
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 4)
      .map(([fam, n]) => ({ ...fam, todayCount: n }));
  }, [transactions, families]);

  // Etiqueta y ejemplo legibles del dato a capturar (celular, tag, referencia).
  const inputSpec = useMemo(() => referenceSpec(operator), [operator]);
  const free = isFreeAmount(operator);

  const [recentNumbers, setRecentNumbers] = useState([]);
  const familyKey = family?.key;
  useEffect(() => {
    if (!familyKey || !family) {
      setRecentNumbers([]);
      return undefined;
    }
    let alive = true;
    window.api
      .invoke("taecel:get-recent-numbers", { carrierIds: family.members.map((m) => String(m.key)) })
      .then((r) => {
        if (alive) setRecentNumbers(r?.ok && Array.isArray(r.numbers) ? r.numbers : []);
      })
      .catch(() => alive && setRecentNumbers([]));
    return () => {
      alive = false;
    };
    // Al elegir otra compañía o al terminar una recarga.
  }, [familyKey, tx?.status === "applied"]);
  const knownNumber =
    !!inputValue && recentNumbers.some((r) => r.number === inputValue);
  // Sugerencias: los que empiezan con lo escrito (o los últimos, sin nada).
  const numberSuggestions = knownNumber
    ? []
    : recentNumbers.filter((r) => !inputValue || r.number.startsWith(inputValue)).slice(0, 3);
  const repeatRecharge = (r) => {
    const member = family?.members.find((m) => String(m.key) === String(r.carrierId));
    if (member && member.key !== operatorKey) setOperatorKey(member.key);
    const target = member || operator;
    setInputValue(r.number);
    setConfirmValue(r.number);
    setInputError("");
    const product = target?.products?.find((p) => p.sku === r.sku);
    if (product) {
      setSku(product.sku);
      focusNext("charge");
    } else {
      setSku("");
      focusNext("list");
    }
  };

  const validation = operator ? validateInput(operator, inputValue) : { ok: false };
  const confirmOk =
    !operator ||
    operator.input?.kind === "none" ||
    !operator.input?.confirmar ||
    knownNumber ||
    confirmValue === inputValue;
  const numberReady = !!operator && validation.ok && confirmOk;
  const canCharge = providerLive && !!chargeProduct && numberReady && !!quoteData && !busy && !tx;

  useEffect(() => {
    if (!focusReq) return;
    const id = requestAnimationFrame(() => {
      if (focusReq.target === "input") inputRef.current?.focus();
      else if (focusReq.target === "charge") chargeRef.current?.focus();
      else if (focusReq.target === "list") {
        const list = listRef.current;
        (list?.querySelector("[aria-pressed=true]") || list?.querySelector("[data-option]"))?.focus();
      }
    });
    return () => cancelAnimationFrame(id);
  }, [focusReq]);

  const focusNext = (target) => setFocusReq({ target, at: Date.now() });

  const clearCapture = () => {
    setInputValue("");
    setConfirmValue("");
    setInputError("");
    setReceived("");
    setFreeAmount("");
  };

  // Elegir compañía (tile, frecuente o resultado de búsqueda). Cambiar de
  // compañía borra el número; cambiar entre recargas y paquetes de la misma,
  // no: es el mismo cliente.
  const pick = (fam, { memberKey, sku: wantSku, amountCents, fromSearch } = {}) => {
    const member =
      fam.members.find((m) => m.key === memberKey) || defaultMember(fam, category);
    const sameFamily = family?.key === fam.key;
    const nextSku =
      wantSku ||
      (amountCents && member.products.find((p) => p.amountCents === amountCents)?.sku) ||
      "";
    setOperatorKey(member.key);
    setSku(nextSku);
    setTx(null);
    polls.current = 0;
    if (!sameFamily) clearCapture();
    if (fromSearch) setQuery("");
    const keepNumber = sameFamily && numberReady;
    focusNext(keepNumber ? (nextSku ? "charge" : "list") : "input");
  };

  const switchMember = (member) => {
    if (member.key === operatorKey) return;
    setOperatorKey(member.key);
    setSku("");
    focusNext(numberReady ? "list" : "input");
  };

  const reset = useCallback(() => {
    setSku("");
    clearCapture();
    setTx(null);
    setBusy(false);
    polls.current = 0;
    focusNext("input");
  }, []);

  const closeOperator = () => {
    setOperatorKey("");
    setSku("");
    clearCapture();
    setTx(null);
    polls.current = 0;
  };

  const handleCategoryChange = (next) => setCategory(next);

  const handleSelectSku = (next) => {
    setSku(next);
    focusNext(numberReady ? "charge" : "input");
  };

  const display = useCallback(
    (row, fallback) => ({
      ...fallback,
      ...toUiTransaction(row),
      operatorLogo: operator?.logo || fallback?.operatorLogo,
      inputValue: fallback?.inputValue ?? row?.inputValue,
    }),
    [operator],
  );

  // Cobro: el Host habla con Taecel. `clientRequestId` es la llave de
  // idempotencia: el mismo intento nunca se cobra dos veces aunque se repita
  // la llamada (timeout, doble clic).
  const charge = useCallback(async () => {
    // Con monto libre no hay `product`: se cobra el producto sintetizado.
    if (!operator || !chargeProduct || !quoteData) return;

    const check = validateInput(operator, inputValue);
    if (!check.ok) {
      setInputError(check.error);
      return;
    }
    setInputError("");

    // Un intento FALLIDO es definitivo en Taecel: el reintento es un cobro
    // nuevo con su propio id. Uno pendiente o desconocido se consulta.
    const clientRequestId =
      tx && tx.status !== "failed" && tx.clientRequestId
        ? tx.clientRequestId
        : newRequestId();
    const base = {
      clientRequestId,
      folio: tx?.folio || "—",
      status: "pending",
      operatorKey: operator.key,
      operatorLogo: operator.logo,
      operatorRemoteLogo: operator.remoteLogo,
      operatorName: operator.name,
      productName: chargeProduct.name,
      sku: chargeProduct.sku,
      inputValue,
      paymentMethod,
      isRecharge: operator.category === "telefonia" || operator.category === "paquetes",
      quote: quoteData,
    };
    setBusy(true);
    setTx(base);
    polls.current = 0;

    const startedAt = performance.now();
    let next;
    try {
      const r = await window.api.invoke("taecel:recharge", {
        clientRequestId,
        productCode: chargeProduct.sku,
        reference: inputValue,
        amountCents: chargeCents,
        // La comisión que vio el cliente: el Host rechaza si ya es otra.
        feeCents: quoteData.feeCents || 0,
        paymentMethod,
        cashierId,
      });
      if (r?.code === "FEE_CHANGED") {
        // No se cobró nada: se trae la comisión nueva y el cajero revisa.
        setTx(null);
        setBusy(false);
        notify(r.error || "La comisión cambió; revisa el total", "error");
        onCatalogStale?.();
        return;
      }
      next =
        r && r.status
          ? display(r, base)
          : {
              ...base,
              status: "failed",
              message: r?.error || "Taecel rechazó la recarga",
            };
    } catch (e) {
      // La llamada no volvió: no se sabe si Taecel la aplicó. Se consulta
      // con el mismo id en vez de cobrar otra vez.
      next = {
        ...base,
        status: "unknown",
        message: e?.message || "Sin respuesta del Host",
      };
    }
    autoDrawerRequestId.current =
      canOpenRechargeDrawer(next) && performance.now() - startedAt <= AUTO_DRAWER_WINDOW_MS
        ? clientRequestId
        : null;
    setTx(next);
    setBusy(false);
    onTransaction?.(next);
  }, [operator, chargeProduct, inputValue, quoteData, chargeCents, paymentMethod, cashierId, tx, display, onTransaction, notify, onCatalogStale]);

  const handleSubmit = (e) => {
    e.preventDefault();
    if (canCharge) charge();
  };

  // Consulta el estado de la operación en curso (no cobra). Las lecturas
  // automáticas sólo leen la fila; `manual` deja al main consultar a Taecel.
  const reconcile = useCallback(async (manual = false) => {
    const cur = tx;
    if (!cur?.clientRequestId) return;
    try {
      const r = await window.api.invoke("taecel:transaction-status", {
        clientRequestId: cur.clientRequestId,
        manual,
      });
      if (!r?.ok || !r.transaction) return;
      const next = display(r.transaction, cur);
      setTx((prev) =>
        prev && prev.clientRequestId === cur.clientRequestId ? next : prev,
      );
      onTransaction?.(next);
    } catch (e) {
      // Se reintenta en el siguiente ciclo.
    }
  }, [tx, display, onTransaction]);

  useEffect(() => {
    if (!tx || busy) return undefined;
    if (tx.status !== "pending" && tx.status !== "unknown") return undefined;
    if (polls.current >= POLL_MAX) return undefined;
    const t = setTimeout(() => {
      polls.current += 1;
      reconcile();
    }, POLL_MS);
    return () => clearTimeout(t);
  }, [tx, busy, reconcile]);

  const retry = useCallback(() => {
    if (tx?.status === "unknown" || tx?.status === "pending") {
      polls.current = 0;
      reconcile(true);
      return;
    }
    charge();
  }, [tx, reconcile, charge]);

  const opCategory = operator?.category;

  const openRechargeDrawer = useCallback(async (transaction) => {
    if (!canOpenRechargeDrawer(transaction)) return;
    const requestId = transaction.clientRequestId;
    if (drawerRequestId.current === requestId) return;

    drawerRequestId.current = requestId;
    try {
      const result = await window.api.invoke("open-cash-drawer");
      if (!result?.success) throw new Error(result?.error || "No se pudo abrir el cajón");
      setDrawerOpenedFor(requestId);
    } catch (error) {
      if (drawerRequestId.current === requestId) drawerRequestId.current = null;
      notify(error.message || "No se pudo abrir el cajón", "error");
    }
  }, [notify]);

  useEffect(() => {
    const requestId = tx?.clientRequestId;
    if (!requestId || autoDrawerRequestId.current !== requestId) return;
    autoDrawerRequestId.current = null;
    openRechargeDrawer(tx);
  }, [tx, openRechargeDrawer]);

  let blockedHint = "";
  if (!validation.ok) blockedHint = validation.error || "Captura el número";
  else if (!confirmOk) blockedHint = "Repite el número para confirmar";
  else if (free && chargeCents <= 0) blockedHint = "Captura el importe del recibo";
  else if (!free && !product)
    blockedHint =
      opCategory === "tarjetas"
        ? "Elige el valor de la tarjeta"
        : opCategory === "servicios"
          ? "Elige el importe o plan"
          : "Elige un monto o paquete";
  else if (!providerLive) blockedHint = "Sin conexión con Taecel";

  return (
    // Sin compañía elegida el catálogo ocupa todo el ancho; al elegir una,
    // el panel de cobro entra desde la derecha (misma curva que el Sheet).
    <form
      onSubmit={handleSubmit}
      className={cn(
        "grid items-start gap-3",
        operator && "lg:grid-cols-[minmax(0,1fr)_24rem] xl:grid-cols-[minmax(0,1fr)_28rem]",
      )}
    >
      <section
        className={cn("flex min-h-0 flex-col rounded-xl border border-border/65 bg-muted/20 p-3", PANEL_H)}
      >
        <ServiceCatalog
          families={families}
          category={category}
          onCategoryChange={handleCategoryChange}
          selectedFamilyKey={family?.key}
          onPick={pick}
          query={query}
          onQueryChange={setQuery}
          frequent={frequent}
          disabled={busy}
          wide={!operator}
          loading={loading}
        />
      </section>

      {operator && (
        <aside
          key={family.key}
          className={cn(
            "flex min-h-0 flex-col gap-2 lg:sticky lg:top-3",
            "animate-in fade-in slide-in-from-right-8 duration-200 ease-[cubic-bezier(0.16,1,0.3,1)]",
            PANEL_H,
          )}
        >
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-border/65 bg-card shadow-sm">
            {/* Compañía elegida */}
            <div className="vt-sheet-band relative shrink-0 overflow-hidden px-3.5 pb-3 pt-3.5">
              <VendiaBolt className="vt-sheet-bolt" />
              <div className="relative flex items-center gap-3">
                <span className="flex h-12 w-16 shrink-0 items-center justify-center rounded-[10px] bg-card px-1.5 shadow-sm ring-1 ring-border">
                  <OperatorIcon
                    id={family.logo}
                    remote={family.remoteLogo}
                    name={family.name}
                    size="md"
                    className="w-full"
                  />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-base font-extrabold leading-tight text-foreground">
                    {family.name}
                  </p>
                  <p className="truncate text-xs font-medium text-muted-foreground">
                    {operator.memberLabel}
                    {" · "}
                    {operator.products.length}{" "}
                    {opCategory === "servicios" ? "recibos" : opCategory === "tarjetas" ? "tarjetas" : opCategory === "paquetes" ? "paquetes" : "montos"}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={closeOperator}
                  disabled={busy}
                  className="flex h-8 cursor-pointer items-center gap-1 rounded-lg px-2 text-xs font-semibold text-muted-foreground hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <X size={14} aria-hidden />
                  Cambiar
                </button>
              </div>

              {family.members.length > 1 && !tx && (
                <div
                  role="group"
                  aria-label="Tipo de producto"
                  className="relative mt-3 flex gap-1 overflow-x-auto rounded-xl bg-card p-1 ring-1 ring-border"
                >
                  {family.members.map((m) => {
                    const active = m.key === operatorKey;
                    return (
                      <button
                        key={m.key}
                        type="button"
                        aria-pressed={active}
                        disabled={busy}
                        onClick={() => switchMember(m)}
                        className={cn(
                          "h-8 shrink-0 cursor-pointer whitespace-nowrap rounded-lg px-3 text-xs font-semibold transition-all",
                          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                          active
                            ? "bg-brand text-white shadow-sm dark:bg-chart-2 dark:text-background"
                            : "text-muted-foreground hover:bg-muted hover:text-foreground",
                        )}
                      >
                        {m.memberLabel}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {tx ? (
              <div className="min-h-0 flex-1 overflow-y-auto p-3.5">
                <ServiceResult
                  kind={opCategory}
                  tx={tx}
                  busy={busy}
                  onRetry={retry}
                  onDone={reset}
                  onOpenDrawer={canOpenRechargeDrawer(tx) && drawerOpenedFor !== tx.clientRequestId
                    ? () => openRechargeDrawer(tx)
                    : undefined}
                  onPrint={async () => {
                    try {
                      const res = await printServiceReceipt(tx);
                      if (res && res.success === false) notify(res.error || "No se pudo imprimir", "error");
                    } catch (e) {
                      notify(e?.message || "No se pudo imprimir", "error");
                    }
                  }}
                />
              </div>
            ) : (
              <>
                <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-3.5">
                  {opCategory === "tarjetas" && <GiftcardHowTo operator={operator} />}

                  <Step n={1} title={inputSpec?.label || "Número"} done={numberReady} current={!numberReady}>
                    <ServiceInputField
                      key={family.key}
                      spec={inputSpec}
                      value={inputValue}
                      onChange={(v) => {
                        setInputValue(v);
                        if (inputError) setInputError("");
                      }}
                      confirm={confirmValue}
                      onConfirmChange={setConfirmValue}
                      error={inputError}
                      inputRef={inputRef}
                      confirmRef={confirmRef}
                      onComplete={() => focusNext(sku ? "charge" : "list")}
                      known={knownNumber}
                    />
                    {numberSuggestions.length > 0 && (
                      <div className="flex flex-col gap-1.5">
                        <p className="flex items-center gap-1.5 text-[11px] font-semibold text-muted-foreground">
                          <History size={12} aria-hidden />
                          {inputValue ? "Números que coinciden" : "Números recientes"}
                        </p>
                        {numberSuggestions.map((r) => (
                          <div
                            key={r.number}
                            className="flex items-center gap-2 rounded-[10px] bg-muted/60 py-1.5 pl-3 pr-1.5"
                          >
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => {
                                setInputValue(r.number);
                                setConfirmValue(r.number);
                                setInputError("");
                                focusNext(sku ? "charge" : "list");
                              }}
                              className="min-w-0 flex-1 cursor-pointer text-left"
                              aria-label={`Usar el número ${r.number}`}
                            >
                              <span className="block text-[13px] font-bold tabular-nums text-foreground">
                                {r.number.replace(/(\d{2})(\d{4})(\d{4})/, "$1 $2 $3")}
                              </span>
                              <span className="block truncate text-[11.5px] text-muted-foreground">
                                {r.carrierName} {money(r.amountCents)} · {timeAgo(r.at)}
                              </span>
                            </button>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => repeatRecharge(r)}
                              className="shrink-0 cursor-pointer whitespace-nowrap rounded-lg bg-card px-2.5 py-1.5 text-[11.5px] font-bold text-brand ring-1 ring-border hover:ring-chart-2 dark:text-chart-2"
                            >
                              Repetir {money(r.amountCents)}
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </Step>

                  <Step
                    n={2}
                    title={
                      opCategory === "tarjetas"
                        ? "Valor de la tarjeta"
                        : opCategory === "servicios"
                          ? free
                            ? "Importe del recibo"
                            : "Importe o plan"
                          : opCategory === "paquetes"
                            ? "Paquete"
                            : "Monto"
                    }
                    done={free ? chargeCents > 0 : !!product}
                    current={numberReady && !(free ? chargeCents > 0 : !!product)}
                    aside={product || free ? undefined : `${operator.products.length} opciones`}
                  >
                    {opCategory === "tarjetas" ? (
                      <ServiceGiftcardPicker
                        key={operator.key}
                        operator={operator}
                        selectedSku={sku}
                        onSelect={handleSelectSku}
                        disabled={busy}
                        listRef={listRef}
                      />
                    ) : opCategory === "servicios" ? (
                      <ServiceBillPicker
                        key={operator.key}
                        operator={operator}
                        selectedSku={sku}
                        onSelect={handleSelectSku}
                        disabled={busy}
                        listRef={listRef}
                        freeAmount={freeAmount}
                        onFreeAmountChange={setFreeAmount}
                      />
                    ) : (
                      <ServiceProductPicker
                        key={operator.key}
                        operator={operator}
                        selectedSku={sku}
                        onSelect={handleSelectSku}
                        disabled={busy}
                        listRef={listRef}
                      />
                    )}
                  </Step>
                </div>

                <div className="shrink-0 border-t border-border bg-muted/40 p-3.5">
                  {quoteData && numberReady && (
                    <p className="mb-2 flex items-baseline justify-between gap-2 text-[12.5px] text-muted-foreground">
                      <span className="min-w-0 truncate">
                        {product?.name || family.name}
                        {inputValue ? ` · ${inputValue.replace(/(\d{2})(\d{4})(\d{4})/, "$1 $2 $3")}` : ""}
                      </span>
                      <b className="shrink-0 tabular-nums text-foreground">{money(quoteData.totalCents || 0)}</b>
                    </p>
                  )}
                  <ServiceSummary
                    quote={quoteData}
                    canCharge={canCharge}
                    blockedHint={blockedHint}
                    onReset={reset}
                    disabled={busy}
                    paymentMethod={paymentMethod}
                    onPaymentMethodChange={setPaymentMethod}
                    received={received}
                    onReceivedChange={setReceived}
                    chargeRef={chargeRef}
                    onAddToCart={onAddRecharge && ["telefonia", "paquetes"].includes(operator.category)
                      ? () => {
                        if (!canCharge) return;
                        onAddRecharge({
                          id: crypto.randomUUID(),
                          isManual: true,
                          name: `Recarga ${operator.name} · •••• ${inputValue.slice(-4)}`,
                          quantity: 1,
                          price: quoteData.totalCents / 100,
                          recharge: {
                            productCode: chargeProduct.sku,
                            reference: inputValue,
                            amountCents: chargeCents,
                            feeCents: quoteData.feeCents || 0,
                          },
                        });
                      }
                      : undefined}
                  />
                </div>
              </>
            )}
          </div>

          {tx && NEEDS_ATTENTION.includes(tx.status) && !busy && (
            <p className="shrink-0 text-[11px] text-muted-foreground">
              {tx.status === "unknown"
                ? "Falta la confirmación de Taecel. Se consulta la misma operación; no se vuelve a cobrar."
                : tx.status === "needs_review"
                  ? "Taecel aplicó la recarga pero la venta no se registró. Avisa al administrador; no la cobres otra vez."
                  : "Taecel rechazó la operación: el reintento es un cobro nuevo."}
            </p>
          )}
        </aside>
      )}
    </form>
  );
};

// "hace 3 días", "ayer", "hoy" de una fecha de SQLite (UTC).
const timeAgo = (sqliteUtc) => {
  if (!sqliteUtc) return "";
  const d = new Date(String(sqliteUtc).replace(" ", "T") + "Z");
  const days = Math.floor((Date.now() - d.getTime()) / 86400000);
  if (!Number.isFinite(days) || days <= 0) return "hoy";
  if (days === 1) return "ayer";
  if (days < 30) return `hace ${days} días`;
  const months = Math.floor(days / 30);
  return months === 1 ? "hace 1 mes" : `hace ${months} meses`;
};

// Paso numerado del flujo: el círculo pasa a check al completarse y el
// paso en curso se resalta para que el cajero sepa qué sigue.
const Step = ({ n, title, done, current, aside, children }) => (
  <section className="flex flex-col gap-2.5">
    <div className="flex items-center gap-2">
      <span
        className={cn(
          "flex size-6 shrink-0 items-center justify-center rounded-full text-[11px] font-bold transition-colors",
          done
            ? "bg-success text-success-foreground"
            : current
              ? "bg-brand text-white ring-4 ring-brand/15 dark:bg-chart-2 dark:text-background dark:ring-chart-2/20"
              : "bg-muted text-muted-foreground",
        )}
      >
        {done ? <Check size={13} strokeWidth={3} aria-hidden /> : n}
      </span>
      <h3
        className={cn(
          "flex-1 text-xs font-bold uppercase tracking-wider",
          current || done ? "text-foreground" : "text-muted-foreground",
        )}
      >
        {title}
      </h3>
      {aside && <span className="text-xs tabular-nums text-muted-foreground">{aside}</span>}
    </div>
    {children}
  </section>
);

export default ServiceCheckout;
