# Scratch-copy verification protocol

Moved from the msbuild skill body. Use it when a check adds, deletes, empties, or retimes inputs,
or deletes `obj`/outputs. An ordinary rebuild of the repaired original does not need a copy.

Allocate disposable scratch as a uniquely named directory **outside the project tree**, normally
the OS temporary directory from `mktemp -d`; a copy inside the project can be matched by SDK
default globs and break the later confirming build. Print the path once and write every copy, log,
and hash under it: no fixed leaf names, pointer files, pre-deleting, or globbing to recover it.
After the checks, remove exactly that path (never a pattern) and keep it in the report.

Copy the project/input tree and required imports; run every scenario that adds, deletes, empties,
or retimes inputs, or deletes `obj`/outputs, with **the copy as working directory**. A backup is not
a verification copy, nor is an original project already under a temporary path. Compare original
hashes before/after; equal final hashes do not excuse intermediate mutation. A confirming build of
the repaired original must not delete outputs. If the copy cannot reproduce the environment, report
blocked checks.
