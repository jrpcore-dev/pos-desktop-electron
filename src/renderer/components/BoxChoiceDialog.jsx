import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import { Box, Package, CircleDashed } from "lucide-react";
import { cn } from "@/lib/utils";
import { fmtMoney } from "@/utils/format";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "./ui/dialog";
import { Button } from "./ui/button";

const VendiaWatermark = () => {
  const id = useId();
  return (
    <svg viewBox="20 30 330 360" className="size-9 shrink-0 opacity-30" aria-hidden="true">
      <defs>
        <linearGradient id={`${id}-blade`} x1="339" y1="48" x2="200" y2="380" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="var(--vl-blade-a)" />
          <stop offset="1" stopColor="var(--vl-blade-b)" />
        </linearGradient>
        <linearGradient id={`${id}-upper`} x1="30" y1="40" x2="160" y2="260" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="var(--vl-up-a)" />
          <stop offset="1" stopColor="var(--vl-up-b)" />
        </linearGradient>
      </defs>
      <polygon points="178.8,262 339.4,48 200,380" fill={`url(#${id}-blade)`} />
      <polygon points="130.7,215 164.3,181.4 200,380" fill="var(--vl-lo-b)" />
      <polygon points="32,102 94,40 116.1,163 154.1,125 164.3,181.4 130.7,215 94.6,251.1" fill={`url(#${id}-upper)`} />
    </svg>
  );
};

const BoxChoiceDialog = ({
  open,
  onClose,
  product,
  onConfirm,
  containerNoun = "Caja",
  piecesPer = "piezas por caja",
  boxPrice,
  packPrice,
  piecePrice,
  boxQty,
  packQty,
  saleUnit,
  replaceLast = false,
  captureQty = 1,
  currentFormat = "piece",
}) => {
  const [activeIndex, setActiveIndex] = useState(0);
  const cardRefs = useRef([]);
  const choiceLock = useRef(false);

  // Orden: pieza (lo que más se vende), paquete y caja.
  const options = useMemo(() => {
    const list = [
      {
        key: "piece",
        Icon: CircleDashed,
        title: "Pieza",
        price: piecePrice,
        desc: "Precio unitario",
        badge: "1pz",
      },
    ];
    if (saleUnit === "boxpack" && packQty > 0) {
      list.push({
        key: "pack",
        Icon: Package,
        title: "Paquete",
        price: packPrice,
        desc: `${packQty} piezas por paquete`,
        badge: `${packQty}pz`,
      });
    }
    if (boxQty > 0) {
      list.push({
        key: "box",
        Icon: Box,
        title: containerNoun,
        price: boxPrice,
        desc: `${boxQty} pz · ${piecesPer}`,
        badge: `${boxQty}pz`,
      });
    }
    return list;
  }, [boxQty, packQty, saleUnit, containerNoun, boxPrice, packPrice, piecePrice, piecesPer]);

  useEffect(() => {
    if (open) {
      choiceLock.current = false;
      const initial = replaceLast
        ? Math.max(0, options.findIndex((option) => option.key === currentFormat))
        : 0;
      setActiveIndex(initial);
      const t = setTimeout(() => cardRefs.current[initial]?.focus(), 80);
      return () => clearTimeout(t);
    }
  }, [open, replaceLast, currentFormat, options]);

  const choose = (key) => {
    if (choiceLock.current) return;
    choiceLock.current = true;
    if (onConfirm(key) === false) choiceLock.current = false;
  };

  const selectOption = (idx) => {
    setActiveIndex(idx);
    cardRefs.current[idx]?.focus();
  };

  const handleKeyDown = (e) => {
    const shortcut = Number(e.key);
    if (!e.ctrlKey && !e.altKey && !e.metaKey && !e.repeat &&
        Number.isInteger(shortcut) && shortcut >= 1 && shortcut <= options.length) {
      e.preventDefault();
      e.stopPropagation();
      choose(options[shortcut - 1].key);
      return;
    }
    if (!cardRefs.current.includes(e.target)) return;
    if (e.key === "ArrowUp") {
      e.preventDefault();
      e.stopPropagation();
      const next = (activeIndex - 1 + options.length) % options.length;
      selectOption(next);
    } else if (e.key === "ArrowDown" || e.key === "ArrowRight") {
      e.preventDefault();
      e.stopPropagation();
      const next = (activeIndex + 1) % options.length;
      selectOption(next);
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      e.stopPropagation();
      const next = (activeIndex - 1 + options.length) % options.length;
      selectOption(next);
    }
  };

  const priceLabel = (v) => (typeof v === "number" ? fmtMoney(v) : "--");
  const currentName = options.find((option) => option.key === currentFormat)?.title.toLowerCase() || "unidad";

  return (
    <Dialog
      open={open}
      onOpenChange={(v) => {
        if (!v) onClose();
      }}
    >
      <DialogContent
        className="max-w-md"
        brandMark={false}
        onKeyDown={handleKeyDown}
      >
        <DialogHeader className="border-b border-border/80 pb-4 text-left">
          <DialogTitle className="flex items-center gap-2.5 pr-7 text-base leading-tight">
            <VendiaWatermark />
            {replaceLast ? "Cambiar última captura" : "Seleccionar formato"}
          </DialogTitle>
        </DialogHeader>

        {product && (
          <div className="space-y-4 pt-1">
            <div className="text-center">
              <p className="text-lg font-bold text-foreground">{product.name}</p>
              {replaceLast && (
                <p className="mt-1 text-sm text-muted-foreground">
                  Cambiar {captureQty} {currentName}{captureQty === 1 ? "" : "s"} de la última captura. Las cantidades anteriores se conservan.
                </p>
              )}
            </div>

            <div className="grid gap-2">
              {options.map((opt, idx) => (
                <button
                  key={opt.key}
                  type="button"
                  ref={(el) => (cardRefs.current[idx] = el)}
                  onClick={() => choose(opt.key)}
                  onFocus={() => setActiveIndex(idx)}
                  className={cn(
                    "group flex min-h-16 w-full cursor-pointer items-center justify-between rounded-xl border px-3 py-2.5 text-left transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground/70",
                    activeIndex === idx
                      ? "vt-choice-selected bg-muted/70"
                      : "border-border bg-background hover:border-primary/50 hover:bg-accent"
                  )}
                >
                  <div className="flex min-w-0 items-center gap-3">
                    <span className="flex size-7 shrink-0 items-center justify-center rounded-md border border-border bg-muted text-xs font-bold tabular-nums text-foreground" aria-hidden>
                      {idx + 1}
                    </span>
                    <span
                      className={cn(
                        "flex h-10 w-10 shrink-0 items-center justify-center rounded-lg",
                        activeIndex === idx
                          ? "bg-primary text-primary-foreground"
                          : "bg-muted text-muted-foreground group-hover:bg-accent"
                      )}
                    >
                      <opt.Icon size={18} />
                    </span>
                    <div className="min-w-0">
                      <p className="font-bold text-foreground">{opt.title}</p>
                      <p className="text-xs text-muted-foreground">
                        {opt.desc}{replaceLast && opt.key === currentFormat ? " · Actual" : ""}
                      </p>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-2 pl-2">
                    {opt.badge && (
                      <span className="rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-bold text-primary">
                        {opt.badge}
                      </span>
                    )}
                    <span className="text-lg font-extrabold text-foreground tabular-nums">
                      {priceLabel(opt.price)}
                    </span>
                  </div>
                </button>
              ))}
            </div>
          </div>
        )}

        <p className="text-center text-xs text-muted-foreground">
          Pulsa el número del formato · Enter confirma · Esc cancela
        </p>

        <DialogFooter className="gap-2 sm:justify-between">
          <Button
            type="button"
            variant="outline"
            className="flex-1"
            onClick={onClose}
          >
            Cancelar
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};

export default BoxChoiceDialog;
