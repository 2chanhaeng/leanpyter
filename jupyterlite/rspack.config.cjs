// @ts-check
// Extra rules for `@jupyter/builder`, which merges this into its Rspack config.

module.exports = /** @type {import('@rspack/core').Configuration} */ ({
  module: {
    rules: [
      {
        // The worker is a self-contained ES module built by esbuild (`build:lib`).
        // The kernel creates it with `new Worker(url, { type: "module" })` from
        // `new URL("./leanpyter.worker.js", import.meta.url)`, so it is copied as a
        // file instead of being bundled again.
        test: /\.worker\.js$/,
        type: "asset/resource",
        generator: { filename: "[name].[contenthash][ext]" },
      },
    ],
  },
});
