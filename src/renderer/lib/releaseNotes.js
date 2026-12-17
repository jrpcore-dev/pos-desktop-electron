import { version } from "../../../package.json";

export const installedVersion = version;

// Agrega las notas con la misma versión que se publicará en package.json.
export const releaseNotes = [
  {
    version: "2.2.0",
    changes: [
      {
        title: "Cotizaciones para clientes",
        description:
          "Arma cotizaciones con precios de venta o costo por producto, guárdalas durante 7 días, imprímelas y conviértelas en ventas desde caja.",
      },
      {
        title: "Pantallas y reportes renovados",
        description:
          "Mejoramos la organización de productos, promociones, transacciones y reportes, además de los estados vacíos y los paneles de formularios.",
      },
      {
        title: "Números visibles en el historial de recargas",
        description:
          "Cualquier usuario del historial puede mostrar u ocultar el número completo cuando esté disponible.",
      },
    ],
  },
  {
    version: "2.1.8",
    changes: [
      {
        title: "El costo y el margen ya se ven en las cajas",
        description:
          "Las cajas reciben el precio de costo del Host. Inventario muestra el costo y el margen reales, y al registrar una entrada de stock el aviso de cambio de costo compara contra el costo correcto. Al conectarse, cada caja actualiza su copia una sola vez.",
      },
    ],
  },
  {
    version: "2.1.7",
    changes: [
      {
        title: "El total en efectivo coincide con el carrito",
        description:
          "El total suma los importes redondeados que ves por producto. Ese mismo importe se usa al cobrar y aparece en el ticket.",
      },
      {
        title: "Nuevo diseño de navegación y pantallas",
        description:
          "La barra lateral, el fondo y el foco de los formularios se renovaron. También se actualizó la presentación del carrito, los reportes, inventario, clientes, fiado, servicios y respaldos.",
      },
    ],
  },
  {
    version: "2.1.6",
    changes: [
      {
        title: "Menos avisos para productos de compra diaria",
        description:
          "En Configuración → Inventario, agrega productos de compra diaria, como la tortilla, para que no cuenten en Stock bajo aunque se agoten. Búscalos por nombre o código, o agrega los productos de una categoría o proveedor. Puedes recorrer los resultados con las flechas y agregar con Enter.",
      },
      {
        title: "Avisos del negocio más fáciles de revisar",
        description:
          "Cada aviso tiene su propia tarjeta y se puede marcar como leído. Las listas de Stock sin movimiento y Pedido sugerido muestran tres productos por página, con los controles arriba de la tabla.",
      },
      {
        title: "Personaliza los productos más vendidos",
        description:
          "Quita del Top los productos que no quieras ver durante la semana. Los demás se recorren y los productos fijados siguen disponibles en su pestaña.",
      },
      {
        title: "Pedido sugerido por proveedor",
        description:
          "Consulta la existencia y para cuántos días alcanza. Abre la lista de compra completa en Reportes para revisar las cantidades sugeridas según las fechas de entrega.",
      },
      {
        title: "Avisos de venta rápida y producto agotado",
        description:
          "Recibe un aviso en pantalla cuando un producto se vende rápido o se agota al cobrar. Elige Entendido para marcarlo como leído o Ver después para dejarlo en la campana.",
      },
    ],
  },
  {
    version: "2.1.5",
    revision: "aviso-compacto",
    changes: [
      {
        title: "Recargas en el carrito",
        description:
          "Agrega una recarga y cóbrala con los productos en una sola venta. Vendia te avisa cuando se aplica y guarda el estado por folio.",
      },
      {
        title: "Salidas de caja opcionales al agregar stock",
        description:
          "Al agregar stock, puedes registrar el pago de la mercancía si está habilitado en Configuración → Inventario.",
      },
      {
        title: "Aviso de posibles retiros duplicados",
        description:
          "Si ya hay un retiro similar en el turno, puedes elegir Solo sumar stock.",
      },
    ],
  },
];

export const currentRelease = releaseNotes.find(
  (release) => release.version === installedVersion,
);

const seenVersionKey = "vendia.seenReleaseVersion";
const seenRevisionKey = "vendia.seenReleaseRevision";
const versionOrder = new Intl.Collator("en", { numeric: true });
let seenThisSession;
let seenRevisionThisSession;

export const installedReleaseHistory = releaseNotes
  .filter(({ version }) => versionOrder.compare(version, installedVersion) <= 0)
  .sort((a, b) => versionOrder.compare(b.version, a.version))
  .slice(0, 2);

function getSeenVersion() {
  if (seenThisSession) return seenThisSession;
  try {
    return localStorage.getItem(seenVersionKey);
  } catch {
    return null;
  }
}

export function hasUnseenRelease() {
  if (!currentRelease) return false;
  const seen = getSeenVersion();
  const order = seen ? versionOrder.compare(installedVersion, seen) : 1;
  if (order !== 0) return order > 0;
  if (!currentRelease.revision) return false;
  const revision = `${installedVersion}:${currentRelease.revision}`;
  if (seenRevisionThisSession === revision) return false;
  try {
    return localStorage.getItem(seenRevisionKey) !== revision;
  } catch {
    return true;
  }
}

export function markReleaseSeen() {
  const seen = getSeenVersion();
  if (!seen || versionOrder.compare(installedVersion, seen) > 0) {
    seenThisSession = installedVersion;
    try {
      localStorage.setItem(seenVersionKey, installedVersion);
    } catch {}
  }
  if (currentRelease?.revision) {
    seenRevisionThisSession = `${installedVersion}:${currentRelease.revision}`;
    try {
      localStorage.setItem(seenRevisionKey, seenRevisionThisSession);
    } catch {}
  }
}
