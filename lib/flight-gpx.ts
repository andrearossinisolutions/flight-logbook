import type { prisma } from "@/lib/prisma";
import { parseGpxTrackPoints } from "@/lib/gpx";

/** Dimensione massima di un singolo file GPX. */
export const MAX_GPX_FILE_BYTES = 5 * 1024 * 1024;

/** Somma massima dei file in una richiesta (il limite delle server action è 10 MB, con margine per il resto del form). */
export const MAX_GPX_REQUEST_BYTES = 9 * 1024 * 1024;

export function gpxTotalSizeError(files: Array<{ size: number }>): string | null {
  const total = files.reduce((n, f) => n + f.size, 0);
  return total > MAX_GPX_REQUEST_BYTES
    ? `I file insieme pesano troppo (massimo ${MAX_GPX_REQUEST_BYTES / (1024 * 1024)} MB per salvataggio): togline qualcuno o salvali a gruppi.`
    : null;
}

type GpxDb = Pick<typeof prisma, "flightGpxFile">;

/** Controlla estensione, dimensione e presenza di almeno un punto. Ritorna un errore leggibile o null. */
export async function validateGpxFile(file: File): Promise<string | null> {
  if (!/\.gpx$/i.test(file.name)) return `«${file.name}»: non è un file .gpx.`;
  if (file.size === 0) return `«${file.name}»: il file è vuoto.`;
  if (file.size > MAX_GPX_FILE_BYTES) {
    return `«${file.name}»: file troppo grande (massimo ${MAX_GPX_FILE_BYTES / (1024 * 1024)} MB).`;
  }
  const text = Buffer.from(await file.arrayBuffer()).toString("utf8");
  if (parseGpxTrackPoints(text).length === 0) return `«${file.name}»: nessun punto con coordinate trovato nella traccia.`;
  return null;
}

/** Valida e salva i file GPX di un volo. Lancia un errore se uno non è valido (prima di scrivere). */
export async function saveGpxFiles(db: GpxDb, flightId: string, files: File[]) {
  const saved: { id: string; name: string; size: number }[] = [];
  for (const file of files) {
    const error = await validateGpxFile(file);
    if (error) throw new Error(error);
  }
  for (const file of files) {
    const content = Buffer.from(await file.arrayBuffer());
    const row = await db.flightGpxFile.create({
      data: {
        flightId,
        name: file.name,
        contentType: file.type || "application/gpx+xml",
        size: content.byteLength,
        content,
      },
      select: { id: true, name: true, size: true },
    });
    saved.push(row);
  }
  return saved;
}
