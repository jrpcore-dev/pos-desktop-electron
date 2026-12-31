import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  BadgePercent,
  History,
  Loader2,
  RefreshCw,
  Settings2,
  Wifi,
  WifiOff,
  Zap,
} from "lucide-react";
import { Button } from "../ui/button";
import { Hint } from "../ui/hint";
import { cn } from "@/lib/utils";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../ui/tabs";
import { useToast } from "@/components/ToastProvider";
import { toUiOperators, toUiTransaction } from "./taecelCatalog";
import { money } from "./serviceMoney";
import { useCashier } from "@/contexts/CashierContext";
import ServiceCheckout from "./ServiceCheckout";
import ServiceHistory from "./ServiceHistory";
import ServiceProviderDialog from "./ServiceProviderDialog";
import ServiceFeesDialog from "./ServiceFeesDialog";

// Pantalla de Servicios: cobro e historial en la misma ruta.
// Este archivo es el único dueño del estado compartido entre las dos pestañas.
// Todo pasa por el Host (`taecel:*`): en una caja viajan por RPC.
const ServicesScreen = ({ onAddRecharge }) => {
  // Quién cobra: el Host sólo acepta el id y resolve al nombre desde su BD,
  // así una caja no puede inventar el nombre de otro cajero.
  const { cashier } = useCashier();
  const notify = useToast();
  const navigate = useNavigate();
  const [tab, setTab] = useState("cobrar");
  const [transactions, setTransactions] = useState([]);
  const pendingCount = transactions.filter((t) =>
    ["unknown", "pending", "needs_review"].includes(t.status),
  ).length;
  const [operators, setOperators] = useState([]);
  const [busyFolio, setBusyFolio] = useState(null);
  const [provider, setProvider] = useState({ state: "loading" });
  const [checking, setChecking] = useState(false);
  const [configOpen, setConfigOpen] = useState(false);
  const [feesOpen, setFeesOpen] = useState(false);
  const isAdmin = cashier?.role === "admin";
  const [refreshing, setRefreshing] = useState(false);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const loadHistory = useCallback(async () => {
    try {
      const res = await window.api.invoke("taecel:history", { limit: 100 });
      if (mounted.current && res?.ok) {
        setTransactions((res.transactions || []).map(toUiTransaction));
      }
    } catch (e) {
      // El historial se vuelve a pedir en la siguiente consulta.
    }
  }, []);

  const checkProvider = useCallback(async (force = false) => {
    setChecking(true);
    try {
      const api = window.api;
      if (!api?.invoke) {
        if (mounted.current) setProvider({ state: "local", error: "sin puente IPC" });
        return;
      }
      const [res, catalog] = await Promise.all([
        api.invoke("taecel:get-balance", { force }),
        api.invoke("taecel:get-catalog", { force: false }),
      ]);
      if (!mounted.current) return;
      if (catalog?.ok) setOperators(toUiOperators(catalog));
      if (res?.ok && catalog?.ok) {
        setProvider({
          state: "live",
          universalCents: res.universalCents,
          airtimeCents: res.airtimeCents,
          servicesCents: res.servicesCents,
          commissionCents: res.commissionCents,
        });
      } else {
        const failed = !res?.ok ? res : catalog;
        setProvider({
          state: "local",
          notConfigured: failed?.code === "TAECEL_NOT_CONFIGURED",
          error: failed?.error || "sin conexión con Taecel",
        });
      }
    } catch (e) {
      if (mounted.current) {
        setProvider({ state: "local", error: e?.message || "sin conexión" });
      }
    } finally {
      if (mounted.current) setChecking(false);
    }
  }, []);

  useEffect(() => {
    checkProvider();
    loadHistory();
    const t = setInterval(checkProvider, 6 * 60 * 1000);
    return () => clearInterval(t);
  }, [checkProvider, loadHistory]);

  // Vuelve a leer el catálogo del Host (sin ir a Taecel): trae la comisión
  // vigente después de cambiarla o si el Host avisó que cambió al cobrar.
  const reloadCatalog = useCallback(async () => {
    try {
      const catalog = await window.api.invoke("taecel:get-catalog", { fresh: true });
      if (mounted.current && catalog?.ok) setOperators(toUiOperators(catalog));
    } catch (e) {
      // Se queda el catálogo que había; el próximo chequeo lo trae.
    }
  }, []);

  // Fuerza la baja del catálogo a Taecel (el Host aplica su cooldown de
  // 1 hora). Sirve cuando se activan servicios o tarjetas en el panel de
  // Taecel y no se quiere esperar a que venza la caché de 24 h.
  const refreshCatalog = useCallback(async () => {
    setRefreshing(true);
    try {
      const res = await window.api.invoke("taecel:refresh-catalog");
      if (!mounted.current) return;
      if (!res?.ok) {
        notify(res?.error || "No se pudo actualizar el catálogo", "error");
        return;
      }
      if (res.cooldown) {
        notify("El catálogo ya se actualizó hace menos de 1 hora", "info");
        return;
      }
      setOperators(toUiOperators(res));
      notify(
        `Catálogo actualizado · ${(res.operators || []).length} compañías`,
        "success",
      );
    } catch (e) {
      if (mounted.current) {
        notify(e?.message || "No se pudo actualizar el catálogo", "error");
      }
    } finally {
      if (mounted.current) setRefreshing(false);
    }
  }, [notify]);

  const upsert = useCallback((tx) => {
    if (!tx) return;
    setTransactions((rows) => {
      const i = rows.findIndex(
        (r) => r.clientRequestId && r.clientRequestId === tx.clientRequestId,
      );
      if (i === -1) {
        return [{ ...tx, createdAt: tx.createdAt || new Date().toISOString() }, ...rows];
      }
      const next = [...rows];
      next[i] = { ...next[i], ...tx };
      return next;
    });
  }, []);

  // "Reintentar" en el historial consulta a Taecel por la MISMA operación.
  const handleRetry = useCallback(
    async (tx) => {
      setBusyFolio(tx.folio);
      try {
        const res = await window.api.invoke("taecel:transaction-status", {
          transactionId: tx.transactionId,
          clientRequestId: tx.clientRequestId,
          manual: true,
        });
        if (res?.ok && res.transaction) {
          const next = toUiTransaction(res.transaction);
          upsert(next);
          notify(
            next.status === "applied"
              ? `Folio ${next.folio} confirmado`
              : `Folio ${next.folio}: ${next.status === "failed" ? "rechazado" : "sigue sin confirmar"}`,
            next.status === "applied" ? "success" : "error",
          );
        } else {
          notify(res?.error || "No se pudo consultar el estado", "error");
        }
      } catch (e) {
        notify(e?.message || "No se pudo consultar el estado", "error");
      } finally {
        if (mounted.current) setBusyFolio(null);
      }
    },
    [upsert, notify],
  );

  return (
    <div className="p-1">
      <Tabs
        value={tab}
        onValueChange={(next) => {
          setTab(next);
          if (next === "historial") loadHistory();
        }}
        className="overflow-hidden rounded-2xl border border-border/65 bg-card shadow-sm ring-0"
      >
        {/* Una sola barra: pestañas, estado de Taecel con saldos y acciones.
            El navbar ya dice «Servicios», así que no hace falta descripción. */}
        <div className="flex flex-wrap items-center gap-2 border-b border-border/65 p-3 sm:px-5 sm:py-4">
          <TabsList className="w-fit">
            <TabsTrigger value="cobrar" className="gap-1.5 px-3 text-sm">
              <Zap size={14} aria-hidden />
              Cobrar
            </TabsTrigger>
            <TabsTrigger value="historial" className="gap-1.5 px-3 text-sm">
              <History size={14} aria-hidden />
              Historial
              {pendingCount > 0 && (
                <span
                  className="rounded-full bg-warning/15 px-1.5 text-[10.5px] font-bold leading-4 text-amber-700 tabular-nums dark:text-warning"
                  aria-label={`${pendingCount} por confirmar`}
                >
                  {pendingCount}
                </span>
              )}
            </TabsTrigger>
          </TabsList>

          {/* Saldos de Taecel como dos "bolsas": punto verde si alcanza,
              ámbar si queda poco. Sin conexión, el motivo en su lugar. */}
          <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-2">
            <div role="status" aria-live="polite" className="flex min-w-0 flex-wrap items-center gap-2">
              {provider.state === "live" ? (
                <>
                  <Balance label="Saldo Universal" cents={provider.universalCents} />
                  {provider.airtimeCents > 0 && (
                    <Balance
                      label="Tiempo aire 2026"
                      cents={provider.airtimeCents}
                      warnLow={false}
                    />
                  )}
                  {provider.servicesCents > 0 && (
                    <Balance
                      label="Servicios 2026"
                      cents={provider.servicesCents}
                      warnLow={false}
                    />
                  )}
                  {provider.commissionCents > 0 && (
                    <Balance
                      label="Comisiones"
                      cents={provider.commissionCents}
                      warnLow={false}
                      info
                    />
                  )}
                </>
              ) : (
                <span className="inline-flex h-9 min-w-0 items-center gap-2 rounded-[9px] bg-muted/60 px-3 text-xs ring-1 ring-border/65">
                  {provider.state === "loading" ? (
                    <Loader2 size={13} className="animate-spin text-muted-foreground" aria-hidden />
                  ) : (
                    <WifiOff size={13} className="text-warning" aria-hidden />
                  )}
                  <span className="truncate text-muted-foreground">
                    {provider.state === "loading"
                      ? "Consultando saldo de Taecel…"
                      : provider.notConfigured
                        ? "Taecel sin configurar · captura la Key y el NIP en «Proveedor»"
                        : `Taecel sin conexión${provider.error ? ` · ${provider.error}` : ""}`}
                  </span>
                </span>
              )}
            </div>

            {provider.state === "local" && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => checkProvider(true)}
                disabled={checking}
                className="h-9 gap-1.5"
              >
                {checking ? (
                  <Loader2 size={14} className="animate-spin" aria-hidden />
                ) : (
                  <RefreshCw size={14} aria-hidden />
                )}
                Reintentar
              </Button>
            )}
            <Hint label="Actualizar catálogo de Taecel (1 vez por hora)">
            <Button
              type="button"
              variant="outline"
              size="icon"
              onClick={refreshCatalog}
              disabled={refreshing || checking}
              className="size-9"
              aria-label="Actualizar catálogo"
            >
              {refreshing ? (
                <Loader2 size={15} className="animate-spin" aria-hidden />
              ) : (
                <RefreshCw size={15} aria-hidden />
              )}
            </Button>
            </Hint>
            {isAdmin && (
              <Hint label="Comisión de la tienda">
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  onClick={() => setFeesOpen(true)}
                  className="size-9"
                  aria-label="Comisión de la tienda"
                >
                  <BadgePercent size={15} aria-hidden />
                </Button>
              </Hint>
            )}
            <Hint label="Proveedor (Key y NIP de Taecel)">
            <Button
              type="button"
              variant="outline"
              size="icon"
              onClick={() => setConfigOpen(true)}
              className="size-9"
              aria-label="Proveedor"
            >
              <Settings2 size={15} aria-hidden />
            </Button>
            </Hint>
          </div>
        </div>

        <TabsContent value="cobrar" className="mt-0 p-3 sm:p-4">
          <ServiceCheckout
            operators={operators}
            transactions={transactions}
            onTransaction={upsert}
            providerLive={provider.state === "live"}
            cashierId={cashier?.id ?? null}
            loading={provider.state === "loading" && operators.length === 0}
            onCatalogStale={reloadCatalog}
            onAddRecharge={(item) => {
              onAddRecharge(item);
              navigate("/");
              notify("Recarga agregada al carrito", "success");
            }}
          />
        </TabsContent>

        <TabsContent value="historial" className="mt-0 p-3 sm:p-4">
          <ServiceHistory
            transactions={transactions}
            onRetry={handleRetry}
            busyFolio={busyFolio}
          />
        </TabsContent>
      </Tabs>

      <ServiceProviderDialog
        open={configOpen}
        onOpenChange={setConfigOpen}
        onSaved={() => checkProvider(true)}
      />
      <ServiceFeesDialog
        open={feesOpen}
        onOpenChange={setFeesOpen}
        operators={operators}
        onSaved={() => {
          reloadCatalog();
          notify("Comisión guardada", "success");
        }}
      />
    </div>
  );
};

// Saldo de una bolsa de Taecel; en ámbar cuando ya alcanza para poco.
// El Saldo Universal (ID 6) es el operativo; los saldos 2026 (ID 1 y 2) sólo
// se muestran mientras les quede algo y Comisiones (ID 5) es informativo.
const LOW_BALANCE_CENTS = 200 * 100;
const Balance = ({ label, cents = null, warnLow = true, info = false }) => {
  const known = Number.isFinite(cents);
  const empty = warnLow && known && cents <= 0;
  const low = warnLow && known && !empty && cents < LOW_BALANCE_CENTS;
  return (
    <Hint
      label={
        empty
          ? "Saldo insuficiente en esta bolsa. Recarga tu cuenta Taecel."
          : low
            ? "Saldo bajo en Taecel: recarga la bolsa pronto"
            : info
              ? "Comisión por cobrar; no paga ventas ni traspasos"
              : undefined
      }
    >
    <span
      tabIndex={empty || low ? 0 : undefined}
      className={cn(
        "inline-flex h-9 shrink-0 items-center gap-2 rounded-[9px] bg-muted/60 pl-2.5 pr-3 text-xs ring-1",
        empty ? "ring-destructive/40" : "ring-border/65",
      )}
    >
      <span
        className={cn(
          "size-2 rounded-full",
          info
            ? "bg-muted-foreground/50"
            : empty
              ? "bg-destructive"
              : low
                ? "bg-warning"
                : "bg-success",
        )}
        aria-hidden
      />
      <span className="text-muted-foreground">{label}</span>
      {empty ? (
        <b className="text-[13px] font-bold text-destructive dark:text-red-400">
          Sin saldo
        </b>
      ) : (
        <b
          className={cn(
            "text-[13px] font-bold tabular-nums",
            low ? "text-amber-700 dark:text-warning" : "text-foreground",
          )}
        >
          {known ? money(cents) : "—"}
        </b>
      )}
    </span>
    </Hint>
  );
};

export default ServicesScreen;
