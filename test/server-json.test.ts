import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import pkg from "../package.json" with { type: "json" };
import serverJson from "../server.json" with { type: "json" };

// server.json is what the MCP Registry lists; it must describe the npm package being published.
const REGISTRY_DESCRIPTION_MAX_LENGTH = 100;

describe("server.json (MCP Registry metadata)", () => {
  it("matches package.json so a release lists the version it publishes", () => {
    expect(serverJson.name).toBe(pkg.mcpName);
    expect(serverJson.version).toBe(pkg.version);
    expect(serverJson.websiteUrl).toBe(pkg.homepage);
    expect(serverJson.repository.url).toBe(pkg.homepage.replace(/#readme$/, ""));
    expect(serverJson.packages).toEqual([
      {
        registryType: "npm",
        identifier: pkg.name,
        version: pkg.version,
        transport: { type: "stdio" },
      },
    ]);
  });

  it("points each icon at a file committed in this repo", () => {
    const rawPrefix = `${serverJson.repository.url.replace("github.com", "raw.githubusercontent.com")}/main/`;
    for (const icon of serverJson.icons) {
      expect(icon.src.startsWith(rawPrefix)).toBe(true);
      expect(existsSync(new URL(`../${icon.src.slice(rawPrefix.length)}`, import.meta.url))).toBe(
        true,
      );
    }
  });

  it("keeps the description within the registry's limit", () => {
    expect(serverJson.description.length).toBeLessThanOrEqual(REGISTRY_DESCRIPTION_MAX_LENGTH);
  });
});
