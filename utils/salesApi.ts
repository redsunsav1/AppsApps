export class SalesError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export async function salesApi<T = unknown>(path: string, method = 'GET', body?: unknown, pin?: string): Promise<T> {
  const headers = new Headers();
  if (body !== undefined) headers.set('Content-Type', 'application/json');
  if (pin) headers.set('x-admin-pin', pin);
  const response = await fetch(path, {
    method, headers, cache: 'no-store',
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || result === null) {
    throw new SalesError(result?.error || 'Кабинет временно недоступен', response.status);
  }
  return result;
}
