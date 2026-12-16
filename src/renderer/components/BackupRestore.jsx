import React, { useState, useEffect, useCallback } from "react";
import {
  ArchiveRestore,
  CalendarClock,
  Database,
  DatabaseBackup,
  Download,
  FolderOpen,
  HardDrive,
  ShieldCheck,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { ConfirmDialog } from "./ui/confirm";
import { StatCard } from "./ui/stat-card";
import {
  Button,
  Badge,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Skeleton,
} from "./ui";
import { cn } from "@/lib/utils";
import { Tabs, TabsList, TabsTrigger } from "./ui/tabs";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "./ui/select";
import {
  formatMXDate,
  formatMXTime,
  getMXDateString,
  mxToday,
  mxWeekRange,
} from "../utils/dateUtils";

// Radix Select no admite "" como valor de una opción.
const NO_RECEIVER = "none";

const BackupRestore = () => {
  const [backups, setBackups] = useState([]);
  const [dateFilter, setDateFilter] = useState("all");
  const [restoreConfirm, setRestoreConfirm] = useState(null);
  const [deleteConfirm, setDeleteConfirm] = useState(null);
  const [message, setMessage] = useState(null);
  const [loading, setLoading] = useState(true);
  const [importing, setImporting] = useState(false);
  const [importResult, setImportResult] = useState(null);
  // Bloque 6 · durabilidad: copia externa, caja receptora y promoción.
  const [role, setRole] = useState("host");
  const [config, setConfig] = useState({
    externalDir: "",
    receiverDeviceId: "",
    received: [],
  });
  const [devices, setDevices] = useState([]);
  const [savingConfig, setSavingConfig] = useState(false);
  const [pulling, setPulling] = useState(false);
  const [promoting, setPromoting] = useState(false);

  const fetchConfig = useCallback(async () => {
    try {
      const [cfg, status] = await Promise.all([
        window.api.invoke("get-backup-config"),
        window.api.invoke("get-server-status"),
      ]);
      setRole(status?.role === "client" ? "client" : "host");
      if (cfg?.success) {
        setConfig({
          externalDir: cfg.externalDir || "",
          receiverDeviceId: cfg.receiverDeviceId || "",
          received: Array.isArray(cfg.received) ? cfg.received : [],
        });
      }
      const act = await window.api.invoke("get-activation-status");
      setDevices(
        (act?.devices || []).filter((d) => d.deviceType === "desktop_box"),
      );
    } catch (err) {}
  }, []);

  const saveConfig = async () => {
    setSavingConfig(true);
    try {
      const res = await window.api.invoke("save-backup-config", {
        externalDir: config.externalDir,
        receiverDeviceId: config.receiverDeviceId,
      });
      if (res?.success) {
        setMessage({ type: "success", text: "Configuración de respaldos guardada." });
        await fetchConfig();
      } else {
        setMessage({ type: "error", text: res?.error || "No se pudo guardar" });
      }
    } finally {
      setSavingConfig(false);
    }
  };

  const pullNow = async () => {
    setPulling(true);
    try {
      const res = await window.api.invoke("pull-backup-now");
      if (res?.success) {
        setMessage({
          type: "success",
          text: res.skipped
            ? res.reason || "No hay respaldo nuevo"
            : `Respaldo recibido y verificado: ${res.name}`,
        });
        await fetchConfig();
      } else {
        setMessage({ type: "error", text: res?.error || "No se pudo recibir" });
      }
    } finally {
      setPulling(false);
    }
  };

  const promote = async () => {
    const latest = config.received?.[0];
    if (!latest) {
      setMessage({
        type: "error",
        text: "Primero recibe un respaldo del Host.",
      });
      return;
    }
    if (
      !window.confirm(
        "Convertir esta caja en el Host restaura el último respaldo recibido y reinicia la app. Se conservan el código de activación, la identidad del negocio y las cajas emparejadas. ¿Continuar?",
      )
    )
      return;
    setPromoting(true);
    try {
      const res = await window.api.invoke("promote-to-host", {
        backupPath: latest.path,
        confirm: true,
      });
      if (res?.success) {
        const queued = res.pendingAbsorbed
          ? ` Se registraron ${res.pendingAbsorbed} venta(s) que estaban pendientes en esta caja.`
          : "";
        const review = res.pendingKept
          ? ` ${res.pendingKept} venta(s) quedaron por revisar en la cola.`
          : "";
        setMessage({
          type: "success",
          text: `Promoción lista.${queued}${review} La app se reiniciará como Host…`,
        });
      } else {
        setMessage({ type: "error", text: res?.error || "No se pudo promover" });
        setPromoting(false);
      }
    } catch (err) {
      setMessage({ type: "error", text: err.message });
      setPromoting(false);
    }
  };

  const fetchBackups = useCallback(async () => {
    setLoading(true);
    const result = await window.api.invoke("get-backups");
    setBackups(result);
    setLoading(false);
  }, []);

  useEffect(() => {
    fetchBackups();
    fetchConfig();
  }, [fetchBackups, fetchConfig]);

  const createBackup = async () => {
    const result = await window.api.invoke("create-backup");
    if (result.success) {
      setMessage({ type: "success", text: `Respaldo creado: ${result.name} (${(result.size / 1024).toFixed(1)} KB)` });
      fetchBackups();
    } else {
      setMessage({ type: "error", text: result.error });
    }
  };

  const restoreBackup = async () => {
    if (!restoreConfirm) return;
    const result = await window.api.invoke("restore-backup", restoreConfirm.path);
    if (result.success) {
      setMessage({ type: "success", text: "Base de datos restaurada correctamente." });
      setRestoreConfirm(null);
      fetchBackups();
    } else {
      setMessage({ type: "error", text: result.error });
      setRestoreConfirm(null);
    }
  };

  // Respaldo de otra PC: se copia a la lista y se abre la misma confirmación.
  const restoreFromFile = async () => {
    const result = await window.api.invoke("select-backup-file");
    if (result.success) {
      fetchBackups();
      setRestoreConfirm({ name: result.name, path: result.path });
    } else if (!result.cancelled) {
      setMessage({ type: "error", text: result.error });
    }
  };

  const downloadBackup = async (b) => {
    const result = await window.api.invoke("download-backup", b.path);
    if (result.success) {
      setMessage({ type: "success", text: `Respaldo guardado en: ${result.path}` });
    } else if (!result.cancelled) {
      setMessage({ type: "error", text: result.error });
    }
  };

  const deleteBackup = async () => {
    if (!deleteConfirm) return;
    const result = await window.api.invoke("delete-backup", deleteConfirm.path);
    if (result.success) {
      setMessage({ type: "success", text: `Respaldo eliminado: ${deleteConfirm.name}` });
      setDeleteConfirm(null);
      fetchBackups();
    } else {
      setMessage({ type: "error", text: result.error });
      setDeleteConfirm(null);
    }
  };

  const importData = async () => {
    setImporting(true);
    setImportResult(null);
    try {
      const sel = await window.api.invoke("select-import-file");
      if (sel.cancelled) return;
      if (!sel.success) {
        setMessage({ type: "error", text: sel.error });
        return;
      }
      // Bloque 5 · si esta PC es caja, el archivo se lee AQUÍ y sólo el
      // contenido viaja al Host. En el Host se conserva el camino de siempre.
      const status = await window.api.invoke("get-server-status");
      let result;
      if (status?.role === "client") {
        const file = await window.api.invoke("read-import-file", sel.path);
        if (!file.success) {
          setMessage({ type: "error", text: file.error });
          return;
        }
        result = await window.api.invoke("import-products-content", {
          filename: file.fileName,
          contentBase64: file.contentBase64,
        });
      } else {
        result = await window.api.invoke("import-products-data", sel.path);
      }
      if (result.success) {
        setImportResult(result);
      } else {
        setMessage({ type: "error", text: result.error });
      }
    } catch (err) {
      setMessage({ type: "error", text: err.message });
    } finally {
      setImporting(false);
    }
  };

  const formatSize = (bytes) => {
    if (bytes < 1024) return bytes + " B";
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
    return (bytes / (1024 * 1024)).toFixed(1) + " MB";
  };

  const week = mxWeekRange();
  const today = mxToday();
  const visibleBackups = backups.filter((b) => {
    if (dateFilter === "all") return true;
    const day = getMXDateString(b.date);
    return dateFilter === "today"
      ? day === today
      : day >= week.start && day <= week.end;
  });

  const totalSize = backups.reduce((acc, b) => acc + b.size, 0);
  const lastBackup = [...backups].sort((a, b) => new Date(b.date) - new Date(a.date))[0];

  const stats = [
    {
      label: "Total de respaldos",
      value: String(backups.length),
      icon: Database,
      tone: "warning",
    },
    {
      label: "Espacio utilizado",
      value: totalSize ? formatSize(totalSize) : "0 B",
      icon: HardDrive,
      tone: "info",
    },
    {
      label: "Último respaldo",
      value: <span className="block whitespace-normal text-xl">{lastBackup ? formatMXDate(lastBackup.date) : "—"}</span>,
      icon: CalendarClock,
      tone: "success",
    },
    {
      label: "Ubicación",
      value: <span className="block whitespace-normal break-all text-base">{"Documentos\\POSBackups"}</span>,
      icon: FolderOpen,
      tone: "primary",
    },
  ];

  const iconAction = ({ icon: Icon, label, className, onSelect }) => (
    <TooltipProvider key={label}>
      <Tooltip delayDuration={200}>
        <TooltipTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            className={className}
            onClick={onSelect}
            aria-label={label}
          >
            <Icon className="h-4 w-4" />
          </Button>
        </TooltipTrigger>
        <TooltipContent>{label}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );

  return (
    <div className="flex flex-col gap-4 p-1" style={{ animation: "fadeIn 0.4s ease-out" }}>
      {message && (
        <div
          className={cnAlert(message.type)}
          role="alert"
        >
          <span className="basis-auto pt-0.5">
            <span
              className={cn(
                "inline-block h-2 w-2 rounded-full",
                message.type === "success" ? "bg-emerald-500" : "bg-destructive",
              )}
            />
          </span>
          <span className="min-w-0 flex-1 break-words text-sm">{message.text}</span>
          <button
            onClick={() => setMessage(null)}
            aria-label="Cerrar aviso"
            className="shrink-0 cursor-pointer rounded-md p-1 opacity-70 transition-opacity hover:bg-black/5 hover:opacity-100 dark:hover:bg-white/10"
          >
            <X size={16} />
          </button>
        </div>
      )}

      <section className="overflow-hidden rounded-2xl border border-border/65 bg-card shadow-sm ring-0">
        <div className="flex flex-wrap items-center justify-between gap-2 p-3 pb-0 sm:px-5 sm:pt-4">
          <p className="text-xs leading-snug text-muted-foreground sm:text-sm">
            Crea, importa y administra copias de seguridad de la base de datos
          </p>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button variant="outline" onClick={importData} disabled={importing}>
              <Upload size={16} />
              {importing ? "Importando..." : "Importar Datos"}
            </Button>
            <Button variant="outline" onClick={restoreFromFile}>
              <ArchiveRestore size={16} />
              Restaurar desde archivo
            </Button>
            <Button onClick={createBackup}>
              <DatabaseBackup size={16} />
              Crear Respaldo
            </Button>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 p-3 sm:grid-cols-2 sm:p-4 lg:grid-cols-4">
          {stats.map(({ label, value, icon: Icon, tone }) => (
            <StatCard
              key={label}
              prominent
              size="sm"
              label={label}
              value={value}
              icon={<Icon />}
              tone={tone}
              loading={loading}
              className="border-border/65 bg-muted/80"
            />
          ))}
        </div>

        {/* Bloque 6 · durabilidad: copia externa, caja designada y promoción */}
        <div className="p-3 pt-0 sm:px-5 sm:pb-5">
          <div className="rounded-xl border border-border/65 bg-muted/30 p-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="flex min-w-0 items-start gap-3">
                <span
                  className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary"
                  aria-hidden="true"
                >
                  <ShieldCheck className="size-[18px]" />
                </span>
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-sm font-semibold text-foreground">Durabilidad</h2>
                    <Badge variant={role === "client" ? "secondary" : "default"}>
                      {role === "client" ? "Esta PC es caja" : "Esta PC es el Host"}
                    </Badge>
                  </div>
                  <p className="mt-1 max-w-3xl text-xs leading-relaxed text-muted-foreground">
                    Respaldos cada hora (cada 20 min con varias cajas) si hubo cambios, al cerrar caja y diarios. Se conservan 24
                    copias de los últimos 2 días, 8 diarias y 8 semanales. Una copia viaja a la caja designada
                    y, si configuras una carpeta externa, también se guarda ahí.
                  </p>
                </div>
              </div>
            </div>

            <div className="mt-4 grid gap-3 md:grid-cols-2">
              <label className="block">
                <span className="text-xs font-medium text-foreground">
                  Carpeta externa (opcional)
                </span>
                <input
                  type="text"
                  value={config.externalDir}
                  onChange={(e) =>
                    setConfig((c) => ({ ...c, externalDir: e.target.value }))
                  }
                  placeholder="Ej. D:\\RespaldosVendia"
                  className="mt-1 h-9 w-full rounded-lg border border-input bg-field px-3 text-sm text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring"
                />
              </label>
              {role === "host" && (
                <div>
                  <label
                    htmlFor="backup-receiver"
                    className="block text-xs font-medium text-foreground"
                  >
                    Caja designada para recibir respaldos
                  </label>
                  <Select
                    value={config.receiverDeviceId || NO_RECEIVER}
                    onValueChange={(v) =>
                      setConfig((c) => ({
                        ...c,
                        receiverDeviceId: v === NO_RECEIVER ? "" : v,
                      }))
                    }
                  >
                    <SelectTrigger id="backup-receiver" className="mt-1 h-9 w-full rounded-lg">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={NO_RECEIVER}>Ninguna</SelectItem>
                      {devices.map((d) => (
                        <SelectItem key={d.deviceId} value={d.deviceId}>
                          {(d.deviceCode || d.deviceName || d.deviceId) +
                            (d.deviceName && d.deviceCode ? ` · ${d.deviceName}` : "")}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              )}
            </div>

            <div className="mt-4 flex flex-wrap items-center gap-2">
              <Button size="sm" variant="outline" onClick={saveConfig} disabled={savingConfig}>
                {savingConfig ? "Guardando…" : "Guardar configuración"}
              </Button>
              {role === "client" && (
                <>
                  <Button size="sm" variant="secondary" onClick={pullNow} disabled={pulling}>
                    {pulling ? "Buscando…" : "Buscar respaldo ahora"}
                  </Button>
                  <Button
                    size="sm"
                    variant="destructive"
                    onClick={promote}
                    disabled={promoting || !config.received?.length}
                    title="Restaura el último respaldo recibido y convierte esta caja en Host"
                  >
                    {promoting ? "Promoviendo…" : "Promover esta caja a Host"}
                  </Button>
                </>
              )}
            </div>

            {config.received?.length > 0 && (
              <div className="mt-4">
                <p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                  Respaldos recibidos
                </p>
                <ul className="mt-2 space-y-1.5">
                  {config.received.slice(0, 8).map((r) => (
                    <li
                      key={r.name}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/65 bg-card px-3 py-2 text-xs"
                    >
                      <span className="font-medium text-foreground">{r.name}</span>
                      <span className="text-muted-foreground">
                        {formatMXDate(r.date)} {formatMXTime(r.date)}
                        {r.sha256 ? ` · sha256 ${r.sha256.slice(0, 12)}…` : ""}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </div>
      </section>

      {loading && (
        <section className="overflow-hidden rounded-xl border border-border bg-card shadow-md">
          <div className="border-b border-border px-4 py-3">
            <Skeleton className="h-5 w-44" />
          </div>
          <Table>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead>
                  <Skeleton className="h-4 w-20" />
                </TableHead>
                <TableHead className="w-28 text-right">
                  <Skeleton className="ml-auto h-4 w-12" />
                </TableHead>
                <TableHead className="w-44">
                  <Skeleton className="h-4 w-16" />
                </TableHead>
                <TableHead className="w-40 text-center">
                  <Skeleton className="mx-auto h-4 w-14" />
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {Array.from({ length: 8 }).map((_, i) => (
                <TableRow key={i} className="border-b border-border">
                  <TableCell>
                    <span className="inline-flex items-center gap-2">
                      <Skeleton className="h-[15px] w-[15px] shrink-0 rounded" />
                      <Skeleton className="h-4 w-40" />
                    </span>
                  </TableCell>
                  <TableCell className="text-right">
                    <Skeleton className="ml-auto h-5 w-16 rounded-full" />
                  </TableCell>
                  <TableCell>
                    <Skeleton className="h-4 w-24" />
                    <Skeleton className="mt-1 h-3 w-16" />
                  </TableCell>
                  <TableCell>
                    <div className="flex items-center justify-center gap-1">
                      {[0, 1, 2].map((b) => (
                        <Skeleton key={b} className="h-8 w-8 rounded-md" />
                      ))}
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </section>
      )}

      {!loading && backups.length > 0 ? (
        <section className="overflow-hidden rounded-xl border border-border bg-card shadow-md">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
            <h2 className="text-sm font-semibold text-foreground">
              Respaldos guardados
              <Badge variant="outline" className="ml-2 align-middle">
                {visibleBackups.length}
              </Badge>
            </h2>
            <Tabs value={dateFilter} onValueChange={setDateFilter}>
              <TabsList aria-label="Filtrar respaldos por fecha">
                <TabsTrigger value="all">Todos</TabsTrigger>
                <TabsTrigger value="week">Esta semana</TabsTrigger>
                <TabsTrigger value="today">Hoy</TabsTrigger>
              </TabsList>
            </Tabs>
          </div>
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  <TableHead>
                    Archivo
                  </TableHead>
                  <TableHead className="w-28 text-right">
                    Tamaño
                  </TableHead>
                  <TableHead className="w-44">
                    Fecha
                  </TableHead>
                  <TableHead className="w-40 text-center">
                    Acciones
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {visibleBackups.length === 0 && (
                  <TableRow className="hover:bg-transparent">
                    <TableCell colSpan={4} className="py-8 text-center text-sm text-muted-foreground">
                      No hay respaldos en este periodo.
                    </TableCell>
                  </TableRow>
                )}
                {visibleBackups.map((b) => (
                  <TableRow key={b.name} className="border-b border-border">
                    <TableCell className="text-[0.8rem] font-medium text-foreground">
                      <span className="inline-flex items-center gap-2">
                        <Database size={15} className="shrink-0 text-muted-foreground/60" />
                        <span className="break-all">{b.name}</span>
                      </span>
                    </TableCell>
                    <TableCell className="text-right">
                      <Badge variant="outline" className="text-xs">
                        {formatSize(b.size)}
                      </Badge>
                    </TableCell>
                    <TableCell>
                      <div className="leading-tight text-foreground">{formatMXDate(b.date)}</div>
                      <div className="text-xs text-muted-foreground">{formatMXTime(b.date)}</div>
                    </TableCell>
                    <TableCell>
                      <div className="flex items-center justify-center gap-1">
                        {iconAction({
                          icon: Download,
                          label: "Descargar",
                          onSelect: () => downloadBackup(b),
                        })}
                        {iconAction({
                          icon: ArchiveRestore,
                          label: "Restaurar",
                          className: "text-amber-700 hover:bg-amber-500/10 hover:text-amber-700 dark:text-amber-400 dark:hover:text-amber-400",
                          onSelect: () => setRestoreConfirm(b),
                        })}
                        {iconAction({
                          icon: Trash2,
                          label: "Eliminar",
                          className: "text-destructive hover:bg-destructive/10 hover:text-destructive",
                          onSelect: () => setDeleteConfirm(b),
                        })}
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </section>
      ) : (
        !loading && (
          <div className="flex flex-col items-center gap-2 rounded-xl border border-border bg-card px-4 py-10 text-center shadow-sm">
            <Database size={28} className="text-muted-foreground/40" />
            <p className="text-sm text-muted-foreground">
              No hay respaldos disponibles. Crea tu primer respaldo.
            </p>
            <Button onClick={createBackup} className="mt-1">
              <DatabaseBackup size={16} />
              Crear Respaldo Ahora
            </Button>
          </div>
        )
      )}

      <ConfirmDialog
        open={!!deleteConfirm}
        onOpenChange={(v) => !v && setDeleteConfirm(null)}
        title="Eliminar Respaldo"
        description={
          <>
            ¿Eliminar el respaldo "{deleteConfirm?.name}"?
            <br /><br />
            Se quitará el archivo de la carpeta Documentos\POSBackups.
          </>
        }
        confirmLabel="Eliminar"
        variant="destructive"
        onCancel={() => setDeleteConfirm(null)}
        onConfirm={deleteBackup}
      />

      <ConfirmDialog
        open={!!restoreConfirm}
        onOpenChange={(v) => !v && setRestoreConfirm(null)}
        title="Restaurar Respaldo"
        iconColor="warning"
        confirmLabel="Restaurar"
        variant="warning"
        description={
          <>
            ¿Restaurar el respaldo "{restoreConfirm?.name}"?
            <br /><br />
            <strong>Advertencia:</strong> Esta acción reemplazará TODOS los datos actuales de la base de datos
            (productos, ventas, cortes y clientes). Antes de reemplazarlos se guarda una copia automática
            ("pos-pre-restore") en la lista de respaldos.
          </>
        }
        onCancel={() => setRestoreConfirm(null)}
        onConfirm={restoreBackup}
      />

      <Dialog open={!!importResult} onOpenChange={() => setImportResult(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Importación completada</DialogTitle>
            <DialogDescription>
              Resultado del proceso de importación de productos.
            </DialogDescription>
          </DialogHeader>
          <ul className="space-y-1.5 text-sm">
            <li className="flex justify-between">
              <span className="text-muted-foreground">Productos importados</span>
              <strong>{importResult?.imported ?? 0}</strong>
            </li>
            <li className="flex justify-between">
              <span className="text-muted-foreground">Omitidos (duplicados o sin nombre)</span>
              <strong>{importResult?.skipped ?? 0}</strong>
            </li>
            <li className="flex justify-between">
              <span className="text-muted-foreground">Con errores</span>
              <strong>{importResult?.errors ?? 0}</strong>
            </li>
          </ul>
          <p className="text-xs text-muted-foreground">
            Los productos con código de barras ya existente se omiten.
          </p>
          <DialogFooter>
            <Button variant="default" onClick={() => setImportResult(null)}>
              Aceptar
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
};

function cnAlert(type) {
  return type === "success"
    ? "flex w-full items-start gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-4 py-3 text-emerald-700 dark:text-emerald-400"
    : "flex w-full items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-3 text-destructive";
}

export default BackupRestore;


