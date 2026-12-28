import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { loadSpecialistsFromEnv, matchSpecialist } from "../src/router.js";

describe("specialist routing", () => {
  it("loads configured specialists from env vars without empty keys", () => {
    const both = loadSpecialistsFromEnv({
      SELLER_NODE_API_KEY: "rp_node_secret",
      SELLER_PYTHON_API_KEY: "rp_py_secret",
    });
    assert.deepEqual(
      both.map((s) => s.id),
      ["node-ts-fixer", "python-pytest-fixer"],
    );

    const onlyNode = loadSpecialistsFromEnv({
      SELLER_NODE_API_KEY: "  rp_node_only  ",
      SELLER_PYTHON_API_KEY: "   ",
    });
    assert.deepEqual(
      onlyNode.map((s) => s.id),
      ["node-ts-fixer"],
    );

    const none = loadSpecialistsFromEnv({});
    assert.equal(none.length, 0);
  });

  it("routes node/npm/pnpm/tsx/vitest/jest commands to node-ts-fixer", () => {
    const specialists = loadSpecialistsFromEnv({
      SELLER_NODE_API_KEY: "rp_node_1",
      SELLER_PYTHON_API_KEY: "rp_py_1",
    });

    const nodeCommands = [
      "node test/math.test.js",
      "npm test",
      "pnpm --filter app test",
      "tsx src/check.ts",
      "vitest run",
      "jest --ci",
      "./node_modules/.bin/vitest run src/foo.test.ts",
      "cd pkg && node --test",
    ];

    for (const cmd of nodeCommands) {
      const match = matchSpecialist(cmd, specialists);
      assert.ok(match, `expected match for "${cmd}"`);
      assert.equal(match.specialist.id, "node-ts-fixer", `wrong bot for "${cmd}"`);
      assert.equal(match.fallback, false);
    }
  });

  it("routes python/python3/pytest commands to python-pytest-fixer", () => {
    const specialists = loadSpecialistsFromEnv({
      SELLER_NODE_API_KEY: "rp_node_1",
      SELLER_PYTHON_API_KEY: "rp_py_1",
    });

    const pythonCommands = [
      "pytest",
      "pytest -q tests/test_math.py",
      "python -m unittest discover",
      "python3 test_node_parser.py",
      "/usr/bin/python3.12 -m pytest",
      "FOO=bar pytest -k add",
    ];

    for (const cmd of pythonCommands) {
      const match = matchSpecialist(cmd, specialists);
      assert.ok(match, `expected match for "${cmd}"`);
      assert.equal(
        match.specialist.id,
        "python-pytest-fixer",
        `wrong bot for "${cmd}"`,
      );
      assert.equal(match.fallback, false);
    }
  });

  it("returns null for unrecognized commands when multiple specialists are configured", () => {
    const specialists = loadSpecialistsFromEnv({
      SELLER_NODE_API_KEY: "rp_node_1",
      SELLER_PYTHON_API_KEY: "rp_py_1",
    });
    assert.equal(matchSpecialist("cargo test", specialists), null);
    assert.equal(matchSpecialist("go test ./...", specialists), null);
  });

  it("falls back to the sole configured specialist when only one key is set", () => {
    const onlyPython = loadSpecialistsFromEnv({
      SELLER_PYTHON_API_KEY: "rp_py_only",
    });

    const match = matchSpecialist("cargo test", onlyPython);
    assert.ok(match);
    assert.equal(match.specialist.id, "python-pytest-fixer");
    assert.equal(match.fallback, true);

    const exact = matchSpecialist("pytest -q", onlyPython);
    assert.ok(exact);
    assert.equal(exact.specialist.id, "python-pytest-fixer");
    assert.equal(exact.fallback, false);
  });
});
