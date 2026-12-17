import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  // ssh2 uses optional native modules and must resolve through Node at runtime.
  serverExternalPackages: ["ssh2"],
  // Runtime databases and user workspaces must never be bundled into the image.
  outputFileTracingExcludes: { "/*": ["./.data/**/*"] },
  allowedDevOrigins: ["vibe-coding.host"],
  // WebContainer requires cross-origin isolation (SharedArrayBuffer).
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "Cross-Origin-Embedder-Policy", value: "require-corp" },
          { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
        ],
      },
      {
        // A standalone preview opens this relay as a popup and needs its opener.
        source: "/webcontainer/connect/:path+",
        headers: [
          { key: "Cross-Origin-Embedder-Policy", value: "unsafe-none" },
          { key: "Cross-Origin-Opener-Policy", value: "unsafe-none" },
          { key: "Content-Security-Policy", value: "frame-ancestors 'none'; frame-src https://stackblitz.com" },
        ],
      },
      {
        source: "/preview-console.js",
        headers: [{ key: "Cross-Origin-Resource-Policy", value: "cross-origin" }],
      },
    ];
  },
};

export default nextConfig;
