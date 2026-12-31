// The interface between the engine and a translator back end (PLAN-plugin.md section 5).
// The engine splits the text, protects terms, checks the result and keeps the cache; a back end
// only turns one piece into the target language.

import type { Entry } from '../glossary.ts';
import type { Form } from '../markdown.ts';

export interface PieceRequest {
  /** The piece, with protected terms already in code spans. */
  text: string;
  /** Language codes, for example 'en' and 'ja'. */
  from: string;
  to: string;
  /** The context sentence (chat reply or document, plus the project description). */
  context: string;
  glossary: Entry[];
  /** Polite or plain form; undefined lets the back end choose. */
  form?: Form;
  /** The most tokens the back end may write. */
  maxTokens: number;
  /**
   * Aborted when nobody waits for the piece any more. The back end stops its request and throws;
   * a cancel is not an error of the server.
   */
  signal?: AbortSignal;
}

export interface Translation {
  text: string;
  /** The back end stopped at the token limit: the text is incomplete. */
  truncated: boolean;
  ms?: number;
  /** Tokens of the whole prompt and of the answer, as the server counts them; undefined: not told. */
  inTokens?: number;
  outTokens?: number;
}

/** True for a URL on this PC's loopback address (127.0.0.0/8, ::1, localhost). */
export function isLoopback(url: string): boolean {
  try {
    const host = new URL(url).hostname.replace(/^\[|\]$/g, '').toLowerCase();
    return host === 'localhost' || host === '::1' || /^127(\.\d{1,3}){3}$/.test(host);
  } catch {
    return false;
  }
}

export interface Backend {
  /**
   * Names the back end, its model and its prompt version in the cache key. A change of any of
   * them must change this string, so that old translations are not served again.
   */
  readonly cacheId: string;
  /** Pieces that may run at the same time. */
  readonly maxConcurrency: number;
  /**
   * True when the text leaves this PC (a server that is not on the loopback address). The setup
   * must ask for consent before such a back end is used (PLAN-plugin.md section 10).
   */
  readonly remote: boolean;
  /**
   * Background work (documents) starts a piece only while fewer calls than this ran in the last
   * minute, so that chat replies keep room under the server's request limit. Undefined: no limit.
   */
  readonly backgroundPerMinute?: number;
  /** Called each time the server refuses a request because of its request limit (core 0.20.0). */
  onRateLimit?: () => void;
  translate(req: PieceRequest): Promise<Translation>;
  /**
   * The forms to try, in order, while the hard checks fail. A back end that answers the same
   * request with the same text gains nothing from a second try with the same form.
   */
  attempts(form: Form): Array<Form | undefined>;
  /** Starts a managed server early; errors stay in the state. */
  warm(): void;
  /** Takes over a managed server that an earlier core left running; never starts one. */
  adopt?(): Promise<void>;
  status(): Record<string, unknown>;
  stop(): Promise<void>;
  /** Synchronous stop for the exit of the process. */
  stopSync(): void;
}
