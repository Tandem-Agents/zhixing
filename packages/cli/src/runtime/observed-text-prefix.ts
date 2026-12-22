import { createHash, type Hash } from 'node:crypto';
import { finalAssistantMessageOf, finalReplyIndex, type AgentYield, type Message } from '@zhixing-ai/core/types';

const STRIDE = Math.floor(32 * 1024 / 3);

/** An observed run needs only prefix identity, never another retained copy of
 * its full output. Hash code units so split surrogate pairs compare exactly as
 * the original JavaScript startsWith contract, independently of event splits. */
export class ObservedTextPrefix {
  #hash: Hash = createHash('sha256');
  #units = 0;
  #reply = 0;
  #messageEnded = false;

  /** A snapshot closes exactly one response. The surface consumes only deltas
   * for body text, including any tail missing from its live stream. */
  observe(event: AgentYield, emit: (value: AgentYield) => void, omitted = false): void {
    if (event.type !== 'text_delta' && event.type !== 'assistant_message') return emit(event);
    const reply = event.reply ?? this.#reply + Number(this.#messageEnded);
    if (reply < this.#reply || (reply === this.#reply && this.#messageEnded)) return;
    this.select(reply);
    if (event.type === 'text_delta') {
      // Joining midway or missing a piece cannot create a new displayable prefix.
      if (event.offset !== undefined && event.offset !== this.#units) return;
      emit(event);
      this.append(event.text);
      return;
    }
    if (!omitted) for (const text of this.remaining(event.message)) {
      emit({ type: 'text_delta', text });
      this.append(text);
    }
    this.#messageEnded = true;
    emit(event);
  }

  select(reply: number): void {
    if (reply !== this.#reply) this.reset(reply);
  }

  *final(messages: readonly Message[]): Generator<string> {
    const reply = finalReplyIndex(messages);
    if (reply < 0) return;
    this.select(reply);
    yield* this.remaining(finalAssistantMessageOf(messages));
  }

  append(text: string): void {
    for (let at = 0; at < text.length; at += STRIDE) this.#hash.update(Buffer.from(text.slice(at, at + STRIDE), 'utf16le'));
    this.#units += text.length;
  }
  reset(reply = 0): void { this.#hash = createHash('sha256'); this.#units = 0; this.#reply = reply; this.#messageEnded = false; }
  /** Validate an already displayed prefix and replay its suffix using bounded
   * source pages. The producer can be reopened without retaining its body. */
  async *remainingStream(source: () => AsyncIterable<string>): AsyncGenerator<string> {
    let remaining = this.#units;
    const hash = createHash('sha256');
    if (remaining) {
      for await (const text of source()) {
        const count = Math.min(remaining, text.length);
        hash.update(Buffer.from(text.slice(0, count), 'utf16le')); remaining -= count;
        if (!remaining) break;
      }
      if (remaining || hash.digest('hex') !== this.#hash.copy().digest('hex')) this.reset(this.#reply);
    }
    let skip = this.#units;
    for await (const text of source()) {
      const count = Math.min(skip, text.length); skip -= count;
      for (let at = count; at < text.length;) {
        let end = Math.min(text.length, at + STRIDE);
        if (end < text.length && isHigh(text.charCodeAt(end - 1)) && isLow(text.charCodeAt(end))) end--;
        yield text.slice(at, end); at = end;
      }
    }
  }
  *remaining(message: Message | undefined): Generator<string> {
    if (!this.#matches(message)) this.reset(this.#reply);
    let skip = this.#units;
    let batch = '';
    for (const text of parts(message)) {
      const start = Math.min(skip, text.length); skip -= start;
      for (let at = start; at < text.length;) {
        let end = Math.min(text.length, at + STRIDE - batch.length);
        if (end < text.length && end > at && isHigh(text.charCodeAt(end - 1)) && isLow(text.charCodeAt(end))) end--;
        if (end === at) { yield batch; batch = ''; continue; }
        batch += text.slice(at, end); at = end;
        if (batch.length >= STRIDE - 1) { yield batch; batch = ''; }
      }
    }
    if (batch) yield batch;
  }

  #matches(message: Message | undefined): boolean {
    if (!this.#units) return true;
    const hash = createHash('sha256'); let remaining = this.#units;
    for (const text of parts(message)) {
      for (let at = 0; at < text.length && remaining;) {
        const count = Math.min(STRIDE, text.length - at, remaining);
        hash.update(Buffer.from(text.slice(at, at + count), 'utf16le')); at += count; remaining -= count;
      }
      if (!remaining) return hash.digest('hex') === this.#hash.copy().digest('hex');
    }
    return false;
  }
}

function* parts(message: Message | undefined): Generator<string> {
  for (const block of message?.content ?? []) if (block.type === 'text') yield block.text;
}
const isHigh = (unit: number) => unit >= 0xd800 && unit <= 0xdbff;
const isLow = (unit: number) => unit >= 0xdc00 && unit <= 0xdfff;
