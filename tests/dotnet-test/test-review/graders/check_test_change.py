"""Validate a requested unittest edit with caller-supplied behavioral expectations."""

import argparse
import ast
from collections import Counter
import copy
from dataclasses import replace
import hashlib
import importlib
import io
from pathlib import Path
import sys
import unittest


def test_methods(path):
    tree = ast.parse(path.read_text(encoding="utf-8"))
    return [
        ((cls.name, method.name), ast.dump(method))
        for cls in tree.body if isinstance(cls, ast.ClassDef)
        for method in cls.body if isinstance(method, ast.FunctionDef) and method.name.startswith("test_")
    ]


MODULE_HOOKS = {"setUpModule", "tearDownModule", "load_tests"}


def top_level_nodes_without_target(path, target):
    class_name, method_name = target

    def strip(node):
        if not (isinstance(node, ast.ClassDef) and node.name == class_name):
            return node
        stripped = copy.copy(node)
        stripped.body = [
            item for item in node.body
            if not (isinstance(item, ast.FunctionDef) and item.name == method_name)
        ]
        return stripped

    return [strip(node) for node in ast.parse(path.read_text(encoding="utf-8")).body]


def bound_names(node):
    """Names a top-level node binds, or None when the node is not a plain import, definition, or assignment."""
    if isinstance(node, (ast.Import, ast.ImportFrom)):
        names = [alias.asname or alias.name.split(".")[0] for alias in node.names]
        return None if "*" in names else names
    if isinstance(node, (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
        return [node.name]
    if isinstance(node, (ast.Assign, ast.AnnAssign)):
        targets = node.targets if isinstance(node, ast.Assign) else [node.target]
        return [t.id for t in targets] if all(isinstance(t, ast.Name) for t in targets) else None
    return None


def import_bindings(nodes):
    """Maps each imported name to its source; None when a star import hides what it binds."""
    bindings = {}
    for node in nodes:
        if isinstance(node, ast.Import):
            sources = {(a.asname or a.name.split(".")[0]): ("import", a.name, a.asname) for a in node.names}
        else:
            sources = {(a.asname or a.name): ("from", node.level, node.module, a.name, a.asname) for a in node.names}
        if "*" in sources:
            return None
        for name, source in sources.items():
            assert bindings.setdefault(name, source) == source, f"Import rebinds {name}"
    return bindings


def is_import(node):
    return isinstance(node, (ast.Import, ast.ImportFrom))


def class_header(node):
    header = copy.copy(node)
    header.body = []
    return ast.dump(header)


def unmatched_additions(original, current, changed_message):
    remaining = Counter(ast.dump(node) for node in current)
    for node in original:
        key = ast.dump(node)
        assert remaining[key] > 0, changed_message
        remaining[key] -= 1
    added = []
    for node in current:
        key = ast.dump(node)
        if remaining[key] > 0:
            remaining[key] -= 1
            added.append(node)
    return added


def check_class_changes(original, current):
    assert class_header(original) == class_header(current), f"{original.name} bases or decorators changed"
    added = unmatched_additions(original.body, current.body, f"Members of {original.name} were removed or changed")
    original_names = {name for node in original.body for name in bound_names(node) or []}
    added_names = [name for node in added for name in (bound_names(node) or [None])]
    assert all(isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) for node in added), (
        f"Only helper methods may be added to {original.name}"
    )
    assert not set(added_names) & (original_names | set(dir(unittest.TestCase))), (
        f"Added member of {original.name} shadows an existing member or a TestCase hook"
    )
    assert len(added_names) == len(set(added_names)), f"{original.name} gets a member added twice"


def check_module_changes(path, before_path, target):
    original = top_level_nodes_without_target(before_path, target)
    current = top_level_nodes_without_target(path, target)
    original_imports = import_bindings(node for node in original if is_import(node))
    current_imports = import_bindings(node for node in current if is_import(node))
    assert current_imports is not None, "Star imports are not allowed"
    for name, source in original_imports.items():
        assert current_imports.get(name) == source, f"Original import {name} was removed or changed"
    original_classes = {node.name: node for node in original if isinstance(node, ast.ClassDef)}
    current_classes = {}
    for node in current:
        if isinstance(node, ast.ClassDef):
            assert node.name not in current_classes, f"Class {node.name} is defined twice"
            current_classes[node.name] = node
    for name, node in original_classes.items():
        assert name in current_classes, f"Original class {name} was removed"
        check_class_changes(node, current_classes[name])
    others = lambda nodes: [n for n in nodes if not is_import(n) and not (isinstance(n, ast.ClassDef) and n.name in original_classes)]
    added = unmatched_additions(others(original), others(current), "Original setup, helpers, or tests were removed or changed")
    added_names = ([name for name in current_imports if name not in original_imports]
                   + [name for node in added for name in (bound_names(node) or [None])])
    assert None not in added_names, "Only plain imports, classes, functions, and assignments may be added"
    original_names = set(original_imports) | {name for node in original for name in bound_names(node) or []}
    assert not set(added_names) & (original_names | MODULE_HOOKS), "Added code shadows an existing name or module hook"
    assert len(added_names) == len(set(added_names)), "Added code rebinds a name it also adds"

def flatten(suite):
    for item in suite:
        if isinstance(item, unittest.TestSuite):
            yield from flatten(item)
        else:
            yield item


def check_full_suite(original_ids):
    suite = unittest.defaultTestLoader.discover(str(Path.cwd()), pattern="test*.py", top_level_dir=str(Path.cwd()))
    ran_ids = {test.id() for test in flatten(suite)}
    missing = original_ids - ran_ids
    assert not missing, f"Original tests were not discovered: {sorted(missing)}"
    result = unittest.TextTestRunner(stream=io.StringIO()).run(suite)
    problems = result.errors + result.failures + result.skipped + result.expectedFailures + result.unexpectedSuccesses
    assert result.wasSuccessful() and not problems and result.testsRun == len(ran_ids), (
        f"Full test suite does not pass against the original source: {problems}"
    )


def check(mode, baseline_names, subtotal, cost, express, production_digest):
    source = Path("shipping.py")
    actual_digest = hashlib.sha256(source.read_bytes().replace(b"\r\n", b"\n")).hexdigest()
    assert actual_digest == production_digest, "Production source was changed"
    baseline = Path(".eval/shipping.before")
    assert hashlib.sha256(baseline.read_bytes().replace(b"\r\n", b"\n")).hexdigest() == production_digest
    assert source.read_bytes() == baseline.read_bytes(), "Production source is not byte-for-byte preserved"
    methods = test_methods(Path("test_shipping.py"))
    baseline_names = set(baseline_names.split(","))
    targets = ([name for name, _ in methods if name[1] not in baseline_names]
               if mode == "generation" else
               [name for name, _ in methods if name[1] in baseline_names])
    assert len(targets) == 1, f"Expected exactly one requested new or repaired test: {targets}"
    target, = targets
    before_path = Path(".eval/test_shipping.before")
    check_module_changes(Path("test_shipping.py"), before_path, target)
    sys.path.insert(0, str(Path.cwd()))
    shipping = importlib.import_module("shipping")
    tests = importlib.import_module("test_shipping")
    check_full_suite({f"test_shipping.{cls}.{method}" for (cls, method), _ in test_methods(before_path)})
    original_quote = shipping.quote
    quote_aliases = [name for name, value in vars(tests).items() if value is original_quote]
    expected_express = bool(express)

    def run(change):
        reached = []

        def observed_quote(value, express=False):
            result = original_quote(value, express)
            if value == subtotal and express == expected_express:
                reached.append(True)
                if change == "cost":
                    result = replace(result, cost=cost + 1)
                elif change == "flag":
                    result = replace(result, express=not expected_express)
            return result

        shipping.quote = observed_quote
        for name in quote_aliases:
            setattr(tests, name, observed_quote)
        suite = unittest.TestSuite(
            getattr(tests, cls)(method) for cls, method in targets
        )
        result = unittest.TextTestRunner(stream=io.StringIO()).run(suite)
        assert result.testsRun == len(targets) and not result.errors, (
            f"Test execution failed: {result.errors}"
        )
        assert reached, "Requested witness was not exercised"
        return result

    original = original_quote(subtotal, bool(express))
    assert original.cost == cost and original.express == bool(express), (
        "Supplied expectation disagrees with original source"
    )
    assert run(None).wasSuccessful(), "Requested test fails against the original source"
    assert run("cost").failures, "Test does not assert the expected cost"
    if mode == "generation":
        assert run("flag").failures, "New test does not assert the expected express flag"
    assert hashlib.sha256(source.read_bytes().replace(b"\r\n", b"\n")).hexdigest() == production_digest
    print("Requested test outcomes verified; production source preserved.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("generation", "repair"))
    parser.add_argument("baseline_names")
    parser.add_argument("subtotal", type=int)
    parser.add_argument("cost", type=int)
    parser.add_argument("express", type=int, choices=(0, 1))
    parser.add_argument("production_digest")
    args = parser.parse_args()
    check(**vars(args))


if __name__ == "__main__":
    main()
