type Poll = (current: () => boolean) => Promise<{ paired?: boolean }>;

export function freshRemoteCommand(createdAt: string, now = Date.now()) {
  const age = now - Date.parse(createdAt);
  return age >= 0 && age < 120_000;
}

/** Consent belongs to this signed-in Studio process, not to the device's next user. */
export class RemoteDelivery {
  private timer?: ReturnType<typeof setTimeout>;
  private session: number | null = null;
  private revision = 0;
  private failures = 0;

  constructor(
    private readonly generation: () => number | null,
    private readonly poll: Poll,
  ) {}

  enabled() {
    if (this.session !== null && this.session !== this.generation()) this.setEnabled(false);
    return this.session !== null;
  }

  setEnabled(value: boolean) {
    clearTimeout(this.timer);
    const revision = ++this.revision;
    this.failures = 0;
    this.session = value === true ? this.generation() : null;
    if (this.session === null) return false;
    void this.tick(revision);
    return true;
  }

  private async tick(revision: number) {
    const current = () => revision === this.revision && this.enabled();
    if (!current()) return;
    let delay = 750;
    try {
      const result = await this.poll(current);
      if (!current()) return;
      this.failures = 0;
      if (result.paired === false) delay = 5_000;
    } catch {
      if (!current()) return;
      delay = Math.min(30_000, 1000 * 2 ** Math.min(this.failures++, 5));
    }
    this.timer = setTimeout(() => void this.tick(revision), delay);
  }
}
