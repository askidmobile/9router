import { describe, expect, it } from "vitest";
import { buildUsageGroups } from "@/shared/utils/usageGrouping.js";

describe("Usage API-key grouping", () => {
  it("keeps colliding masked keys apart and displays the readable key name", () => {
    const entries = {
      a: { keyName: "shared-prefix-***1111", apiKeyMasked: "shared-prefix-***1111", apiKeyKey: "hash-a", requests: 1, cost: 1 },
      b: { keyName: "shared-prefix-***1111", apiKeyMasked: "shared-prefix-***1111", apiKeyKey: "hash-b", requests: 2, cost: 2 },
    };
    const groups = buildUsageGroups(entries, {}, "cost", "desc", "apiKeyKey");
    expect(groups).toHaveLength(2);
    expect(groups.map((group) => group.groupKey).sort()).toEqual(["hash-a", "hash-b"]);
    for (const group of groups) {
      expect(group.groupLabel).toBe("shared-prefix-***1111 (shared-prefix-***1111)");
    }
  });

  it("orders API-key groups by the displayed name", () => {
    const entries = {
      a: { keyName: "zeta", apiKeyMasked: "z***1", apiKeyKey: "hash-zeta", requests: 1 },
      b: { keyName: "alpha", apiKeyMasked: "a***1", apiKeyKey: "hash-alpha", requests: 1 },
    };
    const groups = buildUsageGroups(entries, {}, "keyName", "asc", "apiKeyKey");
    expect(groups.map((group) => group.groupLabel)).toEqual(["alpha (a***1)", "zeta (z***1)"]);
  });
});
