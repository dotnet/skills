# Incremental-build repair protocol

Moved from the msbuild skill body. Read it before repairing stale outputs, incorrect skips, or a
custom target's `Inputs`/`Outputs`, and before writing the repair report. Background on how
MSBuild decides to skip: [incremental-build](incremental-build.md).

For build-wiring-only work, generator and source inputs are **read-only throughout**, not restored
after tests; edit the original only as the requested repair requires. Run every scenario that
mutates inputs or deletes outputs on a scratch copy, following
[scratch-copy-verification](scratch-copy-verification.md).

For input-set changes, prefer a persisted membership list written with `WriteLinesToFile` and
`WriteOnlyWhenDifferent`, plus actual files in `Inputs`. A path list is not a content hash.
Verify first/unchanged builds, deletion, older addition, empty inputs, and missing-output recovery
on the copy. End the repair report, however brief, with three labeled explanations, not only a checklist:

- **Cause:** state both blind spots: a deleted input vanishes from the timestamp comparison; an
  added input older than the output never looks newer; either skips required regeneration.
- **Mechanism:** identify the membership artifact and how its changes invalidate the output.
  Unchanged membership preserves skips; actual file timestamps still catch ordinary edits.
- **Checks:** list passed, failed, and not-run separately with the command or path used. "None
  failed" requires every command to exit 0; an errored script, even if fixed and rerun, is listed
  failed with its cause. If the main scenario passed but a later assertion failed, report both;
  never summarize as verified.

After a repair, rerun the original failing scenario and check affected dependents. If only a log
is available, provide an evidence-backed proposed fix and say it was not applied or rebuilt.
