import { timingSafeEqual } from 'node:crypto';

export const same = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
export async function jsonBody(req) {
  if (!req.headers['content-type']?.startsWith('application/json')) throw new Error('JSON content type required');
  let result = '';
  for await (const part of req) { result += part; if (Buffer.byteLength(result) > 3 * 1024 * 1024) throw new Error('Request is too large'); }
  return JSON.parse(result);
}
export function json(res, code, value) { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }); res.end(JSON.stringify(value)); }
