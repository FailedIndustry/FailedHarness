// sherpa-onnx-node ships JavaScript without declarations; this is the part T3 Code calls.
declare module "sherpa-onnx-node" {
  interface OfflineTts {
    readonly sampleRate: number;
    readonly numSpeakers: number;
    generateAsync(input: {
      readonly text: string;
      readonly sid: number;
      readonly speed: number;
    }): Promise<{ readonly samples: Float32Array; readonly sampleRate: number }>;
  }
  const sherpa: {
    readonly OfflineTts: {
      createAsync(config: {
        readonly model: {
          readonly vits: {
            readonly model: string;
            readonly tokens: string;
            readonly dataDir: string;
          };
          readonly numThreads: number;
          readonly provider: "cpu";
        };
      }): Promise<OfflineTts>;
    };
    readonly LinearResampler: new (
      inputSampleRate: number,
      outputSampleRate: number,
    ) => { flush(samples: Float32Array): Float32Array };
  };
  export default sherpa;
}
