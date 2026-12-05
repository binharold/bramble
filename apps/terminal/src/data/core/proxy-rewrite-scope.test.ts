/**
 * Pins the production `/proxy/*` rewrites to the API prefixes the data layer
 * calls. A rewrite serves the upstream's bytes from the Terminal's own origin,
 * where `script-src 'self'` trusts them: an unscoped one would let any page or
 * JavaScript file on starkscan.co, AVNU or Extended run as a Terminal script.
 */
import { describe, expect, it } from "vitest";
import vercelConfig from "../../../vercel.json";

type Rewrite = { readonly destination: string; readonly source: string };

const proxyRewrites = (vercelConfig.rewrites as readonly Rewrite[]).filter((rewrite) =>
  rewrite.source.startsWith("/proxy/"),
);

// Vercel's `:path*` matches zero or more path segments.
const matches = (rewrite: Rewrite, path: string): boolean =>
  new RegExp(`^${rewrite.source.replace("/:path*", "(?:/.*)?")}$`).test(path);

const routed = (path: string): Rewrite | undefined =>
  proxyRewrites.find((rewrite) => matches(rewrite, path));

// The bases the build command sets, as the data layer joins paths onto them.
const API_PATHS = [
  "/proxy/avnu-markets/v3/tokens",
  "/proxy/avnu-markets/v3/tokens/0x1/prices/line",
  "/proxy/extended/api/v1/info/markets",
  "/proxy/extended/api/v1/info/candles/BTC-USD/trades",
  "/proxy/starkscan/v1/SN_MAIN/blocks",
  "/proxy/starkscan/v1/SN_MAIN/address/0x1/transactions",
] as const;

describe("production proxy rewrites", () => {
  it("still route every API path the data layer calls", () => {
    for (const path of API_PATHS) {
      expect(routed(path), path).toBeDefined();
    }
  });

  it("refuse upstream pages and scripts outside those API prefixes", () => {
    for (const path of [
      "/proxy/starkscan/",
      "/proxy/starkscan/_next/static/chunks/main.js",
      "/proxy/avnu-markets/index.html",
      "/proxy/extended/app.js",
      "/proxy/extended/api/v1/user/account",
    ]) {
      expect(routed(path), path).toBeUndefined();
    }
  });

  it("forward a scoped path to the same prefix upstream", () => {
    for (const rewrite of proxyRewrites) {
      expect(rewrite.source).toMatch(/^\/proxy\/[a-z-]+\/.+\/:path\*$/);
      const suffix = rewrite.source.replace(/^\/proxy\/[a-z-]+/, "");
      expect(new URL(rewrite.destination.replace(":path*", "x")).pathname).toBe(
        suffix.replace(":path*", "x"),
      );
    }
  });

  it("cover every proxy base the build command sets", () => {
    const bases = [...vercelConfig.buildCommand.matchAll(/VITE_[A-Z_]+_BASE=(\/proxy\/\S+)/g)].map(
      (match) => match[1] ?? "",
    );
    expect(bases).toHaveLength(3);
    for (const base of bases) {
      expect(
        API_PATHS.some((path) => path.startsWith(`${base}/`)),
        base,
      ).toBe(true);
    }
  });
});
