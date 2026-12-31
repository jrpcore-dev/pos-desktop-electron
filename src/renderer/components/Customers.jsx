import React, { useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useDbChanges } from "../lib/useDbChanges";
import {
  PlusCircle,
  Search,
  SearchX,
  Pencil,
  Trash2,
  Users,
  UserPlus,
  QrCode,
  BadgeCheck,
  Printer,
  Copy,
  Wallet,
  HandCoins,
  Layers,
  History,
} from "lucide-react";
import { useToast } from "./ToastProvider";
import { cn } from "@/lib/utils";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetBrandHeader,
  SheetDescription,
  SheetFooter,
} from "./ui/sheet";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { Button } from "./ui/button";
import { Badge } from "./ui/badge";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "./ui/select";
import { ConfirmDialog } from "./ui/confirm";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "./ui/tooltip";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "./ui/table";
import { Skeleton } from "./ui/skeleton";
import { EmptyState } from "./ui/empty-state";
import { SectionEmptyArt } from "./ui/section-empty-art";
import { HelpTip } from "./ui/help-tip";
import { Switch } from "./ui/switch";
import { InitialsAvatar } from "./ui/initials-avatar";
import { StatCard } from "./ui/stat-card";
import { Hint } from "./ui/hint";
import CustomerCreditSheet, { debtAge } from "./CustomerCreditSheet";
import CreditHistory from "./credit/CreditHistory";
import { Tabs, TabsList, TabsTrigger } from "./ui/tabs";
import { useCashier } from "../contexts/CashierContext";
import { useFeatures } from "../lib/useFeatures";

import ProductPicker from "./ProductPicker";
import TiersSheet from "./TiersSheet";
import { fmtMoney } from "../utils/format";
import { receiptDocCss } from "../utils/receiptTemplate";

const PAGE_SIZE = 10;

// Fiado del cliente: activar, límite y saldo inicial (sólo la primera vez).
const CreditForm = ({ value, onChange, isAdmin, hasHistory }) => (
  <div className="mt-6">
    <h3 className="mb-2 text-sm font-bold uppercase tracking-widest text-muted-foreground">
      Fiado
    </h3>
    <div className="space-y-3 rounded-lg border border-border p-3">
      <label className="flex cursor-pointer items-center justify-between gap-3">
        <span>
          <span className="block text-sm font-semibold text-foreground">Puede fiar</span>
          <span className="block text-xs text-muted-foreground">
            Aparece "Fiado" al cobrarle en la terminal
          </span>
        </span>
        <Switch
          checked={value.credit_enabled}
          disabled={!isAdmin}
          onCheckedChange={(v) => onChange({ ...value, credit_enabled: v })}
        />
      </label>
      {value.credit_enabled && (
        <div className="grid grid-cols-2 gap-3">
          <div className="space-y-1.5">
            <Label htmlFor="customer-credit-limit">Límite</Label>
            <Input
              id="customer-credit-limit"
              inputMode="decimal"
              disabled={!isAdmin}
              value={value.credit_limit}
              onChange={(e) =>
                /^\d*\.?\d{0,2}$/.test(e.target.value) &&
                onChange({ ...value, credit_limit: e.target.value })
              }
              placeholder="Sin límite"
              className="h-11 tabular-nums"
            />
          </div>
          {!hasHistory && (
            <div className="space-y-1.5">
              <Label htmlFor="customer-credit-initial">Ya debía</Label>
              <Input
                id="customer-credit-initial"
                inputMode="decimal"
                disabled={!isAdmin}
                value={value.credit_initial}
                onChange={(e) =>
                  /^\d*\.?\d{0,2}$/.test(e.target.value) &&
                  onChange({ ...value, credit_initial: e.target.value })
                }
                placeholder="0.00"
                className="h-11 tabular-nums"
              />
            </div>
          )}
        </div>
      )}
      {!isAdmin && (
        <p className="text-xs text-muted-foreground">Solo el propietario puede cambiar el fiado.</p>
      )}
    </div>
  </div>
);

const CustomerForm = ({ value, onChange, nameError }) => (
  <div className="space-y-4">
    <div className="space-y-1.5">
      <Label htmlFor="customer-name">Nombre *</Label>
      <Input
        id="customer-name"
        type="text"
        value={value.name}
        onChange={(e) => onChange({ ...value, name: e.target.value })}
        placeholder="Nombre del cliente"
        className={cn("h-12 text-base", nameError && "border-destructive focus-visible:border-destructive focus-visible:ring-destructive/25")}
        aria-invalid={!!nameError}
        aria-describedby={nameError ? "customer-name-error" : undefined}
        required
        autoFocus
      />
      {nameError && <p id="customer-name-error" className="text-sm font-medium text-destructive">{nameError}</p>}
    </div>
    <div className="space-y-1.5">
      <Label htmlFor="customer-phone">Teléfono</Label>
      <Input
        id="customer-phone"
        type="tel"
        value={value.phone}
        onChange={(e) => onChange({ ...value, phone: e.target.value })}
        placeholder="55 0000 0000"
        className="h-12 text-base tabular-nums"
      />
    </div>
    <div className="space-y-1.5">
      <Label htmlFor="customer-tier">Nivel</Label>
      <Select
        value={value.tier_id ? String(value.tier_id) : "none"}
        onValueChange={(v) =>
          onChange({
            ...value,
            tier_id: v === "none" ? null : Number(v),
          })
        }
      >
        <SelectTrigger id="customer-tier" className="h-12">
          <BadgeCheck className="h-4 w-4 text-muted-foreground" />
          <SelectValue placeholder="Seleccionar nivel" />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="none">Sin nivel (precio normal)</SelectItem>
          {value.tiers.map((t) => (
            <SelectItem key={t.id} value={String(t.id)}>
              {t.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  </div>
);

const QrDialog = ({ customer, open, onClose }) => {
  const notify = useToast();
  const [dataUrl, setDataUrl] = useState("");
  // Creado en esta caja y aún sin confirmar por el Host: su código cambiará, así
  // que no se muestra ni se imprime todavía.
  const provisional = Number(customer?.id) < 0;

  useEffect(() => {
    if (!open || !customer?.qr_code || provisional) return;
    let active = true;
    import("qrcode")
      .then(({ default: QRCode }) => QRCode.toDataURL(customer.qr_code, { width: 320, margin: 2 }))
      .then((url) => { if (active) setDataUrl(url); })
      .catch(() => { if (active) setDataUrl(""); });
    return () => { active = false; };
  }, [open, customer]);

  const printQr = async () => {
    if (!dataUrl || !customer) return;
    // Mismo CSS base del ticket: el ancho del contenido sigue al rollo.
    const paperWidthMm = await window.api.invoke("get-setting", "paper_width_mm");
    const html = `<!doctype html><html><head><meta charset="utf-8"><style>${receiptDocCss(paperWidthMm)}
      body{font-family:sans-serif;text-align:center;padding:8px 2px}
      img{width:200px;height:200px;max-width:100%}
      .n{font-size:14px;font-weight:bold}
      .c{font-size:12px}
    </style></head><body>
      <div class="n">${customer.name}</div>
      <img src="${dataUrl}" />
      <div class="c">${customer.qr_code}</div>
    </body></html>`;
    try {
      const res = await window.api.invoke("print-receipt", html);
      if (res.success) notify("QR enviado a la impresora", "success");
      else notify(res.error || "No se pudo imprimir", "error");
    } catch {
      notify("No se pudo imprimir", "error");
    }
  };

  const copyCode = async () => {
    if (!customer) return;
    try {
      await navigator.clipboard.writeText(customer.qr_code);
      notify("Código copiado", "success");
    } catch {
      notify("No se pudo copiar", "error");
    }
  };

  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <QrCode size={20} />
            Código QR de {customer?.name}
          </DialogTitle>
        </DialogHeader>
        {provisional ? (
          <p className="rounded-lg border border-border bg-muted/50 p-4 text-center text-sm text-muted-foreground">
            El código QR estará listo cuando el Host confirme a este cliente. Ábrelo de nuevo en unos segundos.
          </p>
        ) : (
        <div className="flex flex-col items-center gap-3 py-2">
          {dataUrl ? (
            <img
              src={dataUrl}
              alt={`QR ${customer?.qr_code}`}
              className="h-64 w-64 rounded-lg border border-border bg-white p-2"
            />
          ) : (
            <Skeleton className="h-64 w-64 rounded-lg" />
          )}
          <span className="rounded-lg border border-border px-3 py-1.5 text-sm font-bold tabular-nums text-foreground">
            {customer?.qr_code}
          </span>
        </div>
        )}
        <div className="flex gap-2">
          <Button type="button" variant="outline" className="h-12 flex-1" disabled={provisional} onClick={copyCode}>
            <Copy size={16} />
            Copiar
          </Button>
          <Button
            type="button"
            className="h-12 flex-1 bg-success text-white hover:bg-success/90"
            disabled={provisional}
            onClick={printQr}
          >
            <Printer size={16} />
            Imprimir
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
};

const Customers = () => {
  const notify = useToast();
  const { cashier } = useCashier();
  const isAdmin = cashier?.role === "admin";
  // Configuración → Funciones: sin fiado se ocultan saldo, cuentas y abonos.
  const { credit: creditOn } = useFeatures();
  // Saldos de fiado por cliente y total por cobrar (viven en el Host).
  const [credit, setCredit] = useState({ byCustomer: {}, receivable: 0, debtors: 0 });
  const [creditStatus, setCreditStatus] = useState("loading");
  const [onlyDebt, setOnlyDebt] = useState(false);
  const [accountCustomer, setAccountCustomer] = useState(null);
  const [tiersOpen, setTiersOpen] = useState(false);
  const [accountPanel, setAccountPanel] = useState(null);
  const [view, setView] = useState("clientes");
  const location = useLocation();
  const navigate = useNavigate();
  const [customers, setCustomers] = useState([]);
  const [tiers, setTiers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [searchTerm, setSearchTerm] = useState("");
  const [sheetOpen, setSheetOpen] = useState(false);
  const [editItem, setEditItem] = useState(null);
  const [form, setForm] = useState({ name: "", phone: "", tier_id: null, tiers: [] });
  const [nameError, setNameError] = useState("");
  const [saveError, setSaveError] = useState("");
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const emptyCredit = { credit_enabled: false, credit_limit: "", credit_initial: "" };
  const [creditForm, setCreditForm] = useState(emptyCredit);
  const [exceptions, setExceptions] = useState([]);
  const [showPicker, setShowPicker] = useState(false);
  const [newPrice, setNewPrice] = useState(null);
  const [qrCustomer, setQrCustomer] = useState(null);
  const [deleteConfirm, setDeleteConfirm] = useState(null);
  const searchRef = useRef(null);

  // `silent` → refresco vivo (db-changed) sin skeleton (regla 1).
  const loadCustomers = async (q = "", silent = false) => {
    if (!silent) setLoading(true);
    try {
      const rows = q.trim()
        ? await window.api.invoke("search-customers", q)
        : await window.api.invoke("search-customers", "");
      setCustomers(rows || []);
    } finally {
      if (!silent) setLoading(false);
    }
  };

  const loadCredit = async () => {
    try {
      const res = await window.api.invoke("get-credit-balances");
      if (!res?.success) throw new Error(res?.error);
      setCredit(res);
      setCreditStatus("ready");
    } catch {
      setCreditStatus((previous) => previous === "ready" ? previous : "unavailable");
    }
  };

  useEffect(() => {
    window.api.invoke("get-tiers").then(setTiers).catch(() => {});
    loadCredit();
  }, []);

  // In vivo: lista, escalas y excepciones por tabla; el sheet/formulario en
  // edición NUNCA se toca (reglas 1 y 2).
  useDbChanges(
    () => {
      loadCustomers(searchTerm, true);
      window.api.invoke("get-tiers").then(setTiers).catch(() => {});
      loadCredit();
    },
    // sales/cash_register: ventas fiadas, cancelaciones y abonos mueven saldos.
    ["customers", "customer_prices", "customer_tiers", "tier_prices", "sales", "cash_register"],
  );

  // Única carga de la lista: al montar va sin espera; después, cada búsqueda
  // con debounce. Antes el montaje cargaba aparte y este efecto volvía a
  // pedir "" a los 250 ms con skeleton: la tabla parpadeaba al entrar.
  const firstLoad = useRef(true);
  useEffect(() => {
    if (firstLoad.current) {
      firstLoad.current = false;
      loadCustomers(searchTerm);
      return undefined;
    }
    const t = setTimeout(() => loadCustomers(searchTerm), 250);
    return () => clearTimeout(t);
  }, [searchTerm]);

  const openCreate = () => {
    setNameError("");
    setSaveError("");
    setEditItem(null);
    setForm({ name: "", phone: "", tier_id: null, tiers });
    setCreditForm(emptyCredit);
    setExceptions([]);
    setShowPicker(false);
    setNewPrice(null);
    setSheetOpen(true);
  };

  // Desde la paleta (Ctrl+K): { newCustomer } o { openAccountId, accountPanel }.
  useEffect(() => {
    const st = location.state || {};
    if (!st.newCustomer && !st.openAccountId) return;
    navigate(location.pathname, { replace: true, state: null });
    if (st.newCustomer) {
      openCreate();
      return;
    }
    window.api
      .invoke("get-customer", st.openAccountId)
      .then((res) => {
        if (!res?.customer) return notify("Cliente no encontrado", "error");
        setAccountPanel(st.accountPanel || null);
        setAccountCustomer(res.customer);
      })
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.state]);

  const openEdit = async (c) => {
    setNameError("");
    setSaveError("");
    setEditItem(c);
    setForm({ name: c.name, phone: c.phone || "", tier_id: c.tier_id, tiers });
    setCreditForm({
      credit_enabled: !!c.credit_enabled,
      credit_limit: c.credit_limit > 0 ? String(c.credit_limit) : "",
      credit_initial: "",
    });
    setShowPicker(false);
    setNewPrice(null);
    setSheetOpen(true);
    try {
      const rows = await window.api.invoke("get-customer-prices", c.id);
      setExceptions(rows || []);
    } catch {
      setExceptions([]);
    }
  };

  const handleSave = async () => {
    if (savingRef.current) return;
    if (!form.name.trim()) {
      setNameError("Ingresa el nombre del cliente.");
      document.getElementById("customer-name")?.focus();
      return;
    }
    savingRef.current = true;
    setSaving(true);
    setSaveError("");
    try {
      const payload = {
        name: form.name.trim(),
        phone: form.phone.trim(),
        tier_id: form.tier_id,
      };
      let customerId = editItem?.id;
      if (editItem) {
        const res = await window.api.invoke("update-customer", editItem.id, payload);
        if (!res.success) {
          setSaveError(res.error || "No se pudo guardar el cliente.");
          return;
        }
      } else {
        const res = await window.api.invoke("add-customer", payload);
        if (!res.success) {
          setSaveError(res.error || "No se pudo crear el cliente.");
          return;
        }
        customerId = res.customer?.id;
      }
      // Fiado: sólo si cambió algo (y sólo el propietario puede).
      const creditChanged =
        creditForm.credit_enabled !== !!editItem?.credit_enabled ||
        (parseFloat(creditForm.credit_limit) || 0) !== (editItem?.credit_limit || 0) ||
        (parseFloat(creditForm.credit_initial) || 0) > 0;
      if (creditOn && isAdmin && customerId && creditChanged) {
        const res = await window.api.invoke("set-customer-credit", {
          customerId,
          enabled: creditForm.credit_enabled,
          limit: parseFloat(creditForm.credit_limit) || 0,
          initialBalance: parseFloat(creditForm.credit_initial) || 0,
          role: cashier?.role,
          cashierId: cashier?.id,
          cashierName: cashier?.name,
        });
        if (!res?.success) {
          setSaveError(res?.error || "No se pudo guardar el fiado.");
          return;
        }
      }
      notify(editItem ? "Cliente actualizado" : "Cliente creado", "success");
      setSheetOpen(false);
      loadCustomers(searchTerm);
      loadCredit();
    } catch (error) {
      setSaveError(error?.message || "No se pudo guardar el cliente.");
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!deleteConfirm) return;
    const res = await window.api.invoke("delete-customer", deleteConfirm.id);
    setDeleteConfirm(null);
    if (res && res.success === false) {
      notify(res.error || "No se pudo eliminar", "error");
      return;
    }
    notify("Cliente eliminado", "success");
    loadCustomers(searchTerm);
  };

  const pickProduct = async (p) => {
    setShowPicker(false);
    setNewPrice({ product: p, value: "" });
  };

  const saveException = async () => {
    if (!editItem || !newPrice) return;
    const price = parseFloat(newPrice.value);
    if (!(price > 0)) {
      notify("Precio inválido", "error");
      return;
    }
    const res = await window.api.invoke(
      "set-customer-price",
      editItem.id,
      newPrice.product.id,
      price,
    );
    if (res.success) {
      setExceptions(await window.api.invoke("get-customer-prices", editItem.id));
      setNewPrice(null);
      notify("Excepción guardada", "success");
    }
  };

  const removeException = async (row) => {
    await window.api.invoke("delete-customer-price", row.id);
    setExceptions(exceptions.filter((e) => e.id !== row.id));
  };

  const balanceOf = (c) => credit.byCustomer[c.id]?.balance || 0;
  const list = useMemo(
    () => (creditOn && onlyDebt ? customers.filter((c) => (credit.byCustomer[c.id]?.balance || 0) > 0) : customers),
    [customers, onlyDebt, credit, creditOn],
  );

  return (
    <TooltipProvider delayDuration={200}>
    <div className="p-1">
      {/* Con fiado: la lista de clientes o el historial de todos sus movimientos. */}
      <div className="overflow-hidden rounded-2xl border border-border/65 bg-card shadow-sm ring-0">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border/65 p-3 sm:px-5 sm:py-4">
          {creditOn ? (
            <Tabs value={view} onValueChange={setView}>
              <TabsList aria-label="Vista">
                <TabsTrigger value="clientes">
                  <Users className="size-4" aria-hidden />
                  Clientes
                </TabsTrigger>
                <TabsTrigger value="movimientos">
                  <History className="size-4" aria-hidden />
                  Movimientos
                </TabsTrigger>
              </TabsList>
            </Tabs>
          ) : (
            <span />
          )}
          <div className="ml-auto flex flex-wrap items-center gap-2">
            <HelpTip label="Gestiona tus clientes, niveles y precios especiales" />
            <Button variant="outline" onClick={() => setTiersOpen(true)} className="shrink-0">
              <Layers className="h-4 w-4" />
              Niveles
            </Button>
            <Button onClick={openCreate} className="shrink-0">
              <PlusCircle className="h-4 w-4" />
              Nuevo Cliente
            </Button>
          </div>
        </div>

        {creditOn && view === "movimientos" ? (
          <CreditHistory onOpenCustomer={setAccountCustomer} />
        ) : (
          <>
            {creditOn && (
              <div className="grid grid-cols-1 gap-3 border-b border-border/65 p-3 sm:grid-cols-2 sm:p-4 xl:grid-cols-3">
                <StatCard
                  prominent
                  size="sm"
                  icon={<Users />}
                  tone="primary"
                  label="Clientes"
                  value={customers.length}
                  loading={loading}
                  onClick={() => setOnlyDebt(false)}
                  hint="Ver todos los clientes"
                  className="border-border/65 bg-muted/80"
                />
                <StatCard
                  prominent
                  size="sm"
                  icon={<HandCoins />}
                  tone="destructive"
                  label="Cuentas por cobrar"
                  value={creditStatus === "ready" ? fmtMoney(credit.receivable) : "—"}
                  loading={creditStatus === "loading"}
                  caption={
                    creditStatus !== "ready"
                      ? "Saldo no disponible"
                      : credit.debtors > 0
                      ? `${credit.debtors} ${credit.debtors === 1 ? "cliente debe" : "clientes deben"}`
                      : "Nadie debe"
                  }
                  onClick={() => setOnlyDebt((v) => !v)}
                  disabled={creditStatus !== "ready"}
                  active={onlyDebt}
                  hint={onlyDebt ? "Quitar filtro" : "Ver solo clientes con adeudo"}
                  className="border-border/65 bg-muted/80"
                />
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2 border-b border-border/65 p-3 sm:px-5 sm:py-4">
              <div className="relative w-full sm:w-[300px] lg:w-[380px]">
                <Search
                  size={15}
                  className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground"
                  aria-hidden
                />
                <Input
                  ref={searchRef}
                  type="search"
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                  placeholder="Buscar clientes…"
                  className="h-9 rounded-lg pl-9"
                  aria-label="Buscar clientes"
                />
              </div>
              {creditOn && (
                <Tabs className="ml-auto" value={onlyDebt ? "debt" : "all"} onValueChange={(value) => setOnlyDebt(value === "debt")}>
                  <TabsList aria-label="Filtrar clientes por saldo">
                    <TabsTrigger value="all">Todos</TabsTrigger>
                    <TabsTrigger value="debt" disabled={creditStatus !== "ready"}>Con adeudo</TabsTrigger>
                  </TabsList>
                </Tabs>
              )}
            </div>
        <Table containerClassName="max-h-[calc(100vh-21rem)]">
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead>Cliente</TableHead>
              <TableHead>Teléfono</TableHead>
              <TableHead>Nivel</TableHead>
              {creditOn && <TableHead className="text-right">Saldo</TableHead>}
              <TableHead className="w-36">
                <span className="sr-only">Acciones</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody key={loading ? "cargando" : "lista"} className={loading ? undefined : "vt-reveal"}>
            {loading &&
              Array.from({ length: PAGE_SIZE }).map((_, i) => (
                <TableRow key={i} className="h-14 hover:bg-transparent">
                  <TableCell className="px-4">
                    <div className="flex items-center gap-3">
                      <Skeleton className="size-9 rounded-full" />
                      <Skeleton className="h-4 w-36" />
                    </div>
                  </TableCell>
                  <TableCell className="px-4">
                    <Skeleton className="h-4 w-24" />
                  </TableCell>
                  <TableCell className="px-4">
                    <Skeleton className="h-5 w-16 rounded-md" />
                  </TableCell>
                  {creditOn && (
                    <TableCell className="px-4">
                      <Skeleton className="ml-auto h-4 w-16" />
                    </TableCell>
                  )}
                  <TableCell className="px-4" />
                </TableRow>
              ))}
            {!loading && list.length === 0 && (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={creditOn ? 5 : 4} className="p-0">
                  {onlyDebt ? (
                    <EmptyState
                      artwork={<SectionEmptyArt type="credit" />}
                      icon={<HandCoins size={26} aria-hidden="true" />}
                      title="Ningún cliente debe"
                      description="Todos tus clientes están al corriente."
                      action={
                        <Button size="sm" variant="outline" onClick={() => setOnlyDebt(false)}>
                          Ver todos
                        </Button>
                      }
                    />
                  ) : searchTerm ? (
                    <EmptyState
                      icon={<SearchX size={26} aria-hidden="true" />}
                      title="No se encontraron clientes"
                      description={`Ningún cliente coincide con “${searchTerm.trim()}”. Prueba con otro nombre.`}
                      action={
                        <Button size="sm" variant="outline" onClick={() => setSearchTerm("")}>
                          Limpiar búsqueda
                        </Button>
                      }
                    />
                  ) : (
                    <EmptyState
                      icon={<Users size={26} aria-hidden="true" />}
                      title="Aún no tienes clientes"
                      description="Registra clientes para identificarlos, asignarles un nivel y guardar sus precios especiales."
                      action={
                        <Button size="sm" onClick={openCreate}>
                          <PlusCircle className="h-4 w-4" />
                          Nuevo Cliente
                        </Button>
                      }
                    />
                  )}
                </TableCell>
              </TableRow>
            )}
            {!loading &&
              list.map((c) => (
                <TableRow key={c.id} className="group h-14 hover:bg-muted/40">
                  <TableCell className="px-4 py-2">
                    <div className="flex min-w-0 items-center gap-3">
                      <InitialsAvatar id={c.id} name={c.name} />
                      <p className="truncate text-sm font-medium text-foreground">{c.name}</p>
                    </div>
                  </TableCell>
                  <TableCell className="px-4 py-2 text-sm tabular-nums text-muted-foreground">
                    {c.phone || "—"}
                  </TableCell>
                  <TableCell className="px-4 py-2">
                    {c.tier_name ? (
                      <Badge variant="soft-primary">{c.tier_name}</Badge>
                    ) : (
                      <span className="text-xs text-muted-foreground">Normal</span>
                    )}
                  </TableCell>
                  {creditOn && (
                    <TableCell className="px-4 py-2 text-right">
                      {creditStatus === "loading" ? (
                        <Skeleton className="ml-auto h-4 w-16" />
                      ) : creditStatus === "unavailable" ? (
                        <span className="text-xs text-muted-foreground">—</span>
                      ) : balanceOf(c) > 0 ? (
                        <Hint label="Ver estado de cuenta">
                          <button
                            type="button"
                            onClick={() => setAccountCustomer(c)}
                            className="cursor-pointer text-right"
                          >
                            <span className="block text-sm font-semibold tabular-nums text-destructive dark:text-red-400">
                              {fmtMoney(balanceOf(c))}
                            </span>
                            <span className="block text-[11px] text-muted-foreground">
                              {debtAge(credit.byCustomer[c.id]?.oldestDebtAt)}
                            </span>
                          </button>
                        </Hint>
                      ) : c.credit_enabled ? (
                        <Badge variant="soft-success">Al corriente</Badge>
                      ) : (
                        <span className="text-xs text-muted-foreground">—</span>
                      )}
                    </TableCell>
                  )}
                  <TableCell className="px-3 py-2">
                    {/* Acciones: aparecen al pasar el ratón (o al navegar con teclado). */}
                    <div className="flex items-center justify-end gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
                      {creditOn && (c.credit_enabled || credit.byCustomer[c.id]) && (
                        <Hint label="Estado de cuenta">
                          <Button
                            variant="ghost"
                            size="icon"
                            className="size-8"
                            onClick={() => setAccountCustomer(c)}
                            aria-label={`Cuenta de ${c.name}`}
                          >
                            <Wallet className="h-4 w-4" />
                          </Button>
                        </Hint>
                      )}
                      <Hint label="Ver QR">
                        <Button
                          variant="ghost"
                          size="icon"
                          className="size-8"
                          onClick={() => setQrCustomer(c)}
                          aria-label={`QR de ${c.name}`}
                        >
                          <QrCode className="h-4 w-4" />
                        </Button>
                      </Hint>
                      <Hint label="Editar">
                        <Button
                          variant="ghost"
                          size="icon"
                          className="size-8"
                          onClick={() => openEdit(c)}
                          aria-label={`Editar ${c.name}`}
                        >
                          <Pencil className="h-4 w-4" />
                        </Button>
                      </Hint>
                      <Hint label="Eliminar">
                        <Button
                          variant="ghost"
                          size="icon"
                          className="size-8 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                          onClick={() => setDeleteConfirm(c)}
                          aria-label={`Eliminar ${c.name}`}
                        >
                          <Trash2 className="h-4 w-4" />
                        </Button>
                      </Hint>
                    </div>
                  </TableCell>
                </TableRow>
              ))}
          </TableBody>
        </Table>
        {!loading && list.length > 0 && (
          <div className="flex items-center justify-between border-t border-border bg-muted/30 px-4 py-2.5 text-xs text-muted-foreground">
            <span className="tabular-nums">
              {list.length} {list.length === 1 ? "cliente" : "clientes"}
              {onlyDebt && " con adeudo"}
              {searchTerm && !onlyDebt && ` para “${searchTerm}”`}
            </span>
            {creditOn && onlyDebt && (
              <button
                type="button"
                onClick={() => setOnlyDebt(false)}
                className="cursor-pointer font-medium text-primary hover:underline"
              >
                Ver todos
              </button>
            )}
          </div>
        )}
          </>
        )}
      </div>

      <Sheet open={sheetOpen} onOpenChange={setSheetOpen}>
        <SheetContent
          side="right"
          className="flex w-full flex-col sm:max-w-lg"
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.repeat &&
              ["customer-name", "customer-phone", "customer-special-price"].includes(e.target.id)) {
              e.preventDefault();
              if (showPicker) return;
              if (e.target.id === "customer-special-price" && newPrice) saveException();
              else handleSave();
            }
          }}
        >
          <SheetBrandHeader
            icon={<UserPlus />}
            title={<>{editItem ? "Editar Cliente" : "Nuevo Cliente"}</>}
            description={<>{editItem
                  ? "Modifica la información del cliente"
                  : "Ingresa la información del nuevo cliente"}</>}
          />

          <div className="flex-1 overflow-auto px-6 py-4">
            <CustomerForm
              value={form}
              nameError={nameError}
              onChange={(next) => {
                setForm(next);
                if (next.name.trim()) setNameError("");
                if (saveError) setSaveError("");
              }}
            />
            {creditOn && (
            <CreditForm
              value={creditForm}
              onChange={(next) => {
                setCreditForm(next);
                if (saveError) setSaveError("");
              }}
              isAdmin={isAdmin}
              hasHistory={!!(editItem && credit.byCustomer[editItem.id])}
            />
            )}

            {editItem && (
              <div className="mt-6">
                <div className="mb-2 flex items-center justify-between">
                  <h3 className="text-sm font-bold uppercase tracking-widest text-muted-foreground">
                    Precios especiales
                  </h3>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-9"
                    onClick={() => {
                      setShowPicker(true);
                      setNewPrice(null);
                    }}
                  >
                    <PlusCircle size={14} />
                    Agregar
                  </Button>
                </div>

                {showPicker && (
                  <div className="mb-3">
                    <ProductPicker onPick={pickProduct} onClose={() => setShowPicker(false)} />
                  </div>
                )}

                {newPrice && (
                  <div className="mb-3 rounded-lg border border-primary/40 bg-primary/5 p-3">
                    <p className="mb-2 truncate text-sm font-semibold text-foreground">
                      {newPrice.product.name}
                    </p>
                    <div className="flex gap-2">
                      <Input
                        id="customer-special-price"
                        type="text"
                        inputMode="decimal"
                        value={newPrice.value}
                        onChange={(e) => {
                          const v = e.target.value;
                          if (v === "" || /^\d*\.?\d{0,2}$/.test(v))
                            setNewPrice({ ...newPrice, value: v });
                        }}
                        placeholder="0.00"
                        className="h-11 flex-1 text-base tabular-nums"
                        autoFocus
                      />
                      <Button
                        type="button"
                        className="h-11 bg-success px-4 text-white hover:bg-success/90"
                        onClick={saveException}
                      >
                        Guardar
                      </Button>
                    </div>
                  </div>
                )}

                {exceptions.length === 0 && !showPicker && !newPrice && (
                  <p className="rounded-lg border border-dashed border-border px-3 py-6 text-center text-xs text-muted-foreground">
                    Sin precios especiales
                  </p>
                )}

                <div className="flex flex-col gap-2">
                  {exceptions.map((e) => (
                    <div
                      key={e.id}
                      className="flex items-center justify-between gap-2 rounded-lg border border-border px-3 py-2.5"
                    >
                      <span className="min-w-0 truncate text-sm font-medium text-foreground">
                        {e.product_name}
                      </span>
                      <span className="flex shrink-0 items-center gap-2">
                        <span className="text-sm font-bold tabular-nums text-success">
                          {fmtMoney(e.price)}
                        </span>
                        <button
                          type="button"
                          onClick={() => removeException(e)}
                          title="Quitar excepción"
                          className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive"
                        >
                          <Trash2 size={14} />
                        </button>
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>

          {saveError && (
            <p role="alert" className="border-t bg-muted/50 px-6 pt-3 text-sm font-medium text-destructive">
              {saveError}
            </p>
          )}
          <SheetFooter className={saveError ? "border-t-0 pt-2" : undefined}>
            <Button variant="outline" onClick={() => setSheetOpen(false)}>
              Cancelar
            </Button>
            <Button onClick={handleSave} disabled={saving}>
              {saving ? "Guardando…" : editItem ? "Actualizar" : "Crear"}
            </Button>
          </SheetFooter>
        </SheetContent>
      </Sheet>

      {qrCustomer && (
        <QrDialog customer={qrCustomer} open onClose={() => setQrCustomer(null)} />
      )}

      <TiersSheet
        open={tiersOpen}
        onClose={() => setTiersOpen(false)}
        isAdmin={isAdmin}
        onChanged={() => {
          window.api.invoke("get-tiers").then(setTiers).catch(() => {});
          loadCustomers(searchTerm, true);
        }}
      />

      <CustomerCreditSheet
        customer={accountCustomer}
        open={!!accountCustomer}
        initialPanel={accountPanel}
        onClose={() => {
          setAccountCustomer(null);
          setAccountPanel(null);
        }}
        cashier={cashier}
        onChanged={loadCredit}
      />

      <ConfirmDialog
        open={!!deleteConfirm}
        onOpenChange={(v) => !v && setDeleteConfirm(null)}
        onConfirm={handleDelete}
        title="Eliminar cliente"
        description={`Se eliminará "${deleteConfirm?.name}" y sus precios especiales. Esta acción no se puede deshacer.`}
        confirmLabel="Eliminar"
      />
    </div>
    </TooltipProvider>
  );
};

export default Customers;
