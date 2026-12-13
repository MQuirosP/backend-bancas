import prisma from "../../core/prismaClient";
import logger from "../../core/logger";
import { config } from "../../config";
import { getRedisClient, getRedisSalesClient, isRedisAvailable, isRedisSalesAvailable, markRedisError } from "../../core/redisClient";
import { SocketService } from "../../core/socket.service";
import { tz } from "../../utils/timezone";
import { Role } from "../../generated/prisma/client";
import { CACHE_TTL_SECONDS, CACHE_TTL_MS } from "../../config/cache.constants";

export type CreditStatus = "NORMAL" | "WARNING" | "BLOCKED" | "EXCEEDED_ALERT_ONLY";

export interface ValidateAndReserveResult {
  code: "OK" | "BLOCKED";
  projected: number;
  percentage: number;
  status: CreditStatus;
  limit?: number | null;
  failOpen?: boolean;
  degraded?: boolean;
}

export interface HydratedCreditState {
  limit: number | null;
  threshold: number;
  blockMode: boolean;
  baseBalance: number;
  openBySorteo: Record<string, number>;
  status: CreditStatus;
  bancaId: string | null;
  ventanaId: string | null;
  isActive?: boolean;
  updatedAt?: string;
}

export interface CreditStatusItem {
  vendedorId: string;
  creditLimit: number | null;
  effectiveBalance: number;
  percentageUsed: number;
  status: CreditStatus;
  updatedAt: string;
}

export interface CreditStatusResponse {
  enabled: boolean;
  items: CreditStatusItem[];
  truncated?: boolean;
}

const DEFAULT_TTL_SECONDS = CACHE_TTL_SECONDS.MASTER_ENTITY_24H; // 24 horas (cubre la jornada operativa completa)
const REDIS_COMMAND_TIMEOUT_MS = 150; // Timeout defensivo estricto de comando Redis Fast-Path

// ─────────────────────────────────────────────────────────────────────────────
// SCRIPTS LUA ATÓMICOS
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Script Lua: Valida topes y reserva atómicamente la venta en Redis.
 * Redondea a 2 decimales antes de comparar con el tope.
 * Para vendedores sin tope (-1), no reserva nada en open_by_sorteo.
 * BLOCKED refleja que el intento fue rechazado por alcanzar el tope de caja.
 * KEYS[1]: cfg key (vendedor:{id}:credit:cfg)
 * KEYS[2]: base key (vendedor:{id}:credit:base)
 * KEYS[3]: open_by_sorteo key (vendedor:{id}:credit:open_by_sorteo)
 * ARGV[1]: sorteoId
 * ARGV[2]: netAmount (monto neto de la venta a reservar)
 * ARGV[3]: defaultTTL (segundos)
 * Retorno: { code, projected, percentage, newStatus, oldStatus }
 */
export const CHECK_AND_RESERVE_LUA = `
if redis.call('exists', KEYS[1]) == 0 or redis.call('exists', KEYS[2]) == 0 then
  return {'NEEDS_HYDRATION', '0', '0', 'UNKNOWN', 'UNKNOWN'}
end

local base = tonumber(redis.call('get', KEYS[2])) or 0
local open_vals = redis.call('hvals', KEYS[3])
local open_total = 0
for _, val in ipairs(open_vals) do
  open_total = open_total + (tonumber(val) or 0)
end

local inc = tonumber(ARGV[2]) or 0
-- Redondeo defensivo a 2 decimales antes de comparar
local projected = math.floor((base + open_total + inc) * 100 + 0.5) / 100

local limit = tonumber(redis.call('hget', KEYS[1], 'limit'))
if not limit then
  return {'NEEDS_HYDRATION', '0', '0', 'UNKNOWN', 'UNKNOWN'}
end

local threshold = tonumber(redis.call('hget', KEYS[1], 'threshold')) or 80
local blockMode = tonumber(redis.call('hget', KEYS[1], 'blockMode')) or 1
local oldStatus = redis.call('hget', KEYS[1], 'status') or 'NORMAL'
local ttl = tonumber(ARGV[3]) or 86400

-- Caso 1: Vendedor sin límite (sentinela -1): NO reserva nada en open_by_sorteo
if limit == -1 then
  redis.call('hset', KEYS[1], 'status', 'NORMAL')
  redis.call('expire', KEYS[1], ttl)
  redis.call('expire', KEYS[2], ttl)
  return {'OK', tostring(projected), '0', 'NORMAL', oldStatus}
end

local pct = 0
if limit > 0 then
  pct = math.floor(((projected / limit) * 100) * 100 + 0.5) / 100
end

-- Caso 2: Excede el límite
if projected > limit then
  if blockMode == 1 then
    -- Modo Bloqueo estricto: NO reserva en open_by_sorteo.
    -- El intento es rechazado porque superaría el límite de caja.
    -- Retornamos el saldo real actual (base + open_total) sin el incremento rechazado.
    local current_bal = math.floor((base + open_total) * 100 + 0.5) / 100
    local current_pct = 0
    if limit > 0 then
      current_pct = math.floor(((current_bal / limit) * 100) * 100 + 0.5) / 100
    end
    -- Solo si el saldo real preexistente ya alcanzaba o superaba el límite, corresponde marcar BLOCKED en Redis
    local effective_status = oldStatus
    if current_bal >= limit then
      effective_status = 'BLOCKED'
      redis.call('hset', KEYS[1], 'status', 'BLOCKED')
    end
    redis.call('expire', KEYS[1], ttl)
    redis.call('expire', KEYS[2], ttl)
    redis.call('expire', KEYS[3], ttl)
    return {'BLOCKED', tostring(current_bal), tostring(current_pct), effective_status, oldStatus}
  else
    -- Modo Alerta solamente: SÍ reserva pero marca estado
    redis.call('hincrbyfloat', KEYS[3], ARGV[1], inc)
    redis.call('hset', KEYS[1], 'status', 'EXCEEDED_ALERT_ONLY')
    redis.call('expire', KEYS[1], ttl)
    redis.call('expire', KEYS[2], ttl)
    redis.call('expire', KEYS[3], ttl)
    return {'OK', tostring(projected), tostring(pct), 'EXCEEDED_ALERT_ONLY', oldStatus}
  end
end

-- Caso 3: Supera o iguala el umbral de alerta (advertencia)
if projected >= (limit * threshold / 100) then
  redis.call('hincrbyfloat', KEYS[3], ARGV[1], inc)
  redis.call('hset', KEYS[1], 'status', 'WARNING')
  redis.call('expire', KEYS[1], ttl)
  redis.call('expire', KEYS[2], ttl)
  redis.call('expire', KEYS[3], ttl)
  return {'OK', tostring(projected), tostring(pct), 'WARNING', oldStatus}
end

-- Caso 4: Operación normal
redis.call('hincrbyfloat', KEYS[3], ARGV[1], inc)
redis.call('hset', KEYS[1], 'status', 'NORMAL')
redis.call('expire', KEYS[1], ttl)
redis.call('expire', KEYS[2], ttl)
redis.call('expire', KEYS[3], ttl)
return {'OK', tostring(projected), tostring(pct), 'NORMAL', oldStatus}
`;

/**
 * Script Lua: Reemplazo atómico de base y open_by_sorteo para evitar carreras en updateBaseBalance.
 * KEYS[1]: base key (vendedor:{id}:credit:base)
 * KEYS[2]: open key (vendedor:{id}:credit:open_by_sorteo)
 * KEYS[3]: cfg key (vendedor:{id}:credit:cfg)
 * ARGV[1]: newBase
 * ARGV[2]: pairCount (número de pares key/value para open_by_sorteo)
 * ARGV[3]: newStatus
 * ARGV[4]: ttl
 * ARGV[5..]: sorteoId_1, amt_1, sorteoId_2, amt_2...
 */
export const ATOMIC_UPDATE_BASE_AND_OPEN_LUA = `
local ttl = tonumber(ARGV[4]) or 86400
local newBase = ARGV[1]
local pairCount = tonumber(ARGV[2]) or 0
local newStatus = ARGV[3]

-- 1. Actualizar base
redis.call('set', KEYS[1], newBase, 'EX', ttl)

-- 2. Limpiar y reconstruir open_by_sorteo atómicamente
redis.call('del', KEYS[2])
if pairCount > 0 then
  for i = 1, pairCount do
    local k = ARGV[4 + (i - 1) * 2 + 1]
    local v = ARGV[4 + (i - 1) * 2 + 2]
    redis.call('hset', KEYS[2], k, v)
  end
  redis.call('expire', KEYS[2], ttl)
end

-- 3. Actualizar status en cfg
local oldStatus = redis.call('hget', KEYS[3], 'status') or 'NORMAL'
redis.call('hset', KEYS[3], 'status', newStatus)
redis.call('expire', KEYS[3], ttl)

return oldStatus
`;

/**
 * Script Lua: Compensa o decrementa una reserva previa si la transacción falló o se anuló un ticket.
 * KEYS[1]: open_by_sorteo key
 * ARGV[1]: sorteoId
 * ARGV[2]: netAmount (monto neto a restar)
 */
export const COMPENSATE_LUA = `
local cur = tonumber(redis.call('hget', KEYS[1], ARGV[1])) or 0
local dec = tonumber(ARGV[2]) or 0
local new_val = cur - dec
if new_val <= 0.001 then
  redis.call('hdel', KEYS[1], ARGV[1])
else
  redis.call('hset', KEYS[1], ARGV[1], tostring(new_val))
end
return 'OK'
`;

/**
 * Helper con timeout defensivo para promesas asíncronas con limpieza de temporizador.
 */
function withTimeout<T>(promise: Promise<T>, ms: number, errCode: string): Promise<T> {
  let timer: NodeJS.Timeout;
  return Promise.race([
    promise.then((res) => {
      clearTimeout(timer);
      return res;
    }),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(errCode)), ms);
    }),
  ]);
}

interface DegradedApproval {
  amount: number;
  timestamp: number;
}

interface DegradedVendorCache {
  baseBalance: number;
  openSalesTotal: number;
  effectiveBalanceAtQuery: number;
  queryStartTime: number;
  expiresAt: number;
  limit: number | null;
  threshold: number;
  blockMode: boolean;
  status: CreditStatus;
  pendingDeltas: DegradedApproval[];
}

export class VendorCreditService {
  // Mapa de coalescencia en memoria para hidratación single-flight por vendedor (deduplicación de promesas)
  private static inFlightHydrations = new Map<string, Promise<HydratedCreditState>>();
  private static get hydrationLocks() {
    return this.inFlightHydrations;
  }

  // Mapa de coalescencia en memoria para consultas mono-ID de crédito (SingleFlight en /status/me)
  private static singleStatusInFlight = new Map<string, Promise<CreditStatusResponse>>();

  // Contador global de eventos fail-open
  private static failOpenCounter = 0;

  // Estado y caché en memoria para modo degradado (Fallback Nivel 2 y 3)
  private static degradedCache = new Map<string, DegradedVendorCache>();
  private static vendorDegradedMutexes = new Map<string, Promise<void>>();
  private static isDegradedMode = false;
  private static degradedModeEnteredAt = 0;
  private static degradedDecisionsCount = 0;
  private static vendorsApprovedInDegradedMode = new Set<string>();

  // Marcador en memoria del proceso de sorteos en evaluación
  private static inMemoryEvaluatingSorteos = new Map<string, number>();

  static getFailOpenCount(): number {
    return this.failOpenCounter;
  }

  static resetFailOpenCount(): void {
    this.failOpenCounter = 0;
  }

  static getDegradedDecisionsCount(): number {
    return this.degradedDecisionsCount;
  }

  static isDegraded(): boolean {
    return this.isDegradedMode;
  }

  static resetDegradedState(): void {
    this.isDegradedMode = false;
    this.degradedModeEnteredAt = 0;
    this.degradedDecisionsCount = 0;
    this.vendorsApprovedInDegradedMode.clear();
    this.degradedCache.clear();
    this.inMemoryEvaluatingSorteos.clear();
  }

  static enterDegradedMode(reason: string): void {
    if (this.isDegradedMode) return;
    this.isDegradedMode = true;
    this.degradedModeEnteredAt = Date.now();
    logger.warn({
      layer: "credit",
      action: "CREDIT_DEGRADED_MODE_ENTERED",
      payload: {
        reason,
        timestamp: new Date(this.degradedModeEnteredAt).toISOString(),
      },
    });
  }

  static async exitDegradedMode(): Promise<void> {
    if (!this.isDegradedMode) return;
    const durationMs = Date.now() - this.degradedModeEnteredAt;
    const decisionsCount = this.degradedDecisionsCount;
    const vendorsToRecover = Array.from(this.vendorsApprovedInDegradedMode);

    this.isDegradedMode = false;
    this.degradedModeEnteredAt = 0;
    this.vendorsApprovedInDegradedMode.clear();
    this.degradedCache.clear();

    logger.info({
      layer: "credit",
      action: "CREDIT_DEGRADED_MODE_EXITED",
      payload: {
        durationMs,
        decisionsCount,
        vendorsRecoveredCount: vendorsToRecover.length,
      },
    });

    // Invalida en Redis las claves de los vendedores que fueron aprobados en modo degradado
    // para forzar rehidratación limpia y evitar subconteo
    for (const vId of vendorsToRecover) {
      try {
        await this.invalidateKeys(vId);
      } catch (err: any) {
        logger.warn({
          layer: "credit",
          action: "RECOVERY_INVALIDATE_ERROR",
          payload: { vendedorId: vId, error: err?.message || String(err) },
        });
      }
    }
  }

  private static async withVendorDegradedMutex<T>(
    vendedorId: string,
    fn: () => Promise<T>
  ): Promise<T> {
    const prev = this.vendorDegradedMutexes.get(vendedorId) || Promise.resolve();
    let release: () => void = () => {};
    const current = new Promise<void>((resolve) => { release = resolve; });
    this.vendorDegradedMutexes.set(vendedorId, prev.then(() => current, () => current));
    try {
      await prev;
      return await fn();
    } finally {
      release();
      if (this.vendorDegradedMutexes.get(vendedorId) === current) {
        this.vendorDegradedMutexes.delete(vendedorId);
      }
    }
  }

  private static getKeys(vendedorId: string) {
    return {
      cfg: `vendedor:${vendedorId}:credit:cfg`,
      base: `vendedor:${vendedorId}:credit:base`,
      open: `vendedor:${vendedorId}:credit:open_by_sorteo`,
    };
  }

  private static readonly EVALUATING_SORTEOS_KEY = "sorteos:evaluating";
  private static readonly BLOCKED_DEBOUNCE_MS = 15000;
  private static lastBlockedEmitTime = new Map<string, number>();
  private static listScopeCache = new Map<string, { data: CreditStatusResponse; expiresAt: number }>();

  /**
   * Función pura para cálculo determinista de CreditStatus según los bordes de negocio:
   * 1. Sin límite (limit === null o limit <= 0): siempre 'NORMAL'.
   * 2. effectiveBalance > creditLimit:
   *    - Si creditBlockMode es true => 'BLOCKED'.
   *    - Si creditBlockMode es false => 'EXCEEDED_ALERT_ONLY'.
   * 3. effectiveBalance >= (creditLimit * creditAlertThreshold) / 100 => 'WARNING'.
   * 4. En cualquier otro caso => 'NORMAL'.
   */
  static computeCreditStatus(
    effectiveBalance: number,
    creditLimit: number | null | undefined,
    creditAlertThreshold: number = 80,
    creditBlockMode: boolean = true
  ): CreditStatus {
    if (creditLimit === null || creditLimit === undefined || creditLimit <= 0) {
      return "NORMAL";
    }

    if (effectiveBalance > creditLimit) {
      return creditBlockMode ? "BLOCKED" : "EXCEEDED_ALERT_ONLY";
    }

    if (effectiveBalance >= (creditLimit * creditAlertThreshold) / 100) {
      return "WARNING";
    }

    return "NORMAL";
  }

  /**
   * Marca un sorteo como 'en evaluación' en memoria del proceso y en Redis antes de invocar fn_evaluate_sorteo.
   * Utiliza un Sorted Set con timestamp de expiración (TTL configurable, default 15 min / 900s).
   * Mantiene el estado en memoria para modo degradado (límite en despliegue multi-instancia: local al proceso).
   */
  static async markSorteoEvaluating(sorteoId: string): Promise<void> {
    const ttlSec = config.creditLimit.evaluatingSorteoTtlSeconds || 900;
    const expiresAt = Date.now() + ttlSec * 1000;
    this.inMemoryEvaluatingSorteos.set(sorteoId, expiresAt);

    if (!config.creditLimit.enabled || !isRedisAvailable()) return;
    const redis = getRedisClient();
    if (!redis) return;
    try {
      await redis.zadd(this.EVALUATING_SORTEOS_KEY, expiresAt, sorteoId);
      await redis.expire(this.EVALUATING_SORTEOS_KEY, ttlSec * 2);
    } catch (err: any) {
      markRedisError("VendorCreditService.markSorteoEvaluating");
    }
  }

  /**
   * Desmarca un sorteo como 'en evaluación' una vez completada la sincronización contable y reconciliación.
   */
  static async unmarkSorteoEvaluating(sorteoId: string): Promise<void> {
    this.inMemoryEvaluatingSorteos.delete(sorteoId);

    if (!config.creditLimit.enabled || !isRedisAvailable()) return;
    const redis = getRedisClient();
    if (!redis) return;
    try {
      await redis.zrem(this.EVALUATING_SORTEOS_KEY, sorteoId);
    } catch (err: any) {
      markRedisError("VendorCreditService.unmarkSorteoEvaluating");
    }
  }

  /**
   * Obtiene la lista de sorteos actualmente en proceso de evaluación purgando automáticamente expirados.
   * Fusiona el marcador en memoria del proceso con Redis (o solo memoria si Redis no está disponible).
   */
  static async getEvaluatingSorteoIds(): Promise<string[]> {
    const now = Date.now();
    for (const [id, exp] of this.inMemoryEvaluatingSorteos.entries()) {
      if (exp <= now) this.inMemoryEvaluatingSorteos.delete(id);
    }
    const inMemIds = Array.from(this.inMemoryEvaluatingSorteos.keys());

    if (!config.creditLimit.enabled || !isRedisAvailable()) return inMemIds;
    const redis = getRedisClient();
    if (!redis) return inMemIds;
    try {
      await redis.zremrangebyscore(this.EVALUATING_SORTEOS_KEY, "-inf", now);
      const redisIds = await redis.zrangebyscore(this.EVALUATING_SORTEOS_KEY, now, "+inf");
      const merged = new Set([...inMemIds, ...(redisIds || [])]);
      return Array.from(merged);
    } catch (err: any) {
      markRedisError("VendorCreditService.getEvaluatingSorteoIds");
      return inMemIds;
    }
  }

  /**
   * Consulta las ventas abiertas no consolidadas para un vendedor dentro de la ventana de fechas.
   * windowDate se normaliza a string 'YYYY-MM-DD' en hora de Costa Rica para evitar conversiones UTC/local en PostgreSQL.
   */
  static async fetchOpenSales(
    vendedorId: string,
    windowDate: Date | string
  ): Promise<Array<{ sorteoId: string; netAmount: string | number }>> {
    const windowDateStr = typeof windowDate === "string" ? windowDate : tz.toDateStr(windowDate);
    const evaluatingIds = await this.getEvaluatingSorteoIds();

    if (evaluatingIds && evaluatingIds.length > 0) {
      return prisma.$queryRaw<Array<{ sorteoId: string; netAmount: string | number }>>`
        SELECT 
          t."sorteoId"::text AS "sorteoId",
          COALESCE(SUM(
            j.amount - CASE WHEN j."commissionOrigin" = 'USER' THEN j."commissionAmount" ELSE 0 END
          ), 0)::numeric AS "netAmount"
        FROM "Ticket" t
        INNER JOIN "Sorteo" s ON s.id = t."sorteoId"
        INNER JOIN "Jugada" j ON j."ticketId" = t.id
        WHERE t."vendedorId" = ${vendedorId}::uuid
          AND t."businessDate" >= CAST(${windowDateStr} AS date)
          AND t."status" NOT IN ('CANCELLED'::"TicketStatus", 'EXCLUDED'::"TicketStatus")
          AND t."isActive" = true
          AND t."deletedAt" IS NULL
          AND (s."status" <> 'EVALUATED'::"SorteoStatus" OR s.id = ANY(${evaluatingIds}::uuid[]))
          AND s."deletedAt" IS NULL
          AND j."isActive" = true
          AND j."deletedAt" IS NULL
        GROUP BY t."sorteoId"
      `;
    }

    return prisma.$queryRaw<Array<{ sorteoId: string; netAmount: string | number }>>`
      SELECT 
        t."sorteoId"::text AS "sorteoId",
        COALESCE(SUM(
          j.amount - CASE WHEN j."commissionOrigin" = 'USER' THEN j."commissionAmount" ELSE 0 END
        ), 0)::numeric AS "netAmount"
      FROM "Ticket" t
      INNER JOIN "Sorteo" s ON s.id = t."sorteoId"
      INNER JOIN "Jugada" j ON j."ticketId" = t.id
      WHERE t."vendedorId" = ${vendedorId}::uuid
        AND t."businessDate" >= CAST(${windowDateStr} AS date)
        AND t."status" NOT IN ('CANCELLED'::"TicketStatus", 'EXCLUDED'::"TicketStatus")
        AND t."isActive" = true
        AND t."deletedAt" IS NULL
        AND s."status" <> 'EVALUATED'::"SorteoStatus"
        AND s."deletedAt" IS NULL
        AND j."isActive" = true
        AND j."deletedAt" IS NULL
      GROUP BY t."sorteoId"
    `;
  }

  /**
   * Valida el crédito disponible y reserva el monto en Redis de manera atómica (Pre-vuelo).
   * El timeout estricto de 250ms aplica EXCLUSIVAMENTE a la ejecución del comando Redis.
   * Si Redis no está disponible o falla, aplica FALLBACK ESCALONADO:
   *  - Nivel 2: Cálculo desde PostgreSQL (pool general) con caché en proceso y delta tracking.
   *  - Nivel 3: Fail-open defensivo con log de error y contador si PostgreSQL también falla o excede timeout.
   */
  static async validateAndReserve(
    vendedorId: string,
    sorteoId: string,
    netAmount: number
  ): Promise<ValidateAndReserveResult> {
    if (!config.creditLimit.enabled) {
      return { code: "OK", projected: 0, percentage: 0, status: "NORMAL" };
    }

    // Si Redis no está disponible o cliente en estado terminal, entrar a modo degradado (Nivel 2)
    if (!isRedisSalesAvailable()) {
      this.enterDegradedMode("Redis client not available");
      return this.validateAndReserveDegraded(vendedorId, sorteoId, netAmount);
    }

    const redis = getRedisSalesClient();
    if (!redis) {
      this.enterDegradedMode("Redis client is null");
      return this.validateAndReserveDegraded(vendedorId, sorteoId, netAmount);
    }

    // Si estábamos en modo degradado y Redis volvió a funcionar, recuperar e invalidar claves viejas
    if (this.isDegradedMode) {
      await this.exitDegradedMode();
    }

    const { cfg, base, open } = this.getKeys(vendedorId);

    // Ejecuta el script Lua de validación y reserva con timeout aislado de 250ms en Redis
    const executeRedisCommand = async (): Promise<[string, string, string, CreditStatus, CreditStatus]> => {
      try {
        const raw = await withTimeout(
          redis.eval(
            CHECK_AND_RESERVE_LUA,
            3,
            cfg,
            base,
            open,
            sorteoId,
            netAmount.toString(),
            DEFAULT_TTL_SECONDS.toString()
          ),
          REDIS_COMMAND_TIMEOUT_MS,
          "REDIS_COMMAND_TIMEOUT"
        );
        return raw as [string, string, string, CreditStatus, CreditStatus];
      } catch (err: any) {
        markRedisError("VendorCreditService.validateAndReserve.command");
        throw err;
      }
    };

    try {
      let [code, projectedStr, percentageStr, status, oldStatus] = await executeRedisCommand();

      // Si Redis requiere hidratación previa desde BD
      if (code === "NEEDS_HYDRATION") {
        const hydrationTimeoutMs = config.creditLimit.hydrationTimeoutMs || 1000;
        let hydrated: HydratedCreditState;
        try {
          hydrated = await withTimeout(
            this.hydrate(vendedorId),
            hydrationTimeoutMs,
            "DB_HYDRATION_TIMEOUT"
          );
        } catch (hydrationErr: any) {
          logger.warn({
            layer: "credit",
            action: "HYDRATION_FAILED_ENTERING_DEGRADED",
            payload: { vendedorId, error: hydrationErr?.message },
          });
          this.enterDegradedMode("Hydration failed");
          return this.validateAndReserveDegraded(vendedorId, sorteoId, netAmount);
        }

        // Reintentar comando Redis tras hidratación exitosa UNA vez
        try {
          const retryResult = await executeRedisCommand();
          [code, projectedStr, percentageStr, status, oldStatus] = retryResult;
        } catch (retryErr: any) {
          logger.warn({
            layer: "credit",
            action: "REDIS_RETRY_FAILED_ENTERING_DEGRADED",
            payload: { vendedorId, error: retryErr?.message },
          });
          this.enterDegradedMode("Redis retry after hydration failed");
          return this.validateAndReserveDegraded(vendedorId, sorteoId, netAmount);
        }

        // Si aún así no devuelve OK o BLOCKED (código no terminal o NEEDS_HYDRATION persistente):
        // Evaluar con computeCreditStatus sobre los datos recién hidratados y aplicar el bloqueo según el modo
        if (code !== "OK" && code !== "BLOCKED") {
          logger.warn({
            layer: "credit",
            action: "REDIS_RETRY_NON_TERMINAL_CODE",
            payload: {
              vendedorId,
              sorteoId,
              code,
              retryResult: [code, projectedStr, percentageStr, status, oldStatus],
            },
          });
          const openTotalHydrated = Object.values(hydrated.openBySorteo).reduce((a, b) => a + b, 0);
          const currentBal = Math.round((hydrated.baseBalance + openTotalHydrated) * 100) / 100;
          const currentPct = hydrated.limit && hydrated.limit > 0
            ? Math.round(((currentBal / hydrated.limit) * 100) * 100) / 100
            : 0;
          const projected = Math.round((currentBal + netAmount) * 100) / 100;
          const percentage = hydrated.limit && hydrated.limit > 0
            ? Math.round(((projected / hydrated.limit) * 100) * 100) / 100
            : 0;
          const fallbackStatus = this.computeCreditStatus(
            projected,
            hydrated.limit,
            hydrated.threshold,
            hydrated.blockMode
          );
          const finalCode: "OK" | "BLOCKED" = fallbackStatus === "BLOCKED" ? "BLOCKED" : "OK";
          return {
            code: finalCode,
            projected: finalCode === "BLOCKED" ? currentBal : projected,
            percentage: finalCode === "BLOCKED" ? currentPct : percentage,
            status: finalCode === "BLOCKED" && currentBal < (hydrated.limit || 0) ? hydrated.status : fallbackStatus,
            limit: hydrated.limit,
          };
        }
      }

      // Validar lista cerrada de códigos ("OK" o "BLOCKED")
      if (code !== "OK" && code !== "BLOCKED") {
        logger.error({
          layer: "credit",
          action: "UNEXPECTED_REDIS_RETURN_CODE",
          payload: { vendedorId, sorteoId, code },
        });
        this.enterDegradedMode(`Unexpected code: ${code}`);
        return this.validateAndReserveDegraded(vendedorId, sorteoId, netAmount);
      }

      const projected = parseFloat(projectedStr) || 0;
      const percentage = parseFloat(percentageStr) || 0;

      // Leer límite configurado para adjuntar a creditInfo
      let limit: number | null = null;
      try {
        const lStr = await redis.hget(cfg, "limit");
        if (lStr && lStr !== "-1") limit = parseFloat(lStr);
      } catch {}

      // Si la reserva fue rechazada (BLOCKED):
      // NO se reservó saldo en Redis ni se creará ticket en PostgreSQL.
      // El saldo real NO cambió. Por lo tanto, ESTRICTAMENTE PROHIBIDO emitir
      // broadcast por WebSocket: la respuesta HTTP (409) informará al cliente directamente.
      // Emitir broadcast aquí causaría que la app muestre un saldo fantasma que nunca existió.
      if (code === "BLOCKED") {
        return {
          code: "BLOCKED",
          projected,
          percentage,
          status,
          limit,
        };
      }

      // Emitir WebSocket ÚNICAMENTE ante transición de estado en reservas exitosas ("OK")
      if (status !== oldStatus) {
        this.emitCreditStatusChanged(vendedorId, projected, percentage, status).catch(() => {});
      }

      return {
        code: "OK",
        projected,
        percentage,
        status,
        limit,
      };
    } catch (err: any) {
      markRedisError("VendorCreditService.validateAndReserve.failOpen");
      this.enterDegradedMode(err?.message || "Redis command failed or timed out");
      return this.validateAndReserveDegraded(vendedorId, sorteoId, netAmount);
    }
  }

  static async resolveDegradedFallback(
    vendedorId: string,
    sorteoId: string,
    netAmount: number,
    reason: string
  ): Promise<ValidateAndReserveResult> {
    this.enterDegradedMode(reason);
    return this.validateAndReserveDegraded(vendedorId, sorteoId, netAmount);
  }

  /**
   * FALLBACK ESCALONADO:
   * Nivel 2: Cálculo en proceso desde PostgreSQL con pool general, caché corta (2-5s) y delta tracking.
   * Nivel 3: Fail-Open si PostgreSQL falla o supera timeout, con log de error y contador visible.
   */
  private static async validateAndReserveDegraded(
    vendedorId: string,
    sorteoId: string,
    netAmount: number
  ): Promise<ValidateAndReserveResult> {
    return this.withVendorDegradedMutex(vendedorId, async () => {
      const now = Date.now();
      const cached = this.degradedCache.get(vendedorId);
      const ttlMs = config.creditLimit.degradedTtlMs || 3000;

      let baseBalance = 0;
      let openSalesTotal = 0;
      let effectiveBalanceAtQuery = 0;
      let limit: number | null = null;
      let threshold = 80;
      let blockMode = true;
      let bancaId: string | null = null;
      let ventanaId: string | null = null;
      let queryStartTime = now;
      let survivingDeltas: DegradedApproval[] = [];

      if (cached && cached.expiresAt > now) {
        // Usar estado en memoria válido del proceso
        baseBalance = cached.baseBalance;
        openSalesTotal = cached.openSalesTotal;
        effectiveBalanceAtQuery = cached.effectiveBalanceAtQuery;
        limit = cached.limit;
        threshold = cached.threshold;
        blockMode = cached.blockMode;
        survivingDeltas = cached.pendingDeltas;
      } else {
        // Requiere cálculo desde PostgreSQL (Nivel 2) con timeout corto
        queryStartTime = Date.now();
        const dbTimeoutMs = config.creditLimit.degradedDbTimeoutMs || 1000;

        try {
          const dbCalculation = async () => {
            // 1 & 2. Lectura atómica concurrente en paralelo sobre índices primarios (vendor + accountStatement)
            // Eliminando por completo fetchOpenSales() que ejecutaba agregaciones masivas en PostgreSQL.
            const todayCRStr = tz.toDateStr();
            const todayDateUTC = tz.parse(todayCRStr);

            const [vendor, lastStatement] = await Promise.all([
              prisma.user.findUnique({
                where: { id: vendedorId },
                select: {
                  id: true,
                  creditLimit: true,
                  creditAlertThreshold: true,
                  creditBlockMode: true,
                  settings: true,
                  ventanaId: true,
                  bancaId: true,
                  ventana: { select: { bancaId: true } },
                },
              }),
              prisma.accountStatement.findFirst({
                where: {
                  vendedorId,
                  date: { lte: todayDateUTC },
                },
                orderBy: { date: "desc" },
                select: { accumulatedBalance: true, date: true },
              }),
            ]);

            if (!vendor) {
              throw new Error(`Vendor ${vendedorId} not found during degraded credit check`);
            }

            const effectiveLimit = vendor.creditLimit ?? null;
            const effectiveThreshold = vendor.creditAlertThreshold ?? 80;
            const effectiveBlockMode = vendor.creditBlockMode ?? true;
            bancaId = vendor.bancaId || vendor.ventana?.bancaId || null;
            ventanaId = vendor.ventanaId || null;

            let calculatedBase = 0;
            if (lastStatement) {
              calculatedBase = lastStatement.accumulatedBalance ?? 0;
              const resetAt = (vendor.settings as any)?.balanceResetAt;
              if (resetAt && new Date(lastStatement.date).getTime() < new Date(resetAt).getTime()) {
                calculatedBase = 0;
              }
            }

            // OPTIMIZACIÓN CRÍTICA (Fase 2): NUNCA ejecutar fetchOpenSales() en el checkout.
            // La agregación histórica masiva (SUM + JOIN de tickets y jugadas) satura la base
            // de datos durante la venta. En modo degradado nos basamos en el saldo acumulado
            // más el delta local en proceso de las ventas aprobadas recientemente.
            const calculatedOpen = cached?.openSalesTotal ?? 0;

            return {
              calculatedBase,
              calculatedOpen,
              limit: effectiveLimit,
              threshold: effectiveThreshold,
              blockMode: effectiveBlockMode,
              bancaId,
              ventanaId,
            };
          };

          const dbRes = await withTimeout(
            dbCalculation(),
            dbTimeoutMs,
            "DEGRADED_DB_TIMEOUT"
          );

          baseBalance = dbRes.calculatedBase;
          openSalesTotal = dbRes.calculatedOpen;
          effectiveBalanceAtQuery = Math.round((baseBalance + openSalesTotal) * 100) / 100;
          limit = dbRes.limit;
          threshold = dbRes.threshold;
          blockMode = dbRes.blockMode;
          bancaId = dbRes.bancaId;
          ventanaId = dbRes.ventanaId;

          // EVITAR DOBLE CONTEO (src/domain/credit/vendorCredit.service.ts):
          // Descartamos del delta local cualquier ticket aprobado antes del inicio de la consulta (queryStartTime),
          // ya que esas ventas ya están incluidas en las filas leídas de PostgreSQL.
          survivingDeltas = (cached?.pendingDeltas || []).filter(
            (d) => d.timestamp >= queryStartTime
          );
        } catch (dbErr: any) {
          // NIVEL 3: Fail-Open si PostgreSQL también falla o supera el timeout
          this.failOpenCounter++;
          this.degradedDecisionsCount++;
          logger.error({
            layer: "credit",
            action: "ALERT_CREDIT_CHECK_FAIL_OPEN",
            payload: {
              vendedorId,
              sorteoId,
              netAmount,
              reason: "Degraded PostgreSQL calculation failed or timed out",
              error: dbErr?.message || String(dbErr),
              failOpenCount: this.failOpenCounter,
            },
          });
          return {
            code: "OK",
            projected: 0,
            percentage: 0,
            status: "NORMAL",
            failOpen: true,
            degraded: true,
          };
        }
      }

      // Calcular saldo proyectado sumando la base confirmada, el delta local en vuelo y la venta entrante
      const localDeltaSum = survivingDeltas.reduce((s, d) => s + d.amount, 0);
      const projected = Math.round((effectiveBalanceAtQuery + localDeltaSum + netAmount) * 100) / 100;
      const percentage = limit && limit > 0
        ? Math.round(((projected / limit) * 100) * 100) / 100
        : 0;
      const newStatus = this.computeCreditStatus(projected, limit, threshold, blockMode);
      const oldStatus = cached?.status || "NORMAL";

      this.degradedDecisionsCount++;

      const updatedCache: DegradedVendorCache = {
        baseBalance,
        openSalesTotal,
        effectiveBalanceAtQuery,
        queryStartTime,
        expiresAt: Date.now() + ttlMs,
        limit,
        threshold,
        blockMode,
        status: newStatus,
        pendingDeltas: [...survivingDeltas],
      };

      if (newStatus === "BLOCKED") {
        // En modo degradado, si el intento es rechazado, NO se añade delta local ni se aprueba la venta.
        // Solo actualizamos el estado en caché si el saldo real preexistente ya alcanzaba o superaba el límite.
        if (limit !== null && effectiveBalanceAtQuery >= limit) {
          this.degradedCache.set(vendedorId, updatedCache);
        }
        // NUNCA emitir broadcast por WebSocket: el saldo real no cambió y la respuesta HTTP informará al cliente.
        const currentPct = limit && limit > 0
          ? Math.round(((effectiveBalanceAtQuery / limit) * 100) * 100) / 100
          : 0;
        return {
          code: "BLOCKED",
          projected: effectiveBalanceAtQuery,
          percentage: currentPct,
          status: limit !== null && effectiveBalanceAtQuery >= limit ? "BLOCKED" : oldStatus,
          limit,
          degraded: true,
        };
      }

      // Venta aprobada en modo degradado: registrar delta local y marcar vendedor para recuperación
      updatedCache.pendingDeltas.push({ amount: netAmount, timestamp: Date.now() });
      this.degradedCache.set(vendedorId, updatedCache);
      this.vendorsApprovedInDegradedMode.add(vendedorId);

      if (newStatus !== oldStatus) {
        this.emitCreditStatusChanged(vendedorId, projected, percentage, newStatus, {
          limit,
          bancaId,
          ventanaId,
        }).catch(() => {});
      }

      return {
        code: "OK",
        projected,
        percentage,
        status: newStatus,
        limit,
        degraded: true,
      };
    });
  }

  /**
   * Compensa el monto reservado en Redis si la transacción interactiva en PostgreSQL falló.
   * Si la compensación falla, invalida inmediatamente las claves del vendedor y registra el error.
   */
  static async compensateReservation(
    vendedorId: string,
    sorteoId: string,
    netAmount: number
  ): Promise<void> {
    // Si hay deltas en memoria en modo degradado, compensar el delta
    const cached = this.degradedCache.get(vendedorId);
    if (cached) {
      const idx = cached.pendingDeltas.findIndex(
        (d) => Math.abs(d.amount - netAmount) < 0.01
      );
      if (idx !== -1) {
        cached.pendingDeltas.splice(idx, 1);
      }
    }

    if (!config.creditLimit.enabled || !isRedisSalesAvailable()) return;

    const redis = getRedisSalesClient();
    if (!redis) return;

    const { open } = this.getKeys(vendedorId);

    try {
      await redis.eval(COMPENSATE_LUA, 1, open, sorteoId, netAmount.toString());
      logger.debug({
        layer: "credit",
        action: "CREDIT_RESERVATION_COMPENSATED",
        payload: { vendedorId, sorteoId, netAmount },
      });

      // Si el decremento provoca transición de estado (ej: de WARNING a NORMAL), actualizar status y notificar por socket
      try {
        if (typeof redis.get === "function" && typeof redis.hgetall === "function") {
          const { cfg, base } = this.getKeys(vendedorId);
          const [baseStr, openMap, cfgData] = await Promise.all([
            redis.get(base),
            redis.hgetall(open),
            redis.hgetall(cfg),
          ]);
        if (cfgData && cfgData.limit) {
          const baseNum = parseFloat(baseStr || "0") || 0;
          const openTotal = Object.values(openMap || {}).reduce(
            (acc: number, v: any) => acc + (parseFloat(v as string) || 0),
            0
          );
          const projected = Math.round((baseNum + openTotal) * 100) / 100;
          const limit = cfgData.limit !== "-1" ? parseFloat(cfgData.limit) : null;
          const threshold = parseFloat(cfgData.threshold || "80");
          const blockMode = cfgData.blockMode === "1";
          const oldStatus = (cfgData.status as CreditStatus) || "NORMAL";
          const newStatus = this.computeCreditStatus(projected, limit, threshold, blockMode);

            if (newStatus !== oldStatus) {
              await redis.hset(cfg, "status", newStatus);
              const percentage = limit && limit > 0
                ? Math.round(((projected / limit) * 100) * 100) / 100
                : 0;
              this.emitCreditStatusChanged(vendedorId, projected, percentage, newStatus).catch(() => {});
            }
          }
        }
      } catch (stErr: any) {
        logger.warn({
          layer: "credit",
          action: "COMPENSATE_STATUS_CHECK_WARN",
          payload: { vendedorId, error: stErr?.message || String(stErr) },
        });
      }
    } catch (err: any) {
      markRedisError("VendorCreditService.compensateReservation");
      logger.error({
        layer: "credit",
        action: "COMPENSATE_RESERVATION_ERROR_INVALIDATING",
        payload: { vendedorId, sorteoId, error: err?.message || String(err) },
      });
      // En caso de fallo en compensación, invalidar claves para forzar rehidratación limpia
      await this.invalidateKeys(vendedorId).catch((invErr) => {
        logger.error({
          layer: "credit",
          action: "INVALIDATE_KEYS_AFTER_COMPENSATION_FAIL_ERROR",
          payload: { vendedorId, error: invErr?.message || String(invErr) },
        });
      });
      throw err;
    }
  }

  /**
   * Hidrata las claves de crédito del vendedor desde PostgreSQL (Single-Flight).
   * Deduplica promesas concurrentes mediante inFlightHydrations para mitigar Thundering Herd hacia PostgreSQL.
   */
  static async hydrate(vendedorId: string): Promise<HydratedCreditState> {
    if (this.inFlightHydrations.has(vendedorId)) {
      return this.inFlightHydrations.get(vendedorId)!;
    }

    const promise = (async () => {
      try {
        return await this._doHydrate(vendedorId);
      } finally {
        this.inFlightHydrations.delete(vendedorId);
      }
    })();

    this.inFlightHydrations.set(vendedorId, promise);
    return promise;
  }

  /**
   * Ejecución real de la hidratación desde PostgreSQL hacia Redis.
   */
  private static async _doHydrate(vendedorId: string): Promise<HydratedCreditState> {
    const { cfg, base, open } = this.getKeys(vendedorId);

    // 1. Obtener configuración y relaciones del vendedor
    const vendor = await prisma.user.findUnique({
      where: { id: vendedorId },
      select: {
        id: true,
        creditLimit: true,
        creditAlertThreshold: true,
        creditBlockMode: true,
        settings: true,
        ventanaId: true,
        bancaId: true,
        isActive: true,
        updatedAt: true,
        ventana: { select: { bancaId: true } },
      },
    });

    if (!vendor) {
      throw new Error(`Vendor ${vendedorId} not found during credit hydration`);
    }

    const effectiveBancaId = vendor.bancaId || vendor.ventana?.bancaId || null;
    const limit = vendor.creditLimit !== null && vendor.creditLimit !== undefined && vendor.creditLimit > 0
      ? vendor.creditLimit
      : null;
    const threshold = vendor.creditAlertThreshold ?? 80;
    const blockMode = vendor.creditBlockMode ?? true;
    const vendorUpdatedAt = vendor.updatedAt ? vendor.updatedAt.toISOString() : new Date().toISOString();
    const hasLimit = limit !== null && limit > 0;

    let baseBalance = 0;
    const openBySorteo: Record<string, number> = {};
    let totalOpen = 0;
    let projected = 0;

    // Vendedores con tope configurado (>0): cargar balances y ventas abiertas reales desde BD en paralelo
    if (hasLimit) {
      const todayCRStr = tz.toDateStr();
      const todayDateUTC = tz.parse(todayCRStr);
      const daysWindow = config.creditLimit.openSalesDaysWindow || 2;
      const windowDateUTC = new Date(todayDateUTC.getTime() - daysWindow * 24 * 60 * 60 * 1000);
      const windowDateStr = tz.toDateStr(windowDateUTC);

      // 2. Consulta concurrente a AccountStatement y fetchOpenSales
      const [lastStatement, openSales] = await Promise.all([
        prisma.accountStatement.findFirst({
          where: {
            vendedorId,
            date: { lte: todayDateUTC },
          },
          orderBy: { date: "desc" },
          select: { accumulatedBalance: true, date: true },
        }),
        this.fetchOpenSales(vendedorId, windowDateStr),
      ]);

      if (lastStatement) {
        baseBalance = lastStatement.accumulatedBalance ?? 0;

        // Respetar reset de balance si fue configurado en settings
        const resetAt = (vendor.settings as any)?.balanceResetAt;
        if (resetAt && new Date(lastStatement.date).getTime() < new Date(resetAt).getTime()) {
          baseBalance = 0;
        }
      }

      for (const row of openSales) {
        const val = parseFloat(String(row.netAmount)) || 0;
        if (val > 0) {
          openBySorteo[row.sorteoId] = val;
          totalOpen += val;
        }
      }

      projected = Math.round((baseBalance + totalOpen) * 100) / 100;
    }

    const status = hasLimit ? this.computeCreditStatus(projected, limit, threshold, blockMode) : "NORMAL";

    // 5. Guardar en Redis mediante pipeline
    if (isRedisAvailable()) {
      const redis = getRedisClient();
      if (redis) {
        const pipeline = redis.pipeline();
        pipeline.del(cfg, base, open);

        pipeline.hset(cfg, {
          limit: limit !== null ? limit.toString() : "-1",
          threshold: threshold.toString(),
          blockMode: blockMode ? "1" : "0",
          status,
          bancaId: effectiveBancaId || "",
          ventanaId: vendor.ventanaId || "",
          isActive: vendor.isActive ? "1" : "0",
          updatedAt: vendorUpdatedAt,
        });
        pipeline.expire(cfg, DEFAULT_TTL_SECONDS);

        pipeline.set(base, baseBalance.toString(), "EX", DEFAULT_TTL_SECONDS);

        if (Object.keys(openBySorteo).length > 0) {
          const stringMap: Record<string, string> = {};
          for (const [sId, amt] of Object.entries(openBySorteo)) {
            stringMap[sId] = amt.toString();
          }
          pipeline.hset(open, stringMap);
          pipeline.expire(open, DEFAULT_TTL_SECONDS);
        }

        try {
          await pipeline.exec();
        } catch (redisPipeErr: any) {
          logger.warn({
            layer: "credit",
            action: "HYDRATE_REDIS_PIPELINE_WARN",
            payload: { vendedorId, error: redisPipeErr?.message || String(redisPipeErr) },
          });
        }
      }
    }

    return {
      limit,
      threshold,
      blockMode,
      baseBalance,
      openBySorteo,
      status,
      bancaId: effectiveBancaId,
      ventanaId: vendor.ventanaId,
      isActive: vendor.isActive,
      updatedAt: vendorUpdatedAt,
    };
  }

  /**
   * Actualiza el saldo base del vendedor tras un cobro, pago o sincronización de AccountStatement.
   * Lee el último AccountStatement con date <= hoy (aplicando balanceResetAt) y recalcula
   * open_by_sorteo desde BD.
   *
   * RIESGO ACEPTADO DOCUMENTADO:
   * Durante el instante en que updateBaseBalance lee de PostgreSQL y actualiza Redis, reservas concurrentes
   * en vuelo (tickets en pre-vuelo que aún no han hecho commit en PostgreSQL) podrían ser reemplazadas
   * por el estado confirmado de BD. Este riesgo de ventana es intrínseco al modelo de caché de saldo proyectado
   * y queda acotado por la corta duración de la transacción interactiva (<20ms).
   *
   * Aplica reemplazo atómico mediante ATOMIC_UPDATE_BASE_AND_OPEN_LUA.
   */
  static async updateBaseBalance(vendedorId: string): Promise<void> {
    if (!config.creditLimit.enabled || !isRedisAvailable()) return;

    const redis = getRedisClient();
    if (!redis) return;

    const { cfg, base, open } = this.getKeys(vendedorId);

    try {
      const exists = await redis.exists(cfg);
      if (exists) {
        // Verificación rápida en Redis: si el vendedor ya está marcado con limit == -1 o <= 0, abortar inmediatamente
        try {
          const lStr = await redis.hget(cfg, "limit");
          if (lStr === "-1") {
            return;
          }
          if (lStr) {
            const parsed = parseFloat(lStr);
            if (!isNaN(parsed) && parsed <= 0) return;
          }
        } catch {}
      }

      // 1. Obtener configuración del vendedor
      const vendor = await prisma.user.findUnique({
        where: { id: vendedorId },
        select: {
          id: true,
          creditLimit: true,
          creditAlertThreshold: true,
          creditBlockMode: true,
          settings: true,
          bancaId: true,
          ventanaId: true,
        },
      });

      if (!vendor || vendor.creditLimit === null || vendor.creditLimit === undefined || vendor.creditLimit <= 0) {
        // Pre-calentar clave cfg con limit -1 para evitar futuras consultas
        await redis.hset(cfg, { limit: "-1", bancaId: vendor?.bancaId || "", ventanaId: vendor?.ventanaId || "" }).catch(() => {});
        await redis.expire(cfg, DEFAULT_TTL_SECONDS).catch(() => {});
        return;
      }

      const limit = vendor.creditLimit;
      const threshold = vendor.creditAlertThreshold ?? 80;
      const blockMode = vendor.creditBlockMode ?? true;

      // 2. Consulta concurrente a AccountStatement y fetchOpenSales
      const todayCRStr = tz.toDateStr();
      const todayDateUTC = tz.parse(todayCRStr);
      const daysWindow = config.creditLimit.openSalesDaysWindow || 2;
      const windowDateUTC = new Date(todayDateUTC.getTime() - daysWindow * 24 * 60 * 60 * 1000);
      const windowDateStr = tz.toDateStr(windowDateUTC);

      const [lastStatement, openSales] = await Promise.all([
        prisma.accountStatement.findFirst({
          where: {
            vendedorId,
            date: { lte: todayDateUTC },
          },
          orderBy: { date: "desc" },
          select: { accumulatedBalance: true, date: true },
        }),
        this.fetchOpenSales(vendedorId, windowDateStr),
      ]);

      let baseBalance = 0;
      if (lastStatement) {
        baseBalance = lastStatement.accumulatedBalance ?? 0;
        const resetAt = (vendor.settings as any)?.balanceResetAt;
        if (resetAt && new Date(lastStatement.date).getTime() < new Date(resetAt).getTime()) {
          baseBalance = 0;
        }
      }

      const openPairs: string[] = [];
      let totalOpen = 0;
      for (const row of openSales) {
        const val = parseFloat(String(row.netAmount)) || 0;
        if (val > 0) {
          openPairs.push(row.sorteoId, val.toString());
          totalOpen += val;
        }
      }

      const projected = Math.round((baseBalance + totalOpen) * 100) / 100;
      const percentage = limit && limit > 0
        ? Math.round(((projected / limit) * 100) * 100) / 100
        : 0;
      const newStatus = this.computeCreditStatus(projected, limit, threshold, blockMode);

      // 5. Reemplazo atómico en Redis mediante script Lua (evita gap entre DEL y HSET)
      const pairCount = openPairs.length / 2;
      const oldStatus = (await redis.eval(
        ATOMIC_UPDATE_BASE_AND_OPEN_LUA,
        3,
        base,
        open,
        cfg,
        baseBalance.toString(),
        pairCount.toString(),
        newStatus,
        DEFAULT_TTL_SECONDS.toString(),
        ...openPairs
      )) as CreditStatus;

      // Emitir evento si hubo transición de estado O si se liberó de un estado de bloqueo/alerta
      const wasRestricted = oldStatus === "BLOCKED" || oldStatus === "WARNING" || oldStatus === "EXCEEDED_ALERT_ONLY";
      const isLiberated = wasRestricted && (newStatus === "NORMAL" || (oldStatus === "BLOCKED" && newStatus === "WARNING"));

      if (newStatus !== oldStatus || isLiberated) {
        await this.emitCreditStatusChanged(vendedorId, projected, percentage, newStatus);
      }

      logger.info({
        layer: "credit",
        action: "BASE_BALANCE_REFRESHED",
        payload: { vendedorId, baseBalance, totalOpen, projected, oldStatus, newStatus },
      });

      try {
        const { clearStatusMeRamCache } = await import("../../api/v1/controllers/credit.controller");
        await clearStatusMeRamCache(vendedorId);
      } catch (_) {}

      // Limpiar micro-caché en memoria de listados de crédito de administrador/ventana
      this.listScopeCache.clear();
    } catch (err: any) {
      markRedisError("VendorCreditService.updateBaseBalance");
      logger.error({
        layer: "credit",
        action: "UPDATE_BASE_BALANCE_ERROR",
        payload: { vendedorId, error: err?.message || String(err) },
      });
    }
  }

  /**
   * Reconcilia un sorteo evaluado: invoca updateBaseBalance para cada vendedor con tickets
   * en el sorteo Y con creditLimit configurado (>0). Los vendedores sin tope no se tocan.
   * Se ejecuta de forma cooperativa sin bloquear el Event Loop.
   */
  static async reconcileSorteo(sorteoId: string): Promise<void> {
    if (!config.creditLimit.enabled) return;

    try {
      // 1. Desmarcar de evaluación para que fetchOpenSales ya no sume este sorteo como venta abierta
      await this.unmarkSorteoEvaluating(sorteoId).catch(() => {});

      // 2. Filtrar únicamente vendedores que tengan límite de crédito asignado
      const vendorTickets = await prisma.ticket.findMany({
        where: {
          sorteoId,
          status: { notIn: ["CANCELLED", "EXCLUDED"] },
          isActive: true,
          deletedAt: null,
          vendedor: {
            creditLimit: { not: null, gt: 0 },
          },
        },
        select: { vendedorId: true },
        distinct: ["vendedorId"],
      });

      const vendorIds = vendorTickets.map((t) => t.vendedorId).filter(Boolean) as string[];

      for (const vendedorId of vendorIds) {
        // Ceder el loop cooperativamente entre vendedores
        await new Promise((resolve) => setImmediate(resolve));
        await this.updateBaseBalance(vendedorId);
      }
    } catch (err: any) {
      logger.error({
        layer: "credit",
        action: "RECONCILE_SORTEO_ERROR",
        payload: { sorteoId, error: err?.message || String(err) },
      });
    } finally {
      await this.unmarkSorteoEvaluating(sorteoId).catch(() => {});
    }
  }

  /**
   * Gancho invocado cuando un sorteo evaluado es revertido.
   * Se ejecuta DESPUÉS de que termine la sincronización contable de la reversión.
   * Aplica únicamente a vendedores con creditLimit configurado (>0).
   */
  static async onSorteoReverted(sorteoId: string): Promise<void> {
    if (!config.creditLimit.enabled) return;

    try {
      const vendorTickets = await prisma.ticket.findMany({
        where: {
          sorteoId,
          status: { notIn: ["CANCELLED", "EXCLUDED"] },
          isActive: true,
          deletedAt: null,
          vendedor: {
            creditLimit: { not: null, gt: 0 },
          },
        },
        select: { vendedorId: true },
        distinct: ["vendedorId"],
      });

      const vendorIds = vendorTickets.map((t) => t.vendedorId).filter(Boolean) as string[];

      for (const vendedorId of vendorIds) {
        await new Promise((resolve) => setImmediate(resolve));
        await this.updateBaseBalance(vendedorId);
      }
    } catch (err: any) {
      logger.error({
        layer: "credit",
        action: "ON_SORTEO_REVERTED_ERROR",
        payload: { sorteoId, error: err?.message || String(err) },
      });
    } finally {
      await this.unmarkSorteoEvaluating(sorteoId).catch(() => {});
    }
  }

  /**
   * Precalentamiento de caché (Warmup):
   * Hidrata en Redis a todos los vendedores activos que poseen un creditLimit configurado,
   * garantizando que la primera venta del día no deba pagar la latencia de hidratación.
   */
  static async warmupCaches(): Promise<void> {
    if (!config.creditLimit.enabled || !isRedisAvailable()) return;

    try {
      const vendors = await prisma.user.findMany({
        where: {
          role: Role.VENDEDOR,
          isActive: true,
          creditLimit: { not: null, gt: 0 },
        },
        orderBy: { updatedAt: "desc" },
        select: { id: true },
      });

      logger.info({
        layer: "credit",
        action: "CREDIT_WARMUP_START",
        payload: { vendorCount: vendors.length },
      });

      // Procesar vendedores prioritariamente en batches de 10 con delay reducido a 10ms
      const CHUNK_SIZE = 10;
      const CHUNK_DELAY_MS = 10;

      for (let i = 0; i < vendors.length; i += CHUNK_SIZE) {
        const chunk = vendors.slice(i, i + CHUNK_SIZE);
        await Promise.all(
          chunk.map((v) =>
            this.hydrate(v.id).catch((err) => {
              logger.warn({
                layer: "credit",
                action: "CREDIT_WARMUP_VENDOR_ERROR",
                payload: { vendedorId: v.id, error: err?.message || String(err) },
              });
            })
          )
        );
        if (i + CHUNK_SIZE < vendors.length) {
          await new Promise((resolve) => setTimeout(resolve, CHUNK_DELAY_MS));
        }
      }

      logger.info({
        layer: "credit",
        action: "CREDIT_WARMUP_COMPLETED",
        payload: { vendorCount: vendors.length },
      });
    } catch (err: any) {
      logger.error({
        layer: "credit",
        action: "CREDIT_WARMUP_ERROR",
        payload: { error: err?.message || String(err) },
      });
    }
  }

  /**
   * Invalida las claves de Redis de un vendedor para forzar rehidratación limpia en la siguiente venta.
   */
  static async invalidateKeys(vendedorId: string): Promise<void> {
    if (!isRedisAvailable()) return;

    const redis = getRedisClient();
    if (!redis) return;

    const { cfg, base, open } = this.getKeys(vendedorId);
    try {
      await redis.del(cfg, base, open);
    } catch (err: any) {
      markRedisError("VendorCreditService.invalidateKeys");
      logger.error({
        layer: "credit",
        action: "INVALIDATE_KEYS_ERROR",
        payload: { vendedorId, error: err?.message || String(err) },
      });
      throw err;
    }
  }

  /**
   * Maneja el cambio de configuración de crédito de un vendedor (tope, umbral, modo de bloqueo).
   * Actualiza 'cfg' en caliente mediante hset y recalcula el status sin purgar 'open_by_sorteo'.
   * Emite el evento WebSocket vendor:credit_status_changed al usuario correspondiente.
   */
  static async handleCreditConfigChanged(
    vendedorId: string,
    oldConfig: {
      creditLimit?: number | null;
      creditAlertThreshold?: number | null;
      creditBlockMode?: boolean | null;
    }
  ): Promise<void> {
    if (!config.creditLimit.enabled) return;

    // 1. Obtener la nueva configuración del vendedor desde BD
    const vendor = await prisma.user.findUnique({
      where: { id: vendedorId },
      select: {
        id: true,
        creditLimit: true,
        creditAlertThreshold: true,
        creditBlockMode: true,
        isActive: true,
        updatedAt: true,
        ventanaId: true,
        bancaId: true,
        ventana: { select: { bancaId: true } },
      },
    });

    if (!vendor) return;

    // Si el usuario ya no está activo, invalidar claves y salir
    if (!vendor.isActive) {
      await this.invalidateKeys(vendedorId);
      this.listScopeCache.clear();
      return;
    }

    const { cfg, base, open } = this.getKeys(vendedorId);
    const redis = getRedisClient();
    const effectiveBancaId = vendor.bancaId || vendor.ventana?.bancaId || null;
    const limit = vendor.creditLimit ?? null;
    const threshold = vendor.creditAlertThreshold ?? 80;
    const blockMode = vendor.creditBlockMode ?? true;
    const vendorUpdatedAt = vendor.updatedAt ? vendor.updatedAt.toISOString() : new Date().toISOString();

    let newEffective = 0;
    let newPercentage = 0;
    let newStatus: CreditStatus = "NORMAL";

    if (redis && isRedisAvailable()) {
      try {
        const [baseVal, openSalesMap] = await Promise.all([
          redis.get(base),
          redis.hgetall(open),
        ]);

        const previouslyHadLimit = oldConfig.creditLimit !== null && oldConfig.creditLimit !== undefined && oldConfig.creditLimit > 0;
        const currentlyHasLimit = limit !== null && limit > 0;

        if (baseVal !== null && previouslyHadLimit && currentlyHasLimit) {
          // Redis está caliente y ambos límites son positivos: actualizar cfg en caliente conservando open_by_sorteo
          const b = parseFloat(baseVal || "0") || 0;
          const openSum = Object.values(openSalesMap || {}).reduce(
            (acc, v) => acc + (parseFloat(v as string) || 0),
            0
          );
          newEffective = Math.round((b + openSum) * 100) / 100;
          newPercentage = limit && limit > 0
            ? Math.round(((newEffective / limit) * 100) * 100) / 100
            : 0;
          newStatus = this.computeCreditStatus(newEffective, limit, threshold, blockMode);

          await redis.hset(cfg, {
            limit: limit !== null ? limit.toString() : "-1",
            threshold: threshold.toString(),
            blockMode: blockMode ? "1" : "0",
            status: newStatus,
            bancaId: effectiveBancaId || "",
            ventanaId: vendor.ventanaId || "",
            isActive: "1",
            updatedAt: vendorUpdatedAt,
          });
          await redis.expire(cfg, DEFAULT_TTL_SECONDS);

          this.listScopeCache.clear();

          await this.emitCreditStatusChanged(
            vendedorId,
            newEffective,
            newPercentage,
            newStatus,
            { limit, bancaId: effectiveBancaId, ventanaId: vendor.ventanaId }
          );
          return;
        }
      } catch (err: any) {
        logger.warn({
          layer: "credit",
          action: "UPDATE_CFG_HOT_WARN_FALLING_BACK_TO_HYDRATE",
          payload: { vendedorId, error: err?.message || String(err) },
        });
      }
    }

    // Fallback: si baseVal era null o Redis falló, rehidratar normalmente
    this.listScopeCache.clear();
    let newState: HydratedCreditState;
    try {
      newState = await this.hydrate(vendedorId);
    } catch (err: any) {
      logger.error({
        layer: "credit",
        action: "REHYDRATE_AFTER_CONFIG_CHANGE_ERROR",
        payload: { vendedorId, error: err?.message || String(err) },
      });
      return;
    }

    newEffective =
      newState.baseBalance +
      Object.values(newState.openBySorteo).reduce((acc, v) => acc + v, 0);
    newPercentage =
      newState.limit && newState.limit > 0
        ? Math.round(((newEffective / newState.limit) * 100) * 100) / 100
        : 0;
    newStatus = newState.status;

    await this.emitCreditStatusChanged(
      vendedorId,
      newEffective,
      newPercentage,
      newStatus,
      { limit: newState.limit, bancaId: newState.bancaId, ventanaId: newState.ventanaId }
    );
  }

  /**
   * Helper mono-vendedor para obtener el resumen de crédito (creditInfo)
   * Reutiliza la caché RAM local y SingleFlight de resolveSingleVendorStatus
   */
  static async getVendorCreditInfo(vendedorId: string): Promise<{
    limit: number | null;
    effectiveBalance: number;
    percentageUsed: number;
    status: CreditStatus;
  } | null> {
    if (!config.creditLimit.enabled) return null;
    try {
      const resp = await this.getVendorsCreditStatus(
        { id: vendedorId, role: Role.VENDEDOR },
        { requestedVendedorIds: [vendedorId] }
      );
      const item = resp.items?.[0];
      if (!item) return null;
      return {
        limit: item.creditLimit ?? null,
        effectiveBalance: item.effectiveBalance,
        percentageUsed: item.percentageUsed,
        status: item.status,
      };
    } catch {
      return null;
    }
  }

  /**
   * Consulta el estado de crédito para un listado de vendedores o para todos los del alcance del usuario.
   * Aplica aislamiento estricto por rol (RBAC), caché en memoria (2.5s) y concurrencia controlada en hidratación.
   */
  static async getVendorsCreditStatus(
    actor: { id: string; role: Role; bancaId?: string | null; ventanaId?: string | null },
    options: { activeBancaId?: string | null; requestedVendedorIds?: string[] } = {}
  ): Promise<CreditStatusResponse> {
    if (!config.creditLimit.enabled) {
      return { enabled: false, items: [] };
    }

    const { activeBancaId, requestedVendedorIds } = options;
    const isSpecificList = Array.isArray(requestedVendedorIds) && requestedVendedorIds.length > 0;

    // OPTIMIZACIÓN REDIS-FIRST Y SINGLEFLIGHT (Caso mono-ID, ej: /api/v1/credit/status/me)
    if (isSpecificList && requestedVendedorIds.length === 1) {
      const targetId = requestedVendedorIds[0];

      // Validación preliminar RBAC para VENDEDOR (solo puede consultar su propio ID)
      if (actor.role === Role.VENDEDOR && targetId !== actor.id) {
        return { enabled: true, items: [] };
      }

      const inFlightKey = `${actor.id}:${targetId}:${actor.role}:${activeBancaId || ""}`;
      const inFlight = this.singleStatusInFlight.get(inFlightKey);
      if (inFlight) {
        return inFlight;
      }

      const statusPromise = (async () => {
        try {
          return await this.resolveSingleVendorStatus(actor, targetId, activeBancaId);
        } finally {
          this.singleStatusInFlight.delete(inFlightKey);
        }
      })();

      this.singleStatusInFlight.set(inFlightKey, statusPromise);
      return statusPromise;
    }

    // Si es consulta general por alcance (sin IDs específicos), verificar caché en memoria (2.5s)
    let cacheKey = "";
    if (!isSpecificList) {
      cacheKey = `${actor.role}:${actor.id}:${activeBancaId || ""}:${actor.ventanaId || ""}`;
      const cached = this.listScopeCache.get(cacheKey);
      if (cached && Date.now() < cached.expiresAt) {
        return cached.data;
      }
    }

    // 1. Resolver alcance según el rol del actor
    let targetVendors: Array<{
      id: string;
      creditLimit: number | null;
      creditAlertThreshold: number | null;
      creditBlockMode: boolean | null;
      updatedAt: Date;
    }> = [];

    let isTruncated = false;

    if (isSpecificList) {
      const uniqueIds = Array.from(new Set(requestedVendedorIds)).slice(0, 200);

      // Filtrar según el alcance del rol
      const whereClause: any = {
        id: { in: uniqueIds },
        role: Role.VENDEDOR,
        isActive: true,
      };

      if (actor.role === Role.VENDEDOR) {
        whereClause.id = actor.id;
      } else if (actor.role === Role.VENTANA) {
        whereClause.ventanaId = actor.ventanaId;
      } else if (actor.role === Role.BANCA) {
        const assignedBancaIds = await prisma.userBanca.findMany({
          where: { userId: actor.id },
          select: { bancaId: true },
        }).then((rows: any[]) => rows.map((r: any) => r.bancaId));
        if (actor.bancaId && !assignedBancaIds.includes(actor.bancaId)) {
          assignedBancaIds.push(actor.bancaId);
        }
        whereClause.ventana = { bancaId: { in: assignedBancaIds } };
      } else if (actor.role === Role.ADMIN) {
        if (activeBancaId) {
          whereClause.ventana = { bancaId: activeBancaId };
        }
      }

      targetVendors = await prisma.user.findMany({
        where: whereClause,
        select: {
          id: true,
          creditLimit: true,
          creditAlertThreshold: true,
          creditBlockMode: true,
          updatedAt: true,
        },
      });
    } else {
      // Listado general por alcance: Solo vendedores con tope configurado (>0), máximo 500
      const whereClause: any = {
        role: Role.VENDEDOR,
        isActive: true,
        creditLimit: { not: null, gt: 0 },
      };

      if (actor.role === Role.VENDEDOR) {
        whereClause.id = actor.id;
      } else if (actor.role === Role.VENTANA) {
        whereClause.ventanaId = actor.ventanaId;
      } else if (actor.role === Role.BANCA) {
        const assignedBancaIds = await prisma.userBanca.findMany({
          where: { userId: actor.id },
          select: { bancaId: true },
        }).then((rows: any[]) => rows.map((r: any) => r.bancaId));
        if (actor.bancaId && !assignedBancaIds.includes(actor.bancaId)) {
          assignedBancaIds.push(actor.bancaId);
        }
        whereClause.ventana = { bancaId: { in: assignedBancaIds } };
      } else if (actor.role === Role.ADMIN) {
        if (activeBancaId) {
          whereClause.ventana = { bancaId: activeBancaId };
        }
      }

      const rows = await prisma.user.findMany({
        where: whereClause,
        take: 501,
        select: {
          id: true,
          creditLimit: true,
          creditAlertThreshold: true,
          creditBlockMode: true,
          updatedAt: true,
        },
      });

      if (rows.length > 500) {
        isTruncated = true;
        targetVendors = rows.slice(0, 500);
      } else {
        targetVendors = rows;
      }
    }

    // 2. Obtener estado de crédito para cada vendedor
    // Leemos de Redis. Si alguna clave no está hidratada, la hidratamos con concurrencia controlada (máx 3 a la vez)
    const redis = getRedisClient();
    const items: CreditStatusItem[] = [];
    const toHydrate: Array<typeof targetVendors[0]> = [];

    if (redis && isRedisAvailable()) {
      for (const v of targetVendors) {
        const { base, open } = this.getKeys(v.id);
        let baseVal: string | null = null;
        let openMap: Record<string, string> = {};

        try {
          const [resBase, resOpen] = await Promise.all([
            redis.get(base),
            redis.hgetall(open),
          ]);
          baseVal = resBase;
          openMap = resOpen || {};
        } catch (err: any) {
          logger.warn({
            layer: "credit",
            action: "GET_VENDOR_CREDIT_STATUS_REDIS_READ_WARN",
            payload: {
              vendedorId: v.id,
              error: err?.message || String(err),
            },
          });
          baseVal = null;
          openMap = {};
        }

        if (baseVal === null) {
          if (!v.creditLimit || v.creditLimit <= 0) {
            items.push({
              vendedorId: v.id,
              creditLimit: null,
              effectiveBalance: 0,
              percentageUsed: 0,
              status: "NORMAL",
              updatedAt: v.updatedAt.toISOString(),
            });
            setImmediate(() => {
              this.hydrate(v.id).catch(() => {});
            });
          } else {
            toHydrate.push(v);
          }
        } else {
          const baseNum = parseFloat(baseVal) || 0;
          const openTotal = Object.values(openMap || {}).reduce(
            (acc: number, val: any) => acc + (parseFloat(val) || 0),
            0
          );
          const effectiveBalance = Math.round((baseNum + openTotal) * 100) / 100;
          const limit = v.creditLimit && v.creditLimit > 0 ? v.creditLimit : null;
          const threshold = v.creditAlertThreshold ?? 80;
          const blockMode = v.creditBlockMode ?? true;

          const percentageUsed = limit && limit > 0
            ? Math.round(((effectiveBalance / limit) * 100) * 100) / 100
            : 0;

          const status = this.computeCreditStatus(effectiveBalance, limit, threshold, blockMode);

          items.push({
            vendedorId: v.id,
            creditLimit: limit,
            effectiveBalance,
            percentageUsed,
            status,
            updatedAt: v.updatedAt.toISOString(),
          });
        }
      }
    } else {
      toHydrate.push(...targetVendors);
    }

    // Hidratar con concurrencia limitada (máx 3 a la vez) para no saturar el pool de PostgreSQL
    if (toHydrate.length > 0) {
      const CONCURRENCY_LIMIT = 3;
      for (let i = 0; i < toHydrate.length; i += CONCURRENCY_LIMIT) {
        const batch = toHydrate.slice(i, i + CONCURRENCY_LIMIT);
        const hydratedBatch = await Promise.all(
          batch.map(async (v) => {
            try {
              const h = await this.hydrate(v.id);
              const totalOpen = Object.values(h.openBySorteo).reduce((a: number, b: any) => a + (parseFloat(b) || 0), 0);
              const effectiveBalance = Math.round((h.baseBalance + totalOpen) * 100) / 100;
              const limit = v.creditLimit && v.creditLimit > 0 ? v.creditLimit : null;
              const threshold = v.creditAlertThreshold ?? 80;
              const blockMode = v.creditBlockMode ?? true;
              const percentageUsed = limit && limit > 0
                ? Math.round(((effectiveBalance / limit) * 100) * 100) / 100
                : 0;
              const status = this.computeCreditStatus(effectiveBalance, limit, threshold, blockMode);
              return {
                vendedorId: v.id,
                creditLimit: limit,
                effectiveBalance,
                percentageUsed,
                status,
                updatedAt: v.updatedAt.toISOString(),
              };
            } catch (hydrErr: any) {
              logger.warn({
                layer: "credit",
                action: "GET_VENDOR_CREDIT_STATUS_HYDRATE_FALLBACK_WARN",
                payload: { vendedorId: v.id, error: hydrErr?.message || String(hydrErr) },
              });
              const limit = v.creditLimit && v.creditLimit > 0 ? v.creditLimit : null;
              if (limit && limit > 0) {
                const blockMode = v.creditBlockMode ?? true;
                const failClosedStatus: CreditStatus = blockMode ? "BLOCKED" : "EXCEEDED_ALERT_ONLY";
                return {
                  vendedorId: v.id,
                  creditLimit: limit,
                  effectiveBalance: limit,
                  percentageUsed: 100,
                  status: failClosedStatus,
                  updatedAt: v.updatedAt.toISOString(),
                };
              }
              return {
                vendedorId: v.id,
                creditLimit: null,
                effectiveBalance: 0,
                percentageUsed: 0,
                status: "NORMAL" as CreditStatus,
                updatedAt: v.updatedAt.toISOString(),
              };
            }
          })
        );
        items.push(...hydratedBatch);
      }
    }

    const response: CreditStatusResponse = {
      enabled: true,
      items,
      ...(isTruncated ? { truncated: true } : {}),
    };

    if (!isSpecificList && cacheKey) {
      this.listScopeCache.set(cacheKey, {
        data: response,
        expiresAt: Date.now() + 2500, // 2.5 segundos
      });
    }

    return response;
  }

  /**
   * Resuelve el estado de crédito para un único vendedor (ej: /api/v1/credit/status/me).
   * Intenta primero Redis Fast-Path en L2 (0 ms / < 5 ms). Si hay Cache Miss o Redis no responde,
   * consulta PostgreSQL puntualmente por ID y rehidrata en Redis protegiendo la DB.
   *
   * ⚠️ REGLA CRÍTICA DE LATENCIA (FAST-PATH HTTP):
   * Este método resuelve GET /api/v1/credit/status/me. NUNCA debe ejecutar fetchOpenSales ni
   * consultas con SUM/GROUP BY de forma síncrona ante un cache miss. Todo cálculo pesado
   * debe ejecutarse en background vía setImmediate(() => this.hydrate(vendor.id)).
   */
  private static async resolveSingleVendorStatus(
    actor: { id: string; role: Role; bancaId?: string | null; ventanaId?: string | null },
    targetId: string,
    activeBancaId?: string | null
  ): Promise<CreditStatusResponse> {
    let openMap: Record<string, string> = {};
    let cachedBaseVal: string | null | undefined = undefined;

    const redis = getRedisSalesClient();
    if (redis && isRedisSalesAvailable()) {
      try {
        const { cfg, base, open } = this.getKeys(targetId);
        const pipeline = redis.pipeline();
        pipeline.hgetall(cfg);
        pipeline.get(base);
        pipeline.hgetall(open);
        const results = await pipeline.exec();

        const cfgMap = (results?.[0]?.[1] as Record<string, string>) || {};
        const baseVal = results?.[1]?.[1] as string | null | undefined;
        cachedBaseVal = baseVal;
        openMap = (results?.[2]?.[1] as Record<string, string>) || {};

        // Si el hash cfg existe en Redis (cache hit de configuración)
        if (
          cfgMap &&
          Object.keys(cfgMap).length > 0 &&
          cfgMap.limit !== undefined
        ) {
          // Si el vendedor fue marcado inactivo en Redis, retornar vacío
          if (cfgMap.isActive === "0") {
            return { enabled: true, items: [] };
          }

          // Validar RBAC según relaciones en cfgMap
          if (actor.role === Role.VENTANA && cfgMap.ventanaId && cfgMap.ventanaId !== actor.ventanaId) {
            return { enabled: true, items: [] };
          }
          if (actor.role === Role.ADMIN && activeBancaId && cfgMap.bancaId && cfgMap.bancaId !== activeBancaId) {
            return { enabled: true, items: [] };
          }

          const canServeBanca =
            actor.role !== Role.BANCA ||
            (actor.bancaId && cfgMap.bancaId === actor.bancaId);

          if (canServeBanca) {
            // Caso 1: Vendedor Sin Límite (-1 o null) -> Cache Hit inmediato sin requerir clave 'base'
            if (cfgMap.limit === "-1" || cfgMap.limit === "null") {
              const updatedAt = cfgMap.updatedAt || new Date().toISOString();

              // Touch-on-Read: Renovar TTL de 24h en segundo plano
              redis.expire(cfg, DEFAULT_TTL_SECONDS).catch(() => {});

              return {
                enabled: true,
                items: [
                  {
                    vendedorId: targetId,
                    creditLimit: null,
                    effectiveBalance: 0,
                    percentageUsed: 0,
                    status: "NORMAL",
                    updatedAt,
                  },
                ],
              };
            }

            // Caso 2: Vendedor Con Límite configurado -> Requiere presencia de clave 'base'
            if (baseVal !== null && baseVal !== undefined) {
              const rawLimit = parseFloat(cfgMap.limit);
              const limit = !isNaN(rawLimit) && rawLimit > 0 ? rawLimit : null;
              const threshold = parseFloat(cfgMap.threshold) || 80;
              const blockMode = cfgMap.blockMode !== "0";

              const baseNum = parseFloat(baseVal || "0") || 0;
              const openTotal = Object.values(openMap || {}).reduce(
                (acc: number, val: any) => acc + (parseFloat(val) || 0),
                0
              );
              const effectiveBalance = Math.round((baseNum + openTotal) * 100) / 100;
              const percentageUsed =
                limit && limit > 0
                  ? Math.round(((effectiveBalance / limit) * 100) * 100) / 100
                  : 0;

              const status = this.computeCreditStatus(effectiveBalance, limit, threshold, blockMode);
              const updatedAt = cfgMap.updatedAt || new Date().toISOString();

              // Touch-on-Read: Renovar TTL de 24h en segundo plano ante actividad activa del vendedor
              redis.pipeline()
                .expire(cfg, DEFAULT_TTL_SECONDS)
                .expire(base, DEFAULT_TTL_SECONDS)
                .expire(open, DEFAULT_TTL_SECONDS)
                .exec()
                .catch(() => {});

              return {
                enabled: true,
                items: [
                  {
                    vendedorId: targetId,
                    creditLimit: limit,
                    effectiveBalance,
                    percentageUsed,
                    status,
                    updatedAt,
                  },
                ],
              };
            }
          }
        }
      } catch (err: any) {
        logger.warn({
          layer: "credit",
          action: "GET_VENDOR_CREDIT_STATUS_REDIS_FIRST_WARN",
          payload: { targetId, error: err?.message || String(err) },
        });
      }
    }

    // Fallback: Consultar usuario puntual en DB por ID
    const whereClause: any = {
      id: targetId,
      role: Role.VENDEDOR,
      isActive: true,
    };

    if (actor.role === Role.VENDEDOR) {
      whereClause.id = actor.id;
    } else if (actor.role === Role.VENTANA) {
      whereClause.ventanaId = actor.ventanaId;
    } else if (actor.role === Role.BANCA) {
      const assignedBancaIds = await prisma.userBanca.findMany({
        where: { userId: actor.id },
        select: { bancaId: true },
      }).then((rows: any[]) => rows.map((r: any) => r.bancaId));
      if (actor.bancaId && !assignedBancaIds.includes(actor.bancaId)) {
        assignedBancaIds.push(actor.bancaId);
      }
      whereClause.ventana = { bancaId: { in: assignedBancaIds } };
    } else if (actor.role === Role.ADMIN) {
      if (activeBancaId) {
        whereClause.ventana = { bancaId: activeBancaId };
      }
    }

    const vendor = await prisma.user.findFirst({
      where: whereClause,
      select: {
        id: true,
        creditLimit: true,
        creditAlertThreshold: true,
        creditBlockMode: true,
        updatedAt: true,
        settings: true,
        bancaId: true,
        ventanaId: true,
      },
    });

    if (!vendor) {
      return { enabled: true, items: [] };
    }

    const limit = vendor.creditLimit && vendor.creditLimit > 0 ? vendor.creditLimit : null;

    // Si el vendedor no tiene límite configurado, responder de inmediato sin tocar balances
    if (!limit) {
      // Pre-calentar clave cfg en Redis para no volver a consultar User en PostgreSQL tras reinicios
      if (isRedisAvailable()) {
        const { cfg } = this.getKeys(vendor.id);
        const redisClient = getRedisClient();
        if (redisClient) {
          redisClient.hset(cfg, {
            limit: "-1",
            bancaId: vendor.bancaId,
            ventanaId: vendor.ventanaId ?? "",
            updatedAt: vendor.updatedAt.toISOString(),
          }).catch(() => {});
          redisClient.expire(cfg, DEFAULT_TTL_SECONDS).catch(() => {});
        }
      }

      return {
        enabled: true,
        items: [
          {
            vendedorId: vendor.id,
            creditLimit: null,
            effectiveBalance: 0,
            percentageUsed: 0,
            status: "NORMAL",
            updatedAt: vendor.updatedAt.toISOString(),
          },
        ],
      };
    }

    // LECTURA PUNTUAL POR ÍNDICE (PK/Date):
    // Jamás invocar fetchOpenSales ni agregaciones sobre Ticket/Jugada de forma síncrona en el request HTTP
    let baseBalance = 0;
    if (cachedBaseVal !== null && cachedBaseVal !== undefined) {
      baseBalance = parseFloat(cachedBaseVal) || 0;
    } else {
      const lastStatement = await prisma.accountStatement.findFirst({
        where: { vendedorId: vendor.id },
        orderBy: { date: "desc" },
        select: { accumulatedBalance: true, date: true },
      });

      if (lastStatement) {
        baseBalance = lastStatement.accumulatedBalance ?? 0;
        const resetAt = (vendor.settings as any)?.balanceResetAt;
        if (resetAt && lastStatement.date && new Date(lastStatement.date).getTime() < new Date(resetAt).getTime()) {
          baseBalance = 0;
        }
      }
    }

    let openTotal = 0;
    if (openMap && typeof openMap === "object") {
      openTotal = Object.values(openMap).reduce(
        (acc: number, val: any) => acc + (parseFloat(val) || 0),
        0
      );
    }

    const effectiveBalance = Math.round((baseBalance + openTotal) * 100) / 100;
    const threshold = vendor.creditAlertThreshold ?? 80;
    const blockMode = vendor.creditBlockMode ?? true;

    const percentageUsed = Math.round(((effectiveBalance / limit) * 100) * 100) / 100;
    const status = this.computeCreditStatus(effectiveBalance, limit, threshold, blockMode);

    // Despachar reconstrucción e hidratación profunda en segundo plano con setImmediate
    // para repoblar Redis con fetchOpenSales sin penalizar la latencia del request
    setImmediate(() => {
      this.hydrate(vendor.id).catch((hydrErr: any) => {
        logger.warn({
          layer: "credit",
          action: "ASYNC_HYDRATE_BACKGROUND_WARN",
          payload: { vendedorId: vendor.id, error: hydrErr?.message || String(hydrErr) },
        });
      });
    });

    return {
      enabled: true,
      items: [
        {
          vendedorId: vendor.id,
          creditLimit: limit,
          effectiveBalance,
          percentageUsed,
          status,
          updatedAt: vendor.updatedAt.toISOString(),
        },
      ],
    };
  }

  /**
   * Emite el evento WebSocket vendor:credit_status_changed con el nuevo esquema requerido.
   */
  private static async emitCreditStatusChanged(
    vendedorId: string,
    effectiveBalance: number,
    percentageUsed: number,
    status: CreditStatus,
    extra?: { limit?: number | null; bancaId?: string | null; ventanaId?: string | null }
  ): Promise<void> {
    try {
      if (status === "BLOCKED") {
        const now = Date.now();
        const lastEmit = this.lastBlockedEmitTime.get(vendedorId) || 0;
        if (now - lastEmit < this.BLOCKED_DEBOUNCE_MS) {
          // Debounce para evitar spam de eventos BLOCKED repetidos
          return;
        }
        this.lastBlockedEmitTime.set(vendedorId, now);
      } else {
        this.lastBlockedEmitTime.delete(vendedorId);
      }

      const { cfg } = this.getKeys(vendedorId);
      const redis = getRedisClient();
      let limit: number | null = extra?.limit ?? null;
      let bancaId: string | null = extra?.bancaId ?? null;
      let ventanaId: string | null = extra?.ventanaId ?? null;

      if ((limit === null || bancaId === null || ventanaId === null) && redis && isRedisAvailable()) {
        const [l, b, v] = await redis.hmget(cfg, "limit", "bancaId", "ventanaId");
        if (limit === null && l && l !== "-1") limit = parseFloat(l);
        if (bancaId === null) bancaId = b || null;
        if (ventanaId === null) ventanaId = v || null;
      }

      SocketService.notifyVendorCreditStatusChanged({
        vendedorId,
        bancaId,
        ventanaId,
        creditLimit: limit,
        effectiveBalance: Math.round(effectiveBalance * 100) / 100,
        percentageUsed: Math.round(percentageUsed * 100) / 100,
        status,
        updatedAt: new Date().toISOString(),
      });
    } catch (err: any) {
      logger.warn({
        layer: "credit",
        action: "EMIT_CREDIT_STATUS_ERROR",
        payload: { vendedorId, error: err?.message || String(err) },
      });
    }
  }
}

export default VendorCreditService;
