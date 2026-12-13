import { canReadAuthorizedFile } from "../utils.js";
import { TextDecoder } from "node:util";
import { createReadStream } from "node:fs";
import {
  GREP_DEFAULT_TIMEOUT_MS,
  GREP_MAX_DIAGNOSTIC_NOTES,
} from "./constants.js";
import { sortGrepFiles, toDisplayPath } from "./paths.js";
import {
  countUnicodeScalars,
  grepEncoding,
  toGrepLineText,
} from "./text.js";
import type {
  GrepCapabilityMode,
  GrepContextLine,
  GrepExecutorName,
  GrepFileResult,
  GrepLineText,
  GrepMatch,
  GrepSearchError,
  GrepSearchExecution,
  GrepSearchOptions,
  GrepSearchPlan,
  GrepSearchResult,
} from "./types.js";

export interface GrepCollectorDiagnosticsInput {
  executor: GrepExecutorName;
  capabilityMode: GrepCapabilityMode;
  notes?: string[];
  trackScannedFileCount?: boolean;
}

interface MutableGrepFileResult {
  absolutePath: string;
  displayPath: string;
  matches: GrepMatch[];
}

export class GrepResultCollector {
  private readonly startedAt = Date.now();
  private readonly files = new Map<string, MutableGrepFileResult>();
  private resultChars = 0;
  private notes: string[];
  private scannedFileCount: number | undefined;
  private matchedLineCount = 0;
  private truncated = false;

  constructor(
    private readonly plan: GrepSearchPlan,
    private readonly diagnostics: GrepCollectorDiagnosticsInput,
    private readonly options: GrepSearchOptions = {},
  ) {
    this.notes = diagnostics.notes?.slice(0, GREP_MAX_DIAGNOSTIC_NOTES) ?? [];
    this.scannedFileCount =
      diagnostics.trackScannedFileCount === false ? undefined : 0;
  }

  get hasTruncated(): boolean {
    return this.truncated;
  }

  markTruncated(): void {
    this.truncated = true;
  }

  addNote(note: string): void {
    if (this.notes.length >= GREP_MAX_DIAGNOSTIC_NOTES) return;
    this.notes.push(note);
  }

  addScannedFileCount(scannedFileCount: number): void {
    this.scannedFileCount = (this.scannedFileCount ?? 0) + scannedFileCount;
  }

  getElapsedMs(): number {
    return Date.now() - this.startedAt;
  }

  getTimeoutMs(): number {
    return this.plan.query.timeoutMs ?? GREP_DEFAULT_TIMEOUT_MS;
  }

  getRemainingTimeoutMs(): number {
    return Math.max(0, this.getTimeoutMs() - this.getElapsedMs());
  }

  checkExecutionState(): GrepSearchError | null {
    if (this.options.abortSignal?.aborted) {
      return { code: "aborted", message: "Grep search was aborted." };
    }

    const timeoutMs = this.getTimeoutMs();
    if (this.getElapsedMs() >= timeoutMs) {
      return {
        code: "timeout",
        message: `Grep search timed out after ${timeoutMs}ms.`,
        elapsedMs: this.getElapsedMs(),
      };
    }

    return null;
  }

  beginFileScan(): boolean {
    const maxScannedFiles = this.options.maxScannedFiles;
    if (
      maxScannedFiles !== undefined &&
      this.scannedFileCount !== undefined &&
      this.scannedFileCount >= maxScannedFiles
    ) {
      this.truncated = true;
      return false;
    }

    if (this.scannedFileCount !== undefined) this.scannedFileCount++;
    return true;
  }

  async collectFile(absolutePath: string): Promise<GrepSearchError | null> {
    const stateError = this.checkExecutionState();
    if (stateError !== null) return stateError;

    const { contextLines, maxLineChars, pattern } = this.plan.query;
    const window: GrepContextLine[] = [];
    const hits: number[] = [];
    let line = 0;
    const flush = (through: number) => {
      while (hits.length && hits[0]! <= through) {
        const at = hits.shift()! - window[0]!.line;
        if (!this.addMatch(absolutePath, {
          ...window[at]!,
          contextBefore: window.slice(Math.max(0, at - contextLines), at),
          contextAfter: window.slice(at + 1, at + 1 + contextLines),
        })) return;
      }
    };

    // JS regular expressions need a whole logical line. Literal searches can
    // also span arbitrarily long lines with a bounded overlap.
    const literal = !/[.*+?^${}()|[\]\\]/u.test(pattern);
    const limit = 4 * 1024 * 1024;
    let pending = "", overflow = 0, matched = false;
    const append = (part: string) => {
      pending += part;
      if (pending.length <= limit) return;
      if (!literal || pattern.length > limit || maxLineChars * 2 > limit) {
        this.addNote(`Line ${line + 1} exceeds the bounded regular expression buffer.`);
        this.markTruncated();
        return;
      }
      matched ||= this.plan.regexp.test(pending);
      const retain = Math.max(pattern.length, maxLineChars * 2, 1);
      if (!overflow) preview = toGrepLineText(pending, maxLineChars).text;
      const cut = pending.length - retain;
      const boundary = cut > 0 && /[\uDC00-\uDFFF]/u.test(pending[cut]!) ? cut - 1 : cut;
      overflow += countUnicodeScalars(pending.slice(0, boundary));
      pending = pending.slice(boundary);
    };
    let preview = "";
    const endLine = () => {
      line++;
      if (matched || this.plan.regexp.test(pending)) hits.push(line);
      const text = overflow
        ? { text: preview, truncated: true, omittedScalars: overflow + countUnicodeScalars(pending) - maxLineChars }
        : toGrepLineText(pending, maxLineChars);
      window.push({ line, text });
      if (window.length > contextLines * 2 + 1) window.shift();
      flush(line - contextLines);
      pending = "";
      matched = false;
      overflow = 0;
    };

    // A NUL in the last block still invalidates the whole file. Roll back
    // only this candidate's bounded results, even if its output budget ran out.
    const startChars = this.resultChars, startMatches = this.matchedLineCount;
    const discard = () => {
      this.files.delete(absolutePath);
      this.resultChars = startChars;
      this.matchedLineCount = startMatches;
      this.truncated = false;
    };
    let decoder: TextDecoder | undefined;
    let afterCR = false;
    const consume = (block: string) => {
      if (!block) return;
      if (block.includes("\0")) { discard(); return true; }
      if (this.truncated) return;
      let start = afterCR && block[0] === "\n" ? 1 : 0;
      afterCR = block.endsWith("\r");
      for (let i = start; i < block.length; i++) {
        if (block[i] !== "\n" && block[i] !== "\r") continue;
        append(block.slice(start, i));
        if (this.truncated) return;
        endLine();
        if (this.truncated) return;
        if (block[i] === "\r" && block[i + 1] === "\n") i++;
        start = i + 1;
      }
      append(block.slice(start));
    };

    try {
      for await (const bytes of createReadStream(absolutePath, { signal: this.options.abortSignal })) {
        const error = this.checkExecutionState();
        if (error) return error;
        decoder ??= new TextDecoder(grepEncoding(bytes).replace("-bom", ""));
        if (consume(decoder.decode(bytes, { stream: true }))) return null;
      }
    } catch {
      discard();
      const error = this.checkExecutionState();
      if (error) return error;
      this.addNote(`Skipped unreadable file: ${toDisplayPath(absolutePath, this.plan.query.workingDirectory)}`);
      return null;
    }
    if (consume(decoder?.decode() ?? "")) return null;
    if (!this.truncated && (pending || overflow)) endLine();
    if (!this.truncated) flush(line);
    return this.checkExecutionState();
  }

  readonly stopped = () => this.checkExecutionState() !== null;

  canRead(file: string): Promise<boolean> {
    return canReadAuthorizedFile(file, this.options.authorizeFileAccess, this.stopped, this.options.abortSignal);
  }

  result(): GrepSearchExecution {
    const error = this.checkExecutionState();
    return error ? { ok: false, error } : { ok: true, result: this.finish() };
  }

  finish(): GrepSearchResult {
    const files = sortGrepFiles(
      Array.from(this.files.values(), toImmutableFileResult),
    );

    return {
      query: this.plan.query,
      files,
      matchedFileCount: files.length,
      matchedLineCount: this.matchedLineCount,
      truncated: this.truncated,
      diagnostics: {
        executor: this.diagnostics.executor,
        capabilityMode: this.diagnostics.capabilityMode,
        ...(this.scannedFileCount !== undefined
          ? { scannedFileCount: this.scannedFileCount }
          : {}),
        elapsedMs: Date.now() - this.startedAt,
        ...(this.notes.length > 0 ? { notes: [...this.notes] } : {}),
      },
    };
  }

  private addMatch(absolutePath: string, match: GrepMatch): boolean {
    if (!this.canAddNewMatch(absolutePath)) return false;
    const displayPath = toDisplayPath(
      absolutePath,
      this.plan.query.workingDirectory,
    );
    const estimatedChars = estimateMatchChars(displayPath, match);

    if (this.resultChars + estimatedChars > this.plan.query.maxResultChars) {
      this.truncated = true;
      return false;
    }

    const file = this.getOrCreateFile(absolutePath, displayPath);
    file.matches.push(match);
    this.resultChars += estimatedChars;
    this.matchedLineCount++;
    return true;
  }

  private canAddNewMatch(absolutePath: string): boolean {
    const maxMatchedLines = this.plan.query.maxMatchedLines;
    if (
      maxMatchedLines !== undefined &&
      this.matchedLineCount >= maxMatchedLines
    ) {
      this.truncated = true;
      return false;
    }

    const maxMatchedFiles = this.plan.query.maxMatchedFiles;
    if (
      maxMatchedFiles !== undefined &&
      !this.files.has(absolutePath) &&
      this.files.size >= maxMatchedFiles
    ) {
      this.truncated = true;
      return false;
    }

    return true;
  }

  private getOrCreateFile(
    absolutePath: string,
    displayPath: string,
  ): MutableGrepFileResult {
    const existing = this.files.get(absolutePath);
    if (existing !== undefined) return existing;

    const file = {
      absolutePath,
      displayPath,
      matches: [],
    };
    this.files.set(absolutePath, file);
    return file;
  }
}

function estimateMatchChars(displayPath: string, match: GrepMatch): number {
  return (
    displayPath.length +
    estimateLineTextChars(match.text) +
    sumLineTextChars(match.contextBefore.map((line) => line.text)) +
    sumLineTextChars(match.contextAfter.map((line) => line.text)) +
    32
  );
}

function sumLineTextChars(lines: readonly GrepLineText[]): number {
  return lines.reduce((total, line) => total + estimateLineTextChars(line), 0);
}

function estimateLineTextChars(line: GrepLineText): number {
  return line.text.length + (line.truncated ? 32 : 0);
}

function toImmutableFileResult(file: MutableGrepFileResult): GrepFileResult {
  return {
    absolutePath: file.absolutePath,
    displayPath: file.displayPath,
    matches: [...file.matches],
  };
}
