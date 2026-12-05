import assert from "node:assert/strict";

/** Never fall back to the application's regular DATABASE_URL for test writes. */
export function useTestDatabase(): void {
  const value = process.env.TEST_DATABASE_URL;
  assert.ok(value, "Set TEST_DATABASE_URL to a dedicated MySQL database ending in _test; see tests/README.md");
  const url = new URL(value);
  assert.equal(url.protocol, "mysql:", "Tests require a real MySQL database");
  assert.match(url.pathname, /^\/[a-z0-9_]+_test$/i, "Refusing to write to a database whose name does not end in _test");
  process.env.DATABASE_URL = value;
}

export function systemTestOrigin(): URL {
  const value = process.env.SYSTEM_TEST_BASE_URL;
  assert.ok(value, "Set SYSTEM_TEST_BASE_URL to the running test app; see tests/README.md");
  const url = new URL(value);
  assert.ok(["http:", "https:"].includes(url.protocol));
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname), "Run system tests against a local test app, not the production site");
  assert.ok(!url.username && !url.password && !url.search && !url.hash && url.pathname === "/");
  return url;
}
