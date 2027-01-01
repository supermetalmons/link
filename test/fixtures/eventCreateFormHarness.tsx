import { requireValue } from "./browserAssertions";
import { settle as update } from "./reactAct";
import React, { useCallback, useLayoutEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { EventCreateForm } from "../../src/ui/event/EventCreateForm";
import { useEventCreateForm } from "../../src/ui/event/useEventCreateForm";
import {
  closeEventModal,
  getEventModalState,
  openEventModal,
} from "../../src/ui/event/modalState";
import type { EventClient } from "../../src/connection/eventClient";

type CreateResult = Awaited<ReturnType<EventClient["createEvent"]>>;
const requests: Array<{
  schedule: Parameters<EventClient["createEvent"]>[0];
  options: Parameters<EventClient["createEvent"]>[1];
  resolve: (result: CreateResult) => void;
  reject: (error: unknown) => void;
}> = [];

const eventClient: Pick<EventClient, "createEvent"> = {
  createEvent: (schedule, options) =>
    new Promise((resolve, reject) => {
      requests.push({ schedule, options, resolve, reject });
    }),
};

const root = createRoot(requireValue(document.getElementById("root")));
let currentForm: ReturnType<typeof useEventCreateForm>;
let setAllowed: (allowed: boolean) => void;
let starts = 0;

function Harness() {
  const [visible, setVisible] = useState(true);
  const [allowed, setCanCreateEvents] = useState(true);
  const onCreateStarted = useCallback(() => {
    starts += 1;
    setVisible(false);
  }, []);
  const form = useEventCreateForm(eventClient, onCreateStarted);
  useLayoutEffect(() => {
    currentForm = form;
    setAllowed = setCanCreateEvents;
  });
  return (
    <>
      <button onClick={() => setVisible((value) => !value)}>
        {visible ? "Hide form" : "Show form"}
      </button>
      <button
        onClick={() => {
          form.resetForOpen();
          setVisible(true);
        }}
      >
        Open experimental controls
      </button>
      <div id="form">
        {visible && <EventCreateForm form={form} canCreateEvents={allowed} />}
      </div>
    </>
  );
}

flushSync(() =>
  root.render(
    <React.StrictMode>
      <Harness />
    </React.StrictMode>,
  ),
);
export const eventCreateHarness = {
  snapshot: () => ({
    schedule: currentForm.schedule,
    isSundayMons: currentForm.isSundayMons,
    telegramAnnouncements: currentForm.telegramAnnouncements,
    isCreatingEvent: currentForm.isCreatingEvent,
    error: currentForm.error,
    requests: requests.map(({ schedule, options }) => ({
      schedule,
      options,
    })),
    starts,
    modal: getEventModalState(),
  }),
  setAllowed: (allowed: boolean) => flushSync(() => setAllowed(allowed)),
  dismiss: closeEventModal,
  openEvent: openEventModal,
  submitTwice: () => {
    flushSync(() => {
      currentForm.submit();
      currentForm.submit();
    });
  },
  async settle(index: number, result: CreateResult, error?: string) {
    await update(async () => {
      if (error !== undefined)
        requireValue(requests[index]).reject(new Error(error));
      else requireValue(requests[index]).resolve(result);
    });
  },
  dispose: () => flushSync(() => root.unmount()),
};
Object.assign(window, { eventCreateHarness });
