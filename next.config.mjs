/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // The droplet runs a self-contained copy, built on GitHub (.github/workflows/droplet.yml).
  ...(process.env.BUILD_STANDALONE ? { output: "standalone", experimental: { outputFileTracingRoot: import.meta.dirname } } : {}),
  // An internal tool: never embedded in another site, never indexed by search engines.
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Frame-Options", value: "DENY" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "same-origin" },
          { key: "X-Robots-Tag", value: "noindex, nofollow" },
        ],
      },
    ];
  },
};

export default nextConfig;
