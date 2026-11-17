import { build } from "esbuild";
import { describe, expect, it } from "vitest";

describe("Properties frontend bundle", () => {
  it("keeps record editors out of the directory's initial module graph", async () => {
    const result = await build({
      entryPoints: ["apps/frontend/src/account.tsx"],
      outdir: "/tmp/dsh-properties-split-proof",
      entryNames: "[name]-[hash]",
      chunkNames: "[name]-[hash]",
      assetNames: "[name]-[hash]",
      splitting: true,
      bundle: true,
      minify: true,
      platform: "browser",
      format: "esm",
      target: "es2023",
      metafile: true,
      write: false,
      define: { DSH_FRONTEND_BUILD_TIME: JSON.stringify("test") },
    });

    const outputs = Object.entries(result.metafile.outputs);
    const directory = outputs.find(
      ([, output]) =>
        output.inputs[
          "apps/frontend/src/features/properties/PropertiesPage.tsx"
        ] !== undefined,
    );
    const detail = outputs.find(
      ([, output]) =>
        output.inputs[
          "apps/frontend/src/features/properties/PropertyDetail.tsx"
        ] !== undefined,
    );

    expect(directory).toBeDefined();
    expect(detail).toBeDefined();
    expect(detail?.[0]).not.toBe(directory?.[0]);
    expect(
      directory?.[1].imports.some(
        (item) => item.kind === "dynamic-import" && item.path === detail?.[0],
      ),
    ).toBe(true);
  });
});
