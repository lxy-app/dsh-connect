export const CATALOG_SESSION_ID = '__catalog__';

export type SessionCatalogOptions = {
  serverUrl: string;
  accessToken: string;
  deviceId: string;
  workspaceId: string;
};

export type SessionCatalogHandlers = {
  onOpen: () => void;
  onClose: () => void;
  onSummary: () => void;
  onError: (error: { code: string; message: string; retryable: boolean }) => void;
};

export type SessionCatalogSocketFactory = new (
  target: string,
  protocols?: string | string[],
  options?: { headers?: Record<string, string> },
) => WebSocket;

export function buildSessionCatalogUrl(options: SessionCatalogOptions, web: boolean): string {
  const url = new URL(options.serverUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const base = url.pathname.replace(/\/+$/, '');
  url.pathname = `${base}/v1/mobile/session-catalog/ws`;
  const query = new URLSearchParams({
    deviceId: options.deviceId,
    workspaceId: options.workspaceId,
    sessionId: CATALOG_SESSION_ID,
  });
  if (web) query.set('accessToken', options.accessToken);
  url.search = query.toString();
  return url.toString();
}

export function openSessionCatalogStream(options: SessionCatalogOptions, handlers: SessionCatalogHandlers, web: boolean, socketFactory?: SessionCatalogSocketFactory): { close: () => void } {
  const url = buildSessionCatalogUrl(options, web);
  let closed = false;
  const RNWebSocket = socketFactory ?? WebSocket as unknown as SessionCatalogSocketFactory;
  let socket: WebSocket;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let reconnectAttempts = 0;
  let allowReconnect = true;

  const connect = (): void => {
    if (closed) return;
    socket = new RNWebSocket(url, undefined, web ? undefined : { headers: { Authorization: `Bearer ${options.accessToken}` } });
    socket.onopen = () => {
      reconnectAttempts = 0;
      if (!closed) handlers.onOpen();
    };
    socket.onmessage = (event) => {
      if (closed) return;
      const frame = parseFrame(event.data);
      if (!frame) return;
      if (frame.type === 'error') {
        const error = isRecord(frame.error) ? frame.error : {};
        const retryable = error.retryable !== false;
        allowReconnect = retryable;
        handlers.onError({
          code: typeof error.code === 'string' && error.code ? error.code : 'stream_error',
          message: typeof error.message === 'string' && error.message ? error.message : '目录实时更新失败。',
          retryable,
        });
        if (!retryable) closeSocket();
        return;
      }
      if (frame.type === 'event' && frame.kind === 'session.summary') {
        const type = isRecord(frame.data) && typeof frame.data.type === 'string' ? frame.data.type : '';
        if (type === 'user/message' || type === 'assistant/message' || type === 'turn/end') handlers.onSummary();
      }
    };
    socket.onerror = () => {
      if (closed) return;
      handlers.onError({ code: 'socket_error', message: '目录实时连接失败，将自动重连。', retryable: true });
      closeSocket();
    };
    socket.onclose = () => {
      if (closed) return;
      handlers.onClose();
      scheduleReconnect();
    };
  };

  const scheduleReconnect = (): void => {
    if (closed || !allowReconnect || reconnectTimer !== undefined) return;
    reconnectAttempts += 1;
    const delay = Math.min(30_000, 500 * 2 ** Math.min(reconnectAttempts, 6));
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      connect();
    }, delay);
  };

  const closeSocket = (): void => {
    try { socket.close(); } catch { /* closing an already closed socket is harmless */ }
  };

  connect();
  return {
    close: () => {
      closed = true;
      if (reconnectTimer !== undefined) clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
      closeSocket();
    },
  };
}

function parseFrame(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
