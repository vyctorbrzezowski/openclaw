import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import test from "node:test";
import { createShaper } from "./ios-r3-net-shaper.mjs";

// Independent process and a real WS upgrade; testing the shaper with an echo
// server alone cannot catch a mismatch between the fake's Host and proxy port.
test(
  "native WebSocket connects through degraded loopback; HTTP control stays direct",
  {
    timeout: 120000,
  },
  async (t) => {
    const fakePort = 29465;
    const local = "127.0.0.1";
    const shaper = createShaper("lte", fakePort);
    shaper.listen(0, local);
    await once(shaper, "listening");
    const proxyPort = shaper.address().port;
    t.after(() => shaper.close());
    const fake = spawn(
      process.execPath,
      [
        "scripts/test-ios-shell-gateway.mjs",
        "--r3",
        "--port=" + fakePort,
        "--r3-proxy-port=" + proxyPort,
      ],
      { env: { PATH: process.env.PATH }, stdio: ["ignore", "pipe", "ignore"] },
    );
    const closed = once(fake, "close");
    t.after(async () => {
      if (fake.exitCode === null && !fake.signalCode) fake.kill();
      await closed;
    });
    await new Promise((resolve, reject) => {
      let ready = "";
      fake.once("error", reject);
      fake.once("exit", (code) => reject(new Error("Fixture exited before ready: " + code)));
      fake.stdout.on("data", (chunk) => {
        ready = (ready + chunk).slice(-1024);
        if (ready.includes("Synthetic Gateway listening on loopback:" + fakePort)) resolve();
      });
    });
    const direct = await fetch("http://" + local + ":" + fakePort + "/r3/status");
    assert.equal(direct.status, 200);
    assert.equal((await direct.json()).mode, "r3");
    const proxied = await fetch("http://" + local + ":" + proxyPort + "/r3/status");
    assert.equal(proxied.status, 403);
    await proxied.arrayBuffer();
    const ws = new WebSocket("ws://" + local + ":" + proxyPort);
    t.after(() => ws.close());
    await once(ws, "open");
    const received = new Promise((resolve, reject) => {
      ws.addEventListener("error", () => reject(new Error("Fixture WebSocket failed")), {
        once: true,
      });
      ws.addEventListener("message", ({ data }) => {
        const frame = JSON.parse(data);
        if (frame.type === "res" && frame.id === "r3-smoke") resolve(frame);
      });
    });
    ws.send(
      JSON.stringify({
        type: "req",
        id: "r3-smoke",
        method: "connect",
        params: { role: "operator", scopes: ["operator.read"] },
      }),
    );
    const hello = await received;
    assert.equal(hello.ok, true);
    assert.equal(hello.payload?.type, "hello-ok");
  },
);
