import type { Response } from 'express';

/** Sends a JSON body (`application/json; charset=utf-8`) with the given status. */
export function respond(res: Response, status: number, body: unknown): void {
  res.status(status).json(body);
}

/** Sends `204 No Content`. */
export function noContent(res: Response): void {
  res.status(204).end();
}
