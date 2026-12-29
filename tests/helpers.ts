import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/app.ts';

export interface TestServer {
  baseUrl: string;
  close: () => Promise<void>;
}

export async function startTestServer(): Promise<TestServer> {
  const app = createApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return {
    baseUrl,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

export interface ApiResult<T = Record<string, unknown>> {
  status: number;
  body: { success?: boolean; data?: T; code?: string; message?: string; errors?: unknown };
}

export async function api<T = Record<string, unknown>>(
  baseUrl: string,
  pathName: string,
  init: RequestInit = {},
): Promise<ApiResult<T>> {
  const headers = new Headers(init.headers);
  if (init.body && !(init.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const response = await fetch(`${baseUrl}${pathName}`, { ...init, headers });
  const text = await response.text();
  let parsed: ApiResult<T>['body'] = {};
  try {
    parsed = text ? (JSON.parse(text) as ApiResult<T>['body']) : {};
  } catch {
    parsed = { message: text.slice(0, 200) };
  }
  return { status: response.status, body: parsed };
}

export function postJson<T = Record<string, unknown>>(baseUrl: string, pathName: string, payload: unknown, headers: Record<string, string> = {}) {
  return api<T>(baseUrl, pathName, { method: 'POST', body: JSON.stringify(payload), headers });
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// PNG 1x1 válido (assinatura + IHDR/IEND mínimos) para testes de upload.
export const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
