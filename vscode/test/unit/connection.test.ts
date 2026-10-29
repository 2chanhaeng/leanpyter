import * as assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { suite, test } from "node:test";
import {
  endpoint,
  freePorts,
  newConnection,
  writeConnectionFile,
} from "../../src/jupyter/connection.ts";

suite("connection files", () => {
  test("ports are distinct", async () => {
    const ports = await freePorts("127.0.0.1", 5);
    assert.equal(new Set(ports).size, 5);
  });

  test("the file is private and names every channel", async () => {
    const info = await newConnection("leanpyter");
    const file = await writeConnectionFile(info);
    try {
      assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
      assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), info);
      assert.equal(endpoint(info, "hb"), `tcp://127.0.0.1:${info.hb_port}`);
    } finally {
      await fs.rm(file);
    }
  });
});
