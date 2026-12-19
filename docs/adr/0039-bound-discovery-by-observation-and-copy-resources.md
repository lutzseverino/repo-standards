# Bound discovery by observation and copy resources

The [delegated orchestrator's 2026-12-19 decision](https://github.com/lutzseverino/repo-standards/issues/570#issuecomment-7867336964)
keeps full eligible-content coverage through inspection, scripted discovery
and adoption's mutation checks. A tracked evidence tree of 121,838,501 bytes
could prevent fresh adoption and later rolling updates even though every file
fit the 8 MiB per-file limit.

Remove the independent 64 MiB ceiling. Observe file contents one file at a
time, retaining their identities. Keep the 20,000 directory-entry and
file-observation limits, the 8 MiB per-file limit, and 128 directory levels.
Keep numeric `limits.totalBytes` as the product of the file count and size
limits. Existing formats still read observations with the previous value.

Give observation, scratch sizing and copying together, and copy verification
their own cooperative 30-second deadlines. Check each entry and check again
before success. A synchronous read, write or filesystem query can extend past
its deadline before returning control.

Size scratch on the destination filesystem. Round content up to the
filesystem block size with a 4 KiB minimum and budget one additional block
per entry. Reserve 256 MiB. When the filesystem reports a positive total inode
count, budget one inode per remaining entry and reserve 1,024 free inodes.
Recheck after each 64 MiB of estimated allocation and immediately before launching
either author process. Memory-backed and overlay copies also require enough
available host and process memory for their remaining allocation. Use that
same bound when filesystem readings cannot establish disk backing. Measurements
are point-in-time checks. Allocation can still fail if another process uses
the resources or a quota restricts the copy.

At admission and every recheck, zero total and zero free inodes indicate that
the filesystem supplies no inode counts. Skip the per-entry inode budget and
inode reserve for that reading. A positive total with zero free means the
inodes are exhausted. Reject inconsistent counts, including a zero total with
positive free inodes. Byte, memory, and deadline checks still apply. See the
[delegated orchestrator's 2026-12-19 clarification](https://github.com/lutzseverino/repo-standards/issues/570#issuecomment-7869485423).

Return `OBSERVATION_LIMIT` with the failed phase, reason, entry and byte
counts, and recovery guidance when capacity cannot be established, reserves
are insufficient, allocation fails, or a deadline expires. Remove disposable
scratch and keep the existing author-process settlement and preservation
rules. The product owns the fixed resource policy. Host readings are private
to the copy and its diagnostics, preserving the content identities in
[ADR 0008](0008-bind-confirmation-identity-to-what-the-run-reads.md) and the
isolation in [ADR 0019](0019-run-declared-discovery-scripts-read-only.md).

## Considered options

- **Raise the independent ceiling.** A larger fixed ceiling postpones the
  same failure and leaves scratch capacity unmeasured.
- **Exclude large evidence trees.** Exclusions would change what scripts can
  see and what confirmation and mutation checks bind.
