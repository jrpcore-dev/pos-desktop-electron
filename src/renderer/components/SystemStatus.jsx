import React from "react";
import {
  CalendarDays,
  ChevronDown,
  Landmark,
  Moon,
  Scale,
  Server,
  Sun,
  Wifi,
} from "lucide-react";
import { useNavigate } from "react-router-dom";

import { Button } from "./ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "./ui/popover";
import { formatMXTime } from "../utils/dateUtils";
import { Hint } from "./ui/hint";
import { fmtMoney } from "../utils/format";
import { cn } from "@/lib/utils";

function Dot({ tone }) {
  return (
    <span
      className={cn(
        "size-1.5 shrink-0 rounded-full",
        tone === "ok" && "bg-success",
        tone === "warn" && "bg-warning",
        tone === "err" && "bg-destructive",
        tone === "neutral" && "bg-muted-foreground/40",
      )}
    />
  );
}

function Field({ label, value, strong }) {
  return (
    <div className="flex items-baseline justify-between gap-3 px-3 py-[5px]">
      <span className="text-xs text-muted-foreground">{label}</span>
      <span
        className={cn(
          "text-[14px] tabular-nums",
          strong ? "font-bold text-foreground" : "font-medium text-foreground",
        )}
      >
        {value}
      </span>
    </div>
  );
}

function Divider() {
  return <div className="mx-3 h-px bg-border" />;
}

function StateTile({ icon: Icon, label, status, tone, onClick, title, dot = true }) {
  const Tag = onClick ? "button" : "div";
  return (
    <Hint label={title}>
    <Tag
      type={onClick ? "button" : undefined}
      onClick={onClick}
      className={cn(
        "flex min-w-0 flex-col rounded-md border border-border/70 px-2.5 py-2 text-left shadow-sm",
        onClick &&
          "cursor-pointer transition-colors duration-150 hover:bg-foreground/[0.04] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
      )}
    >
      <span className="flex min-w-0 items-center gap-2">
        <Icon size={15} className="shrink-0 text-muted-foreground" />
        <span className="truncate text-[14px] text-foreground">{label}</span>
      </span>
      <span
        className={cn(
          "mt-1 flex w-full items-center justify-center gap-1.5 text-center text-[11px] font-semibold",
          tone === "ok" && "text-success",
          tone === "warn" && "text-warning",
          tone === "err" && "text-destructive",
          tone === "neutral" && "text-muted-foreground",
        )}
      >
        {status}
        {dot && <Dot tone={tone} />}
      </span>
    </Tag>
    </Hint>
  );
}

const SystemStatus = ({
  register,
  clock,
  serverRunning,
  hostStatus,
  scaleConnected,
  scaleEnabled = true,
  tasksCount,
  isDark,
  pendingCount = 0,
  replicaStaleMs = null,
  onToggleTheme,
  onOpenScale,
  onOpenTasks,
}) => {
  const navigate = useNavigate();
  const [open, setOpen] = React.useState(false);
  const registerPending = register === undefined;
  const isOpen = register?.status === "open";
  const registerLabel = registerPending ? "Consultando caja…" : isOpen ? "Caja abierta" : "Caja cerrada";
  const closedAt = register?.closed_at ? formatMXTime(register.closed_at) : null;

  const now = new Date();
  const dateLabel = `${now
    .toLocaleDateString("es-MX", {
      weekday: "short",
      timeZone: "America/Mexico_City",
    })
    .replace(/\.$/, "")} ${now.toLocaleDateString("es-MX", {
    day: "numeric",
    month: "short",
    timeZone: "America/Mexico_City",
  })}`;

const goToCaja = () => {
  setOpen(false);
  navigate("/end-of-day");
};
const openRegister = () => {
  setOpen(false);
  localStorage.setItem("eodPendingAction", "open-register");
  navigate("/end-of-day");
};
  const openScale = () => {
    setOpen(false);
    onOpenScale();
  };
  const openTasks = () => {
    setOpen(false);
    onOpenTasks();
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={
            isOpen
              ? `Caja abierta a las ${formatMXTime(register.opened_at)}. ${clock}`
              : `${registerLabel}. ${clock}`
          }
          className={cn(
            "flex h-full cursor-pointer items-center gap-2 px-3 text-left outline-none last:rounded-r-lg",
            "transition-colors duration-150",
            "hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40",
            isOpen ? "text-foreground" : "text-muted-foreground",
          )}
        >
          <span
            className={cn(
              "size-1.5 shrink-0 rounded-full",
              isOpen ? "bg-success" : "bg-muted-foreground/40",
            )}
          />
          <span className="text-[14px] font-medium whitespace-nowrap">
            {registerLabel}
          </span>

          {/* Indicadores de los equipos disponibles en esta caja. */}
          <span className="h-4 w-px shrink-0 bg-border" />
          <Hint
            side="bottom"
            label={
              hostStatus
                ? `Host ${hostStatus.busy ? "ocupado" : hostStatus.reachable ? "conectado" : "desconectado"}${scaleEnabled ? ` · Báscula ${scaleConnected ? "conectada" : "desconectada"}` : ""}`
                : `Servidor ${serverRunning ? "activo" : "caído"}${scaleEnabled ? ` · Báscula ${scaleConnected ? "conectada" : "desconectada"}` : ""}`
            }
          >
          <span className="flex shrink-0 items-center gap-1.5">
            <Wifi
              size={14}
              aria-label={
                hostStatus
                  ? hostStatus.busy
                    ? "Host ocupado"
                    : hostStatus.reachable
                      ? "Conectado al Host"
                      : "Host desconectado"
                  : serverRunning
                    ? "Servidor activo"
                    : "Servidor caído"
              }
              className={
                hostStatus
                  ? hostStatus.busy
                    ? "text-warning"
                    : hostStatus.reachable
                      ? "text-success"
                      : "text-destructive"
                  : serverRunning
                    ? "text-success"
                    : "text-destructive"
              }
            />
            {scaleEnabled && (
              <span
                className={cn(
                  "size-1.5 shrink-0 rounded-full",
                  scaleConnected ? "bg-success" : "bg-muted-foreground/40",
                )}
              />
            )}
          </span>
          </Hint>

          <span className="h-4 w-px shrink-0 bg-border" />
          <span className="text-[14px] font-semibold whitespace-nowrap tabular-nums">
            {clock}
          </span>
          <ChevronDown
            size={14}
            className="shrink-0 text-muted-foreground/50 transition-transform duration-150"
            style={open ? { transform: "rotate(180deg)" } : undefined}
          />
        </button>
      </PopoverTrigger>

      <PopoverContent
        align="end"
        sideOffset={8}
        className={cn(
          "max-w-[calc(100vw-1rem)] rounded-xl p-0",
          scaleEnabled ? "w-80" : "w-64",
        )}
      >
        {registerPending ? (
          <p role="status" className="px-3 py-3 text-sm text-muted-foreground">
            Consultando el estado de caja…
          </p>
        ) : isOpen ? (
          <>
            <div className="flex items-center justify-between gap-2 px-3 py-2">
              <span className="flex items-center gap-1.5 text-[11px] font-semibold tracking-[0.06em] text-muted-foreground uppercase">
                <Landmark size={13} />
                Caja actual
              </span>
              <span className="text-[11px] text-muted-foreground tabular-nums">
                {dateLabel} · #{register.id}
              </span>
            </div>
            <Divider />
            <div className="py-1.5">
              {register.opener_name && (
                <Field label="Abierta por" value={register.opener_name} />
              )}
              <Field
                label="Efectivo en caja"
                value={fmtMoney(register.currentCash)}
                strong
              />
            </div>
            <Divider />
            <div className="p-2">
              <Button
                variant="secondary"
                size="sm"
                className="w-full"
                onClick={goToCaja}
              >
                Ir a Corte de caja
              </Button>
            </div>
          </>
        ) : (
          <>
            <div className="flex items-center justify-between gap-2 px-3 pt-2.5">
              <span className="flex items-center gap-1.5 text-[11px] font-semibold tracking-[0.06em] text-muted-foreground uppercase">
                <Landmark size={13} />
                Caja
              </span>
              <span className="text-[11px] text-muted-foreground tabular-nums">
                {dateLabel}
              </span>
            </div>
            <div className="px-3 py-2.5">
              <p className="text-[14px] font-semibold text-foreground">
                No hay ninguna caja abierta
              </p>
              <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                {closedAt
                  ? `Se cerró a las ${closedAt}.`
                  : "Abra una caja para registrar ventas en efectivo."}
              </p>
            </div>
            <Divider />
            <div className="p-2">
              {/* Fase 5 · abrir caja requiere al Host: sin él, el botón
                  sólo produciría un error. */}
              <Hint
                label={
                  hostStatus && hostStatus.reachable === false
                    ? "Abrir caja requiere conexión con el Host"
                    : undefined
                }
              >
                <Button
                  size="sm"
                  className="w-full"
                  onClick={openRegister}
                  disabled={!!hostStatus && hostStatus.reachable === false}
                >
                  Abrir caja
                </Button>
              </Hint>
            </div>
          </>
        )}

        <Divider />

        <div className="p-2">
          {/* Sin Host, ventas pendientes y datos viejos tienen sus propios avisos
              (SyncCenter: indicador en la barra y avisos flotantes). */}
          {!hostStatus && !serverRunning && (
            <div className="mb-1.5 rounded-md border border-destructive/30 bg-destructive/[0.06] px-2.5 py-2">
              <p className="text-[14px] font-semibold text-destructive">
                Servidor móvil detenido
              </p>
              <p className="mt-0.5 text-xs leading-relaxed text-destructive/80">
                La app móvil no está conectada. La venta local sigue funcionando.
              </p>
            </div>
          )}
          <div className={cn("grid gap-1.5", scaleEnabled ? "grid-cols-3" : "grid-cols-2")}>
            <StateTile
              icon={hostStatus ? Wifi : Server}
              label={hostStatus ? "Host" : "Servidor"}
              status={
                hostStatus
                  ? hostStatus.busy
                    ? "Ocupado"
                    : hostStatus.reachable
                      ? "Conectado"
                      : "Desconectado"
                  : serverRunning
                    ? "Activo"
                    : "Caído"
              }
              tone={
                hostStatus
                  ? hostStatus.busy
                    ? "warn"
                    : hostStatus.reachable
                      ? "ok"
                      : "err"
                  : serverRunning
                    ? "ok"
                    : "err"
              }
            />
            {scaleEnabled && (
              <StateTile
                icon={Scale}
                label="Báscula"
                status={scaleConnected ? "Conectada" : "Desconectada"}
                tone={scaleConnected ? "ok" : "neutral"}
                onClick={openScale}
                title={scaleConnected ? "Probar o cambiar báscula" : "Conectar báscula"}
              />
            )}
            <StateTile
              icon={isDark ? Sun : Moon}
              label="Tema"
              status={isDark ? "Oscuro" : "Claro"}
              tone="neutral"
              dot={false}
              onClick={onToggleTheme}
              title={isDark ? "Cambiar a modo claro" : "Cambiar a modo oscuro"}
            />
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
};

export default SystemStatus;
