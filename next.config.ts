import type { NextConfig } from "next";

const config: NextConfig = {
  // Native/fs-heavy packages stay out of the bundle.
  serverExternalPackages: ["@electric-sql/pglite", "pdfkit"],
};

export default config;
