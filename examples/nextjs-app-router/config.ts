import "server-only";

/**
 * Single source of truth for gateway config.
 *
 * `server-only` makes this a build error if it's ever imported into a client
 * component -- the mechanical guard against the leak that NEXT_PUBLIC_ prefixes
 * cause. Note none of these names carry that prefix.
 */

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

export type Env = "sandbox" | "production";

const esewaEnv = (process.env.ESEWA_ENV ?? "sandbox") as Env;
const khaltiEnv = (process.env.KHALTI_ENV ?? "sandbox") as Env;

export const APP_BASE_URL = required("APP_BASE_URL");

export const esewaConfig = {
  productCode: required("ESEWA_PRODUCT_CODE"),
  secretKey: required("ESEWA_SECRET_KEY"),
  env: esewaEnv,
} as const;

export const khaltiConfig = {
  secretKey: required("KHALTI_SECRET_KEY"),
  env: khaltiEnv,
} as const;

// Fail loudly rather than silently taking real money in a test build.
if (process.env.NODE_ENV === "production" && (esewaEnv !== "production" || khaltiEnv !== "production")) {
  console.warn(
    "[payments] Running NODE_ENV=production with a sandbox gateway env. " +
      "Real payments will not be collected."
  );
}
