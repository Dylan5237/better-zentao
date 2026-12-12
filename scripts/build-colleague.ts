import { readFile, readdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { z } from "zod";

const root = fileURLToPath(new URL("../", import.meta.url));
const profile = z.strictObject({
  origin: z.string().refine((raw) => {
    const url = URL.parse(raw);
    return (
      url?.origin === raw &&
      url.protocol === "https:" &&
      /^https:\/\/[a-z0-9.:[\]-]+$/u.test(raw)
    );
  }),
  instanceId: z.string().regex(/^[\w-]{1,64}$/u),
  baseHash: z.string().regex(/^[0-9a-f]{64}$/u),
});

// The private build driver supplies just the published Web entry, the public
// instance key and a digest of the native link prefix. No configuration files.
export async function buildColleague(out: string, input: unknown) {
  const parsed = profile.safeParse(input);
  if (!parsed.success || (await readdir(out)).length)
    throw new Error("需要有效的工作台入口和空输出目录。");
  const target = parsed.data;
  const web = join(root, "web", "colleague");
  const read = async (file: string) =>
    (await readFile(join(web, file), "utf8"))
      .replaceAll("__PORTAL__", target.origin)
      .replaceAll("\r\n", "\n");
  const [start, html, style, script] = await Promise.all(
    ["start.html", "today.html", "today.css", "today.js"].map(read),
  );
  if (!start || !html || !style || !script) throw new Error("缺少页面。");
  const built = await build({
    absWorkingDir: root,
    entryPoints: ["scripts/colleague-launch.ts"],
    bundle: true,
    platform: "node",
    target: "node24",
    format: "esm",
    charset: "utf8",
    minify: true,
    define: {
      BZT_PORTAL_TARGET: JSON.stringify(target),
      BZT_PAGE_ASSETS: JSON.stringify({ html, style, script }),
    },
    write: false,
    logLevel: "silent",
    metafile: true,
  });
  const app = built.outputFiles[0];
  const modules = Object.keys(built.metafile.inputs).filter((key) =>
    key.includes("node_modules/"),
  );
  if (!app || modules.some((key) => !key.includes("node_modules/zod/")))
    throw new Error("请复核客户端组件。");
  const require = createRequire(import.meta.url);
  const zod = dirname(require.resolve("zod/package.json"));
  const license = await readFile(join(zod, "LICENSE"), "utf8");
  for (const [name, body] of [
    ["today.mjs", app.contents],
    ["start.html", start],
    ["THIRD-PARTY.txt", "Zod\n\n" + license],
  ] as const) {
    await writeFile(join(out, name), body, { flag: "wx" });
  }
}
