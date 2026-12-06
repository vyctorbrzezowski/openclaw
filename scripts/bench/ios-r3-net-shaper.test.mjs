import assert from "node:assert/strict";
import { once } from "node:events";
import net from "node:net";
import test from "node:test";
import { createShaper, profiles } from "./ios-r3-net-shaper.mjs";

for (const [name, { up, down }] of Object.entries(profiles)) {
  test(
    name + " preserves full duplex bytes and shapes each direction",
    { timeout: 10000 },
    async (t) => {
      const upload = Buffer.alloc(32768, 0x5a);
      const reply = Buffer.alloc(65536, 0xa5);
      let receivedAt;
      const echo = net.createServer({ allowHalfOpen: true }, async (peer) => {
        const parts = [];
        for await (const part of peer) parts.push(part);
        assert.deepEqual(Buffer.concat(parts), upload);
        receivedAt = performance.now();
        peer.end(reply);
      });
      echo.listen(0, "127.0.0.1");
      await once(echo, "listening");
      t.after(() => echo.close());
      const shaper = createShaper(name, echo.address().port);
      shaper.listen(0, "127.0.0.1");
      await once(shaper, "listening");
      t.after(() => shaper.close());
      const socket = net.createConnection(shaper.address().port, "127.0.0.1");
      t.after(() => socket.destroy());
      await once(socket, "connect");
      const started = performance.now();
      socket.end(upload);
      const parts = [];
      for await (const part of socket) parts.push(part);
      const finished = performance.now();
      assert.deepEqual(Buffer.concat(parts), reply);
      assert.ok(
        receivedAt - started >= up.ms + (upload.length * 8) / (up.mbps * 1000) - 2,
        "unshaped upload",
      );
      assert.ok(
        finished - receivedAt >= down.ms + (reply.length * 8) / (down.mbps * 1000) - 2,
        "unshaped download",
      );
    },
  );
}
