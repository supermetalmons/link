import { act } from "react";

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

export async function settle(work: () => void | Promise<void>) {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(work);
  } finally {
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
}
