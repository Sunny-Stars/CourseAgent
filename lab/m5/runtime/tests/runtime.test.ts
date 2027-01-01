import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { writeFile, readFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { requestSchema, WheelStore } from "../packages.ts";
import { withCourseTask } from "../task.ts";

test("support public package names and optional version pins in one request", () => {
  assert.ok(requestSchema.safeParse({ packages: ["Pillow", "charset-normalizer==3.4.2", "a.b_c"] }).success);
});

test("do not interpret submitted strings as pip flags, URLs, paths, shell syntax or configuration", () => {
  const inputs = ["--target", "x @ file:///local", "file:foo", "git+https://example.org/x", "../secret",
    "https://example.org/a.whl", "name;echo", "name || exit", "name\n--extra-index-url", "pkg[extra]",
    "package>=1.0", "all==*", "pkg==", "x".repeat(97)];
  for (const candidate of inputs) {
    assert.equal(requestSchema.safeParse({ packages: [candidate] }).success, false, candidate);
  }
  for (const obj of [{ packages: [] }, { packages: Array(9).fill("x") }, { packages: ["x"], index: "override" }]) {
    assert.equal(requestSchema.safeParse(obj).success, false);
  }
});

test("conflicting normalized pins rejected before starting the resolver", async () => {
  const store = new WheelStore({ python: "unused", store: "unused", source: "pypi" });
  assert.deepEqual(await store.prepare({ packages: ["Sample_Pkg==1.2", "sample-pkg==1.3"] }),
    { ok: false, error: "conflicting_versions" });
});

test("failed preparations are deduplicated and bounded", async () => {
  const store = new WheelStore({ python: "unused", store: "invalid", source: "pypi" });
  const [one, two] = await Promise.all([
    store.prepare({ packages: ["demo_b", "demo_a"] }),
    store.prepare({ packages: ["demo.a", "Demo-B", "demo-b"] }),
  ]);
  assert.deepEqual(one, { ok: false, error: "unexpected_store", cached: false });
  assert.deepEqual(two, { ok: false, error: "unexpected_store", cached: true });
  for (const name of ["a", "b", "c"]) await store.prepare({ packages: [name] });
  assert.deepEqual(await store.prepare({ packages: ["e"] }), { ok: false, error: "package_budget" });
});

test("standard library mode creates no package server and cleans up even on an exception", async () => {
  let location = "";
  await assert.rejects(withCourseTask({}, async task => {
    location = dirname(task.work);
    assert.equal(task.args.some(value => value.includes("mcp_servers")), false);
    assert.ok(task.args.some(value => value.includes("PIP_NO_INDEX")));
    const cfg = await readFile(join(task.work, ".venv", "pyvenv.cfg"), "utf8");
    assert.match(cfg, /include-system-site-packages = false/i);
    await writeFile(join(task.scratch, "测试.txt"), "temporary");
    throw new Error("intentional-test-error");
  }), /intentional-test-error/);
  assert.ok(location && !existsSync(location));
});

test("concurrent tasks have separate environments, artifact stores and work files", async () => {
  const dirs: string[] = [];
  await withCourseTask({ packages: "pypi" }, async first => {
    await mkdir(join(first.work, "unique"));
    await withCourseTask({}, async second => {
      dirs.push(dirname(first.work), dirname(second.work));
      assert.notEqual(first.work, second.work);
      assert.ok(first.args.some(v => v.includes("prepare_python_packages")));
      assert.ok(!existsSync(join(second.work, "unique")));
      for (const dir of dirs) assert.ok(existsSync(join(dir, "wheels")));
    });
    assert.ok(existsSync(first.work) && !existsSync(dirs[1]));
  });
  assert.ok(dirs.every(dir => !existsSync(dir)));
});

test("do not start a wheel download after the tool deadline",async()=>{
  const store=new WheelStore({python:"unused",store:"unused",source:"pypi",toolDeadline:Date.now()-5});
  assert.equal((await store.prepare({packages:["packaging"]})).error,"download_timeout");
});
