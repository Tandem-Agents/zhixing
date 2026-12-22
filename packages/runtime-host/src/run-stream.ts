import type { AgentYield } from "@zhixing-ai/core/types";

type Frame = { value: AgentYield; acknowledge?: () => void };
const MAX_QUEUED_TEXT_CHARS = 4096;
const MAX_QUEUED_EVENTS = 16;

/** One push/pull boundary. Only neighbouring deltas coalesce. Other events wait for delivery. */
export function createRunStream<T>(
  start: (emit: (event: AgentYield) => Promise<void> | void) => Promise<T>,
  interrupt: () => void,
) {
  const frames: Frame[] = [];
  let current: Frame | undefined;
  let chars = 0;
  let closed = false;
  let wake: (() => void) | undefined;
  let terminal: { ok: true; value: T } | { ok: false; error: unknown } | undefined;
  const notify = () => { wake?.(); wake = undefined; };
  const size = (event: AgentYield) => event.type === "text_delta" ? event.text.length
    : event.type === "thinking_delta" ? event.thinking.length : 0;
  const emit = (value: AgentYield) => {
    if (closed) return;
    let tail = frames.at(-1);
    if (tail?.value.type === "text_delta" && value.type === "text_delta" &&
        tail.value.reply === value.reply && (tail.value.offset === undefined
          ? value.offset === undefined : value.offset === tail.value.offset + tail.value.text.length)) {
      tail.value = { ...tail.value, text: tail.value.text + value.text };
    } else if (tail?.value.type === "thinking_delta" && value.type === "thinking_delta") {
      tail.value = { type: "thinking_delta", thinking: tail.value.thinking + value.thinking };
    } else {
      tail = { value };
      frames.push(tail);
    }
    chars += size(value);
    notify();
    if ((value.type !== "text_delta" && value.type !== "thinking_delta")
        || chars >= MAX_QUEUED_TEXT_CHARS || frames.length >= MAX_QUEUED_EVENTS) {
      const pending = tail;
      return new Promise<void>((resolve) => {
        const previous = pending.acknowledge;
        pending.acknowledge = () => { previous?.(); resolve(); };
      });
    }
  };

  const producer = Promise.resolve().then(() => start(emit)).then(
    value => { terminal = { ok: true, value }; notify(); },
    error => { terminal = { ok: false, error }; notify(); },
  );
  function close() {
    if (!closed) {
      closed = true;
      if (!terminal) interrupt();
      current?.acknowledge?.();
      for (const frame of frames) frame.acknowledge?.();
      frames.length = chars = 0;
    }
    return producer;
  }
  async function* read(): AsyncGenerator<AgentYield, T> {
    try {
      for (;;) {
        current = frames.shift();
        if (current) {
          chars -= size(current.value);
          try { yield current.value; } finally { current.acknowledge?.(); current = undefined; }
        } else if (terminal) {
          if (!terminal.ok) throw terminal.error;
          return terminal.value;
        } else await new Promise<void>(resolve => { wake = resolve; });
      }
    } finally {
      await close();
    }
  }
  return { read, close };
}
