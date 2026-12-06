"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { loadMoreLogbookRows } from "@/app/logbook/actions";

type RowEntry = { id: string; node: ReactNode };

type Props = {
  filter?: string;
  initialRows: RowEntry[];
  initialCursor: string | null;
};

// Righe del registro (dentro <tbody>) con caricamento automatico delle pagine successive.
// Il componente viene rimontato (key) a ogni render del server: cambio filtro, modifica o
// cancellazione ripartono dalla prima pagina.
export function LogbookInfiniteList({ filter, initialRows, initialCursor }: Props) {
  const [rows, setRows] = useState<RowEntry[]>(initialRows);
  const [cursor, setCursor] = useState<string | null>(initialCursor);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const loadingRef = useRef(false);
  const seenRef = useRef<Set<string>>(new Set(initialRows.map((r) => r.id)));
  const sentinelRef = useRef<HTMLTableRowElement | null>(null);

  const loadMore = useCallback(async () => {
    if (loadingRef.current || !cursor) return;
    loadingRef.current = true;
    setLoading(true);
    setFailed(false);
    try {
      const page = await loadMoreLogbookRows(filter, cursor);
      const fresh = page.rows.filter((r) => !seenRef.current.has(r.id));
      fresh.forEach((r) => seenRef.current.add(r.id));
      setRows((prev) => [...prev, ...fresh]);
      setCursor(page.nextCursor);
    } catch {
      setFailed(true);
    } finally {
      loadingRef.current = false;
      setLoading(false);
    }
  }, [cursor, filter]);

  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || !cursor || failed) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          void loadMore();
        }
      },
      { rootMargin: "400px 0px" }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [cursor, failed, loadMore, rows.length]);

  return (
    <>
      {rows.map((r) => (
        <FragmentRow key={r.id}>{r.node}</FragmentRow>
      ))}
      {cursor ? (
        <tr ref={sentinelRef}>
          <td colSpan={5} className="muted" style={{ textAlign: "center", padding: "16px 0" }}>
            {failed ? (
              <button type="button" className="btn secondary" onClick={() => void loadMore()}>
                Errore nel caricamento: riprova
              </button>
            ) : loading ? (
              <div aria-busy="true" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                {[0, 1, 2].map((i) => (
                  <div
                    key={i}
                    style={{ height: 18, borderRadius: 8, background: "var(--border)", opacity: 0.5 }}
                  />
                ))}
              </div>
            ) : (
              "Caricamento…"
            )}
          </td>
        </tr>
      ) : null}
    </>
  );
}

function FragmentRow({ children }: { children: ReactNode }) {
  return <>{children}</>;
}
