import path from "node:path";

import { findUpwards } from "../assets";

interface NativeSecret {
  outcome: "found" | "missing" | "denied" | "unavailable";
  password?: Buffer | null;
  detail?: string | null;
}

interface NativeModule {
  readKeychainPassword(service: string, account: string): Promise<{ status: number; password?: Buffer | null }>;
  readSecretServicePassword(attributes: Record<string, string>): Promise<NativeSecret>;
  readKwalletPassword(folder: string, key: string): Promise<NativeSecret>;
}

export type StoredSecret =
  | { found: true; password: Buffer }
  | { found: false; reason: "missing" | "denied" | "unavailable"; detail: string };

const MODULE = path.join("native", "dist", "terminal-browser.node");
const ITEM_NOT_FOUND = -25300;
const DENIED = [-128, -25293];

let loaded: NativeModule | null = null;

// Builds without the addon (Termux's) have no way to read a browser's saved key.
export function secretStoreAvailable(): boolean {
  return findUpwards(MODULE) !== null;
}

function nativeModule(): NativeModule | null {
  if (loaded) return loaded;
  const file = findUpwards(MODULE);
  if (!file) return null;
  loaded = require(file) as NativeModule;
  return loaded;
}

function noStore(detail: string): StoredSecret {
  return { found: false, reason: "unavailable", detail: `${detail}: no secret store in this build` };
}

export async function readKeychainPassword(service: string, account: string): Promise<StoredSecret> {
  const native = nativeModule();
  if (!native) return noStore(service);
  const { status, password } = await native.readKeychainPassword(service, account);
  if (status === 0 && password) return { found: true, password };
  const detail = `${service}: ${status}`;
  if (status === ITEM_NOT_FOUND) return { found: false, reason: "missing", detail };
  if (DENIED.includes(status)) return { found: false, reason: "denied", detail };
  return { found: false, reason: "unavailable", detail };
}

function settle(secret: NativeSecret, what: string): StoredSecret {
  if (secret.outcome === "found" && secret.password) return { found: true, password: secret.password };
  const reason = secret.outcome === "found" ? "missing" : secret.outcome;
  return { found: false, reason, detail: secret.detail ? `${what}: ${secret.detail}` : what };
}

export async function readSecretServicePassword(application: string): Promise<StoredSecret> {
  const what = `Secret Service application=${application}`;
  const native = nativeModule();
  return native ? settle(await native.readSecretServicePassword({ application }), what) : noStore(what);
}

export async function readKWalletPassword(folder: string, key: string): Promise<StoredSecret> {
  const what = `KWallet ${folder}/${key}`;
  const native = nativeModule();
  return native ? settle(await native.readKwalletPassword(folder, key), what) : noStore(what);
}
