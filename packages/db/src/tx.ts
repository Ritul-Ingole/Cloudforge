import { AppError } from '@cloudforge/core';
import type { Db } from './db.js';
import type { Client, GlobalRepositories, TenantRepositories } from './types.js';

/** A database handle inside one transaction. `tx` is opaque on purpose. */
export type TxDb = {
  global: GlobalRepositories;
  forOrg(organizationId: string): TenantRepositories;
  tx: unknown;
};

// Handles stay opaque to callers; the writers in this package look the client up here.
const clients = new WeakMap<object, Client>();

/** Remembers which client a handle runs against. */
export function registerClient<T extends Db | TxDb>(handle: T, client: Client): T {
  clients.set(handle, client);
  return handle;
}

/** The client behind a handle created by this package. */
export function clientOf(handle: Db | TxDb): Client {
  const client = clients.get(handle);
  if (client === undefined) throw new AppError('INTERNAL', 'Unknown database handle');
  return client;
}
