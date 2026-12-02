# Diagnose and improve build performance

Moved from the msbuild skill body. Read it for slow builds or evaluation, timing comparisons,
or claims that a setting speeds up a build.

**Goal:** measure the original workload, not an easier replacement.

For advice, give the verdict, decisive facts, and a concrete next step with equivalent successful
builds and required outputs. Do not re-prove a supplied timeline or read references to restate it.
Do not infer warm/no-op state or assign any part of a confounded timing gap to restore, cache, or
setting effects without isolating that cause.

| Supplied evidence | Decision | Smallest useful follow-up |
| --- | --- | --- |
| Parallel target totals include overlapping dependency waits | Keep required references and parallelism. Cumulative waits can exceed both wall time and the duration of one dependency task; they do not prove CPU utilization or healthy scheduling. | Follow the supplied timeline to the dependency task holding up consumers. For `Csc`, inspect compiler inputs and invocation, analyzer/source-generator timing, and whether compilation was expected for this workload. Measure CPU/node utilization or I/O contention if unknown; do not infer them from wait totals. Validate any change with equivalent successful builds and required outputs. |
| Commands, restore policy, or starting input/output states differ | Reject attribution to the setting, not the possibility of a real gain. | Give one matched old-setting/new-setting experiment below, not a menu of different workloads or an invented setting name. |
| Repeated successful runs have matched conditions and outputs | Accept the observed improvement for that workload; use the same summary statistic for both arms: `100 * (old - new) / old`. | Report sample count and observed elapsed-time ranges, not an invented percentage uncertainty interval. Then state residual limits: small sample, one workload/machine/SDK, what restored starting state does and does not control, and no independent rerun. Do not require a checkout to acknowledge the supplied result. |

When a minimal attribution experiment is needed, return **one two-arm table**, not alternatives:

1. Bind the treatment to the user's identified setting and old/new values. If unidentified, retain
   literal `<setting>`, `<old>`, `<new>` placeholders. Differing commands are confounds, not setting names.
   Never substitute restore policy, Build/Rebuild, or cache state for an unidentified setting.
2. Expand the **full original baseline command in both arms**. Only an explicitly identified
   command-line treatment may change its own argument; otherwise vary its configured value.

| Arm | Treatment, supplied or placeholder | Controlled invocation and workload |
| --- | --- | --- |
| A | `<setting> = <old>` | Full original baseline command; input and starting outputs exactly as supplied |
| B | `<setting> = <new>` | Same full command, input, and starting outputs; only the named treatment differs |

3. Match non-treatment SDK, machine, configuration, instrumentation, target, restore policy,
   and input/output state exactly as supplied. Add no source edit the original workload lacked
   (keep one it had in both arms). **Matching both arms is not enough if both replace the original
   workload.** When they are controls, retain supplied Rebuild and timed restore; do not prime,
   warm, or move work outside the timer unless the original workload already did.
4. Alternate matched pairs; compare wall-time medians and observed ranges; check required outputs
   and diagnostics. Scope the result to that workload. The table is the only experiment; the last
   sentence states a validity check or residual limit, not an offer or variant.

For optimization work, establish the relevant successful baseline before changing one supported cause:

| Unresolved measurement | Reference if needed |
| --- | --- |
| Cold-output, changed-input, no-change, restore/cache state, or Build versus Rebuild | [build-perf-baseline](build-perf-baseline.md) |
| Unknown task cost, compiler/analyzer/reference/restore work, or overlapping waits | [build-perf-diagnostics](build-perf-diagnostics.md) |
| Pre-target globs, imports, property evaluation, or excess project instances | [eval-performance](eval-performance.md) |
| Copies/output I/O, unchanged copies, or a modified destination | [copy-to-output-directory](copy-to-output-directory.md) |
| Unexpected regeneration/skips, added/removed inputs, or missing outputs | [incremental-build](incremental-build.md) |

Stop when the suspected bottleneck is not supported by evidence, results fall within noise, or
correctness regresses. Report missing measurements rather than manufacturing a complete baseline.
