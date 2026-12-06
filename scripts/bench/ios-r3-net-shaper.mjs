import net from "node:net";
import { pathToFileURL } from "node:url";

// Apple ConditionInducer.framework/Resources/NetworkProfiles.plist, nominal
// LTE and 3G: decimal Mbps, one-way milliseconds, zero packet loss in both.
export const profiles = {
  lte: { up: { mbps: 10, ms: 50 }, down: { mbps: 50, ms: 50 } },
  "3g": { up: { mbps: 0.33, ms: 100 }, down: { mbps: 0.78, ms: 100 } },
};
const loopback = "127.0.0.1";

// Each direction has its own serialization clock. Propagation delay overlaps
// adjacent segments instead of adding an extra round trip per socket read.
function shape(source, destination, { mbps, ms }) {
  const queue = [];
  let queuedBytes = 0;
  let tail = 0;
  let timer;
  let blocked = false;
  let ended = false;
  const window = 1024 * 1024; // larger than the bandwidth-delay product
  function pump() {
    timer = undefined;
    if (blocked || destination.destroyed) return;
    while (queue.length) {
      const { segment, when } = queue[0];
      const wait = when - performance.now();
      if (wait > 0) {
        timer = setTimeout(pump, Math.ceil(wait));
        return;
      }
      queue.shift();
      queuedBytes -= segment.length;
      if (queuedBytes < window / 2 && !ended) source.resume();
      if (!destination.write(segment)) {
        blocked = true;
        destination.once("drain", () => {
          blocked = false;
          pump();
        });
        return;
      }
    }
    if (ended) destination.end();
  }
  source.on("data", (chunk) => {
    const arrived = performance.now();
    for (let pos = 0; pos < chunk.length; pos += 8192) {
      const segment = chunk.subarray(pos, pos + 8192);
      tail = Math.max(arrived + ms, tail) + (segment.length * 8) / (mbps * 1000);
      queue.push({ segment, when: tail });
    }
    queuedBytes += chunk.length;
    if (queuedBytes >= window) source.pause();
    if (!timer && !blocked) pump();
  });
  source.once("end", () => {
    ended = true;
    if (!timer && !blocked) pump();
  });
  destination.once("close", () => {
    clearTimeout(timer);
    queue.length = 0;
  });
}

export function createShaper(profile, targetPort) {
  if (
    !Object.hasOwn(profiles, profile) ||
    !Number.isInteger(targetPort) ||
    targetPort < 1 ||
    targetPort > 65535
  ) {
    throw new Error("Expected lte or 3g and a loopback target port (1–65535)");
  }
  return net.createServer({ allowHalfOpen: true }, (client) => {
    const upstream = net.createConnection({
      host: loopback,
      port: targetPort,
      allowHalfOpen: true,
    });
    for (const [socket, other] of [
      [client, upstream],
      [upstream, client],
    ]) {
      socket.setNoDelay(true);
      socket.once("error", () => {
        socket.destroy();
        other.destroy();
      });
      socket.once("close", () => {
        if (!socket.readableEnded) other.destroy();
      });
    }
    shape(client, upstream, profiles[profile].up);
    shape(upstream, client, profiles[profile].down);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [profile, listenArg, targetArg, ...extra] = process.argv.slice(2);
  const listen = Number(listenArg);
  const target = Number(targetArg);
  if (
    extra.length ||
    !Number.isInteger(listen) ||
    listen < 1 ||
    listen > 65535 ||
    listen === target
  ) {
    throw new Error(
      "Usage: node scripts/bench/ios-r3-net-shaper.mjs <lte|3g> <listen-port> <gateway-port>",
    );
  }
  createShaper(profile, target).listen(listen, loopback, () => {
    console.log(JSON.stringify({ profile, bind: loopback, listen, target }));
  });
}
