/**
 * The one list of credential shapes, shared by backrooms/check.mjs,
 * mods/check.mjs, connectors/check-connector.mjs and noSecrets in common.ts.
 *
 * Most keys look the same: a short label, a separator, then a long random run.
 * `labelledKey` refuses that shape for every service at once, so a new service
 * needs no new line. Add a pattern below only when `labelledKey` misses the key.
 */
export const SECRET_PATTERNS = Object.freeze([
  /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/i,
  /\bwhsec_[A-Za-z0-9]{16,}/,
  /\bhooks\.slack(?:-gov)?\.com\/services\/T[A-Z0-9]{8,}\/B[A-Z0-9]{8,}\/[A-Za-z0-9]{20,}\b/i,
  /\b(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/[0-9]{17,20}\/[A-Za-z0-9_-]{50,}\b/i,
  /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43,}\b/,
  /\b\d{8,10}:[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/,
  /\bhf_[A-Za-z0-9]{34,}/,
  /\bgsk_[A-Za-z0-9]{52,}/,
  /\bglpat-[A-Za-z0-9_-]{20,}/,
  /\bshpat_[0-9a-fA-F]{32,}/,
  /\bpypi-[A-Za-z0-9_-]{50,}/,
  /\bdo[opr]_v1_[0-9a-f]{64,}/,
  /\bdckr_(?:pat|oat)_[A-Za-z0-9_-]{20,}/,
  /\bnpm_[A-Za-z0-9]{36}(?![A-Za-z0-9])/,
  /\blin_api_[A-Za-z0-9]{20,}/,
  /\bpat[A-Za-z0-9]{14}\.[0-9a-f]{64}/,
  /\bpscale_(?:tkn|oauth|pw)_[A-Za-z0-9][A-Za-z0-9_=-]{31,}/,
  /\bPMAK-[0-9a-fA-F]{24}-[0-9a-fA-F]{34}\b/,
  /\bsbp_[a-z0-9_-]{40}\b/,
  /\bglsa_[A-Za-z0-9]{32}_[0-9a-fA-F]{8}\b/,
  /\brzp_(?:live|test)_[A-Za-z0-9]{14}\b/,
  /\bsntry[su]_[A-Za-z0-9_=-]{40,}/,
  /\bsq0(?:atp|csp|idp)-[A-Za-z0-9_-]{22,}/,
  /\bdp\.(?:pt|st(?:\.[a-z0-9_-]{2,35})?|ct|scim|audit|sa|sc)\.[A-Za-z0-9]{40,44}\b/,
  /\br8_[A-Za-z0-9_-]{37}(?![A-Za-z0-9_-])/,
  /\bpplx-[A-Za-z0-9]{48}\b/,
  /\bre_[A-Za-z0-9]{32}\b/,
  /\bhv[sbr]\.[A-Za-z0-9_-]{24,}/,
  /\bxai-[A-Za-z0-9]{48,}\b/,
  /\bHRKU-[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/,
  /\bpul-[0-9a-f]{40}(?![0-9a-f])/,
  /\bCCIP(?:AT|RJ)_[A-Za-z0-9]{22}_[0-9a-f]{40}(?![0-9a-f])/i,
  /\bcsk-[A-Za-z0-9]{40,}\b/,
  /\bpcsk_[A-Za-z0-9_-]{40,}\b/,
  /\bops_eyJ(?=[A-Za-z0-9_+\/.=-]{100,})[A-Za-z0-9_+\/=-]+(?:\.[A-Za-z0-9_+\/=-]+)*/,
  /\bfigd_[A-Za-z0-9_-]{40,}\b/,
  /\bntn_[A-Za-z0-9]{40,}\b/,
  /\blsv2_(?:pt|sk)_[A-Za-z0-9_]{32,}\b/,
  /(?<![A-Za-z0-9])rnd_[A-Za-z0-9]{20,}/,
  /(?<![A-Za-z0-9])tvly-[A-Za-z0-9][A-Za-z0-9_-]{19,}/,
  /(?<![A-Za-z0-9])NRAK-[A-Za-z0-9]{27,}/,
  /\bnfp_[A-Za-z0-9]{32,}\b/,
  /\bgb_pat_[A-Za-z0-9]{20,}/,
  /\bduffel_(?:live|test)_[A-Za-z0-9_-]{20,}/,
  /\bshippo_(?:live|test)_[A-Za-z0-9_-]{20,}/,
  /\bpersona_(?:sandbox|production)_[A-Za-z0-9_-]{20,}/,
  /\bcreem_(?:test_|live_)?[A-Za-z0-9]{20,}/,
  /\bloops_ak_[A-Za-z0-9]{48}_[A-Za-z0-9]{6}\b/,
  /\bory_(?:pat|apikey|wak)_[A-Za-z0-9_-]{20,}/,
  /\bunkey_[A-Za-z0-9_-]{20,}/,
  /\bnyk_v[01]_[A-Za-z0-9_-]{20,}/,
  /\bAPP_USR-\d{9,}-\d{6}-[A-Za-z0-9]{16,}-\d+\b/,
  /\bIST\.eyJ[A-Za-z0-9_-]{20,}/,
  /\bmlsn\.[A-Za-z0-9_-]{20,}/,
  // Shapes labelledKey cannot see: no separator, other punctuation, or too short.
  /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/,
  /\bSK[0-9a-f]{32}\b/,
  /\b(?:AccountKey|SharedAccessKey)=[A-Za-z0-9+/]{40,}={0,2}/,
  /\b[0-9a-f]{32}-us\d{1,2}\b/,
  /(?<![A-Za-z0-9])dapi[0-9a-f]{32,}/,
  /(?<![A-Za-z0-9])ATATT3[A-Za-z0-9_=-]{50,}/,
  /\baccess-(?:production|sandbox|development)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/,
  /\b[A-Za-z0-9_-]{24,28}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,}\b/,
  /\baccess_token\$(?:production|sandbox)\$[0-9a-fA-F]{16}\$[0-9a-fA-F]{32}\b/,
  /\bsec-c-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i,
  /\bEAAA[A-Za-z0-9_-]{22,60}(?![A-Za-z0-9_-])/,
  /\bLTAI[A-Za-z0-9]{20}\b/,
  /\bSCW[A-Z0-9]{17}\b/,
  /\bAKID[A-Za-z0-9]{32}\b/,
  /\bEZ(?:AK|TK)[A-Za-z0-9]{20,}\b/,
  /\b(?:TEST|LIVE)_API_KEY:[A-Za-z0-9_-]{8,}:[A-Za-z0-9_-]{16,}\b/,
  /\bAAAA[A-Za-z0-9_-]{7}:APA91b[A-Za-z0-9_-]{100,}/,
  /\b1\/\/0[A-Za-z0-9_-]{30,}(?![A-Za-z0-9_-])/,
  /(?<![A-Za-z0-9_-])GOCSPX-[A-Za-z0-9_-]{28}(?![A-Za-z0-9_-])/,
  /\bsdk-(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|(?=[A-Za-z0-9]{32,}\b)(?=[A-Za-z0-9]*\d)(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{32,})\b/i,
  /\bsecret-(?:test|live)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i,
  /\bRGAPI-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i,
  /\btoken-[a-z0-9]{5}:[A-Za-z0-9]{40,}\b/,
  /_\|WARNING:-DO-NOT-SHARE-THIS\.--Sharing-this-will-allow-someone-to-log-in-as-you-and-to-steal-your-ROBUX-and-items\.\|_[A-Za-z0-9_-]{20,}/,
  /\bA3-[A-Z0-9]{6}-(?:[A-Z0-9]{11}|[A-Z0-9]{6}-[A-Z0-9]{5})(?:-[A-Z0-9]{5}){3}\b/,
  /\bPVEAPIToken=[A-Za-z0-9._-]+@[A-Za-z0-9._-]+![A-Za-z0-9._-]+=[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/,
  /\$ANSIBLE_VAULT;\d+\.\d+;AES256/,
  /\bAKCp[A-Za-z0-9]{20,}\b/,
  /\bfsq3[A-Za-z0-9+/=_-]{30,}/,
  /\bIGQVJ[A-Za-z0-9_-]{30,}/,
  /\beyJrIjoi[A-Za-z0-9+/]{30,}={0,2}(?![A-Za-z0-9+/=])/,
  /\bATTA[0-9a-fA-F]{64,}(?![0-9a-fA-F])/,
  /\boy2[a-z0-9]{43}(?![a-z0-9])/,
  /\b[A-Za-z0-9]{14}\.atlasv1\.[A-Za-z0-9]{40,}(?![A-Za-z0-9])/,
  /\brubygems[0-9a-f]{48}\b/,
  /\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}:fx\b/,
  /\bcloudinary:\/\/\d{6,}:[A-Za-z0-9_-]{10,}@[a-z0-9][a-z0-9-]*\b/i,
  /\bamzn\.mws\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i,
  /\b[12]\/\d{10,}:[0-9a-f]{32}\b/,
  /\bdG9r[A-Za-z0-9+/=_-]{20,}/,
  /\b1000\.[0-9a-f]{32}\.[0-9a-f]{24,32}\b/,
  /\bsuiprivkey1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{50,}\b/,
  /\b(?:[xyztuv]prv|[YZUV]prv)[1-9A-HJ-NP-Za-km-z]{107}\b/,
  /\bS[A-D][A-Z2-7]{54}\b/,
  /\bnsec1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{58}\b/,
  /\b(?:edsk|spsk|p2sk|blsk)[1-9A-HJ-NP-Za-km-z]{50,}\b/,
  /\bAPrivateKey1[1-9A-HJ-NP-Za-km-z]{40,}\b/,
  /\bA21AA[A-Za-z0-9_-]{40,}(?![A-Za-z0-9_-])/,
  /\bchpt_[A-Za-z0-9]{12,}\b/,
  /\bCCDB1_[A-Za-z0-9]+_[A-Za-z0-9_]{10,}/,
  /\bperm:[A-Za-z0-9+/=_-]{4,}\.[A-Za-z0-9+/=_-]{4,}\.[A-Za-z0-9]{20,}\b/,
  /\bAT[AC]TT3xFfG[FN]0[A-Za-z0-9_=-]{20,}/,
  /\b(?:prod|dev|preview|project):[a-z0-9]+(?:-[a-z0-9]+)*(?::[a-z0-9]+(?:-[a-z0-9]+)*)?\|(?:eyJ[A-Za-z0-9_=-]{20,}|[0-9a-f]{32,})/,
  /\bK00[0-9][A-Za-z0-9+/=_-]{27}(?![A-Za-z0-9+/=_-])/,
  /\boauth:[a-z0-9]{30,}\b/,
  /\bAstraCS:[A-Za-z0-9]{16,}:[A-Za-z0-9]{16,}/,
  /\bv2x[0-9a-f]{64,}\b/,
  /-----BEGIN OpenVPN Static key V1-----/,
  /\b[0-9a-f]{24}:[0-9a-f]{64}\b/,
  /\bcs[0-9a-f]{20,}\b/,
  /(?<![A-Za-z0-9_-])00(?=[A-Za-z0-9_-]{40}(?![A-Za-z0-9_-]))(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[a-z])(?=[A-Za-z0-9_-]*[A-Z])[A-Za-z0-9_-]{40}(?![A-Za-z0-9_-])/,
  /\bskey_(?:test_|live_)?[A-Za-z0-9]{16,}/,
  /\bfmu1-[A-Za-z0-9_-]{16,}/,
  /\bpit-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/,
  /\bpat-[a-z]{2}\d-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i,
  /\bsk_(?:(?:sbox_)?[a-z2-7]{26}[a-z2-7*#$=]|(?:test_)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?![A-Za-z0-9_-])/,
  /\b00D[A-Za-z0-9]{12}(?:[A-Za-z0-9]{3})?![A-Za-z0-9._-]{40,}/,
  /\bS(?=[A-Za-z0-9]{0,8}\d)[A-Za-z0-9]{9}-(?=[A-Za-z0-9]{0,9}\d)[A-Za-z0-9]{10}-(?=[A-Za-z0-9]{0,9}\d)[A-Za-z0-9]{10}\b/,
  /\bcnvca(?=[A-Za-z0-9_-]{0,60}\d)[A-Za-z0-9_-]{20,}/,
  /\bAQVN[A-Za-z0-9_-]{35,38}(?![A-Za-z0-9_-])/,
  /\bEAACEdEose0cBA[A-Za-z0-9_-]{20,}/,
  // Lengths, digits or mixed case below keep Solana addresses, constants and dotted names out.
  /\bBSA[A-Za-z0-9_-]{25,37}(?![A-Za-z0-9_-])/,
  /\bfnA[A-Za-z0-9_-]{30,39}(?![A-Za-z0-9_-])/,
  /\bAQ[EF](?![1-9A-HJ-NP-Za-km-z]{40,41}\b|[1-9A-HJ-NP-Za-km-z]{84,85}\b)[A-Za-z0-9]{40,}\b/,
  /\bKEY_?(?=[A-Za-z0-9_-]{0,39}\d)(?=[A-Za-z0-9_-]{0,39}[a-z])(?=[A-Za-z0-9_-]{0,39}[A-Z])[A-Za-z0-9][A-Za-z0-9_-]{39}/,
  /\bst\.(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{8,}\.(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{8,}\.(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{8,}\b/,
  /\b(?:sbx|prd):(?=[A-Za-z0-9._-]{0,60}\d)(?=[A-Za-z0-9._-]{0,60}[A-Z])[A-Za-z0-9._-]{20,}/,
  /\b(?:xaat|xapt)-[A-Za-z0-9_-]{16,}\b/,
  /:[A-Za-z0-9-]{1,40}\.(?:v2_)?(?=[A-Za-z0-9]{0,60}\d)(?=[A-Za-z0-9]{0,60}[A-Za-z])[A-Za-z0-9]{24,}\b|\buser:(?:v2_)?(?=[A-Za-z0-9]{0,60}\d)[A-Za-z0-9]{24,}\b/,
]);

const LABELLED =
  /(?<![A-Za-z0-9_/+=.-])([A-Za-z][A-Za-z0-9]{0,15}(?:[_.-][A-Za-z0-9]{1,12}){0,3}?)[_.-]([A-Za-z0-9_-]{20,})(?![A-Za-z0-9_-])/g;
/** Labels SPAWN puts on its own public ids and hashes. */
const PUBLIC_LABEL =
  /^(?:room|agent|request|external|installation|job|run|task|artifact|project|owner|proposal|conversation|binding|session|workflow|order|sha\d*|md5|commit|rev|version|blob|tree)(?:$|[_.-])/i;
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]+$/;
/** Solana addresses (43-44) and signatures (87-88) are public. */
const SOLANA_LENGTHS = new Set([43, 44, 87, 88]);

function looksRandom(value) {
  if (SOLANA_LENGTHS.has(value.length) && BASE58.test(value)) return false;
  if ((value.match(/\d/g) ?? []).length < 2) return false;
  // Words, dates and versions rarely switch between letters and digits or
  // between cases; random text does it constantly. Short hex pieces are UUIDs
  // and commit ids.
  let switches = 0, size = 0;
  for (const part of value.split(/[-_]/)) {
    if (part.length < 6 || /^[0-9a-f]{1,19}$/.test(part)) continue;
    const count = (part.match(/[A-Za-z](?=\d)|\d(?=[A-Za-z])|[a-z](?=[A-Z])/g) ?? []).length;
    if (count < 2) continue;
    switches += count;
    size += part.length;
  }
  return size >= 12 && switches >= 4 && switches * 12 >= size;
}

/** The first `label_<long random run>` in the text, or null. */
export function labelledKey(text) {
  for (const [whole, label, value] of text.matchAll(LABELLED))
    if (!PUBLIC_LABEL.test(label) && looksRandom(value)) return whole;
  return null;
}

// A password inside a URL (scheme://user:password@host). Raw authority parsing keeps embedded/encoded @ inside the whole password.
// A placeholder exemption applies only to the complete decoded password.
export function hasCredentialUserinfo(value) {
  for (const match of value.matchAll(/(?:\b[a-z][a-z0-9+.-]*:)?\/\/([^\s/?#]+)/gi)) {
    const authority = match[1];
    const at = authority.lastIndexOf("@");
    if (at < 0) continue;
    const userinfo = authority.slice(0, at);
    const colon = userinfo.indexOf(":");
    if (colon < 0) continue;
    const rawPassword = userinfo.slice(colon + 1);
    let password = rawPassword;
    try { password = decodeURIComponent(password); } catch { /* Keep malformed escapes literal. */ }
    // Measure the decoded password, like the placeholder check: the same
    // short password must not become a credential only because its
    // percent-encoding is longer than the threshold.
    if (password.length >= 8 && !/^(?:redacted|placeholder|changeme|example)$/i.test(password)) return true;
  }
  return false;
}
