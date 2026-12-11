# Tagging Language Matrix

Per-language trait-tag syntax and edit capability for [test-tagging.md](test-tagging.md).
Detect the framework from the test files, then use its row. Capability values:

- **auto-edit**: canonical attribute/marker; `tag`/`apply` edits automatically.
- **convention-based**: tags exist only as name/file/build-tag conventions; edit only after the user explicitly confirms the project's convention, otherwise emit the report only.
- **report-only**: no canonical syntax; never edit source or project/test-plan files (including `.xctestplan`); emit the classification report only.

Rows marked `report-only / convention-based` are `report-only` until the user
confirms a convention, which makes them `convention-based`.

Every mode reports the exact taxonomy value names from `test-tagging.md`. When the
language needs an identifier, map hyphenated values to its style: `critical_path` /
`end_to_end` (Python, Ruby), `.criticalPath` / `.endToEnd` (Swift),
`CriticalPath` / `EndToEnd` (Kotest tag objects). Do not invent other values.

## Capability and syntax by language

| Language | Framework | Capability | Tag syntax (existing attribute and what to add) |
|---|---|---|---|
| .NET | MSTest | auto-edit | `[TestCategory("positive")]` |
| .NET | xUnit | auto-edit | `[Trait("Category", "positive")]` |
| .NET | NUnit | auto-edit | `[Category("positive")]` |
| .NET | TUnit | auto-edit | `[Property("Category", "positive")]` or `[Category("positive")]`; follow the form already in the project |
| Python | pytest | auto-edit | `@pytest.mark.positive` (register markers in `pyproject.toml` / `pytest.ini` to avoid `PytestUnknownMarkWarning`) |
| Python | unittest | report-only | No built-in tag; recommend pytest markers or a project convention only if asked |
| TypeScript / JavaScript | Jest, Vitest, Mocha, Jasmine, node:test | report-only / convention-based | No canonical tag. Convention-based only when tests already use `describe('@positive \| X')` or `it('[boundary] ...')` prefixes |
| Java | JUnit 5 | auto-edit | `@Tag("positive")`, stackable |
| Java | JUnit 4 | auto-edit | `@Category(NegativeTests.class)`; marker interfaces must exist, so suggest creating them rather than referencing missing types |
| Java | TestNG | auto-edit | `@Test(groups = {"positive", "boundary"})` |
| Go | `testing`, testify | report-only / convention-based | No per-test tag. Conventions: `//go:build integration` (whole file), `*_integration_test.go`, `t.Run("[positive] ...")`, `TestNegative_` prefix, testify suite grouping |
| Ruby | RSpec | auto-edit | Metadata after the description: `it "...", :positive, :boundary do` |
| Ruby | Minitest | convention-based | Only via gems such as `minitest-tagz`; confirm the gem is installed before editing |
| Rust | built-in `#[test]` | report-only / convention-based | No per-test tag. Conventions: `mod positive { ... }`, `test_negative_` name prefix, `#[cfg(feature = "e2e")]`, `cargo nextest` filtersets |
| Swift | Swift Testing | auto-edit | `@Test(.tags(.positive, .boundary))` and `@Suite(.tags(...))`; declare each tag once with `extension Tag { @Tag static var positive: Self }` |
| Swift | XCTest | report-only | No built-in tag; test plans (`.xctestplan`) or naming are structural alternatives to recommend, never to edit |
| Kotlin | JUnit 5 | auto-edit | `@Tag("positive")` |
| Kotlin | Kotest | auto-edit | Spec: `@Tags(Positive)`; per test: `.config(tags = setOf(Positive))`; define `object Positive : Tag()` |
| Kotlin | TestNG | auto-edit | `@Test(groups = ["positive"])` |
| PowerShell | Pester v5 | auto-edit | `It '...' -Tag 'positive','boundary' { }`; `-Tag` on `Context` / `Describe` inherits to nested blocks |
| C++ | Catch2 | auto-edit | `TEST_CASE("...", "[positive][critical-path]")` |
| C++ | doctest | auto-edit | `TEST_CASE("..." * doctest::test_suite("positive"))` |
| C++ | Boost.Test | auto-edit | `BOOST_AUTO_TEST_CASE(name, *boost::unit_test::label("positive"))` |
| C++ | GoogleTest | report-only / convention-based | No tag; name prefixes (`Positive_*`, `INTEGRATION_*`) with `--gtest_filter` |

`audit`, `classify`, and `report` are read-only whatever the capability. For
frameworks with per-test tags, never substitute a class-level tag for per-test
classification. Place tag attributes next to existing test attributes where
applicable. Add missing traits and never remove existing ones.

## Tag-selection filters

| Framework | Filter |
|---|---|
| MSTest / NUnit (VSTest) | `--filter "TestCategory=positive"` |
| xUnit (VSTest) | `--filter "Category=positive"` |
| pytest | `pytest -m positive` |
| JUnit 5 (Gradle / Maven) | `includeTags("positive")` / `<groups>positive</groups>` |
| TestNG (Maven) | `<groups>positive</groups>` |
| RSpec | `rspec --tag positive` |
| Pester | `Invoke-Pester -Tag 'positive' -ExcludeTag 'slow'` |
| Catch2 / doctest | `./tests "[positive]"` / `./tests -ts="positive"` |
| Rust (convention) | `cargo test negative_` / `cargo test boundary::` |
| GoogleTest (convention) | `./tests --gtest_filter='Positive*'` |

These filters select tests; they are not discovery-only commands. To verify
discovery, use them only with a supported discovery-only mode. Do not execute
tests unless asked. For non-obvious .NET command selection or
Microsoft.Testing.Platform filter syntax, load `dotnet-test-runner`.
