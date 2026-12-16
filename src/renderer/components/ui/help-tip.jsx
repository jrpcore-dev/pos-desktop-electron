import * as React from "react";
import { CircleHelp } from "lucide-react";

import { cn } from "@/lib/utils";
import { Hint } from "./hint";

// Ícono de ayuda compacto para la descripción de una pantalla: la
// descripción vive en el tooltip y no ocupa una fila propia.
// Requiere TooltipProvider arriba (Layout envuelve toda la app).
export function HelpTip({ label, side = "bottom", align = "end", className }) {
  if (!label) return null;
  return (
    <Hint label={label} side={side} align={align}>
      <button
        type="button"
        aria-label={label}
        className={cn(
          "inline-flex size-9 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          className,
        )}
      >
        <CircleHelp className="size-[18px]" aria-hidden="true" />
      </button>
    </Hint>
  );
}
