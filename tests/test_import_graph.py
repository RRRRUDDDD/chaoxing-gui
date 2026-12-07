"""Static import-graph guardrails ensuring core modules stay acyclic and layered."""

import ast
from collections import defaultdict
from pathlib import Path
import unittest


ROOT = Path(__file__).resolve().parents[1]


def _module_name(path: Path) -> str:
    rel = path.relative_to(ROOT).with_suffix("").parts
    if rel[-1] == "__init__":
        rel = rel[:-1]
    return ".".join(rel)


def _build_import_graph(files: list[Path]) -> dict[str, set[str]]:
    modules = {_module_name(path): path for path in files}
    edges: dict[str, set[str]] = defaultdict(set)
    for mod, path in modules.items():
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    if alias.name in modules:
                        edges[mod].add(alias.name)
            elif isinstance(node, ast.ImportFrom) and node.module:
                target = node.module
                if target in modules:
                    edges[mod].add(target)
                for alias in node.names:
                    sub = f"{target}.{alias.name}"
                    if sub in modules:
                        edges[mod].add(sub)
    return edges


def _find_cycles(edges: dict[str, set[str]], nodes: list[str]) -> list[list[str]]:
    index: dict[str, int] = {}
    lowlink: dict[str, int] = {}
    stack: list[str] = []
    on_stack: set[str] = set()
    sccs: list[list[str]] = []
    counter = 0

    def strongconnect(v: str) -> None:
        nonlocal counter
        index[v] = lowlink[v] = counter
        counter += 1
        stack.append(v)
        on_stack.add(v)
        for w in sorted(edges.get(v, ())):
            if w not in index:
                strongconnect(w)
                lowlink[v] = min(lowlink[v], lowlink[w])
            elif w in on_stack:
                lowlink[v] = min(lowlink[v], index[w])
        if lowlink[v] == index[v]:
            scc = []
            while True:
                w = stack.pop()
                on_stack.remove(w)
                scc.append(w)
                if w == v:
                    break
            if len(scc) > 1:
                sccs.append(sorted(scc))

    for node in sorted(nodes):
        if node not in index:
            strongconnect(node)
    return sccs


class ImportGraphContractTests(unittest.TestCase):
    def test_api_package_has_no_circular_imports(self):
        api_files = sorted((ROOT / "api").rglob("*.py"))
        edges = _build_import_graph(api_files)
        nodes = [_module_name(path) for path in api_files]
        cycles = _find_cycles(edges, nodes)
        self.assertEqual(cycles, [], f"Circular imports detected inside api/: {cycles}")

    def test_app_and_api_do_not_depend_on_main(self):
        files = sorted((ROOT / "api").rglob("*.py")) + [ROOT / "app.py", ROOT / "main.py"]
        edges = _build_import_graph(files)
        offenders = [mod for mod, deps in edges.items() if mod != "main" and "main" in deps]
        self.assertEqual(offenders, [], f"Reverse dependency on main.py detected: {offenders}")


if __name__ == "__main__":
    unittest.main()
