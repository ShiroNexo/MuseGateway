import { randomBytes } from "node:crypto";

export const rid = (p) => `${p}${randomBytes(12).toString("hex")}`;
