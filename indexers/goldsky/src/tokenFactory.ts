import { TokenCreated } from "../generated/TokenFactory/UERC20Factory";
import { getOrCreateToken } from "./entities";
import { jsonStr, recordEvent, sanitizeString } from "./utils";

/**
 * Token factory metadata — description, website and image arrive inside the
 * event itself, so the richest part of a token's identity costs zero contract
 * calls and is available in the very first log of the launch transaction.
 *
 * Three distinct factory contracts have emitted this signature on this chain,
 * which is why the data source is matched by signature rather than pinned to
 * the canonical UERC20Factory address.
 */
export function handleFactoryTokenCreated(event: TokenCreated): void {
  let token = getOrCreateToken(event.params.tokenAddress, event);

  let meta = event.params.metadata;
  let description = sanitizeString(meta.description);
  let website = sanitizeString(meta.website);
  let image = sanitizeString(meta.image);

  token.description = description;
  token.website = website;
  token.image = image;
  token.save();

  // Deliberately reading the locals, not token.description / token.website.
  //
  // An empty string is falsy in AssemblyScript, and graph-ts generates
  // `set field(v) { if (!v) this.unset(field) }` for nullable String columns.
  // Assigning "" therefore unsets the column, and the getter hands back null —
  // so `token.website!` aborts the whole handler on any token that launched
  // without a website, which is most of them.
  recordEvent(
    event,
    "FactoryTokenCreated",
    token.id,
    token.id,
    "{" +
      jsonStr("tokenAddress", event.params.tokenAddress.toHexString()) +
      "," +
      jsonStr("description", description) +
      "," +
      jsonStr("website", website) +
      "," +
      jsonStr("image", image) +
      "}"
  );
}
