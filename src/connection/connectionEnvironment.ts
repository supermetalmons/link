import type { ConnectionServices } from "./browserConnectionServices";

export type ConnectionEnvironment = ReturnType<
  typeof createConnectionEnvironment
>;

export function createConnectionEnvironment(
  services: Pick<
    ConnectionServices,
    | "window"
    | "document"
    | "navigator"
    | "console"
    | "createSocket"
    | "setTimer"
    | "clearTimer"
  >,
) {
  function addVisibilityListener(listener: () => void) {
    const { document } = services;
    if (!document) return () => {};
    document.addEventListener("visibilitychange", listener);
    return () => document.removeEventListener("visibilitychange", listener);
  }

  function addOnlineListener(listener: () => void) {
    const { window } = services;
    if (!window) return () => {};
    window.addEventListener("online", listener);
    return () => window.removeEventListener("online", listener);
  }

  function addWakeListener(listener: () => void) {
    const { window } = services;
    if (!window) return () => {};
    const offOnline = addOnlineListener(listener);
    const offVisibility = addVisibilityListener(listener);
    window.addEventListener("offline", listener);
    window.addEventListener("pageshow", listener);
    return () => {
      offOnline();
      offVisibility();
      window.removeEventListener("offline", listener);
      window.removeEventListener("pageshow", listener);
    };
  }

  return {
    addVisibilityListener,
    addOnlineListener,
    addWakeListener,
    isVisible: () =>
      !services.document || services.document.visibilityState !== "hidden",
    isForeground: () =>
      !services.document || services.document.visibilityState === "visible",
    isOnline: () => !services.navigator || services.navigator.onLine,
    clearTimer: services.clearTimer,
    setTimer: services.setTimer,
    createSocket: services.createSocket,
    now: () => Date.now(),
    random: Math.random,
    logContextEvent(event: string, payload: Record<string, unknown> = {}) {
      if (!import.meta.env?.PROD) services.console.log(event, payload);
    },
  };
}
