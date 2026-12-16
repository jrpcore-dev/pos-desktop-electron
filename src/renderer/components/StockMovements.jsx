import React, {
  useState,
  useEffect,
  useCallback,
  useMemo,
  useRef,
  memo,
} from "react";
import { useDbChanges } from "../lib/useDbChanges";
import { useRowsEntering } from "../lib/useRowsEntering";
import {
  Search, TrendingUp, TrendingDown, ArrowLeftRight, ArrowDownUp, CalendarDays,
  Store, Undo2,
} from "lucide-react";
import { useCashier } from "../contexts/CashierContext";
import { formatMXDate, formatMXTime, mxToday } from "../utils/dateUtils";
import { cn } from "@/lib/utils";
import { fmtMoney, fmtQty, fmtStockQty } from "@/utils/format";
import { Input } from "./ui/input";
import { Button } from "./ui/button";
import { Badge } from "./ui/badge";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "./ui/select";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "./ui/table";
import { Skeleton } from "./ui/skeleton";
import { StatCard } from "./ui/stat-card";
import { EmptyState } from "./ui/empty-state";
import { SectionEmptyArt } from "./ui/section-empty-art";
import { HelpTip } from "./ui/help-tip";
import { usePagination } from "../lib/usePagination";
import PaginationBar from "./PaginationBar";
import { DateRangePicker } from "./ui/date-range-picker";
import ProductKardexDialog from "./ProductKardexDialog";

const PAGE_SIZE = 25;

function MovementBalance({ movement }) {
  if (movement.stock_before == null || movement.stock_after == null) return null;
  return (
    <span className="block whitespace-nowrap text-xs tabular-nums text-muted-foreground">
      Antes {fmtStockQty(movement.stock_before, movement.sale_unit)}
      {" · "}
      Después {fmtStockQty(movement.stock_after, movement.sale_unit)}
    </span>
  );
}

const TypeBadge = memo(function TypeBadge({ type }) {
  if (type === "in")
    return (
      <Badge variant="secondary" className="gap-1 whitespace-nowrap border-emerald-500/40 text-emerald-600 dark:text-emerald-400">
        <TrendingUp className="h-3 w-3" /> Entrada
      </Badge>
    );
  if (type === "out")
    return (
      <Badge variant="secondary" className="gap-1 whitespace-nowrap border-red-500/40 text-red-600 dark:text-red-400">
        <TrendingDown className="h-3 w-3" /> Salida
      </Badge>
    );
  if (type === "devolution")
    return (
      <Badge variant="secondary" className="gap-1 whitespace-nowrap border-violet-500/40 text-violet-600 dark:text-violet-400">
        <Undo2 className="h-3 w-3" /> Devolución
      </Badge>
    );
  return (
    <Badge variant="secondary" className="gap-1 whitespace-nowrap border-amber-500/40 text-amber-600 dark:text-amber-400">
      <ArrowDownUp className="h-3 w-3" /> Ajuste
    </Badge>
  );
});

const StockMovements = () => {
  const { cashier } = useCashier();
  const isAdmin = cashier?.role === "admin";
  const [movements, setMovements] = useState([]);
  const [loading, setLoading] = useState(true);
  const rowsClass = useRowsEntering(loading);
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [type, setType] = useState("");
  const [kardexOpen, setKardexOpen] = useState(false);
  const kardexPeriods = useRef(new Map());
  const [dateRange, setDateRange] = useState(() => {
    const today = mxToday();
    return { from: today, to: today };
  });

  const isSingleDay = Boolean(dateRange?.from) && dateRange.from === dateRange.to;
  const [viewMode, setViewMode] = useState(isSingleDay ? "timeline" : "table");
  useEffect(() => {
    setViewMode(isSingleDay ? "timeline" : "table");
  }, [isSingleDay]);

  const {
    pagedRows,
    page: currentPage,
    totalPages,
    pageStart,
    setPage,
    reset: resetPage,
  } = usePagination(movements, { pageSize: PAGE_SIZE });

  const load = useCallback(
    async (searchOverride, opts) => {
      const silent = Boolean(opts && opts.silent);
      if (!silent) setLoading(true);
      const params = {};
      const term = searchOverride !== undefined ? searchOverride : debouncedSearch;
      if (term) params.search = term.trim();
      if (type) params.type = type;
      if (dateRange?.from) params.startDate = dateRange.from;
      if (dateRange?.to) params.endDate = dateRange.to;
      if (cashier?.id) params.cashierId = cashier.id;
      if (cashier?.role) params.role = cashier.role;
      const result = await window.api.invoke("get-stock-movements", params);
      setMovements(result);
      // En refresco vivo se conserva la página del usuario (regla 1).
      if (!silent) {
        resetPage();
        setLoading(false);
      }
    },
    [debouncedSearch, type, dateRange, cashier?.id, cashier?.role],
  );

  // In vivo: el movimiento nuevo llega señalado por `products` (su stock
  // cambió en el Host al mismo tiempo); `stock_movements` queda declarado por
  // semántica (hoy no genera change_log — no se replica —). Nunca cambia el
  // formulario de filtros ni la página.
  useDbChanges(
    () => {
      load(undefined, { silent: true });
    },
    ["stock_movements", "products", "sale_items", "sales"],
  );

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(search), 250);
    return () => clearTimeout(timer);
  }, [search]);

  const handleDateApply = (range) => {
    setDateRange(range || { from: "", to: "" });
    resetPage();
  };

  useEffect(() => {
    load();
  }, [type, dateRange, debouncedSearch]);

  const totalIn = movements.filter((m) => m.type === "in").reduce((s, m) => s + m.quantity, 0);
  const totalOut = movements.filter((m) => m.type === "out").reduce((s, m) => s + m.quantity, 0);
  const totalDev = movements.filter((m) => m.type === "devolution").reduce((s, m) => s + m.quantity, 0);
  const totalComprado = movements
    .filter((m) => m.type === "in")
    .reduce((s, m) => s + (m.cost || 0), 0);

  const groupedByDay = useMemo(() => {
    const groups = new Map();
    pagedRows.forEach((m) => {
      const key = formatMXDate(m.created_at);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(m);
    });
    return Array.from(groups.entries()).map(([day, items]) => ({
      day,
      items,
    }));
  }, [pagedRows]);

  const movementMeta = (m) => {
    const isIn = m.type === "in";
    const isOut = m.type === "out";
    const isDev = m.type === "devolution";
    return {
      qtyColor: isIn
        ? "text-emerald-600 dark:text-emerald-400"
        : isOut
          ? "text-red-600 dark:text-red-400"
          : isDev
            ? "text-violet-600 dark:text-violet-400"
            : "text-amber-600 dark:text-amber-400",
      qtySign: isIn ? "+" : isOut ? "-" : isDev ? "+" : "±",
      dotColor: isIn
        ? "bg-emerald-500"
        : isOut
          ? "bg-red-500"
          : isDev
            ? "bg-violet-500"
            : "bg-amber-500",
    };
  };

  return (
    <div className="p-1">
      <div className="overflow-hidden rounded-2xl border border-border/65 bg-card shadow-sm ring-0">
        <div className="flex flex-wrap items-center gap-2 border-b border-border/65 p-3 sm:px-5 sm:py-4">
          <div className="relative w-full sm:w-[300px] lg:w-[380px]">
            <Search
              size={15}
              className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground"
              aria-hidden="true"
            />
            <Input
              id="mv-search"
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") load(e.target.value);
              }}
              placeholder="Buscar producto por nombre o código"
              className="h-9 rounded-lg pl-9"
              aria-label="Buscar producto por nombre o código"
            />
          </div>
          <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
            <HelpTip label="Entradas, salidas, ajustes y devoluciones de inventario" />
            <Select value={type} onValueChange={setType}>
              <SelectTrigger
                id="mv-type"
                className="h-9 w-[150px] rounded-lg"
                aria-label="Tipo de movimiento"
              >
                <SelectValue placeholder="Todos" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="">Todos</SelectItem>
                <SelectItem value="in">Entrada</SelectItem>
                <SelectItem value="out">Salida</SelectItem>
                <SelectItem value="devolution">Devolución</SelectItem>
                <SelectItem value="adjust">Ajuste</SelectItem>
              </SelectContent>
            </Select>
            <DateRangePicker
              value={dateRange}
              onApply={handleDateApply}
              placeholder="Rango de fechas"
              align="end"
              className="h-9 w-full rounded-lg sm:w-[210px]"
            />
            <Button
              variant="outline"
              onClick={() => setKardexOpen(true)}
              className="shrink-0"
            >
              <ArrowDownUp className="h-4 w-4" />
              Cuadre por producto
            </Button>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 border-b border-border/65 p-3 sm:grid-cols-2 sm:p-4 md:grid-cols-4">
          {loading ? (
            Array.from({ length: 4 }).map((_, i) => (
              <Skeleton key={i} className="h-[74px] w-full rounded-xl" />
            ))
          ) : (
            <>
              <StatCard
                prominent
                size="sm"
                icon={<TrendingUp />}
                tone="success"
                label="Unidades entradas"
                value={fmtQty(totalIn)}
                className="border-border/65 bg-muted/80"
              />
              <StatCard
                prominent
                size="sm"
                icon={<TrendingDown />}
                tone="destructive"
                label="Unidades salidas"
                value={fmtQty(totalOut)}
                className="border-border/65 bg-muted/80"
              />
              <StatCard
                prominent
                size="sm"
                icon={<Undo2 />}
                tone="info"
                label="Devoluciones"
                value={fmtQty(totalDev)}
                className="border-border/65 bg-muted/80"
              />
              <StatCard
                prominent
                size="sm"
                icon={<Store />}
                tone="primary"
                label="Total comprado"
                value={fmtMoney(totalComprado)}
                className="border-border/65 bg-muted/80"
              />
            </>
          )}
        </div>

        {kardexOpen && (
          <ProductKardexDialog
            open={kardexOpen}
            onOpenChange={setKardexOpen}
            periodsRef={kardexPeriods}
          />
        )}

        {viewMode === "timeline" ? (
          loading ? (
            <div className="space-y-3 p-4 sm:p-5">
              {[0, 1, 2].map((i) => (
                <Skeleton key={i} className="h-20 w-full rounded-xl" />
              ))}
            </div>
          ) : movements.length === 0 ? (
            <EmptyState
              artwork={<SectionEmptyArt type="movements" />}
              className="py-12"
              icon={<ArrowLeftRight size={26} aria-hidden="true" />}
              title="Sin movimientos registrados"
              description="No hay entradas, salidas, ajustes ni devoluciones para los filtros seleccionados."
            />
          ) : (
            <div className="space-y-5 p-4 sm:p-5">
              {groupedByDay.map(({ day, items }) => (
              <div key={day}>
                <div className="mb-2 flex items-center gap-2">
                  <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-primary/10 text-primary">
                    <CalendarDays className="h-3.5 w-3.5" />
                  </span>
                  <h3 className="text-sm font-bold text-foreground">{day}</h3>
                  <span className="text-xs text-muted-foreground">
                    {items.length}{" "}
                    {items.length === 1 ? "movimiento" : "movimientos"}
                  </span>
                </div>
                <ol className="relative ml-3 space-y-3 border-l-2 border-border pl-5">
                  {items.map((m) => {
                    const meta = movementMeta(m);
                    return (
                      <li key={m.id} className="relative">
                        <span
                          className={cn(
                            "absolute -left-[27px] top-5 h-3 w-3 rounded-full ring-4 ring-background",
                            meta.dotColor,
                          )}
                        />
                        <div className="rounded-xl border border-border bg-card px-4 py-3 shadow-sm transition-colors hover:bg-muted/30">
                          <div className="flex items-center justify-between gap-4">
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-2">
                                <TypeBadge type={m.type} />
                                <span className="truncate text-sm font-semibold text-foreground">
                                  {m.product_name}
                                </span>
                                {/* Caja · movimiento aplicado aquí y aún en cola hacia el Host. */}
                                {m.pending && (
                                  <span
                                    className={cn(
                                      "shrink-0 rounded-md border px-1.5 text-[0.62rem] font-semibold",
                                      m.pending === "conflict"
                                        ? "border-destructive/40 bg-destructive/10 text-destructive"
                                        : "border-warning/40 bg-warning/10 text-warning",
                                    )}
                                    title={m.pending === "conflict" ? m.pending_error || "El Host lo rechazó" : "Se sube solo al Host"}
                                  >
                                    {m.pending === "conflict" ? "Rechazado" : "Pendiente"}
                                  </span>
                                )}
                                {m.pending === "conflict" && (
                                  <button
                                    type="button"
                                    className="shrink-0 text-[0.62rem] font-semibold text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                                    onClick={async () => {
                                      await window.api.invoke("pending-ops-cancel", Number(String(m.id).slice(3)));
                                      load(undefined, { silent: true });
                                    }}
                                  >
                                    Quitar
                                  </button>
                                )}
                              </div>
                              <div className="mt-0.5 flex items-center gap-1.5 text-[0.68rem] text-muted-foreground">
                                <span>{formatMXTime(m.created_at)}</span>
                                {m.cashier_name && (
                                  <span className="truncate">
                                    · {m.cashier_name}
                                  </span>
                                )}
                                {m.reference && (
                                  <span className="truncate">
                                    · {m.reference}
                                  </span>
                                )}
                                {m.notes && m.notes !== m.reference && (
                                  <span className="truncate">
                                    · {m.notes}
                                  </span>
                                )}
                              </div>
                            </div>
                            <div className="flex shrink-0 items-center divide-x divide-border">
                              <div className="flex flex-col items-end px-4">
                                <span className="text-[0.62rem] font-semibold uppercase tracking-wide text-muted-foreground">
                                  Cantidad
                                </span>
                                <span
                                  className={cn(
                                    "text-base font-extrabold leading-tight tabular-nums",
                                    meta.qtyColor,
                                  )}
                                >
                                  {meta.qtySign}
                                  {fmtStockQty(m.quantity, m.sale_unit)}
                                </span>
                                <MovementBalance movement={m} />
                              </div>
                              <div className="flex flex-col items-end pl-4">
                                <span className="text-[0.62rem] font-semibold uppercase tracking-wide text-muted-foreground">
                                  Costo
                                </span>
                                <span className="text-base font-extrabold leading-tight tabular-nums text-foreground">
                                  {m.type === "in" || m.type === "devolution"
                                    ? fmtMoney(m.cost || 0)
                                    : m.cost
                                      ? fmtMoney(m.cost)
                                      : "-"}
                                </span>
                              </div>
                            </div>
                          </div>
                        </div>
                      </li>
                    );
                  })}
                </ol>
              </div>
            ))}
            </div>
          )
        ) : (
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead>
                Fecha
              </TableHead>
              <TableHead>
                Producto
              </TableHead>
              <TableHead>
                Código
              </TableHead>
              <TableHead>
                Tipo
              </TableHead>
              <TableHead className="text-right">
                Cantidad
              </TableHead>
              <TableHead className="text-right">
                Costo
              </TableHead>
              <TableHead>
                Notas
              </TableHead>
              {isAdmin && (
                <TableHead>
                  Registró
                </TableHead>
              )}
            </TableRow>
          </TableHeader>
          <TableBody key={loading ? "cargando" : "lista"} className={rowsClass}>
            {loading ? (
              Array.from({ length: PAGE_SIZE }).map((_, i) => (
                <TableRow key={i}>
                  <TableCell className="px-4 py-3">
                    <div className="space-y-1">
                      <Skeleton className="h-4 w-20" />
                      <Skeleton className="h-3 w-14" />
                    </div>
                  </TableCell>
                  <TableCell className="px-4 py-3">
                    <Skeleton className="h-4 w-40 max-w-full" />
                  </TableCell>
                  <TableCell className="px-4 py-3">
                    <Skeleton className="h-3 w-16" />
                  </TableCell>
                  <TableCell className="px-4 py-3">
                    <Skeleton className="h-5 w-16" />
                  </TableCell>
                  <TableCell className="px-4 py-3 text-right">
                    <Skeleton className="ml-auto h-4 w-12" />
                  </TableCell>
                  <TableCell className="px-4 py-3 text-right">
                    <Skeleton className="ml-auto h-4 w-12" />
                  </TableCell>
                  <TableCell className="px-4 py-3">
                    <Skeleton className="h-4 w-24" />
                  </TableCell>
                  {isAdmin && (
                    <TableCell className="px-4 py-3">
                      <Skeleton className="h-4 w-20" />
                    </TableCell>
                  )}
                </TableRow>
              ))
            ) : movements.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell
                  colSpan={isAdmin ? 8 : 7}
                  className="p-0"
                >
                  <EmptyState
                    artwork={<SectionEmptyArt type="movements" />}
                    icon={<ArrowLeftRight size={26} aria-hidden="true" />}
                    title="Sin movimientos registrados"
                    description="No hay entradas, salidas, ajustes ni devoluciones para los filtros seleccionados."
                  />
                </TableCell>
              </TableRow>
            ) : (
              pagedRows.map((m) => {
                const isIn = m.type === "in";
                const isOut = m.type === "out";
                const isDev = m.type === "devolution";
                const qtyColor = isIn
                  ? "text-emerald-600 dark:text-emerald-400"
                  : isOut
                    ? "text-red-600 dark:text-red-400"
                    : isDev
                      ? "text-violet-600 dark:text-violet-400"
                      : "text-amber-600 dark:text-amber-400";
                const qtySign = isIn ? "+" : isOut ? "-" : isDev ? "+" : "±";
                return (
                  <TableRow key={m.id}>
                    <TableCell className="px-4 py-3">
                      <p className="text-sm font-medium text-foreground">
                        {formatMXDate(m.created_at)}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        {formatMXTime(m.created_at)}
                      </p>
                    </TableCell>
                    <TableCell className="px-4 py-3">
                      <span className="text-sm font-semibold text-foreground">
                        {m.product_name}
                      </span>
                    </TableCell>
                    <TableCell className="px-4 py-3">
                      <span className="text-xs text-muted-foreground">
                        {m.barcode}
                      </span>
                    </TableCell>
                    <TableCell className="px-4 py-3">
                      <TypeBadge type={m.type} />
                    </TableCell>
                    <TableCell className="px-4 py-3 text-right">
                      <span className={`text-sm font-bold tabular-nums ${qtyColor}`}>
                        {qtySign}
                        {fmtStockQty(m.quantity, m.sale_unit)}
                      </span>
                      <MovementBalance movement={m} />
                    </TableCell>
                    <TableCell className="px-4 py-3 text-right text-sm tabular-nums text-muted-foreground">
                      {isIn || isDev
                        ? fmtMoney(m.cost || 0)
                        : m.cost
                          ? fmtMoney(m.cost)
                          : "-"}
                    </TableCell>
                    <TableCell className="px-4 py-3">
                      <span className="block max-w-[14rem] truncate text-sm text-muted-foreground">
                        {m.reference
                          ? `${m.reference}${m.notes && m.notes !== m.reference ? ` · ${m.notes}` : ""}`
                          : (m.notes || "—")}
                      </span>
                    </TableCell>
                    {isAdmin && (
                      <TableCell className="px-4 py-3 text-sm text-muted-foreground">
                        {m.cashier_name || "—"}
                      </TableCell>
                    )}
                  </TableRow>
                );
              })
            )}
          </TableBody>
        </Table>
        )}

        {!loading && movements.length > 0 && totalPages > 1 && (
          <div className="border-t border-border/65 px-4 py-3 sm:px-5 [&>nav]:mt-0">
            <PaginationBar
              pageStart={pageStart}
              pageSize={PAGE_SIZE}
              totalItems={movements.length}
              page={currentPage}
              totalPages={totalPages}
              setPage={setPage}
            />
          </div>
        )}
      </div>
    </div>
  );
};

export default StockMovements;




