import React, { useEffect, useState, useCallback, useRef } from "react";
import { useDbChanges } from "../lib/useDbChanges";
import { useRowsEntering } from "../lib/useRowsEntering";
import { useLocation, useNavigate } from "react-router-dom";
import {
  Search,
  Download,
  PlusCircle,
  Eye,
  Pencil,
  Plus,
  Minus,
  Trash2,
  TrendingUp,
  TrendingDown,
  Store,
  Warehouse,
  Package,
  TriangleAlert,
  Percent,
  ArrowUp,
  ArrowDown,
  ArrowUpDown,
  ArrowRight,
  Clock,
  ChevronDown,
  ChevronUp,
  Coins,
  History,
  MoreHorizontal,
  Scale,
  Boxes,
  Layers,
  Loader2,
  X,
  CalendarClock,
  FileText,
} from "lucide-react";
import AddProductModal from "./AddProductModal";
import { CardSkeleton } from "./Skeletons";
import CancelButton from "./CancelButton";
import {
  Button as SButton,
  Input as SInput,
  Label,
  Table as STable,
  TableBody as STableBody,
  TableCell as STableCell,
  TableHead as STableHead,
  TableHeader as STableHeader,
  TableRow as STableRow,
  Tooltip as STooltip,
  TooltipContent as STooltipContent,
  TooltipProvider as STooltipProvider,
  TooltipTrigger as STooltipTrigger,
  Avatar as SAvatar,
  AvatarImage as SAvatarImage,
  AvatarFallback as SAvatarFallback,
  EmptyState,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Checkbox,
  DropdownMenu as SDropdownMenu,
  DropdownMenuTrigger as SDropdownMenuTrigger,
  DropdownMenuContent as SDropdownMenuContent,
  DropdownMenuItem as SDropdownMenuItem,
  DropdownMenuSeparator as SDropdownMenuSeparator,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
  Kbd,
  KbdGroup,
  Skeleton,
  StockStatus,
} from "./ui";
import PaginationBar from "./PaginationBar";
import FilterCombobox from "./FilterCombobox";
import { cn } from "@/lib/utils";
import { useToast } from "./ToastProvider";
import { useCashier } from "../contexts/CashierContext";
import { mxToday, formatMXTime } from "../utils/dateUtils";
import { isContainerUnit, unitLabels } from "../utils/unitLabels";
import { getStockStatus } from "./ui/stock-status";
import { StatCard } from "./ui/stat-card";
import { Calendar } from "./ui/calendar";
import { Hint } from "./ui/hint";
import { HelpTip } from "./ui/help-tip";
import { useFeatures } from "../lib/useFeatures";
import { promoInfo } from "../utils/cartMath";

import PageHeader from "./PageHeader";
import QuoteBuilder from "./QuoteBuilder";
import { fmtMoney } from "../utils/format";

const ROW_HEIGHT = 52;
const BUFFER_ROWS = 3;
const PAGE_SIZE = 25;
const MAX_ROWS_PER_PAGE = 100;

const calcDiscountedPrice = (price, discount) =>
  price * (1 - (discount || 0) / 100);

const calcMarginPct = (p) => {
  if (!p) return null;
  const isBoxProd = isContainerUnit(p.sale_unit) && p.box_qty > 0;
  const showBox = isBoxProd && p.stock >= p.box_qty;
  const saleBase = isBoxProd ? (showBox ? p.box_price : p.price) : p.price;
  const costBase = isBoxProd
    ? showBox
      ? p.cost_price
      : p.cost_price / p.box_qty
    : p.cost_price;
  if (!costBase) return null;
  return ((saleBase - costBase) / costBase) * 100;
};

const fmtKg = (kg) => (Math.round(kg * 1000) / 1000).toFixed(3);

// Unidades en que se captura una entrada/salida de stock, de mayor a menor.
// `factor` = piezas que representa 1 unidad. Vacío si se captura directo.
const stockEntryUnits = (p) => {
  if (!isContainerUnit(p?.sale_unit) || !(p.box_qty > 0)) return [];
  const labels = unitLabels(p.sale_unit);
  const units = [
    {
      value: "box",
      label: p.sale_unit === "package" ? "Paquetes" : "Cajas",
      one: labels.singular,
      many: labels.plural,
      factor: p.box_qty,
    },
  ];
  if (p.sale_unit === "boxpack" && p.pack_qty > 0) {
    units.push({
      value: "pack",
      label: "Paquetes",
      one: "paquete",
      many: "paquetes",
      factor: p.pack_qty,
    });
  }
  units.push({ value: "pz", label: "Piezas", one: "pieza", many: "piezas", factor: 1 });
  return units;
};

const entryUnit = (p, mode) =>
  stockEntryUnits(p).find((u) => u.value === mode) || {
    value: "pz",
    label: "Piezas",
    one: "pieza",
    many: "piezas",
    factor: 1,
  };

// 123 piezas → "1 caja · 2 paquetes · 3 piezas"
const pieceBreakdown = (p, pieces) => {
  let rest = Math.max(0, Math.round(pieces));
  const parts = [];
  for (const u of stockEntryUnits(p)) {
    const n = Math.floor(rest / u.factor);
    rest -= n * u.factor;
    if (n > 0) parts.push(`${n} ${n === 1 ? u.one : u.many}`);
  }
  return parts.join(" · ") || "0 piezas";
};

// Selector Cajas / Paquetes / Piezas según cómo se vende el producto.
const StockUnitToggle = ({ product, value, onChange }) => {
  const units = stockEntryUnits(product);
  if (!units.length) return null;
  return (
    <div className="flex justify-center">
      <div className="flex h-9 w-fit items-center rounded-lg bg-sidebar p-1 text-foreground/70">
        {units.map((u) => (
          <button
            key={u.value}
            type="button"
            onClick={() => onChange(u.value)}
            className={cn(
              "rounded-lg px-4 py-1 text-sm font-medium transition-colors",
              value === u.value
                ? "bg-background text-foreground shadow"
                : "hover:text-foreground",
            )}
          >
            {u.label}
          </button>
        ))}
      </div>
    </div>
  );
};

// "Cantidad (cajas)" / "(paquetes)" / "(piezas)" / "(kg)".
const entryQtyLabel = (product, mode, question) =>
  `${question} (${
    product.sale_unit === "weight" ? "kg" : entryUnit(product, mode).many
  })`;

// "3 piezas" / "1 caja" / "1.500 kg" para el botón; vacío si no hay cantidad.
const entryQtyPhrase = (product, mode, raw) => {
  const n = parseFloat(raw);
  if (!(n > 0)) return "";
  if (product.sale_unit === "weight") return `${fmtKg(n)} kg`;
  const u = entryUnit(product, mode);
  return `${n} ${n === 1 ? u.one : u.many}`;
};

const stockUnit = (p) => {
  if (p.sale_unit === "weight") return "kg";
  if (isContainerUnit(p.sale_unit)) return unitLabels(p.sale_unit).plural;
  return "pz";
};

const stockDisplay = (p) => {
  if (isContainerUnit(p.sale_unit) && p.box_qty > 0 && p.stock >= p.box_qty)
    return `${Math.floor(p.stock / p.box_qty)} ${unitLabels(p.sale_unit).plural} (${p.stock} pz)`;
  if (p.pack_qty > 0 && p.stock >= p.pack_qty)
    return `${Math.floor(p.stock / p.pack_qty)} paquetes (${p.stock} pz)`;
  if (p.sale_unit === "weight") return `${fmtKg(p.stock)} kg`;
  return `${p.stock} pz`;
};

const fmtStock = (p, qty) => {
  if (isContainerUnit(p.sale_unit) && p.box_qty > 0 && qty >= p.box_qty)
    return `${Math.floor(qty / p.box_qty)} ${unitLabels(p.sale_unit).plural} (${qty} pz)`;
  if (p.pack_qty > 0 && qty >= p.pack_qty)
    return `${Math.floor(qty / p.pack_qty)} paquetes (${qty} pz)`;
  if (p.sale_unit === "weight") return `${fmtKg(qty)} kg`;
  return `${qty} pz`;
};

const fmtStockNumber = (p, qty) => {
  if (isContainerUnit(p.sale_unit) && p.box_qty > 0 && qty >= p.box_qty)
    return Math.floor(qty / p.box_qty);
  if (p.pack_qty > 0 && qty >= p.pack_qty)
    return Math.floor(qty / p.pack_qty);
  if (p.sale_unit === "weight") return fmtKg(qty);
  return qty;
};

const stockUnitCompact = (p) => {
  if (isContainerUnit(p.sale_unit) && p.box_qty > 0 && p.stock >= p.box_qty)
    return unitLabels(p.sale_unit).plural;
  if (p.pack_qty > 0 && p.stock >= p.pack_qty) return "paquetes";
  if (p.sale_unit === "weight") return "kg";
  return "pz";
};

const fmtDateShort = (isoDate) => {
  if (!isoDate) return "";
  const [y, m, d] = isoDate.split("-");
  return `${d}/${m}/${y}`;
};

const boxPriceDisplay = (p) =>
  isContainerUnit(p.sale_unit) && p.box_qty > 0 && p.stock >= p.box_qty
    ? p.box_price
    : p.price;

const SortHead = ({ label, k, align = "left", sortField, sortDir, onSort }) => {
  const active = sortField === k;
  const dir = sortDir;
  return (
    <STableHead
      className={cn(
        "cursor-pointer select-none whitespace-nowrap hover:text-foreground",
        active && "text-foreground",
        align === "right" && "text-right",
        align === "center" && "text-center",
      )}
      onClick={() => onSort(k)}
    >
      <span className="inline-flex items-center gap-1">
        {label}
        {active ? (
          dir === "asc" ? (
            <ArrowUp className="h-3.5 w-3.5" />
          ) : (
            <ArrowDown className="h-3.5 w-3.5" />
          )
        ) : (
          <ArrowUpDown className="h-3.5 w-3.5 opacity-30" />
        )}
      </span>
    </STableHead>
  );
};

const ProductChip = React.memo(({ icon: Icon, label, tooltip, iconOnly }) => {
  const chip = (
    <span
      className={cn(
        "inline-flex h-[20px] shrink-0 items-center justify-center gap-1 rounded-[6px] border border-transparent bg-chart-2/18 px-1.5 text-[0.66rem] font-bold text-chart-1",
        iconOnly && "w-[20px] px-0",
      )}
    >
      <Icon className="h-3 w-3 shrink-0" strokeWidth={2} />
      {!iconOnly && label}
    </span>
  );
  if (!tooltip) return chip;
  return (
    <STooltip>
      <STooltipTrigger asChild>
        <span tabIndex={-1} className="inline-flex shrink-0 cursor-default">
          {chip}
        </span>
      </STooltipTrigger>
      <STooltipContent>{tooltip}</STooltipContent>
    </STooltip>
  );
});
ProductChip.displayName = "ProductChip";

const PriceMetaIcons = React.memo(({ product }) => {
  const discount = product.discount_percent > 0;
  const prices = product.prices || [];
  const mayoreo = prices.length > 0;
  const minQty = mayoreo
    ? Math.min(...prices.map((p) => Number(p.qty) || 1))
    : 0;
  if (!discount && !mayoreo) return null;
  return (
    <span className="inline-flex items-center gap-1">
      {discount && (
        <STooltip>
          <STooltipTrigger asChild>
            <span className="inline-flex shrink-0 cursor-default items-center text-red-500 dark:text-red-400">
              <Percent className="h-3.5 w-3.5" strokeWidth={2.5} />
            </span>
          </STooltipTrigger>
          <STooltipContent>{`Descuento de ${product.discount_percent}%`}</STooltipContent>
        </STooltip>
      )}
      {mayoreo && (
        <STooltip>
          <STooltipTrigger asChild>
            <span className="inline-flex shrink-0 cursor-default items-center text-primary">
              <Coins className="h-3.5 w-3.5" strokeWidth={2.5} />
            </span>
          </STooltipTrigger>
          <STooltipContent>{`Precio por mayoreo a partir de ${minQty} pzas`}</STooltipContent>
        </STooltip>
      )}
    </span>
  );
});
PriceMetaIcons.displayName = "PriceMetaIcons";

const ProductRow = React.memo(
  ({
    product,
    dataFiltered,
    isAdmin,
    onView,
    onEdit,
    onAddStock,
    onReduceStock,
    onDelete,
  }) => {
    const stockStatus = getStockStatus(product.stock, product.min_stock);
    const promo = promoInfo(product, 1);
    const finalPrice = promo.unit;
    const hasPromo = promo.applied || product.discount_percent > 0;
    const lowStock = product.stock <= (product.min_stock || 5);
    const doubleLow = product.stock <= (product.min_stock || 5) * 2;
    const hasDayRef = (product.startOfDay || 0) > 0;
    const hasMinRef = (product.min_stock || 0) > 0;
    const progressPct = hasDayRef
      ? Math.min(Math.max((product.stock / product.startOfDay) * 100, 0), 100)
      : hasMinRef
        ? Math.min(Math.max((product.stock / product.min_stock) * 100, 0), 100)
        : 0;
    const barTip = hasDayRef
      ? `${Math.round(progressPct)}% del stock inicial (${fmtStockNumber(product, product.stock)} de ${fmtStockNumber(product, product.startOfDay)} ${stockUnitCompact(product)})`
      : hasMinRef
        ? `${Math.round(progressPct)}% de la meta mínima (${fmtStockNumber(product, product.stock)} / mín ${fmtStockNumber(product, product.min_stock)} ${stockUnitCompact(product)})`
        : "Sin referencia de stock hoy";
    return (
      <STableRow
        data-filtered={dataFiltered ? "true" : "false"}
        className={
          dataFiltered
            ? "py-0.8 hover:bg-muted/40"
            : "[&_.s-cell]:py-1.5 hover:bg-muted/40"
        }
      >
        <STableCell className="px-4 [&_.s-cell]:px-2">
          <div className="flex items-center gap-2.5 overflow-hidden">
            <SAvatar className="h-9 w-9 shrink-0 rounded-md">
              {product.image_path ? (
                <SAvatarImage
                  src={product.image_path}
                  alt={product.name}
                  className="vt-reveal object-cover"
                />
              ) : (
                <SAvatarFallback className="rounded-md bg-primary/10 text-primary">
                  <Package className="h-4 w-4" />
                </SAvatarFallback>
              )}
            </SAvatar>
            <div className="min-w-0 overflow-hidden">
              <div className="flex items-center gap-1">
                <span
                  className={`min-w-0 text-sm font-bold leading-tight text-foreground ${
                    dataFiltered ? "truncate" : "line-clamp-1"
                  }`}
                >
                  {product.name}
                </span>
                {product.sale_unit === "weight" && (
                  <ProductChip
                    icon={Scale}
                    label="kg"
                    tooltip="Se vende por peso"
                    iconOnly={dataFiltered}
                  />
                )}
                {isContainerUnit(product.sale_unit) &&
                  product.sale_unit === "boxpack" && (
                    <ProductChip
                      icon={Boxes}
                      label="Caja/Pkg"
                      tooltip="Se vende en caja y en paquete"
                      iconOnly={dataFiltered}
                    />
                  )}
                {isContainerUnit(product.sale_unit) &&
                  product.sale_unit === "box" && (
                    <ProductChip
                      icon={Boxes}
                      label={`${product.box_qty || "—"} pzas`}
                      tooltip={`Caja de ${product.box_qty || "—"} pzas`}
                      iconOnly={dataFiltered}
                    />
                  )}
                {isContainerUnit(product.sale_unit) &&
                  product.sale_unit === "package" && (
                    <ProductChip
                      icon={Package}
                      label={`${product.box_qty || "—"} pzas`}
                      tooltip={`Paquete de ${product.box_qty || "—"} pzas`}
                      iconOnly={dataFiltered}
                    />
                  )}
              </div>
              {(product.brand || product.barcode) && (
                <div className="flex min-w-0 items-center gap-1.5 text-xs leading-tight text-muted-foreground">
                  {product.brand && <span className="min-w-0 truncate">{product.brand}</span>}
                  {product.brand && product.barcode && <span aria-hidden="true">·</span>}
                  {product.barcode && (
                    <span className="min-w-0 truncate tabular-nums" title={String(product.barcode)}>
                      {product.barcode}
                    </span>
                  )}
                </div>
              )}
            </div>
          </div>
        </STableCell>
        <STableCell className="whitespace-nowrap px-4 text-right tabular-nums">
          {hasPromo && (
            <span className="block text-xs leading-tight text-muted-foreground line-through">
              {fmtMoney(product.price)}
            </span>
          )}
          <span className="inline-flex items-center justify-end gap-1.5">
            <PriceMetaIcons product={product} />
            <span className={cn("text-base font-bold leading-tight", hasPromo ? "text-red-600 dark:text-red-400" : "text-foreground")}>
              {fmtMoney(hasPromo ? finalPrice : boxPriceDisplay(product))}
            </span>
          </span>
        </STableCell>
        <STableCell className="min-w-[150px] px-4 text-center">
          <STooltip>
            <STooltipTrigger asChild>
              <div className="mx-auto mt-1 w-[50%]">
                <div className="mb-0.5 text-center text-sm font-medium tabular-nums text-foreground">
                  {fmtStockNumber(product, product.stock)}
                </div>
                <div className={cn("h-2 w-full overflow-hidden rounded-full bg-muted-foreground/40", Number(product.stock) <= 0 && "invisible")}>
                  <div
                    className={cn(
                      "h-full rounded-full transition-all",
                      lowStock
                        ? "bg-red-500"
                        : doubleLow
                          ? "bg-amber-500"
                          : "bg-primary",
                    )}
                    style={{ width: `${progressPct}%` }}
                  />
                </div>
              </div>
            </STooltipTrigger>
            <STooltipContent className="text-sm">{barTip}</STooltipContent>
          </STooltip>
          {(product.todayIn > 0 || product.todaySold > 0) && (
            <div className="mt-1 flex justify-center gap-1.5">
              {product.todayIn > 0 && (
                <span className="text-[0.65rem] font-bold tabular-nums text-emerald-500">
                  +{product.todayIn} hoy
                </span>
              )}
              {product.todaySold > 0 && (
                <span className="text-[0.65rem] font-bold tabular-nums text-red-500">
                  -{product.todaySold} ventas
                </span>
              )}
            </div>
          )}
        </STableCell>
        <STableCell className="px-4 text-center">
          <StockStatus label={stockStatus.label} tone={stockStatus.tone} />
        </STableCell>
        <STableCell className="px-4 text-center">
          <div className="inline-flex items-center gap-0.5">
            <STooltip>
              <STooltipTrigger asChild>
                <SButton
                  variant="ghost"
                  size="icon"
                  className="h-8 w-8"
                  onClick={() => onView(product)}
                >
                  <Eye className="h-4 w-4" />
                </SButton>
              </STooltipTrigger>
              <STooltipContent>Ver Detalles</STooltipContent>
            </STooltip>
            <STooltip>
              <STooltipTrigger asChild>
                <SButton
                  variant="ghost"
                  size="icon"
                  className="h-8 w-8"
                  onClick={() => onEdit(product)}
                >
                  <Pencil className="h-4 w-4" />
                </SButton>
              </STooltipTrigger>
              <STooltipContent>Editar</STooltipContent>
            </STooltip>
            <STooltip>
              <STooltipTrigger asChild>
                <SButton
                  variant="ghost"
                  size="icon"
                  className="h-8 w-8"
                  onClick={() => onAddStock(product)}
                >
                  <Plus className="h-4 w-4" />
                </SButton>
              </STooltipTrigger>
              <STooltipContent>Llegó mercancía</STooltipContent>
            </STooltip>
            <SDropdownMenu>
              <SDropdownMenuTrigger asChild>
                <SButton variant="ghost" size="icon" className="h-8 w-8">
                  <MoreHorizontal className="h-4 w-4" />
                </SButton>
              </SDropdownMenuTrigger>
              <SDropdownMenuContent align="end">
                <SDropdownMenuItem
                  disabled={!isAdmin}
                  onClick={() => onReduceStock(product)}
                >
                  <Minus className="mr-2 h-4 w-4" />
                  Sacar mercancía
                </SDropdownMenuItem>
                <SDropdownMenuSeparator />
                <SDropdownMenuItem
                  className="text-destructive focus:text-destructive"
                  onClick={() => onDelete(product)}
                >
                  <Trash2 className="mr-2 h-4 w-4" />
                  Eliminar
                </SDropdownMenuItem>
              </SDropdownMenuContent>
            </SDropdownMenu>
          </div>
        </STableCell>
      </STableRow>
    );
  },
);
ProductRow.displayName = "ProductRow";

// Las tarjetas son filtros rápidos: "Stock bajo" y "En rebaja" filtran la
// tabla (clic de nuevo para quitarlo); "Total productos" quita el filtro.
const InventoryStatsCards = React.memo(function InventoryStatsCards({
  stats,
  stockFilter,
  onStockFilter,
}) {
  const toggle = (key) => onStockFilter(stockFilter === key ? "" : key);
  return (
      <div className="mb-0 grid grid-cols-1 gap-3 bg-muted/20 p-3 sm:grid-cols-2 sm:p-4 lg:grid-cols-3">
      <StatCard
        prominent
        size="sm"
        icon={<Package />}
        tone="primary"
        label="Total productos"
        value={stats.totalCount}
        onClick={() => onStockFilter("")}
        hint="Ver todos los productos"
      />
      <StatCard
        prominent
        size="sm"
        icon={<TriangleAlert />}
        tone="destructive"
        label="Stock bajo"
        value={stats.lowStockCount}
        onClick={() => toggle("low")}
        active={stockFilter === "low"}
        hint={stockFilter === "low" ? "Quitar filtro" : "Ver productos con stock bajo"}
      />
      <StatCard
        prominent
        size="sm"
        icon={<Percent />}
        tone="warning"
        label="En rebaja"
        value={stats.discountedCount}
        onClick={() => toggle("discounted")}
        active={stockFilter === "discounted"}
        hint={stockFilter === "discounted" ? "Quitar filtro" : "Ver productos en rebaja"}
      />
    </div>
  );
});

const STOCK_FILTER_LABELS = { low: "Stock bajo", discounted: "En rebaja" };

// Compara en centavos para incluir diferencias de hasta un peso por redondeo.
function findSimilarWithdrawal(expenses, amount) {
  const target = Math.round(amount * 100);
  let match = null;
  let bestDifference = 101;
  for (const expense of expenses) {
    if (expense.kind === "in" || expense.product_id != null || expense.status === "cancelado") continue;
    const difference = Math.abs(Math.round(Number(expense.amount) * 100) - target);
    if (difference < bestDifference) {
      match = expense;
      bestDifference = difference;
    }
  }
  return match;
}

const Inventory = () => {
  const notify = useToast();
  const { cashier } = useCashier();
  const isAdmin = cashier?.role === "admin";
  const [products, setProducts] = useState([]);
  const [total, setTotal] = useState(0);
  // Las tarjetas esperan a sus propios números: llegan en otra consulta.
  const [statsReady, setStatsReady] = useState(false);
  const [stats, setStats] = useState({
    totalCount: 0,
    totalValue: 0,
    lowStockCount: 0,
    discountedCount: 0,
  });
  const [loading, setLoading] = useState(true);
  const rowsClass = useRowsEntering(loading);
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [quoteOpen, setQuoteOpen] = useState(false);
  const [searchTerm, setSearchTerm] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [page, setPage] = useState(0);
  const [rowsPerPage, setRowsPerPage] = useState(10);
  const [scrollState, setScrollState] = useState({ top: 0, height: 600 });
  const tableScrollRef = useRef(null);
  const rafRef = useRef(0);
  const [selectedProduct, setSelectedProduct] = useState(null);
  const [viewDetailsOpen, setViewDetailsOpen] = useState(false);
  const [daySummary, setDaySummary] = useState(null);
  const [showAdds, setShowAdds] = useState(false);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [addingStock, setAddingStock] = useState(false);
  const [removingStock, setRemovingStock] = useState(false);
  const [editModalOpen, setEditModalOpen] = useState(false);
  // Sección a enfocar al abrir la edición ("discount" | "promo"), p. ej.
  // desde el aviso de stock sin movimiento.
  const [editFocus, setEditFocus] = useState(null);
  const location = useLocation();
  const navigate = useNavigate();
  const [stockModalOpen, setStockModalOpen] = useState(false);
  const [stockQuantity, setStockQuantity] = useState("");
  const [stockQtyError, setStockQtyError] = useState("");
  const [confirmedStockQuantity, setConfirmedStockQuantity] = useState(false);
  const [stockCost, setStockCost] = useState("");
  // Configuración → Funciones: sin caducidades no se muestra el campo.
  const { expiry: expiryOn, stockCashPayment } = useFeatures();
  // Caducidad opcional del lote que entra ("YYYY-MM-DD" o "").
  const [stockExpiry, setStockExpiry] = useState("");
  const [stockExpiryOpen, setStockExpiryOpen] = useState(false);
  const [stockPaymentConfirm, setStockPaymentConfirm] = useState(null);
  const [costConfirmOpen, setCostConfirmOpen] = useState(false);
  const [stockCostConfirm, setStockCostConfirm] = useState(null);
  const [stockUnitMode, setStockUnitMode] = useState("box");
  const [reduceModalOpen, setReduceModalOpen] = useState(false);
  const [reduceQty, setReduceQty] = useState("");
  const [reduceQtyError, setReduceQtyError] = useState("");
  const [reduceNote, setReduceNote] = useState("");
  const [reduceUnitMode, setReduceUnitMode] = useState("box");
  const [categories, setCategories] = useState([]);
  const [suppliers, setSuppliers] = useState([]);
  const [selectedCategory, setSelectedCategory] = useState("");
  const [selectedSupplier, setSelectedSupplier] = useState("");
  // Filtro rápido de las tarjetas: "" | "low" | "discounted".
  const [stockFilter, setStockFilter] = useState("");
  const [sortField, setSortField] = useState("name");
  const [sortDir, setSortDir] = useState("asc");
  const isFiltered =
    Boolean(debouncedSearch) ||
    Boolean(selectedCategory) ||
    Boolean(selectedSupplier) ||
    Boolean(stockFilter);
  const pageSize = isFiltered ? PAGE_SIZE : Math.min(rowsPerPage, MAX_ROWS_PER_PAGE);
  const scanBufferRef = useRef("");
  const scanTimeoutRef = useRef(null);
  const [initialBarcode, setInitialBarcode] = useState("");

  // `silent` → refresco en vivo (db-changed) sin skeleton: mismos filtros,
  // orden y página (regla 1).
  const fetchProducts = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    // Proveedores aparte: en una caja `get-suppliers` viaja al Host (no se
    // replica) y meterlo aquí hacía esperar a la red la lista local en cada
    // búsqueda o cambio de página.
    const [result, cats] = await Promise.all([
      window.api.invoke("get-products", {
        search: debouncedSearch || undefined,
        category_id: selectedCategory || undefined,
        supplier_id: selectedSupplier || undefined,
        stock_filter: stockFilter || undefined,
        sortField,
        sortDir,
        page,
        rowsPerPage: pageSize,
      }),
      window.api.invoke("get-categories"),
    ]);
    setProducts(result?.products || []);
    setTotal(result?.total || 0);
    setCategories(cats || []);
    if (!silent) setLoading(false);
  }, [
    debouncedSearch,
    selectedCategory,
    selectedSupplier,
    stockFilter,
    sortField,
    sortDir,
    page,
    rowsPerPage,
  ]);

  const fetchStats = useCallback(async () => {
    const result = await window.api.invoke("get-products", {
      category_id: selectedCategory || undefined,
      supplier_id: selectedSupplier || undefined,
      page: 0,
      rowsPerPage: 1,
    });
    setStats(
      result?.stats || {
        totalCount: 0,
        totalValue: 0,
        lowStockCount: 0,
        discountedCount: 0,
      },
    );
    setStatsReady(true);
  }, [selectedCategory, selectedSupplier]);

  useEffect(() => {
    fetchProducts();
  }, [fetchProducts]);

  useEffect(() => {
    fetchStats();
  }, [fetchStats]);

  const fetchSuppliers = useCallback(async () => {
    try {
      const sups = await window.api.invoke("get-suppliers");
      if (Array.isArray(sups)) setSuppliers(sups);
    } catch (e) {
      // Sin Host se queda la lista anterior: el filtro no bloquea la tabla.
    }
  }, []);

  useEffect(() => {
    fetchSuppliers();
  }, [fetchSuppliers]);

  // In vivo: productos, precios y categorías; se re-consulta con los mismos
  // filtros/orden/página y sin tocar modales ni formularios abiertos.
  // (`suppliers` hoy no genera change_log — no se replica —; queda declarado
  // por semántica: un cambio de productos refresca también su dropdown).
  useDbChanges(
    () => {
      fetchProducts(true);
      fetchStats();
      fetchSuppliers();
    },
    ["products", "product_prices", "categories", "suppliers", "settings"],
  );

  useEffect(() => {
    if (viewDetailsOpen && selectedProduct) {
      setDaySummary(null);
      setShowAdds(false);
      window.api
        .invoke("get-product-day-summary", { productId: selectedProduct.id })
        .then(setDaySummary)
        .catch(() => setDaySummary(null));
    }
  }, [viewDetailsOpen, selectedProduct]);

  useEffect(() => {
    const handler = () => setIsModalOpen(true);
    window.addEventListener("ctrl-n", handler);
    return () => window.removeEventListener("ctrl-n", handler);
  }, []);

  useEffect(() => {
    const handleKeyDown = (e) => {
      if (e.ctrlKey || e.altKey || e.metaKey) return;
      if (document.activeElement?.tagName === "INPUT") return;

      if (e.key === "Enter") {
        const code = scanBufferRef.current;
        scanBufferRef.current = "";
        if (scanTimeoutRef.current) clearTimeout(scanTimeoutRef.current);
        if (code.length >= 3) {
          (async () => {
            const result = await window.api.invoke(
              "get-product-by-barcode",
              code,
            );
            if (result.success && result.product) {
              setSelectedProduct(result.product);
              setStockQuantity("");
              setStockCost("");
              setStockUnitMode("box");
              setStockModalOpen(true);
            } else {
              setInitialBarcode(code);
              setIsModalOpen(true);
            }
          })();
        }
        return;
      }

      if (e.key.length === 1) {
        scanBufferRef.current += e.key;
        if (scanTimeoutRef.current) clearTimeout(scanTimeoutRef.current);
        scanTimeoutRef.current = setTimeout(() => {
          scanBufferRef.current = "";
        }, 100);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      if (scanTimeoutRef.current) clearTimeout(scanTimeoutRef.current);
    };
  }, []);

  useEffect(() => {
    setPage(0);
    setScrollState({ top: 0, height: 600 });
    if (tableScrollRef.current) tableScrollRef.current.scrollTop = 0;
  }, [searchTerm, selectedCategory, selectedSupplier, stockFilter]);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(searchTerm), 150);
    return () => clearTimeout(t);
  }, [searchTerm]);

  useEffect(() => {
    return () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
    };
  }, []);

  const handleScroll = useCallback(
    (e) => {
      const el = e.currentTarget;
      const top = el.scrollTop;
      const height = el.clientHeight;
      const scrollHeight = el.scrollHeight;

      if (rafRef.current) return;
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = 0;
        setScrollState({ top, height });

        if (isFiltered && !loading && page + 1 < Math.ceil(total / pageSize)) {
          if (top + height >= scrollHeight - 80) {
            setPage((p) => p + 1);
          }
        }
      });
    },
    [isFiltered, loading, page, total, pageSize],
  );

  // "Stock bajo" ordena por existencia (los más urgentes primero); al salir
  // de ese filtro se vuelve al orden por nombre.
  const handleStockFilter = useCallback(
    (key) => {
      if (key === "low") {
        setSortField("stock");
        setSortDir("asc");
      } else if (stockFilter === "low") {
        setSortField("name");
        setSortDir("asc");
      }
      setStockFilter(key);
    },
    [stockFilter],
  );

  const handleSort = (field) => {
    if (sortField === field) setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    else {
      setSortField(field);
      setSortDir("asc");
    }
    if (isFiltered) {
      setPage(0);
      setScrollState({ top: 0, height: 600 });
      if (tableScrollRef.current) tableScrollRef.current.scrollTop = 0;
    }
  };

  // El aviso de guardado lo da AddProductModal (con nombre y si fue alta o
  // edición), en todas las pantallas que lo abren.
  const handleProductAdded = () => {
    fetchProducts();
  };

  const handleViewDetails = useCallback((product) => {
    setSelectedProduct(product);
    setViewDetailsOpen(true);
  }, []);
  const handleEditProduct = useCallback((product) => {
    setEditFocus(null);
    setSelectedProduct(product);
    setEditModalOpen(true);
  }, []);

  // Llegada desde un aviso: navigate("/inventory", { state: { editProductId,
  // focus } }) abre ese producto en edición. El state se limpia para que
  // volver atrás no lo reabra.
  // También desde la paleta (Ctrl+K): { newProduct } abre "Nuevo producto" y
  // { addStockProductId } abre "Agregar stock" de ese producto.
  useEffect(() => {
    const st = location.state || {};
    if (st.newProduct) {
      navigate(location.pathname, { replace: true, state: null });
      setIsModalOpen(true);
      return;
    }
    const id = st.editProductId || st.addStockProductId;
    if (!id) return;
    const focus = st.focus || null;
    const forStock = !!st.addStockProductId;
    navigate(location.pathname, { replace: true, state: null });
    window.api
      .invoke("get-products", { product_id: id, page: 0, rowsPerPage: 1 })
      .then((res) => {
        const product = res?.products?.[0];
        if (!product) {
          notify("Ese producto ya no existe o está inactivo.", "error");
          return;
        }
        if (forStock) {
          handleAddStock(product);
          return;
        }
        setSelectedProduct(product);
        setEditFocus(focus);
        setEditModalOpen(true);
      })
      .catch(() => {});
    // handleAddStock se declara más abajo; se usa al resolver, no al render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.state, location.pathname, navigate, notify]);
  const handleDeleteProduct = useCallback((product) => {
    setSelectedProduct(product);
    setDeleteConfirmOpen(true);
  }, []);
  const handleAddStock = useCallback((product) => {
    setSelectedProduct(product);
    setStockQuantity("");
    setStockQtyError("");
    setConfirmedStockQuantity(false);
    setStockCost("");
    setStockExpiry("");
    setStockPaymentConfirm(null);
    setStockUnitMode("box");
    setStockModalOpen(true);
  }, []);
  const handleReduceStock = useCallback((product) => {
    setSelectedProduct(product);
    setReduceQty("");
    setReduceQtyError("");
    setReduceNote("");
    setReduceUnitMode("box");
    setReduceModalOpen(true);
  }, []);

  const confirmDelete = async () => {
    if (selectedProduct) {
      setDeleting(true);
      try {
        const result = await window.api.invoke(
          "delete-product",
          selectedProduct.id,
        );
        if (!result?.success) {
          notify(result?.error || "No se pudo eliminar el producto", "error");
        } else {
          notify("Producto eliminado correctamente.", "success");
        }
        fetchProducts();
        setDeleteConfirmOpen(false);
        setSelectedProduct(null);
      } finally {
        setDeleting(false);
      }
    }
  };

  const doAddStock = async (updateCostPrice, registerExpense = false) => {
    if (!selectedProduct || stockQuantity <= 0) return;
    if (
      selectedProduct.sale_unit !== "weight" &&
      !/^\d+$/.test(String(stockQuantity).trim())
    ) {
      setStockQtyError("Cantidad no válida. Escribe un número entero.");
      return;
    }
    setStockQtyError("");
    const actualQty =
      isContainerUnit(selectedProduct.sale_unit) && selectedProduct.box_qty > 0
        ? stockQuantity *
          entryUnit(selectedProduct, stockUnitMode).factor
        : stockQuantity;
    if (stockQuantityWarning && !confirmedStockQuantity) {
      setStockQtyError("Confirma la cantidad antes de guardar.");
      return;
    }
    const costNum = parseFloat(stockCost) || 0;
    setAddingStock(true);
    try {
      const result = await window.api.invoke("add-stock", {
        productId: selectedProduct.id,
        quantity: actualQty,
        enteredQuantity: stockQuantity,
        confirmedStockQuantity,
        cost: costNum,
        cashierId: cashier?.id,
        registerExpense: stockCashPayment && registerExpense,
        updateCostPrice,
        expiryDate: (expiryOn && stockExpiry) || undefined,
      });
      if (result.success) {
        setStockModalOpen(false);
        setSelectedProduct(null);
        fetchProducts();
        if (result.expenseRecorded) {
          notify("Mercancía sumada y gasto registrado.", "success");
          window.api.invoke("open-cash-drawer")
            .then((drawer) => {
              if (!drawer?.success) {
                notify(drawer?.error || "El pago quedó registrado. No se pudo abrir el cajón.", "error");
              }
            })
            .catch(() => notify("El pago quedó registrado. No se pudo abrir el cajón.", "error"));
        } else if (registerExpense && result.queued) {
          notify("Mercancía sumada. El gasto se verifica al sincronizar.", "info");
        } else {
          notify("Mercancía sumada. La caja no cambió.", "info");
        }
      } else {
        notify(result.error, "error");
      }
    } finally {
      setAddingStock(false);
    }
  };

  const confirmAddStock = async (registerExpense = false, paymentConfirmed = false) => {
    if (!selectedProduct || stockQuantity <= 0) return;
    if (stockQuantityWarning && !confirmedStockQuantity) {
      setStockQtyError("Confirma la cantidad antes de continuar.");
      return;
    }
    if (
      selectedProduct.sale_unit !== "weight" &&
      !/^\d+$/.test(String(stockQuantity).trim())
    ) {
      setStockQtyError("Cantidad no válida. Escribe un número entero.");
      return;
    }
    setStockQtyError("");
    const isBox =
      isContainerUnit(selectedProduct.sale_unit) &&
      selectedProduct.box_qty > 0;
    const costNum = parseFloat(stockCost) || 0;
    // cost_price está en la unidad del producto (por caja/paquete si es
    // contenedor): se compara y se recalcula sobre las piezas reales, sin
    // importar si la cantidad se capturó en cajas, paquetes o piezas.
    const pieces = addPiezas;
    const piecesPerCost = isBox ? selectedProduct.box_qty : 1;
    if (registerExpense && !stockCashPayment) return;
    if (registerExpense && !paymentConfirmed) {
      const total = costNum > 0 ? costNum : ((selectedProduct.cost_price || 0) / piecesPerCost) * pieces;
      const base = Math.floor(total);
      const cents = Math.round((total - base) * 100);
      const amount = base + (cents <= 29 ? 0 : cents <= 79 ? 0.5 : 1);
      if (!(amount > 0)) {
        notify("Captura un costo que permita registrar una salida de caja.", "error");
        return;
      }
      const pending = { amount, checking: true };
      setStockPaymentConfirm(pending);
      let checkFailed = false;
      let withdrawal = null;
      try {
        const result = await window.api.invoke("get-cash-register-expenses", {
          cashierId: cashier?.id,
          role: "cashier",
        });
        checkFailed = !result?.success;
        if (!checkFailed) {
          withdrawal = findSimilarWithdrawal(result.expenses, amount);
        }
      } catch {
        checkFailed = true;
      }
      setStockPaymentConfirm((current) =>
        current === pending ? { amount, checking: false, checkFailed, withdrawal } : current,
      );
      return;
    }
    if (costNum > 0 && pieces > 0) {
      const expected =
        ((selectedProduct.cost_price || 0) / piecesPerCost) * pieces;
      const diff = costNum - expected;
      if (Math.abs(diff) >= 1) {
        setStockCostConfirm({
          oldCost: selectedProduct.cost_price || 0,
          newCost:
            Math.round(
              ((costNum / pieces) * piecesPerCost + Number.EPSILON) * 100,
            ) / 100,
          direction: diff > 0 ? "subio" : "bajo",
          isBox,
          saleUnit: selectedProduct.sale_unit,
          registerExpense,
        });
        setCostConfirmOpen(true);
        return;
      }
    }
    await doAddStock(null, registerExpense);
  };

  const handleCostConfirmYes = async () => {
    const confirm = stockCostConfirm;
    setCostConfirmOpen(false);
    setStockCostConfirm(null);
    await doAddStock(confirm?.newCost ?? null, confirm?.registerExpense);
  };

  const handleCostConfirmNo = async () => {
    setCostConfirmOpen(false);
    setStockCostConfirm(null);
    await doAddStock(null, stockCostConfirm?.registerExpense);
  };

  const confirmRemoveStock = async () => {
    if (!selectedProduct || reduceQty <= 0) return;
    if (
      selectedProduct.sale_unit !== "weight" &&
      !/^\d+$/.test(String(reduceQty).trim())
    ) {
      setReduceQtyError("Cantidad no válida. Escribe un número entero.");
      return;
    }
    setReduceQtyError("");
    const actualQty =
      isContainerUnit(selectedProduct.sale_unit) && selectedProduct.box_qty > 0
        ? (parseFloat(reduceQty) || 0) *
          entryUnit(selectedProduct, reduceUnitMode).factor
        : parseFloat(reduceQty) || 0;
    setRemovingStock(true);
    try {
      const result = await window.api.invoke("remove-stock", {
        productId: selectedProduct.id,
        quantity: actualQty,
        notes: reduceNote.trim() || "Salida de stock",
        role: cashier?.role,
        cashierId: cashier?.id,
      });
      if (result.success) {
        setReduceModalOpen(false);
        setSelectedProduct(null);
        fetchProducts();
      } else {
        notify(result.error, "error");
      }
    } finally {
      setRemovingStock(false);
    }
  };

  const reducePiezas =
    isContainerUnit(selectedProduct?.sale_unit) && selectedProduct?.box_qty > 0
      ? (parseFloat(reduceQty) || 0) *
        entryUnit(selectedProduct, reduceUnitMode).factor
      : parseFloat(reduceQty) || 0;

  const addPiezas =
    isContainerUnit(selectedProduct?.sale_unit) && selectedProduct?.box_qty > 0
      ? (parseFloat(stockQuantity) || 0) *
        entryUnit(selectedProduct, stockUnitMode).factor
      : parseFloat(stockQuantity) || 0;
  const stockBarcode = String(selectedProduct?.barcode ?? "").trim();
  const stockQuantityWarning = addPiezas >= 1_000_000 ||
    (/^\d{6,}$/.test(stockBarcode) && /^\d+$/.test(stockQuantity) && stockQuantity.endsWith(stockBarcode));

  const exportInventoryCSV = async () => {
    const result = await window.api.invoke("get-all-products");
    const allProducts = result.products || [];
    const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const header =
      "ID,Nombre,Marca,Categoría,Proveedor,Precio,Rebaja %,Precio Final,Stock,Unidad,Stock Mínimo,Código de Barras\n";
    const rows = allProducts
      .map((p) => {
        const finalPrice = calcDiscountedPrice(p.price, p.discount_percent);
        return [
          p.id,
          esc(p.name),
          esc(p.brand),
          esc(p.category_name),
          esc(p.supplier_name),
          Number(p.price || 0).toFixed(2),
          Number(p.discount_percent || 0),
          finalPrice.toFixed(2),
          p.sale_unit === "weight" ? fmtKg(p.stock) : p.stock,
          stockUnit(p),
          p.min_stock || 5,
          esc(p.barcode),
        ].join(",");
      })
      .join("\n");
    const blob = new Blob(["\uFEFF" + header + rows], {
      type: "text/csv;charset=utf-8;",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `inventario-completo-${mxToday()}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const startIndex = Math.max(
    0,
    Math.floor(scrollState.top / ROW_HEIGHT) - BUFFER_ROWS,
  );
  const visibleRows =
    Math.ceil(scrollState.height / ROW_HEIGHT) + BUFFER_ROWS * 2;
  const endIndex = Math.min(products.length, startIndex + visibleRows);

  return (
    <div className="p-1">
      <div className="overflow-hidden rounded-2xl border border-border/65 bg-card shadow-sm">
      <PageHeader
        className="mb-0 w-full border-0 p-3 sm:px-5 sm:py-4 sm:justify-end"
        actionsClassName="w-full justify-end"
        actions={
          <div className="flex w-full flex-wrap items-center justify-end gap-2">
            <HelpTip label="Catálogo con precios, existencias y márgenes" />
            <SButton
              variant="outline"
              className="shrink-0"
              onClick={exportInventoryCSV}
            >
              <Download className="h-4 w-4" />
              Exportar
            </SButton>
            <SButton variant="outline" className="shrink-0" onClick={() => setQuoteOpen(true)}>
              <FileText className="h-4 w-4" />
              Cotizar
            </SButton>
            <SButton className="shrink-0" onClick={() => setIsModalOpen(true)}>
              <PlusCircle className="h-4 w-4" />
              Nuevo Producto
              <KbdGroup className="ml-1">
                <Kbd className="h-[18px] rounded-[6px] border border-slate-200/60 bg-slate-300/35 px-1.5 font-sans text-[12px] font-bold leading-none text-slate-50 shadow-[0_1px_0_rgba(0,0,0,0.2)]">
                  Ctrl
                </Kbd>
                <Kbd className="h-[18px] rounded-[6px] border border-slate-200/60 bg-slate-300/35 px-1.5 font-sans text-[12px] font-bold leading-none text-slate-50 shadow-[0_1px_0_rgba(0,0,0,0.2)]">
                  N
                </Kbd>
              </KbdGroup>
            </SButton>
          </div>
        }
      />

      {!statsReady ? (
        <CardSkeleton count={3} />
      ) : (
        <InventoryStatsCards
          stats={stats}
          stockFilter={stockFilter}
          onStockFilter={handleStockFilter}
        />
      )}

      <div className="mb-0 border-b border-border/65 bg-muted/10 p-3 sm:p-4">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-[minmax(0,2fr)_repeat(2,minmax(0,1fr))]">
          <div className="space-y-1.5">
            <Label htmlFor="inv-search">Buscar productos</Label>
            <div className="relative">
              <Search
                size={16}
                className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground"
                aria-hidden="true"
              />
              <SInput
                id="inv-search"
                type="search"
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") setDebouncedSearch(searchTerm);
                }}
                placeholder="Nombre, marca o código"
                className="pl-9"
              />
            </div>
          </div>
          <FilterCombobox
            label="Categoría"
            value={selectedCategory}
            options={categories}
            emptyValue="Todas las categorías"
            onChange={setSelectedCategory}
          />
          <FilterCombobox
            label="Proveedor"
            value={selectedSupplier}
            options={suppliers}
            emptyValue="Todos los proveedores"
            onChange={setSelectedSupplier}
          />
        </div>
      </div>

      {stockFilter && (
        <div className="mb-3 flex items-center gap-2 text-sm">
          <span className="text-muted-foreground">Mostrando:</span>
          <span
            className={cn(
              "inline-flex items-center gap-1.5 rounded-full border py-0.5 pl-3 pr-1 font-medium",
              stockFilter === "low"
                ? "border-destructive/30 bg-destructive/10 text-destructive"
                : "border-warning/40 bg-warning/10 text-amber-700 dark:text-warning",
            )}
          >
            {STOCK_FILTER_LABELS[stockFilter]}
            <span className="tabular-nums opacity-80">
              · {total} {total === 1 ? "producto" : "productos"}
            </span>
            <Hint label="Quitar filtro">
            <button
              type="button"
              onClick={() => handleStockFilter("")}
              aria-label="Quitar filtro"
              className="ml-0.5 inline-flex size-6 cursor-pointer items-center justify-center rounded-full transition-colors hover:bg-foreground/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <X className="size-3.5" />
            </button>
            </Hint>
          </span>
        </div>
      )}

      <STooltipProvider delayDuration={200}>
        <div className="flex h-full w-full flex-col">
          <div
            ref={tableScrollRef}
            onScroll={handleScroll}
            className="min-h-0 w-full flex-1 overflow-y-auto rounded-none border-0 bg-card shadow-none"
          >
            <STable containerClassName="overflow-visible">
              <STableHeader>
                <STableRow className="hover:bg-transparent">
                  <SortHead label="Producto" k="name" sortField={sortField} sortDir={sortDir} onSort={handleSort} />
                  <SortHead label="Precio" k="price" align="right" sortField={sortField} sortDir={sortDir} onSort={handleSort} />
                  <SortHead label="Stock" k="stock" align="center" sortField={sortField} sortDir={sortDir} onSort={handleSort} />
                  <STableHead className="text-center">
                    Estado
                  </STableHead>
                  <STableHead className="text-center">
                    Acciones
                  </STableHead>
                </STableRow>
              </STableHeader>
              <STableBody key={loading ? "cargando" : "lista"} className={rowsClass}>
                {loading ? (
                  Array.from({ length: Math.min(pageSize, 10) }).map((_, i) => (
                    <STableRow key={i}>
                      <STableCell className="px-4">
                        <div className="flex items-center gap-2.5">
                          <SAvatar className="h-9 w-9 shrink-0 rounded-md">
                            <Skeleton className="h-full w-full rounded-md" />
                          </SAvatar>
                          <div className="space-y-1 min-w-0">
                            <Skeleton className="h-4 w-48 max-w-full" />
                            <Skeleton className="h-3 w-32" />
                          </div>
                        </div>
                      </STableCell>
                      <STableCell className="px-4 text-right">
                        <Skeleton className="ml-auto h-4 w-24" />
                      </STableCell>
                      <STableCell className="px-4 text-center">
                        <Skeleton className="h-2 w-16 mx-auto" />
                        <Skeleton className="h-2 w-10 mx-auto mt-1" />
                      </STableCell>
                      <STableCell className="px-4 text-center">
                        <Skeleton className="h-5 w-16 mx-auto" />
                      </STableCell>
                      <STableCell className="px-4 text-center">
                        <Skeleton className="h-8 w-8 mx-auto" />
                      </STableCell>
                    </STableRow>
                  ))
                ) : products.length === 0 ? (
                  <STableRow className="hover:bg-transparent">
                    <STableCell colSpan={5} className="h-full py-12 text-center">
                      <EmptyState
                        className="h-full"
                        icon={
                          <Store size={32} className="opacity-40" />
                        }
                        title="No hay productos registrados"
                        description="Agrega tu primer producto para empezar a vender."
                        action={
                          <SButton size="sm" onClick={() => setIsModalOpen(true)}>
                            <PlusCircle className="h-4 w-4" />
                            Nuevo producto
                          </SButton>
                        }
                      />
                    </STableCell>
                  </STableRow>
                ) : (
                  <>
                    {startIndex > 0 && (
                      <STableRow className="h-[52px]">
                        <STableCell
                          colSpan={5}
                          className="border-b-0 py-0"
                          style={{ height: startIndex * ROW_HEIGHT }}
                        />
                      </STableRow>
                    )}
                    {products.slice(startIndex, endIndex).map((product) => (
                      <ProductRow
                        key={product.id}
                        product={product}
                        dataFiltered={isFiltered}
                        isAdmin={isAdmin}
                        onView={handleViewDetails}
                        onEdit={handleEditProduct}
                        onAddStock={handleAddStock}
                        onReduceStock={handleReduceStock}
                        onDelete={handleDeleteProduct}
                      />
                    ))}
                    {endIndex < products.length && (
                      <STableRow style={{ height: (products.length - endIndex) * ROW_HEIGHT }}>
                        <STableCell colSpan={5} className="border-b-0 py-0" />
                      </STableRow>
                    )}
                  </>
                )}
              </STableBody>
            </STable>
          </div>
        </div>
      </STooltipProvider>
      </div>

      {!loading && total > pageSize && (
        <PaginationBar
          pageStart={page * pageSize}
          pageSize={pageSize}
          totalItems={total}
          page={page}
          totalPages={Math.ceil(total / pageSize)}
          setPage={setPage}
        />
      )}

      <AddProductModal
        open={isModalOpen}
        onClose={() => {
          setIsModalOpen(false);
          setInitialBarcode("");
        }}
        onProductAdded={() => {
          handleProductAdded();
          setInitialBarcode("");
        }}
        initialBarcode={initialBarcode}
      />
      <AddProductModal
        open={editModalOpen}
        onClose={() => {
          setEditModalOpen(false);
          setSelectedProduct(null);
          setEditFocus(null);
        }}
        onProductAdded={handleProductAdded}
        editProduct={selectedProduct}
        focusSection={editFocus}
      />

      <QuoteBuilder
        open={quoteOpen}
        onOpenChange={setQuoteOpen}
        onPrint={async (html) => {
          try {
            const result = await window.api.invoke("print-receipt", html);
            if (!result?.success) throw new Error(result?.error || "No se pudo imprimir la cotización");
            notify("Cotización guardada e impresa", "success");
          } catch (error) {
            notify(`La cotización se guardó, pero no se pudo imprimir: ${error.message}`, "warning");
          }
        }}
      />


      <Sheet
        open={viewDetailsOpen}
        onOpenChange={(o) => !o && setViewDetailsOpen(false)}
      >
        {selectedProduct && (
          <SheetContent
            side="right"
            className="flex w-full flex-col gap-0 p-0 sm:max-w-[720px]"
          >
            {/* ── Franja de presentación (fija) ── */}
            <div className="relative shrink-0 overflow-hidden bg-gradient-to-br from-primary/15 via-primary/5 to-transparent px-5 pb-5 pt-6 pr-5">
              <div className="flex items-center gap-5">
                <div className="flex h-20 w-20 shrink-0 items-center justify-center overflow-hidden rounded-xl border border-border bg-card shadow-md">
                  {selectedProduct.image_path ? (
                    <img
                      src={selectedProduct.image_path}
                      alt={selectedProduct.name}
                      className="h-full w-full object-cover"
                    />
                  ) : (
                    <span className="flex h-full w-full items-center justify-center bg-primary/10">
                      <Package className="h-9 w-9 text-primary" />
                    </span>
                  )}
                </div>
                <div className="flex min-w-0 flex-1 flex-col items-center justify-center text-center">
                  <SheetTitle className="break-words text-2xl font-extrabold leading-tight">
                    {selectedProduct.name}
                  </SheetTitle>
                  <p className="mt-1 text-base font-semibold tracking-wider text-muted-foreground">
                    {selectedProduct.barcode || "Sin código"}
                  </p>
                  <div className="mt-2 flex flex-wrap items-center justify-center gap-2">
                    {[
                      { icon: Store, text: selectedProduct.brand || "Sin marca" },
                      {
                        icon: TriangleAlert,
                        text: selectedProduct.category_name || "Sin categoría",
                      },
                    ]
                      .filter(Boolean)
                      .map((chip, i) => (
                        <span
                          key={i}
                          className="inline-flex items-center gap-1.5 rounded-md bg-card/80 px-2 py-1 text-[0.72rem] font-semibold text-muted-foreground shadow-sm"
                        >
                          <chip.icon size={12} className="text-primary" />
                          {chip.text}
                        </span>
                      ))}
                  </div>
                </div>
                <StockStatus
                  label={getStockStatus(
                    selectedProduct.stock,
                    selectedProduct.min_stock,
                  ).label}
                  tone={getStockStatus(
                    selectedProduct.stock,
                    selectedProduct.min_stock,
                  ).tone}
                />
              </div>
            </div>

            <div className="min-h-0 flex-1 space-y-6 overflow-y-auto px-7 py-6">
              {/* ── Stock en vivo (protagonista) ── */}
              <div className="overflow-hidden rounded-xl border border-border bg-card shadow-md">
                <div className="flex items-center gap-3 border-b border-border bg-muted/40 px-5 py-3">
                  <span className="inline-flex items-center gap-1.5 text-[0.72rem] font-bold uppercase tracking-[0.08em] text-muted-foreground">
                    <span className="h-2.5 w-2.5 rounded-full bg-primary" />
                    Stock en vivo
                  </span>
                </div>
                <div className="flex flex-col items-center px-5 pb-5 pt-6">
                  <span className="text-[3.2rem] font-extrabold leading-none tracking-tight text-primary">
                    {fmtStockNumber(selectedProduct, selectedProduct.stock)}
                  </span>
                  <span className="mt-1.5 text-sm font-semibold text-muted-foreground">
                    {stockUnitCompact(selectedProduct)}
                  </span>

                  {daySummary && daySummary.lastChange && (() => {
                    const badgeDelta = daySummary.lastChange.isToday
                      ? daySummary.lastChange.delta >= 0
                        ? daySummary.todayIn
                        : daySummary.todayOut
                      : daySummary.lastChange.delta;
                    const positive = badgeDelta >= 0;
                    const absDelta = Math.abs(badgeDelta);
                    const isBox =
                      isContainerUnit(selectedProduct.sale_unit) &&
                      selectedProduct.box_qty > 0;
                    const cajas = isBox
                      ? Math.floor(absDelta / selectedProduct.box_qty)
                      : 0;
                    const pzas = isBox
                      ? absDelta % selectedProduct.box_qty
                      : absDelta;
                    const showCajas = isBox && cajas > 0;
                    const showPzas =
                      (isBox && pzas > 0) || !isBox;
                    return (
                      <span
                        className={cn(
                          "mt-3 inline-flex items-center justify-center whitespace-nowrap rounded-full px-3 py-1 text-[0.72rem] font-bold",
                          positive
                            ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
                            : "bg-red-500/15 text-red-600 dark:text-red-400",
                        )}
                      >
                        {positive ? (
                          <Plus size={12} strokeWidth={3} />
                        ) : (
                          <Minus size={12} strokeWidth={3} />
                        )}
                        {showCajas && (
                          <span>
                            {cajas}{" "}
                            {selectedProduct.sale_unit === "boxpack"
                              ? "cajas"
                              : unitLabels(selectedProduct.sale_unit).plural}
                          </span>
                        )}
                        {showCajas && showPzas && (
                          <span className="px-0.5 opacity-70">·</span>
                        )}
                        {showPzas && (
                          <span>
                            {pzas}{" "}
                            {selectedProduct.sale_unit === "weight"
                              ? "kg"
                              : "pz"}
                          </span>
                        )}
                        {daySummary.lastChange.isToday && (
                          <span className="ml-0.5 text-[0.62rem] opacity-90">
                            hoy
                          </span>
                        )}
                      </span>
                    );
                  })()}

                  {isContainerUnit(selectedProduct.sale_unit) &&
                    selectedProduct.box_qty > 0 &&
                    selectedProduct.stock >= selectedProduct.box_qty && (
                      <span className="mt-3 inline-flex items-center gap-1 rounded-md bg-primary/10 px-2.5 py-1 text-[0.82rem] font-bold text-primary">
                        {selectedProduct.stock} piezas
                      </span>
                    )}
                </div>

                {daySummary &&
                  daySummary.lastChange &&
                  daySummary.previo !== undefined && (
                    <div className="grid grid-cols-3 divide-x divide-border border-t border-border">
                      <div className="flex flex-col items-center px-2 py-3">
                        <span className="inline-flex items-center gap-1 text-[0.62rem] font-bold uppercase tracking-wide text-emerald-500">
                          <TrendingUp size={11} /> Entradas hoy
                        </span>
                        <span className="mt-1 text-sm font-extrabold">
                          {(daySummary.todayIn || 0)} pz
                        </span>
                      </div>
                      <div className="flex flex-col items-center px-2 py-3">
                        <span className="text-[0.62rem] font-bold uppercase tracking-wide text-muted-foreground">
                          Stock previo
                        </span>
                        <span className="mt-1 text-sm font-extrabold">
                          {fmtStock(selectedProduct, daySummary.previo)}
                        </span>
                      </div>
                      <div className="flex flex-col items-center px-2 py-3">
                        <span className="inline-flex items-center gap-1 text-[0.62rem] font-bold uppercase tracking-wide text-red-500">
                          <TrendingDown size={11} /> Ventas hoy
                        </span>
                        <span className="mt-1 text-sm font-extrabold">
                          {(daySummary.todayOut || 0)} pz
                        </span>
                      </div>
                    </div>
                  )}

                {daySummary &&
                  daySummary.lastChange &&
                  daySummary.showHistory &&
                  daySummary.adds.length > 0 && (
                    <div className="border-t border-border px-5 py-3">
                      <button
                        type="button"
                        onClick={() => setShowAdds((v) => !v)}
                        className="inline-flex cursor-pointer items-center gap-1 p-0 text-[0.72rem] font-medium text-muted-foreground hover:text-foreground"
                      >
                        <History size={13} />
                        {showAdds
                          ? "Ocultar cargas"
                          : `Ver cargas ${daySummary.isToday ? "de hoy" : `del ${fmtDateShort(daySummary.lastDay)}`}`}
                        {showAdds ? (
                          <ChevronUp size={13} />
                        ) : (
                          <ChevronDown size={13} />
                        )}
                      </button>
                      {showAdds && (
                        <div className="mt-1">
                          {daySummary.adds.map((a, idx) => (
                            <div
                              key={idx}
                              className="flex items-center justify-between py-0.5"
                            >
                              <div className="flex items-center gap-1.5">
                                <Clock size={11} className="text-slate-400" />
                                <span className="text-[0.68rem] text-muted-foreground">
                                  {formatMXTime(a.created_at)}
                                </span>
                                <span className="text-[0.72rem] font-bold text-emerald-500">
                                  +{fmtStock(selectedProduct, a.quantity)}
                                </span>
                              </div>
                              <span className="text-[0.68rem] text-muted-foreground">
                                → {fmtStock(selectedProduct, a.stockAfter)}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
              </div>

              {/* ── Rebaja ── */}
              {selectedProduct.discount_percent > 0 && (
                <div className="flex items-center justify-between gap-3 rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-3">
                  <span className="text-2xl font-extrabold leading-none text-red-600 dark:text-red-400">
                    {fmtMoney(
                      calcDiscountedPrice(
                        selectedProduct.price,
                        selectedProduct.discount_percent,
                      ),
                    )}
                  </span>
                  <span className="shrink-0 inline-flex items-center gap-1 rounded-md bg-red-500/15 px-2.5 py-1 text-xs font-bold text-red-600 dark:text-red-400">
                    <Percent size={12} />
                    REBAJA -{selectedProduct.discount_percent}%
                  </span>
                </div>
              )}

              {/* ── Precios ── */}
              <div className="grid grid-cols-3 gap-4">
                <div className="rounded-xl border border-border bg-card p-4 text-center shadow-md">
                  <span className="inline-flex rounded-md bg-primary/10 px-2.5 py-1 text-[0.68rem] font-bold uppercase tracking-wide text-primary">
                    Precio Venta
                  </span>
                  <div className="mt-3">
                    {isContainerUnit(selectedProduct.sale_unit) &&
                    selectedProduct.box_qty > 0 &&
                    selectedProduct.stock >= selectedProduct.box_qty ? (
                      <>
                        <p className="text-3xl font-extrabold leading-none text-primary">
                          {fmtMoney(selectedProduct.box_price)}
                        </p>
                        <p className="mt-1.5 text-[0.75rem] text-muted-foreground">
                          Pieza:{" "}
                          {fmtMoney(
                            selectedProduct.sale_unit === "boxpack"
                              ? selectedProduct.pack_price || 0
                              : selectedProduct.price || 0,
                          )}
                        </p>
                      </>
                    ) : (
                      <>
                        <p className="text-3xl font-extrabold leading-none text-primary">
                          {fmtMoney(
                            selectedProduct.discount_percent > 0
                              ? calcDiscountedPrice(
                                  selectedProduct.price,
                                  selectedProduct.discount_percent,
                                )
                              : selectedProduct.price,
                          )}
                        </p>
                        {selectedProduct.discount_percent > 0 && (
                          <p className="mt-1.5 text-[0.8rem] text-muted-foreground line-through">
                            {fmtMoney(selectedProduct.price)}
                          </p>
                        )}
                      </>
                    )}
                  </div>
                </div>

                <div className="rounded-xl border border-border bg-card p-4 text-center shadow-md">
                  <span className="inline-flex rounded-md bg-muted px-2.5 py-1 text-[0.68rem] font-bold uppercase tracking-wide text-muted-foreground">
                    Precio Costo
                  </span>
                  <p className="mt-3 text-3xl font-extrabold leading-none">
                    {fmtMoney(selectedProduct.cost_price)}
                  </p>
                  {isContainerUnit(selectedProduct.sale_unit) &&
                    selectedProduct.box_qty > 0 && (
                      <p className="mt-1.5 text-[0.78rem] text-muted-foreground">
                        Pieza:{" "}
                        {fmtMoney(
                          (selectedProduct.cost_price || 0) /
                            selectedProduct.box_qty,
                        )}
                      </p>
                    )}
                </div>

                <div className="rounded-xl border border-border bg-card p-4 text-center shadow-md">
                  <span className="inline-flex rounded-md bg-muted px-2.5 py-1 text-[0.68rem] font-bold uppercase tracking-wide text-muted-foreground">
                    Margen
                  </span>
                  <div className="mt-3 flex justify-center">
                    {(() => {
                      const m = calcMarginPct(selectedProduct);
                      const color =
                        m === null
                          ? "bg-slate-200 text-slate-500 dark:bg-slate-700/40 dark:text-slate-400"
                          : m >= 0
                            ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
                            : "bg-red-500/15 text-red-600 dark:text-red-400";
                      return (
                        <span
                          className={cn(
                            "inline-flex items-center gap-1.5 rounded-md px-3 py-1 text-lg font-extrabold",
                            color,
                          )}
                        >
                          {m !== null ? `${m.toFixed(0)}%` : "—"}
                        </span>
                      );
                    })()}
                  </div>
                </div>
              </div>

              {/* ── Paquete / Mayoreo ── */}
              {(selectedProduct.sale_unit === "boxpack" &&
                selectedProduct.pack_qty > 0) ||
              selectedProduct.prices?.length > 0 ? (
                <div className="rounded-xl border border-border bg-accent/40 p-5 shadow-md">
                  {selectedProduct.sale_unit === "boxpack" &&
                    selectedProduct.pack_qty > 0 && (
                      <div
                        className={cn(
                          "flex flex-wrap items-center gap-2.5",
                          selectedProduct.prices?.length && "mb-3",
                        )}
                      >
                        <Package className="h-4 w-4 text-cyan-500" />
                        <span className="text-sm font-semibold text-muted-foreground">
                          Paquete
                        </span>
                        <span className="rounded-md bg-cyan-500/10 px-2 py-0.5 text-sm font-extrabold text-cyan-600 dark:text-cyan-400">
                          {fmtMoney(
                            selectedProduct.sale_unit === "boxpack"
                              ? selectedProduct.price || 0
                              : selectedProduct.pack_price || 0,
                          )}
                        </span>
                        <span className="text-[0.8rem] text-muted-foreground">
                          ({selectedProduct.pack_qty} pzas/paquete)
                        </span>
                        {(() => {
                          const c = selectedProduct.cost_price || 0;
                          const bq = selectedProduct.box_qty || 0;
                          const pq = selectedProduct.pack_qty || 0;
                          const pp =
                            selectedProduct.sale_unit === "boxpack"
                              ? selectedProduct.price || 0
                              : selectedProduct.pack_price || 0;
                          if (c <= 0 || pq <= 0 || pp <= 0) return null;
                          const pieceCost = bq > 0 ? c / bq : c;
                          const packCost = pieceCost * pq;
                          const m = ((pp - packCost) / packCost) * 100;
                          return (
                            <span
                              className={cn(
                                "rounded-md bg-card px-2 py-0.5 text-[0.8rem] font-bold",
                                m >= 0
                                  ? "text-emerald-600"
                                  : "text-red-600",
                              )}
                            >
                              margen {m.toFixed(0)}%
                            </span>
                          );
                        })()}
                      </div>
                    )}
                  {selectedProduct.prices?.length > 0 && (
                    <div>
                      <p className="mb-2 flex items-center gap-1.5 text-sm font-bold">
                        <Layers size={14} className="text-primary" />
                        Promociones por cantidad
                      </p>
                      <div className="space-y-1.5">
                        {selectedProduct.prices
                          .slice()
                          .sort((a, b) => a.qty - b.qty)
                          .map((t, i) => (
                            <div
                              key={i}
                              className="flex items-center justify-between gap-2 rounded-lg border border-border bg-card px-3 py-1.5 text-[0.82rem] transition-colors hover:bg-muted/50"
                            >
                              <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                                {t.type === "mayoreo" ? (
                                  <TrendingUp size={13} className="text-primary" />
                                ) : (
                                  <Percent size={13} className="text-purple-500" />
                                )}
                                {t.type === "mayoreo"
                                  ? `Mayoreo desde ${t.qty} pzas`
                                  : `Combo ${t.qty}`}
                              </span>
                              <span
                                className={cn(
                                  "rounded-md px-2 py-0.5 font-bold",
                                  t.type === "mayoreo"
                                    ? "bg-primary/10 text-primary"
                                    : "bg-purple-500/10 text-purple-600 dark:text-purple-400",
                                )}
                              >
                                {fmtMoney(t.price)}
                                {t.type === "mayoreo" ? "/pza" : ""}
                              </span>
                            </div>
                          ))}
                      </div>
                    </div>
                  )}
                </div>
              ) : null}

              {/* ── Proveedor ── */}
              <div className="rounded-xl border border-border bg-card p-5 shadow-md">
                <div className="mb-3 flex items-center gap-2.5">
                  <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-primary/10">
                    <Store className="h-5 w-5 text-primary" />
                  </span>
                  <p className="text-sm font-extrabold text-primary">
                    Información del Proveedor
                  </p>
                </div>
                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <p className="text-[0.62rem] font-bold uppercase tracking-[0.05em] text-muted-foreground">
                      Nombre
                    </p>
                    <p className="text-[0.85rem] font-semibold">
                      {selectedProduct.supplier_name || "—"}
                    </p>
                  </div>
                  <div>
                    <p className="text-[0.62rem] font-bold uppercase tracking-[0.05em] text-muted-foreground">
                      Teléfono
                    </p>
                    <p className="text-[0.85rem] font-semibold">
                      {selectedProduct.supplier_phone || "—"}
                    </p>
                  </div>
                </div>
              </div>
            </div>
          </SheetContent>
        )}
      </Sheet>

      <Dialog
        open={deleteConfirmOpen}
        onOpenChange={(o) => !o && setDeleteConfirmOpen(false)}
      >
        <DialogContent
          className="max-w-sm"
          onKeyDown={(e) => {
            if (e.key === "Enter" && e.target?.tagName !== "BUTTON")
              confirmDelete();
          }}
        >
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-xl">
              <Trash2 className="h-5 w-5 text-destructive" />
              Confirmar Eliminación
            </DialogTitle>
            <DialogDescription className="text-base">
              ¿Eliminar "{selectedProduct?.name}"? El producto se ocultará del
              inventario y no podrá venderse.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <CancelButton onClick={() => setDeleteConfirmOpen(false)}>
              Cancelar
            </CancelButton>
            <SButton
              variant="destructive"
              onClick={confirmDelete}
              disabled={deleting}
            >
              {deleting && <Loader2 className="h-4 w-4 animate-spin mr-2" />}
              {deleting ? "Eliminando..." : "Eliminar"}
            </SButton>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={stockModalOpen}
        onOpenChange={(o) => !o && setStockModalOpen(false)}
      >
        <DialogContent
          className="max-w-[760px] gap-0 p-0 sm:rounded-xl overflow-hidden"
          onKeyDown={(e) => {
            if (e.key === "Enter" && e.target?.tagName !== "BUTTON")
              confirmAddStock();
          }}
        >
          <DialogHeader className="border-b border-border px-6 py-4">
            <div className="flex min-w-0 items-center gap-3 pr-10">
              <span className="flex rounded-lg bg-emerald-600 p-2.5">
                <Warehouse className="h-5 w-5 text-white" />
              </span>
              <div className="min-w-0 flex-1">
                <DialogTitle className="text-lg leading-tight">
                  Llegó mercancía
                </DialogTitle>
                {selectedProduct && (
                  <DialogDescription
                    className="block min-w-0 truncate"
                    title={selectedProduct.name}
                  >
                    {selectedProduct.name} · hoy hay {stockDisplay(selectedProduct)}
                  </DialogDescription>
                )}
              </div>
              {selectedProduct && (
                <StockStatus
                  label={getStockStatus(
                    selectedProduct.stock,
                    selectedProduct.min_stock,
                  ).label}
                  tone={getStockStatus(
                    selectedProduct.stock,
                    selectedProduct.min_stock,
                  ).tone}
                />
              )}
            </div>
          </DialogHeader>

          {selectedProduct && (
            <div className="grid min-w-0 sm:grid-cols-[1fr_260px]">
              {/* ─── Captura ─── */}
              <div className="min-w-0 space-y-4 p-6">
                <div className="space-y-1.5">
                  <StockUnitToggle
                    product={selectedProduct}
                    value={stockUnitMode}
                    onChange={(unit) => {
                      setStockUnitMode(unit);
                      setConfirmedStockQuantity(false);
                    }}
                  />
                  <Label htmlFor="add-stock-qty">
                    ¿Cuánto llegó?
                  </Label>
                  <Input
                    id="add-stock-qty"
                    type="number"
                    placeholder={entryQtyLabel(selectedProduct, stockUnitMode, "Cantidad")}
                    min={1}
                    step={selectedProduct.sale_unit === "weight" ? 0.1 : 1}
                    value={stockQuantity}
                    onChange={(e) => {
                      setStockQuantity(e.target.value);
                      setStockQtyError("");
                      setConfirmedStockQuantity(false);
                    }}
                    className="h-11 text-base tabular-nums"
                    autoFocus
                  />
                  {stockQuantityWarning && (
                    <div className="space-y-2 rounded-lg border border-warning/40 bg-warning/10 p-2.5 text-xs">
                      <p>Parece que se escaneó un código de barras en el campo de cantidad. Revisa cuánto llegó.</p>
                      <label className="flex items-center gap-2 font-medium">
                        <Checkbox
                          checked={confirmedStockQuantity}
                          onCheckedChange={(checked) => setConfirmedStockQuantity(checked === true)}
                        />
                        Confirmo que esta cantidad es correcta
                      </label>
                    </div>
                  )}
                  {stockQtyError && (
                    <p className="text-xs font-semibold text-red-600 dark:text-red-400">
                      {stockQtyError}
                    </p>
                  )}
                  {stockEntryUnits(selectedProduct).length > 0 &&
                    parseInt(stockQuantity) > 0 && (
                      <p className="text-xs text-muted-foreground">
                        = {pieceBreakdown(selectedProduct, addPiezas)}
                        {stockUnitMode !== "pz" && ` (${addPiezas} piezas)`}
                      </p>
                    )}
                </div>

                <div className={cn("grid gap-3", expiryOn ? "grid-cols-2" : "grid-cols-1")}>
                  <div className="space-y-1.5">
                    <Label htmlFor="add-stock-cost">¿Cuánto pagaste en total?</Label>
                    <div className="relative">
                      <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground">
                        $
                      </span>
                      <Input
                        id="add-stock-cost"
                        type="number"
                        min={0}
                        step={0.01}
                        value={stockCost}
                        onChange={(e) => setStockCost(e.target.value)}
                        className="pl-7 tabular-nums"
                        placeholder={(
                          (selectedProduct.cost_price || 0) * addPiezas || 0
                        ).toFixed(2)}
                      />
                    </div>
                  </div>

                  {expiryOn && (
                  <div className="space-y-1.5">
                    <Label>¿Tiene caducidad?</Label>
                    <div className="flex items-center gap-1">
                      <Popover open={stockExpiryOpen} onOpenChange={setStockExpiryOpen}>
                        <PopoverTrigger asChild>
                          <SButton
                            type="button"
                            variant="outline"
                            className={cn(
                              "h-10 min-w-0 flex-1 justify-start gap-1.5 px-3 font-normal",
                              stockExpiry
                                ? "border-warning/50 text-foreground"
                                : "text-muted-foreground",
                            )}
                          >
                            <CalendarClock className="text-muted-foreground" />
                            <span className="truncate">
                              {stockExpiry
                                ? new Date(`${stockExpiry}T12:00:00`).toLocaleDateString("es-MX", {
                                    day: "numeric",
                                    month: "short",
                                    year: "numeric",
                                  })
                                : "Sin fecha"}
                            </span>
                          </SButton>
                        </PopoverTrigger>
                        <PopoverContent align="end" className="z-[1310] w-auto p-0">
                          <Calendar
                            mode="single"
                            selected={stockExpiry ? new Date(`${stockExpiry}T12:00:00`) : undefined}
                            defaultMonth={stockExpiry ? new Date(`${stockExpiry}T12:00:00`) : undefined}
                            disabled={{ before: new Date(`${mxToday()}T12:00:00`) }}
                            onSelect={(d) => {
                              if (d) {
                                const iso = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
                                setStockExpiry(iso);
                              }
                              setStockExpiryOpen(false);
                            }}
                          />
                        </PopoverContent>
                      </Popover>
                      {stockExpiry && (
                        <Hint label="Quitar fecha">
                        <button
                          type="button"
                          aria-label="Quitar fecha de caducidad"
                          onClick={() => setStockExpiry("")}
                          className="flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                        >
                          <X className="size-4" />
                        </button>
                        </Hint>
                      )}
                    </div>
                  </div>
                  )}
                </div>
                <p className="-mt-2 text-xs text-muted-foreground">
                  {expiryOn ? "Ambos son opcionales. " : "Opcional. "}Si dejas el costo vacío, se calcula con el último costo del producto.
                </p>

              </div>

              {/* ─── Resumen ─── */}
              <aside className="flex flex-col border-t border-border bg-muted/30 p-6 sm:border-l sm:border-t-0">
                <p className="text-xs font-semibold uppercase tracking-[0.04em] text-muted-foreground">
                  Resumen
                </p>
                <div className="mt-3 space-y-2.5 text-base">
                  <div className="flex items-baseline justify-between">
                    <span className="text-muted-foreground">Hoy hay</span>
                    <span className="font-semibold tabular-nums">
                      {selectedProduct.sale_unit === "weight"
                        ? `${fmtKg(selectedProduct.stock)} kg`
                        : `${selectedProduct.stock} pz`}
                    </span>
                  </div>
                  <div className="flex items-baseline justify-between">
                    <span className="text-muted-foreground">Llega</span>
                    <span className="font-semibold tabular-nums text-emerald-700 dark:text-emerald-400">
                      +{selectedProduct.sale_unit === "weight"
                        ? `${fmtKg(parseFloat(stockQuantity) || 0)} kg`
                        : `${addPiezas} pz`}
                    </span>
                  </div>
                </div>

                <div className="mt-3 rounded-lg bg-emerald-600 px-3 py-2.5 text-center text-white">
                  <p className="text-xs font-semibold uppercase tracking-wide text-emerald-100">
                    Quedarán
                  </p>
                  <p className="text-3xl font-bold leading-tight tabular-nums">
                    {selectedProduct.sale_unit === "weight"
                      ? `${fmtKg(
                          selectedProduct.stock + (parseFloat(stockQuantity) || 0),
                        )} kg`
                      : `${selectedProduct.stock + addPiezas} pz`}
                  </p>
                  {isContainerUnit(selectedProduct.sale_unit) &&
                    selectedProduct.box_qty > 0 && (
                      <p className="text-sm text-emerald-100 tabular-nums">
                        {Math.floor(selectedProduct.stock / selectedProduct.box_qty)} →{" "}
                        {Math.floor(
                          (selectedProduct.stock + addPiezas) / selectedProduct.box_qty,
                        )}{" "}
                        {unitLabels(selectedProduct.sale_unit).plural}
                      </p>
                    )}
                </div>

                <div className="mt-auto space-y-1.5 border-t border-border pt-3 text-base">
                  <div className="flex items-baseline justify-between">
                    <span className="text-muted-foreground">Costo</span>
                    <span className="text-lg font-bold tabular-nums text-foreground">
                      {(() => {
                        const aQty = addPiezas;
                        const c = parseFloat(stockCost) || 0;
                        return fmtMoney(
                          c > 0
                            ? c
                            : isContainerUnit(selectedProduct.sale_unit) &&
                                selectedProduct.box_qty > 0
                              ? ((selectedProduct.cost_price || 0) /
                                  selectedProduct.box_qty) *
                                aQty
                              : (selectedProduct.cost_price || 0) * aQty,
                        );
                      })()}
                    </span>
                  </div>
                  {stockExpiry && (
                    <div className="flex items-baseline justify-between">
                      <span className="text-muted-foreground">Caduca</span>
                      <span className="font-semibold tabular-nums">
                        {new Date(`${stockExpiry}T12:00:00`).toLocaleDateString("es-MX", {
                          day: "numeric",
                          month: "short",
                        })}
                      </span>
                    </div>
                  )}
                </div>
              </aside>
            </div>
          )}

          <DialogFooter className="gap-2 border-t border-border px-6 py-4">
            <CancelButton onClick={() => setStockModalOpen(false)}>
              Cancelar
            </CancelButton>
            {stockCashPayment && (
              <SButton
                variant="outline"
                disabled={!stockQuantity || stockQuantity <= 0 || addingStock}
                onClick={() => confirmAddStock(true)}
              >
                Agregar stock y registrar pago
              </SButton>
            )}
            <SButton
              onClick={() => confirmAddStock()}
              disabled={!stockQuantity || stockQuantity <= 0 || addingStock}
              className="px-4"
            >
              {addingStock && (
                <Loader2 className="h-4 w-4 animate-spin mr-1.5" />
              )}
              {addingStock ? "Guardando..." : (
                <>
                  <Plus className="mr-1.5 h-4 w-4" />
                  {selectedProduct &&
                  entryQtyPhrase(selectedProduct, stockUnitMode, stockQuantity)
                    ? `Sumar ${entryQtyPhrase(selectedProduct, stockUnitMode, stockQuantity)}`
                    : "Sumar"}
                </>
              )}
            </SButton>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={stockPaymentConfirm !== null && stockCashPayment}
        onOpenChange={(open) => !open && setStockPaymentConfirm(null)}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Confirmar salida de efectivo</DialogTitle>
            <DialogDescription>
              Se registrará una salida de <strong>{fmtMoney(stockPaymentConfirm?.amount ?? 0)}</strong> en el efectivo del turno.
              Si ya retiraste el efectivo para esta compra, elige «Solo sumar stock».
            </DialogDescription>
          </DialogHeader>
          {stockPaymentConfirm?.checking && (
            <p role="status" className="text-sm text-muted-foreground">
              Revisando los retiros de la caja abierta…
            </p>
          )}
          {stockPaymentConfirm?.checkFailed && (
            <p role="status" className="text-sm text-muted-foreground">
              No se pudieron revisar los retiros. Verifica si ya registraste esta salida de efectivo.
            </p>
          )}
          {stockPaymentConfirm?.withdrawal && (
            <div role="status" className="rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm">
              <p className="flex items-center gap-2 font-semibold text-foreground">
                <TriangleAlert aria-hidden="true" className="size-4 shrink-0" />
                Hay un retiro de importe similar en este turno
              </p>
              <p className="mt-1 break-words text-muted-foreground">
                {fmtMoney(stockPaymentConfirm.withdrawal.amount)}
                {stockPaymentConfirm.withdrawal.created_at && ` · ${formatMXTime(stockPaymentConfirm.withdrawal.created_at)}`}
                {` · ${stockPaymentConfirm.withdrawal.reason || "Sin motivo"}`}
              </p>
            </div>
          )}
          <DialogFooter>
            <CancelButton onClick={() => setStockPaymentConfirm(null)}>Cancelar</CancelButton>
            <SButton
              variant={stockPaymentConfirm?.withdrawal ? "default" : "outline"}
              onClick={() => {
                setStockPaymentConfirm(null);
                confirmAddStock();
              }}
            >
              Solo sumar stock
            </SButton>
            <SButton
              variant={stockPaymentConfirm?.withdrawal ? "outline" : "default"}
              disabled={stockPaymentConfirm?.checking}
              onClick={() => {
                setStockPaymentConfirm(null);
                confirmAddStock(true, true);
              }}
            >
              Registrar salida
            </SButton>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={costConfirmOpen}
        onOpenChange={(o) => !o && setCostConfirmOpen(false)}
      >
        <DialogContent
          className="max-w-[448px] gap-0 p-0 sm:rounded-xl overflow-hidden"
          onKeyDown={(e) => {
            if (e.key === "Enter" && e.target?.tagName !== "BUTTON")
              handleCostConfirmYes();
          }}
        >
          <div
            className={cn(
              "h-1.5 w-full",
              stockCostConfirm?.direction === "subio"
                ? "bg-gradient-to-r from-red-500 to-orange-500"
                : "bg-gradient-to-r from-emerald-500 to-emerald-400",
            )}
          />
          <div className="min-w-0 p-6">
            <DialogHeader className="pb-2">
              <div className="flex items-center gap-3">
                <span
                  className={cn(
                    "flex rounded-lg p-2.5",
                    stockCostConfirm?.direction === "subio"
                      ? "bg-red-500/10"
                      : "bg-emerald-500/10",
                  )}
                >
                  {stockCostConfirm?.direction === "subio" ? (
                    <TrendingUp className="h-6 w-6 text-red-600" />
                  ) : (
                    <TrendingDown className="h-6 w-6 text-emerald-600" />
                  )}
                </span>
                <div>
                  <DialogTitle className="text-lg leading-tight">
                    Actualizar precio de costo
                  </DialogTitle>
                  <DialogDescription className="block">
                    {stockCostConfirm?.isBox
                      ? unitLabels(stockCostConfirm.saleUnit)?.costPer ||
                        "Costo por caja"
                      : "Costo unitario"}{" "}
                    —{" "}
                    <strong
                      className={
                        stockCostConfirm?.direction === "subio"
                          ? "text-red-600"
                          : "text-emerald-600"
                      }
                    >
                      {stockCostConfirm?.direction === "subio"
                        ? "Subió"
                        : "Bajó"}
                    </strong>
                  </DialogDescription>
                </div>
              </div>
            </DialogHeader>

            {stockCostConfirm && (
              <div className="mt-3 space-y-3">
                <div
                  className={cn(
                    "rounded-xl border p-4",
                    stockCostConfirm.direction === "subio"
                      ? "border-red-500/40 bg-muted/40"
                      : "border-emerald-500/40 bg-muted/40",
                  )}
                >
                  <div className="flex items-center justify-between">
                    <div className="flex-1 text-center">
                      <p className="text-[0.7rem] font-semibold uppercase tracking-[0.04em] text-muted-foreground">
                        Actual
                      </p>
                      <p className="text-lg font-extrabold text-muted-foreground line-through">
                        {fmtMoney(stockCostConfirm.oldCost)}
                      </p>                    </div>
                    <ArrowRight
                      className={stockCostConfirm.direction === "subio" ? "text-red-500" : "text-emerald-500"}
                    />
                    <div className="flex-1 text-center">
                      <p className="text-[0.7rem] font-semibold uppercase tracking-[0.04em] text-muted-foreground">
                        Nuevo
                      </p>
                      <p
                        className={
                          stockCostConfirm.direction === "subio"
                            ? "text-xl font-extrabold text-red-600"
                            : "text-xl font-extrabold text-emerald-600"
                        }
                      >
                        {fmtMoney(stockCostConfirm.newCost)}
                      </p>
                    </div>
                  </div>
                </div>
                <p className="text-center text-sm text-muted-foreground">
                  El precio de costo{" "}
                  <strong
                    className={
                      stockCostConfirm.direction === "subio"
                        ? "text-red-600"
                        : "text-emerald-600"
                    }
                  >
                    {stockCostConfirm.direction === "subio"
                      ? "subió"
                      : "bajó"}
                  </strong>
                  . ¿Quieres actualizarlo al registrar este stock?
                </p>
              </div>
            )}

            <DialogFooter className="mt-4 gap-2">
              <CancelButton onClick={handleCostConfirmNo}>
                No, solo stock
              </CancelButton>
              <SButton onClick={handleCostConfirmYes}>Sí, actualizar</SButton>
            </DialogFooter>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog
        open={reduceModalOpen}
        onOpenChange={(o) => !o && setReduceModalOpen(false)}
      >
        <DialogContent
          className="max-w-[520px] gap-0 p-0 sm:rounded-xl overflow-hidden"
          onKeyDown={(e) => {
            if (e.key === "Enter" && e.target?.tagName !== "BUTTON")
              confirmRemoveStock();
          }}
        >
          <div className="min-w-0 p-6">
            <DialogHeader className="pb-4">
              <div className="flex min-w-0 items-center gap-3 pr-10">
                <span className="flex rounded-lg bg-amber-500 p-2.5">
                  <Minus className="h-5 w-5 text-white" />
                </span>
                <div className="min-w-0 flex-1">
                  <DialogTitle className="text-lg leading-tight">
                    Sacar mercancía
                  </DialogTitle>
                  <DialogDescription
                    className="block min-w-0 truncate"
                    title={selectedProduct?.name}
                  >
                    <strong>{selectedProduct?.name}</strong>
                    {selectedProduct && ` · hoy hay ${stockDisplay(selectedProduct)}`}
                  </DialogDescription>
                </div>
                {selectedProduct && (
                  <StockStatus
                    label={getStockStatus(
                      selectedProduct.stock,
                      selectedProduct.min_stock,
                    ).label}
                    tone={getStockStatus(
                      selectedProduct.stock,
                      selectedProduct.min_stock,
                    ).tone}
                  />
                )}
              </div>
            </DialogHeader>

            {selectedProduct && (
              <div className="space-y-5">
                <div className="space-y-1.5">
                  <StockUnitToggle
                    product={selectedProduct}
                    value={reduceUnitMode}
                    onChange={setReduceUnitMode}
                  />
                  <Label htmlFor="reduce-qty">
                    ¿Cuánto sale?
                  </Label>
                  <Input
                    id="reduce-qty"
                    type="number"
                    placeholder={entryQtyLabel(selectedProduct, reduceUnitMode, "Cantidad")}
                    min={1}
                    max={
                      stockEntryUnits(selectedProduct).length
                        ? Math.floor(
                            selectedProduct.stock /
                              entryUnit(selectedProduct, reduceUnitMode).factor,
                          )
                        : selectedProduct.sale_unit === "weight"
                          ? undefined
                          : selectedProduct.stock
                    }
                    step={selectedProduct.sale_unit === "weight" ? 0.1 : 1}
                    value={reduceQty}
                    onChange={(e) => {
                      setReduceQty(e.target.value);
                      setReduceQtyError("");
                    }}
                    autoFocus
                    aria-invalid={
                      reduceQty && reducePiezas > selectedProduct.stock
                        ? true
                        : undefined
                    }
                  />
                  {reduceQtyError && (
                    <p className="text-xs font-semibold text-red-600 dark:text-red-400">
                      {reduceQtyError}
                    </p>
                  )}
                  {reduceQty && reducePiezas > selectedProduct.stock ? (
                    <p className="text-xs font-semibold text-red-600 dark:text-red-400">
                      Solo hay {stockDisplay(selectedProduct)}. No puedes sacar más de lo que hay.
                    </p>
                  ) : stockEntryUnits(selectedProduct).length > 0 &&
                    parseFloat(reduceQty) > 0 ? (
                    <p className="text-xs text-muted-foreground">
                      = {pieceBreakdown(selectedProduct, reducePiezas)}
                      {reduceUnitMode !== "pz" && ` (${reducePiezas} piezas)`}
                    </p>
                  ) : null}
                </div>

                <div className="rounded-lg border border-border bg-card p-4">
                  <p className="text-xs font-semibold uppercase tracking-[0.04em] text-muted-foreground">
                    Resultado
                  </p>
                  <div className="mt-2 flex items-stretch gap-2">
                    <div className="flex-1 rounded-md bg-muted/50 p-3 text-center">
                      <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                        Hoy hay
                      </p>
                      <p className="mt-1 truncate text-2xl font-bold tabular-nums">
                        {selectedProduct.sale_unit === "weight"
                          ? `${fmtKg(selectedProduct.stock)} kg`
                          : `${selectedProduct.stock} pz`}
                      </p>
                    </div>
                    <div className="flex items-center text-amber-600">
                      <Minus className="h-5 w-5" />
                    </div>
                    <div className="flex-1 rounded-md bg-amber-500/10 p-3 text-center">
                      <p className="text-xs font-semibold uppercase tracking-wide text-amber-700 dark:text-amber-400">
                        Sale
                      </p>
                      <p className="mt-1 truncate text-2xl font-bold tabular-nums text-amber-700 dark:text-amber-400">
                        {selectedProduct.sale_unit === "weight"
                          ? `${fmtKg(parseFloat(reduceQty) || 0)} kg`
                          : `${
                              isContainerUnit(selectedProduct.sale_unit) &&
                              selectedProduct.box_qty > 0
                                ? (parseInt(reduceQty) || 0) *
                                  selectedProduct.box_qty
                                : parseInt(reduceQty) || 0
                            } pz`}
                      </p>
                    </div>
                    <div className="flex items-center text-amber-600">
                      <ArrowRight className="h-5 w-5" />
                    </div>
                    <div
                      className={cn(
                        "flex-1 rounded-lg p-3 text-center",
                        selectedProduct.stock - reducePiezas <= 0
                          ? "bg-red-600"
                          : selectedProduct.min_stock &&
                              selectedProduct.stock - reducePiezas <=
                                selectedProduct.min_stock
                            ? "bg-amber-600"
                            : "bg-foreground",
                      )}
                    >
                      <p
                        className={cn(
                          "text-xs font-semibold uppercase tracking-wide",
                          selectedProduct.stock - reducePiezas <= 0
                            ? "text-red-100"
                            : "text-primary-foreground/80",
                        )}
                      >
                        Quedarán
                      </p>
                      <p
                        className={cn(
                          "mt-1 truncate text-2xl font-extrabold tabular-nums",
                          selectedProduct.stock - reducePiezas <= 0
                            ? "text-white"
                            : "text-primary-foreground",
                        )}
                      >
                        {selectedProduct.sale_unit === "weight"
                          ? `${fmtKg(Math.max(0, selectedProduct.stock - reducePiezas))} kg`
                          : `${Math.max(0, selectedProduct.stock - reducePiezas)} pz`}
                      </p>
                    </div>
                  </div>
                  {isContainerUnit(selectedProduct.sale_unit) &&
                    selectedProduct.box_qty > 0 && (
                      <div className="mt-2 rounded-lg bg-muted/40 px-3 py-2 text-sm text-muted-foreground">
                        Hoy hay:{" "}
                        <strong className="text-foreground">
                          {Math.floor(
                            selectedProduct.stock / selectedProduct.box_qty,
                          )}{" "}
                          {unitLabels(selectedProduct.sale_unit).plural}
                        </strong>{" "}
                        → Quedarán:{" "}
                        <strong className="text-amber-600 dark:text-amber-400">
                          {Math.floor(
                            Math.max(0, selectedProduct.stock - reducePiezas) /
                              selectedProduct.box_qty,
                          )}{" "}
                          {unitLabels(selectedProduct.sale_unit).plural}
                        </strong>
                      </div>
                    )}
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="reduce-note">¿Por qué sale? (opcional)</Label>
                  <Input
                    id="reduce-note"
                    value={reduceNote}
                    onChange={(e) => setReduceNote(e.target.value)}
                    placeholder="Ej: se echó a perder, caducó, devolución al proveedor"
                  />
                </div>
              </div>
            )}

            <DialogFooter className="mt-5 gap-2 border-t border-border pt-4">
              <CancelButton onClick={() => setReduceModalOpen(false)}>
                Cancelar
              </CancelButton>
              <SButton
                variant="outline"
                onClick={confirmRemoveStock}
                disabled={
                  !reduceQty ||
                  reduceQty <= 0 ||
                  reducePiezas > (selectedProduct?.stock || 0) ||
                  cashier?.role !== "admin" ||
                  removingStock
                }
                className="border-amber-500 bg-amber-500/10 text-amber-600 hover:bg-amber-500/35 hover:border-amber-500 hover:text-amber-900 dark:text-amber-400 dark:hover:bg-amber-500/25 dark:hover:text-amber-100"
              >
                {removingStock && (
                  <Loader2 className="h-4 w-4 animate-spin mr-1.5" />
                )}
                {removingStock ? "Guardando..." : (
                  <>
                    <Minus className="mr-1.5 h-4 w-4" />
                    {selectedProduct &&
                    entryQtyPhrase(selectedProduct, reduceUnitMode, reduceQty)
                      ? `Restar ${entryQtyPhrase(selectedProduct, reduceUnitMode, reduceQty)}`
                      : "Restar"}
                  </>
                )}
              </SButton>
            </DialogFooter>
            {cashier?.role !== "admin" && (
              <p className="mt-3 text-center text-xs text-muted-foreground">
                Solo el propietario puede sacar mercancía.
              </p>
            )}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
};

export default Inventory;

