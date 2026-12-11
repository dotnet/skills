# Repository overlays

The `dotnet-test` plugin is piloting repository-specific overlays based on the
portable-core strategy proposed by
[@JeremyKuhne](https://github.com/JeremyKuhne). His
[`agent-skills`](https://github.com/JeremyKuhne/agent-skills) repository and the
[`touki` Roslyn analyzer overlay](https://github.com/JeremyKuhne/touki/blob/main/.agents/skills/roslyn-analyzers/overlay.md)
demonstrate the original convention.

An overlay lets a user-installed or vendored portable skill apply local
conventions without copying those conventions into the shared skill.

## Overlay paths

| v2 skill or workflow | Repository overlay | Required `core` |
|---|---|---|
| `dotnet-test-runner`: test execution and coverage collection through the repository entry point | `.agents/skill-overlays/dotnet-test/dotnet-test-runner.md` | `dotnet-test/dotnet-test-runner` |
| `test-authoring`: MSTest authoring and test project scaffolding | `.agents/skill-overlays/dotnet-test/test-authoring.md` | `dotnet-test/test-authoring` |

### Legacy v1.0 compatibility

v2 recognizes these workflow-specific bindings at their original paths.
Do not give a new overlay an old `core` value, or change the `core` in a
legacy file without moving it to the matching v2 path.

| Workflow | Legacy repository overlay | Required `core` |
|---|---|---|
| Test execution | `.agents/skill-overlays/dotnet-test/run-tests.md` | `dotnet-test/run-tests` |
| MSTest authoring | `.agents/skill-overlays/dotnet-test/writing-mstest-tests.md` | `dotnet-test/writing-mstest-tests` |
| Test project scaffolding | `.agents/skill-overlays/dotnet-test/scaffold-dotnet-test-project.md` | `dotnet-test/scaffold-dotnet-test-project` |

Each path is relative to the repository root being worked on, not the plugin
installation directory. The files are optional. Skills continue with their
portable behavior when no overlay exists.

## Overlay format

Use YAML frontmatter to identify the portable core and its overlay binding
contract:

```markdown
---
core: dotnet-test/dotnet-test-runner
binding-revision: "1"
mode: extend
---

# Repository test execution

- Run unit tests with `pwsh ./eng/test.ps1 -Suite Unit`.
- Do not replace the repository entry point with a direct `dotnet test`.
```

`mode: extend` is the only mode in the pilot. The skill applies an overlay only
when `core` exactly matches the path's binding above and `binding-revision`
is `"1"`. Report an unreadable or invalid overlay and ignore that file.

An overlay may provide paths, names, commands, framework choices, and local
policies. It may narrow portable defaults, but it cannot expand tool
permissions, task scope, filesystem access, network access, or publication
authority.

Precedence is:

1. explicit user instructions;
2. verified project and dependency constraints;
3. the consolidated v2 overlay;
4. an applicable legacy v1.0 overlay;
5. portable skill defaults and examples.

The runner checks both exact paths. Nonconflicting legacy bindings can fill
gaps in the consolidated overlay; if they disagree, the runner explains that
the consolidated binding won. MSTest authoring and scaffolding check their
respective legacy file only when the consolidated authoring overlay is absent.
If the consolidated authoring file is present but invalid, report the problem
and use portable guidance instead of falling back to v1.

If an overlay contradicts verified project constraints, the skill reports the
conflict and does not apply the conflicting overlay. Increment
`binding-revision` when the skill changes the overlay contract, re-review
matching overlays, and remove local guidance after it is incorporated into the
portable core.

This pilot is instruction composition, not a host-level Markdown merge. The
Agent Skills standard permits custom metadata, but hosts do not currently
provide overlay discovery, pin validation, or conflict resolution.
