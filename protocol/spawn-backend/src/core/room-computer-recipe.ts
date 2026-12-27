import { SECRET_PATTERNS, hasCredentialUserinfo, labelledKey } from "../secret-patterns.mjs";
import {
  COMPUTER_LIMITS, COMPUTER_SIZES, ComputerRefusal, canonical, commandWords, digest, exactly, inputDigest, keyName, listOf, noDuplicates, objectOf, oneOf, orNull, packedFile, publicationId, siteName, text, toolsetPin, whole, workspacePath,
  type ComputerSize, type PublicationPin, type ToolsetPin,
} from "./room-computer.ts";

/** What a published computer is made of. It is all there is: a clone gets the
 * reviewed tool set, these files, and what their setup does on the clone's own
 * machine. No disk or memory of any other computer is ever part of one. */
export const RECIPE_SCHEMA = "spawn.computer-recipe.v1" as const;

const plainText = (most: number) => text(new RegExp(`^[^\\p{Cc}]{1,${most}}$`, "u"));
export const recipeCheck = objectOf({ words: commandWords, folder: workspacePath, time_limit_seconds: whole(1, COMPUTER_LIMITS.commandSeconds) });
export const recipeNeeds = objectOf({
  /** Sites that its setup or its programs need. A clone's owner approves them. */
  sites: noDuplicates(listOf(siteName, COMPUTER_LIMITS.sitesPerRoom)),
  /** Keys that a clone's owner has to bring, by name and in words. Never a value. */
  keys: listOf(objectOf({ name: keyName, why: plainText(200) }), 16),
  /** Shows that it works. */
  check: recipeCheck,
});
export type RecipeNeeds = ReturnType<typeof recipeNeeds>;
const recipe = objectOf({
  schema: exactly(RECIPE_SCHEMA), publication_id: publicationId, version: whole(1, 1_000_000), toolset: toolsetPin, size: oneOf(Object.keys(COMPUTER_SIZES) as ComputerSize[]),
  files: listOf(packedFile, COMPUTER_LIMITS.pickedFiles),
  /** The digest of the files as they are kept. Null when there are none. */
  bundle: orNull(digest),
  needs: recipeNeeds,
});
export type ComputerRecipe = ReturnType<typeof recipe>;

export function readRecipe(value: unknown): ComputerRecipe {
  const read = recipe(value, "recipe"), wrong = (what: string): never => { throw new ComputerRefusal("COMPUTER_REQUEST_INVALID", `recipe.${what}`); };
  const names = read.files.map((file) => file.path);
  if (new Set(names).size !== names.length || names.some((name, at) => name === "" || (at > 0 && names[at - 1]! >= name))) wrong("files are not in order");
  if ((read.files.length === 0) !== (read.bundle === null)) wrong("bundle goes with files");
  if (read.files.reduce((sum, file) => sum + file.bytes, 0) > COMPUTER_LIMITS.pickedBytes) wrong("files are too large");
  if (new Set(read.needs.keys.map((key) => key.name)).size !== read.needs.keys.length) wrong("keys name one twice");
  noKeysIn(read.needs);
  return read;
}
/** The words of a recipe are shown to everybody, so they are searched as its files were. */
export function noKeysIn(needs: RecipeNeeds): void {
  const all = [...needs.check.words, ...needs.keys.map((key) => key.why)].join("\n");
  if (SECRET_PATTERNS.some((pattern) => pattern.test(all)) || labelledKey(all) !== null || hasCredentialUserinfo(all)) throw new ComputerRefusal("COMPUTER_SECRET_FOUND", "the recipe's own words");
}
/** One version of a recipe never changes, and this says which one it is. */
export const recipeDigest = (one: ComputerRecipe): string => inputDigest("recipe", one.publication_id, one.version, JSON.parse(canonical(one)));

/** What a fresh Backroom's computer starts as. It has only those sites that its
 * new owner approved, and no key: those are the new owner's to give. */
export function cloneOf(one: ComputerRecipe, approvedSites: readonly string[]): { toolset: ToolsetPin; size: ComputerSize; sites: string[]; cloned_from: PublicationPin | null } {
  const read = readRecipe(one), strange = approvedSites.find((site) => !read.needs.sites.includes(site));
  if (strange !== undefined) throw new ComputerRefusal("COMPUTER_REQUEST_INVALID", "a site that the recipe doesn't ask for");
  return { toolset: read.toolset, size: read.size, sites: [...new Set(approvedSites)], cloned_from: read.bundle === null ? null : { id: read.publication_id, digest: read.bundle } };
}
