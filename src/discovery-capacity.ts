import { statfsSync, type BigIntStatsFs } from "node:fs";
import { freemem } from "node:os";
import type { ObservationBudget } from "./observation-budget.js";

const minimumBlock = 4096n;
const byteReserve = 256n * 1024n * 1024n;
const inodeReserve = 1024n;
export const copyCapacityInterval = 64n * 1024n * 1024n;

// Linux statfs magic values for filesystems whose allocation is accounted as
// disk space. Overlay, tmpfs, ramfs and unknown backing are memory-checked.
const diskTypes = new Set([
  0xef53n, // ext2/3/4
  0x9123683en, // btrfs
  0x58465342n, // XFS
  0x2fc12fc1n, // ZFS
  0xf2f52010n, // F2FS
]);
const unavailableCount = (1n << 64n) - 1n;
type ScratchFilesystem = Pick<
  BigIntStatsFs,
  "type" | "bsize" | "bavail" | "blocks" | "files" | "ffree"
>;

// Seam (deferred): scratch filesystem and memory readings; consumers: 1; extract at 3.
export interface DiscoveryCopyHost {
  platform: NodeJS.Platform;
  filesystem: (path: string) => ScratchFilesystem;
  hostMemory: () => number;
  processMemory: () => number;
}

function processMemory() {
  const available = process.availableMemory();
  const limit = process.constrainedMemory();
  return limit > 0
    ? Math.min(available, Math.max(0, limit - process.memoryUsage.rss()))
    : available;
}
const host: DiscoveryCopyHost = {
  platform: process.platform,
  filesystem: (path) => statfsSync(path, { bigint: true }),
  hostMemory: freemem,
  processMemory,
};

export function discoveryCapacity(
  path: string,
  budget: ObservationBudget,
  reader = host,
) {
  function unavailable(measurement: string): never {
    return budget.fail(
      "CAPACITY_UNAVAILABLE",
      `cannot measure ${measurement}. Use a scratch filesystem and host that report available capacity, then retry.`,
    );
  }
  function sample() {
    let stat: ScratchFilesystem;
    try {
      stat = reader.filesystem(path);
    } catch {
      return unavailable("scratch filesystem capacity");
    }
    if (
      stat.bsize <= 0n ||
      stat.bsize >= unavailableCount ||
      stat.blocks <= 0n ||
      stat.blocks >= unavailableCount ||
      stat.bavail < 0n ||
      stat.bavail > stat.blocks ||
      stat.files < 0n ||
      stat.files >= unavailableCount ||
      stat.ffree < 0n ||
      stat.ffree > stat.files
    )
      return unavailable("scratch filesystem blocks and inodes");
    return stat;
  }

  const initial = sample();
  const block = initial.bsize > minimumBlock ? initial.bsize : minimumBlock;
  const memoryBound =
    reader.platform !== "linux" || !diskTypes.has(initial.type);
  return {
    allocation(bytes: number) {
      return ((BigInt(bytes) + block - 1n) / block + 1n) * block;
    },
    verify(bytes: bigint, entries: number) {
      const stat = sample();
      if (stat.bsize !== initial.bsize || stat.type !== initial.type)
        unavailable("stable scratch filesystem capacity");
      if (stat.bavail * stat.bsize < bytes + byteReserve)
        budget.fail(
          "SCRATCH_BYTES",
          "needs space for the remaining copy plus 256 MiB free. Free space or change the scratch filesystem, then retry.",
        );
      if (stat.files > 0n && stat.ffree < BigInt(entries) + inodeReserve)
        budget.fail(
          "SCRATCH_INODES",
          "needs inodes for the remaining entries plus 1,024 free. Free inodes or change the scratch filesystem, then retry.",
        );
      if (memoryBound) {
        for (const [label, read] of [
          ["host", reader.hostMemory],
          ["process", reader.processMemory],
        ] as const) {
          let available: number;
          try {
            available = read();
          } catch {
            return unavailable(`available ${label} memory`);
          }
          if (!Number.isSafeInteger(available) || available <= 0)
            unavailable(`available ${label} memory`);
          if (BigInt(available) < bytes)
            budget.fail(
              "SCRATCH_MEMORY",
              `needs more available ${label} memory for the remaining copy. Free memory or change the scratch filesystem, then retry.`,
            );
        }
      }
    },
  };
}
