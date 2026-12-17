import type {
  ContextWithSystemEvent,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { responseKey } from "./signals.ts";

export const CONTINUATION = "pi-insistent:continue";
export const BOUNDARY = "[Automated turn boundary; no user input.]";
type Messages = ContextWithSystemEvent["messages"];

interface Proposal {
  parentId: string | null;
  candidate: string;
  remaining: number;
  timestamp?: number;
}

interface Confirmed {
  remaining: number;
  reminder?: string;
}

// The SDK commits boundary drafts even on a late veto. Only the next Pi cycle
// and its matching context can confirm a resume. This is not a network receipt.
export class Resumes {
  proposed = 0;
  observed = 0;
  replies = 0;
  unconfirmed = 0;
  notObserved = 0;
  private pending?: Proposal;
  private awaiting?: string;
  private readonly confirmed = new Map<string, Confirmed>();

  propose(candidate: string, remaining: number, parentId: string | null) {
    this.proposed++;
    this.pending = { candidate, remaining, parentId };
  }

  startCycle(leaf: SessionEntry | undefined) {
    if (!this.pending) return;
    if (
      leaf?.type === "custom_message" &&
      leaf.parentId === this.pending.parentId &&
      leaf.customType === CONTINUATION &&
      leaf.content === BOUNDARY &&
      leaf.display === false &&
      leaf.details === undefined
    )
      this.pending.timestamp = Date.parse(leaf.timestamp);
  }

  private keyAt(messages: Messages, index: number) {
    const reply = messages[index - 1];
    const entry = messages[index];
    if (
      reply?.role === "assistant" &&
      entry?.role === "custom" &&
      entry.customType === CONTINUATION &&
      entry.display === false &&
      entry.details === undefined &&
      typeof entry.content === "string"
    ) {
      const key = `${entry.timestamp}:${responseKey(reply)}`;
      // Only our neutral entry or its own previous projection can be replayed.
      if (
        entry.content === BOUNDARY ||
        entry.content === this.confirmed.get(key)?.reminder
      )
        return key;
    }
  }

  project(messages: Messages) {
    if (!this.pending && !this.awaiting) return;
    const tail = messages.at(-1);
    const key = this.keyAt(messages, messages.length - 1);
    if (this.awaiting !== key) this.awaiting = undefined;
    const proposal = this.pending;
    if (!proposal) return;
    this.pending = undefined;
    if (
      proposal.timestamp === undefined ||
      tail?.role !== "custom" ||
      tail.content !== BOUNDARY ||
      tail.details !== undefined ||
      key !== `${proposal.timestamp}:${proposal.candidate}` ||
      this.confirmed.has(key)
    ) {
      this.unconfirmed++;
      return;
    }
    this.observed++;
    this.awaiting = key;
    this.confirmed.set(key, { remaining: proposal.remaining });
  }

  // Replaying history must not renumber earlier boundaries when an intervening
  // proposal consumed a slot but was superseded or lost during compaction.
  at(messages: Messages, index: number) {
    if (!this.confirmed.size) return;
    const key = this.keyAt(messages, index);
    if (key) return this.confirmed.get(key);
  }

  reply() {
    if (this.pending) {
      this.unconfirmed++;
      this.pending = undefined;
    }
    if (this.awaiting) {
      this.replies++;
      this.awaiting = undefined;
    }
  }

  finish() {
    if (this.pending) this.notObserved++;
    this.pending = undefined;
    this.awaiting = undefined;
  }
}
