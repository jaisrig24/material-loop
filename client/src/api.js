export const API = (import.meta.env.VITE_API_URL || 'http://localhost:4000/api').replace(/\/$/, '');

export function assetUrl(path) {
 if (!path) return '';
 if (/^https?:\/\//i.test(path)) return path;
 const origin = new URL(API, window.location.origin).origin;
 return `${origin}${path.startsWith('/') ? path : `/${path}`}`;
}

export async function api(path, options = {}) {
 const token = localStorage.getItem('ml-token');
 const headers = {
  ...(options.body instanceof FormData ? {} : { 'Content-Type': 'application/json' }),
  ...(token ? { Authorization: `Bearer ${token}` } : {}),
  ...options.headers
 };
 let response;
 try {
  response = await fetch(`${API}${path}`, { ...options, headers });
 } catch {
  throw new Error('Could not connect to MaterialLoop. Check your connection and try again.');
 }
 const data = await response.json().catch(() => ({}));
 if (!response.ok) throw new Error(data.error || 'Something went wrong.');
 return data;
}
