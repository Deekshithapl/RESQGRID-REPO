export const API: string = import.meta.env.VITE_API_URL || 'http://localhost:4000/api';
const TOKEN_KEY = 'rq_token';

export const getToken = () => { try { return localStorage.getItem(TOKEN_KEY); } catch { return null; } };
export const setToken = (t: string | null) => { try { t ? localStorage.setItem(TOKEN_KEY, t) : localStorage.removeItem(TOKEN_KEY); } catch { /* storage blocked */ } };

export class ApiError extends Error { constructor(public status: number, message: string, public data: any = {}) { super(message); } }
/** The request never reached the server (offline, DNS, server down). */
export class NetworkError extends Error { constructor() { super('Network unavailable'); } }

let onUnauthorized: (() => void) | null = null;
export const setUnauthorizedHandler = (fn: (() => void) | null) => { onUnauthorized = fn; };

async function send(method: string, path: string, body?: unknown, raw?: { data: Blob; type: string }): Promise<Response> {
  const headers: Record<string, string> = {};
  const token = getToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  let payload: BodyInit | undefined;
  if (raw) { headers['Content-Type'] = raw.type; payload = raw.data; }
  else if (body !== undefined) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  try { return await fetch(`${API}${path}`, { method, headers, body: payload }); }
  catch { throw new NetworkError(); }
}

export async function api<T = any>(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: unknown): Promise<T> {
  const res = await send(method, path, body);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && getToken() && !path.startsWith('/auth/login')) onUnauthorized?.();
    throw new ApiError(res.status, data.error || `Request failed (${res.status})`, data);
  }
  return data as T;
}
export async function uploadImage(path: string, file: File) {
  const res = await send('POST', path, undefined, { data: file, type: file.type });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.error || `Upload failed (${res.status})`, data);
  return data;
}
export async function fetchImageUrl(path: string): Promise<string> {
  const res = await send('GET', path);
  if (!res.ok) throw new ApiError(res.status, 'Could not load photo');
  return URL.createObjectURL(await res.blob());
}
export const errMsg = (e: unknown) => e instanceof NetworkError ? 'You appear to be offline or the server is unreachable.' : e instanceof Error ? e.message : 'Something went wrong.';
