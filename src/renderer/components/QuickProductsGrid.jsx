import React, { useCallback, useEffect, useState } from "react";
import { useDbChanges } from "../lib/useDbChanges";
import { PackagePlus, Zap, Plus, X, SlidersHorizontal, GripVertical, Pin } from "lucide-react";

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

import { Button } from "./ui/button";
import { InitialsAvatar } from "./ui/initials-avatar";


import { Tabs, TabsList, TabsTrigger } from "./ui/tabs";
import { fmtMoney } from "@/utils/format";
import { isContainerUnit } from "../utils/unitLabels";
import { calcFinalPrice, piecePriceOf, promoInfo } from "../utils/cartMath";
import { mxToday } from "../utils/dateUtils";

const GRID_CLS = {
  compact: "grid-cols-[repeat(auto-fill,minmax(min(100%,180px),1fr))]",
  default: "grid-cols-[repeat(auto-fill,minmax(min(100%,220px),1fr))]",
};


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
  { id: "pinned", label: "Fijados" },
  { id: "top", label: "Más vendidos" },
];


// El grid se desmonta en cada búsqueda: la pestaña se guarda para que
// siga en la misma después de escanear.
const readTab = () => {
  try {
    const saved = localStorage.getItem(TAB_STORAGE_KEY);
    return TABS.some((t) => t.id === saved) ? saved : "pinned";
  } catch {
    return "pinned";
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
 * Accesos fijos ordenables por caja y productos más vendidos automáticos.
 */
const QuickProductsGrid = React.memo(
  ({ onAddProduct, onOpenServicios, compact = false }) => {
    const [products, setProducts] = useState(null);
    const [favorites, setFavorites] = useState(readFavorites);
    const [hiddenTop, setHiddenTop] = useState(readHiddenTop);
    const [tab, setTab] = useState(readTab);
    const [pickerOpen, setPickerOpen] = useState(false);
    const [customizing, setCustomizing] = useState(false);
    const [draggingId, setDraggingId] = useState(null);
    const [dropTargetId, setDropTargetId] = useState(null);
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

    const moveFavorite = (id, direction) => {
      const index = favorites.indexOf(id);
      const target = index + direction;
      if (index < 0 || target < 0 || target >= favorites.length) return;
      const next = [...favorites];
      [next[index], next[target]] = [next[target], next[index]];
      setFavorites(next);
      writeFavorites(next);
    };

    const dropFavorite = (targetId) => {
      if (draggingId === null || draggingId === targetId) return;
      const next = [...favorites];
      const from = next.indexOf(draggingId);
      const to = next.indexOf(targetId);
      if (from < 0 || to < 0) return;
      next.splice(from, 1);
      next.splice(to, 0, draggingId);
      setFavorites(next);
      writeFavorites(next);
      setDraggingId(null);
      setDropTargetId(null);
    };

    const navigateProducts = (e) => {
      const button = e.target.closest('[data-quick-product]');
      if (!button) return;
      if (customizing && tab === "pinned" && e.altKey && ["ArrowLeft", "ArrowRight"].includes(e.key)) {
        e.preventDefault();
        e.stopPropagation();
        moveFavorite(Number(button.dataset.quickProduct), e.key === "ArrowLeft" ? -1 : 1);
        return;
      }
      if (e.key === "Escape") {
        e.stopPropagation();
        document.getElementById("barcode-input")?.focus();
        return;
      }
      if (["Enter", " "].includes(e.key)) { e.stopPropagation(); return; }
      if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(e.key)) return;
      e.preventDefault();
      e.stopPropagation();
      const buttons = [...e.currentTarget.querySelectorAll('[data-quick-product]')];
      const index = buttons.indexOf(button);
      const columns = getComputedStyle(e.currentTarget).gridTemplateColumns.split(" ").length;
      const delta = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -columns, ArrowDown: columns }[e.key] || 0;
      const next = e.key === "Home" ? 0 : e.key === "End" ? buttons.length - 1 : Math.max(0, Math.min(buttons.length - 1, index + delta));
      buttons[next]?.focus();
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

    const pinned = products?.pinned || [];
    const groups = {
      top,
      pinned,

    };
    const visible = groups[tab];

    return (
      <div className="flex flex-col px-2 pb-3 pt-2 sm:px-3" onKeyDown={e => {
        if (e.key === "Tab") e.stopPropagation();
      }}>
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold">Accesos rápidos</h3>
          </div>
          <div className="flex items-center gap-1.5">
            <Button type="button" variant="outline" size="sm" className={cn("h-9", customizing && "border-primary/30 bg-primary/5")} aria-pressed={customizing} onClick={() => setCustomizing(v => !v)}>
              <SlidersHorizontal aria-hidden />{customizing ? "Listo" : "Personalizar"}
            </Button>
            {onOpenServicios && <Button type="button" size="sm" className="bg-primary text-primary-foreground shadow-sm" onClick={onOpenServicios}><Zap aria-hidden />Servicios</Button>}
          </div>
        </div>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <Tabs value={tab} onValueChange={changeTab}>
            <TabsList aria-label="Productos rápidos">
              {TABS.map(t => <TabsTrigger key={t.id} value={t.id}>{t.label}<span className="text-[11px] tabular-nums opacity-60">{groups[t.id].length}</span></TabsTrigger>)}
            </TabsList>
          </Tabs>
          {(customizing || tab === "pinned") && <Button type="button" variant="ghost" size="sm" onClick={() => setPickerOpen(true)}><Plus aria-hidden />Fijar producto</Button>}
        </div>
        {customizing && <p className="mb-3 text-xs text-muted-foreground">{tab === "pinned" ? "Arrastra las tarjetas para ordenarlas. Con teclado, usa Alt + ← →." : "Oculta productos de Más vendidos durante esta semana."}</p>}
        {products === null ? (
          <div className={cn("grid w-full gap-2.5", GRID_CLS[compact ? "compact" : "default"])}>
            {Array.from({ length: 6 }).map((_, i) => <div key={i} className="h-28 rounded-xl border border-border/70 p-4"><Skeleton className="mb-3 h-4 w-4/5" /><Skeleton className="h-5 w-1/2" /></div>)}
          </div>
        ) : visible.length === 0 ? (
          <div className="flex min-h-48 flex-col items-center justify-center rounded-xl border border-dashed border-border px-5 py-8 text-center">
            <Pin size={24} strokeWidth={1.5} className="mb-3 text-muted-foreground" aria-hidden />
            <p className="text-sm font-semibold">{tab === "pinned" ? "Deja tus favoritos a la mano" : "Tus más vendidos aparecerán aquí"}</p>
            <p className="mt-1 max-w-xs text-xs leading-relaxed text-muted-foreground">{tab === "pinned" ? "Fija los productos que buscas seguido. Conservarán el orden que elijas en esta caja." : "Se actualizan con las ventas registradas. También puedes fijar tus propios accesos."}</p>
            <Button type="button" variant="outline" size="sm" className="mt-4" onClick={() => setPickerOpen(true)}><Plus aria-hidden />Fijar producto</Button>
          </div>
        ) : (
          <div className={cn("grid w-full gap-2.5", GRID_CLS[compact ? "compact" : "default"])} onKeyDown={navigateProducts}>
            {visible.map((p) => {
              const isMultiFormat = isContainerUnit(p.sale_unit);
              const displayPrice = isMultiFormat ? piecePriceOf(p) : p.price;
              const promo = isMultiFormat
                ? { unit: calcFinalPrice(displayPrice, p.discount_percent) }
                : promoInfo(p, 1);
              const hasPromo = Number(displayPrice) - Number(promo.unit) > 0.005;
              const savingPercent = hasPromo ? Math.round((1 - promo.unit / displayPrice) * 100) : 0;
              const unitLabel = isMultiFormat ? "c/u" : p.sale_unit === "weight" ? "kg" : "c/u";
              return (
                <div key={p.id}
                  draggable={customizing && tab === "pinned"}
                  onDragStart={e => {
                    if (!customizing || tab !== "pinned") { e.preventDefault(); return; }
                    e.dataTransfer.effectAllowed = "move";
                    e.dataTransfer.setData("text/plain", String(p.id));
                    setDraggingId(p.id);
                  }}
                  onDragOver={e => {
                    if (draggingId === null || !customizing || tab !== "pinned") return;
                    e.preventDefault();
                    e.dataTransfer.dropEffect = "move";
                    setDropTargetId(p.id);
                  }}
                  onDrop={e => { e.preventDefault(); dropFavorite(p.id); }}
                  onDragEnd={() => { setDraggingId(null); setDropTargetId(null); }}
                  className={cn("quick-product-card flex flex-col overflow-hidden rounded-xl border border-border/80 transition-[border-color,box-shadow,opacity]", customizing && tab === "pinned" && "cursor-grab active:cursor-grabbing", draggingId === p.id && "opacity-40", dropTargetId === p.id && draggingId !== p.id && "ring-2 ring-ring ring-offset-2 ring-offset-background")}>
                  <button type="button" data-quick-product={p.id} aria-label={customizing ? "Personalizar " + p.name : "Agregar " + p.name} onClick={() => { if (!customizing) onAddProduct(p); }} className={cn("quick-product relative flex min-h-32 w-full flex-1 flex-col gap-3 p-3 text-left transition-colors", customizing ? "cursor-grab" : "cursor-pointer hover:bg-muted/25 active:bg-muted/60")}>
                    <span className="flex w-full items-start gap-2.5">
                      {p.image_path ? <img draggable={false} src={p.image_path} alt="" className="size-10 shrink-0 rounded-lg border border-border/40 bg-card object-contain" /> : <InitialsAvatar id={p.id} name={p.name} className="size-10 shrink-0 rounded-lg text-sm" />}
                      <span className="line-clamp-3 min-w-0 self-center text-sm font-semibold leading-[18px] text-foreground">{p.name}</span>
                    </span>
                    <span className="mt-auto flex w-full flex-col gap-1.5 pr-10">
                      <span className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                        <span className="text-xl font-bold leading-6 tracking-tight tabular-nums">{fmtMoney(promo.unit)}</span>
                        {hasPromo && <span className="text-xs tabular-nums text-muted-foreground"><span className="sr-only">Antes </span><s>{fmtMoney(displayPrice)}</s></span>}
                      </span>
                      <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] leading-4">
                        <span className="text-muted-foreground">{unitLabel === "c/u" ? "por pieza" : "por " + unitLabel}</span>
                        {savingPercent > 0 && <span className="rounded bg-success/10 px-1.5 font-semibold text-success">−{savingPercent}%</span>}
                        {p.stock > 0 && p.stock <= 2 && <span className="inline-flex items-center gap-1 rounded bg-amber-50 px-1.5 font-medium text-amber-800 dark:bg-amber-400/10 dark:text-amber-200"><span className="size-1 rounded-full bg-current" aria-hidden />Quedan {p.stock}{p.sale_unit === "weight" ? " kg" : ""}</span>}
                      </span>
                    </span>
                    {!customizing && <span className="quick-product-add absolute bottom-3 right-3 flex size-8 items-center justify-center rounded-lg" aria-hidden><Plus size={18} /></span>}
                  </button>
                  {customizing && <div className="flex items-center justify-between border-t border-border/70 bg-muted/30 px-2 py-1">
                    <div className="flex gap-1">
                      {tab === "pinned" && <span className="flex items-center gap-1.5 px-1 text-[11px] text-muted-foreground"><GripVertical size={15} aria-hidden />Arrastrar</span>}
                    </div>
                    <Button type="button" variant="ghost" size="icon-sm" aria-label={"Quitar " + p.name} onClick={e => tab === "pinned" ? removeFavorite(e, p.id) : removeTop(p.id)}><X aria-hidden /></Button>
                  </div>}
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
