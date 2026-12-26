import { createHmac } from "node:crypto";
import { environment } from "../config/environment.js";
export const PORTAL_TOKEN_PREFIX = "vxp1_";
export function hashSessionToken(token: string): string {
  return createHmac("sha256", environment.sessionSecret).update(token).digest("hex");
}
export function bearerSessionToken(authorization: string | undefined): string | null {
  if (!authorization?.startsWith("Bearer ")) return null;
  const token = authorization.slice(7).trim();
  return token && token.length <= 512 ? token : null;
}
export function isPortalToken(token: string): boolean { return token.startsWith(PORTAL_TOKEN_PREFIX); }
