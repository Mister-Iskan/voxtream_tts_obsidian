import assert from "node:assert/strict";

export function fakeContext() {
  const nodes = [];
  const gain = { gain: { value: 1 }, connect() {}, disconnect() {} };
  return {
    nodes,
    gain,
    currentTime: 0,
    state: "suspended",
    createGain: () => gain,
    createBuffer(channels, length, sampleRate) {
      assert.equal(channels, 1);
      const samples = new Float32Array(length);
      return { length, sampleRate, duration: length / sampleRate, getChannelData: () => samples };
    },
    createBufferSource() {
      const node = {
        playbackRate: { value: 1 },
        connect() {},
        disconnect() {},
        start(when, offset) { this.when = when; this.offset = offset; },
        stop() { this.stopped = true; }
      };
      nodes.push(node);
      return node;
    },
    async resume() { this.state = "running"; },
    async suspend() { this.state = "suspended"; },
    async close() { this.state = "closed"; }
  };
}

export function packet(sentenceIndex, seconds = 0.24, requestId = "reading") {
  const bytes = Buffer.alloc(Math.round(24_000 * seconds) * 2);
  bytes.writeInt16LE(-32_768, 0);
  bytes.writeInt16LE(16_384, 2);
  return { requestId, sentenceIndex, bytes, sampleRate: 24_000 };
}
