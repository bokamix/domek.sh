// Dictation: the microphone's samples collected off the page's main thread (an AudioWorklet runs on the
// audio thread). The ScriptProcessor before it ran on the main thread – a busy page (a long preview being prepared,
// a big message re-laid out) dropped pieces of the recording and the orb stuttered. Here every 128-frame quantum is
// copied into a buffer and posted to the page about every 2048 frames (~43 ms at 48 kHz); the page resamples to
// 16 kHz and measures the level. A message 'flush' (Done) posts what is left right away, with { flushed: true }.
// Its own file (not a blob: URL) because the page's Content-Security-Policy allows scripts only from 'self'.
class ZbDictationTap extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = new Float32Array(2048);
    this.n = 0;
    this.port.onmessage = (e) => {
      if (e.data === 'flush') this.post(true);
    };
  }
  post(flushed = false) {
    const pcm = this.buf.slice(0, this.n);
    this.n = 0;
    this.port.postMessage({ pcm, flushed }, [pcm.buffer]);
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) {
      let i = 0;
      while (i < ch.length) {
        const k = Math.min(ch.length - i, this.buf.length - this.n);
        this.buf.set(ch.subarray(i, i + k), this.n);
        this.n += k;
        i += k;
        if (this.n === this.buf.length) this.post();
      }
    }
    return true;
  }
}
registerProcessor('zb-dictation-tap', ZbDictationTap);
