import { createContext, useContext, useSyncExternalStore } from "react";
import type { ControlStore } from "./store/ControlStore";

export const ControlContext = createContext<ControlStore | null>(null);

export function useControl(): ControlStore {
  const store = useContext(ControlContext);
  if (!store) throw new Error("ControlContext is missing");
  useSyncExternalStore(store.subscribe, () => store.version, () => store.version);
  return store;
}
