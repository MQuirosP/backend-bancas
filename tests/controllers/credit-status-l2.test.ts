/// <reference types="jest" />
import { Request, Response } from 'express';
import CreditController, {
  warmStatusMeRamCache,
  clearStatusMeRamCache,
} from '../../src/api/v1/controllers/credit.controller';
import { CacheService } from '../../src/core/cache.service';
import { VendorCreditService } from '../../src/domain/credit/vendorCredit.service';
import { Role } from '../../src/generated/prisma/client';

jest.mock('../../src/core/cache.service', () => ({
  CacheService: {
    get: jest.fn(),
    set: jest.fn().mockResolvedValue(undefined),
    del: jest.fn().mockResolvedValue(undefined),
  },
}));

jest.mock('../../src/domain/credit/vendorCredit.service', () => ({
  VendorCreditService: {
    getVendorsCreditStatus: jest.fn(),
  },
}));

function createMockRes() {
  const res: Partial<Response> = {
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
  };
  return res as Response;
}

describe('CreditController Redis L2 + SingleFlight', () => {
  const user = {
    id: 'vendor-1',
    role: Role.VENDEDOR,
    bancaId: 'banca-1',
    ventanaId: 'ventana-1',
  };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('warmStatusMeRamCache writes to Redis L2 with useL1=false and 8s TTL', async () => {
    const payload = { vendors: [{ id: 'vendor-1', status: 'OK' }] };
    await warmStatusMeRamCache('vendor-1', payload, 8000);

    expect(CacheService.set).toHaveBeenCalledWith(
      'credit:status:me:vendor-1',
      payload,
      8,
      [],
      false
    );
  });

  it('clearStatusMeRamCache deletes only the targeted key in Redis L2', async () => {
    await clearStatusMeRamCache('vendor-1');
    expect(CacheService.del).toHaveBeenCalledWith('credit:status:me:vendor-1');

    jest.clearAllMocks();
    await clearStatusMeRamCache();
    expect(CacheService.del).not.toHaveBeenCalled();
  });

  it('getStatusMe serves from Redis L2 on cache hit without calling DB/service', async () => {
    const cachedData = { vendors: [{ id: 'vendor-1', effectiveBalance: 500 }] };
    (CacheService.get as jest.Mock).mockResolvedValueOnce(cachedData);

    const req = { user } as unknown as Request;
    const res = createMockRes();

    await CreditController.getStatusMe(req as any, res);

    expect(CacheService.get).toHaveBeenCalledWith('credit:status:me:vendor-1', false);
    expect(VendorCreditService.getVendorsCreditStatus).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({
      success: true,
      data: cachedData,
    });
  });

  it('getStatusMe coalesces concurrent cache misses via in-flight SingleFlight and writes to Redis L2', async () => {
    (CacheService.get as jest.Mock).mockResolvedValue(null);
    const freshData = { vendors: [{ id: 'vendor-1', effectiveBalance: 1200 }] };
    (VendorCreditService.getVendorsCreditStatus as jest.Mock).mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve(freshData), 30))
    );

    const req = { user } as unknown as Request;
    const res1 = createMockRes();
    const res2 = createMockRes();

    await Promise.all([
      CreditController.getStatusMe(req as any, res1),
      CreditController.getStatusMe(req as any, res2),
    ]);

    expect(VendorCreditService.getVendorsCreditStatus).toHaveBeenCalledTimes(1);
    expect(CacheService.set).toHaveBeenCalledWith(
      'credit:status:me:vendor-1',
      freshData,
      4,
      [],
      false
    );
    expect(res1.json).toHaveBeenCalledWith({ success: true, data: freshData });
    expect(res2.json).toHaveBeenCalledWith({ success: true, data: freshData });
  });
});
