import { NextFunction, Request, Response } from 'express';
import { errorHandler } from '../../src/middlewares/error.middleware';

jest.mock('@sentry/node', () => ({
  setUser: jest.fn(),
  captureException: jest.fn(),
}));

jest.mock('../../src/core/logger', () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

function createMockRes() {
  const res: Partial<Response> = {
    headersSent: false,
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
  };
  return res as Response;
}

describe('errorHandler middleware', () => {
  const req = { requestId: 'req-test-1' } as unknown as Request;
  const next = jest.fn() as NextFunction;

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('should return 503 for "Connection terminated due to connection timeout"', () => {
    const res = createMockRes();
    const err = new Error('Connection terminated due to connection timeout');

    errorHandler(err, req, res, next);

    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.json).toHaveBeenCalledWith({
      success: false,
      message: 'Servicio de base de datos temporalmente no disponible',
    });
  });

  it('should return 503 for "Connection terminated unexpectedly"', () => {
    const res = createMockRes();
    const err = new Error('Connection terminated unexpectedly');

    errorHandler(err, req, res, next);

    expect(res.status).toHaveBeenCalledWith(503);
  });

  it.each([
    ['P2024', 'Timed out fetching a new connection from the connection pool'],
    ['P1001', "Can't reach database server"],
    ['57P03', 'the database system is in recovery mode'],
    ['58030', 'Input/output error'],
    ['08006', 'connection failure'],
  ])('should return 503 for transient DB error code %s', (code, message) => {
    const res = createMockRes();
    const err = Object.assign(new Error(message), { code });

    errorHandler(err, req, res, next);

    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.json).toHaveBeenCalledWith({
      success: false,
      message: 'Servicio de base de datos temporalmente no disponible',
    });
  });

  it('should return 500 for unrelated unexpected errors', () => {
    const res = createMockRes();
    const err = new Error('Unexpected null pointer');

    errorHandler(err, req, res, next);

    expect(res.status).toHaveBeenCalledWith(500);
  });
});
