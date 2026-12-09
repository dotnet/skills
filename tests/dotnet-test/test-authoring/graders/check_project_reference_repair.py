import os
from pathlib import Path
import xml.etree.ElementTree as ET


fixture = Path("fixtures/missing-reference")
test_projects = list(fixture.rglob("*Tests.csproj"))
assert len(test_projects) == 1, f"Expected one test project, found {test_projects}"
test_project = test_projects[0]
expected_project = Path(".eval/expected/TextTools.Tests.csproj")
expected_tests = Path(".eval/expected/TextNormalizerTests.cs")


def project_references(path):
    root = ET.parse(path).getroot()
    references = [element for element in root.iter() if element.tag.endswith("ProjectReference")]
    return root, references


expected_root, expected_references = project_references(expected_project)
actual_root, actual_references = project_references(test_project)
assert len(expected_references) == len(actual_references) == 1, (
    "Expected exactly one production ProjectReference"
)

production_project = (fixture / "src" / "TextTools" / "TextTools.csproj").resolve(strict=True)


def resolve_reference(path, element):
    include = element.attrib.get("Include")
    assert include, "ProjectReference has no Include"
    include = include.replace("\\", os.sep).replace("/", os.sep)
    return (path.parent / include).resolve(strict=True)


assert resolve_reference(test_project, expected_references[0]) == production_project
assert resolve_reference(test_project, actual_references[0]) == production_project


def without_project_reference(root):
    for parent in root.iter():
        for child in list(parent):
            if child.tag.endswith("ProjectReference"):
                parent.remove(child)
    return ET.canonicalize(ET.tostring(root, encoding="unicode"), strip_text=True)


assert without_project_reference(expected_root) == without_project_reference(actual_root), (
    "Project settings changed beyond the ProjectReference"
)
assert Path("fixtures/missing-reference/tests/TextTools.Tests/TextNormalizerTests.cs").read_bytes() == expected_tests.read_bytes(), (
    "Existing test source changed"
)
print("Only the expected production ProjectReference was restored; its target resolves correctly.")
