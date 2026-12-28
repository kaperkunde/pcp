import { createHash } from "node:crypto"

import { canonicalJson } from "../permission-rules"

import { serializeItem, type ItemDocument } from "./documents"
import type { RepoFiles } from "./layout"
import type { ReviewFlag } from "./review"

/**
 * A fingerprint of an item, for sync to tell whether it changed since it
 * last looked: SHA-256 of its files as PCP writes them (documents.ts), in
 * canonical JSON. It is taken from the serialized documents, not from the
 * files a repository holds, so the same item hashes the same whatever the
 * formatting it was read from: a file reflowed by an editor, keys in
 * another order, a missing final newline.
 */
export function localHash(document: ItemDocument): string {
  return filesHash(serializeItem(document))
}

/**
 * What an item's review rests on in the vault: the item it would write over
 * (null: none), and every flag as the owner reads it, since what the vault
 * says of an item (found-review.ts) can change while the item does not.
 */
export function reviewBasis(
  current: ItemDocument | null,
  flags: ReviewFlag[],
): string {
  return createHash("sha256")
    .update(
      canonicalJson({
        current: current && localHash(current),
        flags: flags.map((flag) => flag.message),
      }),
    )
    .digest("hex")
}

/** SHA-256 of a file set, in canonical JSON, hex. */
export function filesHash(files: RepoFiles): string {
  return createHash("sha256").update(canonicalJson(files)).digest("hex")
}
