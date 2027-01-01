"""Stage a reviewed, local set of Markdown skills for a fresh course CLI home."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import tempfile

HERE = Path(__file__).resolve().parent
ROOT = "course-skills"
PACKAGE = re.compile(r"[a-z0-9][a-z0-9_-]{0,63}")
RESOURCE = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]*\.md")


def checked_file(path, digest):
    if path.resolve(strict=True) != path or not path.is_file() or path.stat().st_size > 131072:
        raise ValueError(f"unsafe file: {path.name}")
    data = path.read_bytes()
    if hashlib.sha256(data).hexdigest() != digest:
        raise ValueError(f"checksum mismatch: {path.name}")
    return data


def unique(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f"duplicate entry: {key}")
        result[key] = value
    return result


def collect(only=None, *, base=HERE):
    """Trust the local lock file, never a manifest in the task directory."""
    lock = json.loads((base / "skills.lock.json").read_text("utf-8"), object_pairs_hook=unique)
    if lock["version"] != 1:
        raise ValueError("unsupported skill manifest")
    packages = lock["packages"]
    names = list(packages) if only is None else list(only)
    if len(names) != len(set(names)) or set(names) - packages.keys():
        raise ValueError("unknown or repeated skill")
    snapshot = {}
    for name in names:
        if not PACKAGE.fullmatch(name):
            raise ValueError("invalid skill name")
        spec = packages[name]
        source = lock["sources"][spec["repo"]]
        if not re.fullmatch(r"[0-9a-f]{40}", source["revision"]):
            raise ValueError("unpinned skill")
        if not re.fullmatch(r"licenses/[a-zA-Z0-9_-]+\.txt", source["license_file"]):
            raise ValueError("invalid license path")
        checked_file(base / source["license_file"], source["license_sha256"])
        resources = {}
        for filename, meta in spec["files"].items():
            if not RESOURCE.fullmatch(filename) or filename.lower() in map(str.lower, resources):
                raise ValueError("invalid or repeated resource")
            path = base / "catalog" / name / filename
            resources[filename] = checked_file(path, meta["sha256"])
        main = resources.get("SKILL.md", b"").decode("utf-8").splitlines()
        if not main or main[0] != "---" or "---" not in main[1:]:
            raise ValueError("invalid skill metadata")
        fields = main[1:main.index("---", 1)]
        if f"name: {name}" not in fields or not any(
                line.startswith("description: ") and line[13:].strip() for line in fields):
            raise ValueError("missing or mismatched skill metadata")
        snapshot[name] = resources
    return snapshot


def stage(home, only=None, *, index=False):
    """Validate all bytes before publishing. Never merge with an existing skill tree."""
    snapshot = collect(only)
    home = Path(home).resolve(strict=True)
    target = home / ROOT
    if target.exists() or target.is_symlink() or target.is_junction():
        raise FileExistsError("use a fresh CODEX_HOME for each task")
    with tempfile.TemporaryDirectory(dir=home) as temp:
        ready = Path(temp) / ROOT
        ready.mkdir()
        for name, resources in snapshot.items():
            folder = ready / name
            folder.mkdir()
            for filename, data in resources.items():
                (folder / filename).write_bytes(data)
        ready.rename(target)
    if not index:
        return list(snapshot)
    # Derive the preview only from the exact checked bytes we just staged.
    preview = []
    for name, resources in sorted(snapshot.items()):
        lines = resources["SKILL.md"].decode("utf-8").splitlines()
        description = next(line[13:].strip() for line in lines[1:lines.index("---", 1)]
                           if line.startswith("description: "))
        body="\n".join(lines[lines.index("---",1)+1:]).strip()
        # Only locally reviewed text can enter the optional guide slot.
        preview.append({"name": name, "description": description[:240], "guide": body[:1200]})
    return preview


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    action = parser.add_mutually_exclusive_group(required=True)
    action.add_argument("--list", action="store_true", help="check and list reviewed packages")
    action.add_argument("--home", type=Path, help="existing private CODEX_HOME outside the task")
    parser.add_argument("--only", nargs="+", help="stage only these package names")
    parser.add_argument("--index", action="store_true", help="return staged previews and verified guide excerpts to the local adapter")
    args = parser.parse_args()
    if args.list:
        for name, files in collect(args.only).items():
            print(name, *sorted(files))
    elif args.index:
        print(json.dumps(stage(args.home, args.only, index=True)))
    else:
        print("Staged:", *stage(args.home, args.only))
