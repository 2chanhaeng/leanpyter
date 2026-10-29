import * as assert from "node:assert/strict";
import { after, before, suite, test } from "node:test";
import { Request } from "zeromq";
import { startServer, type Server } from "./helpers.ts";

suite("zmq-echo", () => {
  let server: Server;
  let socket: Request;

  before(async () => {
    server = await startServer("zmq-echo", []);
    socket = new Request({ linger: 0, receiveTimeout: 5_000 });
    socket.connect(server.endpoint);
  });

  after(() => {
    socket.close();
    server.process.kill();
  });

  test("multipart frames come back unchanged", async () => {
    const frames = [
      Buffer.from("<IDS|MSG>"),
      Buffer.alloc(0),
      Buffer.from([0, 255, 128]),
      Buffer.from("λ"),
    ];
    await socket.send(frames);
    assert.deepEqual(await socket.receive(), frames);
  });

  test("quit stops the server", async () => {
    await socket.send("quit");
    assert.deepEqual(await socket.receive(), [Buffer.from("quit")]);
    await new Promise((resolve) => server.process.once("exit", resolve));
  });
});
