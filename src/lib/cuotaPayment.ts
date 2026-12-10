import { cuotasApi } from "../api/endpoints";

export const MAX_COMPROBANTE_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB

export function getFileKey(file: File): string {
  return `${file.name}:${file.size}:${file.lastModified}`;
}

export function validateComprobanteFiles(
  files: File[],
  formapago: string,
  alreadyUploadedCount: number = 0,
): string | null {
  if (formapago === "Transferencia" && files.length === 0 && alreadyUploadedCount === 0) {
    return "Debe adjuntar al menos un comprobante de pago (PDF) para continuar con transferencia.";
  }

  for (const file of files) {
    const isPdfMime = file.type === "application/pdf";
    const isPdfName = file.name.toLowerCase().endsWith(".pdf");
    if (!isPdfMime && !isPdfName) {
      return `El archivo "${file.name}" no es un PDF válido. Solo se permite PDF.`;
    }
    if (file.size > MAX_COMPROBANTE_SIZE_BYTES) {
      return `El archivo "${file.name}" supera el tamaño máximo permitido de 10 MB.`;
    }
  }

  return null;
}

export interface PayCuotaOptions {
  idcuota: number;
  files: File[];
  formapago: string;
  uploadedKeys?: Set<string>;
  onStateStale?: () => void | Promise<void>;
}

/**
 * Ejecuta el pago de una cuota garantizando que:
 * 1. Se validen los comprobantes localmente antes de cualquier request.
 * 2. Se verifique en el backend que la cuota no esté ya pagada antes de subir archivos.
 * 3. Se suban los comprobantes ANTES de marcar la cuota como pagada (evitando cuotas
 *    pagadas sin comprobante y el error "Esta cuota ya está pagada" al reintentar).
 * 4. Si se reintenta tras un fallo parcial con múltiples archivos, no se duplican
 *    los archivos ya subidos en la misma sesión del modal.
 */
export async function payCuotaWithComprobantes({
  idcuota,
  files,
  formapago,
  uploadedKeys,
  onStateStale,
}: PayCuotaOptions): Promise<void> {
  const uploaded = uploadedKeys ?? new Set<string>();
  const pendingFiles = files.filter((file) => !uploaded.has(getFileKey(file)));

  const validationError = validateComprobanteFiles(pendingFiles, formapago, uploaded.size);
  if (validationError) {
    throw new Error(validationError);
  }

  // Verificar estado actual antes de subir archivos para evitar comprobantes huérfanos
  // y refrescar la UI si la cuota ya había sido pagada.
  const currentCuota = await cuotasApi.getById(idcuota);
  if (!currentCuota) {
    await onStateStale?.();
    throw new Error("Cuota no encontrada");
  }
  if (Number(currentCuota.estado) === 2) {
    await onStateStale?.();
    throw new Error("Esta cuota ya está pagada");
  }

  // Subir comprobantes primero: si falla la subida, la cuota sigue impaga y se puede reintentar.
  for (const file of pendingFiles) {
    await cuotasApi.uploadComprobante(idcuota, file);
    uploaded.add(getFileKey(file));
  }

  // Confirmar pago únicamente cuando todos los comprobantes se subieron correctamente.
  try {
    await cuotasApi.pagar(idcuota, formapago);
  } catch (err) {
    await onStateStale?.();
    throw err;
  }
}

export interface PayMultipleCuotasOptions {
  ids: number[];
  files: File[];
  formapago: string;
  uploadedKeys?: Set<string>;
  payFn: (ids: number[], formapago: string) => Promise<any>;
  onStateStale?: () => void | Promise<void>;
}

/**
 * Ejecuta el pago múltiple validando estado y subiendo comprobantes antes de pagar.
 */
export async function payMultipleCuotasWithComprobantes({
  ids,
  files,
  formapago,
  uploadedKeys,
  payFn,
  onStateStale,
}: PayMultipleCuotasOptions): Promise<void> {
  if (ids.length === 0) {
    throw new Error("Debe seleccionar al menos una cuota para pagar.");
  }

  const uploaded = uploadedKeys ?? new Set<string>();
  const pendingFiles = files.filter((file) => !uploaded.has(getFileKey(file)));

  const validationError = validateComprobanteFiles(pendingFiles, formapago, uploaded.size);
  if (validationError) {
    throw new Error(validationError);
  }

  // Verificar que ninguna cuota seleccionada esté ya pagada antes de subir comprobantes.
  const currentCuotas = await Promise.all(ids.map((id) => cuotasApi.getById(id)));
  const alreadyPaid = currentCuotas.filter((c) => c && Number(c.estado) === 2);
  if (alreadyPaid.length > 0) {
    await onStateStale?.();
    const nums = alreadyPaid.map((c) => `#${c!.nrocuota}`).join(", ");
    throw new Error(
      alreadyPaid.length === 1
        ? `La cuota ${nums} ya está pagada. Se actualizó el listado.`
        : `Las cuotas ${nums} ya están pagadas. Se actualizó el listado.`,
    );
  }

  // Subir comprobantes a la primera cuota ANTES de confirmar los pagos.
  const firstQuotaId = ids[0];
  for (const file of pendingFiles) {
    await cuotasApi.uploadComprobante(firstQuotaId, file);
    uploaded.add(getFileKey(file));
  }

  const resultado = await payFn(ids, formapago);
  if (resultado && typeof resultado.fallidas === "number" && resultado.fallidas > 0) {
    await onStateStale?.();
    const errores = (resultado.resultados || [])
      .filter((r: any) => r?.error)
      .map((r: any) => r.error);
    throw new Error(
      errores.length > 0
        ? `No se pudieron procesar ${resultado.fallidas} cuota(s): ${errores.join("; ")}`
        : `No se pudieron procesar ${resultado.fallidas} cuota(s).`,
    );
  }
}
