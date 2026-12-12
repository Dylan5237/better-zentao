import { Socket } from "node:net";
import { resolve, join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { mkdir, mkdtemp, realpath } from "node:fs/promises";
export const host = "127.0.0.1";
export const origin = (port) => "http://" + host + ":" + port;
export function ports(a, b) {
  if (
    ![a, b].every(
      (x) => /^[1-9]\d{0,4}$/.test(x) && +x <= 65535 && +x !== 80,
    ) ||
    a === b
  )
    throw Error("ports");
}
export async function isolate(project, allowedPort, state) {
  const local = (p) => {
    if (!p || /^[\\/]{2}/.test(p) || /^[\\/]{2}/.test(resolve(p)))
      throw Error("local");
    return resolve(p);
  };
  const root = await realpath(local(project));
  const home = state
    ? local(state)
    : await mkdtemp(join(local(tmpdir()), "bzt-experience-"));
  if (state) await mkdir(home, { mode: 0o700 });
  for (const key of Object.keys(process.env))
    if (!["SYSTEMROOT", "WINDIR"].includes(key.toUpperCase()))
      delete process.env[key];
  Object.assign(process.env, {
    HOME: home,
    USERPROFILE: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    BZT_HOME: home,
    TMP: home,
    TEMP: home,
  });
  process.chdir(home);
  const socketConnect = Socket.prototype.connect;
  Socket.prototype.connect = function (...args) {
    const options = Array.isArray(args[0]) ? args[0][0] : args[0];
    if (
      options?.host !== host ||
      Number(options.port) !== Number(allowedPort) ||
      options.path
    )
      throw Error("blocked");
    return socketConnect.apply(this, args);
  };
  const nativeFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin !== origin(allowedPort) || url.username || url.password)
      throw Error("blocked");
    return nativeFetch(input, { ...init, redirect: "error" });
  };
  return {
    home,
    load: (file) => import(pathToFileURL(join(root, "dist", file)).href),
  };
}
