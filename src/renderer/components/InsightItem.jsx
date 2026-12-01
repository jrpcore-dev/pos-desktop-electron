import React, { useState } from "react";
import {
  CalendarClock,
  Check,
  ChevronLeft,
  ChevronRight,
  Info,
  PackageMinus,
  Percent,
  ShoppingBasket,
  PackageX,
  Snail,
  TrendingUp,
} from "lucide-react";

import { cn } from "@/lib/utils";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Hint } from "./ui/hint";
import { useToast } from "./ToastProvider";

// Un aviso de la bandeja "Avisos del negocio" (fila dentro de una lista con
// divisores). Según `type` muestra sus acciones (ver src/main/smart-alerts.js):
//   expiry     → Reducir (merma) · Rebajar · Ya no hay
//   slow_stock → por producto: Rebajar / Promoción (abre el producto en
//                Inventario, en esa sección)
//   reorder    → sólo recomendación
//   otros      → "Ver detalle" navega a su ruta (pulso semanal)

const DISCOUNTS = [10, 20, 30, 50];
const PRODUCTS_PER_PAGE = 3;
// Valores por si el aviso guardado es anterior a que se incluyeran en `payload`.
const REORDER_DEFAULTS = { velocityDays: 28, alertDays: 7 };

// Avisos que piden hacer algo; el resto son sugerencias.
export const ACTIONABLE_TYPES = ["expiry", "slow_stock"];

const META = {
  expiry: { icon: CalendarClock, cls: "bg-warning/15 text-amber-600 dark:text-warning" },
  slow_stock: { icon: Snail, cls: "bg-info/12 text-info" },
  reorder: { icon: ShoppingBasket, cls: "bg-primary/10 text-primary" },
  stock_selling_fast: { icon: TrendingUp, cls: "bg-warning/15 text-amber-600 dark:text-warning" },
  stock_depleted: { icon: PackageX, cls: "bg-destructive/10 text-destructive" },
  weekly_pulse: { icon: TrendingUp, cls: "bg-success/12 text-success" },
};

const parsePayload = (raw) => {
  try {
    return JSON.parse(raw || "{}");
  } catch {
    return {};
  }
};

const wholePesos = (amount) =>
  `$${amount.toLocaleString("es-MX", { maximumFractionDigits: 0 })}`;

const slowStockSummary = (payload, body) => {
  if ([payload.productCount, payload.daysWithoutSales, payload.inventoryValue].every(Number.isFinite)) {
    return payload;
  }

  // Avisos guardados antes de agregar estos campos: rescatamos los números del
  // texto. Cubre las dos redacciones que tuvo este aviso.
  const legacy = body?.match(
    /(\d+)\s+productos?\s+sin\s+(?:ventas|vender)\s+en\s+(?:los\s+)?(?:últimos\s+)?(\d+)\s+días[\s\S]*?\$([\d,]+)/,
  );
  if (!legacy) return null;
  const [, count, days, value] = legacy;
  return {
    productCount: Number(count),
    daysWithoutSales: Number(days),
    inventoryValue: Number(value.replaceAll(",", "")),
  };
};

// "hace 5 min", "hace 2 h", "ayer", "hace 3 d" desde un DATETIME UTC de SQLite.
const timeAgo = (sqlDate) => {
  if (!sqlDate) return "";
  const ms = Date.now() - new Date(`${String(sqlDate).replace(" ", "T")}Z`).getTime();
  const min = Math.floor(ms / 60000);
  if (min < 1) return "ahora";
  if (min < 60) return `hace ${min} min`;
  const h = Math.floor(min / 60);
  if (h < 24) return `hace ${h} h`;
  const d = Math.floor(h / 24);
  return d === 1 ? "ayer" : `hace ${d} d`;
};

// Fila de porcentajes para "Rebajar".
const DiscountPicker = ({ onPick, busy }) => (
  <div className="flex items-center gap-1">
    {DISCOUNTS.map((pct) => (
      <button
        key={pct}
        type="button"
        disabled={busy}
        onClick={() => onPick(pct)}
        className="h-7 cursor-pointer rounded-md border border-warning/40 bg-warning/10 px-2 text-xs font-semibold text-amber-700 tabular-nums transition-colors hover:bg-warning/20 disabled:opacity-50 dark:text-warning"
      >
        {pct}%
      </button>
    ))}
  </div>
);

// Explica el criterio del aviso sin llenar la tarjeta de texto: un ícono con
// tooltip alcanza y se puede abrir también con teclado.
const InsightHelp = ({ label }) => (
  <Hint label={label} side="bottom">
    <button
      type="button"
      aria-label={`Cómo se calcula: ${label}`}
      className="flex size-5 shrink-0 cursor-help items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
    >
      <Info className="size-3.5" aria-hidden="true" />
    </button>
  </Hint>
);

const InsightProducts = ({ items = [], more = 0, columnLabel, help, moreLabel, children }) => {
  const [page, setPage] = useState(0);
  const pageCount = Math.ceil(items.length / PRODUCTS_PER_PAGE);
  const currentPage = Math.min(page, Math.max(0, pageCount - 1));
  const start = currentPage * PRODUCTS_PER_PAGE;
  const end = Math.min(start + PRODUCTS_PER_PAGE, items.length);
  if (!items.length) return null;

  return (
    <div className="mt-2.5">
      <div className="overflow-hidden rounded-lg border border-border bg-card shadow-sm">
        {pageCount > 1 && (
          <div className="flex flex-wrap items-center justify-between gap-1.5 border-b border-border bg-card px-3 py-1.5">
            <span aria-live="polite" className="text-[11px] font-medium text-muted-foreground tabular-nums">
              Productos {start + 1}–{end} de {items.length}
            </span>
            <div className="flex items-center gap-1">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 gap-0.5 px-1.5 [&_svg]:size-3.5"
                aria-label="Productos anteriores"
                disabled={currentPage === 0}
                onClick={() => setPage(currentPage - 1)}
              >
                <ChevronLeft aria-hidden="true" />
                Anterior
              </Button>
              <Button
                type="button"
                variant={currentPage < pageCount - 1 ? "default" : "outline"}
                size="sm"
                className="h-7 gap-0.5 px-1.5 [&_svg]:size-3.5"
                aria-label="Productos siguientes"
                disabled={currentPage >= pageCount - 1}
                onClick={() => setPage(currentPage + 1)}
              >
                Siguiente <ChevronRight aria-hidden="true" />
              </Button>
            </div>
          </div>
        )}
        <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 border-b border-border bg-primary/5 px-3 py-1.5 text-[11px] font-semibold text-foreground">
          <span>Producto</span>
          <span className="flex items-center gap-1">
            {columnLabel}
            {help}
          </span>
        </div>
        <ul className="divide-y divide-border/60 [&>li]:transition-colors [&>li:nth-child(even)]:bg-muted/20 [&>li:hover]:bg-muted/40 [&>li:focus-within]:bg-muted/40">
          {items.slice(start, end).map(children)}
        </ul>
      </div>
      {more > 0 && (
        <p className="mt-1.5 text-[11px] text-muted-foreground">
          {moreLabel || `${more} ${more === 1 ? "producto adicional" : "productos adicionales"}`}
        </p>
      )}
    </div>
  );
};

const InsightItem = ({
  insight,
  isAdmin,
  cashierId,
  onResolved,
  onMarkRead,
  onNavigate,
  onOpenProduct,
  onOpenPurchaseList,
}) => {
  const notify = useToast();
  const payload = parsePayload(insight.payload);
  const stockSummary = insight.type === "slow_stock" ? slowStockSummary(payload, insight.body) : null;
  const meta = META[insight.type] || META.weekly_pulse;
  const Icon = meta.icon;
  const [busy, setBusy] = useState(false);
  // "reduce" | "discount" | `discount:<productId>` — panel abierto.
  const [panel, setPanel] = useState(null);
  const [qty, setQty] = useState(() =>
    payload.saleUnit === "weight" ? String(payload.qty ?? "") : String(Math.round(payload.qty || 0)),
  );

  const act = async (args, { resolves = true, success } = {}) => {
    setBusy(true);
    try {
      const res = await window.api.invoke("insight-action", {
        insightId: insight.id,
        role: isAdmin ? "admin" : "cashier",
        cashierId,
        ...args,
      });
      if (!res?.success) {
        notify(res?.error || "No se pudo aplicar la acción", "error");
        return;
      }
      if (success) notify(success(res), "success");
      setPanel(null);
      if (resolves) onResolved(insight.id);
    } finally {
      setBusy(false);
    }
  };

  const discountMsg = (res) =>
    `${res.productName}: rebaja del ${res.percent}% aplicada${
      insight.type === "expiry" ? " hasta su caducidad" : ""
    }.`;

  const markAsRead = async () => {
    setBusy(true);
    try {
      await onMarkRead(insight.id);
    } catch (error) {
      notify(error?.message || "No se pudo marcar el aviso como leído.", "error");
    } finally {
      setBusy(false);
    }
  };

  const ownerOnly = isAdmin ? null : "Solo el propietario";
  const reorder = {
    velocityDays: payload.velocityDays ?? REORDER_DEFAULTS.velocityDays,
    alertDays: payload.alertDays ?? REORDER_DEFAULTS.alertDays,
  };

  return (
    <li className="group min-w-0 rounded-xl border border-border bg-card px-3 py-3 text-left shadow-sm">
      <div className="flex flex-wrap items-start gap-x-2.5 gap-y-2">
        <span className={cn("flex size-9 shrink-0 items-center justify-center rounded-lg ring-1 ring-inset ring-current/15", meta.cls)}>
          <Icon className="size-4" aria-hidden="true" />
        </span>
        <div className="min-w-0 flex-1 basis-24">
          <h3 className="break-words text-sm font-semibold leading-snug text-foreground">{insight.title}</h3>
          {insight.created_at && (
            <p className="mt-0.5 text-[11px] text-muted-foreground tabular-nums">
              {timeAgo(insight.created_at)}
            </p>
          )}
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={markAsRead}
          aria-label={`Marcar como leído: ${insight.title}`}
          className="ml-auto h-7 shrink-0 gap-1 px-2 text-[11px] text-muted-foreground hover:text-primary [&_svg]:size-3.5"
        >
          <Check aria-hidden="true" /> Marcar como leído
        </Button>
      </div>
      {(stockSummary || insight.body) && (
        <p className="mt-2 text-[13px] leading-relaxed text-muted-foreground">
          {stockSummary ? (
            <>Estos productos siguen en inventario y no registraron ventas en los <strong className="font-semibold text-foreground">últimos {stockSummary.daysWithoutSales} días</strong>.</>
          ) : insight.body}
        </p>
      )}

      {stockSummary && (
        <div className="mt-2.5 rounded-lg border border-info/20 bg-info/5 shadow-xs">
          <dl className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.25fr)] divide-x divide-info/15">
            <div className="flex min-w-0 flex-col px-3 py-2">
              <dt className="text-[11px] text-muted-foreground">Productos sin vender</dt>
              <dd className="text-sm font-semibold text-foreground tabular-nums">
                {stockSummary.productCount.toLocaleString("es-MX")}
              </dd>
            </div>
            <div className="flex min-w-0 flex-col px-3 py-2">
              <dt className="flex items-center gap-1 text-[11px] text-muted-foreground">
                Valor estimado
                <InsightHelp label="Se calcula con la existencia por el costo unitario. Si falta el costo, se usa el precio de venta." />
              </dt>
              <dd className="text-sm font-semibold text-foreground tabular-nums">
                {wholePesos(stockSummary.inventoryValue)}
              </dd>
            </div>
          </dl>
        </div>
      )}

      {/* ─── Caducidad ─── */}
      {insight.type === "expiry" && (
        <div className="mt-2.5 space-y-2 pl-11">
          <div className="flex flex-wrap gap-1.5">
            <Hint label={ownerOnly || "Sacar del inventario como merma"}>
              <Button
                size="sm"
                variant={panel === "reduce" ? "default" : "outline"}
                className="h-7 gap-1 px-2.5"
                disabled={busy || !isAdmin}
                onClick={() => setPanel(panel === "reduce" ? null : "reduce")}
              >
                <PackageMinus /> Reducir
              </Button>
            </Hint>
            <Hint label={ownerOnly || "Poner en rebaja hasta su caducidad"}>
              <Button
                size="sm"
                variant={panel === "discount" ? "default" : "outline"}
                className="h-7 gap-1 px-2.5"
                disabled={busy || !isAdmin}
                onClick={() => setPanel(panel === "discount" ? null : "discount")}
              >
                <Percent /> Rebajar
              </Button>
            </Hint>
            <Hint label="Ese lote ya se vendió o ya no está">
              <Button
                size="sm"
                variant="ghost"
                className="h-7 gap-1 px-2.5 text-muted-foreground"
                disabled={busy}
                onClick={() =>
                  act({ action: "cleared" }, { success: () => "Listo, ya no se avisará de ese lote." })
                }
              >
                <Check /> Ya no hay
              </Button>
            </Hint>
          </div>

          {panel === "reduce" && (
            <div className="flex items-center gap-1.5">
              <Input
                type="number"
                min={0}
                step={payload.saleUnit === "weight" ? 0.001 : 1}
                value={qty}
                onChange={(e) => setQty(e.target.value)}
                className="h-8 w-20 text-sm"
                aria-label="Cantidad a reducir"
              />
              <span className="text-xs text-muted-foreground">
                {payload.saleUnit === "weight" ? "kg" : "pzas"}
              </span>
              <Button
                size="sm"
                variant="destructive"
                className="ml-auto h-8"
                disabled={busy || !(Number(qty) > 0)}
                onClick={() =>
                  act(
                    { action: "reduce", qty: Number(qty) },
                    { success: (r) => `Merma registrada: ${r.reduced} de ${r.productName}.` },
                  )
                }
              >
                Confirmar merma
              </Button>
            </div>
          )}

          {panel === "discount" && (
            <DiscountPicker
              busy={busy}
              onPick={(pct) => act({ action: "discount", percent: pct }, { success: discountMsg })}
            />
          )}
        </div>
      )}

      {/* ─── Stock sin movimiento: atajos al producto ─── */}
      {insight.type === "slow_stock" && (
        <InsightProducts
          items={payload.items}
          more={payload.more}
          columnLabel="Acciones"
          help={<InsightHelp label="Al rebajar o crear una promoción se abre el producto en Inventario con esa sección lista para editar." />}
          moreLabel={`Y ${payload.more} ${payload.more === 1 ? "producto más" : "productos más"} con el mismo criterio.`}
        >
          {(item) => (
            <li key={item.productId} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 px-3 py-1.5">
              <div className="min-w-0 flex-1">
                <p className="break-words text-xs font-semibold text-foreground">{item.name}</p>
                <p className="mt-0.5 text-[11px] text-muted-foreground tabular-nums">
                  {item.stockLabel}
                  {item.value > 0 && ` · ${wholePesos(item.value)} en inventario`}
                </p>
              </div>
              <div className="flex divide-x divide-border rounded-md border border-border bg-card shadow-xs">
                <Hint label={`Rebajar ${item.name} (se abre en Inventario)`}>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    aria-label={`Rebajar ${item.name}`}
                    className="h-7 rounded-r-none rounded-l-md bg-warning/10 px-2 text-[11px] font-semibold text-amber-700 hover:bg-warning/20 hover:text-amber-700 focus-visible:z-10 dark:text-warning dark:hover:text-warning"
                    onClick={() => onOpenProduct(item.productId, "discount")}
                  >
                    Rebajar
                  </Button>
                </Hint>
                <Hint label={`Crear promoción para ${item.name} (2×1, mayoreo…)`}>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    aria-label={`Crear promoción para ${item.name}`}
                    className="h-7 rounded-l-none rounded-r-md bg-primary/5 px-2 text-[11px] font-semibold text-primary hover:bg-primary/15 hover:text-primary focus-visible:z-10"
                    onClick={() => onOpenProduct(item.productId, "promo")}
                  >
                    Promoción
                  </Button>
                </Hint>
              </div>
            </li>
          )}
        </InsightProducts>
      )}

      {/* ─── Pedido sugerido (sólo recomendación, sin cantidades) ─── */}
      {insight.type === "reorder" && (
        <InsightProducts
          items={payload.items}
          more={payload.more}
          columnLabel="Cobertura"
          help={
            <InsightHelp
              label={`Se calcula con tus ventas de los últimos ${reorder.velocityDays} días. El aviso aparece cuando quedan menos de ${reorder.alertDays} días de stock. La cantidad exacta está en la lista de compra de Reportes.`}
            />
          }
          moreLabel={`Y ${payload.more} ${payload.more === 1 ? "producto más de este proveedor" : "productos más de este proveedor"}.`}
        >
          {(item) => {
            const daysLeft = Number.isFinite(Number(item.daysLeft)) ? Number(item.daysLeft) : null;
            const urgent = daysLeft !== null && daysLeft <= 1;
            const coveragePct =
              daysLeft === null || reorder.alertDays <= 0
                ? null
                : Math.max(0, Math.min(100, (daysLeft / reorder.alertDays) * 100));
            return (
              <li key={item.productId} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 px-3 py-1.5">
                <div className="min-w-0 flex-1">
                  <p className="break-words text-xs font-semibold text-foreground">{item.name}</p>
                  <p className="mt-0.5 text-[11px] text-muted-foreground tabular-nums">
                    {item.stockLabel ? `Stock: ${item.stockLabel}` : "Sin stock registrado"}
                  </p>
                  {coveragePct !== null && (
                    <div className="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-muted" aria-hidden="true">
                      <div
                        className={cn(
                          "h-full rounded-full transition-all",
                          urgent ? "bg-destructive" : "bg-primary",
                        )}
                        style={{ width: `${coveragePct}%` }}
                      />
                    </div>
                  )}
                </div>
                <div className="text-right">
                  <Badge
                    variant={urgent ? "soft-destructive" : "soft-warning"}
                    className="whitespace-normal tabular-nums"
                  >
                    {daysLeft === null
                      ? "Sin cobertura"
                      : daysLeft <= 0
                        ? "Menos de 1 día"
                        : `${daysLeft} ${daysLeft === 1 ? "día" : "días"}`}
                  </Badge>
                </div>
              </li>
            );
          }}
        </InsightProducts>
      )}

      {/* El aviso es una recomendación: la lista de compra es donde se puede
          imprimir o enviar el pedido al proveedor. */}
      {insight.type === "reorder" && onOpenPurchaseList && (
        <button
          type="button"
          className="mt-2 inline-flex cursor-pointer items-center gap-0.5 text-xs font-semibold text-primary hover:underline"
          onClick={() => onOpenPurchaseList(insight)}
        >
          Ver lista de compra completa <ChevronRight className="size-3.5" aria-hidden="true" />
        </button>
      )}

      {/* ─── Pulso semanal y otros: navegar ─── */}
      {!["expiry", "slow_stock", "reorder"].includes(insight.type) && (
        <button
          type="button"
          className="mt-1.5 inline-flex cursor-pointer items-center gap-0.5 pl-11 text-xs font-semibold text-primary hover:underline"
          onClick={() => onNavigate(insight)}
        >
          Ver detalle <ChevronRight className="size-3.5" />
        </button>
      )}
    </li>
  );
};

export default InsightItem;
