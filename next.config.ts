import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Raise Server Action body limit so image uploads don't get blocked
  experimental: {
    serverActions: {
      bodySizeLimit: "12mb", // allows inspo + payment uploads (5MB each max)
    },
  },

  // Your existing Turbopack rule (kept intact)
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },

  // Optional but recommended: allow Cloudinary images if you ever switch to <Image>
  images: {
    remotePatterns: [
      {
        protocol: "https",
        hostname: "res.cloudinary.com",
      },
    ],
  },
};

export default nextConfig;