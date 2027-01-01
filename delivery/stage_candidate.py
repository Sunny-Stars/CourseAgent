"""Copy the verified shipping runtime and overlay the locally tested agent modules."""
from build import APP, OUT, ROOT, HERE, copy, sha

def stage():
    src = ROOT / "交付" / "CourseAgent"
    if OUT.parent != ROOT / "交付" or APP.resolve() != APP or src.resolve() != src:
        raise ValueError("Select an isolated candidate output with ordinary directories")
    overlay = {"README.md": HERE / "USAGE.md"}
    overlay.update(("app/src/" + p.name, p) for p in (HERE / "src").glob("*.ts"))
    overlay["lab/m5/web/retrieval.ts"] = ROOT / "lab/m5/web/retrieval.ts"
    for name in ("skills.lock.json", "catalog/field-verification/SKILL.md"):
        rel = "lab/m5/skills/" + name
        overlay[rel] = ROOT / rel
    expected = {}
    for line in (src / "SHA256SUMS").read_text("utf8").splitlines():
        digest, name = line.split("  ", 1)
        path = src / name
        if name in expected or not path.resolve().is_relative_to(src) or sha(path) != digest:
            raise ValueError("Invalid baseline " + name)
        expected[name] = digest
    changed = []
    for name in sorted(expected.keys() | overlay.keys()):
        path = overlay.get(name, src / name)
        target = APP / name
        if target.resolve() != target or not target.resolve().is_relative_to(APP):
            raise ValueError(name)
        if name in overlay and expected.get(name) != sha(path):
            changed.append(name)
        copy(path, target)
    allowed = expected.keys() | overlay.keys() | {"SHA256SUMS"}
    extra = [p for p in APP.rglob("*") if p.is_file() and p.relative_to(APP).as_posix()
             not in allowed]
    if extra:
        raise ValueError(extra[:3])
    print("Baseline files checked", len(expected), "candidate changes", changed)

if __name__ == "__main__":
    stage()
