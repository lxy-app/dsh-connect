#!/usr/bin/env node
/**
 * Local-only DeepSeek/Anthropic Messages compatible fixture.
 *
 * - Listens on 127.0.0.1:0 and prints one structured JSON startup line with `port`.
 * - Never performs outbound network requests, never reads real credentials, and never
 *   logs request headers, API keys, or message bodies.
 */
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const DEFAULT_HOST = '127.0.0.1';
const REPLY_TEXT = 'DSH fixture reply';
const REPLY_PARTS = ['DSH fixture ', 'reply'];
const MAX_BODY_BYTES = 32 * 1024 * 1024;
const CHUNK_DELAY_MS = 15;
const DEFAULT_FILE_TTL_SECONDS = 604_800;

const MESSAGES_PATHS = new Set(['/v1/messages', '/anthropic/v1/messages', '/messages']);
const MODELS_PATHS = new Set(['/models', '/v1/models', '/anthropic/v1/models']);
const FILES_PATHS = new Set(['/v1/files', '/files', '/anthropic/v1/files']);
const CHAT_COMPLETIONS_PATHS = new Set(['/v1/chat/completions', '/chat/completions']);
const FILE_PREFIXES = ['/v1/files/', '/files/', '/anthropic/v1/files/'];

function modelEntry() {
  return {
    id: 'deepseek-flash',
    object: 'model',
    name: 'DeepSeek Flash (local fixture)',
    created: 1_700_000_000,
    owned_by: 'dsh-local-fixture',
    input_modalities: ['text', 'image'],
    output_modalities: ['text'],
    context_window: 1_048_576,
    max_output_tokens: 65_536,
    api_capabilities: {
      anthropic_messages: {
        system_prompt_update: 'in-history',
        tool_update: 'addition-only',
      },
    },
  };
}

function sendJson(res, statusCode, body) {
  if (res.writableEnded || res.destroyed) return;
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
  });
  res.end(payload);
}

/** Static error responses only: never include parser messages or input snippets. */
function sendError(res, statusCode, type, message) {
  sendJson(res, statusCode, { type: 'error', error: { type, message } });
}

function readBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;

    const fail = (code) => {
      if (settled) return;
      settled = true;
      reject(Object.assign(new Error(code), { code }));
    };

    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        fail('body_too_large');
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('aborted', () => fail('aborted'));
    req.on('error', () => fail('aborted'));
  });
}

function safeFilename(raw) {
  if (typeof raw !== 'string') return 'fixture-upload.bin';
  const base = raw.split(/[\\/]/u).pop() ?? '';
  const cleaned = base.replace(/[\u0000-\u001f\u007f]/gu, '').trim().slice(0, 255);
  return cleaned.length > 0 ? cleaned : 'fixture-upload.bin';
}

/** Minimal in-memory multipart/form-data reader for fixture uploads. */
function parseMultipart(body, contentTypeHeader) {
  const match = /boundary=(?:"([^"]+)"|([^;\s]+))/iu.exec(contentTypeHeader ?? '');
  if (!match) return { file: null, fields: new Map() };
  const boundaryToken = (match[1] ?? match[2] ?? '').trim();
  if (!boundaryToken) return { file: null, fields: new Map() };

  const openBoundary = Buffer.from(`--${boundaryToken}`, 'utf8');
  const nextBoundaryMarker = Buffer.from(`\r\n--${boundaryToken}`, 'utf8');
  const fields = new Map();
  let file = null;

  let cursor = body.indexOf(openBoundary);
  while (cursor !== -1) {
    let partStart = cursor + openBoundary.length;
    const after = body.subarray(partStart, partStart + 2).toString('latin1');
    if (after === '--') break;
    if (after === '\r\n') partStart += 2;

    const nextBoundary = body.indexOf(nextBoundaryMarker, partStart);
    if (nextBoundary === -1) break;

    const part = body.subarray(partStart, nextBoundary);
    const headerEnd = part.indexOf('\r\n\r\n');
    if (headerEnd !== -1) {
      const rawHeaders = part.subarray(0, headerEnd).toString('utf8');
      const content = part.subarray(headerEnd + 4);
      const disposition = /content-disposition:\s*([^\r\n]+)/iu.exec(rawHeaders)?.[1] ?? '';
      const fieldName = /(?:^|;)\s*name="([^"]*)"/iu.exec(disposition)?.[1] ?? '';
      if (fieldName === 'file' && file === null) {
        const filenameMatch = /filename="([^"]*)"/iu.exec(disposition)?.[1];
        const mimeType = /^content-type:\s*([^\r\n]+)/imu.exec(rawHeaders)?.[1]?.trim() || 'application/octet-stream';
        file = { content, filename: safeFilename(filenameMatch), mimeType };
      } else if (fieldName.length > 0) {
        fields.set(fieldName, content.toString('utf8'));
      }
    }
    cursor = nextBoundary + 2;
  }
  return { file, fields };
}

function matchFileItemId(pathname) {
  for (const prefix of FILE_PREFIXES) {
    if (!pathname.startsWith(prefix)) continue;
    const rest = pathname.slice(prefix.length);
    if (rest.length === 0 || rest.includes('/')) return null;
    try {
      return decodeURIComponent(rest);
    } catch {
      return null;
    }
  }
  return null;
}

function writeSseFrame(res, eventName, data) {
  const frame = eventName
    ? `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`
    : `data: ${JSON.stringify(data)}\n\n`;
  res.write(frame);
}

function delay(ms, activeTimers) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      activeTimers.delete(timer);
      resolve();
    }, ms);
    activeTimers.add(timer);
  });
}

function messagesEvents(model) {
  const id = `msg_${randomUUID().replace(/-/gu, '')}`;
  return [
    {
      event: 'message_start',
      data: {
        type: 'message_start',
        message: {
          id,
          type: 'message',
          role: 'assistant',
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: {
            input_tokens: 10,
            output_tokens: 0,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
          },
        },
      },
    },
    {
      event: 'content_block_start',
      data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    },
    ...REPLY_PARTS.map((text) => ({
      event: 'content_block_delta',
      data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    })),
    {
      event: 'content_block_stop',
      data: { type: 'content_block_stop', index: 0 },
    },
    {
      event: 'message_delta',
      data: {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 6 },
      },
    },
    {
      event: 'message_stop',
      data: { type: 'message_stop' },
    },
  ];
}

function chatCompletionChunks(model) {
  const id = `chatcmpl_${randomUUID().replace(/-/gu, '')}`;
  const created = Math.floor(Date.now() / 1000);
  return [
    {
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [{ index: 0, delta: { role: 'assistant', content: REPLY_PARTS[0] }, finish_reason: null }],
    },
    {
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [{ index: 0, delta: { content: REPLY_PARTS[1] }, finish_reason: null }],
    },
    {
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 6, total_tokens: 16 },
    },
  ];
}

async function streamEvents(req, res, items, activeStreams, activeTimers, { openAiDone = false } = {}) {
  activeStreams.add(res);
  res.on('error', () => {});
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
    'access-control-allow-origin': '*',
    'x-request-id': `req_${randomUUID().replace(/-/gu, '')}`,
  });
  res.flushHeaders();

  let closed = false;
  const onClose = () => {
    closed = true;
  };
  res.on('close', onClose);

  for (const item of items) {
    if (closed || res.destroyed || res.writableEnded) break;
    if (item.event) writeSseFrame(res, item.event, item.data);
    else writeSseFrame(res, null, item);
    await delay(CHUNK_DELAY_MS, activeTimers);
  }

  if (!closed && !res.destroyed && !res.writableEnded) {
    if (openAiDone) res.write('data: [DONE]\n\n');
    res.end();
  }
  activeStreams.delete(res);
}

export async function startFixtureServer({ host = DEFAULT_HOST, port = 0 } = {}) {
  const files = new Map();
  const activeStreams = new Set();
  const activeTimers = new Set();
  let closing = false;

  const server = http.createServer((req, res) => {
    void handleRequest(req, res).catch(() => {
      if (!res.headersSent && !res.writableEnded && !res.destroyed) {
        sendError(res, 500, 'api_error', 'Fixture internal error');
      } else if (!res.destroyed) {
        res.destroy();
      }
    });
  });

  server.on('connection', (socket) => {
    socket.on('error', () => {});
  });

  async function handleRequest(req, res) {
    res.on('error', () => {});
    if (closing) {
      sendError(res, 503, 'api_error', 'Fixture is shutting down');
      return;
    }

    let pathname;
    try {
      pathname = new URL(req.url ?? '/', `http://${host}`).pathname.replace(/\/+$/u, '') || '/';
    } catch {
      sendError(res, 400, 'invalid_request_error', 'Invalid request path');
      return;
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
        'access-control-allow-headers': '*',
      });
      res.end();
      return;
    }

    if (req.method === 'GET' && pathname === '/healthz') {
      sendJson(res, 200, { status: 'ok', ok: true });
      return;
    }

    if (req.method === 'GET' && MODELS_PATHS.has(pathname)) {
      sendJson(res, 200, {
        object: 'list',
        data: [modelEntry()],
        has_more: false,
        first_id: 'deepseek-flash',
        last_id: 'deepseek-flash',
      });
      return;
    }

    if (req.method === 'POST' && (MESSAGES_PATHS.has(pathname) || CHAT_COMPLETIONS_PATHS.has(pathname))) {
      let raw;
      try {
        raw = await readBody(req);
      } catch (error) {
        if (error?.code === 'body_too_large') {
          sendError(res, 413, 'invalid_request_error', 'Request body is too large');
        }
        return;
      }

      let body;
      try {
        body = JSON.parse(raw.toString('utf8'));
      } catch {
        sendError(res, 400, 'invalid_request_error', 'Request body must be valid JSON');
        return;
      }

      if (body === null || typeof body !== 'object' || Array.isArray(body) || !Array.isArray(body.messages)) {
        sendError(res, 400, 'invalid_request_error', 'JSON body must be an object with a messages array');
        return;
      }

      const model = typeof body.model === 'string' && body.model.trim().length > 0 ? body.model : 'deepseek-flash';
      if (MESSAGES_PATHS.has(pathname)) {
        await streamEvents(req, res, messagesEvents(model), activeStreams, activeTimers);
      } else {
        await streamEvents(req, res, chatCompletionChunks(model), activeStreams, activeTimers, { openAiDone: true });
      }
      return;
    }

    if (req.method === 'POST' && FILES_PATHS.has(pathname)) {
      let raw;
      try {
        raw = await readBody(req);
      } catch (error) {
        if (error?.code === 'body_too_large') {
          sendError(res, 413, 'invalid_request_error', 'Upload body is too large');
        }
        return;
      }

      const contentType = typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : '';
      let length = raw.byteLength;
      let filename = 'fixture-upload.bin';
      let mimeType = 'application/octet-stream';
      let expiresAfterSeconds = DEFAULT_FILE_TTL_SECONDS;

      if (contentType.toLowerCase().startsWith('multipart/form-data')) {
        const { file, fields } = parseMultipart(raw, contentType);
        if (file !== null) {
          length = file.content.byteLength;
          filename = file.filename;
          mimeType = file.mimeType;
        }
        const requestedTtl = Number(fields.get('expires_after[seconds]'));
        if (Number.isSafeInteger(requestedTtl) && requestedTtl >= 3_600 && requestedTtl <= 2_592_000) {
          expiresAfterSeconds = requestedTtl;
        }
      } else if (contentType.toLowerCase().includes('application/json')) {
        try {
          const parsed = JSON.parse(raw.toString('utf8'));
          if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
            filename = safeFilename(typeof parsed.filename === 'string' ? parsed.filename : undefined);
            if (typeof parsed.mime_type === 'string' && parsed.mime_type.length > 0) mimeType = parsed.mime_type;
            if (typeof parsed.content_base64 === 'string') {
              length = Buffer.from(parsed.content_base64, 'base64').byteLength;
            } else if (typeof parsed.content === 'string') {
              length = Buffer.byteLength(parsed.content);
            }
          }
        } catch {
          sendError(res, 400, 'invalid_request_error', 'Upload JSON must be valid JSON');
          return;
        }
      }

      const now = new Date();
      const record = {
        id: `file_${randomUUID().replace(/-/gu, '')}`,
        type: 'file',
        filename,
        mime_type: mimeType,
        size_bytes: length,
        bytes: length,
        created_at: now.toISOString(),
        expires_at: new Date(now.getTime() + expiresAfterSeconds * 1000).toISOString(),
      };
      files.set(record.id, record);
      sendJson(res, 200, record);
      return;
    }

    if (req.method === 'GET' && FILES_PATHS.has(pathname)) {
      const data = [...files.values()];
      sendJson(res, 200, {
        object: 'list',
        data,
        first_id: data[0]?.id,
        last_id: data.at(-1)?.id,
        has_more: false,
      });
      return;
    }

    const fileId = matchFileItemId(pathname);
    if (fileId !== null && (req.method === 'GET' || req.method === 'DELETE')) {
      const record = files.get(fileId);
      if (!record) {
        sendError(res, 404, 'not_found_error', 'File not found');
        return;
      }
      if (req.method === 'DELETE') {
        files.delete(fileId);
        sendJson(res, 200, { id: fileId, type: 'file_deleted' });
      } else {
        sendJson(res, 200, record);
      }
      return;
    }

    sendError(res, 404, 'not_found_error', 'Endpoint not found');
  }

  await new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });

  const address = server.address();
  const actualPort = typeof address === 'object' && address !== null ? address.port : port;

  const close = () => new Promise((resolve) => {
    if (closing) {
      resolve();
      return;
    }
    closing = true;
    for (const timer of activeTimers) clearTimeout(timer);
    activeTimers.clear();
    for (const res of activeStreams) res.destroy();
    activeStreams.clear();
    files.clear();
    server.close(() => resolve());
    server.closeAllConnections();
  });

  return { server, host, port: actualPort, close };
}

async function main() {
  const { port, close } = await startFixtureServer({ host: DEFAULT_HOST, port: 0 });
  const startup = {
    event: 'listening',
    ready: true,
    host: DEFAULT_HOST,
    port,
    baseUrl: `http://${DEFAULT_HOST}:${port}`,
  };
  process.stdout.write(`${JSON.stringify(startup)}\n`);

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    const fallback = setTimeout(() => process.exit(0), 2_000);
    fallback.unref();
    void close().then(() => {
      clearTimeout(fallback);
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

const entryUrl = process.argv[1] ? pathToFileURL(process.argv[1]).href : '';
if (import.meta.url === entryUrl) {
  main().catch(() => {
    process.stderr.write('{"event":"startup_failed"}\n');
    process.exit(1);
  });
}

export { REPLY_TEXT };
