import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { afterAll, afterEach, expect, vi } from 'vitest';

/**
 * Imported for its effect by every Bedrock test file. It makes a live call and a credential lookup impossible:
 * `http.request` and `https.request` throw, and every `AWS_*` variable is removed from the environment. Each test then
 * asserts that no request was attempted. The mocked client never reaches the network, so this is a second safety net.
 */
/* eslint-disable no-restricted-properties -- test guard: it must read and clear the AWS_* variables of the process */
const saved = Object.entries(process.env).filter(([name]) => name.startsWith('AWS_'));
for (const [name] of saved) Reflect.deleteProperty(process.env, name);

const blocked = (): never => {
  throw new Error('network is blocked in the Bedrock tests');
};
export const httpsRequest = vi.spyOn(https, 'request').mockImplementation(blocked);
export const httpRequest = vi.spyOn(http, 'request').mockImplementation(blocked);
syncBuiltinESMExports();

afterEach(() => {
  expect(httpsRequest).not.toHaveBeenCalled();
  expect(httpRequest).not.toHaveBeenCalled();
});

afterAll(() => {
  httpsRequest.mockRestore();
  httpRequest.mockRestore();
  syncBuiltinESMExports();
  for (const [name, value] of saved) process.env[name] = value;
});
/* eslint-enable no-restricted-properties */
