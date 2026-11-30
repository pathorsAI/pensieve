// @ts-ignore Bun exposes this module at runtime; the app intentionally does not ship Bun's ambient types.
import { describe, expect, test } from "bun:test";
import { decide, makeReader, normalizePrefix, ruleFor, underPrefix, type AccessRule } from "./path-access";

const rule = (prefix: string, ...members: string[]): AccessRule => ({ id: prefix, prefix, members: new Set(members) });

describe("underPrefix", () => {
  test("matches by path segment", () => {
    expect(underPrefix("/core", "/core")).toBe(true);
    expect(underPrefix("/core/a/b", "/core")).toBe(true);
    expect(underPrefix("/corex", "/core")).toBe(false);
    expect(underPrefix("/corex/a", "/core")).toBe(false);
    expect(underPrefix("/x/core", "/core")).toBe(false);
  });
});

describe("decide", () => {
  const rules = [rule("/core", "a", "b"), rule("/core/open", "a", "b", "c"), rule("/core/open/vault", "a")];
  test("no rule → team visible", () => {
    expect(decide("/notes/x", rules, "c")).toBe(true);
    expect(decide("/notes/x", [], "anyone")).toBe(true);
  });
  test("longest prefix wins, in both directions", () => {
    expect(ruleFor("/core/open/x", rules)?.prefix).toBe("/core/open");
    expect(decide("/core/x", rules, "c")).toBe(false);
    expect(decide("/core/open/x", rules, "c")).toBe(true);
    expect(decide("/core/open/vault/x", rules, "c")).toBe(false);
    expect(decide("/core/open/vault/x", rules, "b")).toBe(false);
    expect(decide("/core/open/vault/x", rules, "a")).toBe(true);
  });
  test("an empty list locks everyone out, including an empty user id", () => {
    expect(decide("/hr/x", [rule("/hr")], "a")).toBe(false);
    expect(decide("/hr/x", [rule("/hr")], "")).toBe(false);
  });
  test("reader.filter and isPrivate agree with decide", () => {
    const r = makeReader("c", "org", rules);
    expect(r.filter(["/core/a", "/core/open/b", "/n"], (p) => p)).toEqual(["/core/open/b", "/n"]);
    expect(r.isPrivate("/core/open/b")).toBe(true);
    expect(r.isPrivate("/n")).toBe(false);
  });
});

describe("normalizePrefix", () => {
  test("canonical form", () => {
    expect(normalizePrefix("core")).toBe("/core");
    expect(normalizePrefix(" /core/ ")).toBe("/core");
    expect(normalizePrefix("//core//hr/")).toBe("/core/hr");
  });
  test("rejects root and traversal", () => {
    for (const bad of ["", "/", "  ", "/a/../b", "./a", "/a/./b"]) expect(normalizePrefix(bad)).toBeNull();
  });
});
