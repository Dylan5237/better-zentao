import { createHash } from "node:crypto";
import { lstat, readdir, readFile, stat } from "node:fs/promises";
import { join, posix } from "node:path";
import { gunzipSync } from "node:zlib";
import { z } from "zod";

export const rendererSha256 =
  "18b4e7d794bc0d890608ba4bd88421c01d3783415559ac31d5181565d556b0c6";
export const rendererPath = "scripts/am.mjs";
const compressedPath = rendererPath + ".gz";
const managedManifest = ".bzt-managed.json";

export class SkillAssetError extends Error {
  readonly code = "SKILL_ASSET_INVALID";

  constructor() {
    super("Skill 资源校验失败，请重新取得完整的分发包。");
  }
}

export type SkillTree = Map<string, Buffer | null>;

export async function statIfPresent(path: string, followLinks = true) {
  try {
    return await (followLinks ? stat(path) : lstat(path));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return undefined;
    throw error;
  }
}

export async function readSkill(path: string): Promise<SkillTree | undefined> {
  const info = await statIfPresent(path, false);
  if (!info) return undefined;
  if (!info.isDirectory()) throw new Error("Skill 安装目标不是目录。");
  const tree: SkillTree = new Map();
  async function visit(relative: string): Promise<void> {
    for (const item of await readdir(join(path, relative), {
      withFileTypes: true,
    })) {
      const name = posix.join(relative, item.name);
      if (item.isDirectory()) {
        tree.set(name, null);
        await visit(name);
      } else if (item.isFile()) {
        tree.set(name, await readFile(join(path, name)));
      } else {
        throw new Error("Skill 目录包含不支持的文件类型。");
      }
    }
  }
  await visit("");
  return tree;
}

export function sameSkill(
  left: SkillTree | undefined,
  right: SkillTree | undefined,
): boolean {
  if (!left || !right) return left === right;
  if (left.size !== right.size) return false;
  for (const [name, content] of left) {
    const other = right.get(name);
    if (content === null ? other !== null : !other || !content.equals(other))
      return false;
  }
  return true;
}

export function checkRenderer(bytes: Buffer | null | undefined): void {
  if (
    !bytes ||
    createHash("sha256").update(bytes).digest("hex") !== rendererSha256
  )
    throw new SkillAssetError();
}

export function materializeRenderer(tree: SkillTree): void {
  if (tree.has(rendererPath) || !tree.has(compressedPath)) return;
  const compressed = tree.get(compressedPath);
  if (!compressed) throw new SkillAssetError();
  let bytes;
  try {
    bytes = gunzipSync(compressed, { maxOutputLength: 1_179_715 });
  } catch {
    throw new SkillAssetError();
  }
  // Validate before staging so a corrupt archive cannot replace an installation.
  checkRenderer(bytes);
  tree.delete(compressedPath);
  tree.set(rendererPath, bytes);
}

const managedNames = z.array(
  z
    .string()
    .refine(
      (name) =>
        name !== managedManifest &&
        name
          .split("/")
          .every(
            (part) =>
              part !== "" &&
              part !== "." &&
              part !== ".." &&
              !/[:\\\p{Cc}]/u.test(part),
          ),
    ),
);

export function mergeInstalledSkill(
  previous: SkillTree | undefined,
  source: SkillTree,
): SkillTree {
  const marker = previous?.get(managedManifest);
  if (marker === null || source.has(managedManifest))
    throw new SkillAssetError();
  const oldManaged = marker
    ? managedNames.parse(JSON.parse(marker.toString("utf8")))
    : [];
  const result = new Map(previous);
  for (const name of oldManaged) {
    if (!source.has(name) && Buffer.isBuffer(result.get(name)))
      result.delete(name);
  }
  for (const [name, bytes] of source) {
    const existing = result.get(name);
    if (
      (bytes === null && Buffer.isBuffer(existing)) ||
      (bytes !== null && existing === null)
    )
      throw new SkillAssetError();
    result.set(name, bytes);
  }
  const names = [...source]
    .flatMap(([name, value]) => (value === null ? [] : [name]))
    .sort();
  result.set(managedManifest, Buffer.from(JSON.stringify(names) + "\n"));
  return result;
}

export function containsSkill(
  actual: SkillTree | undefined,
  expected: SkillTree,
): boolean {
  if (!actual) return false;
  return sameSkill(
    new Map([...actual].filter(([name]) => expected.has(name))),
    expected,
  );
}
