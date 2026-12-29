/** @type {import('next').NextConfig} */
const nextConfig = {
  // Keep Prisma and workspace ESM packages external so Next.js does not bundle
  // Prisma's native Windows query engine DLL or dynamic imports.
  serverExternalPackages: [
    "@prisma/client",
    "prisma",
    "@realm/domain",
    "@realm/sandbox",
    "@realm/erc8183-evaluator",
    "@ethereumjs/block",
    "@ethereumjs/common",
    "@ethereumjs/tx",
    "@ethereumjs/util",
    "@ethereumjs/vm",
    "solc",
    "viem",
  ],
};

export default nextConfig;
