import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { fakeContext, packet } from "./audio-fixtures.mjs";

const bundled = await build({
  entryPoints: [resolve(import.meta.dirname, "../src/pcm-player.ts")],
  bundle: true, write: false, platform: "node", format: "esm"
});
const source = Buffer.from(bundled.outputFiles[0].text).toString("base64");
const { PcmPlayer } = await import(`data:text/javascript;base64,${source}`);

test("prebuffer respects legacy credits, refills after underrun and flushes a short final packet", async () => {
  const { player, context, consumed } = await setup();
  player.beginStream(3);
  player.enqueue(packet(0, 0.1));
  player.enqueue(packet(0, 0.1));
  assert.equal(context.nodes.length, 0);
  player.enqueue(packet(0, 0.1));
  assert.equal(context.nodes.length, 3);
  for (const node of context.nodes) {
    context.currentTime = node.when + node.buffer.duration;
    node.onended();
  }
  assert.equal(consumed.length, 3);
  player.enqueue(packet(1));
  assert.equal(context.nodes.length, 3);
  player.finishStream();
  assert.equal(context.nodes.length, 4);
});

test("streaming stays continuous on a simulated slow CPU across the old packet-size transition", async () => {
  const { player, context } = await setup();
  player.beginStream(20);
  for (let index = 0; index < 12; index++) {
    context.currentTime += 0.24 * 0.95;
    for (const node of context.nodes) {
      if (node.when + node.buffer.duration <= context.currentTime) node.onended?.();
    }
    player.enqueue(packet(0));
  }
  assert.equal(context.nodes.length, 12);
  for (const [index, node] of context.nodes.entries()) {
    assert.ok(Math.abs(node.when - context.nodes[0].when - index * 0.24) < 0.0001);
  }
});

async function setup() {
  const context = fakeContext();
  const consumed = [];
  const player = new PcmPlayer((id) => consumed.push(id), () => undefined, () => context);
  await player.activate();
  return { player, context, consumed };
}

test("schedules adjacent PCM on one clock and acknowledges only finished packets", async () => {
  const { player, context, consumed } = await setup();
  player.enqueue(packet(0));
  player.enqueue(packet(0, 0.96));
  player.enqueue(packet(1));
  const [first, second, third] = context.nodes;
  assert.equal(first.when + first.buffer.duration, second.when);
  assert.equal(second.when + second.buffer.duration, third.when);
  assert.deepEqual([...first.buffer.getChannelData(0).subarray(0, 2)], [-1, 0.5]);
  assert.deepEqual(consumed, []);
  context.currentTime = second.when;
  first.onended();
  assert.equal(player.sentenceIndex, 0);
  assert.deepEqual(consumed, ["reading"]);
  context.currentTime = third.when;
  second.onended();
  assert.equal(player.sentenceIndex, 1);
  context.currentTime = third.when + third.buffer.duration;
  third.onended();
  assert.equal(player.sentenceIndex, null);
  assert.equal(consumed.length, 3);
});

test("pause retains partial audio, speed reschedules it, and stop ignores old callbacks", async () => {
  const { player, context, consumed } = await setup();
  player.setVolume(0.6);
  assert.equal(context.gain.gain.value, 0.6);
  player.enqueue(packet(0, 1));
  const [first] = context.nodes;
  const staleEnd = first.onended;
  context.currentTime = first.when + 0.25;
  player.pause();
  assert.equal(context.state, "suspended");
  player.enqueue(packet(1));
  assert.equal(context.nodes.length, 1);
  assert.deepEqual(consumed, []);
  player.setRate(2);
  await player.activate();
  player.resume();
  const [, resumed, next] = context.nodes;
  assert.ok(first.stopped);
  assert.equal(resumed.offset, 0);
  assert.equal(resumed.buffer.duration, 0.375);
  assert.equal(resumed.playbackRate.value, 1);
  assert.equal(next.when, resumed.when + 0.75 / 2);
  context.currentTime = resumed.when + 0.125;
  player.setRate(1);
  const rescheduled = context.nodes[3];
  assert.equal(rescheduled.offset, 0.5);
  assert.ok(resumed.stopped);
  player.clear();
  await player.activate();
  player.enqueue(packet(0, 0.24, "new"));
  staleEnd();
  assert.equal(player.sentenceIndex, 0);
  assert.deepEqual(consumed, []);
  player.dispose();
  assert.equal(context.state, "closed");
});

test("accelerates playback without speeding up the waveform and clamps it to 1x–2x", async () => {
  const { player, context } = await setup();
  const item = packet(0, 0.96);
  const frequency = 220;
  for (let index = 0; index < item.bytes.length / 2; index += 1) {
    item.bytes.writeInt16LE(Math.round(12_000 * Math.sin(2 * Math.PI * frequency * index / item.sampleRate)), index * 2);
  }
  player.setRate(3);
  player.enqueue(item);
  const [fast] = context.nodes;
  assert.equal(fast.playbackRate.value, 1);
  assert.equal(fast.buffer.duration, 0.48);
  const samples = fast.buffer.getChannelData(0);
  let crossings = 0;
  const start = 2_400;
  const end = 9_600;
  for (let index = start; index < end; index += 1) {
    if (samples[index - 1] < 0 && samples[index] >= 0) crossings += 1;
  }
  assert.ok(Math.abs(crossings * item.sampleRate / (end - start) - frequency) < 5);
  assert.equal(samples[0], 0);
  assert.equal(samples.at(-1), item.bytes.readInt16LE(item.bytes.length - 2) / 32768);
  player.setRate(0.4);
  assert.equal(context.nodes[1].buffer.duration, 0.96);
});

test("skip drops packets of the current text group but keeps the next group", async () => {
  const { player, context, consumed } = await setup();
  player.enqueue(packet(0));
  player.enqueue(packet(0));
  player.enqueue(packet(1));
  const oldNodes = [...context.nodes];
  player.skipThrough(0);
  assert.equal(player.sentenceIndex, 1);
  assert.ok(oldNodes.every((node) => node.stopped));
  assert.deepEqual(consumed, ["reading", "reading"]);
  player.enqueue(packet(0));
  assert.equal(context.nodes.length, 4);
  assert.equal(consumed.length, 3);
  player.enqueue(packet(1));
  assert.equal(context.nodes[4].when, context.nodes[3].when + 0.24);
});
