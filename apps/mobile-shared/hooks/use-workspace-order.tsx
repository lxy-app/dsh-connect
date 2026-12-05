import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';

import {
  loadWorkspaceOrder,
  normalizeWorkspaceIds,
  queueWorkspaceOrderSave,
  type WorkspaceOrderScope,
  type WorkspaceOrderStorage,
} from '../lib/workspace-order';

type OrdersByDevice = Readonly<Record<string, readonly string[] | undefined>>;

type WorkspaceOrderContextValue = {
  readonly orders: OrdersByDevice;
  readonly load: (deviceId: string) => void;
  readonly setOrder: (deviceId: string, workspaceIds: readonly string[]) => void;
};

const WorkspaceOrderContext = createContext<WorkspaceOrderContextValue | null>(null);

type ProviderProps = {
  readonly scope: WorkspaceOrderScope | null;
  readonly storage: WorkspaceOrderStorage;
  readonly children: ReactNode;
};

/** Remounts the scoped store before another account can observe its preferences. */
export function WorkspaceOrderProvider(props: ProviderProps) {
  const { scope } = props;
  const key = scope ? `${scope.serverUrl}\u0000${scope.accountId}` : 'signed-out';
  return <ScopedWorkspaceOrderProvider key={key} {...props} />;
}

function ScopedWorkspaceOrderProvider({ scope, storage, children }: ProviderProps) {
  const [orders, setOrders] = useState<OrdersByDevice>({});
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const activeRef = useRef(true);
  const loadedRef = useRef(new Set<string>());
  const pendingRef = useRef(new Map<string, Promise<void>>());
  const revisionsRef = useRef(new Map<string, number>());

  useEffect(() => {
    activeRef.current = true;
    return () => {
      activeRef.current = false;
    };
  }, []);

  const load = useCallback((deviceId: string) => {
    const currentScope = scopeRef.current;
    if (!currentScope || !deviceId || loadedRef.current.has(deviceId) || pendingRef.current.has(deviceId)) return;
    const revision = revisionsRef.current.get(deviceId) ?? 0;
    const pending = loadWorkspaceOrder(storage, currentScope, deviceId)
      .then((workspaceIds) => {
        loadedRef.current.add(deviceId);
        if (!activeRef.current || (revisionsRef.current.get(deviceId) ?? 0) !== revision) return;
        setOrders((current) => ({ ...current, [deviceId]: workspaceIds }));
      })
      .finally(() => {
        pendingRef.current.delete(deviceId);
      });
    pendingRef.current.set(deviceId, pending);
  }, [storage]);

  const setOrder = useCallback((deviceId: string, workspaceIds: readonly string[]) => {
    const currentScope = scopeRef.current;
    if (!currentScope || !deviceId) return;
    const nextIds = normalizeWorkspaceIds(workspaceIds);
    revisionsRef.current.set(deviceId, (revisionsRef.current.get(deviceId) ?? 0) + 1);
    setOrders((current) => ({ ...current, [deviceId]: nextIds }));

    void queueWorkspaceOrderSave(storage, currentScope, deviceId, nextIds);
  }, [storage]);

  const value = useMemo(() => ({ orders, load, setOrder }), [load, orders, setOrder]);
  return <WorkspaceOrderContext.Provider value={value}>{children}</WorkspaceOrderContext.Provider>;
}

export function useWorkspaceOrder(deviceId?: string): {
  readonly order: readonly string[] | undefined;
  readonly setOrder: (workspaceIds: readonly string[]) => void;
} {
  const context = useContext(WorkspaceOrderContext);
  if (!context) throw new Error('useWorkspaceOrder must be used inside WorkspaceOrderProvider');
  const { load, setOrder } = context;

  useEffect(() => {
    if (deviceId) load(deviceId);
  }, [deviceId, load]);

  const update = useCallback((workspaceIds: readonly string[]) => {
    if (deviceId) setOrder(deviceId, workspaceIds);
  }, [deviceId, setOrder]);

  return {
    order: deviceId ? context.orders[deviceId] : undefined,
    setOrder: update,
  };
}
