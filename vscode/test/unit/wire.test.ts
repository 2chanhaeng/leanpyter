import * as assert from "node:assert/strict";
import { after, before, suite, test } from "node:test";
import { Dealer } from "zeromq";
import { decode, encode, newMessage, newSession, parentId, sign } from "../../src/jupyter/wire.ts";
import { startServer, type Server } from "./helpers.ts";

const key = "a-secret-key";

suite("wire format", () => {
  test("encoded messages decode to themselves", () => {
    const session = newSession(key);
    const m = {
      ...newMessage(session, "execute_request", { code: "#eval 'λ'" }),
      identities: [Buffer.from("id")],
    };
    const frames = encode(session.key, m);
    assert.equal(frames[1]!.toString(), "<IDS|MSG>");
    assert.deepEqual(decode(session.key, frames), m);
  });

  test("the signature covers the four JSON frames", () => {
    const session = newSession(key);
    const frames = encode(session.key, newMessage(session, "kernel_info_request"));
    assert.equal(frames[1]!.toString(), sign(session.key, frames.slice(2, 6)));
    assert.match(frames[1]!.toString(), /^[0-9a-f]{64}$/);
  });

  test("an empty key leaves messages unsigned", () => {
    const session = newSession("");
    assert.equal(encode(session.key, newMessage(session, "x_request"))[1]!.length, 0);
  });

  test("tampered messages and wrong keys are rejected", () => {
    const session = newSession(key);
    const frames = encode(session.key, newMessage(session, "x_request", { a: 1 }));
    assert.throws(() => decode(Buffer.from("other"), frames), /invalid signature/);
    const tampered = frames.with(5, Buffer.from('{"a":2}'));
    assert.throws(() => decode(session.key, tampered), /invalid signature/);
    assert.throws(() => decode(session.key, frames.slice(1)), /delimiter/);
    assert.throws(() => decode(session.key, frames.slice(0, 5)), /at least 5 frames/);
  });
});

suite("wire-echo", () => {
  let server: Server;
  let dealer: Dealer;

  before(async () => {
    server = await startServer("wire-echo", [key]);
    dealer = new Dealer({ linger: 0, receiveTimeout: 5_000 });
    dealer.connect(server.endpoint);
  });

  after(() => {
    dealer.close();
    server.process.kill();
  });

  test("replies are signed and parented", async () => {
    const session = newSession(key);
    const content = { code: "#eval 'λ'", nested: { values: [1, 2.5, null, true] } };
    const sent = newMessage(session, "echo_request", content);
    await dealer.send(encode(session.key, sent));
    const reply = decode(session.key, await dealer.receive());
    assert.equal(reply.header.msg_type, "echo_reply");
    assert.equal(parentId(reply), sent.header.msg_id);
    assert.deepEqual(reply.content, { echo: content });
    assert.notEqual(reply.header.session, session.id);
    assert.equal(reply.header.version, "5.3");
  });

  test("messages are answered in order", async () => {
    const session = newSession(key);
    const sent = Array.from({ length: 50 }, (_, i) => newMessage(session, "echo_request", { i }));
    for (const m of sent) await dealer.send(encode(session.key, m));
    const replies = [];
    for (const _ of sent) replies.push(decode(session.key, await dealer.receive()));
    assert.deepEqual(
      replies.map(parentId),
      sent.map((m) => m.header.msg_id),
    );
  });

  test("a wrong key is dropped by the server", async () => {
    const stderr: string[] = [];
    server.process.stderr.setEncoding("utf8").on("data", (text: string) => stderr.push(text));
    const bad = newSession("wrong-key");
    await dealer.send(encode(bad.key, newMessage(bad, "echo_request")));
    const good = newSession(key);
    await dealer.send(encode(good.key, newMessage(good, "shutdown_request", { restart: false })));
    const reply = decode(good.key, await dealer.receive());
    assert.equal(reply.header.msg_type, "shutdown_reply");
    await new Promise((resolve) => server.process.once("exit", resolve));
    assert.match(stderr.join(""), /invalid signature/);
  });
});
