import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { Copy } from "lucide-react";
import { Button } from "@/components/ui/button";
import { author, productName } from "../../../package.json";
import vendiaIcon from "@/assets/icon-vendia.svg";
import { useToast } from "./ToastProvider";
import { NoticeCard } from "./SyncCenter";
import {
  currentRelease,
  hasUnseenRelease,
  installedReleaseHistory,
  installedVersion,
  markReleaseSeen,
} from "../lib/releaseNotes";

function ReleaseChanges({ changes }) {
  return (
    <ul className="divide-y divide-border">
      {changes.map(({ title, description }) => (
        <li key={title} className="min-w-0 px-4 py-3.5">
          <p className="text-sm font-semibold leading-snug text-foreground">{title}</p>
          <p className="mt-1 max-w-[70ch] text-sm leading-relaxed text-muted-foreground">
            {description}
          </p>
        </li>
      ))}
    </ul>
  );
}

export function WhatsNewCard() {
  const [visible, setVisible] = useState(hasUnseenRelease);
  const navigate = useNavigate();
  if (!visible) return null;

  const dismiss = () => {
    markReleaseSeen();
    setVisible(false);
  };

  return (
    <NoticeCard
      onDismiss={dismiss}
      n={{
        key: "update",
        tone: "brand",
        eyebrow: "Actualización",
        title: `Novedades de Vendia ${installedVersion}`,
        action: "Entendido",
        onAction: dismiss,
        secondary: "Ver detalles",
        onSecondary: () => {
          dismiss();
          navigate("/configuration", { state: { tab: "about" } });
        },
      }}
    >
      <ul className="mt-1 list-disc space-y-0.5 pl-4 text-[13px] leading-snug text-muted-foreground">
        {currentRelease.changes.slice(0, 3).map(({ title }) => <li key={title}>{title}</li>)}
      </ul>
    </NoticeCard>
  );
}

export function AboutVendia({ isBoxDevice }) {
  const notify = useToast();
  const deviceType = isBoxDevice === null ? null : isBoxDevice ? "Caja conectada" : "Equipo principal";

  const copySupportInfo = async () => {
    const details = [
      `${productName} ${installedVersion}`,
      deviceType && `Tipo de equipo: ${deviceType}`,
    ].filter(Boolean).join("\n");
    try {
      await navigator.clipboard.writeText(details);
      notify("Datos de la instalación copiados", "success");
    } catch {
      notify("No se pudieron copiar los datos", "error");
    }
  };

  return (
    <div className="space-y-8">
      <section aria-label="Información de la aplicación" className="overflow-hidden rounded-2xl border border-border bg-card shadow-md">
        <div className="flex flex-wrap items-center gap-5 bg-gradient-to-br from-[hsl(var(--hero-gradient-from))] to-[hsl(var(--hero-gradient-to))] px-6 py-7 text-primary-foreground sm:px-8">
          <img src={vendiaIcon} alt="" className="size-16 shrink-0 sm:size-20" />
          <div className="min-w-0 flex-1">
            <h3 className="text-3xl font-bold leading-tight tracking-tight sm:text-4xl">{productName}</h3>
            <p className="mt-1 text-sm text-primary-foreground/75">Punto de venta e inventario</p>
          </div>
          <span className="rounded-full border border-primary-foreground/25 bg-primary-foreground/10 px-3 py-1.5 text-xs font-semibold">
            Versión {installedVersion}
          </span>
        </div>
        <dl className="grid divide-y divide-border border-t border-border sm:grid-cols-3 sm:divide-x sm:divide-y-0">
          {[
            ["Tipo de equipo", deviceType || "Consultando…"],
            ["Desarrollado por", author.name],
            ["Correo de soporte", author.email],
          ].map(([label, value]) => (
            <div key={label} className="min-w-0 px-5 py-4.5">
              <dt className="text-xs font-medium text-muted-foreground">{label}</dt>
              <dd className="mt-1 break-words text-sm text-foreground">{value}</dd>
            </div>
          ))}
        </dl>
        <div className="flex justify-end border-t border-border px-5 py-3.5">
          <Button variant="outline" size="sm" onClick={copySupportInfo}>
            <Copy size={14} aria-hidden />
            Copiar datos de la instalación
          </Button>
        </div>
      </section>

      {installedReleaseHistory.length > 0 && (
        <section aria-labelledby="vendia-release-history" className="overflow-hidden rounded-xl border border-border bg-card">
          <div className="border-b border-border px-5 py-4">
            <h3 id="vendia-release-history" className="text-base font-semibold text-foreground">Historial de versiones</h3>
            <p className="mt-1 text-sm text-muted-foreground">Las dos actualizaciones más recientes de Vendia.</p>
          </div>
          {installedReleaseHistory.map((release) => (
            <section key={release.version} className="grid gap-0 border-b border-border last:border-b-0 sm:grid-cols-[10rem_minmax(0,1fr)]">
              <div className="flex items-center border-b border-border bg-gradient-to-br from-[hsl(var(--hero-gradient-from)/0.10)] to-[hsl(var(--hero-gradient-to)/0.05)] px-5 py-3 sm:border-b-0 sm:border-r">
                <h4 className="text-sm font-semibold text-foreground">Vendia {release.version}</h4>
              </div>
              <ReleaseChanges changes={release.changes} />
            </section>
          ))}
        </section>
      )}
    </div>
  );
}
