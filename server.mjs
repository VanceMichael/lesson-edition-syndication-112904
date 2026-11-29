import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { createService } from './service.mjs';

const MAX_BODY = 1024 * 1024;

async function readBody(request) {
  if (request.method === 'GET' || request.method === 'HEAD') return {};
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY) {
      const error = new Error('请求体过大');
      error.status = 413;
      error.code = 'payload_too_large';
      throw error;
    }
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      const error = new Error('请求体必须是 JSON 对象');
      error.status = 400;
      error.code = 'invalid_json';
      throw error;
    }
    return parsed;
  } catch (cause) {
    if (cause.status) throw cause;
    const error = new Error('请求体不是合法 JSON');
    error.status = 400;
    error.code = 'invalid_json';
    throw error;
  }
}

export function createHttpServer({ service } = {}) {
  let ready = service ? Promise.resolve(service) : createService();
  return createServer(async (req, res) => {
    const cors = {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'content-type, x-actor',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
    };
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors).end();
      return;
    }
    try {
      const { app } = await ready;
      const url = new URL(req.url, 'http://localhost');
      const query = Object.fromEntries(url.searchParams.entries());
      const body = await readBody(req);
      const result = await app.handle({
        method: req.method,
        path: url.pathname,
        query,
        headers: req.headers,
        body,
      });
      res.writeHead(result.status, {
        ...cors,
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(JSON.stringify(result.body));
    } catch (error) {
      const status = error.status ?? 500;
      const payload = {
        error: error.code ?? 'internal_error',
        message: status === 500 ? '服务内部错误' : error.message,
        ...(error.details === undefined ? {} : { details: error.details }),
      };
      res.writeHead(status, { ...cors, 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(payload));
    }
  });
}

export async function listen({ port = Number(process.env.PORT ?? 8081), host = '127.0.0.1', file = process.env.DATA_FILE ?? null } = {}) {
  const service = await createService({ file });
  const server = createHttpServer({ service });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  return { server, service };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const { server } = await listen();
  console.log(`教案联盟服务监听 127.0.0.1:${server.address().port}`);
}
