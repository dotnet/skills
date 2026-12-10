"""Verify the ICollectionFixture migration's framework and scheduling contract."""

import os
import re
import subprocess
import xml.etree.ElementTree as ET
from pathlib import Path


trace_path = Path(".eval/db-fixture-lifecycle.trace")
trace_path.unlink(missing_ok=True)

project = ET.parse("TestProject.csproj").getroot()
packages = [
    element.attrib.get("Include", "").lower()
    for element in project.iter()
    if element.tag.rsplit("}", 1)[-1] == "PackageReference"
]
assert any(package in {"mstest", "mstest.testframework"} for package in packages), packages
assert not any(package.startswith("xunit") for package in packages), packages

sources = {path.name: path.read_text(encoding="utf-8") for path in Path(".").glob("*.cs")}
assert not any(
    re.search(r"\busing\s+Xunit\b|\bXunit\.", source, re.IGNORECASE)
    or re.search(r"\[(?:Fact|Theory)\]", source)
    for source in sources.values()
)


def class_prefix(source, name):
    match = re.search(rf"\bclass\s+{re.escape(name)}\b", source)
    if not match:
        return None
    previous_close = source.rfind("}", 0, match.start())
    return source[previous_close + 1 : match.start()]


def class_region(source, name):
    match = re.search(rf"\bclass\s+{re.escape(name)}\b", source)
    if not match:
        return None
    next_class = re.search(r"\bclass\s+\w+", source[match.end() :])
    end = match.end() + next_class.start() if next_class else len(source)
    return source[match.start() : end]


def has_test_method(source, name):
    return re.search(
        rf"\[TestMethod\][\s\S]{{0,200}}\b{re.escape(name)}\s*\(",
        source,
    )


def class_attribute(source, attribute, class_name):
    prefix = class_prefix(source, class_name)
    return prefix is not None and re.search(
        rf"\[(?:[\w.]+\.)?{attribute}\]", prefix
    ) is not None


def source_for_class(class_name):
    matches = [
        source for source in sources.values() if class_prefix(source, class_name) is not None
    ]
    assert len(matches) == 1, (class_name, len(matches))
    return matches[0]


test_classes = {
    name: source_for_class(name)
    for name in ("OrdersTests", "CustomersTests", "HealthTests")
}
for class_name, method_name in (
    ("OrdersTests", "Connects"),
    ("CustomersTests", "Connects"),
    ("HealthTests", "AcceptsSuccessStatus"),
):
    source = test_classes[class_name]
    assert class_attribute(source, "TestClass", class_name), class_name
    region = class_region(source, class_name)
    assert region is not None and has_test_method(region, method_name), (class_name, method_name)
    assert len(re.findall(r"\[TestMethod\]", region)) == 1, class_name
assert sum(len(re.findall(r"\[TestMethod\]", source)) for source in sources.values()) == 3

assert class_attribute(test_classes["OrdersTests"], "DoNotParallelize", "OrdersTests")
assert class_attribute(test_classes["CustomersTests"], "DoNotParallelize", "CustomersTests")
assert not class_attribute(test_classes["HealthTests"], "DoNotParallelize", "HealthTests")
assert any(
    re.search(
        r"\[assembly\s*:\s*(?:[\w.]+\.)?Parallelize\s*\([^\]]*"
        r"Scope\s*=\s*(?:[\w.]+\.)?ClassLevel",
        source,
    )
    for source in sources.values()
), "Assembly-level class parallelization is missing."

environment = os.environ.copy()
environment["DB_FIXTURE_LIFECYCLE_TRACE"] = str(trace_path.resolve())
test_result = subprocess.run(
    ["dotnet", "test", "--settings", ".eval/two-workers.runsettings"],
    capture_output=True,
    text=True,
    timeout=180,
    env=environment,
)
test_output = test_result.stdout + test_result.stderr
assert test_result.returncode == 0, test_output
assert re.search(
    r"(?:Passed![^\r\n]*Passed:\s+3\b[^\r\n]*Total:\s+3\b|"
    r"Test Run Successful\.\s+Total tests:\s+3\s+Passed:\s+3\b)",
    test_output,
), test_output

lifecycle = trace_path.read_text(encoding="utf-8").splitlines()
assert lifecycle == [
    "member-use-completed",
    "member-use-completed",
    "dispose",
], lifecycle

print(
    "MSTEST_PARALLEL_CONTRACT:all three tests use MSTest; class-level parallelization "
    "and collection serialization are preserved"
)
print("FIXTURE_LIFECYCLE_TRACE:two member uses followed by exactly one disposal")
