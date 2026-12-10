import React, { useCallback, useEffect, useState } from "react";
import { useDbChanges } from "../lib/useDbChanges";
import { Flame, PackagePlus, Zap, Plus, X } from "lucide-react";

import { Skeleton } from "./ui/skeleton";
import { Input } from "./ui/input";
import { Kbd } from "./ui/kbd";
import {
  Dialog,
  DialogPortal,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog";
import { cn } from "@/lib/utils";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Hint } from "./ui/hint";
import { InitialsAvatar } from "./ui/initials-avatar";
import { Tabs, TabsList, TabsTrigger } from "./ui/tabs";
import { fmtMoney } from "@/utils/format";
import { isContainerUnit, unitLabels } from "../utils/unitLabels";
import { promoInfo } from "../utils/cartMath";
import { mxToday } from "../utils/dateUtils";

const GRID_CLS = {
  compact: "grid-cols-2 sm:grid-cols-3 lg:grid-cols-3",
  default: "grid-cols-2 sm:grid-cols-3 lg:grid-cols-3 xl:grid-cols-4",
};

const DARK_PRODUCT_SURFACE = "dark:border-[#34485d] dark:bg-[#202d3c]";

const STORAGE_KEY = "quickAccessIds";
const TAB_STORAGE_KEY = "quickAccessTab";
const TOP_HIDDEN_STORAGE_KEY = "quickAccessHiddenTop";
const TOP_LIMIT = 8;

const currentWeek = () => {
  const monday = new Date(`${mxToday()}T00:00:00Z`);
  monday.setUTCDate(monday.getUTCDate() - (monday.getUTCDay() + 6) % 7);
  return monday.toISOString().slice(0, 10);
};

const readHiddenTop = () => {
  const week = currentWeek();
  try {
    const saved = JSON.parse(localStorage.getItem(TOP_HIDDEN_STORAGE_KEY));
    const ids = saved?.ids ?? saved?.slots;
    if (saved?.week === week && Array.isArray(ids)) return { week, ids: ids.filter(Boolean) };
  } catch {
    /* ignore */
  }
  return { week, ids: [] };
};

const TABS = [
  { id: "top", label: "Más vendidos" },
  { id: "pinned", label: "Fijados" },
  { id: "all", label: "Todos" },
];

const EMPTY_TEXT = {
  top: "Aquí aparecerán tus productos más vendidos",
  pinned: "Agrega productos con el botón Agregar para tenerlos a la mano",
  all: "Agrega productos con el botón Agregar para tenerlos a la mano",
};

// El grid se desmonta en cada búsqueda: la pestaña se guarda para que
// siga en la misma después de escanear.
const readTab = () => {
  try {
    const saved = localStorage.getItem(TAB_STORAGE_KEY);
    return TABS.some((t) => t.id === saved) ? saved : "top";
  } catch {
    return "top";
  }
};

const writeTab = (tab) => {
  try {
    localStorage.setItem(TAB_STORAGE_KEY, tab);
  } catch {
    /* ignore */
  }
};

const readFavorites = () => {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]");
    return Array.isArray(raw)
      ? raw.map((v) => parseInt(v)).filter((n) => Number.isFinite(n) && n > 0)
      : [];
  } catch {
    return [];
  }
};

const writeFavorites = (ids) => {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(ids));
  } catch {
    /* ignore */
  }
};

/**
 * Grid de productos rápidos con tres pestañas: Más vendidos (automáticos),
 * Fijados (los que el usuario agrega, en localStorage por caja) y Todos (ambos;
 * un producto que es top y además fijado sale una sola vez, marcado "Top").
 */
const QuickProductsGrid = React.memo(
  ({ onAddProduct, onOpenServicios, compact = false }) => {
    const [products, setProducts] = useState(null);
    const [favorites, setFavorites] = useState(readFavorites);
    const [hiddenTop, setHiddenTop] = useState(readHiddenTop);
    const [tab, setTab] = useState(readTab);
    const [pickerOpen, setPickerOpen] = useState(false);
    const [query, setQuery] = useState("");
    const [results, setResults] = useState([]);
    const [pickerIdx, setPickerIdx] = useState(-1);

    const addFavorite = (id) => {
      if (favorites.includes(id)) return;
      const next = [...favorites, id];
      setFavorites(next);
      writeFavorites(next);
      setPickerOpen(false);
      setQuery("");
      setResults([]);
      setPickerIdx(-1);
    };

    const removeFavorite = (e, id) => {
      e.stopPropagation();
      const next = favorites.filter((v) => v !== id);
      setFavorites(next);
      writeFavorites(next);
    };

    const removeTop = (id) => {
      const week = currentWeek();
      const ids = hiddenTop.week === week ? hiddenTop.ids : [];
      const next = { week, ids: [...ids, id] };
      setHiddenTop(next);
      try {
        localStorage.setItem(TOP_HIDDEN_STORAGE_KEY, JSON.stringify(next));
      } catch {
        /* ignore */
      }
    };

    useEffect(() => {
      const interval = setInterval(() => {
        const week = currentWeek();
        setHiddenTop((previous) => previous.week === week ? previous : { week, ids: [] });
      }, 60_000);
      return () => clearInterval(interval);
    }, []);

    // Devuelve el foco al buscador: el lector de códigos escribe como teclado
    // y no debe caer en la pestaña recién tocada.
    const changeTab = (next) => {
      setTab(next);
      writeTab(next);
      document.getElementById("barcode-input")?.focus();
    };

    // Carga/reaúsela de los accesos rápidos: también la dispara db-changed
    // (precio, stock o nombre cambiado en el Host) sin volver a la esqueleto.
    const loadFavorites = useCallback(() => {
      let cancelled = false;
      const normalize = (p) => ({
        ...p,
        sale_unit: p.sale_unit || "unit",
        price: p.price || 0,
        discount_percent: p.discount_percent || 0,
        stock: p.stock || 0,
      });
      (async () => {
        try {
          const [topRes, favRes] = await Promise.all([
            window.api.invoke("get-top-products", {}).catch(() => []),
            favorites.length > 0
              ? window.api.invoke("get-products-by-ids", favorites)
              : Promise.resolve([]),
          ]);
          if (cancelled) return;
          // Sólo productos que de verdad se han vendido.
          const top = (Array.isArray(topRes) ? topRes : [])
            .filter((p) => p?.id && Number(p.total_sold) > 0)
            .slice(0, TOP_LIMIT)
            .map((p) => ({ ...normalize(p), isTop: true }));
          const map = {};
          if (Array.isArray(favRes)) favRes.forEach((p) => { if (p?.id) map[p.id] = p; });
          const pinned = favorites
            .filter((id) => map[id])
            .map((id) => normalize(map[id]));
          setProducts({ top, pinned });
        } catch {
          if (!cancelled) setProducts({ top: [], pinned: [] });
        }
      })();
      return () => { cancelled = true; };
    }, [favorites]);

    useEffect(() => loadFavorites(), [loadFavorites]);

    // In vivo: precios/stock al día; el carrito en curso queda intacto
    // (reglas 1 y 3).
    useDbChanges(() => loadFavorites(), ["products", "product_prices", "sales"]);

    useEffect(() => {
      if (!pickerOpen || query.trim().length < 1) { setResults([]); return; }
      let cancelled = false;
      (async () => {
        try {
          const res = await window.api.invoke("search-products", query.trim());
          if (!cancelled) setResults(Array.isArray(res) ? res : []);
        } catch {
          if (!cancelled) setResults([]);
        }
      })();
      return () => { cancelled = true; };
    }, [pickerOpen, query]);

    const handlePickerKeyDown = (e) => {
      if (results.length === 0) return;
      if (e.key === "ArrowDown") {
        e.preventDefault();
        e.stopPropagation();
        setPickerIdx((p) => (p < results.length - 1 ? p + 1 : 0));
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        e.stopPropagation();
        setPickerIdx((p) => (p > 0 ? p - 1 : results.length - 1));
      } else if (e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        if (pickerIdx >= 0) addFavorite(results[pickerIdx].id);
        else if (results.length > 0) addFavorite(results[0].id);
      }
    };

    const top = (products?.top || []).filter((p) => !hiddenTop.ids.includes(p.id));
    const topIds = new Set(top.map((p) => p.id));
    const pinned = products?.pinned || [];
    const groups = {
      top,
      pinned,
      all: [...top, ...pinned.filter((p) => !topIds.has(p.id))],
    };
    const visible = groups[tab];

    return (
      <div className="flex flex-col items-center px-4 pb-2 pt-1">
        <div className="mb-3 flex w-full flex-wrap items-center justify-between gap-2">
          <Tabs value={tab} onValueChange={changeTab}>
            <TabsList aria-label="Productos rápidos" className="dark:border-0 dark:bg-[#223144] dark:text-slate-300">
              {TABS.map((t) => (
                <TabsTrigger key={t.id} value={t.id} className="font-semibold">
                  {t.label}
                  {products !== null && (
                    <span className="text-xs tabular-nums opacity-70">
                      {groups[t.id].length}
                    </span>
                  )}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
          <div className="flex items-center justify-end gap-1.5">
            <Hint label="Fijar producto a accesos rápidos">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setPickerOpen(true)}
                className="h-9"
              >
                <Plus aria-hidden="true" />
                Agregar
              </Button>
            </Hint>
            {onOpenServicios && (
              <Hint label="Recargas y pagos de servicios">
                <Button
                  type="button"
                  size="sm"
                  onClick={onOpenServicios}
                  className="h-9 shadow-md"
                >
                  <Zap aria-hidden="true" />
                  Servicios
                </Button>
              </Hint>
            )}
          </div>
        </div>

        {products === null ? (
          <div className={cn("grid w-full gap-2.5", GRID_CLS[compact ? "compact" : "default"])}>
            {Array.from({ length: 4 }).map((_, i) => (
              <div key={i} className={cn("flex h-[6.5rem] items-center gap-3 rounded-xl border border-border bg-card p-2.5", DARK_PRODUCT_SURFACE)}>
                <Skeleton className="size-[4.25rem] shrink-0 rounded-lg" />
                <div className="flex-1 space-y-2">
                  <Skeleton className="h-3 w-4/5" />
                  <Skeleton className="h-4 w-1/2" />
                </div>
              </div>
            ))}
          </div>
        ) : visible.length === 0 ? (
          <p className="py-8 text-xs text-muted-foreground">
            {EMPTY_TEXT[tab]}
          </p>
        ) : (
          <div className={cn("grid w-full gap-2.5", GRID_CLS[compact ? "compact" : "default"])}>
            {visible.map((p) => {
              const canRemove = tab === "pinned" || p.isTop;
              const removeLabel = tab === "pinned"
                ? "Quitar de accesos rápidos"
                : "Quitar de Más vendidos esta semana";
              const promo = promoInfo(p, 1);
              const finalPrice = promo.unit;
              const hasPromo = promo.applied || (p.discount_percent || 0) > 0;
              const out = p.stock > 0 && p.stock <= 2;
              const unitLabel = isContainerUnit(p.sale_unit) ? unitLabels(p.sale_unit)?.badge || "c/u" : p.sale_unit === "weight" ? "kg" : "c/u";
              return (
                <div
                  key={p.id}
                  onClick={() => onAddProduct(p)}
                  className={cn(
                    "group relative flex h-[6.5rem] w-full cursor-pointer select-none items-center gap-3 overflow-hidden rounded-xl border border-border/70 bg-card p-2.5 text-left shadow-[0_3px_6px_-2px_rgba(0,0,0,0.20)] transition-all duration-200 hover:-translate-y-0.5 hover:border-primary/50 hover:shadow-md active:translate-y-0 active:scale-[0.985] active:shadow-sm",
                    DARK_PRODUCT_SURFACE,
                    "dark:hover:border-[#5790ab] dark:hover:bg-[#27384a]",
                  )}
                >
                  {/* Foto del producto; sin foto, iniciales con la paleta de marca. */}
                  <div className="relative shrink-0">
                  {p.image_path ? (
                    <img
                      src={p.image_path}
                      alt=""
                      className="size-[4.25rem] shrink-0 rounded-lg border border-border/60 bg-muted object-cover"
                    />
                  ) : (
                    <InitialsAvatar
                      id={p.id}
                      name={p.name}
                      className="size-[4.25rem] rounded-lg text-base"
                    />
                  )}
                  {tab === "all" && p.isTop && (
                    <Badge
                      variant="warning"
                      className="pointer-events-none absolute left-0.5 top-0.5 border-card/80 px-1.5 py-0 font-bold leading-4 shadow-sm"
                    >
                      <Flame aria-hidden="true" />
                      Top
                    </Badge>
                  )}
                  </div>
                  <div className="flex h-full min-w-0 flex-1 flex-col justify-between py-0.5">
                    <span
                      className={cn(
                        "line-clamp-2 text-sm font-semibold leading-tight text-foreground",
                        canRemove && "pr-5",
                      )}
                    >
                      {p.name}
                    </span>
                    <div className="min-w-0">
                      <div className="flex items-baseline gap-1.5">
                        <span className="text-lg font-bold leading-none text-foreground tabular-nums">
                          {fmtMoney(finalPrice)}
                        </span>
                        {hasPromo && (
                          <span className="text-xs leading-none text-muted-foreground line-through tabular-nums">
                            {fmtMoney(p.price)}
                          </span>
                        )}
                        <span className="text-[11px] leading-none text-muted-foreground">{unitLabel}</span>
                      </div>
                      {((p.discount_percent || 0) > 0 && !promo.applied) || out ? (
                        <div className="mt-1 flex gap-1">
                          {(p.discount_percent || 0) > 0 && !promo.applied && (
                            <Badge variant="soft-destructive" className="px-1.5 py-0">
                              -{p.discount_percent}%
                            </Badge>
                          )}
                          {out && (
                            <Badge variant="soft-warning" className="px-1.5 py-0">
                              Quedan {p.stock}
                            </Badge>
                          )}
                        </div>
                      ) : null}
                    </div>
                  </div>
                  {canRemove && (
                  <Hint label={removeLabel}>
                    <button
                      type="button"
                      onClick={(e) => {
                        if (tab === "pinned") {
                          removeFavorite(e, p.id);
                        } else {
                          e.stopPropagation();
                          document.getElementById("barcode-input")?.focus();
                          removeTop(p.id);
                        }
                      }}
                      onPointerDown={(e) => e.stopPropagation()}
                      aria-label={`${removeLabel}: ${p.name}`}
                      className="absolute right-1.5 top-1.5 z-30 inline-flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground opacity-0 transition-all duration-150 hover:bg-destructive/10 hover:text-destructive focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring group-hover:opacity-100"
                    >
                      <X size={14} />
                    </button>
                  </Hint>
                  )}
                </div>
              );
            })}
          </div>
        )}

        <Dialog open={pickerOpen} onOpenChange={setPickerOpen}>
          <DialogPortal>
            <DialogContent className="max-w-md">
              <DialogHeader>
                <DialogTitle>Fijar a accesos rápidos</DialogTitle>
              </DialogHeader>
              <Input
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setPickerIdx(-1);
                }}
                onKeyDown={handlePickerKeyDown}
                placeholder="Buscar producto…"
                autoFocus
              />
              <div className="max-h-72 overflow-y-auto divide-y">
                {query.trim().length < 1 ? (
                  <p className="px-3 py-4 text-xs text-muted-foreground">Escribí para buscar productos.</p>
                ) : results.length === 0 ? (
                  <p className="px-3 py-4 text-xs text-muted-foreground">Sin resultados.</p>
                ) : (
                  results.map((p, index) => (
                    <button key={p.id} type="button" onClick={() => addFavorite(p.id)}
                      onMouseEnter={() => setPickerIdx(index)}
                      className={cn(
                        "flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-sm transition-colors",
                        index === pickerIdx
                          ? "bg-primary/10 text-foreground"
                          : "hover:bg-muted"
                      )}>
                      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
                        <PackagePlus size={15} />
                      </span>
                      <span className="min-w-0 flex-1 truncate font-medium">{p.name}</span>
                      <span className="text-xs text-foreground tabular-nums">{fmtMoney(p.price)}</span>
                    </button>
                  ))
                )}
              </div>
              {results.length > 0 && (
                <p className="pt-2 text-center text-[0.68rem] font-medium text-muted-foreground">
                  <Kbd>↑↓</Kbd> navega · <Kbd>Enter</Kbd> fija
                </p>
              )}
            </DialogContent>
          </DialogPortal>
        </Dialog>
      </div>
    );
  },
);

export default QuickProductsGrid;
