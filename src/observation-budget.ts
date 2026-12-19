import { ProductError } from "./errors.js";

// Each resource phase has its own cooperative, monotonic deadline. Progress
// belongs to diagnostics, outside the content observations and their identities.
export class ObservationBudget {
  entries = 0;
  bytes = 0;
  private readonly deadline: number;

  constructor(
    private readonly phase: string,
    private readonly now = () => performance.now(),
  ) {
    this.deadline = now() + 30_000;
  }

  remaining() {
    const remaining = this.deadline - this.now();
    if (remaining <= 0)
      this.fail("TIMEOUT", "exceeded 30 seconds. Retry on a less busy host.");
    return Math.ceil(remaining);
  }

  check() {
    this.remaining();
  }

  fail(reason: string, message: string): never {
    throw new ProductError(
      "OBSERVATION_LIMIT",
      `${this.phase} ${message} Observed ${this.entries} entries and ${this.bytes} file bytes in this step.`,
      { phase: this.phase, reason, entries: this.entries, bytes: this.bytes },
    );
  }

  allocation(error: unknown) {
    const code = (error as NodeJS.ErrnoException).code;
    if (
      code === "ENOSPC" ||
      code === "EDQUOT" ||
      code === "ENOMEM" ||
      code === "EFBIG" ||
      code === "ERR_MEMORY_ALLOCATION_FAILED"
    )
      this.fail(
        "ALLOCATION",
        `could not allocate resources (${code}). Free space or memory, or use a scratch filesystem with sufficient capacity, then retry.`,
      );
  }
}
