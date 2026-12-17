import { useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Package, Plus, Search, X } from "lucide-react";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Kbd } from "./ui/kbd";
import { Tabs, TabsList, TabsTrigger } from "./ui/tabs";
import FilterCombobox from "./FilterCombobox";

const PAGE_SIZE = 5;
const GROUPS = {
  category: { field: "category_id", label: "Categoría" },
  supplier: { field: "supplier_id", label: "Proveedor" },
};

const groupParams = (group, id, page, rowsPerPage) => ({
  [group.field]: id,
  sortField: "name",
  sortDir: "asc",
  page,
  rowsPerPage,
});

function ProductIdentity({ product, id }) {
  return (
    <span className="flex min-w-0 items-center gap-2.5">
      <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary">
        <Package aria-hidden="true" className="size-4" />
      </span>
      <span className="min-w-0">
        <span className="block break-words text-sm font-medium leading-tight">{product?.name || `Producto #${id}`}</span>
        {product?.barcode && <span className="mt-0.5 block break-all text-[11px] text-muted-foreground tabular-nums">{product.barcode}</span>}
      </span>
    </span>
  );
}

export default function DailyStockProducts({ ids, onChange, disabled }) {
  const [mode, setMode] = useState("product");
  const [query, setQuery] = useState("");
  const [groupId, setGroupId] = useState("");
  const [options, setOptions] = useState(null);
  const [results, setResults] = useState(null);
  const [selected, setSelected] = useState({});
  const [page, setPage] = useState(0);
  const [addingGroup, setAddingGroup] = useState(false);
  const [groupError, setGroupError] = useState("");
  const resultListRef = useRef(null);
  const searchRef = useRef(null);
  const addAllRef = useRef(null);
  const group = GROUPS[mode];
  const search = query.trim();
  const canList = group ? Boolean(groupId) : Boolean(search);
  const locked = disabled || addingGroup;

  useEffect(() => {
    if (!ids.length) return;
    let cancelled = false;
    window.api.invoke("get-products-by-ids", ids).then((products) => {
      if (cancelled || !Array.isArray(products)) return;
      setSelected((previous) => ({
        ...previous,
        ...Object.fromEntries(products.map((product) => [product.id, product])),
      }));
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [ids]);

  useEffect(() => {
    if (!group) return;
    let cancelled = false;
    const request = group.field === "category_id"
      ? window.api.invoke("get-categories")
      : window.api.invoke("get-suppliers");
    request.then((rows) => {
      if (!cancelled) setOptions(Array.isArray(rows) ? rows : []);
    }).catch(() => {
      if (!cancelled) setOptions([]);
    });
    return () => { cancelled = true; };
  }, [group]);

  useEffect(() => {
    if (!canList) return;
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const response = group
          ? await window.api.invoke("get-products", groupParams(group, groupId, page, PAGE_SIZE))
          : await window.api.invoke("search-products", search);
        if (cancelled) return;
        const products = group ? response?.products : response;
        if (!Array.isArray(products)) throw new Error();
        setResults({ products, total: group ? response.total : products.length });
      } catch {
        if (!cancelled) setResults({ products: [], total: 0, error: true });
      }
    }, group ? 0 : 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [canList, group, groupId, page, search]);

  const addProducts = (products) => {
    const valid = products.filter((product) => product.id > 0);
    setSelected((previous) => ({
      ...previous,
      ...Object.fromEntries(valid.map((product) => [product.id, product])),
    }));
    onChange([...new Set([...ids, ...valid.map((product) => product.id)])]);
  };

  const resultButtons = () =>
    Array.from(resultListRef.current?.querySelectorAll("button:not(:disabled)") || []);

  const handleResultKeys = (event) => {
    if (event.key === "Escape" && resultListRef.current?.contains(event.target)) {
      event.preventDefault();
      event.stopPropagation();
      (group ? addAllRef : searchRef).current?.focus();
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const buttons = resultButtons();
    if (!buttons.length) return;
    event.preventDefault();
    event.stopPropagation();
    const index = buttons.indexOf(event.target);
    const next = event.key === "ArrowDown"
      ? (index + 1) % buttons.length
      : (index < 0 ? buttons.length - 1 : (index - 1 + buttons.length) % buttons.length);
    buttons[next].focus();
  };

  const addResult = (product, button) => {
    const buttons = resultButtons();
    const index = buttons.indexOf(button);
    const next = buttons[index + 1] || buttons[index - 1] || (group ? addAllRef : searchRef).current;
    next?.focus();
    addProducts([product]);
  };

  const addGroup = async () => {
    setAddingGroup(true);
    setGroupError("");
    try {
      const products = [];
      const batchSize = 100;
      for (let index = 0; ; index++) {
        const response = await window.api.invoke("get-products", groupParams(group, groupId, index, batchSize));
        if (!Array.isArray(response?.products) || !Number.isFinite(response.total)) {
          throw new Error("No se pudo cargar el grupo. Intenta de nuevo.");
        }
        products.push(...response.products);
        if (response.products.length < batchSize || products.length >= response.total) break;
      }
      addProducts(products);
    } catch (error) {
      setGroupError(error.message);
    } finally {
      setAddingGroup(false);
    }
  };

  return (
    <section className="overflow-hidden rounded-xl border border-border bg-card shadow-sm">
      <div className="border-b border-border bg-primary/5 px-4 py-3">
        <h3 className="text-sm font-semibold text-foreground">Productos de compra diaria</h3>
        <p className="mt-1 text-sm text-muted-foreground">
          Agrega productos de compra diaria para excluirlos del aviso de stock bajo. Por ejemplo, la tortilla.
        </p>
      </div>

      <div className="grid gap-4 p-4 xl:grid-cols-2">
        <div className="min-w-0 space-y-3">
          <Tabs value={mode} onValueChange={(next) => {
            setMode(next);
            setGroupId("");
            setOptions(null);
            setResults(null);
            setPage(0);
            setGroupError("");
            setQuery("");
          }}>
            <TabsList aria-label="Buscar productos por" className="grid h-12 w-full grid-cols-3">
              <TabsTrigger value="product" disabled={locked}>Producto</TabsTrigger>
              <TabsTrigger value="category" disabled={locked}>Categoría</TabsTrigger>
              <TabsTrigger value="supplier" disabled={locked}>Proveedor</TabsTrigger>
            </TabsList>
          </Tabs>

          {group ? (
            <FilterCombobox
              label={group.label}
              value={groupId}
              options={options}
              emptyValue={options === null ? "Cargando…" : options.length ? `Seleccionar ${group.label.toLowerCase()}` : "Sin opciones disponibles"}
              disabled={locked || !options?.length}
              triggerClassName="h-11"
              onChange={(id) => {
                if (id === groupId) return;
                setGroupId(id);
                setPage(0);
                setResults(null);
                setGroupError("");
              }}
            />
          ) : (
            <div className="relative">
              <Search aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                ref={searchRef}
                aria-label="Buscar productos de compra diaria"
                placeholder="Nombre o código de barras"
                className="h-11 pl-9"
                value={query}
                disabled={locked}
                onKeyDown={handleResultKeys}
                onChange={(event) => {
                  if (event.target.value.trim() !== search) setResults(null);
                  setQuery(event.target.value);
                }}
              />
            </div>
          )}

          {canList && (
            <div className="overflow-hidden rounded-lg border border-border">
              {group && Boolean(results?.total) && (
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/30 px-3 py-2">
                  <span className="text-xs text-muted-foreground">{results.total} productos en el grupo</span>
                  <Button ref={addAllRef} type="button" size="sm" disabled={locked} onClick={addGroup} onKeyDown={handleResultKeys}>
                    <Plus aria-hidden="true" /> {addingGroup ? "Agregando…" : "Agregar todos"}
                  </Button>
                </div>
              )}
              {results?.products.length ? (
                <ul ref={resultListRef} onKeyDown={handleResultKeys} className="max-h-64 divide-y divide-border/70 overflow-y-auto">
                  {results.products.map((product) => (
                    <li key={product.id}>
                      {ids.includes(product.id) || product.id <= 0 ? (
                        <div className="flex min-h-12 cursor-default items-center justify-between gap-2 bg-muted/65 px-3 py-2 text-muted-foreground [&_svg]:text-muted-foreground [&_span:has(>svg)]:bg-muted">
                          <ProductIdentity product={product} />
                          <Badge variant="soft-neutral" className="shrink-0">
                            {product.id > 0 ? "Agregado" : "Pendiente de sincronizar"}
                          </Badge>
                        </div>
                      ) : (
                        <Button
                          type="button"
                          variant="ghost"
                          aria-label={`Agregar ${product.name}`}
                          className="h-auto min-h-12 w-full justify-between gap-2 whitespace-normal rounded-none px-3 py-2 text-left hover:bg-primary/5 focus-visible:bg-primary/10 focus-visible:ring-inset"
                          disabled={locked}
                          onClick={(event) => addResult(product, event.currentTarget)}
                        >
                          <ProductIdentity product={product} />
                          <span className="inline-flex shrink-0 items-center gap-1 text-xs font-semibold text-primary">
                            <Plus aria-hidden="true" />
                            Agregar
                          </span>
                        </Button>
                      )}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="px-3 py-3 text-sm text-muted-foreground">
                  {results === null ? "Buscando…" : results.error ? "No se pudieron cargar los productos." : "No se encontraron productos."}
                </p>
              )}
              {results?.products.some((product) => product.id > 0 && !ids.includes(product.id)) && (
                <div className="flex flex-wrap items-center gap-1.5 border-t border-border bg-muted/25 px-3 py-1.5 text-[11px] text-muted-foreground">
                  <Kbd>↑</Kbd>
                  <Kbd>↓</Kbd>
                  navegar <Kbd>Enter</Kbd> agregar
                </div>
              )}
              {group && results?.total > PAGE_SIZE && (
                <div className="flex items-center justify-between border-t border-border px-3 py-1">
                  <span className="text-[11px] text-muted-foreground tabular-nums">
                    {page * PAGE_SIZE + 1}–{Math.min((page + 1) * PAGE_SIZE, results.total)} de {results.total}
                  </span>
                  <div className="flex gap-1">
                    <Button type="button" size="icon-sm" variant="ghost" aria-label="Página anterior" disabled={locked || page === 0} onClick={() => { setResults(null); setPage(page - 1); }}>
                      <ChevronLeft aria-hidden="true" />
                    </Button>
                    <Button type="button" size="icon-sm" variant="ghost" aria-label="Página siguiente" disabled={locked || (page + 1) * PAGE_SIZE >= results.total} onClick={() => { setResults(null); setPage(page + 1); }}>
                      <ChevronRight aria-hidden="true" />
                    </Button>
                  </div>
                </div>
              )}
            </div>
          )}
          {groupError && <p role="alert" className="text-xs text-destructive">{groupError}</p>}
        </div>

        <div className="min-w-0 self-start overflow-hidden rounded-lg border border-border">
          <div className="flex items-center justify-between gap-2 border-b border-border bg-muted/30 px-3 py-2">
            <h4 className="text-sm font-semibold">Sin aviso de stock bajo</h4>
            <Badge variant="soft-primary" className="tabular-nums">{ids.length}</Badge>
          </div>
          {ids.length ? (
            <ul className="max-h-80 divide-y divide-border/70 overflow-y-auto">
              {ids.map((id) => (
                <li key={id} className="flex items-center justify-between gap-2 px-3 py-2">
                  <ProductIdentity product={selected[id]} id={id} />
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`Volver a avisar por ${selected[id]?.name || `producto #${id}`}`}
                    title="Volver a avisar por stock bajo"
                    className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                    disabled={locked}
                    onClick={() => onChange(ids.filter((productId) => productId !== id))}
                  >
                    <X aria-hidden="true" />
                  </Button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="px-3 py-3 text-sm text-muted-foreground">Todavía no hay productos agregados.</p>
          )}
        </div>
      </div>
    </section>
  );
}
