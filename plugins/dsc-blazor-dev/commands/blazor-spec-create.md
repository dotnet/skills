---
description: >
  Create a detailed technical specification (.spec.md) that serves as an
  implementable blueprint for Blazor/.NET features. Reads architecture.md if
  it exists. Outputs to requirements/{req_name}/.
allowed-tools: Read, Grep, Glob, Write, Edit, Bash, WebSearch, Skill, AskUserQuestion
---

# Blazor Technical Specification Workflow

Your goal is to produce `requirements/{req_name}/{req_name}.spec.md` — an implementable blueprint.

## Guardrails

- **The Source is the requirement, all of it** (the user's request, ticket or notes). The spec
  covers every part connected to it, hard parts included. A part you cannot specify is an Open
  Question, asked in the *Ask* step. Only the user can exclude a part, and the spec records the
  answer with its ref. Size or tier never cuts scope: if it does not fit, say so and ask.
- **Forbidden wording** (case-insensitive, whole words), never outside the *Excluded by the user*
  table and the Open Questions question text: `phase 2`, `phase two`, `v2`, `version 2`,
  `future version`, `later version`, `next version`, `follow-up`, `follow up`, `out of scope`,
  `not in scope`, `MVP`, `nice to have`, `future enhancement`, `backlog`, `TBD`, `to be decided`,
  `later`, `fase 2`, `fase due`, `fuori scope`, `fuori perimetro`, `non in perimetro`,
  `in seguito`, `successivamente`, `versione successiva`, `prossima versione`, `sviluppi futuri`,
  `da definire`. Short means fewer words, never fewer parts of the requirement.

## Step 1: Gather Context

- If `requirements/{req_name}/{req_name}.architecture.md` exists, read it and use its decisions as ground truth (layering, data-access convention, tenant model).
- Otherwise, analyze the existing codebase directly: `Grep`/`Glob` + the C# LSP server for similar existing components/services, check `Directory.Packages.props` and each project's `.csproj` for what's already in use.

## Step 2: Write the Spec

```markdown
# Spec: <Feature Name>

**Date**: YYYY-MM-DD
**Complexity**: [LOW/MEDIUM/HIGH]
**Branch:** `{branch}`
**Source:** {user request / ticket / notes, with link or file}

## Overview
**In scope:** {everything in the Source, hard parts included}

### Excluded by the user
*(Empty is the norm. A row is valid only with the user's answer ref `A-<n>`.)*

| Part | Reason | Answer ref |
|------|--------|------------|

## 1b. Requirement coverage
*(One row per sentence or bullet of the Source → spec section(s), `Q-<nn>`, or `Excluded (A-<n>)`. No empty cell.)*

| Requirement (from Source) | Covered by |
|---------------------------|------------|
| {requirement, in the Source's words} | {Data Access, Test Plan \| Q-01 \| Excluded (A-3)} |

## Components/Services
- {Component/service name} — {project it lives in: Client/Server/Shared/Shared.Server}
  - Parameters/properties, DI dependencies, render mode (if a component)
## Data Access
- {Stored procedure names + parameters, or EF Core entity/query shape}
- Tenant scoping: {how the tenant identifier flows through}
## API Surface (if applicable)
- {Endpoint/route, request/response shape, auth requirement}
## Integration Points
- {External API, Azure Function trigger, event}
## Test Plan
- xUnit: {service/logic test names}
- bUnit: {component render/interaction test names}
- Playwright E2E (if the feature has a critical user flow): {scenario}
## Open Questions
*(Required at every tier. Empty Answer = unanswered.)*

| ID | Question | Why it matters | Answer | Answer ref |
|----|----------|----------------|--------|------------|
| Q-01 | {question for the user} | {what changes with each answer} | | |
```

## Step 3: Ask

The main thread asks every unanswered Open Questions row (empty Answer) with `AskUserQuestion`:
at most 4 per call, most blocking first, plain words per the relay rules (what the choice
changes for the app or its users; no `Q-` codes as the subject). A hook records each answer as
`A-<n>` and returns the ref in its context ("recorded as A-7"). Write the answer and its ref
into the Open Questions row, then update the spec: a specified part moves into its section and
Requirement coverage; a part the user excluded gets an *Excluded by the user* row with the ref
and `Excluded (A-<n>)` in Requirement coverage. Repeat until no row is unanswered. Never fill an
Answer or a ref yourself.

The conductor launch (and `blazor-developer` given this spec) is **denied** while an Open
Questions row is unanswered, an Excluded row lacks a valid answer ref, or a Requirement coverage
cell is empty — so ask before writing the brief.

## Step 4: Handoff

- **LOW complexity** → recommend `agent "blazor-dev:blazor-developer"`
- **MEDIUM/HIGH complexity** → recommend `agent "blazor-dev:blazor-conductor"`

Present the spec to the user before recommending next steps — do not auto-delegate.

## Success Criteria

- `**Source:**` names the requirement; Requirement coverage maps every part of it, no empty cell
- Every Open Questions row answered with its `A-<n>` ref; every Excluded row cites a real ref
- No forbidden wording outside the Excluded table and the question text
