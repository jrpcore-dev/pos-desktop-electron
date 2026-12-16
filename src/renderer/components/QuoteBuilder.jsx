import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  CalendarClock,
  FileText,
  Plus,
  Printer,
  Search,
  ShoppingCart,
  Trash2,
} from "lucide-react";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./ui/tabs";
import { fmtMoney } from "../utils/format";
import { buildReceiptHTML } from "../utils/receiptTemplate";

const STORAGE_KEY = "vendia.customerQuotes";
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

const readQuotes = () => {
  try {
    const quotes = JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]");
    const now = Date.now();
    const fresh = quotes.filter((quote) =>
      Number(quote.expiresAt || quote.createdAt + WEEK_MS) > now,
    );
    if (fresh.length !== quotes.length) {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(fresh));
    }
    return fresh;
  } catch {
    return [];
  }
};

const priceFor = (item) =>
  (item.priceType || "sale") === "cost"
    ? Number(item.costPrice ?? item.cost_price) || 0
    : Number(item.salePrice ?? item.price) || 0;

const validQuantity = (item) => {
  const quantity = Number(item.quantity);
  return Number.isFinite(quantity) && quantity > 0 && (item.sale_unit === "weight" || Number.isInteger(quantity));
};

const lineAmount = (item) => validQuantity(item) ? priceFor(item) * Number(item.quantity) : 0;

const totalOf = (items) =>
  items.reduce((sum, item) => sum + lineAmount(item), 0);

const quoteName = (quote) =>
  quote.name?.trim() || `Cotización ${new Date(quote.createdAt).toLocaleDateString("es-MX")}`;

const priceTypeLabel = (priceType) => ({
  sale: "Precio de venta",
  cost: "Precio de costo",
  mixed: "Precios mixtos",
}[priceType] || "Precio de venta");

const sourceForQuote = (quote) => {
  const sources = new Set(quote.items.map((item) => item.priceType || quote.priceType || "sale"));
  return sources.size > 1 ? "mixed" : [...sources][0] || quote.priceType || "sale";
};

export default function QuoteBuilder({ open, onOpenChange, onPrint }) {
  const navigate = useNavigate();
  const [savedQuotes, setSavedQuotes] = useState(readQuotes);
  const [items, setItems] = useState([]);
  const [quoteTitle, setQuoteTitle] = useState("");
  const [activeTab, setActiveTab] = useState("new");
  const [query, setQuery] = useState("");
  const [results, setResults] = useState([]);
  const [loading, setLoading] = useState(false);
  const [activeResult, setActiveResult] = useState(-1);
  const searchRef = useRef(null);
  const resultsRef = useRef(null);

  useEffect(() => {
    if (!open || query.trim().length < 2) {
      setResults([]);
      setLoading(false);
      setActiveResult(-1);
      return undefined;
    }
    let active = true;
    setLoading(true);
    const timer = setTimeout(async () => {
      try {
        const matches = await window.api.invoke("search-products", query.trim());
        if (active) {
          const next = Array.isArray(matches) ? matches.slice(0, 8) : [];
          setResults(next);
          setActiveResult(next.length ? 0 : -1);
        }
      } catch {
        if (active) setResults([]);
      } finally {
        if (active) setLoading(false);
      }
    }, 180);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [open, query]);

  useEffect(() => {
    if (activeResult < 0) return;
    const list = resultsRef.current;
    const option = list?.children[activeResult];
    if (!option) return;
    const viewport = list.parentElement;
    const optionRect = option.getBoundingClientRect();
    const viewportRect = viewport.getBoundingClientRect();
    if (optionRect.top < viewportRect.top) viewport.scrollTop -= viewportRect.top - optionRect.top;
    else if (optionRect.bottom > viewportRect.bottom) viewport.scrollTop += optionRect.bottom - viewportRect.bottom;
  }, [activeResult]);

  useEffect(() => {
    if (open) setSavedQuotes(readQuotes());
  }, [open]);

  useEffect(() => {
    if (!open) return undefined;
    const timer = setInterval(() => setSavedQuotes(readQuotes()), 60_000);
    return () => clearInterval(timer);
  }, [open]);

  const total = useMemo(() => totalOf(items), [items]);
  const missingCostItems = items.filter((item) =>
    item.priceType === "cost" && priceFor(item) <= 0,
  );
  const invalidQuantityItems = items.filter((item) => !validQuantity(item));

  const persistQuotes = (next) => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    setSavedQuotes(next);
  };

  const addProduct = (product) => {
    setItems((current) => {
      const existing = current.find((item) => item.id === product.id);
      if (existing) {
        return current.map((item) =>
          item.id === product.id ? { ...item, quantity: (Number(item.quantity) || 0) + 1 } : item,
        );
      }
      return [...current, {
        id: product.id,
        name: product.name,
        salePrice: Number(product.price) || 0,
        costPrice: Number(product.cost_price) || 0,
        priceType: "sale",
        quantity: 1,
        sale_unit: product.sale_unit || "piece",
        isWeightItem: product.sale_unit === "weight",
      }];
    });
    setQuery("");
    setResults([]);
    setActiveResult(-1);
    searchRef.current?.focus();
  };

  const handleSearchKeyDown = (event) => {
    if (!results.length || loading) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const direction = event.key === "ArrowDown" ? 1 : -1;
      setActiveResult((index) => (index + direction + results.length) % results.length);
    } else if (event.key === "Enter" && activeResult >= 0) {
      event.preventDefault();
      addProduct(results[activeResult]);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setQuery("");
      setResults([]);
      setActiveResult(-1);
    }
  };

  const printQuote = async (quote) => {
    let storeName = "MI TIENDA";
    let paperWidthMm = 58;
    try {
      const [savedStoreName, savedPaperWidth] = await Promise.all([
        window.api.invoke("get-setting", "store_name"),
        window.api.invoke("get-setting", "paper_width_mm"),
      ]);
      storeName = savedStoreName || storeName;
      paperWidthMm = Number(savedPaperWidth) || paperWidthMm;
    } catch {}

    const html = buildReceiptHTML({
      store: { name: storeName },
      ticketNum: quote.id.slice(0, 8).toUpperCase(),
      date: new Date(quote.createdAt),
      items: quote.items.map((item) => ({
        name: item.name,
        qtyDisplay: item.quantity,
        unit: item.sale_unit === "weight" ? "kg" : "pza",
        unitPrice: item.price,
        baseUnitPrice: item.price,
        lineTotal: item.price * item.quantity,
      })),
      subtotal: quote.total,
      total: quote.total,
      methodLabel: "COTIZACIÓN",
      paperWidthMm,
      documentTitle: "COTIZACIÓN",
      quoteMode: true,
      headerNote: `${quoteName(quote)} · ${priceTypeLabel(sourceForQuote(quote))}`,
      extraNote: `Válida hasta ${new Date(quote.expiresAt).toLocaleDateString("es-MX")}`,
    });
    await onPrint(html);
  };

  const saveQuote = async () => {
    const name = quoteTitle.trim();
    if (!items.length || !name || missingCostItems.length || invalidQuantityItems.length) return;
    const createdAt = Date.now();
    const quote = {
      id: globalThis.crypto?.randomUUID?.() || `${createdAt}-${Math.random().toString(36).slice(2, 8)}`,
      name,
      priceType: new Set(items.map((item) => item.priceType)).size > 1
        ? "mixed"
        : items[0]?.priceType || "sale",
      createdAt,
      expiresAt: createdAt + WEEK_MS,
      items: items.map((item) => ({
        ...item,
        price: priceFor(item),
        quantity: Number(item.quantity),
      })),
      total,
    };
    persistQuotes([quote, ...savedQuotes]);
    setItems([]);
    setQuoteTitle("");
    setActiveTab("saved");
    await printQuote(quote);
  };

  const sellQuote = (quote) => {
    onOpenChange(false);
    navigate("/", {
      state: {
        quoteId: quote.id,
        quoteToSell: quote.items.map((item) => ({
          ...item,
          quotePriceLocked: true,
          customerPriced: true,
          discount_percent: 0,
          finalPrice: item.price,
          quantity: item.quantity,
        })),
      },
    });
  };

  const deleteQuote = (id) =>
    persistQuotes(savedQuotes.filter((quote) => quote.id !== id));

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[90vh] max-w-4xl flex-col gap-0 overflow-hidden p-0">
        <DialogHeader className="shrink-0 border-b border-border px-5 py-4 sm:px-6">
          <DialogTitle>Cotizaciones para clientes</DialogTitle>
          <DialogDescription>
            Ponle nombre y elige el precio de cada producto por separado. Se conservan por 7 días.
          </DialogDescription>
        </DialogHeader>

        <Tabs value={activeTab} onValueChange={setActiveTab} className="flex min-h-0 flex-1 flex-col">
          <div className="shrink-0 border-b border-border bg-muted/20 px-5 py-3 sm:px-6">
            <TabsList aria-label="Apartados de cotizaciones">
              <TabsTrigger value="new"><Plus className="size-4" />Nueva cotización</TabsTrigger>
              <TabsTrigger value="saved"><FileText className="size-4" />Guardadas <span className="ml-1 tabular-nums">{savedQuotes.length}</span></TabsTrigger>
            </TabsList>
          </div>

          <TabsContent value="new" className="mt-0 flex min-h-0 flex-1 flex-col gap-4 overflow-hidden px-5 py-4 sm:px-6">
            <div className="shrink-0">
              <label className="space-y-1.5 text-sm font-medium" htmlFor="quote-name">
                Nombre de la cotización
                <Input
                  id="quote-name"
                  value={quoteTitle}
                  onChange={(event) => setQuoteTitle(event.target.value)}
                  placeholder="Ej. Pedido de la tienda de la esquina"
                  maxLength={80}
                />
              </label>
            </div>

            <div className="relative z-10 shrink-0">
              <Search className="pointer-events-none absolute left-3 top-5 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                ref={searchRef}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={handleSearchKeyDown}
                placeholder="Buscar producto por nombre o código"
                className="h-10 pl-9"
                aria-label="Buscar producto para la cotización"
                role="combobox"
                aria-expanded={results.length > 0 && !loading}
                aria-controls="quote-search-results"
                aria-activedescendant={activeResult >= 0 && !loading ? `quote-result-${activeResult}` : undefined}
                aria-autocomplete="list"
              />
              {(loading || results.length > 0) && (
                <div className="absolute left-0 right-0 top-full z-20 mt-1 max-h-56 overflow-y-auto rounded-lg border border-border bg-popover p-1 shadow-lg">
                  {loading ? (
                    <p className="p-3 text-sm text-muted-foreground">Buscando productos…</p>
                  ) : <><div id="quote-search-results" role="listbox" ref={resultsRef}>
                    {results.map((product, index) => (
                    <button
                      key={product.id}
                      type="button"
                      id={`quote-result-${index}`}
                      role="option"
                      aria-selected={activeResult === index}
                      tabIndex={-1}
                      onMouseEnter={() => setActiveResult(index)}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => addProduct(product)}
                      className={`flex w-full items-center justify-between gap-3 rounded-md px-3 py-2 text-left text-sm transition-colors ${activeResult === index ? "bg-accent text-accent-foreground" : "hover:bg-muted"}`}
                    >
                      <span className="min-w-0 truncate font-medium">{product.name}</span>
                      <span className="shrink-0 tabular-nums text-muted-foreground">
                        {fmtMoney(product.price)} / {product.sale_unit === "weight" ? "kg" : "pza"}
                      </span>
                    </button>
                  ))}</div>
                    <p className="border-t border-border px-3 py-1.5 text-xs text-muted-foreground">↑ ↓ para elegir · Enter para agregar</p>
                  </>}
                </div>
              )}
            </div>

            <section className="flex min-h-[140px] flex-1 flex-col overflow-hidden rounded-xl border border-border/80 bg-muted/10" aria-label="Productos de la cotización">
              <div className="quote-product-scroll min-h-0 flex-1 space-y-1.5 overflow-y-auto p-2 sm:p-2.5">
                {items.length ? items.map((item) => (
                  <div key={item.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-border/75 bg-card px-3 py-2">
                    <div className="min-w-[130px] flex-1 basis-[180px]">
                      <p className="truncate text-sm font-semibold" title={item.name}>{item.name}</p>
                      <div className="mt-1 flex flex-wrap items-center gap-2">
                        <span className="text-xs tabular-nums text-muted-foreground">
                          {fmtMoney(priceFor(item))} / {item.sale_unit === "weight" ? "kg" : "pza"}
                        </span>
                        <Tabs
                          value={item.priceType || "sale"}
                          onValueChange={(value) => setItems((current) => current.map((line) =>
                            line.id === item.id ? { ...line, priceType: value } : line,
                          ))}
                        >
                          <TabsList aria-label={`Elegir precio para ${item.name}`} className="h-7 gap-0.5 p-0.5">
                            <TabsTrigger value="sale" title="Usar precio de venta" className="px-2 text-[11px]">Venta</TabsTrigger>
                            <TabsTrigger value="cost" title="Usar precio de costo" className="px-2 text-[11px]">Costo</TabsTrigger>
                          </TabsList>
                        </Tabs>
                      </div>
                    </div>
                    <Input
                      aria-label={`Cantidad de ${item.name}`}
                      type="number"
                      min="0"
                      step={item.sale_unit === "weight" ? "0.001" : "1"}
                      value={item.quantity}
                      aria-invalid={!validQuantity(item)}
                      onChange={(event) => setItems((current) => current.map((line) =>
                        line.id === item.id
                          ? { ...line, quantity: event.target.value }
                          : line,
                      ))}
                      onBlur={(event) => {
                        if (event.target.value !== "") return;
                        setItems((current) => current.map((line) =>
                          line.id === item.id ? { ...line, quantity: 0 } : line,
                        ));
                      }}
                      className="h-8 w-16 shrink-0 px-1.5 text-right tabular-nums aria-invalid:border-destructive"
                    />
                    <span className="w-20 shrink-0 text-right text-sm font-semibold tabular-nums">
                      {fmtMoney(lineAmount(item))}
                    </span>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      className="shrink-0 text-muted-foreground hover:text-destructive"
                      aria-label={`Quitar ${item.name}`}
                      onClick={() => setItems((current) => current.filter((line) => line.id !== item.id))}
                    >
                      <Trash2 className="size-4" />
                    </Button>
                  </div>
                )) : (
                  <div className="flex min-h-[140px] flex-1 flex-col items-center justify-center px-4 py-8 text-center">
                    <ShoppingCart className="mb-2 size-5 text-muted-foreground/70" />
                    <p className="text-sm font-medium">Agrega productos para empezar</p>
                    <p className="mt-1 text-xs text-muted-foreground">La lista crecerá aquí y podrás recorrerla sin perder el total.</p>
                  </div>
                )}
              </div>
            </section>

            {missingCostItems.length > 0 && (
              <p role="status" className="shrink-0 text-sm text-amber-700 dark:text-amber-400">
                Completa el precio de costo de {missingCostItems.length === 1 ? "este producto" : "estos productos"} para guardar la cotización.
              </p>
            )}
            {invalidQuantityItems.length > 0 && (
              <p role="status" className="shrink-0 text-sm text-destructive">
                Indica una cantidad mayor que cero en cada producto. Para piezas usa números enteros.
              </p>
            )}

            <footer className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-border pt-3">
              <div>
                <p className="text-xs text-muted-foreground">Total · {new Set(items.map((item) => item.priceType)).size > 1 ? "Precios mixtos" : priceTypeLabel(items[0]?.priceType || "sale")}</p>
                <p className="text-xl font-bold tabular-nums">{fmtMoney(total)}</p>
              </div>
              <Button disabled={!items.length || !quoteTitle.trim() || missingCostItems.length > 0 || invalidQuantityItems.length > 0} onClick={saveQuote}>
                <FileText className="size-4" />Guardar e imprimir
              </Button>
            </footer>
          </TabsContent>

          <TabsContent value="saved" className="mt-0 min-h-0 flex-1 overflow-y-auto px-5 py-4 sm:px-6">
            {savedQuotes.length ? (
              <div className="space-y-3">
                {savedQuotes.map((quote) => (
                  <article key={quote.id} className="rounded-xl border border-border bg-card px-4 py-3 shadow-sm sm:px-5">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <h3 className="truncate font-semibold" title={quoteName(quote)}>{quoteName(quote)}</h3>
                        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                          <span className="inline-flex items-center gap-1"><CalendarClock className="size-3.5" />{new Date(quote.createdAt).toLocaleDateString("es-MX")}</span>
                          <span>{quote.items.length} {quote.items.length === 1 ? "producto" : "productos"}</span>
                          <span>{priceTypeLabel(sourceForQuote(quote))}</span>
                          <span>Vence {new Date(quote.expiresAt || quote.createdAt + WEEK_MS).toLocaleDateString("es-MX")}</span>
                        </div>
                      </div>
                      <p className="text-lg font-bold tabular-nums">{fmtMoney(quote.total)}</p>
                    </div>
                    <div className="mt-3 flex flex-wrap justify-end gap-2 border-t border-border pt-3">
                      <Button size="sm" variant="outline" onClick={() => printQuote(quote)}><Printer className="size-4" />Imprimir</Button>
                      <Button size="sm" onClick={() => sellQuote(quote)}><ShoppingCart className="size-4" />Vender</Button>
                      <Button size="icon-sm" variant="ghost" aria-label={`Eliminar ${quoteName(quote)}`} onClick={() => deleteQuote(quote.id)}><Trash2 className="size-4" /></Button>
                    </div>
                  </article>
                ))}
              </div>
            ) : (
              <div className="flex min-h-[300px] flex-col items-center justify-center text-center">
                <FileText className="mb-3 size-8 text-muted-foreground/60" />
                <h3 className="font-semibold">Todavía no hay cotizaciones guardadas</h3>
                <p className="mt-1 max-w-sm text-sm text-muted-foreground">Las que guardes aparecerán aquí y se eliminarán al cumplir 7 días.</p>
                <Button className="mt-4" variant="outline" onClick={() => setActiveTab("new")}><Plus className="size-4" />Crear cotización</Button>
              </div>
            )}
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
