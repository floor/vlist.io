import { describe, test, expect } from "bun:test";
import { versionedDistPath } from "../../src/server/static";

describe("the versioned /dist path", () => {
  test("reads a release version and the file under it", () => {
    expect(versionedDistPath("/dist/v3.10.0/index.js")).toEqual({ version: "3.10.0", file: "index.js" });
    expect(versionedDistPath("/dist/v3.10.0/synthetic-driver.js")).toEqual({
      version: "3.10.0",
      file: "synthetic-driver.js",
    });
  });

  test("reads a prerelease, which a release candidate deploys with", () => {
    expect(versionedDistPath("/dist/v3.11.0-rc.1/index.js")).toEqual({ version: "3.11.0-rc.1", file: "index.js" });
    expect(versionedDistPath("/dist/v3.11.0-beta.2/synthetic-driver.js")).toEqual({
      version: "3.11.0-beta.2",
      file: "synthetic-driver.js",
    });
  });

  test("leaves the unversioned paths alone", () => {
    expect(versionedDistPath("/dist/index.js")).toBe(null);
    expect(versionedDistPath("/dist/vlist.css")).toBe(null);
    expect(versionedDistPath("/dist/examples/data-table/script.js")).toBe(null);
  });

  test("refuses a versioned path without a file, or a nested one", () => {
    expect(versionedDistPath("/dist/v3.10.0/")).toBe(null);
    expect(versionedDistPath("/dist/v3.10.0/sub/index.js")).toBe(null);
  });
});
