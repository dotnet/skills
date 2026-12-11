"""Verify the ICollectionFixture migration's framework and scheduling contract."""

import os
import re
import subprocess
import xml.etree.ElementTree as ET
from pathlib import Path


trace_path = Path(".eval/db-fixture-lifecycle.trace")
trace_path.unlink(missing_ok=True)


def local_name(tag):
    return tag.rsplit("}", 1)[-1]


project = ET.parse("TestProject.csproj").getroot()
sdks = [project.attrib.get("Sdk", "")]
sdks += [
    element.attrib.get("Name", "")
    for element in project.iter()
    if local_name(element.tag) == "Sdk"
]
sdks += [element.attrib.get("Sdk", "") for element in project.iter() if local_name(element.tag) == "Import"]
uses_mstest_sdk = any(
    part.strip().split("/", 1)[0].lower() == "mstest.sdk"
    for value in sdks
    for part in value.split(";")
)
packages = [
    element.attrib.get("Include", "").lower()
    for element in project.iter()
    if local_name(element.tag) == "PackageReference"
]
assert uses_mstest_sdk or any(
    package in {"mstest", "mstest.testframework"} for package in packages
), (sdks, packages)
assert not any(package.startswith("xunit") for package in packages), packages


def strip_comments(source):
    source = re.sub(r"/\*[\s\S]*?\*/", "", source)
    return re.sub(r"//[^\r\n]*", "", source)


sources = {
    path.name: strip_comments(path.read_text(encoding="utf-8"))
    for path in Path(".").glob("*.cs")
}

ATTRIBUTE_SECTION = re.compile(r"\[(?!\s*(?:assembly|module)\s*:)([^\[\]]*)\]")


def attribute_names(text):
    """Return normalized attribute names from every attribute list in text."""
    names = []
    for section in ATTRIBUTE_SECTION.finditer(text):
        depth = 0
        current = ""
        parts = []
        for character in section.group(1):
            if character in "({":
                depth += 1
            elif character in ")}":
                depth -= 1
            if character == "," and depth == 0:
                parts.append(current)
                current = ""
            else:
                current += character
        parts.append(current)
        for part in parts:
            part = re.sub(r"^\s*\w+\s*:(?!:)", "", part).strip()
            name = re.split(r"[\s(<]", part, maxsplit=1)[0]
            name = re.split(r"::|\.", name)[-1]
            if name.endswith("Attribute") and name != "Attribute":
                name = name[: -len("Attribute")]
            if name:
                names.append(name)
    return names


def declaration_prefix(source, start):
    boundary = max(source.rfind(token, 0, start) for token in ";{}")
    return source[boundary + 1 : start]


def class_match(source, name):
    return re.search(rf"\bclass\s+{re.escape(name)}\b", source)


def class_region(source, name):
    match = class_match(source, name)
    next_class = re.search(r"\bclass\s+\w+", source[match.end() :])
    end = match.end() + next_class.start() if next_class else len(source)
    return source[match.start() : end]


def class_attributes(source, name):
    return attribute_names(declaration_prefix(source, class_match(source, name).start()))


def method_attributes(region, name):
    match = re.search(rf"\b{re.escape(name)}\s*\(", region)
    assert match, name
    return attribute_names(declaration_prefix(region, match.start()))


def source_for_class(class_name):
    matches = [source for source in sources.values() if class_match(source, class_name)]
    assert len(matches) == 1, (class_name, len(matches))
    return matches[0]


assert not any(
    re.search(r"\busing\s+Xunit\b|\bXunit\.", source, re.IGNORECASE)
    or {"Fact", "Theory"} & set(attribute_names(source))
    for source in sources.values()
)

# Each original test must remain an MSTest test that still asserts its original behavior.
expectations = {
    "OrdersTests": ("Connects", r"\bConnection\b"),
    "CustomersTests": ("Connects", r"\bConnection\b"),
    "HealthTests": ("AcceptsSuccessStatus", r"\b(?:IsSuccessStatusCode|StatusCode)\b"),
}
test_classes = {name: source_for_class(name) for name in expectations}
for class_name, (method_name, checked_value) in expectations.items():
    source = test_classes[class_name]
    assert "TestClass" in class_attributes(source, class_name), class_name
    region = class_region(source, class_name)
    assert "TestMethod" in method_attributes(region, method_name), (class_name, method_name)
    assert attribute_names(region).count("TestMethod") == 1, class_name
    assert re.search(rf"\bAssert\.\w+\s*\([^;]*{checked_value}", region), (
        f"{class_name}.{method_name} no longer asserts its original behavior."
    )
assert sum(attribute_names(source).count("TestMethod") for source in sources.values()) == 3

assert "DoNotParallelize" in class_attributes(test_classes["OrdersTests"], "OrdersTests")
assert "DoNotParallelize" in class_attributes(test_classes["CustomersTests"], "CustomersTests")
assert "DoNotParallelize" not in class_attributes(test_classes["HealthTests"], "HealthTests")
assert any(
    re.search(
        r"\[\s*assembly\s*:[^\]]*\bParallelize(?:Attribute)?\s*\([^\]]*"
        r"Scope\s*=\s*(?:[\w.:]+\.)?ClassLevel",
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
