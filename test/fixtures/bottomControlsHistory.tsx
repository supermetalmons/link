import type { Ref } from "react";

export default function History({ ref }: { ref?: Ref<HTMLDivElement> }) {
  return (
    <div
      ref={ref}
      data-testid="history-popup"
      style={{ position: "fixed", top: 200, left: 10 }}
    >
      <button>History contents</button>
    </div>
  );
}
