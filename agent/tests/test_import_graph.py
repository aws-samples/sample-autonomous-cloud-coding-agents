"""No modules of ``src`` import each other while they load.

Two modules that import each other at the top level work or fail by the order in which
they are first imported: the one imported second gets the other half built, and
``from x import name`` raises when ``name`` is defined further down. The tree avoids
that with imports inside the functions that need them, and no lint rule holds it. This
reads the imports of every module of ``src`` with ``ast`` and fails when those that run
at load time form a cycle.
"""

import ast
from collections.abc import Iterator
from graphlib import CycleError, TopologicalSorter
from pathlib import Path

import pytest

_SRC = Path(__file__).resolve().parents[1] / "src"


def _names(tree: ast.Module, package: tuple[str, ...]) -> Iterator[str]:
    """The dotted names that ``tree``, a module of ``package``, imports while it loads.

    A relative name is resolved against ``package``. An import inside a function runs when
    the function is called, and one under ``if TYPE_CHECKING:`` never runs: neither counts.
    """
    # ponytail: a function body is skipped also when a module calls the function while it
    # loads, which runs its imports then. Upgrade: read the functions called at the top level.
    todo: list[ast.AST] = [tree]
    while todo:
        node = todo.pop()
        if isinstance(node, ast.Import):
            yield from (alias.name for alias in node.names)
        elif isinstance(node, ast.ImportFrom):
            # One dot starts at the module's package, each further dot one package up.
            start = package[: len(package) + 1 - node.level] if node.level else ()
            stem = ".".join(filter(None, (*start, node.module)))
            yield from (f"{stem}.{alias.name}" for alias in node.names)
        elif isinstance(node, ast.If) and ast.unparse(node.test) in (
            "TYPE_CHECKING",
            "typing.TYPE_CHECKING",
        ):
            todo += node.orelse
        elif not isinstance(node, ast.FunctionDef | ast.AsyncFunctionDef):
            todo += ast.iter_child_nodes(node)


def _imports(src: Path) -> dict[str, set[str]]:
    """Each module below ``src`` with the modules of ``src`` it imports while it loads."""
    modules = {
        ".".join(path.relative_to(src).with_suffix("").parts).removesuffix(".__init__"): path
        for path in src.rglob("*.py")
    }
    imports: dict[str, set[str]] = {}
    for module, path in modules.items():
        imports[module] = set()
        tree = ast.parse(path.read_text(encoding="utf-8"))
        for name in _names(tree, path.parent.relative_to(src).parts):
            # ponytail: `import pkg.sub` counts as loading `pkg.sub` alone, although Python runs
            # `pkg/__init__.py` first: a cycle that closes only through that `__init__` is
            # missed. Counting the package too would report `workflow`, whose `__init__` imports
            # modules that import their siblings. Upgrade: count the package for importers
            # outside it.
            while name and name not in modules:
                name = name.rpartition(".")[0]
            if name:
                imports[module].add(name)
    return imports


def _cycle(imports: dict[str, set[str]]) -> list[str]:
    """The modules of one import cycle, sorted; ``[]`` when there is none."""
    try:
        TopologicalSorter(imports).prepare()
    except CycleError as found:
        return sorted(set(found.args[1]))
    return []


@pytest.mark.parametrize(
    ("files", "cycle"),
    [
        pytest.param({"a.py": "import b\n", "b.py": "import a\n"}, ["a", "b"], id="two modules"),
        pytest.param(
            # Resolved, in this order: to a module of a package, to a module and, for a
            # relative import of a name that is not a module, to the package.
            {
                "a.py": "from pkg import c\n",
                "pkg/__init__.py": "import a\n",
                "pkg/c.py": "from . import name\n",
            },
            ["a", "pkg", "pkg.c"],
            id="a package and one of its modules",
        ),
        pytest.param(
            {
                "a.py": "import b\nimport c\n",
                "b.py": "def late():\n    import a\n",
                "c.py": "async def late():\n    import a\n",
            },
            [],
            id="imports inside functions",
        ),
        pytest.param(
            {
                "a.py": "import b\nimport c\n",
                "b.py": "from typing import TYPE_CHECKING\n\nif TYPE_CHECKING:\n    import a\n",
                "c.py": "import typing\n\nif typing.TYPE_CHECKING:\n    import a\n",
            },
            [],
            id="imports for the type checker only",
        ),
        pytest.param(
            {
                "a.py": "import b\n",
                "b.py": "if not TYPE_CHECKING:\n    import c\n",
                "c.py": "if TYPE_CHECKING:\n    pass\nelse:\n    import a\n",
            },
            ["a", "b", "c"],
            id="imports in the branches that run",
        ),
    ],
)
def test_only_imports_that_run_while_a_module_loads_make_a_cycle(
    tmp_path: Path, files: dict[str, str], cycle: list[str]
) -> None:
    for name, text in files.items():
        (tmp_path / name).parent.mkdir(exist_ok=True)
        (tmp_path / name).write_text(text, encoding="utf-8")
    assert _cycle(_imports(tmp_path)) == cycle


def test_no_modules_of_src_import_each_other_while_they_load() -> None:
    imports = _imports(_SRC)
    assert len(imports) > 40, f"{len(imports)} modules found under {_SRC}: the tree was not read"
    cycle = _cycle(imports)
    assert cycle == [], (
        f"These modules import each other while they load: {cycle}. Import inside the function "
        "that needs the name, or move what both need into a module both import."
    )
