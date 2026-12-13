import { getRedisClient, isRedisAvailable, redisSubscriber } from './redisClient';
import { config } from '../config';
import logger from './logger';
import { ResilienceService } from './resilience.service';
import { SingleFlight } from '../utils/concurrency';
import { EventEmitter } from 'events';

export const CacheEvents = new EventEmitter();
let isSubscribed = false;

export function clearL1Memory(reason: string = 'MANUAL'): void {
    const sizeBefore = l1Cache.size;
    l1Cache.clear();
    l1TagMap.clear();
    logger.info({
        layer: 'cache',
        action: 'L1_CACHE_PURGED',
        payload: { reason, evictedEntries: sizeBefore }
    });
}

export function initCacheSubscriber() {
    if (!redisSubscriber || isSubscribed) return;
    isSubscribed = true;
    
    try {
        redisSubscriber.subscribe('cache:invalidate', (err: any) => {
            if (err) {
                logger.warn({ layer: 'cache', action: 'SUBSCRIBE_WARN', payload: { error: err.message } });
            }
        });
        redisSubscriber.on('message', (channel: string, message: string) => {
            if (channel === 'cache:invalidate') {
                deleteL1Entry(message);
                CacheEvents.emit('invalidate', message);
            }
        });

        // Auto-Purga L1 ante reconexión del Bus de Eventos para evitar split-brain por mensajes perdidos
        redisSubscriber.on('ready', () => {
            clearL1Memory('REDIS_SUBSCRIBER_READY');
        });
        redisSubscriber.on('reconnecting', (ms: number) => {
            clearL1Memory(`REDIS_SUBSCRIBER_RECONNECTING_${ms}MS`);
        });
    } catch (err: any) {
        logger.warn({ layer: 'cache', action: 'INIT_SUBSCRIBER_WARN', payload: { error: err?.message || String(err) } });
    }
}

// OPTIMIZACIÓN L1: Caché en memoria para mitigar latencia de red y DB
interface L1Entry { data: any; expiresAt: number; tags?: string[]; }
const l1Cache = new Map<string, L1Entry>();
const l1TagMap = new Map<string, Set<string>>(); // tag -> Set of keys
const MAX_L1_SIZE = 120; // Límite estricto de seguridad para evitar OOM en contenedor de 512MB
const MAX_L1_ENTRY_BYTES = 65_536; // 64 KB: objetos más grandes permanecen solo en Redis L2

// TTLs para L1: restricciones de vendedor 30s, cutoffs 30 min (con invalidación reactiva por eventos)
export const L1_TTL_RESTRICTIONS_MS = 30_000;      // 30 segundos — bloqueos de números rápidos
export const L1_TTL_CUTOFF_MS      = 1_800_000;   // 30 minutos — cutoffs son altamente estáticos

/**
 * Elimina una entrada de L1 y desvincula sus tags asociados
 */
function deleteL1Entry(key: string): void {
    const entry = l1Cache.get(key);
    if (entry?.tags) {
        for (const t of entry.tags) {
            const set = l1TagMap.get(t);
            if (set) {
                set.delete(key);
                if (set.size === 0) l1TagMap.delete(t);
            }
        }
    }
    l1Cache.delete(key);
}

/**
 * Almacena una entrada en L1 indexando sus tags
 */
function setL1Entry(key: string, value: any, ttlMs: number, tags: string[] = []): void {
    if (l1Cache.size >= MAX_L1_SIZE) evictOldestL1Entry();

    // Si la clave ya existía, desasociar tags antiguos
    const existing = l1Cache.get(key);
    if (existing?.tags) {
        for (const t of existing.tags) {
            const set = l1TagMap.get(t);
            if (set) {
                set.delete(key);
                if (set.size === 0) l1TagMap.delete(t);
            }
        }
    }

    l1Cache.set(key, { data: value, expiresAt: Date.now() + ttlMs, tags });

    for (const tag of tags) {
        let set = l1TagMap.get(tag);
        if (!set) {
            set = new Set();
            l1TagMap.set(tag, set);
        }
        set.add(key);
    }
}

/**
 * Desaloja la entrada más antigua del L1 cache (política FIFO).
 * Map preserva orden de inserción en JS/TS, por lo que el primer
 * elemento es siempre el más viejo. Evita el cache stampede que
 * provocaba l1Cache.clear() al borrar todas las hot-keys de golpe.
 */
function evictOldestL1Entry(): void {
    const firstKey = l1Cache.keys().next().value;
    if (firstKey !== undefined) deleteL1Entry(firstKey);
}

// Limpieza periódica de entradas expiradas (cada 30 segundos)
setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of l1Cache.entries()) {
        if (now > entry.expiresAt) deleteL1Entry(key);
    }
}, 30_000).unref(); // unref() permite que el proceso de Node.js termine si solo queda este timer

/**
 * OPTIMIZACIÓN: Servicio de caché con jerarquía L1 (Memoria) -> L2 (Redis) + Graceful Degradation
 */
export class CacheService {
    /**
     * Obtener valor del caché
     */
    static async get<T>(key: string, useL1: boolean = false, l1TtlMs: number = L1_TTL_RESTRICTIONS_MS): Promise<T | null> {
        // 1. OPTIMIZACIÓN L1 (Memory): Latencia cero para hot keys
        if (useL1) {
            const entry = l1Cache.get(key);
            if (entry) {
                if (Date.now() < entry.expiresAt) return entry.data as T;
                deleteL1Entry(key);
            }
        }

        if (!isRedisAvailable()) {
            logger.warn({
                layer: 'cache',
                action: 'REDIS_FALLBACK_TRIGGERED',
                payload: { key, reason: 'Redis no disponible en get()', fallback: 'Retornando null — sistema consultará DB' },
            });
            return null;
        }

        try {
            const result = await ResilienceService.runRedis(key, async () => {
                const redis = getRedisClient();
                if (!redis) return null;

                const cached = await redis.get(key);
                if (!cached) {
                    logger.debug({ layer: 'cache', action: 'CACHE_MISS', payload: { key } });
                    return null;
                }

                const parsed = JSON.parse(cached) as T;

                // BACKFILL L1: Si se solicitó L1 y hubo hit en L2, guardar en L1 solo si no excede MAX_L1_ENTRY_BYTES
                if (useL1 && cached.length <= MAX_L1_ENTRY_BYTES) {
                    setL1Entry(key, parsed, l1TtlMs);
                }

                return parsed;
            }, useL1 ? 3 : 0); // ttl 0 => sin memoización local oculta (Zero-L1)
            return result ?? null;
        } catch {
            logger.warn({
                layer: 'cache',
                action: 'REDIS_FALLBACK_TRIGGERED',
                payload: { key, reason: 'Excepción en get()', fallback: 'Retornando null — sistema consultará DB' },
            });
            return null;
        }
    }

    /**
     * MGET: Obtener múltiples claves en una sola operación Redis.
     * Crítico para consolidar las validaciones de las ~7 jugadas de un ticket.
     * Devuelve un Map con key → valor (o null si no existe en caché).
     */
    static async mget<T>(keys: string[], useL1: boolean = false, l1TtlMs: number = L1_TTL_RESTRICTIONS_MS): Promise<Map<string, T | null>> {
        const result = new Map<string, T | null>();

        if (keys.length === 0) return result;

        // 1. Verificar L1 para todas las claves
        const missingKeys: string[] = [];
        if (useL1) {
            const now = Date.now();
            for (const key of keys) {
                const entry = l1Cache.get(key);
                if (entry && now < entry.expiresAt) {
                    result.set(key, entry.data as T);
                } else {
                    if (entry) deleteL1Entry(key);
                    missingKeys.push(key);
                }
            }
        } else {
            missingKeys.push(...keys);
        }

        if (missingKeys.length === 0) return result;

        // 2. Si Redis no está disponible, log de fallback y retornar nulls para las faltantes
        if (!isRedisAvailable()) {
            logger.warn({
                layer: 'cache',
                action: 'REDIS_FALLBACK_TRIGGERED',
                payload: {
                    keysCount: missingKeys.length,
                    reason: 'Redis no disponible en mget()',
                    fallback: 'Retornando nulls — sistema consultará DB para cada jugada',
                },
            });
            for (const key of missingKeys) result.set(key, null);
            return result;
        }

        try {
            const redis = getRedisClient();
            if (!redis) {
                for (const key of missingKeys) result.set(key, null);
                return result;
            }

            // Una sola operación MGET para todas las jugadas pendientes
            const values = await redis.mget(...missingKeys);

            for (let i = 0; i < missingKeys.length; i++) {
                const key = missingKeys[i];
                const raw = values[i];
                if (raw) {
                    const parsed = JSON.parse(raw) as T;
                    result.set(key, parsed);
                    // Backfill L1 solo si no excede MAX_L1_ENTRY_BYTES
                    if (useL1 && raw.length <= MAX_L1_ENTRY_BYTES) {
                        setL1Entry(key, parsed, l1TtlMs);
                    }
                } else {
                    result.set(key, null);
                }
            }
        } catch (err: any) {
            logger.warn({
                layer: 'cache',
                action: 'REDIS_FALLBACK_TRIGGERED',
                payload: {
                    keysCount: missingKeys.length,
                    reason: 'Excepción en mget()',
                    error: err.message,
                    fallback: 'Retornando nulls — sistema consultará DB',
                },
            });
            for (const key of missingKeys) result.set(key, null);
        }

        return result;
    }

    /**
     * Guardar valor en caché con TTL configurable.
     * @param l1TtlMs TTL en milisegundos para la capa L1 (memoria).
     *   - Restricciones de vendedor: L1_TTL_RESTRICTIONS_MS (30s)
     *   - Cutoffs: L1_TTL_CUTOFF_MS (60s)
     */
    static async set(
        key: string,
        value: any,
        ttlSeconds: number = config.redis.ttlCutoff,
        tags: string[] = [],
        useL1: boolean = false,
        l1TtlMs: number = L1_TTL_RESTRICTIONS_MS,
    ): Promise<void> {
        // 1. OPTIMIZACIÓN L1 (Memory) con TTL explícito y asociación a tags
        if (useL1) {
            setL1Entry(key, value, l1TtlMs, tags);
        }

        if (!isRedisAvailable()) return;

        try {
            await ResilienceService.runRedis(`set:${key}`, async () => {
                const redis = getRedisClient();
                if (!redis) return;

                const pipeline = redis.pipeline();
                pipeline.setex(key, ttlSeconds, JSON.stringify(value));

                // Asociar clave a tags para invalidación masiva
                for (const tag of tags) {
                    const tagKey = `tag:${tag}`;
                    pipeline.sadd(tagKey, key);
                    pipeline.expire(tagKey, 86400); // Max 24h para el set de tags
                }

                await pipeline.exec();
            }, 0);
        } catch (error) {
            // Ya logueado por el breaker
        }
    }

    /**
     * Guardar múltiples valores en caché atómicamente usando L1 y pipeline de Redis L2.
     * Diseñado para operaciones masivas de precalentamiento (warmup batch).
     */
    static async setBatch(
        entries: Array<{
            key: string;
            value: any;
            ttlSeconds?: number;
            tags?: string[];
            useL1?: boolean;
            l1TtlMs?: number;
        }>
    ): Promise<void> {
        if (entries.length === 0) return;

        // 1. Guardar en L1
        for (const entry of entries) {
            if (entry.useL1 === true) {
                setL1Entry(entry.key, entry.value, entry.l1TtlMs ?? 15_000, entry.tags ?? []);
            }
        }

        if (!isRedisAvailable()) return;
        const redis = getRedisClient();
        if (!redis) return;

        const CHUNK_SIZE = Number(process.env.CACHE_SET_BATCH_CHUNK_SIZE) || 20;

        try {
            for (let i = 0; i < entries.length; i += CHUNK_SIZE) {
                if (i > 0) {
                    await new Promise((resolve) => setImmediate(resolve));
                }
                const chunk = entries.slice(i, i + CHUNK_SIZE);
                const pipeline = redis.pipeline();

                for (const entry of chunk) {
                    const ttl = entry.ttlSeconds ?? config.redis.ttlCutoff;
                    pipeline.setex(entry.key, ttl, JSON.stringify(entry.value));
                    if (entry.tags && entry.tags.length > 0) {
                        for (const tag of entry.tags) {
                            const tagKey = `tag:${tag}`;
                            pipeline.sadd(tagKey, entry.key);
                            pipeline.expire(tagKey, 86400);
                        }
                    }
                }

                await pipeline.exec();
            }
        } catch (error: any) {
            logger.warn({ layer: 'cache', action: 'SET_BATCH_ERROR', payload: { error: error?.message } });
        }
    }

    /**
     * Eliminar valor del caché
     */
    static async del(key: string): Promise<void> {
        // 1. Limpiar L1
        deleteL1Entry(key);

        if (!isRedisAvailable()) return;
        const redis = getRedisClient();
        if (!redis) return;

        try {
            await redis.del(key);
            redis.publish('cache:invalidate', key);
        } catch (error) {
            logger.warn({ layer: 'cache', action: 'DEL_ERROR', payload: { key, error: (error as Error).message } });
        }
    }

    /**
     * Invalidar todas las claves asociadas a un tag
     */
    static async invalidateTag(tag: string): Promise<void> {
        // 1. Limpiar L1 usando el índice de tags
        const keysForTag = l1TagMap.get(tag);
        if (keysForTag) {
            for (const k of Array.from(keysForTag)) {
                deleteL1Entry(k);
            }
            l1TagMap.delete(tag);
        }

        // 2. Heurística de prefijo/tipo para L1
        if (tag === 'report:summary') {
            for (const key of Array.from(l1Cache.keys())) {
                if (key.includes(':summary:')) deleteL1Entry(key);
            }
        }
        if (tag === 'cierre' || tag === 'dashboard') {
            for (const key of Array.from(l1Cache.keys())) {
                if (key.includes(':dashboard:') || key.includes(':cierre:')) deleteL1Entry(key);
            }
        }
        for (const key of Array.from(l1Cache.keys())) {
            // Evitar colisiones por subcadena: match exacto o token delimitado por dos puntos
            if (key === tag || key.startsWith(`${tag}:`) || key.includes(`:${tag}:`) || key.endsWith(`:${tag}`)) {
                deleteL1Entry(key);
            }
        }

        if (!isRedisAvailable()) return;
        const redis = getRedisClient();
        if (!redis) return;

        try {
            const tagKey = `tag:${tag}`;
            const keys = await redis.smembers(tagKey);
            
            if (keys.length > 0) {
                const pipeline = redis.pipeline();
                pipeline.del(...keys);
                pipeline.del(tagKey);
                for (const k of keys) {
                    deleteL1Entry(k);
                    pipeline.publish('cache:invalidate', k);
                }
                await pipeline.exec();
                
                logger.debug({
                    layer: 'cache',
                    action: 'INVALIDATE_TAG',
                    payload: { tag, keysCount: keys.length }
                });
            }
        } catch (error) {
            logger.warn({
                layer: 'cache',
                action: 'INVALIDATE_TAG_ERROR',
                payload: { tag, error: (error as Error).message }
            });
        }
    }

    /**
     * Wrapper para Cache-Aside con Coalescing (evita Cache Stampede).
     * Integra L1 (Memoria RAM Node.js) + L2 (Redis Render) para latencia sub-milisegundo.
     */
    static async wrap<T>(
        key: string,
        fetcher: () => Promise<T>,
        ttlSeconds: number = config.redis.ttlCutoff,
        tags: string[] = [],
        useL1: boolean = false,
        l1TtlMs?: number,
        forceRefresh: boolean = false
    ): Promise<T> {
        const effectiveL1TtlMs = l1TtlMs ?? (ttlSeconds * 1000);

        const execute = async (): Promise<T> => {
            // 1. Intentar obtener de caché (L1 RAM primero, luego Redis L2), omitir si es forceRefresh
            if (!forceRefresh) {
                const cached = await this.get<T>(key, useL1, effectiveL1TtlMs);
                if (cached !== null) return cached;
            }

            // 2. Si no hay caché o es refresco forzado, ejecutar fetcher
            const result = await fetcher();

            // 3. Guardar en caché y asegurar persistencia en L1 RAM y Redis L2
            await this.set(key, result, ttlSeconds, tags, useL1, effectiveL1TtlMs).catch((err) => {
                logger.warn({ layer: 'cache', action: 'WRAP_SET_ERROR', payload: { key, error: err.message } });
            });

            return result;
        };

        // Si es refresco forzado, ejecutar directamente sin reusar promesas concurrentes
        if (forceRefresh) {
            return execute();
        }

        // Coalescing estandarizado mediante SingleFlight (Anti-Stampede)
        return SingleFlight.do(key, execute);
    }

    /**
     * Eliminar múltiples claves por patrón (usando SCAN)
     */
    static async delPattern(pattern: string): Promise<string[] | null> {
        // Limpiar de L1 las keys que coincidan con el patrón (ej. account:day:2026-09-13:*)
        try {
            const regexStr = '^' + pattern.replace(/([.+?^=!:${}()|\[\]\/\\])/g, '\\$1').replace(/\*/g, '.*') + '$';
            const regex = new RegExp(regexStr);
            for (const key of Array.from(l1Cache.keys())) {
                if (regex.test(key)) deleteL1Entry(key);
            }
        } catch {
            // Continuar con Redis si regex falla
        }

        if (!isRedisAvailable()) return null;
        const redis = getRedisClient();
        if (!redis) return null;

        try {
            const prefix = (redis as any).options?.keyPrefix || '';
            const scanPattern = prefix && !pattern.startsWith(prefix) && !pattern.startsWith('*')
                ? `${prefix}${pattern}`
                : pattern;

            const allKeys: string[] = [];
            let cursor = '0';

            do {
                const [newCursor, keys] = await redis.scan(cursor, 'MATCH', scanPattern, 'COUNT', 100);
                cursor = newCursor;
                allKeys.push(...keys);
            } while (cursor !== '0');

            if (allKeys.length > 0) {
                const cleanKeys = allKeys.map(k => prefix && k.startsWith(prefix) ? k.slice(prefix.length) : k);

                const BATCH_SIZE = 100;
                for (let i = 0; i < cleanKeys.length; i += BATCH_SIZE) {
                    const batch = cleanKeys.slice(i, i + BATCH_SIZE);
                    await redis.unlink(...batch);
                }
                return cleanKeys;
            }
            return [];
        } catch (error) {
            logger.warn({ layer: 'cache', action: 'DEL_PATTERN_ERROR', payload: { pattern, error: (error as Error).message } });
            return null;
        }
    }

    /**
     * Elimina varias familias de claves en un solo recorrido de Redis.
     */
    static async delPatterns(patterns: string[]): Promise<string[] | null> {
        if (patterns.length === 0) return [];

        const regexes = patterns.map((pattern) => new RegExp(
            '^' + pattern.replace(/([.+?^=!:${}()|\[\]\/\\])/g, '\\$1').replace(/\*/g, '.*') + '$'
        ));
        const matchesPattern = (key: string) => regexes.some((regex) => regex.test(key));

        for (const key of Array.from(l1Cache.keys())) {
            if (matchesPattern(key)) deleteL1Entry(key);
        }

        if (!isRedisAvailable()) return null;
        const redis = getRedisClient();
        if (!redis) return null;

        try {
            let commonPrefix = patterns[0];
            for (const pattern of patterns.slice(1)) {
                let sharedLength = 0;
                while (
                    sharedLength < commonPrefix.length &&
                    sharedLength < pattern.length &&
                    commonPrefix[sharedLength] === pattern[sharedLength]
                ) {
                    sharedLength++;
                }
                commonPrefix = commonPrefix.slice(0, sharedLength);
            }

            const wildcardIndex = commonPrefix.indexOf('*');
            const scanPrefix = wildcardIndex < 0 ? commonPrefix : commonPrefix.slice(0, wildcardIndex);
            const prefix = (redis as any).options?.keyPrefix || '';
            const scanPattern = prefix && !scanPrefix.startsWith(prefix) ? `${prefix}${scanPrefix}*` : `${scanPrefix}*`;
            const scannedKeys: string[] = [];
            let cursor = '0';

            do {
                const [newCursor, keys] = await redis.scan(cursor, 'MATCH', scanPattern, 'COUNT', 100);
                cursor = newCursor;
                scannedKeys.push(...keys);
            } while (cursor !== '0');

            const keyPrefix = (redis as any).options?.keyPrefix || '';
            const cleanKeys = scannedKeys
                .map((key) => keyPrefix && key.startsWith(keyPrefix) ? key.slice(keyPrefix.length) : key)
                .filter(matchesPattern);

            const BATCH_SIZE = 100;
            for (let i = 0; i < cleanKeys.length; i += BATCH_SIZE) {
                await redis.unlink(...cleanKeys.slice(i, i + BATCH_SIZE));
            }

            return cleanKeys;
        } catch (error) {
            logger.warn({
                layer: 'cache',
                action: 'DEL_PATTERNS_ERROR',
                payload: { patterns, error: (error as Error).message },
            });
            return null;
        }
    }

    /**
     * Renueva el TTL de una clave existente en Redis (expiración deslizante).
     */
    static async touch(key: string, ttlSeconds: number): Promise<void> {
        if (!isRedisAvailable()) return;
        try {
            const redis = getRedisClient();
            if (redis) {
                await redis.expire(key, ttlSeconds);
            }
        } catch (error: any) {
            logger.debug({ layer: 'cache', action: 'TOUCH_WARN', payload: { key, error: error?.message } });
        }
    }

    /**
     * Obtiene un Buffer binario directamente desde Redis (sin parseo JSON).
     */
    static async getBuffer(key: string): Promise<Buffer | null> {
        if (!isRedisAvailable()) return null;
        try {
            const redis = getRedisClient();
            if (!redis) return null;
            return await (redis as any).getBuffer(key);
        } catch (error: any) {
            logger.warn({
                layer: 'cache',
                action: 'GET_BUFFER_ERROR',
                payload: { key, error: error?.message }
            });
            return null;
        }
    }

    /**
     * Almacena un Buffer binario en Redis con TTL en segundos.
     */
    static async setBuffer(key: string, value: Buffer, ttlSeconds: number = 86400): Promise<boolean> {
        if (!isRedisAvailable()) return false;
        try {
            const redis = getRedisClient();
            if (!redis) return false;
            await redis.set(key, value, 'EX', ttlSeconds);
            return true;
        } catch (error: any) {
            logger.warn({
                layer: 'cache',
                action: 'SET_BUFFER_ERROR',
                payload: { key, error: error?.message }
            });
            return false;
        }
    }

    /**
     * Purga manualmente toda la memoria L1 y sus índices de etiquetas.
     */
    static clearL1(reason: string = 'MANUAL'): void {
        clearL1Memory(reason);
    }
}


