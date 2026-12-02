---
name: msbuild
description: "MSBuild build-infrastructure troubleshooting and authoring. Use when a build, restore or pack actually fails with MSBuild/SDK/NuGet errors (MSBxxxx, NETSDKxxxx, NUxxxx, or build-infra CS errors such as CS8002), when a .binlog is involved, for incremental-build or build-performance questions, or to review/repair MSBuild logic in .props/.targets/.proj or Directory.Build files (imports, hooks, conditions, custom targets, NuGet build/buildTransitive packaging). Do NOT load to run dotnet build/dotnet test to verify a change, for failing test assertions, ordinary code bugs, routine .csproj package edits, framework or SDK-style migrations, SDK installation, runtime profiling, or non-MSBuild builds."
license: MIT
---

# MSBuild build troubleshooting

This skill does not apply to ordinary code or test fixes: build and test those normally.
Start from the failing command, error, or log and investigate only what the error points to.
For advice on supplied XML, logs, or measurements, answer from them: no checkout discovery,
commands, or invented verification. References are files next to this skill, not skills;
read one only when its symptom below matches an unresolved question.

## Binlog-first workflow

1. **Existing `.binlog`:** analyze it before rebuilding. Recorded paths do not prove a local checkout.
2. **No log, evidence needed:** rerun the exact failing command once with an unused
   `"-bl:<name>.binlog"` appended; keep its working directory, configuration, framework, and
   properties. Record the exit code and confirm the log is nonempty. For a capture-only request,
   report the path and exit code, then stop.
3. **Analyze:** prefer the binlog MCP tools when available (overview/errors/diagnose, then targeted
   searches); otherwise replay it with MSBuild. Never read a `.binlog` as text.
4. **Diagnose:** tie each error to its project instance, target, and task; separate root causes
   from cascading failures; check the values the failing task actually saw.
5. **Repair and confirm:** make the smallest fix, then rerun the original failing command. With only
   a log, propose the fix and say it was not applied or rebuilt. Do not clean outputs/caches,
   change SDKs, or disable diagnostics as generic fixes.

Report the cause, the minimal change (or none), and which checks passed, failed, or were not run.

## Symptom -> reference

| Symptom | Read |
| --- | --- |
| Choosing an action for a failed build, mixed requests, safety rules, report fields | [troubleshooting](references/troubleshooting.md) |
| Capture details: wrappers, `{}` names, test runners, privacy | [binlog-generation](references/binlog-generation.md) |
| Replay commands, reading replayed text, independent causes | [binlog-failure-analysis](references/binlog-failure-analysis.md) |
| Wrong conditions, items, properties, or output paths in project files | [msbuild-antipatterns](references/msbuild-antipatterns.md) |
| Missing, overwritten, or misordered imports/hooks; NuGet `build`/`buildTransitive`, nuspec, packed layout | [extension-points](references/extension-points.md), [authoring-review](references/authoring-review.md) |
| Reviewing or editing `.props`/`.targets`/project files, evaluation order | [authoring-review](references/authoring-review.md) |
| Stale outputs, incorrect skips, `Inputs`/`Outputs`, generated files | [incremental-repair](references/incremental-repair.md) (protocol and report), [incremental-build](references/incremental-build.md) |
| Checks that add, delete, empty, or retime inputs, or delete `obj`/outputs | [scratch-copy-verification](references/scratch-copy-verification.md) |
| Slow build or evaluation, timing comparisons, speedup claims | [build-performance](references/build-performance.md), then [build-perf-baseline](references/build-perf-baseline.md), [build-perf-diagnostics](references/build-perf-diagnostics.md), [eval-performance](references/eval-performance.md) |
| Copy-to-output I/O, unchanged copies, modified destinations | [copy-to-output-directory](references/copy-to-output-directory.md) |
