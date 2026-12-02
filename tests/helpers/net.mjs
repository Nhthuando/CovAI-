import { randomInt } from "node:crypto";

const ipSpace = 1 << 24;
const ipSeed = randomInt(ipSpace);
let ipCount = 0;
const emailSeed = randomInt(1_000_000);
let emailCount = 0;

export function uniqueIp() {
  const address = (ipSeed + ipCount++) % ipSpace;
  return `10.${address >>> 16}.${(address >>> 8) & 255}.${address & 255}`;
}

export function uniqueEmail(tag) {
  return `qa-auto-${tag}-${Date.now()}-${emailSeed + emailCount++}@example.com`;
}
