class PCMProcessor extends AudioWorkletProcessor {
    constructor() {
        super();
        this.buffer = new Float32Array(24000 * 120); // ~120 seconds @ 24kHz
        this.writeIndex = 0;
        this.readIndex = 0;
        this.pendingBytes = new Uint8Array(0);
        this.volume = 1.0;
        this.eos = false;
        this.reportedEnded = false;

        this.port.onmessage = (event) => {
            const data = event.data || {};

            if (data.reset) {
                this._reset();
                return;
            }

            if (data.eos) {
                this.eos = true;
                return;
            }

            if (data.volume !== undefined) {
                this.volume = Math.max(0, data.volume);
                return;
            }

            if (!data.pcmData) {
                return;
            }

            // New audio data means we're not ended
            this.reportedEnded = false;

            // Combine pending bytes with new chunk
            const newData = new Uint8Array(data.pcmData);
            const combined = new Uint8Array(this.pendingBytes.length + newData.length);
            combined.set(this.pendingBytes);
            combined.set(newData, this.pendingBytes.length);

            // How many complete 16-bit samples?
            const completeSamples = Math.floor(combined.length / 2);
            const bytesToProcess = completeSamples * 2;

            if (completeSamples > 0) {
                const int16Array = new Int16Array(combined.buffer.slice(0, bytesToProcess));

                for (let i = 0; i < int16Array.length; i++) {
                    this.buffer[this.writeIndex] = int16Array[i] / 32768.0;
                    this.writeIndex = (this.writeIndex + 1) % this.buffer.length;
                }
            }

            // Keep leftover byte (if any)
            if (combined.length > bytesToProcess) {
                this.pendingBytes = combined.slice(bytesToProcess);
            } else {
                this.pendingBytes = new Uint8Array(0);
            }
        };
    }

    _reset() {
        this.writeIndex = 0;
        this.readIndex = 0;
        this.pendingBytes = new Uint8Array(0);
        this.eos = false;
        this.reportedEnded = false;
    }

    _bufferEmpty() {
        return this.readIndex === this.writeIndex && this.pendingBytes.length === 0;
    }

    process(inputs, outputs, parameters) {
        const output = outputs[0];
        if (output.length > 0) {
            const channelData = output[0];

            for (let i = 0; i < channelData.length; i++) {
                if (this.readIndex === this.writeIndex) {
                    channelData[i] = 0;
                } else {
                    channelData[i] = this.buffer[this.readIndex] * this.volume;
                    this.readIndex = (this.readIndex + 1) % this.buffer.length;
                }
            }
        }

        if (this.eos && this._bufferEmpty() && !this.reportedEnded) {
            this.reportedEnded = true;
            this.port.postMessage({ type: 'ended' });
        }

        return true;
    }
}

registerProcessor('pcm-processor', PCMProcessor);
