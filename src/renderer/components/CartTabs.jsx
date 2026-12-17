import React from "react";
import { Plus, X, ShoppingCart } from "lucide-react";

import { cn } from "@/lib/utils";
import { fmtMoney } from "@/utils/format";
import { Button } from "./ui/button";
import { Hint } from "./ui/hint";
import { TooltipProvider } from "./ui/tooltip";

/**
 * Barra compacta de ventas abiertas, integrada en la terminal.
 * - Venta activa señalada con una línea inferior.
 * - Los importes provienen del cálculo de la terminal.
 * - "Nueva" junto a la última pestaña y fuera del área desplazable.
 * - Scroll: la rueda del ratón se convierte a eje X y el borde derecho se
 *   funde mientras haya pestañas fuera de vista (la barra se oculta a propósito).
 * - Sin leyenda de atajos: el keydown de la terminal NO implementa Alt+F ni
 *   Alt+←/→, así que no se anuncian atajos que no existen (Alt+F además cae
 *   en la captura del código de barras).
 */
export const CartTabs = React.memo(
  ({ carts, totals, activeIndex, onNewSale, onSwitch, onCancel }) => {
    const stripRef = React.useRef(null);
    const [canScrollRight, setCanScrollRight] = React.useState(false);

    // ¿Faltan pestañas por ver? Se recalcula al cambiar el conteo, al hacer
    // scroll y al redimensionar; gobierna el fundido del borde derecho.
    const syncScrollHint = React.useCallback(() => {
      const el = stripRef.current;
      if (!el) return;
      const more = el.scrollWidth - el.clientWidth - el.scrollLeft > 4;
      setCanScrollRight((prev) => (prev === more ? prev : more));
    }, []);

    const tabsCount = carts?.length ?? 0;

    React.useEffect(() => {
      const strip = stripRef.current;
      if (!strip) return;

      syncScrollHint();
      const observer = new ResizeObserver(syncScrollHint);
      observer.observe(strip);
      for (const tab of strip.children) observer.observe(tab);
      return () => observer.disconnect();
    }, [tabsCount, syncScrollHint]);

    // Rueda del ratón → eje X: Chrome no encadena el scroll vertical al
    // horizontal, así que sin esto la rueda "no hace nada" en la tira.
    // deltaMode 1 = líneas (ratones clásicos) → convertir a px.
    const handleWheel = (e) => {
      const el = stripRef.current;
      if (!el || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
      if (el.scrollWidth <= el.clientWidth) return;
      el.scrollLeft += e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
    };

    if (!carts || carts.length === 0) return null;

    return (
      <TooltipProvider delayDuration={300}>
        <div className="flex h-12 shrink-0 items-center gap-2 border-b border-border/65 bg-card px-3" onKeyDown={e => {
          if (e.key === "Tab") e.stopPropagation();
        }}>
          <div
            ref={stripRef}
            role="tablist"
            aria-label="Ventas abiertas"
            onScroll={syncScrollHint}
            onWheel={handleWheel}
            className={cn(
              "no-scrollbar flex h-full min-w-0 flex-[0_1_auto] select-none items-stretch gap-1 overflow-x-auto",
              canScrollRight &&
                "[mask-image:linear-gradient(to_right,#000_calc(100%_-_32px),transparent)] [-webkit-mask-image:linear-gradient(to_right,#000_calc(100%_-_32px),transparent)]",
            )}
          >
            {carts.map((cart, index) => {
              const count = cart.items.length;
              const total = totals[index];
              const active = index === activeIndex;
              const saleLabel = `Venta #${cart.folio ?? index + 1}`;

              return (
                <Hint key={cart.id} label={count > 0 ? `${count} ${count === 1 ? "producto" : "productos"} · Total ${fmtMoney(total)}` : "Sin productos"}>
                  <div
                    role="tab"
                    tabIndex={0}
                    aria-selected={active}
                    onClick={() => onSwitch(index)}
                    onKeyDown={(e) => {
                      if (e.target !== e.currentTarget) return;
                      const keys = ["ArrowLeft", "ArrowRight", "Home", "End"];
                      if (keys.includes(e.key)) {
                        e.preventDefault();
                        e.stopPropagation();
                        const next = e.key === "Home" ? 0 : e.key === "End" ? carts.length - 1 : (index + (e.key === "ArrowRight" ? 1 : -1) + carts.length) % carts.length;
                        onSwitch(next);
                        stripRef.current?.querySelectorAll('[role="tab"]')[next]?.focus();
                        return;
                      }
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        e.stopPropagation();
                        onSwitch(index);
                      }
                    }}
                    className={cn(
                      "group relative flex max-w-[288px] shrink-0 cursor-pointer items-center gap-3 px-3 text-sm transition-colors duration-150 motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                      active
                        ? "font-semibold text-foreground"
                        : "font-medium text-muted-foreground hover:bg-muted/40 hover:text-foreground",
                    )}
                  >
                    <span aria-hidden="true" className={cn("pointer-events-none absolute inset-x-3 bottom-0 h-[3px] rounded-full bg-[hsl(var(--terminal-blue))] transition-opacity duration-150 motion-reduce:transition-none", active ? "opacity-100" : "opacity-0")} />
                    <ShoppingCart size={14} aria-hidden className={cn("shrink-0 transition-colors duration-150 motion-reduce:transition-none", active ? "text-[hsl(var(--terminal-blue))]" : "text-muted-foreground")} />
                    <span className="truncate leading-tight">{saleLabel}</span>
                    {count > 0 && <>
                      <span className="sr-only">{count} productos</span>
                      <span className={cn("ml-1 shrink-0 text-sm font-semibold leading-tight tabular-nums", active ? "text-foreground" : "text-muted-foreground")}>{fmtMoney(total)}</span>
                    </>}
                    {carts.length > 1 && (
                      <Hint label="Cancelar venta">
                        <button
                          type="button"
                          aria-label={`Cancelar ${saleLabel}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            onCancel(index);
                          }}
                          className={cn(
                            "flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-all duration-150 motion-reduce:transition-none hover:bg-destructive/10 hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                            !active &&
                              "opacity-0 group-hover:opacity-100 focus-visible:opacity-100 group-focus-visible:opacity-100",
                          )}
                        >
                          <X size={14} aria-hidden />
                        </button>
                      </Hint>
                    )}
                  </div>
                </Hint>
              );
            })}
          </div>

          <Hint label="Nueva venta rápida">
            <Button
              type="button"
              variant="ghost"
              onClick={onNewSale}
              className="h-8 shrink-0 gap-1.5 px-2.5 text-xs font-medium text-muted-foreground hover:text-foreground"
            >
              <Plus aria-hidden="true" className="translate-y-px" />
              Nueva venta
            </Button>
          </Hint>
        </div>
      </TooltipProvider>
    );
  },
);

export default CartTabs;
