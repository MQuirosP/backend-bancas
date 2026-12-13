/// <reference types="jest" />
import { withTransactionRetry } from '../../src/core/withTransactionRetry';
import { ResilienceService } from '../../src/core/resilience.service';

jest.mock('../../src/core/logger', () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

jest.mock('../../src/core/prismaClient', () => ({
  __esModule: true,
  default: {
    $transaction: jest.fn(),
  },
}));

jest.mock('../../src/core/resilience.service', () => ({
  ResilienceService: {
    runPrisma: jest.fn((fn: () => Promise<any>) => fn()),
    isPrismaOpen: jest.fn(() => false),
  },
}));

describe('withTransactionRetry circuit-breaker & pooler resilience', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('aborts immediately without retrying when ResilienceService.isPrismaOpen() is true', async () => {
    (ResilienceService.isPrismaOpen as jest.Mock).mockReturnValue(true);

    const poolerErr = Object.assign(new Error('Timed out fetching a new connection from the connection pool'), {
      code: 'P2024',
    });

    const mockClient = {
      $transaction: jest.fn().mockRejectedValue(poolerErr),
    } as any;

    await expect(
      withTransactionRetry(async () => 'ok', {
        client: mockClient,
        maxRetries: 3,
      })
    ).rejects.toThrow('Timed out fetching a new connection');

    expect(mockClient.$transaction).toHaveBeenCalledTimes(1);
  });

  it('retries up to maxRetries on P2024/57P03 when breaker is closed', async () => {
    (ResilienceService.isPrismaOpen as jest.Mock).mockReturnValue(false);

    const recoveryErr = Object.assign(new Error('the database system is in recovery mode'), {
      code: '57P03',
    });

    const mockClient = {
      $transaction: jest
        .fn()
        .mockRejectedValueOnce(recoveryErr)
        .mockResolvedValueOnce('recovered'),
    } as any;

    const result = await withTransactionRetry(async () => 'recovered', {
      client: mockClient,
      maxRetries: 2,
    });

    expect(result).toBe('recovered');
    expect(mockClient.$transaction).toHaveBeenCalledTimes(2);
  });
});
