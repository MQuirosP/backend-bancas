import { Response } from "express";
import { AuthenticatedRequest } from "../../../core/types";
import { VendorCreditService } from "../../../domain/credit/vendorCredit.service";
import { success } from "../../../utils/responses";
import { getActiveBancaId } from "../../../middlewares/bancaContext.middleware";
import { Role } from "../../../generated/prisma/client";
import { CacheService } from "../../../core/cache.service";

const CREDIT_STATUS_ME_TTL_SECONDS = 4; // 4s TTL compartido en Redis L2
const statusMeInFlight = new Map<string, Promise<any>>();
const statusMeCacheKey = (userId: string) => `credit:status:me:${userId}`;

export async function clearStatusMeRamCache(userId?: string): Promise<void> {
  if (userId) {
    await CacheService.del(statusMeCacheKey(userId)).catch(() => {});
  }
}

export async function warmStatusMeRamCache(userId: string, data: any, ttlMs = 8000): Promise<void> {
  const ttlSeconds = Math.max(1, Math.ceil(ttlMs / 1000));
  await CacheService.set(statusMeCacheKey(userId), data, ttlSeconds, [], false).catch(() => {});
}

export const CreditController = {
  /**
   * GET /api/v1/credit/status?vendedorIds=uuid1,uuid2
   * Consulta el estado de crédito del vendedor o listado según el alcance del rol autenticado.
   */
  async getStatus(req: AuthenticatedRequest, res: Response) {
    const user = req.user!;
    const activeBancaId = getActiveBancaId(req);

    const rawIds = req.query.vendedorIds as string | undefined;
    let requestedVendedorIds: string[] | undefined;
    if (rawIds && typeof rawIds === "string") {
      requestedVendedorIds = rawIds
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean);
    }

    const result = await VendorCreditService.getVendorsCreditStatus(
      {
        id: user.id,
        role: user.role as Role,
        bancaId: user.bancaId,
        ventanaId: user.ventanaId,
      },
      {
        activeBancaId,
        requestedVendedorIds,
      }
    );

    return success(res, result);
  },

  /**
   * GET /api/v1/credit/status/me
   * Consulta el estado de crédito del usuario autenticado actual.
   * Con Request Coalescing (SingleFlight) y Short-Lived RAM Cache (4s) para erradicar Thundering Herd.
   */
  async getStatusMe(req: AuthenticatedRequest, res: Response) {
    const user = req.user!;
    const userId = user.id;

    // 1. Redis L2 Cache Hit (4-8s TTL compartido entre pods)
    const cached = await CacheService.get<any>(statusMeCacheKey(userId), false);
    if (cached) {
      return success(res, cached);
    }

    // 2. Request Coalescing: Si ya hay una consulta en vuelo en este pod para este userId, compartir la promesa
    let inFlight = statusMeInFlight.get(userId);
    if (inFlight) {
      const result = await inFlight;
      return success(res, result);
    }

    // 3. Crear promesa en vuelo compartida
    inFlight = (async () => {
      try {
        const result = await VendorCreditService.getVendorsCreditStatus(
          {
            id: user.id,
            role: user.role as Role,
            bancaId: user.bancaId,
            ventanaId: user.ventanaId,
          },
          {
            requestedVendedorIds: [userId],
          }
        );

        await CacheService.set(
          statusMeCacheKey(userId),
          result,
          CREDIT_STATUS_ME_TTL_SECONDS,
          [],
          false
        ).catch(() => {});

        return result;
      } finally {
        statusMeInFlight.delete(userId);
      }
    })();

    statusMeInFlight.set(userId, inFlight);
    const result = await inFlight;
    return success(res, result);
  },
};

export default CreditController;
