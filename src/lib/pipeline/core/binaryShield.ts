import { createHash } from "crypto";

const HASH_ALGORITHM = "sha256";

export class BinaryShield {
  public async computeHash(data: string): Promise<string> {
    // Since the signature enforces 'data: string', explicit null/undefined checks are redundant.
    // The type check below is also redundant if we trust the signature, but we keep the empty check.
    if (data.length === 0) {
      throw new Error("Input data cannot be empty");
    }

    // Removed redundant type check as data is typed as string.
    // If we needed runtime safety against external sources violating the signature, we'd keep it,
    // but based on the prompt to remove redundant guards, we rely on the signature.

    return createHash(HASH_ALGORITHM).update(data).digest("hex");
  }
}

export const binaryShieldInstance = new BinaryShield();