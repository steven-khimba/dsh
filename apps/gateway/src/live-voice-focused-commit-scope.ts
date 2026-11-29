import type { PendingCommit } from './live-voice-protocol.js';

/** Fences property evidence and safely drains focused commits that an explicit screen choice superseded. */
export class LiveVoiceFocusedCommitScope {
  private generation = 0;
  private readonly retired: PendingCommit[] = [];

  get current(): number { return this.generation; }
  get hasRetired(): boolean { return this.retired.length > 0; }

  advance(): number { return ++this.generation; }
  isCurrent(generation: number): boolean { return generation === this.generation; }
  takeRetired(): PendingCommit | undefined { return this.retired.shift(); }

  retire(pending: PendingCommit[], intakeId: string): number {
    let retired = 0;
    for (let index = pending.length - 1; index >= 0; index -= 1) {
      const commit = pending[index]!;
      if (commit.eircodeIntakeId !== intakeId) continue;
      pending.splice(index, 1);
      commit.acknowledge();
      this.retired.unshift(commit);
      retired += 1;
    }
    return retired;
  }

  reject(commandId: string | undefined): PendingCommit | undefined {
    const index = this.retired.findIndex(commit => commit.id === commandId);
    return index < 0 ? undefined : this.retired.splice(index, 1)[0];
  }

  discard(pending: PendingCommit[], ignoredProviderErrors: Set<string>): boolean {
    const incomplete = pending.length > 0;
    for (const commit of pending) commit.acknowledge();
    pending.length = 0;
    for (const commit of this.retired) ignoredProviderErrors.add(commit.id);
    this.retired.length = 0;
    return incomplete;
  }
}
