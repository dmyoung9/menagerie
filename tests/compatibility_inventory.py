"""Source inventory for the frozen 3.x reference; never imports historical code."""

import ast
import hashlib
import json
import re
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
REFERENCE = "34ee0a2953e49abbdb9aca55608f047bae1db765"
RELEASE = "40aa911a3d22673a402b807c6ae3a60d5444c19e"
FIXTURES = ROOT / "tests/fixtures/compatibility"
METHODS = {"get", "post", "put", "delete", "patch", "options", "head", "websocket"}


def source_files(ref=None):
    if ref:
        names = subprocess.check_output(
            ["git", "ls-tree", "-r", "--name-only", ref],
            cwd=ROOT,
            text=True,
            encoding="utf-8",
        ).splitlines()
        return {
            name: subprocess.check_output(
                ["git", "show", f"{ref}:{name}"],
                cwd=ROOT,
                text=True,
                encoding="utf-8",
            )
            for name in names
            if selected(name)
        }
    return {
        str(path.relative_to(ROOT)): path.read_text(encoding="utf-8")
        for base in ("controlplane", "frontend/src", "plugins/opencode", "deploy")
        for path in (ROOT / base).rglob("*")
        if path.is_file() and selected(str(path.relative_to(ROOT)))
    } | {"install.sh": (ROOT / "install.sh").read_text(encoding="utf-8")}


def selected(name):
    return (
        name.startswith("controlplane/")
        and name.endswith(".py")
        or name
        in {
            "frontend/src/contracts.ts",
            "frontend/src/share-links.ts",
            "plugins/opencode/discovery.ts",
            "plugins/opencode/index.ts",
            "plugins/opencode/settings.json",
            "plugins/opencode/package.json",
            "deploy/windows/menagerie.iss",
            "install.sh",
        }
    )


def inventory(files):
    rows = []

    def add(surface, source, schema, family, availability=None):
        row = {"surface": surface, "source": source, "schema": schema, "family": family}
        if availability:
            row["availability"] = availability
        rows.append(row)

    for name, text in sorted(files.items()):
        if name.endswith(".py"):
            tree = ast.parse(text)
            prefixes = {}
            availability = {}
            for node in ast.walk(tree):
                if (
                    isinstance(node, ast.If)
                    and ast.unparse(node.test) == "dist.exists()"
                ):
                    for branch, label in (
                        (node.body, "dashboard-assets"),
                        (node.orelse, "no-dashboard-assets"),
                    ):
                        for statement in branch:
                            for child in ast.walk(statement):
                                availability[id(child)] = label
            for node in ast.walk(tree):
                if isinstance(node, ast.Assign) and isinstance(node.value, ast.Call):
                    call = node.value
                    if ast.unparse(call.func) == "APIRouter":
                        prefix = next(
                            (
                                ast.literal_eval(k.value)
                                for k in call.keywords
                                if k.arg == "prefix"
                            ),
                            "",
                        )
                        for target in node.targets:
                            prefixes[ast.unparse(target)] = prefix
            for node in ast.walk(tree):
                if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    for decorator in node.decorator_list:
                        if (
                            isinstance(decorator, ast.Call)
                            and isinstance(decorator.func, ast.Attribute)
                            and decorator.func.attr in METHODS
                            and decorator.args
                            and isinstance(decorator.args[0], ast.Constant)
                        ):
                            path = (
                                prefixes.get(ast.unparse(decorator.func.value), "")
                                + decorator.args[0].value
                            )
                            method = decorator.func.attr.upper()
                            family = (
                                path.split("/")[2]
                                if path.startswith("/api/")
                                else "gateway"
                                if path.startswith(("/v1/", "/models"))
                                else "daemon"
                            )
                            transport = (
                                "websocket"
                                if method == "WEBSOCKET"
                                else "sse"
                                if any(
                                    isinstance(n, ast.Constant)
                                    and n.value == "text/event-stream"
                                    for n in ast.walk(node)
                                )
                                else "http"
                            )
                            add(
                                f"{method} {path}",
                                name,
                                f"{transport}: {node.name}({ast.unparse(node.args)})",
                                family,
                                availability.get(id(node)),
                            )
                if isinstance(node, ast.Call) and ast.unparse(node.func) == "app.mount":
                    add(
                        f"MOUNT {ast.literal_eval(node.args[0])}",
                        name,
                        ast.unparse(node),
                        "daemon",
                        availability.get(id(node)),
                    )
                if isinstance(node, ast.ClassDef) and (
                    name == "controlplane/schema.py"
                    or name == "controlplane/benchmark_api.py"
                    and node.name == "CompareBody"
                    or name == "controlplane/app_update_routes.py"
                    and node.name == "UpdateRequest"
                    or name == "controlplane/app_updates.py"
                    and node.name == "UpdatePreferences"
                ):
                    for field in node.body:
                        if isinstance(field, ast.AnnAssign):
                            add(
                                f"config {node.name}.{ast.unparse(field.target)}",
                                name,
                                ast.unparse(field),
                                "app-updates"
                                if name
                                in {
                                    "controlplane/app_update_routes.py",
                                    "controlplane/app_updates.py",
                                }
                                else "configuration",
                            )
            if name in {
                "controlplane/api.py",
                "controlplane/benchmark_api.py",
                "controlplane/cli.py",
                "controlplane/schema.py",
                "controlplane/app_update_routes.py",
                "controlplane/app_updates.py",
            }:
                add(
                    f"contract source {name}",
                    name,
                    "sha256:" + hashlib.sha256(text.encode()).hexdigest(),
                    "cli"
                    if name.endswith("cli.py")
                    else "app-updates"
                    if name
                    in {
                        "controlplane/app_update_routes.py",
                        "controlplane/app_updates.py",
                    }
                    else "configuration",
                )
            env_names = {
                n.value
                for n in ast.walk(tree)
                if isinstance(n, ast.Constant)
                and isinstance(n.value, str)
                and re.fullmatch(r"(MENAGERIE|OPENCODE|XDG|HF)_[A-Z_0-9]+", n.value)
            }
            for node in ast.walk(tree):
                if (
                    isinstance(node, ast.Call)
                    and ast.unparse(node.func)
                    in {"os.getenv", "os.environ.get", "os.environ.pop"}
                    and node.args
                    and isinstance(node.args[0], ast.Constant)
                ):
                    env_names.add(node.args[0].value)
                if isinstance(node, ast.Assign) and any(
                    isinstance(target, ast.Name) and target.id == "ENV_KEYS"
                    for target in node.targets
                ):
                    env_names.update(ast.literal_eval(node.value))
                if isinstance(node, ast.FunctionDef) and (
                    name == "controlplane/adapters.py"
                    and node.name == "environment"
                    or name == "controlplane/app_update_install.py"
                    and node.name in {"_verification_env", "_child_env"}
                ):
                    for child in ast.walk(node):
                        values = (
                            child.elts
                            if isinstance(child, ast.Set)
                            else child.keys
                            if isinstance(child, ast.Dict)
                            else ()
                        )
                        env_names.update(
                            value.value
                            for value in values
                            if isinstance(value, ast.Constant)
                            and isinstance(value.value, str)
                            and re.fullmatch(r"[A-Z][A-Z_0-9]+|SystemRoot", value.value)
                        )
                if (
                    isinstance(node, ast.Subscript)
                    and isinstance(node.slice, ast.Constant)
                    and isinstance(node.slice.value, str)
                    and (
                        ast.unparse(node.value) == "os.environ"
                        or isinstance(node.value, ast.Subscript)
                        and isinstance(node.value.slice, ast.Constant)
                        and node.value.slice.value == "env"
                    )
                ):
                    env_names.add(node.slice.value)
            for value in sorted(env_names):
                add(
                    f"env {value}",
                    name,
                    "string; see source for default",
                    "environment",
                )
            if name == "controlplane/cli.py":
                parser = next(
                    n for n in tree.body if getattr(n, "name", "") == "parser"
                )
                # Retain loops as well as calls: command names are often loop variables.
                add("CLI grammar", name, ast.unparse(parser), "cli")
                for code, meaning in {
                    0: "success/help/version",
                    1: "operation failure, offline doctor or unapproved launch",
                    2: "argparse usage error",
                    130: "keyboard interrupt",
                }.items():
                    add(f"CLI exit {code}", name, meaning, "cli")
            for value in sorted(
                {
                    n.value
                    for n in ast.walk(tree)
                    if isinstance(n, ast.Constant)
                    and isinstance(n.value, str)
                    and (
                        re.fullmatch(
                            r"[\w.-]+\.(json|jsonc|sqlite3|zip|txt|ini|toml|yaml|yml|log|pid|lock)",
                            n.value,
                        )
                        or n.value.startswith("menagerie://")
                    )
                }
            ):
                add(f"file/link {value}", name, "literal; see source", "files-links")
        else:
            if name.endswith(".ts"):
                for symbol in re.findall(
                    r"export\s+(?:async\s+)?(?:function|const|type|interface)\s+(\w+)",
                    text,
                ):
                    add(f"export {symbol}", name, "TypeScript", "clients")
            elif not name.startswith("plugins/opencode/"):
                if name == "install.sh":
                    arguments = text.split("while (($#));", 1)[1].split("done", 1)[0]
                    switches = set(re.findall(r"--[a-z][a-z0-9-]*", arguments)) | {"-h"}
                    for variable in sorted(
                        set(re.findall(r"\$\{?([A-Z][A-Z_0-9]+)", text))
                    ):
                        add(f"env {variable}", name, "shell environment", "environment")
                else:
                    switches = {
                        "/" + param + "=1"
                        for param in re.findall(r"\{param:([A-Z]+)\|", text)
                    }
                for switch in sorted(switches):
                    add(f"switch {switch}", name, "installer argument", "distribution")
            add(
                f"contract source {name}",
                name,
                "sha256:" + hashlib.sha256(text.encode()).hexdigest(),
                "clients"
                if name.endswith(".ts") or name.startswith("plugins/opencode/")
                else "distribution",
            )
    for path in ("/openapi.json", "/docs", "/docs/oauth2-redirect", "/redoc"):
        for method in ("GET", "HEAD"):
            add(
                f"{method} {path}",
                "controlplane/api.py",
                "FastAPI generated OpenAPI/documentation",
                "daemon",
            )
    # The dashboard has two conditional root handlers; retain both definitions.
    return sorted(rows, key=lambda r: (r["surface"], r["source"], r["schema"]))


def frozen():
    return json.loads((FIXTURES / "surfaces.json").read_text(encoding="utf-8"))


def baseline():
    release = inventory(source_files(RELEASE))
    develop = inventory(source_files(REFERENCE))
    return {
        "release_sha": RELEASE,
        "develop_sha": REFERENCE,
        "release": release,
        "develop": develop,
        "additions_or_changes": [row for row in develop if row not in release],
        "removed_or_changed": [row for row in release if row not in develop],
    }


def main():
    import argparse

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--ref", help="Read an explicit Git commit instead of the checkout"
    )
    parser.add_argument(
        "--baseline", action="store_true", help="Emit both pinned inventories and delta"
    )
    args = parser.parse_args()
    result = baseline() if args.baseline else inventory(source_files(args.ref))
    print(json.dumps(result, indent=2) + "\n", end="")


if __name__ == "__main__":
    main()
