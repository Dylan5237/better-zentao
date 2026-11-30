import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fakeZentao } from "./fake-zentao.ts";

// Only the offline eval child loads this file. All fetches go to the fixture.
const clockFile = join(process.cwd(), "clock");
const counterFile = join(process.cwd(), "requests.json");
Date.now = () => Number(readFileSync(clockFile, "utf8"));
const fixture = fakeZentao();
globalThis.fetch = async (input, init) => {
  const writesBefore = fixture.writes();
  try {
    return await fixture.fake(input, init);
  } finally {
    if (fixture.writes() !== writesBefore || fixture.unexpected())
      writeFileSync(
        counterFile,
        JSON.stringify({
          writes: fixture.writes(),
          unexpected: fixture.unexpected(),
        }),
      );
  }
};
