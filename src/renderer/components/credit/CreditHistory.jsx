import React, { useCallback, useEffect, useRef, useState } from "react";
import dayjs from "dayjs";
import { HandCoins, ListOrdered, ReceiptText, Search } from "lucide-react";

import { useDbChanges } from "../../lib/useDbChanges";
import { fmtMoney } from "../../utils/format";
import { Input } from "../ui/input";
import { Skeleton } from "../ui/skeleton";
import { StatCard } from "../ui/stat-card";
import { EmptyState } from "../ui/empty-state";
import { SectionEmptyArt } from "../ui/section-empty-art";
import { DateRangePicker } from "../ui/date-range-picker";
import { Tabs, TabsList, TabsTrigger } from "../ui/tabs";
import { CreditMovementList } from "./CreditMovementList";

// Historial general de fiado: ventas fiadas, abonos, ajustes y cancelaciones
// de todos los clientes en un periodo. Tocar una fila abre la cuenta del
// cliente (`onOpenCustomer`).

const ymd = (d) => d.format("YYYY-MM-DD");
const todayRange = () => {
  const today = ymd(dayjs());
  return { from: today, to: today };
};

const TYPES = [
  { key: "all", label: "Todos" },
  { key: "charge", label: "Ventas fiadas" },
  { key: "payment", label: "Abonos" },
  { key: "adjustment", label: "Ajustes" },
  { key: "reversal", label: "Cancelaciones" },
];

const CreditHistory = ({ onOpenCustomer }) => {
  const [range, setRange] = useState(todayRange);
  const [type, setType] = useState("all");
  const [query, setQuery] = useState("");
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const reqId = useRef(0);

  // `silent` → refresco en vivo sin skeleton.
  const load = useCallback(
    async (silent = false) => {
      const id = ++reqId.current;
      if (!silent) setLoading(true);
      try {
        const res = await window.api.invoke("get-credit-movements", {
          startDate: range.from,
          endDate: range.to,
          type: type === "all" ? "" : type,
          query,
        });
        if (id === reqId.current) setData(res?.success ? res : { movements: [], totals: null, error: res?.error });
      } finally {
        if (id === reqId.current) setLoading(false);
      }
    },
    [range, type, query],
  );

  // El buscador espera a que se deje de teclear.
  useEffect(() => {
    const t = setTimeout(() => load(), query ? 250 : 0);
    return () => clearTimeout(t);
  }, [load, query]);

  useDbChanges(() => load(true), ["customers", "sales", "cash_register"]);

  const applyRange = (r) => {
    if (!r) return setRange(todayRange());
    setRange({ from: r.from, to: r.to || r.from });
  };

  const totals = data?.totals;
  const movements = data?.movements || [];

  return (
    <>
      <div className="grid grid-cols-1 gap-3 border-b border-border/65 p-3 sm:grid-cols-3 sm:p-4">
        <StatCard
          prominent
          size="sm"
          icon={<ReceiptText />}
          tone="destructive"
          label="Ventas fiadas"
          value={fmtMoney(totals?.charged || 0)}
          caption="en el periodo"
          loading={loading && !data}
          className="border-border/65 bg-muted/80"
        />
        <StatCard
          prominent
          size="sm"
          icon={<HandCoins />}
          tone="success"
          label="Cobrado (abonos)"
          value={fmtMoney(totals?.paid || 0)}
          caption="en el periodo"
          loading={loading && !data}
          className="border-border/65 bg-muted/80"
        />
        <StatCard
          prominent
          size="sm"
          icon={<ListOrdered />}
          tone="primary"
          label="Movimientos"
          value={totals?.count ?? 0}
          caption={totals && totals.count > movements.length ? `mostrando ${movements.length}` : "en el periodo"}
          loading={loading && !data}
          className="border-border/65 bg-muted/80"
        />
      </div>

      <div className="flex flex-wrap items-center gap-2 border-b border-border/65 p-3 sm:px-5 sm:py-4">
        <div className="relative w-full sm:w-[280px] lg:w-[340px]">
          <Search
            size={15}
            className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground"
            aria-hidden
          />
          <Input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Buscar cliente…"
            className="h-9 rounded-lg pl-9"
            aria-label="Buscar cliente en los movimientos"
          />
        </div>
        <div className="flex min-w-0 flex-1 flex-wrap items-center justify-end gap-2">
          <Tabs value={type} onValueChange={setType}>
            <TabsList aria-label="Tipo de movimiento" className="h-auto min-h-9 max-w-full flex-wrap">
              {TYPES.map((t) => (
                <TabsTrigger key={t.key} value={t.key} className="h-7 px-2.5 text-xs">
                  {t.label}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
          <DateRangePicker
            value={range}
            onApply={applyRange}
            placeholder="Rango"
            align="end"
            className="h-9 w-full rounded-lg sm:w-[190px]"
          />
        </div>
      </div>

      <div className="max-h-[calc(100vh-27rem)] min-h-48 overflow-auto">
        {loading && !data ? (
          <div className="space-y-2 p-4">
            {[0, 1, 2, 3].map((i) => (
              <Skeleton key={i} className="h-14 w-full rounded-lg" />
            ))}
          </div>
        ) : movements.length === 0 ? (
          <EmptyState
            artwork={<SectionEmptyArt type="credit" />}
            className="py-12"
            title={data?.error ? "No se pudo cargar el historial" : "Sin movimientos en este periodo"}
            description={
              data?.error ||
              "Aquí aparecen las ventas fiadas, abonos, ajustes y cancelaciones de todos los clientes."
            }
          />
        ) : (
          <CreditMovementList movements={movements} showCustomer onOpenCustomer={onOpenCustomer} />
        )}
      </div>
    </>
  );
};

export default CreditHistory;
